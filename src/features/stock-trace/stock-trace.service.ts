import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { ClientSession, Connection, Types, mongo } from 'mongoose';
import { AuditEvent } from '@/common/audit/security-audit.schema';
import { SecurityAuditService } from '@/common/audit/security-audit.service';
import { PolicyAction, PolicyResource, PolicySubject } from '@/common/authorization/policy.types';
import { ScopedResourcesService } from '@/common/authorization/scoped-resources.service';
import { observedEndSession, observedTransaction } from '@/common/bootstrap/database-work';
import { Role } from '@/common/enums/role.enum';
import { digest, intentKey, validated } from '../stock-receipts/stock-receipt.dto';
import {
  currentCivilExpiry,
  isCivilDate,
  isOperationalZone,
  localCivilDay,
  traceNow,
} from './civil-validity';
import { StockTraceLabMail, requireStockTraceLabMail } from './stock-trace-lab-mail';
import {
  ConfigureExpiryZoneDto,
  RegularizeReceiptDto,
  SimulateNoticeDto,
  TraceReceiptDto,
  civilExpiry,
  traceDecision,
} from './stock-trace.dto';
import {
  ExpiryBasis,
  ExpiryZone,
  Notice,
  NoticeAttempt,
  Regularization,
  TraceReceipt,
  assertTraceStorage,
  traceCollection,
} from './stock-trace.store';

const oid = (id: string) => new Types.ObjectId(id);
const key = (...parts: unknown[]) => digest(JSON.stringify(['synthetic-stock-trace/v1', ...parts]));
const missing = () => new NotFoundException('Synthetic trace record not found');
const conflict = () =>
  new ConflictException('Synthetic trace operation conflicts with recorded state');
const unavailable = () => new ServiceUnavailableException('Synthetic trace unavailable');
const validId = (id: string) => {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new BadRequestException('Invalid trace ID');
  return id;
};
const MAX_OWNERS = 50;
const MAX_ATTEMPTS = 3;
const { CREATE, LIST } = PolicyAction;
const { STOCK_TRACE_RECEIPT, STOCK_TRACE_REVIEW, STOCK_TRACE_EXPIRY_ZONE } = PolicyResource;
type TraceResource =
  | typeof STOCK_TRACE_RECEIPT
  | typeof STOCK_TRACE_REVIEW
  | typeof STOCK_TRACE_EXPIRY_ZONE;

function movementView(row: TraceReceipt | Regularization) {
  const stamp = {
    id: row._id,
    actorId: row.actorId.toHexString(),
    organizationId: row.organizationId.toHexString(),
    at: row.at,
    productId: row.productId.toHexString(),
    locationId: row.locationId.toHexString(),
    quantity: row.quantity,
    unit: row.unit,
    result: row.result,
    ...(row.expiryBasis ? { expiryBasis: row.expiryBasis } : {}),
  };
  return row.kind === 'receipt'
    ? { ...stamp, label: row.label, document: row.document, reasons: row.reasons }
    : { ...stamp, receiptId: row.receiptId, lot: row.lot, expiry: row.expiry, reason: row.reason };
}

@Injectable()
export class StockTraceService {
  constructor(
    @InjectConnection() private readonly conn: Connection,
    private readonly auth: ScopedResourcesService,
    private readonly audit: SecurityAuditService,
    private readonly labMail: StockTraceLabMail,
  ) {}

  private get store() {
    return traceCollection(this.conn);
  }

  private async transaction<T>(
    subject: PolicySubject,
    resource: TraceResource,
    action: typeof CREATE | typeof LIST,
    work: (actor: PolicySubject, session: ClientSession) => Promise<T>,
  ): Promise<T> {
    if (
      process.env.NODE_ENV === 'production' ||
      process.env.STOCK_RECEIPTS_SYNTHETIC !== 'true' ||
      process.env.STOCK_TRACE_SYNTHETIC !== 'true'
    )
      throw missing();

    let actor: PolicySubject;
    try {
      ({ actor } = await this.auth.authorize(resource, action, subject));
      await assertTraceStorage(this.conn);
      const session = await this.conn.startSession();
      try {
        // The only duplicate recovery is a fresh authorized read of the exact immutable key.
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            return await observedTransaction(
              session,
              async () => {
                ({ actor } = await this.auth.authorize(resource, action, subject));
                return work(actor, session);
              },
              {
                readPreference: 'primary',
                readConcern: { level: 'snapshot' },
                writeConcern: { w: 'majority', j: true },
                timeoutMS: 10000,
              },
            );
          } catch (err) {
            if (!(err instanceof mongo.MongoServerError && err.code === 11000 && attempt === 0))
              throw err;
          }
        }
      } finally {
        await observedEndSession(session);
      }
    } catch (err) {
      const result = err instanceof HttpException ? err : unavailable();
      await this.audit.record(AuditEvent.STOCK_TRACE, this.audit.result(result), 'service', actor, {
        resource,
        action,
      });
      throw result;
    }
    throw unavailable();
  }

  private auditWrite(
    actor: PolicySubject,
    resource: PolicyResource,
    id: string,
    session: ClientSession,
  ) {
    return this.audit.record(
      AuditEvent.STOCK_TRACE,
      'allowed',
      'service',
      actor,
      {
        resource,
        action: CREATE,
        targetId: id.slice(0, 24),
      },
      session,
    );
  }

  private zone(organizationId: Types.ObjectId, session: ClientSession) {
    return this.store.findOne<ExpiryZone>(
      {
        _id: key('expiry-zone', organizationId.toHexString()),
        organizationId,
        kind: 'expiry-zone',
      },
      { session },
    );
  }

  private async basis(
    organizationId: Types.ObjectId,
    session: ClientSession,
    at: Date,
  ): Promise<ExpiryBasis | null> {
    const config = await this.zone(organizationId, session);
    if (config?.version !== 1 || !isOperationalZone(config.timeZone)) return null;
    const day = localCivilDay(at, config.timeZone);
    return day ? { version: 1, timeZone: config.timeZone, day } : null;
  }

  configureExpiryZone(subject: PolicySubject, raw: unknown) {
    return this.transaction(subject, STOCK_TRACE_EXPIRY_ZONE, CREATE, async (actor, session) => {
      const { timeZone } = validated(ConfigureExpiryZoneDto, raw, ['timeZone']);
      if (!isOperationalZone(timeZone)) throw new BadRequestException('Unsupported IANA time zone');
      const at = traceNow();
      if (!localCivilDay(at, timeZone)) throw unavailable();
      const organizationId = oid(actor.organizationId);
      const known = await this.zone(organizationId, session);
      if (known) {
        if (known.version !== 1 || known.timeZone !== timeZone) throw conflict();
        return { timeZone, version: 1, configuredAt: known.at };
      }
      const _id = key('expiry-zone', organizationId.toHexString());
      await this.store.insertOne(
        {
          _id,
          organizationId,
          actorId: oid(actor.id),
          at,
          timeZone,
          version: 1,
          kind: 'expiry-zone',
        },
        { session },
      );
      await this.auditWrite(actor, STOCK_TRACE_EXPIRY_ZONE, _id, session);
      return { timeZone, version: 1, configuredAt: at };
    });
  }

  receive(subject: PolicySubject, raw: unknown, token: unknown) {
    return this.transaction(subject, STOCK_TRACE_RECEIPT, CREATE, async (actor, session) => {
      const dto = validated(TraceReceiptDto, raw, [
        'productId',
        'locationId',
        'quantity',
        'label',
        'document',
      ]);
      const { label, document } = traceDecision(dto, null);
      const organizationId = oid(actor.organizationId);
      const _id = key('receipt', actor.organizationId, actor.id, intentKey(token));
      const productId = oid(dto.productId),
        locationId = oid(dto.locationId);
      const fingerprint = key(productId, locationId, dto.quantity, label, document);
      const known = await this.store.findOne<TraceReceipt>(
        { _id, organizationId, kind: 'receipt' },
        { session },
      );
      if (known) {
        if (known.fingerprint !== fingerprint) throw conflict();
        return movementView(known);
      }
      const m = this.conn.models;
      if (
        !(await m.StockLocation.exists({
          _id: locationId,
          organizationId,
          status: 'active',
        }).session(session))
      ) {
        throw missing();
      }
      const product = await m.Product.findOne({
        _id: productId,
        organizationId,
        status: 'active',
        archivedAt: null,
        accessState: 'active',
        ownerId: { $type: 'objectId' },
        createdBy: { $type: 'objectId' },
      })
        .select('saleUnit')
        .session(session)
        .lean<{ saleUnit: string }>();
      if (!product || !['unit', 'kg'].includes(product.saleUnit)) throw missing();
      const at = traceNow();
      if (!Number.isFinite(at.getTime())) throw unavailable();
      const basis = await this.basis(organizationId, session, at);
      const { reasons } = traceDecision(dto, basis?.day ?? null);
      const row: TraceReceipt = {
        ...(basis ? { expiryBasis: basis } : {}),
        _id,
        organizationId,
        actorId: oid(actor.id),
        at,
        productId,
        locationId,
        kind: 'receipt',
        fingerprint,
        quantity: dto.quantity,
        unit: product.saleUnit === 'unit' ? 'unit' : 'g',
        label,
        document,
        reasons,
        result: reasons.length ? 'blocked' : 'verified',
      };
      await this.store.insertOne(row, { session });
      await this.auditWrite(actor, STOCK_TRACE_RECEIPT, _id, session);
      return movementView(row);
    });
  }

  private async owners(
    organizationId: Types.ObjectId,
    session: ClientSession,
    recipientId?: Types.ObjectId,
  ) {
    const m = this.conn.models;
    const rows = await m.OrganizationMembership.aggregate<{ userId: Types.ObjectId }>([
      {
        $match: {
          organizationId,
          status: 'active',
          roles: Role.ORGANIZATION_OWNER,
          ...(recipientId ? { userId: recipientId } : {}),
        },
      },
      {
        $lookup: {
          from: m.User.collection.name,
          localField: 'userId',
          foreignField: '_id',
          as: 'account',
        },
      },
      { $match: { 'account.status': 'active' } },
      { $project: { _id: 0, userId: 1 } },
      { $limit: recipientId ? 1 : MAX_OWNERS + 1 },
    ])
      .session(session)
      .option({ maxTimeMS: 3000 });
    return rows.map((r) => r.userId);
  }

  regularize(subject: PolicySubject, id: string, raw: unknown, token: unknown) {
    return this.transaction(subject, STOCK_TRACE_REVIEW, CREATE, async (actor, session) => {
      const receiptId = validId(id);
      const dto = validated(RegularizeReceiptDto, raw, ['lot', 'expiry', 'reason']);
      const expiry = civilExpiry(dto.expiry);
      const organizationId = oid(actor.organizationId);
      const parent = await this.store.findOne<TraceReceipt>(
        { _id: receiptId, organizationId, kind: 'receipt' },
        { session },
      );
      if (!parent) throw missing();
      const _id = key('regularization', receiptId);
      const fingerprint = key(actor.id, intentKey(token), dto.lot, expiry, dto.reason);
      const known = await this.store.findOne<Regularization>(
        { _id, organizationId, kind: 'regularization' },
        { session },
      );
      if (known) {
        if (known.fingerprint !== fingerprint) throw conflict();
        return movementView(known);
      }
      const at = traceNow();
      const basis = await this.basis(organizationId, session, at);
      if (
        !basis ||
        parent.result !== 'blocked' ||
        parent.reasons.includes('expired') ||
        (parent.expiryBasis &&
          (parent.expiryBasis.version !== 1 ||
            parent.expiryBasis.timeZone !== basis.timeZone ||
            !isCivilDate(parent.expiryBasis.day) ||
            basis.day < parent.expiryBasis.day)) ||
        currentCivilExpiry(expiry, basis.day) !== 'within_label_date' ||
        [parent.label.expiry, parent.document.expiry].some(
          (v) => v !== null && currentCivilExpiry(v, basis.day) !== 'within_label_date',
        )
      )
        throw conflict();
      const owners = await this.owners(organizationId, session);
      if (!owners.length || owners.length > MAX_OWNERS) {
        throw new ConflictException('Owner notification recipients unavailable');
      }
      const actorId = oid(actor.id);
      const notices: Notice[] = owners.map((recipientId) => ({
        _id: key('notice', _id, recipientId),
        organizationId,
        actorId,
        at,
        kind: 'notice',
        regularizationId: _id,
        recipientId,
        state: 'pending',
        attemptIds: [],
      }));
      const row: Regularization = {
        expiryBasis: basis,
        _id,
        organizationId,
        actorId,
        at,
        kind: 'regularization',
        receiptId,
        fingerprint,
        productId: parent.productId,
        locationId: parent.locationId,
        quantity: parent.quantity,
        unit: parent.unit,
        lot: dto.lot,
        expiry,
        reason: dto.reason,
        result: 'verified',
        noticeIds: notices.map((n) => n._id),
      };
      await this.store.insertOne(row, { session });
      await this.store.insertMany(notices, { session });
      await this.auditWrite(actor, STOCK_TRACE_REVIEW, _id, session);
      return movementView(row);
    });
  }

  inspect(subject: PolicySubject, id: string) {
    return this.transaction(subject, STOCK_TRACE_REVIEW, LIST, async (actor, session) => {
      const receiptId = validId(id),
        organizationId = oid(actor.organizationId);
      const receipt = await this.store.findOne<TraceReceipt>(
        { _id: receiptId, organizationId, kind: 'receipt' },
        { session },
      );
      if (!receipt) throw missing();
      const review = await this.store.findOne<Regularization>(
        {
          _id: key('regularization', receiptId),
          organizationId,
          kind: 'regularization',
        },
        { session },
      );
      const notices = review
        ? await this.store
            .find<Notice>(
              {
                _id: { $in: review.noticeIds },
                organizationId,
                kind: 'notice',
                ...(actor.roles.includes(Role.MANAGER) ? {} : { recipientId: oid(actor.id) }),
              },
              { session },
            )
            .toArray()
        : [];
      const attempts = notices.length
        ? await this.store
            .find<NoticeAttempt>(
              {
                _id: { $in: notices.flatMap((n) => n.attemptIds) },
                organizationId,
                kind: 'attempt',
              },
              { session },
            )
            .toArray()
        : [];
      const byId = new Map(attempts.map((a) => [a._id, a]));
      const recorded = review ?? receipt;
      const originalExpiry =
        receipt.label.expiry === receipt.document.expiry ? receipt.label.expiry : null;
      const basis =
        recorded.result === 'verified' && recorded.expiryBasis?.version === 1
          ? await this.basis(organizationId, session, traceNow())
          : null;
      const currentExpiry =
        basis &&
        basis.timeZone === recorded.expiryBasis?.timeZone &&
        isCivilDate(recorded.expiryBasis.day) &&
        basis.day >= recorded.expiryBasis.day
          ? currentCivilExpiry(review ? review.expiry : originalExpiry, basis.day)
          : 'undetermined';
      return {
        currentExpiry,
        receipt: movementView(receipt),
        regularization: review ? movementView(review) : null,
        notices: notices.map((n) => ({
          id: n._id,
          recipientId: n.recipientId.toHexString(),
          state: n.state,
          at: n.at,
          attempts: n.attemptIds.map((aid) => {
            const a = byId.get(aid);
            if (!a || a.noticeId !== n._id) throw unavailable();
            return { actorId: a.actorId.toHexString(), at: a.at, result: a.result };
          }),
        })),
      };
    });
  }

  private async recordNoticeAttempt(
    actor: PolicySubject,
    session: ClientSession,
    notice: Notice,
    _id: string,
    fingerprint: string,
    result: NoticeAttempt['result'],
  ) {
    const organizationId = oid(actor.organizationId);
    const changed = await this.store.updateOne(
      {
        _id: notice._id,
        organizationId,
        kind: 'notice',
        state: notice.state,
        attemptIds: notice.attemptIds,
      },
      { $set: { state: result }, $push: { attemptIds: _id } },
      { session },
    );
    if (changed.modifiedCount !== 1) throw conflict();
    await this.store.insertOne(
      {
        _id,
        organizationId,
        actorId: oid(actor.id),
        at: new Date(),
        kind: 'attempt',
        noticeId: notice._id,
        fingerprint,
        result,
      },
      { session },
    );
    await this.auditWrite(actor, STOCK_TRACE_REVIEW, _id, session);
  }

  async submitLab(subject: PolicySubject, id: string) {
    requireStockTraceLabMail();
    const noticeId = validId(id);
    const claimId = key('lab-claim', noticeId);
    const claim = await this.transaction(
      subject,
      STOCK_TRACE_REVIEW,
      CREATE,
      async (actor, session) => {
        const organizationId = oid(actor.organizationId);
        const notice = await this.store.findOne<Notice>(
          {
            _id: noticeId,
            organizationId,
            kind: 'notice',
            ...(actor.roles.includes(Role.MANAGER) ? {} : { recipientId: oid(actor.id) }),
          },
          { session },
        );
        if (!notice) throw missing();
        if (notice.state !== 'pending' || notice.attemptIds.length !== 0) throw conflict();
        const eligible =
          (await this.owners(organizationId, session, notice.recipientId)).length > 0;
        const state = eligible ? 'lab_claimed' : 'ineligible';
        await this.recordNoticeAttempt(actor, session, notice, claimId, key(state), state);
        return eligible
          ? { ...notice, state: 'lab_claimed' as const, attemptIds: [claimId], claimedBy: actor.id }
          : null;
      },
    );
    if (!claim) return { result: 'ineligible' as const };

    // Only the invocation that confirmed the claim can reach this call. Never place it
    // in a driver transaction callback, and never retry a claim left behind by a crash.
    let result: 'accepted_simulated' | 'submission_unconfirmed';
    try {
      await this.labMail.submit();
      result = 'accepted_simulated';
    } catch {
      result = 'submission_unconfirmed';
    }
    return this.transaction(subject, STOCK_TRACE_REVIEW, CREATE, async (actor, session) => {
      if (!claim.organizationId.equals(oid(actor.organizationId)) || actor.id !== claim.claimedBy)
        throw missing();
      await this.recordNoticeAttempt(
        actor,
        session,
        claim,
        key('lab-result', claimId),
        key(result),
        result,
      );
      return { result };
    });
  }

  simulate(subject: PolicySubject, id: string, raw: unknown, token: unknown) {
    return this.transaction(subject, STOCK_TRACE_REVIEW, CREATE, async (actor, session) => {
      const noticeId = validId(id),
        organizationId = oid(actor.organizationId);
      const actorId = oid(actor.id);
      const { result } = validated(SimulateNoticeDto, raw, ['result']);
      const _id = key('attempt', noticeId, actor.id, intentKey(token));
      const fingerprint = key(result);
      const notice = await this.store.findOne<Notice>(
        {
          _id: noticeId,
          organizationId,
          kind: 'notice',
          ...(actor.roles.includes(Role.MANAGER) ? {} : { recipientId: actorId }),
        },
        { session },
      );
      if (!notice) throw missing();
      const replay = await this.store.findOne<NoticeAttempt>(
        { _id, organizationId, kind: 'attempt' },
        { session },
      );
      if (replay) {
        if (replay.fingerprint !== fingerprint) throw conflict();
        return { result: replay.result };
      }
      if (notice.state !== 'pending' && notice.state !== 'failed') throw conflict();
      const eligible = (await this.owners(organizationId, session, notice.recipientId)).length > 0;
      const state = !eligible
        ? 'ineligible'
        : result === 'acceptance'
          ? 'accepted_simulated'
          : notice.attemptIds.length + 1 >= MAX_ATTEMPTS
            ? 'final_failure'
            : 'failed';
      await this.recordNoticeAttempt(actor, session, notice, _id, fingerprint, state);
      return { result: state };
    });
  }
}
