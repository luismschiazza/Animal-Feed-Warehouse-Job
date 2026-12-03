import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { MongooseModule, getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcryptjs';
import { Connection } from 'mongoose';
import * as assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { AuditContext } from '@/common/audit/audit-context.service';
import { AuditEvent } from '@/common/audit/security-audit.schema';
import { AuthorizationModule } from '@/common/authorization/authorization.module';
import { AuthModule } from '@/features/auth/auth.module';
import { SESSION_LIMIT_APPLICATION } from '@/features/auth/schemas/session-limit-revision.schema';
import { ProductsModule } from '@/features/products/products.module';
import { StockLocationsModule } from '@/features/stock-locations/stock-locations.module';
import { StockReceiptsModule } from '@/features/stock-receipts/stock-receipts.module';

async function mustDeny(operation: () => Promise<unknown>) {
  await assert.rejects(operation, (error: { code?: number }) => error.code === 13);
}

async function main() {
  const input = process.env.AUDIT_TEST_ADMIN_URL;
  if (!input) throw new Error('Explicit disposable authenticated MongoDB required');
  const selected = new URL(input);
  if (selected.protocol !== 'mongodb:' || !['localhost', '127.0.0.1'].includes(selected.hostname))
    throw new Error('Dedicated local MongoDB required');
  const database = `products_acl_test_${randomUUID().replace(/-/g, '')}`;
  selected.pathname = '/' + database;
  selected.searchParams.set('authSource', 'admin');
  const moduleFor = (uri: string) =>
    Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          load: [
            () => ({
              JWT_SECRET: 'disposable-products-operations-secret',
              STOCK_RECEIPTS_SYNTHETIC: 'true',
            }),
          ],
        }),
        MongooseModule.forRoot(uri, { dbName: database, autoCreate: false, autoIndex: false }),
        EventEmitterModule.forRoot(),
        AuthModule,
        AuthorizationModule,
        ProductsModule,
        StockLocationsModule,
        StockReceiptsModule,
      ],
    }).compile();
  const operator = await moduleFor(selected.toString());
  const admin = operator.get<Connection>(getConnectionToken());
  let app: INestApplication;
  try {
    for (const model of Object.values(admin.models)) {
      await model.createCollection();
      await model.createIndexes();
    }
    await admin.models.SessionSerialization.create({
      _id: SESSION_LIMIT_APPLICATION,
      sequence: 0,
      serverNow: new Date(),
    });
    const password = randomBytes(24).toString('hex');
    const user = await admin.models.User.create({
      name: 'Disposable manager',
      email: 'products-acl@example.test',
      password: await bcrypt.hash(password, 4),
      status: 'active',
      roles: ['CUSTOMER'],
    });
    const org = await admin.models.Organization.create({ name: 'Disposable catalog' });
    await admin.models.OrganizationMembership.create({
      userId: user._id,
      organizationId: org._id,
      roles: ['MANAGER'],
      status: 'active',
    });
    const resource = (collection: string, actions: string[]) => ({
      resource: { db: database, collection },
      actions,
    });
    await admin.db.command({
      createRole: 'products_runtime',
      roles: [],
      privileges: [
        ...['users', 'organizations', 'organization_memberships'].map((c) => resource(c, ['find'])),
        ...['security_audit_events', 'auth_session_revocations', 'session_limit_revisions'].map(
          (c) => resource(c, ['find', 'insert', 'listIndexes']),
        ),
        resource('auth_sessions', ['find', 'insert', 'update', 'listIndexes']),
        resource('session_serialization', ['find', 'update', 'listIndexes']),
        resource('session_replacement_challenges', ['find', 'insert', 'update', 'listIndexes']),
        resource('products', ['find', 'insert', 'update', 'listIndexes']),
        resource('stocklocations', ['find', 'insert', 'listIndexes']),
        resource('stockreceipts', ['find', 'insert', 'listIndexes']),
        resource('stockbalances', ['find', 'insert', 'update', 'listIndexes']),
      ],
    });
    const runtimePassword = randomBytes(32).toString('hex');
    await admin.db.command({
      createUser: 'products_runtime',
      pwd: runtimePassword,
      roles: [{ role: 'products_runtime', db: database }],
    });
    const uri = new URL(selected);
    uri.username = 'products_runtime';
    uri.password = runtimePassword;
    uri.searchParams.set('authSource', database);
    const runtime = await moduleFor(uri.toString());
    const writer = runtime.get<Connection>(getConnectionToken());
    app = runtime.createNestApplication();
    app.useLogger(false);
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    const context = app.get(AuditContext);
    app.use((req, _res, next) => context.run(req, next));
    await app.listen(0, '127.0.0.1');
    const http = () => request(app.getHttpServer());
    const login = await http()
      .post('/api/auth/login')
      .send({ email: 'products-acl@example.test', password, organizationId: org.id });
    assert.equal(login.status, 201);
    const token = login.body.access_token;
    const created = await http().post('/api/products').auth(token, { type: 'bearer' }).send({
      sku: 'ACL-FEED',
      name: 'Disposable feed',
      category: 'feed',
      targetSpecies: 'dog',
      saleUnit: 'kg',
      priceCents: 1000,
    });
    assert.equal(created.status, 201);
    assert.equal(
      (await http().get('/api/products').auth(token, { type: 'bearer' })).body.items.length,
      1,
    );
    assert.equal(
      (
        await http()
          .patch('/api/products/' + created.body.id)
          .auth(token, { type: 'bearer' })
          .send({ priceCents: 1200 })
      ).status,
      200,
    );
    assert.equal(
      (
        await http()
          .delete('/api/products/' + created.body.id)
          .auth(token, { type: 'bearer' })
      ).status,
      200,
    );
    assert.ok((await admin.models.Product.findById(created.body.id)).archivedAt);
    assert.equal(
      await admin.models.SecurityAuditRecord.countDocuments({
        event: AuditEvent.PRODUCT,
        result: 'allowed',
      }),
      3,
    );
    await mustDeny(() => writer.models.Product.collection.deleteMany({}));
    await mustDeny(() => writer.models.Product.collection.dropIndex('product_org_sku_unique'));
    await mustDeny(() => writer.models.Product.collection.createIndex({ name: 1 }));
    await mustDeny(() =>
      writer.models.SecurityAuditRecord.collection.updateOne({}, { $set: { result: 'denied' } }),
    );
    await mustDeny(() => writer.models.SecurityAuditRecord.collection.deleteMany({}));
    const location = await http()
      .post('/api/stock-locations')
      .auth(token, { type: 'bearer' })
      .send({ code: 'balcao', name: 'Balcão' });
    assert.equal(location.status, 201);
    const listed = await http().get('/api/stock-locations').auth(token, { type: 'bearer' });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body, { items: [location.body], nextCursor: null });
    assert.equal(
      await admin.models.SecurityAuditRecord.countDocuments({
        event: AuditEvent.STOCK_LOCATION,
        result: 'allowed',
        targetId: location.body.id,
      }),
      1,
    );
    const locations = writer.models.StockLocation.collection;
    await mustDeny(() => locations.updateOne({}, { $set: { status: 'inactive' } }));
    await mustDeny(() => locations.deleteMany({}));
    await mustDeny(() => locations.dropIndex('stock_location_org_code_unique'));
    await mustDeny(() => locations.createIndex({ name: 1 }));
    assert.equal(await admin.models.StockLocation.countDocuments(), 1);
    console.info(
      'PASS stock location HTTP create/list with restricted Mongo runtime; update/delete/DDL denied.',
    );
    assert.equal(await admin.models.Product.countDocuments(), 1);
    const bulk = await http().post('/api/products').auth(token, { type: 'bearer' }).send({
      sku: 'ACL-BULK',
      name: 'Synthetic bulk',
      category: 'feed',
      targetSpecies: 'dog',
      saleUnit: 'kg',
      priceCents: 1000,
    });
    assert.equal(bulk.status, 201);
    const intent = randomUUID();
    const received = await http()
      .post('/api/stock-receipts')
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', intent)
      .send({
        productId: bulk.body.id,
        locationId: location.body.id,
        quantity: 2350,
      });
    assert.equal(received.status, 201);
    const lookup = await http()
      .get('/api/stock-receipts/by-intent')
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', intent);
    assert.equal(lookup.status, 200);
    assert.deepEqual(lookup.body, received.body);
    const investigation = await http()
      .post('/api/stock-receipt-investigations/resolve')
      .auth(token, { type: 'bearer' })
      .send({
        caseId: randomUUID(),
        originalActorId: user.id,
        intentId: intent,
      });
    assert.equal(investigation.status, 200);
    assert.deepEqual(investigation.body, { status: 'confirmed', receipt: received.body });
    assert.equal(
      await admin.models.SecurityAuditRecord.countDocuments({
        event: AuditEvent.STOCK_RECEIPT_INVESTIGATION,
        result: 'allowed',
      }),
      1,
    );
    console.info('PASS exact stock investigation with restricted Mongo ACL and synchronous audit.');
    const physical = await http()
      .get('/api/stock-balances?productId=' + bulk.body.id)
      .auth(token, { type: 'bearer' });
    assert.equal(physical.status, 200);
    assert.equal(physical.body.total, '2350');
    assert.equal(
      await admin.models.SecurityAuditRecord.countDocuments({
        event: AuditEvent.STOCK_RECEIPT,
        result: 'allowed',
        targetId: received.body.id,
      }),
      1,
    );
    await mustDeny(() =>
      writer.models.StockReceipt.collection.updateOne({}, { $set: { quantity: 1 } }),
    );
    await mustDeny(() => writer.models.StockReceipt.collection.deleteMany({}));
    await mustDeny(() => writer.models.StockBalance.collection.deleteMany({}));
    await mustDeny(() =>
      writer.models.StockReceipt.collection.dropIndex('stock_receipt_org_actor_intent'),
    );
    await mustDeny(() => writer.models.StockBalance.collection.createIndex({ quantity: 1 }));
    console.info(
      'PASS synthetic stock receipt/lookup/balance under restricted Mongo ACL; ledger mutation, delete and DDL denied.',
    );
    console.info(
      'PASS products HTTP CRUD + atomic completion events with restricted authenticated runtime; product delete/DDL and audit update/delete denied.',
    );
  } finally {
    if (app) await app.close();
    if (admin.name === database) {
      await admin.db.command({ dropAllUsersFromDatabase: 1 });
      await admin.db.command({ dropAllRolesFromDatabase: 1 });
      await admin.dropDatabase();
    }
    await operator.close();
  }
}
void main().catch(() => {
  console.error('Product operations smoke failed; no credentials logged.');
  process.exitCode = 1;
});
