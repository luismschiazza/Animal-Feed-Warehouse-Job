import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { AuthSessionsService } from '@/features/auth/services/auth-sessions.service';
import { OrganizationAccessService } from '@/features/organizations/services/organization-access.service';
import { AuditEvent } from '../audit/security-audit.schema';
import { SecurityAuditService } from '../audit/security-audit.service';
import { AccountStatus } from '../enums/account-status.enum';
import { PolicyEngine } from './policy-engine.service';
import {
  PolicyAction,
  PolicyResource,
  PolicyResourceAttributes,
  PolicySubject,
} from './policy.types';
import { decodeUsersPageCursor, encodeUsersPageCursor } from './users-page-cursor';

@Injectable()
export class ScopedResourcesService {
  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly sessions: AuthSessionsService,
    private readonly organizations: OrganizationAccessService,
    private readonly engine: PolicyEngine,
    private readonly audit: SecurityAuditService,
    private readonly config: ConfigService,
  ) {}

  private oid(value: unknown) {
    if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) throw this.denied();
    return new Types.ObjectId(value);
  }
  private denied() {
    return new ForbiddenException('Resource access denied');
  }

  private async current(subject: PolicySubject): Promise<PolicySubject> {
    if (!subject?.organizationId) throw this.denied();
    const session = await this.sessions.findActive(subject.sessionId, subject.id);
    if (session.organizationId?.toString() !== subject.organizationId) throw this.denied();
    const account = await this.connection.models.User.findOne({
      _id: this.oid(subject.id),
      status: AccountStatus.ACTIVE,
    })
      .select('_id')
      .lean();
    if (!account) throw this.denied();
    const access = await this.organizations.requireActiveMembership(
      subject.id,
      subject.organizationId,
    );
    return {
      ...subject,
      ...access,
      status: AccountStatus.ACTIVE,
      organizationStatus: 'active',
      membershipStatus: 'active',
    };
  }

  private async userRow(id: string, organizationId: string) {
    const membership = await this.organizations.requireActiveMembership(id, organizationId);
    const user = await this.connection.models.User.findOne({
      _id: this.oid(id),
      status: AccountStatus.ACTIVE,
    })
      .select('_id name email status createdAt updatedAt')
      .lean<any>();
    if (!user) throw this.denied();
    return { ...user, id: id.toLowerCase(), roles: membership.roles };
  }

  async authorize(
    resource: PolicyResource,
    action: PolicyAction,
    subject: PolicySubject,
    id?: string,
  ) {
    let actor: PolicySubject;
    try {
      actor = await this.current(subject);
      const result = await this.authorizeResolved(resource, action, actor, id);
      await this.audit.record(AuditEvent.AUTHORIZATION, 'allowed', 'service', actor, {
        resource,
        action,
        targetId: id,
      });
      return result;
    } catch (error) {
      await this.audit.record(
        AuditEvent.AUTHORIZATION,
        this.audit.result(error),
        'service',
        actor,
        { resource, action, targetId: id },
      );
      throw error;
    }
  }

  private async authorizeResolved(
    resource: PolicyResource,
    action: PolicyAction,
    actor: PolicySubject,
    id?: string,
  ) {
    let row: any;
    const attributes: PolicyResourceAttributes = {
      type: resource,
      organizationId: actor.organizationId,
      accessState: 'active',
    };
    if (action !== PolicyAction.CREATE && action !== PolicyAction.LIST) {
      if (!id) throw this.denied();
      row =
        resource === PolicyResource.USER
          ? await this.userRow(id, actor.organizationId)
          : resource === PolicyResource.PRODUCT
            ? await this.connection.models.Product?.findOne({
                _id: this.oid(id),
                organizationId: this.oid(actor.organizationId),
                ownerId: { $type: 'objectId' },
                createdBy: { $type: 'objectId' },
              }).lean()
            : undefined;
      if (!row) throw this.denied();
      attributes.id = id;
      attributes.ownerId = resource === PolicyResource.USER ? id : row.ownerId?.toString();
      attributes.creatorId =
        resource === PolicyResource.USER ? undefined : row.createdBy?.toString();
      attributes.accessState = resource === PolicyResource.USER ? 'active' : row.accessState;
      // For stored resources this comes from the matching DB row, never the request body.
      attributes.organizationId =
        resource === PolicyResource.USER ? actor.organizationId : row.organizationId?.toString();
    }
    if (
      !this.engine.evaluate(
        { resource, action },
        { subject: actor, resource: attributes, environment: { method: action } },
      ).allowed
    )
      throw this.denied();
    return { actor, attributes, row };
  }

  async list(resource: PolicyResource, subject: PolicySubject) {
    if (resource !== PolicyResource.USER) throw this.denied();
    const { actor } = await this.authorize(resource, PolicyAction.LIST, subject);
    const members = await this.connection.models.OrganizationMembership.find({
      organizationId: this.oid(actor.organizationId),
      status: 'active',
    })
      .select('userId roles -_id')
      .lean();
    // Index this request's scoped memberships once instead of scanning them for each user.
    const membersByUserId = new Map<string, (typeof members)[number]>();
    for (const member of members) {
      const id = member.userId.toString();
      if (!membersByUserId.has(id)) membersByUserId.set(id, member);
    }
    const users = await this.connection.models.User.find({
      _id: { $in: members.map((m) => m.userId) },
      status: AccountStatus.ACTIVE,
    })
      .select('_id name email status createdAt updatedAt')
      .lean();
    return users.flatMap((user) => {
      const id = user._id.toString();
      if (id === actor.id) return [];
      return [{ ...user, id, roles: membersByUserId.get(id)?.roles }];
    });
  }

  async listUsersPage(subject: PolicySubject, limit: number, cursor?: string) {
    const { actor } = await this.authorize(PolicyResource.USER, PolicyAction.LIST, subject);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new BadRequestException('Invalid users page limit');

    const secret = this.config.getOrThrow<string>('JWT_SECRET');
    const after =
      cursor === undefined
        ? undefined
        : decodeUsersPageCursor(secret, actor.organizationId, actor.id, cursor);
    const scanLimit = limit * 2;
    // Include inactive memberships in the scan budget so sparse data cannot extend it.
    const candidates = await this.connection.models.OrganizationMembership.find({
      organizationId: this.oid(actor.organizationId),
      ...(after === undefined ? {} : { userId: { $gt: this.oid(after) } }),
    })
      .sort({ userId: 1 })
      .limit(scanLimit + 1)
      .select('userId roles status -_id')
      .lean();
    const scanned = candidates.slice(0, scanLimit);
    const ids = scanned
      .filter((member) => member.status === 'active' && member.userId.toString() !== actor.id)
      .map((member) => member.userId);
    const users = ids.length
      ? await this.connection.models.User.find({
          _id: { $in: ids },
          status: AccountStatus.ACTIVE,
        })
          .select('_id name email status createdAt updatedAt')
          .lean()
      : [];

    const accountsById = new Map(users.map((user) => [user._id.toString(), user]));
    const items = [];
    let consumed = 0;
    for (const member of scanned) {
      consumed++;
      const id = member.userId.toString();
      const account = accountsById.get(id);
      if (account) items.push({ ...account, id, roles: member.roles });
      if (items.length === limit) break;
    }
    const nextCursor =
      consumed < candidates.length
        ? encodeUsersPageCursor(
            secret,
            actor.organizationId,
            actor.id,
            String(scanned[consumed - 1].userId),
          )
        : null;
    return { items, nextCursor };
  }

  async get(resource: PolicyResource, id: string, subject: PolicySubject) {
    if (resource !== PolicyResource.USER) throw this.denied();
    const { row } = await this.authorize(resource, PolicyAction.READ, subject, id);
    return row;
  }
}
