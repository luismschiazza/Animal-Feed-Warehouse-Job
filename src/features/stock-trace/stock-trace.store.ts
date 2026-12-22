import { Connection, Types } from 'mongoose';

export const TRACE_COLLECTION = 'synthetic_stock_trace';
type Observation = { lot: string | null; expiry: string | null };
type Stamp = { _id: string; organizationId: Types.ObjectId; actorId: Types.ObjectId; at: Date };
export type ExpiryBasis = { version: 1; timeZone: string; day: string };
export type ExpiryZone = Stamp & { kind: 'expiry-zone'; version: 1; timeZone: string };
type Movement = Stamp & {
  expiryBasis?: ExpiryBasis;
  productId: Types.ObjectId;
  locationId: Types.ObjectId;
  quantity: number;
  unit: 'unit' | 'g';
};
export type TraceReceipt = Movement & {
  kind: 'receipt';
  fingerprint: string;
  label: Observation;
  document: Observation;
  reasons: string[];
  result: 'blocked' | 'verified';
};
export type Regularization = Movement & {
  kind: 'regularization';
  receiptId: string;
  fingerprint: string;
  lot: string;
  expiry: string;
  reason: string;
  result: 'verified';
  noticeIds: string[];
};
export type NoticeState =
  | 'pending'
  | 'failed'
  | 'final_failure'
  | 'accepted_simulated'
  | 'ineligible'
  | 'lab_claimed'
  | 'submission_unconfirmed';
export type Notice = Stamp & {
  kind: 'notice';
  regularizationId: string;
  recipientId: Types.ObjectId;
  state: NoticeState;
  attemptIds: string[];
};
export type NoticeAttempt = Stamp & {
  kind: 'attempt';
  noticeId: string;
  fingerprint: string;
  result: Exclude<NoticeState, 'pending'>;
};
export type TraceEntry = TraceReceipt | Regularization | Notice | NoticeAttempt | ExpiryZone;

export const traceCollection = (conn: Connection) =>
  conn.db.collection<TraceEntry>(TRACE_COLLECTION);

export async function assertTraceStorage(conn: Connection) {
  // Prevent insert into an absent collection (including Mongo's implicit creation).
  const indexes = await traceCollection(conn).listIndexes({ maxTimeMS: 3000 }).toArray();
  if (!indexes.some((index) => index.name === '_id_' && index.key._id === 1)) {
    throw new Error('Synthetic trace storage has not been initialized');
  }
}
