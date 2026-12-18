import { mongo } from 'mongoose';
import type { ClientSession } from 'mongoose';
import { AsyncLocalStorage } from 'node:async_hooks';

export type DatabaseWork = 'transaction' | 'session_cleanup' | 'audit_write' | 'audit_staged';
type Outcome = 'acknowledged' | 'staged' | 'failed' | 'commit_unknown';
type Begin = (work: DatabaseWork) => (outcome: Outcome) => void;
const tracking = new AsyncLocalStorage<Begin>();

export function runWithDatabaseTracking<T>(begin: Begin, work: () => T): T {
  return tracking.run(begin, work);
}

export async function observeDatabaseWork<T>(work: DatabaseWork, execute: () => Promise<T>) {
  const finish = tracking.getStore()?.(work);
  let outcome: Outcome = 'failed';
  try {
    const value = await execute();
    // An insert on a session is only provisional until its transaction confirms.
    outcome = work === 'audit_staged' ? 'staged' : 'acknowledged';
    return value;
  } catch (error) {
    if (
      work === 'transaction' &&
      error instanceof mongo.MongoError &&
      error.hasErrorLabel('UnknownTransactionCommitResult')
    ) {
      outcome = 'commit_unknown';
    }
    throw error;
  } finally {
    finish?.(outcome);
  }
}

export function observedTransaction<T>(
  session: ClientSession,
  body: (session: ClientSession) => Promise<T>,
  options: Parameters<ClientSession['withTransaction']>[1],
) {
  return observeDatabaseWork('transaction', () => session.withTransaction(body, options));
}

export function observedEndSession(session: ClientSession) {
  return observeDatabaseWork('session_cleanup', () => session.endSession());
}
