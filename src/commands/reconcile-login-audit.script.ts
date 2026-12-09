import { createConnection, mongo } from 'mongoose';
import 'reflect-metadata';
import { AuditEvent } from '../common/audit/security-audit.schema';
import { isSessionId } from '../features/auth/tokens/refresh-token';

async function main() {
  const {
    AUDIT_MONGO_URL: uri,
    AUDIT_SCOPE: scope,
    AUDIT_SCOPE_ID: organization,
    AUDIT_ACTOR_ID: actor,
    AUDIT_REQUEST_ID: requestId,
  } = process.env;
  const oid = /^[a-f0-9]{24}$/i;
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  if (
    !uri ||
    !actor ||
    !oid.test(actor) ||
    !requestId ||
    !uuid.test(requestId) ||
    !(scope === 'personal'
      ? organization === undefined
      : scope === 'organization' && organization && oid.test(organization))
  ) {
    throw new Error('Explicit audit operator scope required');
  }

  const connection = createConnection(uri, {
    autoCreate: false,
    autoIndex: false,
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000,
    socketTimeoutMS: 6500,
    readPreference: 'primary',
    retryReads: false,
  });
  try {
    await connection.asPromise();
    const rows = await connection.db
      .collection<{ sessionId?: string; event: AuditEvent; membershipId?: mongo.ObjectId | null }>(
        'security_audit_events',
      )
      .find(
        {
          requestId,
          actorUserId: new mongo.ObjectId(actor),
          organizationId: organization ? new mongo.ObjectId(organization) : { $type: 'null' },
          result: 'allowed',
          $or: [
            {
              event: AuditEvent.SESSION_ADMISSION,
              phase: 'service',
              loginFinalAuditExpected: true,
              replacementFlowId: { $exists: false },
            },
            { event: AuditEvent.LOGIN, phase: 'auth', replacementFlowId: { $exists: false } },
          ],
        },
        {
          projection: { _id: 0, event: 1, sessionId: 1, membershipId: 1 },
          hint: { requestId: 1 },
          collation: { locale: 'simple' },
          readConcern: { level: 'majority' },
          readPreference: 'primary',
          maxTimeMS: 3000,
          limit: 3,
          singleBatch: true,
        },
      )
      .toArray();
    const admissions = rows.filter((row) => row.event === AuditEvent.SESSION_ADMISSION);
    const final = rows.filter((row) => row.event === AuditEvent.LOGIN);
    const [admission] = admissions;
    // A missing tenant membership is invalid, not equal to another missing membership.
    const validMembership = (value: unknown) =>
      organization ? value instanceof mongo.ObjectId : value === null;
    // No IDs in stdout. An early negative result is not proof that a write did not apply.
    if (!admissions.length && rows.length < 3) console.log('admission_not_identified');
    else if (
      admissions.length !== 1 ||
      !isSessionId(admission.sessionId) ||
      !validMembership(admission.membershipId) ||
      final.length > 1 ||
      (final.length === 1 &&
        (!validMembership(final[0].membershipId) ||
          final[0].sessionId !== admission.sessionId ||
          final[0].membershipId?.toHexString() !== admission.membershipId?.toHexString()))
    ) {
      console.log('ambiguous');
    } else console.log(final.length === 1 ? 'final_confirmed' : 'final_unconfirmed_now');
  } finally {
    await connection.close();
  }
}

main().catch(() => {
  console.error('Login audit reconciliation unavailable; no writes performed.');
  process.exitCode = 1;
});
