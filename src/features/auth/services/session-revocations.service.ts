import { Injectable, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, PipelineStage, Types } from 'mongoose';
import { AuditContext } from '@/common/audit/audit-context.service';
import { verifyAuditIndexes } from '@/common/audit/audit-indexes';
import { AuthSession } from '../schemas/auth-session.schema';
import {
  RevocationAction,
  RevocationScope,
  SessionRevocation,
} from '../schemas/session-revocation.schema';
import { isSessionId } from '../tokens/refresh-token';
import { SessionSerializationService } from './session-serialization.service';

export interface RevocationActor {
  id: string;
  sessionId: string;
  organizationId?: string;
}

@Injectable()
export class SessionRevocationsService implements OnModuleInit {
  constructor(
    @InjectModel(SessionRevocation.name) private readonly records: Model<SessionRevocation>,
    private readonly context: AuditContext,
    private readonly serialization: SessionSerializationService,
  ) {}

  async onModuleInit() {
    await verifyAuditIndexes(this.records);
  }

  private oid(value: string) {
    if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value))
      throw new UnauthorizedException('Invalid revocation context');
    return new Types.ObjectId(value);
  }
  async assertActive(session: AuthSession) {
    if (
      !(session.createdAt instanceof Date) ||
      !Number.isFinite(session.createdAt.getTime()) ||
      (session.admissionSequence !== undefined &&
        (!Number.isSafeInteger(session.admissionSequence) || session.admissionSequence < 1))
    )
      throw new UnauthorizedException('Invalid session metadata');
    const cutoff = Number.isSafeInteger(session.admissionSequence)
      ? {
          $expr: {
            $cond: [
              { $isNumber: '$revokedThroughSequence' },
              { $gte: ['$revokedThroughSequence', session.admissionSequence] },
              { $gte: ['$revokedBefore', session.createdAt] },
            ],
          },
        }
      : { revokedBefore: { $gte: session.createdAt } };
    const alternatives: Record<string, unknown>[] = [
      {
        scope: RevocationScope.SESSION,
        targetSessionId: session.sessionId,
        targetUserId: session.userId,
      },
      {
        scope: RevocationScope.USER,
        targetUserId: session.userId,
        ...cutoff,
        excludedSessionId: { $ne: session.sessionId },
      },
    ];
    if (session.organizationId)
      alternatives.push({
        scope: RevocationScope.ORGANIZATION,
        organizationId: session.organizationId,
        ...cutoff,
      });
    if (await this.records.exists({ $or: alternatives }).read('primary').exec())
      throw new UnauthorizedException('Invalid or inactive session');
  }

  // Same predicate as assertActive, evaluated before pagination on the MongoDB server.
  activeLookup(): (PipelineStage.Lookup | PipelineStage.Match)[] {
    const cutoff = {
      $cond: [
        { $and: [{ $isNumber: '$revokedThroughSequence' }, { $isNumber: '$$sequence' }] },
        { $gte: ['$revokedThroughSequence', '$$sequence'] },
        { $gte: ['$revokedBefore', '$$born'] },
      ],
    };
    return [
      {
        $lookup: {
          from: 'auth_session_revocations',
          let: {
            sid: '$sessionId',
            uid: '$userId',
            org: '$organizationId',
            born: '$createdAt',
            sequence: '$admissionSequence',
          },
          pipeline: [
            {
              $match: {
                $expr: {
                  $or: [
                    {
                      $and: [
                        { $eq: ['$scope', RevocationScope.SESSION] },
                        { $eq: ['$targetSessionId', '$$sid'] },
                        { $eq: ['$targetUserId', '$$uid'] },
                      ],
                    },
                    {
                      $and: [
                        { $eq: ['$scope', RevocationScope.USER] },
                        { $eq: ['$targetUserId', '$$uid'] },
                        cutoff,
                        { $ne: [{ $ifNull: ['$excludedSessionId', ''] }, '$$sid'] },
                      ],
                    },
                    {
                      $and: [
                        { $eq: ['$scope', RevocationScope.ORGANIZATION] },
                        { $ne: [{ $ifNull: ['$$org', null] }, null] },
                        { $eq: ['$organizationId', '$$org'] },
                        cutoff,
                      ],
                    },
                  ],
                },
              },
            },
            { $limit: 1 },
          ],
          as: '_revocations',
        },
      },
      { $match: { '_revocations.0': { $exists: false } } },
    ];
  }

  async single(session: AuthSession, action: RevocationAction, actor?: RevocationActor) {
    if (!isSessionId(session.sessionId))
      throw new UnauthorizedException('Invalid revocation context');
    return this.append(
      {
        scope: RevocationScope.SESSION,
        action,
        targetSessionId: session.sessionId,
        targetUserId: session.userId,
        ...(session.organizationId ? { organizationId: session.organizationId } : {}),
      },
      actor,
    );
  }
  // Internal #18 participant: do NOT open a nested transaction or call single().
  // The target and the resulting actor session are validated/created by the caller in this transaction.
  async replaceInTransaction(
    target: AuthSession,
    actor: RevocationActor,
    session: ClientSession,
    now: Date,
    action:
      | RevocationAction.REPLACE
      | RevocationAction.RECOVER_REPLACEMENT = RevocationAction.REPLACE,
  ) {
    if (
      ![RevocationAction.REPLACE, RevocationAction.RECOVER_REPLACEMENT].includes(action) ||
      !session.inTransaction() ||
      !isSessionId(target.sessionId) ||
      !isSessionId(actor.sessionId) ||
      actor.sessionId === target.sessionId ||
      target.userId.toString() !== actor.id ||
      !target.organizationId ||
      target.organizationId.toString() !== actor.organizationId
    )
      throw new UnauthorizedException('Invalid replacement context');
    await this.records.create(
      [
        {
          scope: RevocationScope.SESSION,
          action,
          targetSessionId: target.sessionId,
          targetUserId: target.userId,
          organizationId: target.organizationId,
          actorUserId: this.oid(actor.id),
          actorSessionId: actor.sessionId,
          actorOrganizationId: this.oid(actor.organizationId),
          initiator: 'user',
          occurredAt: now,
          requestId: this.context.get().requestId,
        },
      ],
      { session },
    );
  }

  async ownAll(actor: RevocationActor, othersOnly: boolean) {
    return this.append(
      {
        scope: RevocationScope.USER,
        action: othersOnly ? RevocationAction.OTHERS : RevocationAction.ALL,
        targetUserId: this.oid(actor.id),
        revokedBefore: new Date(),
        ...(othersOnly ? { excludedSessionId: actor.sessionId } : {}),
      },
      actor,
    );
  }
  async organizationAll(actor: RevocationActor) {
    return this.append(
      {
        scope: RevocationScope.ORGANIZATION,
        action: RevocationAction.ADMIN_ALL,
        organizationId: this.oid(actor.organizationId),
        revokedBefore: new Date(),
      },
      actor,
    );
  }

  private async append(rule: Partial<SessionRevocation>, actor?: RevocationActor) {
    if (actor && !isSessionId(actor.sessionId))
      throw new UnauthorizedException('Invalid revocation context');
    const record: Partial<SessionRevocation> = {
      ...rule,
      occurredAt: new Date(),
      requestId: this.context.get().requestId,
      initiator: actor ? 'user' : 'system',
      actorUserId: actor ? this.oid(actor.id) : null,
      actorSessionId: actor?.sessionId ?? null,
      actorOrganizationId: actor?.organizationId ? this.oid(actor.organizationId) : null,
    };
    try {
      // Same serialization as admission/configuration; the rule remains the authority.
      const saved = await this.serialization.run(async (session, serverNow, sequence) => {
        const [created] = await this.records.create(
          [
            {
              ...record,
              occurredAt: serverNow,
              ...(rule.scope !== RevocationScope.SESSION
                ? { revokedBefore: serverNow, revokedThroughSequence: sequence }
                : {}),
            },
          ],
          { session },
        );
        return created;
      });
      return {
        revocationId: saved._id.toString(),
        scope: saved.scope,
        occurredAt: saved.occurredAt,
        revokedBefore: saved.revokedBefore ?? null,
        excludesCurrent: !!saved.excludedSessionId,
      };
    } catch (error) {
      if (rule.scope !== RevocationScope.SESSION || (error as { code?: number }).code !== 11000)
        throw error;
      // Only one specific revocation is authoritative; concurrent repeats do not rewrite attribution.
      const existing = await this.records
        .findOne({
          scope: RevocationScope.SESSION,
          targetSessionId: rule.targetSessionId,
          targetUserId: rule.targetUserId,
        })
        .read('primary')
        .exec();
      if (!existing) throw error;
      return {
        revocationId: existing._id.toString(),
        scope: existing.scope,
        occurredAt: existing.occurredAt,
        revokedBefore: null,
        excludesCurrent: false,
      };
    }
  }
}
