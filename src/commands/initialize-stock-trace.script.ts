import { createConnection, mongo } from 'mongoose';
import { TRACE_COLLECTION, assertTraceStorage } from '@/features/stock-trace/stock-trace.store';

async function main() {
  const uri = process.env.STOCK_TRACE_MONGO_URL;
  if (
    !uri ||
    process.env.NODE_ENV === 'production' ||
    process.env.STOCK_RECEIPTS_SYNTHETIC !== 'true' ||
    process.env.STOCK_TRACE_SYNTHETIC !== 'true'
  )
    throw new Error('Explicit synthetic trace operator configuration required');

  const connection = await createConnection(uri, {
    autoIndex: false,
    autoCreate: false,
  }).asPromise();
  try {
    const hello = await connection.db.admin().command({ hello: 1 });
    if (typeof hello.setName !== 'string' || hello.isWritablePrimary !== true) {
      throw new Error('Writable primary required');
    }
    try {
      await connection.db.createCollection(TRACE_COLLECTION);
    } catch (error) {
      if (!(error instanceof mongo.MongoServerError && error.code === 48)) throw error;
    }
    await assertTraceStorage(connection);
    console.info('Synthetic trace storage verified; no fixture entries created.');
  } finally {
    await connection.close();
  }
}

if (require.main === module) {
  void main().catch(() => {
    console.error('Synthetic trace initialization failed; no automatic repair performed.');
    process.exitCode = 1;
  });
}
