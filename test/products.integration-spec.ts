import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { MongooseModule, getConnectionToken } from '@nestjs/mongoose';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcryptjs';
import { Connection, Model, Types } from 'mongoose';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as request from 'supertest';
import { AuditContext } from '@/common/audit/audit-context.service';
import { AuditEvent } from '@/common/audit/security-audit.schema';
import { AuthorizationModule } from '@/common/authorization/authorization.module';
import { PolicyAction, PolicyResource, PolicySubject } from '@/common/authorization/policy.types';
import { ScopedResourcesService } from '@/common/authorization/scoped-resources.service';
import { AccountStatus } from '@/common/enums/account-status.enum';
import { Role } from '@/common/enums/role.enum';
import { AuthModule } from '@/features/auth/auth.module';
import { SESSION_LIMIT_APPLICATION } from '@/features/auth/schemas/session-limit-revision.schema';
import { TargetSpecies } from '@/features/products/dtos/validation/create-product.dto';
import { ProductsModule } from '@/features/products/products.module';
import { ProductsService } from '@/features/products/services/products.service';
import { StockLocationsModule } from '@/features/stock-locations/stock-locations.module';
import { StockLocationsService } from '@/features/stock-locations/stock-locations.service';
import { StockReceiptsModule } from '@/features/stock-receipts/stock-receipts.module';
import { StockReceiptsService } from '@/features/stock-receipts/stock-receipts.service';
import * as civilValidity from '@/features/stock-trace/civil-validity';
import { StockTraceLabMail } from '@/features/stock-trace/stock-trace-lab-mail';
import { StockTraceModule } from '@/features/stock-trace/stock-trace.module';
import { TRACE_COLLECTION, traceCollection } from '@/features/stock-trace/stock-trace.store';

describe('Store products — real HTTP, original authentication and two Mongo pools', () => {
  const database = `products_test_${randomUUID().replace(/-/g, '')}`;
  const password = 'disposable-product-password';
  let apps: INestApplication[],
    db: Connection,
    uid: Types.ObjectId,
    a: Types.ObjectId,
    b: Types.ObjectId;
  let tokenA: string, tokenB: string, sessionA: string;
  const model = (name: string): Model<any> => db.models[name];
  const product = (patch = {}) => ({
    sku: 'racao-cao-15kg',
    name: 'Ração para cão adulto',
    category: 'feed',
    targetSpecies: 'dog',
    saleUnit: 'unit',
    priceCents: 18990,
    packageWeightGrams: 15000,
    brand: 'Marca de teste',
    ...patch,
  });
  const http = (i = 0) => request(apps[i].getHttpServer());
  const login = (org: Types.ObjectId | null = a) =>
    http()
      .post('/api/auth/login')
      .send({
        email: 'products@example.test',
        password,
        ...(org ? { organizationId: org.toString() } : {}),
      });
  const post = (data = product(), token = tokenA, i = 0) =>
    http(i).post('/api/products').auth(token, { type: 'bearer' }).send(data);
  const get = (id: string, token = tokenA) =>
    http()
      .get('/api/products/' + id)
      .auth(token, { type: 'bearer' });
  const patch = (id: string, data: object, token = tokenA, i = 0) =>
    http(i)
      .patch('/api/products/' + id)
      .auth(token, { type: 'bearer' })
      .send(data);
  const archive = (id: string, token = tokenA) =>
    http()
      .delete('/api/products/' + id)
      .auth(token, { type: 'bearer' });
  const subject = async (): Promise<PolicySubject> => ({
    id: uid.toString(),
    sessionId: sessionA,
    roles: [Role.SYSTEM_ADMIN],
    status: AccountStatus.ACTIVE,
    organizationId: a.toString(),
    membershipId: (
      await model('OrganizationMembership').findOne({ userId: uid, organizationId: a })
    ).id,
    organizationStatus: 'active',
    membershipStatus: 'active',
  });

  async function instance() {
    const uri = process.env.SESSIONS_TEST_MONGO_URL;
    if (!uri)
      throw new Error(
        'Explicit disposable SESSIONS_TEST_MONGO_URL required, no dotenv or real fallback',
      );
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          load: [
            () => ({
              JWT_SECRET: 'disposable-product-jwt-secret',
              STOCK_RECEIPTS_SYNTHETIC: 'true',
            }),
          ],
        }),
        MongooseModule.forRoot(uri, {
          dbName: database,
          autoCreate: false,
          autoIndex: false,
          serverSelectionTimeoutMS: 5000,
        }),
        EventEmitterModule.forRoot(),
        AuthModule,
        AuthorizationModule,
        ProductsModule,
        StockLocationsModule,
        StockReceiptsModule,
        StockTraceModule,
      ],
    }).compile();
    const connection = module.get<Connection>(getConnectionToken());
    // Deliberate disposable operator setup, not DDL by product runtime.
    for (const m of Object.values(connection.models)) {
      await m.createCollection();
      await m.createIndexes();
    }
    if (!(await connection.models.SessionSerialization.exists({ _id: SESSION_LIMIT_APPLICATION })))
      await connection.models.SessionSerialization.create({
        _id: SESSION_LIMIT_APPLICATION,
        sequence: 0,
        serverNow: new Date(),
      });
    const app = module.createNestApplication();
    app.useLogger(false);
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    const context = app.get(AuditContext);
    app.use((req, res, next) =>
      context.run(req, () => {
        res.setHeader('X-Request-Id', context.get().requestId);
        next();
      }),
    );
    await app.listen(0, '127.0.0.1');
    return app;
  }
  beforeAll(async () => {
    // Compile this checkout explicitly: the CI development image has no preexisting dist.
    execFileSync(process.execPath, ['scripts/build-with-tsc.cjs'], {
      cwd: process.cwd(),
      stdio: 'pipe',
      timeout: 30000,
    });
    apps = [await instance(), await instance()];
    db = apps[0].get(getConnectionToken());
  });
  beforeEach(async () => {
    for (const name of [
      'Product',
      'StockLocation',
      'StockReceipt',
      'StockBalance',
      'AuthSession',
      'SessionRevocation',
      'SessionLimitRevision',
      'SecurityAuditRecord',
      'OrganizationMembership',
      'Organization',
      'User',
    ])
      await model(name).deleteMany({});
    uid = (
      await model('User').create({
        name: 'Catalog manager',
        email: 'products@example.test',
        password: await bcrypt.hash(password, 4),
        status: 'active',
        roles: ['CUSTOMER'],
      })
    )._id;
    a = (await model('Organization').create({ name: 'Loja A' }))._id;
    b = (await model('Organization').create({ name: 'Loja B' }))._id;
    for (const organizationId of [a, b])
      await model('OrganizationMembership').create({
        userId: uid,
        organizationId,
        status: 'active',
        roles: ['MANAGER'],
      });
    const first = await login(a);
    expect(first.status).toBe(201);
    tokenA = first.body.access_token;
    sessionA = first.body.session_id;
    const other = await login(b);
    expect(other.status).toBe(201);
    tokenB = other.body.access_token;
  });
  afterAll(async () => {
    if (db?.name === database) await db.dropDatabase();
    for (const app of apps ?? []) await app.close();
  });

  it.each([
    ['disciplines', 'Discipline'],
    ['attendances', 'Attendance'],
    ['grades', 'Grade'],
    ['meetings', 'Meeting'],
  ])('does not expose %s or modify preserved legacy documents', async (collection, modelName) => {
    const records = db.db.collection(collection);
    const sentinel = { _id: new Types.ObjectId(), note: 'legacy fixture' };
    await records.insertOne(sentinel);
    try {
      expect(db.models[modelName]).toBeUndefined();
      const root = `/api/${collection}`;
      const item = `${root}/${sentinel._id}`;
      await http().get(root).auth(tokenA, { type: 'bearer' }).expect(404);
      await http().post(root).auth(tokenA, { type: 'bearer' }).send({ name: 'new' }).expect(404);
      await http().get(item).auth(tokenA, { type: 'bearer' }).expect(404);
      await http()
        .patch(item)
        .auth(tokenA, { type: 'bearer' })
        .send({ note: 'changed' })
        .expect(404);
      await http().delete(item).auth(tokenA, { type: 'bearer' }).expect(404);
      expect(await records.findOne({ _id: sentinel._id })).toEqual(sentinel);
      expect(await records.countDocuments()).toBe(1);
    } finally {
      // Only this disposable test's record; no collection cleanup in application code.
      await records.deleteOne({ _id: sentinel._id });
    }
  });

  describe('synthetic stock trace', () => {
    const base = '/api/stock-trace';
    const previous = {
      receipts: process.env.STOCK_RECEIPTS_SYNTHETIC,
      trace: process.env.STOCK_TRACE_SYNTHETIC,
      lab: process.env.STOCK_TRACE_MAIL_LAB,
    };
    const declaration = { lot: '123-AB', expiry: '2099-02-28' };
    const verified = { ...declaration, reason: 'Checked label and synthetic source document' };
    const operator = () => traceCollection(db);
    const send = (path: string, body: object, token = tokenA, key = randomUUID(), pool = 0) =>
      http(pool)
        .post(base + path)
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', key)
        .send(body);
    const inspect = (id: string, token = tokenA) =>
      http().get(`${base}/receipts/${id}`).auth(token, { type: 'bearer' });
    const receive = (dto: object, token = tokenA, key = randomUUID()) =>
      send('/receipts', dto, token, key);
    const review = (id: string, token = tokenA, key = randomUUID(), dto = verified, pool = 0) =>
      send(`/receipts/${id}/regularize`, dto, token, key, pool);
    const notify = (id: string, result: string, key = randomUUID(), pool = 0) =>
      send(`/notices/${id}/simulate`, { result }, tokenA, key, pool);
    const labSubmit = (id: string, token = tokenA, pool = 0) =>
      http(pool).post(`${base}/notices/${id}/submit-lab`).auth(token, { type: 'bearer' });

    async function stock(token = tokenA) {
      const p = await post(product(), token);
      const l = await http()
        .post('/api/stock-locations')
        .auth(token, { type: 'bearer' })
        .send({ code: 'BALCAO', name: 'Balcão rastreado' });
      expect([p.status, l.status]).toEqual([201, 201]);
      return { productId: p.body.id, locationId: l.body.id, quantity: 2 };
    }

    async function member(role: Role, orgs = [a]) {
      const email = `member-${randomUUID()}@example.test`;
      const user = await model('User').create({
        name: 'Trace fixture member',
        email,
        password: await bcrypt.hash(password, 4),
        status: 'active',
        roles: [Role.CUSTOMER],
      });
      const tokens: string[] = [];
      for (const organizationId of orgs) {
        await model('OrganizationMembership').create({
          userId: user._id,
          organizationId,
          roles: [role],
          status: 'active',
        });
        const login = await http()
          .post('/api/auth/login')
          .send({ email, password, organizationId: organizationId.toString() });
        expect(login.status).toBe(201);
        tokens.push(login.body.access_token);
      }
      return { id: user.id as string, tokens };
    }

    async function seedZone() {
      const owner = await member(Role.ORGANIZATION_OWNER);
      expect((await send('/expiry-zone', { timeZone: 'UTC' }, owner.tokens[0])).status).toBe(200);
      await model('OrganizationMembership').deleteOne({ organizationId: a, userId: owner.id });
    }

    beforeAll(async () => {
      await db.db.createCollection(TRACE_COLLECTION);
    });
    beforeEach(async () => {
      process.env.STOCK_RECEIPTS_SYNTHETIC = 'true';
      process.env.STOCK_TRACE_SYNTHETIC = 'true';
      delete process.env.STOCK_TRACE_MAIL_LAB;
      await operator().deleteMany({});
    });
    afterEach(() => {
      if (previous.receipts === undefined) delete process.env.STOCK_RECEIPTS_SYNTHETIC;
      else process.env.STOCK_RECEIPTS_SYNTHETIC = previous.receipts;
      if (previous.trace === undefined) delete process.env.STOCK_TRACE_SYNTHETIC;
      else process.env.STOCK_TRACE_SYNTHETIC = previous.trace;
      if (previous.lab === undefined) delete process.env.STOCK_TRACE_MAIL_LAB;
      else process.env.STOCK_TRACE_MAIL_LAB = previous.lab;
    });

    it('limits immutable zone configuration to current owners, with audited concurrent replay', async () => {
      const owner = await member(Role.ORGANIZATION_OWNER, [a, b]);
      const token = owner.tokens[0],
        zone = { timeZone: 'America/Sao_Paulo' };
      expect((await send('/expiry-zone', zone)).status).toBe(403);
      for (const bad of [
        {},
        { timeZone: '+03:00' },
        { timeZone: 'Invalid/Zone' },
        { ...zone, organizationId: b.toString() },
      ]) {
        expect((await send('/expiry-zone', bad, token)).status).toBe(400);
      }
      delete process.env.STOCK_TRACE_SYNTHETIC;
      expect((await send('/expiry-zone', zone, token)).status).toBe(404);
      process.env.STOCK_TRACE_SYNTHETIC = 'true';
      const env = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        expect((await send('/expiry-zone', zone, token)).status).toBe(404);
      } finally {
        if (env === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = env;
      }
      const audit = { event: AuditEvent.STOCK_TRACE, result: 'allowed' };
      await db.db.command({
        collMod: 'security_audit_events',
        validator: { $nor: [audit] },
        validationLevel: 'strict',
      });
      try {
        expect((await send('/expiry-zone', zone, token)).status).toBe(503);
        expect(await operator().countDocuments({ kind: 'expiry-zone' })).toBe(0);
      } finally {
        await db.db.command({
          collMod: 'security_audit_events',
          validator: {},
          validationLevel: 'strict',
        });
      }
      const [first, replay] = await Promise.all([
        send('/expiry-zone', zone, token),
        send('/expiry-zone', zone, token, randomUUID(), 1),
      ]);
      expect([first.status, replay.status]).toEqual([200, 200]);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.body).toEqual(replay.body);
      expect((await send('/expiry-zone', { timeZone: 'UTC' }, token)).status).toBe(409);
      expect(await operator().countDocuments({ kind: 'expiry-zone', organizationId: a })).toBe(1);
      expect(await operator().countDocuments({ kind: 'expiry-zone', organizationId: b })).toBe(0);
      expect(
        await model('SecurityAuditRecord').countDocuments({
          ...audit,
          resource: 'stock-trace-expiry-zone',
          targetId: { $exists: true },
        }),
      ).toBe(1);
    });

    it('checks local rollover at HTTP runtime without changing history or falling back on absent/invalid zones', async () => {
      const owner = await member(Role.ORGANIZATION_OWNER, [a, b]);
      const dtoA = await stock(),
        dtoB = await stock(tokenB);
      const observed = { lot: '001A', expiry: '2028-02-29' };
      const body = (dto: typeof dtoA) => ({ ...dto, label: observed, document: observed });
      const clock = jest
        .spyOn(civilValidity, 'traceNow')
        .mockReturnValue(new Date('2028-03-01T02:59:59.999Z'));
      try {
        const key = randomUUID();
        const missingZone = await receive(body(dtoA), tokenA, key);
        expect(missingZone.status).toBe(200);
        expect(missingZone.body).toMatchObject({
          result: 'blocked',
          reasons: ['expiry_unavailable'],
        });
        expect((await review(missingZone.body.id)).status).toBe(409);
        for (const [timeZone, token] of [
          ['America/Sao_Paulo', owner.tokens[0]],
          ['UTC', owner.tokens[1]],
        ] as const) {
          expect((await send('/expiry-zone', { timeZone }, token)).status).toBe(200);
        }
        expect((await receive(body(dtoA), tokenA, key)).body).toEqual(missingZone.body);
        for (const [document, reason] of [
          [{ lot: observed.lot }, 'missing'],
          [{ ...observed, expiry: '2028-03-01' }, 'divergent'],
        ] as const) {
          const uncertain = await receive({ ...body(dtoA), document });
          expect(uncertain.status).toBe(200);
          expect(uncertain.body).toMatchObject({ result: 'blocked', reasons: [reason] });
          expect((await inspect(uncertain.body.id)).body.currentExpiry).toBe('undetermined');
        }
        const reviewed = await review(missingZone.body.id, tokenA, randomUUID(), {
          ...observed,
          reason: verified.reason,
        });
        expect(reviewed.status).toBe(200);
        const checked = await receive(body(dtoA));
        expect(checked.body).toMatchObject({
          result: 'verified',
          expiryBasis: { day: '2028-02-29', timeZone: 'America/Sao_Paulo' },
        });
        expect((await receive(body(dtoB), tokenB)).body).toMatchObject({
          result: 'blocked',
          reasons: ['expired'],
        });
        const initial = await inspect(checked.body.id);
        expect(initial.body.currentExpiry).toBe('within_label_date');
        // In this fixture only, remove the basis to represent a verified pre-migration event.
        await operator().updateOne({ _id: checked.body.id }, { $unset: { expiryBasis: '' } });
        expect((await inspect(checked.body.id)).body.currentExpiry).toBe('undetermined');
        await operator().updateOne(
          { _id: checked.body.id },
          { $set: { expiryBasis: checked.body.expiryBasis } },
        );
        clock.mockReturnValue(new Date('2028-03-01T03:00:00.000Z'));
        const expired = await inspect(checked.body.id);
        expect(expired.body.currentExpiry).toBe('expired');
        expect(expired.body.receipt).toEqual(initial.body.receipt);
        expect((await inspect(missingZone.body.id)).body).toMatchObject({
          currentExpiry: 'expired',
          regularization: reviewed.body,
        });
        expect((await receive(body(dtoA))).body).toMatchObject({
          result: 'blocked',
          reasons: ['expired'],
        });
        await operator().updateOne(
          { kind: 'expiry-zone', organizationId: a },
          { $set: { timeZone: 'Invalid/Zone' } },
        );
        expect((await inspect(checked.body.id)).body.currentExpiry).toBe('undetermined');
        const unavailable = await receive(body(dtoA));
        expect(unavailable.body).toMatchObject({
          result: 'blocked',
          reasons: ['expiry_unavailable'],
        });
        expect((await review(unavailable.body.id)).status).toBe(409);
        expect(await model('StockBalance').countDocuments()).toBe(0);
      } finally {
        clock.mockRestore();
      }
    });

    it('separates verified, absent, conflicting and expired observations without affecting legacy stock', async () => {
      await seedZone();
      const dto = await stock();
      const idempotency = randomUUID();
      const absent = await receive(dto, tokenA, idempotency);
      expect(absent.status).toBe(200);
      expect(absent.body).toMatchObject({
        actorId: uid.toString(),
        organizationId: a.toString(),
        result: 'blocked',
        reasons: ['missing'],
      });
      expect((await receive(dto, tokenA, idempotency)).body).toEqual(absent.body);
      expect((await receive({ ...dto, quantity: 3 }, tokenA, idempotency)).status).toBe(409);
      const valid = await receive({ ...dto, label: declaration, document: declaration });
      expect(valid.status).toBe(200);
      expect(valid.body).toMatchObject({ result: 'verified', reasons: [] });
      const conflicting = await receive({
        ...dto,
        label: declaration,
        document: { ...declaration, lot: 'DIFFERENT' },
      });
      expect(conflicting.body).toMatchObject({ result: 'blocked', reasons: ['divergent'] });
      const expiry = { ...declaration, expiry: '2020-02-29' };
      const expired = await receive({ ...dto, label: expiry, document: expiry });
      expect(expired.body).toMatchObject({ result: 'blocked', reasons: ['expired'] });
      expect((await review(expired.body.id)).status).toBe(409);
      expect((await receive({ ...dto, label: { expiry: '2099-02-29' } })).status).toBe(400);
      expect((await receive({ ...dto, label: null })).status).toBe(400);
      expect((await receive({ ...dto, actorId: uid.toString() })).status).toBe(400);
      expect((await receive(dto, tokenB)).status).toBe(404);
      expect(await model('StockBalance').countDocuments()).toBe(0);
      expect(await model('StockReceipt').countDocuments()).toBe(0);
      const legacy = await http()
        .post('/api/stock-receipts')
        .auth(tokenA, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send(dto);
      expect(legacy.status).toBe(201);
      expect(
        (
          await http()
            .get(`/api/stock-balances?productId=${dto.productId}&locationId=${dto.locationId}`)
            .auth(tokenA, { type: 'bearer' })
        ).body.total,
      ).toBe('2');
      delete process.env.STOCK_TRACE_SYNTHETIC;
      expect((await receive(dto)).status).toBe(404);
    });

    it('authorizes current roles, fans out only to owners of the receipt tenant, and preserves the original under races', async () => {
      await seedZone();
      const dto = await stock();
      const owner1 = await member(Role.ORGANIZATION_OWNER, [a, b]);
      const owner2 = await member(Role.ORGANIZATION_OWNER);
      await member(Role.ORGANIZATION_OWNER, [b]);
      const operatorUser = await member(Role.INVENTORY_OPERATOR);
      const response = await receive(dto, operatorUser.tokens[0]);
      expect(response.status).toBe(200);
      const id = response.body.id;
      expect(response.body.actorId).toBe(operatorUser.id);
      expect((await review(id, operatorUser.tokens[0])).status).toBe(403);
      expect((await inspect(id, operatorUser.tokens[0])).status).toBe(403);
      expect((await review(id, tokenB)).status).toBe(404);
      const original = await operator().findOne({ _id: id });
      const reviewKey = randomUUID();
      const replies = await Promise.all([
        review(id, tokenA, reviewKey),
        review(id, tokenA, reviewKey, verified, 1),
      ]);
      expect(replies.map((res) => res.status)).toEqual([200, 200]);
      expect(replies[0].body).toEqual(replies[1].body);
      expect(replies[0].body).toMatchObject({
        receiptId: id,
        actorId: uid.toString(),
        ...verified,
      });
      expect((await review(id)).status).toBe(409);
      expect(await operator().findOne({ _id: id })).toEqual(original);
      const manager = await inspect(id);
      expect(manager.status).toBe(200);
      expect(manager.body.notices.map((n) => n.recipientId).sort()).toEqual(
        [owner1.id, owner2.id].sort(),
      );
      const own = await inspect(id, owner1.tokens[0]);
      expect(own.body.notices.map((n) => n.recipientId)).toEqual([owner1.id]);
      expect((await inspect(id, owner1.tokens[1])).status).toBe(404);
      const formerlyAllowed = await receive(dto);
      await model('OrganizationMembership').updateOne(
        { userId: uid, organizationId: a },
        { $set: { roles: [Role.INVENTORY_OPERATOR] } },
      );
      expect((await review(formerlyAllowed.body.id)).status).toBe(403);
    });

    it('leaves regularization and outbox absent on audit or intent write rejection, then recovers', async () => {
      await seedZone();
      const dto = await stock();
      const initial = await receive(dto);
      expect(initial.status).toBe(200);
      const id = initial.body.id,
        key = randomUUID();
      expect((await review(id)).status).toBe(409); // no active owners
      await member(Role.ORGANIZATION_OWNER);
      for (const [collection, validator] of [
        ['security_audit_events', { $nor: [{ event: AuditEvent.STOCK_TRACE, result: 'allowed' }] }],
        [TRACE_COLLECTION, { kind: { $ne: 'notice' } }],
      ] as const) {
        await db.db.command({ collMod: collection, validator, validationLevel: 'strict' });
        try {
          expect((await review(id, tokenA, key)).status).toBe(503);
          expect(await operator().countDocuments({ kind: { $ne: 'expiry-zone' } })).toBe(1);
          expect((await inspect(id)).body.regularization).toBeNull();
        } finally {
          await db.db.command({ collMod: collection, validator: {}, validationLevel: 'strict' });
        }
      }
      const committed = await review(id, tokenA, key);
      expect(committed.status).toBe(200);
      expect(
        await operator().countDocuments({ kind: 'notice', state: 'pending', organizationId: a }),
      ).toBe(1);
      expect(await operator().countDocuments({ kind: 'regularization' })).toBe(1);
      expect(
        await model('SecurityAuditRecord').countDocuments({
          event: AuditEvent.STOCK_TRACE,
          result: 'allowed',
          phase: 'service',
          targetId: committed.body.id.slice(0, 24),
        }),
      ).toBe(1);
    });

    it('rechecks manager authority at transaction entry after a previously authorized request', async () => {
      await seedZone();
      const owner = await member(Role.ORGANIZATION_OWNER);
      const receipt = await receive(await stock());
      expect(receipt.status).toBe(200);
      const resources = apps[0].get(ScopedResourcesService);
      const realAuthorize = resources.authorize.bind(resources);
      const revoke = jest
        .spyOn(resources, 'authorize')
        .mockImplementationOnce(realAuthorize) // HTTP guard
        .mockImplementationOnce(async (...args) => {
          const authorized = await realAuthorize(...args);
          await model('OrganizationMembership').updateOne(
            { organizationId: a, userId: uid },
            { $set: { roles: [Role.INVENTORY_OPERATOR] } },
          );
          return authorized;
        });
      try {
        expect((await review(receipt.body.id)).status).toBe(403);
        expect(revoke).toHaveBeenCalledTimes(3);
      } finally {
        revoke.mockRestore();
      }
      const read = await inspect(receipt.body.id, owner.tokens[0]);
      expect(read.status).toBe(200);
      expect(read.body.regularization).toBeNull();
      expect(read.body.notices).toEqual([]);
    });

    it('persists failed attempts and one simulated acceptance, while stale owners receive no acceptance', async () => {
      await seedZone();
      const dto = await stock();
      const owner1 = await member(Role.ORGANIZATION_OWNER),
        owner2 = await member(Role.ORGANIZATION_OWNER);
      const id = (await receive(dto)).body.id;
      expect((await review(id)).status).toBe(200);
      const context = await inspect(id);
      const notice = context.body.notices.find((n) => n.recipientId === owner1.id).id;
      const stale = context.body.notices.find((n) => n.recipientId === owner2.id).id;
      const retryKey = randomUUID();
      expect((await notify(notice, 'failure', retryKey)).body).toEqual({ result: 'failed' });
      expect((await notify(notice, 'failure', retryKey)).body).toEqual({ result: 'failed' });
      expect((await notify(notice, 'acceptance', retryKey)).status).toBe(409);
      expect(
        (await send(`/notices/${notice}/simulate`, { result: 'acceptance' }, tokenB)).status,
      ).toBe(404);
      expect(
        (await send(`/notices/${notice}/simulate`, { result: 'acceptance' }, owner2.tokens[0]))
          .status,
      ).toBe(404);
      const outcomes = await Promise.all([
        notify(notice, 'acceptance'),
        notify(notice, 'acceptance', randomUUID(), 1),
      ]);
      expect(outcomes.map((r) => r.status).sort()).toEqual([200, 409]);
      await model('OrganizationMembership').updateOne(
        { organizationId: a, userId: owner2.id },
        { $set: { status: 'revoked' } },
      );
      expect((await inspect(id, owner2.tokens[0])).status).toBe(403);
      expect((await notify(stale, 'acceptance')).body).toEqual({ result: 'ineligible' });
      const attempts = (await inspect(id)).body.notices.find((n) => n.id === notice).attempts;
      expect(attempts.map((attempt) => attempt.result)).toEqual(['failed', 'accepted_simulated']);
      expect(await operator().countDocuments({ kind: 'attempt' })).toBe(3);
      expect(await operator().countDocuments({ kind: 'regularization' })).toBe(1);
    });

    async function labFixture() {
      await seedZone();
      const own = await member(Role.ORGANIZATION_OWNER);
      const other = await member(Role.ORGANIZATION_OWNER, [a, b]);
      await member(Role.ORGANIZATION_OWNER, [b]);
      const receipt = await receive(await stock());
      expect(receipt.status).toBe(200);
      expect((await review(receipt.body.id)).status).toBe(200);
      const notices = (await inspect(receipt.body.id)).body.notices;
      expect(notices.map((n) => n.recipientId).sort()).toEqual([own.id, other.id].sort());
      return {
        own,
        other,
        noticeId: notices.find((n) => n.recipientId === own.id).id as string,
        staleId: notices.find((n) => n.recipientId === other.id).id as string,
      };
    }

    it('lab mail refuses disabled, production, foreign, and stale recipients', async () => {
      const { other, noticeId, staleId } = await labFixture();
      const transport = jest.spyOn(StockTraceLabMail.prototype, 'submit');
      const env = process.env.NODE_ENV;
      try {
        expect((await labSubmit(noticeId)).status).toBe(404);
        process.env.STOCK_TRACE_MAIL_LAB = 'true';
        for (const flag of ['STOCK_RECEIPTS_SYNTHETIC', 'STOCK_TRACE_SYNTHETIC']) {
          delete process.env[flag];
          expect((await labSubmit(noticeId)).status).toBe(404);
          process.env[flag] = 'true';
        }
        process.env.NODE_ENV = 'production';
        expect((await labSubmit(noticeId)).status).toBe(404);
        process.env.NODE_ENV = 'test';
        const foreign = await labSubmit(noticeId, other.tokens[1]);
        expect(foreign.status).toBe(404);
        expect(foreign.body).toEqual((await labSubmit('0'.repeat(64), other.tokens[1])).body);
        expect((await labSubmit(noticeId, other.tokens[0])).status).toBe(404);
        await model('OrganizationMembership').updateOne(
          { organizationId: a, userId: other.id },
          { $set: { status: 'revoked' } },
        );
        expect((await labSubmit(staleId)).body).toEqual({ result: 'ineligible' });
        expect(await operator().findOne({ _id: staleId })).toMatchObject({ state: 'ineligible' });
        expect(await operator().findOne({ _id: noticeId })).toMatchObject({
          state: 'pending',
          attemptIds: [],
        });
        expect(transport).not.toHaveBeenCalled();
      } finally {
        if (env === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = env;
        transport.mockRestore();
      }
    });

    it('lab mail commits a single claim before the fake and refuses replay after an app restart', async () => {
      process.env.STOCK_TRACE_MAIL_LAB = 'true';
      const { noticeId } = await labFixture();
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const paused = new Promise<void>((resolve) => {
        release = resolve;
      });
      const real = StockTraceLabMail.prototype.submit;
      const transport = jest
        .spyOn(StockTraceLabMail.prototype, 'submit')
        .mockImplementationOnce(async function (this: StockTraceLabMail) {
          entered();
          await paused;
          return real.call(this);
        });
      const first = labSubmit(noticeId).then((response) => response);
      try {
        await Promise.race([
          started,
          first.then(() => {
            throw new Error('Lab claim did not reach fake');
          }),
        ]);
        // A separate pool can observe the committed claim while the fake is suspended.
        expect(await operator().findOne({ _id: noticeId })).toMatchObject({ state: 'lab_claimed' });
        expect((await labSubmit(noticeId, tokenA, 1)).status).toBe(409);
        expect((await notify(noticeId, 'acceptance', randomUUID(), 1)).status).toBe(409);
        release();
        const response = await first;
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ result: 'accepted_simulated' });
        const notice = await operator().findOne({ _id: noticeId, kind: 'notice' });
        expect(notice).toMatchObject({ state: 'accepted_simulated' });
        if (notice?.kind !== 'notice') throw new Error('Missing persisted notice');
        expect(notice.attemptIds).toHaveLength(2);
        expect(
          await operator().countDocuments({
            kind: 'attempt',
            noticeId,
            result: 'accepted_simulated',
          }),
        ).toBe(1);
        expect(
          await model('SecurityAuditRecord').countDocuments({
            event: AuditEvent.STOCK_TRACE,
            result: 'allowed',
            phase: 'service',
            targetId: { $in: notice.attemptIds.map((attempt) => attempt.slice(0, 24)) },
          }),
        ).toBe(2);
        await apps[1].close();
        apps[1] = await instance();
        expect((await labSubmit(noticeId, tokenA, 1)).status).toBe(409);
        expect(transport).toHaveBeenCalledTimes(1);
      } finally {
        release();
        await first;
        transport.mockRestore();
      }
    });

    it('lab mail persists a sanitized failure without resubmission', async () => {
      process.env.STOCK_TRACE_MAIL_LAB = 'true';
      const { noticeId } = await labFixture();
      const transport = jest
        .spyOn(StockTraceLabMail.prototype, 'submit')
        .mockRejectedValueOnce(new Error('synthetic transport detail not for persistence'));
      try {
        const response = await labSubmit(noticeId);
        expect(response.status).toBe(200);
        expect(response.body).toEqual({ result: 'submission_unconfirmed' });
        const attempts = await operator().find({ kind: 'attempt', noticeId }).toArray();
        expect(attempts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ result: 'lab_claimed' }),
            expect.objectContaining({ result: 'submission_unconfirmed' }),
          ]),
        );
        expect(attempts).toHaveLength(2);
        expect(JSON.stringify(attempts)).not.toContain('synthetic transport detail');
        expect((await labSubmit(noticeId, tokenA, 1)).status).toBe(409);
        expect(transport).toHaveBeenCalledTimes(1);
      } finally {
        transport.mockRestore();
      }
    });

    it('lab mail requires a committed audited claim and cannot replay when finalization fails', async () => {
      process.env.STOCK_TRACE_MAIL_LAB = 'true';
      const { noticeId } = await labFixture();
      const transport = jest.spyOn(StockTraceLabMail.prototype, 'submit');
      const auditCollection = 'security_audit_events';
      await db.db.command({
        collMod: auditCollection,
        validator: { $nor: [{ event: AuditEvent.STOCK_TRACE, result: 'allowed' }] },
        validationLevel: 'strict',
      });
      try {
        expect((await labSubmit(noticeId)).status).toBe(503);
        expect(await operator().findOne({ _id: noticeId })).toMatchObject({
          state: 'pending',
          attemptIds: [],
        });
        expect(await operator().countDocuments({ kind: 'attempt', noticeId })).toBe(0);
        expect(transport).not.toHaveBeenCalled();
      } finally {
        await db.db.command({ collMod: auditCollection, validator: {}, validationLevel: 'strict' });
      }
      await db.db.command({
        collMod: TRACE_COLLECTION,
        validator: { state: { $ne: 'accepted_simulated' } },
        validationLevel: 'strict',
      });
      try {
        expect((await labSubmit(noticeId)).status).toBe(503);
        expect(await operator().findOne({ _id: noticeId })).toMatchObject({ state: 'lab_claimed' });
        expect(await operator().countDocuments({ kind: 'attempt', noticeId })).toBe(1);
        expect((await labSubmit(noticeId, tokenA, 1)).status).toBe(409);
        expect(transport).toHaveBeenCalledTimes(1);
      } finally {
        transport.mockRestore();
        await db.db.command({
          collMod: TRACE_COLLECTION,
          validator: {},
          validationLevel: 'strict',
        });
      }
    });
  });

  describe('synthetic stock receipts', () => {
    const endpoint = '/api/stock-receipts';
    const receive = (dto: object, key: string, token = tokenA, pool = 0) =>
      http(pool)
        .post(endpoint)
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', key)
        .send(dto);
    const intent = (key: string, token = tokenA) =>
      http()
        .get(endpoint + '/by-intent')
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', key);
    const balance = (productId: string, query = '', token = tokenA) =>
      http()
        .get('/api/stock-balances?productId=' + productId + query)
        .auth(token, { type: 'bearer' });
    const completion = { event: AuditEvent.STOCK_RECEIPT, result: 'allowed' };
    const scope = () => ({ userId: uid, organizationId: a });
    const prepare = async (token = tokenA, bulk = false, suffix = '') => {
      const p = await post(
        product({
          sku: 'SKU-' + (bulk ? 'BULK' : 'CLOSED') + suffix,
          saleUnit: bulk ? 'kg' : 'unit',
          packageWeightGrams: bulk ? undefined : 15000,
        }),
        token,
      );
      const l = await http()
        .post('/api/stock-locations')
        .auth(token, { type: 'bearer' })
        .send({ code: 'BALCAO' + suffix, name: 'Balcão ' + suffix });
      expect([p.status, l.status]).toEqual([201, 201]);
      return {
        productId: p.body.id as string,
        locationId: l.body.id as string,
        quantity: bulk ? 2350 : 2,
      };
    };

    const investigate = (body: object, token = tokenA) =>
      http()
        .post('/api/stock-receipt-investigations/resolve')
        .auth(token, { type: 'bearer' })
        .send(body);
    const investigator = async () => {
      const person = await model('User').create({
        name: 'Investigator',
        email: 'investigator@example.test',
        password: await bcrypt.hash(password, 4),
        status: 'active',
        roles: ['CUSTOMER'],
      });
      await model('OrganizationMembership').create({
        userId: person._id,
        organizationId: a,
        status: 'active',
        roles: ['MANAGER'],
      });
      const access = await http()
        .post('/api/auth/login')
        .send({ email: person.email, password, organizationId: a.toString() });
      expect(access.status).toBe(201);
      return { person, token: access.body.access_token as string };
    };

    it('investigates only one scoped receipt after loss of the original role, disclosing only the audited minimum', async () => {
      const dto = await prepare(),
        key = randomUUID();
      const request = { caseId: randomUUID(), originalActorId: uid.toString(), intentId: key };
      const { person, token } = await investigator();
      const missing = await investigate(request, token);
      expect(missing.status).toBe(200);
      expect(missing.body).toEqual({ status: 'not_confirmed_now' });
      const received = await receive({ ...dto, reference: 'PRIVATE-REF-817' }, key);
      expect(received.status).toBe(201);
      await model('OrganizationMembership').deleteOne(scope());
      const deniedOriginal = await intent(key);
      expect([401, 403]).toContain(deniedOriginal.status);
      const resolved = await investigate(request, token);
      expect(resolved.status).toBe(200);
      expect(resolved.headers['cache-control']).toBe('no-store');
      const { reference, ...receipt } = received.body;
      expect(reference).toBe('PRIVATE-REF-817');
      expect(resolved.body).toEqual({ status: 'confirmed', receipt });
      expect((await intent(key, token)).status).toBe(404);
      expect((await investigate(request, tokenB)).body).toEqual(missing.body);
      expect((await investigate({ ...request, originalActorId: person.id }, token)).body).toEqual(
        missing.body,
      );
      await model('OrganizationMembership').updateOne(
        { userId: person._id, organizationId: a },
        { $set: { roles: ['ORGANIZATION_OWNER'] } },
      );
      expect((await investigate(request, token)).body).toEqual(resolved.body);
      const evidence = await model('SecurityAuditRecord')
        .find({
          event: AuditEvent.STOCK_RECEIPT_INVESTIGATION,
          requestId: resolved.headers['x-request-id'],
        })
        .lean();
      expect(evidence).toHaveLength(1);
      expect(evidence[0]).toMatchObject({
        actorUserId: person._id,
        organizationId: a,
        result: 'allowed',
        targetId: expect.stringMatching(/^[a-f0-9]{24}$/),
      });
      const journal = JSON.stringify(evidence);
      for (const excluded of [
        request.caseId,
        key,
        uid.toString(),
        received.body.id,
        'PRIVATE-REF-817',
      ])
        expect(journal).not.toContain(excluded);
      for (const role of ['INVENTORY_OPERATOR', 'CUSTOMER', 'SYSTEM_ADMIN']) {
        await model('OrganizationMembership').updateOne(
          { userId: person._id, organizationId: a },
          { $set: { roles: [role] } },
        );
        expect((await investigate(request, token)).status).toBe(403);
      }
      await model('OrganizationMembership').updateOne(
        { userId: person._id, organizationId: a },
        { $set: { roles: ['MANAGER'] } },
      );
      expect((await http().post('/api/auth/logout').auth(token, { type: 'bearer' })).status).toBe(
        200,
      );
      expect((await investigate(request, token)).status).toBe(401);
      expect(await model('StockReceipt').countDocuments()).toBe(1);
      expect(await model('StockBalance').findOne({ organizationId: a }).lean()).toMatchObject({
        quantity: 2,
      });
      expect(await model('SecurityAuditRecord').countDocuments(completion)).toBe(1);
    });

    it('rejects broad/invalid investigation and fails closed on audit or lookup failure', async () => {
      const dto = await prepare(),
        key = randomUUID(),
        { token } = await investigator();
      const request = { caseId: randomUUID(), originalActorId: uid.toString(), intentId: key };
      const received = await receive(dto, key);
      expect(received.status).toBe(201);
      for (const raw of [
        {},
        { ...request, caseId: '' },
        { ...request, intentId: ['bad'] },
        { ...request, originalActorId: 'invalid' },
        { ...request, organizationId: b.toString() },
        { ...request, limit: 1 },
        { ...request, originalActorId: { id: uid.toString() } },
      ])
        expect((await investigate(raw, token)).status).toBe(400);
      const investigation = { event: AuditEvent.STOCK_RECEIPT_INVESTIGATION, result: 'allowed' };
      await db.db.command({
        collMod: 'security_audit_events',
        validator: { $nor: [investigation] },
        validationLevel: 'strict',
      });
      try {
        for (const payload of [request, { ...request, intentId: randomUUID() }]) {
          const failed = await investigate(payload, token);
          expect(failed.status).toBe(503);
          expect(failed.body).not.toHaveProperty('receipt');
          expect(JSON.stringify(failed.body)).not.toContain(received.body.id);
        }
      } finally {
        await db.db.command({
          collMod: 'security_audit_events',
          validator: {},
          validationLevel: 'strict',
        });
      }
      const fault = jest
        .spyOn(model('StockReceipt').collection, 'findOne')
        .mockRejectedValueOnce(new Error('Synthetic Mongo lookup unavailable'));
      try {
        const failed = await investigate(request, token);
        expect(failed.status).toBe(503);
        expect(failed.body).not.toHaveProperty('receipt');
        expect(failed.body).not.toHaveProperty('status', 'not_confirmed_now');
      } finally {
        fault.mockRestore();
      }
      expect((await investigate(request, token)).body).toMatchObject({
        status: 'confirmed',
        receipt: { id: received.body.id },
      });
      expect(await model('StockReceipt').countDocuments()).toBe(1);
      expect(await model('StockBalance').countDocuments()).toBe(1);
      expect(await model('SecurityAuditRecord').countDocuments(completion)).toBe(1);
    });

    it('receives closed and bulk SKUs separately, returns zero and computes a total beyond the page', async () => {
      const closed = await prepare(),
        bulk = await prepare(tokenA, true, '-G');
      const empty = await balance(closed.productId, '&locationId=' + closed.locationId);
      expect(empty.status).toBe(200);
      expect(empty.body).toMatchObject({
        unit: 'unit',
        total: '0',
        items: [{ locationId: closed.locationId, quantity: 0 }],
      });
      const first = await receive({ ...closed, reference: ' LAB-123 ' }, randomUUID());
      const second = await receive(
        { ...closed, quantity: 3, locationId: bulk.locationId },
        randomUUID(),
      );
      const weighed = await receive(bulk, randomUUID());
      expect([first.status, second.status, weighed.status]).toEqual([201, 201, 201]);
      expect(first.body).toMatchObject({
        ...closed,
        unit: 'unit',
        reference: 'LAB-123',
        recordedAt: expect.any(String),
      });
      expect(weighed.body).toMatchObject({ ...bulk, unit: 'g' });
      expect(first.body).not.toHaveProperty('actorId');
      const firstPage = await balance(closed.productId, '&limit=1');
      expect(firstPage.status).toBe(200);
      expect(firstPage.body).toMatchObject({
        unit: 'unit',
        total: '5',
        items: [{ locationId: closed.locationId, quantity: 2 }],
        nextCursor: closed.locationId,
      });
      const lastPage = await balance(
        closed.productId,
        '&limit=1&before=' + firstPage.body.nextCursor,
      );
      expect(lastPage.body).toMatchObject({
        total: '5',
        items: [{ locationId: bulk.locationId, quantity: 3 }],
        nextCursor: null,
      });
      expect((await balance(bulk.productId)).body).toMatchObject({ unit: 'g', total: '2350' });
      expect(await model('StockReceipt').countDocuments()).toBe(3);
      const receipts = await model('SecurityAuditRecord').find(completion).lean();
      expect(receipts).toHaveLength(3);
      expect(JSON.stringify(receipts)).not.toContain('LAB-123');
      expect(JSON.stringify((await get(closed.productId)).body)).not.toContain(
        'lastStockReceiptId',
      );
    });

    it('uses canonical tenant/actor keys and merges concurrent retries only for identical intentions', async () => {
      const dto = await prepare(),
        key = randomUUID();
      const pair = await Promise.all([
        receive({ ...dto, reference: ' REF ' }, key),
        receive(
          { ...dto, productId: dto.productId.toUpperCase(), reference: 'REF' },
          key.toUpperCase(),
          tokenA,
          1,
        ),
      ]);
      expect(pair.map((x) => x.status).sort()).toEqual([200, 201]);
      expect(pair[0].body).toEqual(pair[1].body);
      expect((await intent(key)).body).toEqual(pair[0].body);
      expect((await receive({ ...dto, quantity: 3 }, key)).status).toBe(409);
      const distinct = await Promise.all([
        receive(dto, randomUUID()),
        receive(dto, randomUUID(), tokenA, 1),
      ]);
      expect(distinct.map((x) => x.status)).toEqual([201, 201]);
      expect((await balance(dto.productId)).body.total).toBe('6');
      expect(await model('StockReceipt').countDocuments()).toBe(3);
      expect(await model('SecurityAuditRecord').countDocuments(completion)).toBe(3);
      const other = await prepare(tokenB);
      expect((await intent(key, tokenB)).status).toBe(404);
      expect((await receive(other, key, tokenB)).status).toBe(201);
      expect((await intent(key, tokenB)).body.productId).toBe(other.productId);
      expect((await balance(dto.productId, '', tokenB)).status).toBe(404);
      const otherUser = await model('User').create({
        name: 'Second manager',
        email: 'second@example.test',
        password: await bcrypt.hash(password, 4),
        status: 'active',
        roles: ['CUSTOMER'],
      });
      await model('OrganizationMembership').create({
        userId: otherUser._id,
        organizationId: a,
        status: 'active',
        roles: ['MANAGER'],
      });
      const login = await http()
        .post('/api/auth/login')
        .send({ email: otherUser.email, password, organizationId: a.toString() });
      expect(login.status).toBe(201);
      expect((await intent(key, login.body.access_token)).status).toBe(404);
      expect((await balance(dto.productId, '', login.body.access_token)).status).toBe(200);
    });

    it('validates quantity, scope, state and unit and aborts an increment over the bound', async () => {
      const dto = await prepare(),
        other = await prepare(tokenB);
      for (const fields of [
        { quantity: 0 },
        { quantity: -1 },
        { quantity: 2.5 },
        { quantity: '2' },
        { quantity: 1_000_000_001 },
        { unit: 'kg' },
        { organizationId: b.toString() },
        { reference: 'bad\nref' },
        { productId: 'bad' },
      ])
        expect((await receive({ ...dto, ...fields }, randomUUID())).status).toBe(400);
      expect((await receive(dto, 'bad-key')).status).toBe(400);
      for (const fields of [
        { productId: other.productId },
        { locationId: other.locationId },
        { productId: new Types.ObjectId().toString() },
        { locationId: new Types.ObjectId().toString() },
      ])
        expect((await receive({ ...dto, ...fields }, randomUUID())).status).toBe(404);
      expect((await balance(dto.productId, '&locationId=' + other.locationId)).status).toBe(404);
      await model('StockLocation').updateOne(
        { _id: dto.locationId },
        { $set: { status: 'inactive' } },
      );
      expect((await receive(dto, randomUUID())).status).toBe(404);
      await model('StockLocation').updateOne(
        { _id: dto.locationId },
        { $set: { status: 'active' } },
      );
      await model('Product').collection.updateOne(
        { _id: new Types.ObjectId(dto.productId) },
        { $set: { saleUnit: 'invalid' } },
      );
      expect((await receive(dto, randomUUID())).status).toBe(404);
      await model('Product').collection.updateOne(
        { _id: new Types.ObjectId(dto.productId) },
        { $set: { saleUnit: 'unit' } },
      );
      expect(await model('StockReceipt').countDocuments()).toBe(0);
      await model('StockBalance').create({
        organizationId: a,
        productId: dto.productId,
        locationId: dto.locationId,
        quantity: 999_999_999_999,
      });
      expect((await receive(dto, randomUUID())).status).toBe(409);
      expect((await balance(dto.productId)).body.total).toBe('999999999999');
      expect(await model('StockReceipt').countDocuments()).toBe(0);
      const atLimit = await Promise.all([
        receive({ ...dto, quantity: 1 }, randomUUID()),
        receive({ ...dto, quantity: 1 }, randomUUID(), tokenA, 1),
      ]);
      expect(atLimit.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await model('StockReceipt').countDocuments()).toBe(1);
      expect((await archive(dto.productId)).status).toBe(200);
      expect((await receive(dto, randomUUID())).status).toBe(404);
      expect((await balance(dto.productId)).body.total).toBe('1000000000000');
    });

    it('rechecks role/session and denies lookup/replay after loss of entitlement', async () => {
      const dto = await prepare(),
        key = randomUUID();
      await model('OrganizationMembership').updateOne(scope(), {
        $set: { roles: ['INVENTORY_OPERATOR'] },
      });
      expect((await receive(dto, key)).status).toBe(201);
      expect((await balance(dto.productId)).status).toBe(200);
      await model('OrganizationMembership').updateOne(scope(), {
        $set: { roles: ['ORGANIZATION_OWNER'] },
      });
      expect((await receive(dto, randomUUID())).status).toBe(201);
      expect((await intent(key)).status).toBe(200);
      await model('OrganizationMembership').updateOne(scope(), { $set: { roles: ['CUSTOMER'] } });
      expect((await intent(key)).status).toBe(403);
      expect((await receive(dto, key)).status).toBe(403);
      expect((await balance(dto.productId)).status).toBe(403);
      await model('OrganizationMembership').updateOne(scope(), { $set: { roles: ['MANAGER'] } });
      expect((await http().post('/api/auth/logout').auth(tokenA, { type: 'bearer' })).status).toBe(
        200,
      );
      expect((await intent(key)).status).toBe(401);
      expect((await receive(dto, key)).status).toBe(401);
    });

    it('keeps the synthetic API off without opt-in and in production even with opt-in', async () => {
      const dto = await prepare(),
        key = randomUUID();
      const cfg = apps[0].get(ConfigService);
      const flag = 'STOCK_RECEIPTS_SYNTHETIC';
      const original = cfg.get.bind(cfg);
      const spy = jest
        .spyOn(cfg, 'get')
        .mockImplementation((name: string) => (name === flag ? undefined : original(name)));
      try {
        expect((await receive(dto, key)).status).toBe(404);
        expect((await balance(dto.productId)).status).toBe(404);
      } finally {
        spy.mockRestore();
      }
      const environment = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'production';
        expect((await receive(dto, key)).status).toBe(404);
        expect((await intent(key)).status).toBe(404);
      } finally {
        if (environment === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = environment;
      }
      expect(await model('StockReceipt').countDocuments()).toBe(0);
      expect(await model('StockBalance').countDocuments()).toBe(0);
    });

    it('rolls back ledger, increment and catalog guard if a real Mongo audit write fails', async () => {
      const dto = await prepare(),
        key = randomUUID();
      const original = await model('Product')
        .findById(dto.productId)
        .select('+lastStockReceiptId')
        .lean();
      await db.db.command({
        collMod: 'security_audit_events',
        validator: { $nor: [completion] },
        validationLevel: 'strict',
      });
      try {
        expect((await receive(dto, key)).status).toBe(503);
        expect((await intent(key)).status).toBe(404);
        for (const col of ['StockReceipt', 'StockBalance'])
          expect(await model(col).countDocuments()).toBe(0);
        expect(
          await model('Product').findById(dto.productId).select('+lastStockReceiptId').lean(),
        ).toEqual(original);
      } finally {
        await db.db.command({
          collMod: 'security_audit_events',
          validator: {},
          validationLevel: 'strict',
        });
      }
      const recovered = await receive(dto, key);
      expect(recovered.status).toBe(201);
      expect((await intent(key)).body).toEqual(recovered.body);
      expect(await model('SecurityAuditRecord').countDocuments(completion)).toBe(1);
    });

    it('finds a committed receipt when the HTTP client disconnects before the response', async () => {
      const dto = await prepare(),
        key = randomUUID(),
        service = apps[0].get(StockReceiptsService);
      const real = service.receive.bind(service);
      let resolveCommit: () => void, release: () => void;
      const committed = new Promise<void>((r) => {
        resolveCommit = r;
      });
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const spy = jest.spyOn(service, 'receive').mockImplementationOnce(async (...args) => {
        const result = await real(...args);
        resolveCommit();
        await gate;
        return result;
      });
      const controller = new AbortController();
      const pending = fetch((await apps[0].getUrl()) + endpoint, {
        method: 'POST',
        body: JSON.stringify(dto),
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + tokenA,
          'Idempotency-Key': key,
        },
      }).catch((error) => error);
      try {
        await Promise.race([
          committed,
          pending.then(() => {
            throw new Error('Response before disconnect');
          }),
        ]);
        controller.abort();
        expect((await pending).name).toBe('AbortError');
      } finally {
        controller.abort();
        release();
        spy.mockRestore();
      }
      const found = await intent(key);
      expect(found.status).toBe(200);
      expect((await receive(dto, key)).body).toEqual(found.body);
      expect((await balance(dto.productId)).body.total).toBe('2');
    });

    it('treats an injected unknown outcome after real commit as 503 and reconciles by majority lookup', async () => {
      const dto = await prepare(),
        key = randomUUID(),
        start = db.startSession.bind(db);
      const spy = jest.spyOn(db, 'startSession').mockImplementationOnce(async (...args) => {
        const session = await start(...args);
        const withTransaction = session.withTransaction.bind(session);
        jest.spyOn(session, 'withTransaction').mockImplementationOnce(async (fn, options) => {
          await withTransaction(fn, options);
          throw Object.assign(new Error('Synthetic lost commit acknowledgement'), {
            hasErrorLabel: (label: string) => label === 'UnknownTransactionCommitResult',
          });
        });
        return session;
      });
      try {
        expect((await receive(dto, key)).status).toBe(503);
      } finally {
        spy.mockRestore();
      }
      const found = await intent(key);
      expect(found.status).toBe(200);
      expect((await receive(dto, key)).status).toBe(200);
      expect((await balance(dto.productId)).body.total).toBe('2');
      expect(await model('SecurityAuditRecord').countDocuments(completion)).toBe(1);
    });
  });

  describe('stock location directory', () => {
    const endpoint = '/api/stock-locations';
    const create = (data: object, token = tokenA, pool = 0) =>
      http(pool).post(endpoint).auth(token, { type: 'bearer' }).send(data);
    const list = (query = '', token = tokenA) =>
      http()
        .get(endpoint + query)
        .auth(token, { type: 'bearer' });
    const depot = { code: ' deposito ', name: ' Depósito ' };
    const completion = { event: AuditEvent.STOCK_LOCATION, result: 'allowed' };

    it('normalizes code, enforces concurrent uniqueness across pools, and paginates only the current organization', async () => {
      const pair = await Promise.all([
        create(depot),
        create({ ...depot, code: 'DEPOSITO' }, tokenA, 1),
      ]);
      expect(pair.map((r) => r.status).sort()).toEqual([201, 409]);
      const winner = pair.find((r) => r.status === 201);
      expect(winner.body).toEqual({
        id: expect.any(String),
        code: 'DEPOSITO',
        name: 'Depósito',
        status: 'active',
      });
      expect(JSON.stringify(pair.find((r) => r.status === 409).body)).not.toMatch(
        /DEPOSITO|E11000|keyValue/,
      );
      expect(await model('SecurityAuditRecord').countDocuments(completion)).toBe(1);
      const other = await create({ ...depot, name: 'Somente B' }, tokenB);
      const counter = await create({ ...depot, code: 'BALCAO' });
      const third = await create({ ...depot, code: 'ANEXO-3' });
      for (const r of [other, counter, third]) expect(r.status).toBe(201);
      const page = await list('?limit=2');
      expect(page.status).toBe(200);
      expect(page.body).toEqual({ items: [third.body, counter.body], nextCursor: counter.body.id });
      const tail = await list('?limit=2&before=' + page.body.nextCursor);
      expect(tail.status).toBe(200);
      expect(tail.body).toEqual({ items: [winner.body], nextCursor: null });
      expect((await list('', tokenB)).body).toEqual({ items: [other.body], nextCursor: null });
      expect(await model('Product').countDocuments()).toBe(0);
    });

    it('validates create and list at HTTP and service boundaries and has no mutation routes', async () => {
      for (const data of [
        {},
        { ...depot, code: 'ß' },
        { ...depot, code: 'a'.repeat(33) },
        { ...depot, code: { value: 'ANY' } },
        { ...depot, code: ['DEPOSITO'] },
        { ...depot, name: '   ' },
        { ...depot, name: 'a\nb' },
        { ...depot, name: 'a'.repeat(121) },
        { ...depot, name: null },
        { ...depot, status: 'inactive' },
        { ...depot, organizationId: b.toString() },
        { ...depot, quantity: 50 },
      ])
        expect((await create(data)).status).toBe(400);
      for (const query of [
        '?limit=0',
        '?limit=101',
        '?limit=2&limit=3',
        '?limit=1e1',
        '?before=bad',
        '?organizationId=' + b,
      ])
        expect((await list(query)).status).toBe(400);
      const service = apps[0].get(StockLocationsService),
        actor = await subject();
      for (const raw of [
        { ...depot, organizationId: b.toString() },
        { ...depot, code: 42 },
      ])
        await expect(service.create(raw as any, actor)).rejects.toMatchObject({ status: 400 });
      await expect(service.list({ before: null } as any, actor)).rejects.toMatchObject({
        status: 400,
      });
      expect(
        (
          await http()
            .patch(endpoint + '/' + new Types.ObjectId())
            .auth(tokenA, { type: 'bearer' })
            .send({ status: 'inactive' })
        ).status,
      ).toBe(404);
      expect(await model('StockLocation').countDocuments()).toBe(0);
    });

    it('revalidates permissions and revoked sessions, without granting implicit administrator access', async () => {
      expect((await create(depot)).status).toBe(201);
      const scope = { userId: uid, organizationId: a };
      for (const [role, canList, canCreate] of [
        ['ORGANIZATION_OWNER', true, true],
        ['INVENTORY_OPERATOR', true, false],
        ['CUSTOMER', false, false],
        ['SYSTEM_ADMIN', false, false],
      ] as const) {
        await model('OrganizationMembership').updateOne(scope, { $set: { roles: [role] } });
        const r = await list();
        expect(r.status).toBe(canList ? 200 : 403);
        if (!canList) expect(r.body).not.toHaveProperty('items');
        expect((await create({ ...depot, code: 'ROLE-' + role })).status).toBe(
          canCreate ? 201 : 403,
        );
      }
      await model('OrganizationMembership').updateOne(scope, { $set: { roles: ['MANAGER'] } });
      expect((await http().post('/api/auth/logout').auth(tokenA, { type: 'bearer' })).status).toBe(
        200,
      );
      expect((await list()).status).toBe(401);
      expect((await create({ ...depot, code: 'REVOKED' })).status).toBe(401);
      expect((await list('', tokenB)).status).toBe(200);
      expect(await model('StockLocation').countDocuments()).toBe(2);
    });

    it('fails closed on missing index and journal failures, then recovers without partial location or audit data', async () => {
      const store = model('StockLocation');
      await store.collection.dropIndex('stock_location_org_code_unique');
      try {
        expect((await create(depot)).status).toBe(503);
        expect(await store.countDocuments()).toBe(0);
      } finally {
        await store.createIndexes();
      }
      const validator = {
        $nor: [
          completion,
          {
            event: AuditEvent.AUTHORIZATION,
            resource: PolicyResource.STOCK_LOCATION,
            action: 'list',
            result: 'allowed',
          },
        ],
      };
      await db.db.command({
        collMod: 'security_audit_events',
        validator,
        validationLevel: 'strict',
      });
      try {
        expect((await create(depot)).status).toBe(503);
        expect(await store.countDocuments()).toBe(0);
        expect(await model('SecurityAuditRecord').countDocuments(completion)).toBe(0);
        const denied = await list();
        expect(denied.status).toBe(503);
        expect(denied.body).not.toHaveProperty('items');
      } finally {
        await db.db.command({
          collMod: 'security_audit_events',
          validator: {},
          validationLevel: 'strict',
        });
      }
      const result = await create(depot);
      expect(result.status).toBe(201);
      expect((await list()).body).toEqual({ items: [result.body], nextCursor: null });
      const events = await model('SecurityAuditRecord').find(completion).lean();
      expect(events).toHaveLength(1);
      expect(events[0].targetId).toBe(result.body.id);
      expect(JSON.stringify(events)).not.toMatch(/DEPOSITO|Depósito/);
    });
  });

  it('creates, reads, lists, updates and ARCHIVES a real feed product without exposing authority metadata', async () => {
    const created = await post(product({ sku: '  racao-cao-15kg ', name: "  Ração d'Água  " }));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      sku: 'RACAO-CAO-15KG',
      name: "Ração d'Água",
      saleUnit: 'unit',
      priceCents: 18990,
      packageWeightGrams: 15000,
      status: 'active',
      archivedAt: null,
    });
    for (const key of [
      'organizationId',
      'ownerId',
      'createdBy',
      'accessState',
      '__v',
      'student',
      'discipline',
    ])
      expect(created.body).not.toHaveProperty(key);
    const stored = await model('Product').findById(created.body.id);
    expect(stored.organizationId.toString()).toBe(a.toString());
    expect(stored.ownerId.toString()).toBe(uid.toString());
    expect((await get(created.body.id)).body.id).toBe(created.body.id);
    const page = await http().get('/api/products').auth(tokenA, { type: 'bearer' });
    expect(page.status).toBe(200);
    expect(page.body.items.map((p) => p.id)).toEqual([created.body.id]);
    expect(page.body.nextCursor).toBeNull();
    const changed = await patch(created.body.id, {
      priceCents: 20000,
      status: 'discontinued',
      description: 'Novo lote vendido separadamente',
    });
    expect(changed.status).toBe(200);
    expect(changed.body.priceCents).toBe(20000);
    expect((await archive(created.body.id)).status).toBe(200);
    expect((await model('Product').findById(created.body.id)).archivedAt).toBeInstanceOf(Date);
    expect((await get(created.body.id)).status).toBe(404);
    expect((await patch(created.body.id, { priceCents: 1 })).status).toBe(403);
    expect((await archive(created.body.id)).status).toBe(403);
    expect(
      (await http().get('/api/products').auth(tokenA, { type: 'bearer' })).body.items,
    ).toHaveLength(0);
    expect((await post()).status).toBe(409);
    expect(await model('Product').countDocuments()).toBe(1);
  });

  it('reads legacy revision from item and both list paths and advances it on a legacy PATCH', async () => {
    const p = await post();
    expect(p.status).toBe(201);
    expect(p.body.revision).toBe('legacy');
    expect(await model('Product').findById(p.body.id).lean()).not.toHaveProperty('revision');
    expect((await get(p.body.id)).body.revision).toBe('legacy');
    for (const query of ['', '?sku=racao-cao-15kg']) {
      const page = await http()
        .get('/api/products' + query)
        .auth(tokenA, { type: 'bearer' });
      expect(page.status).toBe(200);
      expect(page.body.items).toMatchObject([{ id: p.body.id, revision: 'legacy' }]);
    }
    const first = await patch(p.body.id, { expectedRevision: 'legacy', priceCents: 20000 });
    expect(first.status).toBe(200);
    expect(first.body.revision).not.toBe('legacy');
    const staleLegacy = await patch(p.body.id, { expectedRevision: 'legacy', priceCents: 21000 });
    expect(staleLegacy.status).toBe(409);
    expect(staleLegacy.body.code).toBe('PRODUCT_STALE_REVISION');
    const legacyClient = await patch(p.body.id, { priceCents: 22000 });
    expect(legacyClient.status).toBe(200);
    expect(legacyClient.body).toMatchObject({ id: p.body.id, sku: p.body.sku, priceCents: 22000 });
    expect(legacyClient.body.revision).not.toBe(first.body.revision);
    const stale = await patch(p.body.id, {
      expectedRevision: first.body.revision,
      priceCents: 23000,
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual(staleLegacy.body);
    expect((await get(p.body.id)).body).toMatchObject({
      revision: legacyClient.body.revision,
      priceCents: 22000,
    });
  });

  it('validates expectedRevision without granting access or allowing version assignment', async () => {
    const p = await post();
    expect(p.status).toBe(201);
    const { id, revision } = p.body;
    for (const value of [null, '', 'yesterday', 0, [revision], { $ne: revision }])
      expect((await patch(id, { expectedRevision: value, priceCents: 9 })).status).toBe(400);
    for (const data of [{ revision, priceCents: 9 }, { expectedRevision: revision }])
      expect((await patch(id, data)).status).toBe(400);
    const foreign = await patch(id, { priceCents: 9 }, tokenB);
    expect(foreign.status).toBe(403);
    for (const expectedRevision of [revision, randomUUID()]) {
      const denied = await patch(id, { expectedRevision, priceCents: 9 }, tokenB);
      expect(denied.status).toBe(403);
      expect(denied.body).toEqual(foreign.body);
      expect(denied.body).not.toHaveProperty('revision');
      expect(denied.body).not.toHaveProperty('code');
    }
    await model('OrganizationMembership').updateOne(
      { userId: uid, organizationId: a },
      { $set: { roles: ['CUSTOMER'] } },
    );
    expect((await patch(id, { expectedRevision: randomUUID(), priceCents: 9 })).status).toBe(403);
    const stored = await model('Product').findById(id).lean();
    expect(stored).not.toHaveProperty('revision');
    expect(stored.priceCents).toBe(18990);
  });

  it.each([
    { priceCents: '1990' },
    { priceCents: -1 },
    { priceCents: 0 },
    { priceCents: 12.3 },
    { priceCents: 100000001 },
    { priceCents: null },
    { sku: ' ' },
    { sku: 'a'.repeat(65) },
    { name: ' ' },
    { name: 'x'.repeat(161) },
    { category: 'discipline' },
    { targetSpecies: 'student' },
    { saleUnit: 'lesson' },
    { packageWeightGrams: 0 },
    { packageWeightGrams: 3.1 },
    { packageWeightGrams: null },
    { description: 'x'.repeat(1001) },
    { status: 'locked' },
    { status: null },
    { brand: null },
    { organizationId: '000000000000000000000001' },
    { ownerId: '000000000000000000000001' },
    { accessState: 'active' },
    { createdBy: '000000000000000000000001' },
    { roles: ['SYSTEM_ADMIN'] },
    { stock: 99 },
    { revision: 'legacy' },
    { expectedRevision: 'legacy' },
    { value: 10, student: 'x' },
    { $set: { priceCents: 1 } },
  ])('rejects invalid, monetary, school or authority input %j', async (fields) => {
    const response = await post(product(fields));
    expect(response.status).toBe(400);
    expect(await model('Product').countDocuments()).toBe(0);
  });

  it('allows money per kg and bounded package metadata, not free-form stock or implicit unit/SKU changes', async () => {
    const p = await post(
      product({ saleUnit: 'kg', priceCents: 1290, packageWeightGrams: undefined }),
    );
    expect(p.status).toBe(201);
    expect(p.body.saleUnit).toBe('kg');
    for (const data of [
      { sku: 'NEW' },
      { saleUnit: 'unit' },
      { archivedAt: new Date() },
      { priceCents: null },
      { name: null },
      {},
    ])
      expect((await patch(p.body.id, data)).status).toBe(400);
    expect((await get(p.body.id)).body.priceCents).toBe(1290);
  });

  it('keeps same SKU independent in A/B and blocks all cross-ID operations and query/body tenant overrides', async () => {
    const pa = await post(),
      pb = await post(product({ name: 'Produto exclusivo B' }), tokenB);
    expect(pa.status).toBe(201);
    expect(pb.status).toBe(201);
    for (const response of [
      await get(pb.body.id),
      await patch(pb.body.id, { priceCents: 1 }),
      await archive(pb.body.id),
    ]) {
      expect(response.status).toBe(403);
      expect(JSON.stringify(response.body)).not.toContain('Produto exclusivo B');
    }
    expect(
      (
        await http()
          .get('/api/products?organizationId=' + b)
          .auth(tokenA, { type: 'bearer' })
      ).status,
    ).toBe(400);
    expect((await patch(pa.body.id, { organizationId: b.toString() })).status).toBe(400);
    const page = await http().get('/api/products').auth(tokenA, { type: 'bearer' });
    expect(page.body.items.map((p) => p.id)).toEqual([pa.body.id]);
    expect((await get(pb.body.id, tokenB)).body.priceCents).toBe(18990);
  });

  it.each(Object.values(Role))(
    'enforces tenant permission matrix for %s using CURRENT membership, not stale JWT/account roles',
    async (role) => {
      const p = await post();
      expect(p.status).toBe(201);
      await model('OrganizationMembership').updateOne(
        { userId: uid, organizationId: a },
        { $set: { roles: [role] } },
      );
      const reader = role !== Role.CUSTOMER,
        writer = [Role.SYSTEM_ADMIN, Role.ORGANIZATION_OWNER, Role.MANAGER].includes(role);
      expect((await get(p.body.id)).status).toBe(reader ? 200 : 403);
      expect((await http().get('/api/products').auth(tokenA, { type: 'bearer' })).status).toBe(
        reader ? 200 : 403,
      );
      expect((await post(product({ sku: 'NEW-' + role }))).status).toBe(writer ? 201 : 403);
      expect((await patch(p.body.id, { priceCents: 25000 })).status).toBe(writer ? 200 : 403);
      expect((await archive(p.body.id)).status).toBe(writer ? 200 : 403);
      expect((await post(product({ sku: 'OTHER-ORG' }), tokenB)).status).toBe(201);
    },
  );

  it('denies anonymous, refresh/sr1-as-JWT, personal context and revoked sessions', async () => {
    expect((await http().get('/api/products')).status).toBe(401);
    const personal = await login(null);
    expect(personal.status).toBe(201);
    expect(
      (await http().get('/api/products').auth(personal.body.access_token, { type: 'bearer' }))
        .status,
    ).toBe(403);
    const root = await login(a);
    expect(root.status).toBe(201);
    expect((await login(a)).status).toBe(201);
    const start = await http()
      .post('/api/auth/session-replacement/start')
      .send({ email: 'products@example.test', password, organizationId: a.toString() });
    expect(start.status).toBe(201);
    for (const bad of [root.body.refresh_token, start.body.replacement_token])
      expect((await http().get('/api/products').auth(bad, { type: 'bearer' })).status).toBe(401);
    expect((await http().post('/api/auth/logout').auth(tokenA, { type: 'bearer' })).status).toBe(
      200,
    );
    expect((await post()).status).toBe(401);
  });

  it.each([
    'membership-revoked',
    'membership-suspended',
    'organization-suspended',
    'account-suspended',
  ])('revalidates %s for the same previously valid token', async (kind) => {
    if (kind.startsWith('membership'))
      await model('OrganizationMembership').updateOne(
        { userId: uid, organizationId: a },
        { $set: { status: kind.endsWith('revoked') ? 'revoked' : 'suspended' } },
      );
    if (kind === 'organization-suspended')
      await model('Organization').updateOne({ _id: a }, { $set: { status: 'suspended' } });
    if (kind === 'account-suspended')
      await model('User').updateOne({ _id: uid }, { $set: { status: 'suspended' } });
    expect([401, 403]).toContain((await post()).status);
    expect(await model('Product').countDocuments()).toBe(0);
  });

  it('does not let even an admin change locked products or adopt malformed legacy rows', async () => {
    const p = await post();
    expect(p.status).toBe(201);
    await model('Product').updateOne({ _id: p.body.id }, { $set: { accessState: 'locked' } });
    expect((await get(p.body.id)).status).toBe(200);
    expect((await patch(p.body.id, { priceCents: 1 })).status).toBe(403);
    expect((await archive(p.body.id)).status).toBe(403);
    const id = new Types.ObjectId();
    await model('Product').collection.insertOne({
      _id: id,
      name: 'Unowned',
      sku: 'LEGACY',
      organizationId: a,
      priceCents: 1,
    });
    expect((await get(id.toString())).status).toBe(403);
    expect(
      (await http().get('/api/products').auth(tokenA, { type: 'bearer' })).body.items.map(
        (p) => p.id,
      ),
    ).toEqual([p.body.id]);
  });

  it('uses a real unique compound index across two pools; normalizes ASCII aliases and does not leak foreign catalog', async () => {
    const responses = await Promise.all([
      post(product({ sku: '  same-SKU ' })),
      post(product({ sku: 'SAME-sku' }), tokenA, 1),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await model('Product').countDocuments({ organizationId: a })).toBe(1);
    expect(
      await model('SecurityAuditRecord').countDocuments({
        event: AuditEvent.PRODUCT,
        result: 'allowed',
        action: 'create',
      }),
    ).toBe(1);
    const duplicate = await post(product({ sku: 'SAME-SKU' }));
    for (const conflict of [responses.find((r) => r.status === 409), duplicate]) {
      expect(conflict.status).toBe(409);
      expect(conflict.body).toEqual({
        statusCode: 409,
        message: 'SKU already exists in this organization',
        error: 'Conflict',
        code: 'PRODUCT_DUPLICATE_SKU',
      });
    }
    expect(
      await model('SecurityAuditRecord').countDocuments({
        event: AuditEvent.PRODUCT,
        action: 'create',
        result: 'denied',
      }),
    ).toBe(2);
    expect((await post(product({ sku: 'same-sku' }), tokenB)).status).toBe(201);
  });

  it('blocks writes immediately when the unique index is dropped and never recreates it at runtime', async () => {
    expect((await post()).status).toBe(201);
    await model('Product').collection.dropIndex('product_org_sku_unique');
    try {
      const denied = await post(product({ sku: 'NO-INDEX' }));
      expect(denied.status).toBe(503);
      expect(await model('Product').countDocuments()).toBe(1);
      expect(
        (await model('Product').collection.listIndexes().toArray()).some(
          (i) => i.name === 'product_org_sku_unique',
        ),
      ).toBe(false);
    } finally {
      await model('Product').createIndexes();
    }
    expect((await post(product({ sku: 'NO-INDEX' }))).status).toBe(201);
  });

  it.each(['create', 'update', 'conditional-update', 'archive'])(
    'rolls back product %s when the completion audit is rejected by a real Mongo validator',
    async (operation) => {
      let id: string;
      let revision: string;
      if (operation !== 'create') {
        const p = await post();
        expect(p.status).toBe(201);
        id = p.body.id;
        if (operation === 'conditional-update') {
          const seed = await patch(id, { expectedRevision: p.body.revision, priceCents: 19900 });
          expect(seed.status).toBe(200);
          revision = seed.body.revision;
          expect(revision).not.toBe(p.body.revision);
        }
      }
      const update = { priceCents: 1, name: 'Nome editado' };
      const attempt = () => {
        if (operation === 'create') return post();
        if (operation === 'archive') return archive(id);
        return patch(
          id,
          operation === 'conditional-update' ? { ...update, expectedRevision: revision } : update,
        );
      };
      const before = await model('Product').find().lean(),
        allowedBefore = await model('SecurityAuditRecord').countDocuments({
          event: AuditEvent.PRODUCT,
          result: 'allowed',
        });
      await db.db.command({
        collMod: 'security_audit_events',
        validator: {
          $or: [{ event: { $ne: AuditEvent.PRODUCT } }, { result: { $ne: 'allowed' } }],
        },
        validationLevel: 'strict',
      });
      try {
        const response = await attempt();
        expect(response.status).toBe(503);
        expect(await model('Product').find().lean()).toEqual(before);
        expect(
          await model('SecurityAuditRecord').countDocuments({
            event: AuditEvent.PRODUCT,
            result: 'allowed',
          }),
        ).toBe(allowedBefore);
      } finally {
        await db.db.command({
          collMod: 'security_audit_events',
          validator: {},
          validationLevel: 'strict',
        });
      }
      const recovered = await attempt();
      expect(recovered.status).toBe(operation === 'create' ? 201 : 200);
      if (operation === 'conditional-update') {
        expect(recovered.body).toMatchObject(update);
        expect(recovered.body.revision).not.toBe(revision);
      }
    },
  );

  it.each(['create', 'update', 'archive'])(
    'does not commit a completion audit when Mongo rejects the product %s',
    async (operation) => {
      const p = operation === 'create' ? undefined : await post();
      if (p) expect(p.status).toBe(201);
      const before = await model('Product').find().lean();
      const events = await model('SecurityAuditRecord').countDocuments({
        event: AuditEvent.PRODUCT,
        result: 'allowed',
      });
      await db.db.command({
        collMod: 'products',
        validator: { sku: { $eq: 'REJECT-ALL-TEST-WRITES' } },
        validationLevel: 'strict',
      });
      try {
        const response =
          operation === 'create'
            ? await post()
            : operation === 'update'
              ? await patch(p.body.id, { priceCents: 1 })
              : await archive(p.body.id);
        expect(response.status).toBe(503);
        expect(await model('Product').find().lean()).toEqual(before);
        expect(
          await model('SecurityAuditRecord').countDocuments({
            event: AuditEvent.PRODUCT,
            result: 'allowed',
          }),
        ).toBe(events);
      } finally {
        await db.db.command({ collMod: 'products', validator: {}, validationLevel: 'strict' });
      }
    },
  );

  it('retries a real transient write conflict without duplicating product or completion audit', async () => {
    const p = await post();
    expect(p.status).toBe(201);
    const armed = await db.db.admin().command({
      configureFailPoint: 'failCommand',
      mode: { times: 1 },
      data: {
        failCommands: ['findAndModify'],
        errorCode: 112,
        errorLabels: ['TransientTransactionError'],
      },
    });
    try {
      const response = await patch(p.body.id, { priceCents: 21000 });
      expect(response.status).toBe(200);
      expect((await get(p.body.id)).body.priceCents).toBe(21000);
      expect(await model('Product').countDocuments()).toBe(1);
      expect(
        await model('SecurityAuditRecord').countDocuments({
          event: AuditEvent.PRODUCT,
          action: 'update',
          result: 'allowed',
        }),
      ).toBe(1);
    } finally {
      const disabled = await db.db
        .admin()
        .command({ configureFailPoint: 'failCommand', mode: 'off' });
      expect(disabled.count).toBe(armed.count + 1);
    }
  });

  it.each(['update', 'conditional-update', 'archive'])(
    'serializes competing update/%s between two pools without resurrection or partial audit',
    async (operation) => {
      const p = await post();
      expect(p.status).toBe(201);
      const conditional = operation === 'conditional-update';
      let revision: string;
      if (conditional) {
        const seed = await patch(p.body.id, {
          expectedRevision: p.body.revision,
          priceCents: 19900,
        });
        expect(seed.status).toBe(200);
        revision = seed.body.revision;
        expect(revision).not.toBe(p.body.revision);
      }
      // Barrier after both live authorizations, before either starts its product write.
      let arrived = 0,
        release: () => void;
      const barrier = new Promise<void>((resolve) => (release = resolve));
      const spies = apps.map((app) => {
        const resources = app.get(ScopedResourcesService);
        const authorize = resources.authorize.bind(resources);
        return jest.spyOn(resources, 'authorize').mockImplementation(async (...args) => {
          const result = await authorize(...args);
          if (
            args[0] === PolicyResource.PRODUCT &&
            [PolicyAction.UPDATE, PolicyAction.DELETE].includes(args[1]) &&
            ++arrived <= 2
          ) {
            if (arrived === 2) release();
            await barrier;
          }
          return result;
        });
      });
      try {
        const precondition = conditional ? { expectedRevision: revision } : {};
        const first = { priceCents: 21000, name: 'Primeira edição', ...precondition };
        const second = { priceCents: 22000, brand: 'Outra marca', ...precondition };
        const responses = await Promise.all([
          patch(p.body.id, first),
          operation !== 'archive'
            ? patch(p.body.id, second, tokenA, 1)
            : http(1)
                .delete('/api/products/' + p.body.id)
                .auth(tokenA, { type: 'bearer' }),
        ]);
        expect(arrived).toBeGreaterThanOrEqual(2);
        const row = await model('Product').findById(p.body.id);
        if (operation === 'update') {
          expect(responses.map((r) => r.status)).toEqual([200, 200]);
          expect([21000, 22000]).toContain(row.priceCents);
        } else if (conditional) {
          expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
          const [winner, loser] =
            responses[0].status === 200 ? responses : responses.slice().reverse();
          expect(loser.body).toEqual({
            statusCode: 409,
            message: 'Product revision is outdated',
            error: 'Conflict',
            code: 'PRODUCT_STALE_REVISION',
          });
          expect(winner.body.revision).not.toBe(revision);
          expect(winner.body.priceCents).toBe(
            winner === responses[0] ? first.priceCents : second.priceCents,
          );
          expect(row.toObject()).toMatchObject({
            priceCents: winner.body.priceCents,
            revision: winner.body.revision,
            name: winner === responses[0] ? first.name : p.body.name,
            brand: winner === responses[1] ? second.brand : p.body.brand,
          });
          const requestIds = [winner.headers['x-request-id'], loser.headers['x-request-id']];
          expect(requestIds[0]).toEqual(expect.any(String));
          expect(requestIds[1]).toEqual(expect.any(String));
          expect(requestIds[0]).not.toBe(requestIds[1]);
          const outcomes = await model('SecurityAuditRecord')
            .find({
              event: AuditEvent.PRODUCT,
              phase: 'service',
              action: 'update',
              targetId: p.body.id,
              requestId: { $in: requestIds },
            })
            .select({ _id: 0, requestId: 1, result: 1 })
            .sort({ result: 1 })
            .lean();
          expect(outcomes).toEqual([
            { requestId: requestIds[0], result: 'allowed' },
            { requestId: requestIds[1], result: 'denied' },
          ]);
        } else {
          expect(responses[1].status).toBe(200);
          expect([200, 403]).toContain(responses[0].status);
          expect(row.archivedAt).toBeInstanceOf(Date);
          expect((await get(p.body.id)).status).toBe(404);
          expect((await patch(p.body.id, { priceCents: 1 })).status).toBe(403);
        }
        expect(
          await model('SecurityAuditRecord').countDocuments({
            event: AuditEvent.PRODUCT,
            result: 'allowed',
            action: { $in: ['update', 'delete'] },
          }),
        ).toBe(responses.filter((r) => r.status === 200).length + (conditional ? 1 : 0));
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    },
  );

  it.each(['non-unique', 'partial', 'sparse'])(
    'fails closed for an inadequate %s SKU index without repairing DDL',
    async (kind) => {
      await model('Product').collection.dropIndex('product_org_sku_unique');
      try {
        await model('Product').collection.createIndex(
          { organizationId: 1, sku: 1 },
          {
            name: 'inadequate_test_index',
            ...(kind === 'non-unique' ? {} : { unique: true }),
            ...(kind === 'sparse' ? { sparse: true } : {}),
            ...(kind === 'partial' ? { partialFilterExpression: { archivedAt: null } } : {}),
          },
        );
        expect((await post()).status).toBe(503);
        expect(await model('Product').countDocuments()).toBe(0);
      } finally {
        await model('Product').collection.dropIndex('inadequate_test_index');
        await model('Product').createIndexes();
      }
    },
  );

  it('ignores tenant headers and denies forged direct-service contexts despite admin claims', async () => {
    const pa = await post(),
      pb = await post(product(), tokenB);
    expect(pa.status).toBe(201);
    expect(pb.status).toBe(201);
    const response = await http()
      .get('/api/products')
      .auth(tokenA, { type: 'bearer' })
      .set('X-Tenant-ID', b.toString())
      .set('X-Organization-ID', b.toString());
    expect(response.status).toBe(200);
    expect(response.body.items.map((p) => p.id)).toEqual([pa.body.id]);
    const actor = await subject();
    await expect(
      apps[0].get(ProductsService).get(pb.body.id, {
        ...actor,
        organizationId: b.toString(),
        roles: [Role.SYSTEM_ADMIN],
      }),
    ).rejects.toThrow();
  });

  it('bounds cursor pagination, rejects Mongo filters and never returns archived or foreign rows', async () => {
    for (let i = 0; i < 4; i++)
      expect((await post(product({ sku: 'PAGE-' + i }))).status).toBe(201);
    expect((await post(product({ sku: 'B-ROW' }), tokenB)).status).toBe(201);
    const first = await http().get('/api/products?limit=2').auth(tokenA, { type: 'bearer' });
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.nextCursor).toBeTruthy();
    const second = await http()
      .get('/api/products?limit=2&before=' + first.body.nextCursor)
      .auth(tokenA, { type: 'bearer' });
    expect(second.body.items).toHaveLength(2);
    expect(second.body.nextCursor).toBeNull();
    expect(new Set([...first.body.items, ...second.body.items].map((p) => p.id)).size).toBe(4);
    for (const query of [
      'limit=0',
      'limit=101',
      'limit=1.5',
      'limit=no',
      'before=no',
      'ownerId=anything',
      'where[$ne]=null',
      'status[$ne]=active',
    ])
      expect(
        (
          await http()
            .get('/api/products?' + query)
            .auth(tokenA, { type: 'bearer' })
        ).status,
      ).toBe(400);
  });

  const exactSku = (sku: string, token = tokenA) =>
    http().get('/api/products').query({ sku }).auth(token, { type: 'bearer' });

  it('looks up an exact canonical SKU with existing visibility, pricing and tenant boundaries', async () => {
    const pa = await post(product({ sku: 'SKU.EXACT-1' }));
    const pb = await post(
      product({ sku: 'SKU.EXACT-1', saleUnit: 'kg', priceCents: 640, status: 'discontinued' }),
      tokenB,
    );
    expect(pa.status).toBe(201);
    expect(pb.status).toBe(201);
    expect((await post(product({ sku: 'FOREIGN-ONLY' }), tokenB)).status).toBe(201);
    for (const [token, expected] of [
      [tokenA, pa.body],
      [tokenB, pb.body],
    ] as const) {
      const response = await exactSku('  sku.Exact-1  ', token);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ items: [expected], nextCursor: null });
      expect(response.body.items[0]).not.toHaveProperty('organizationId');
    }
    expect(pa.body).toMatchObject({ priceCents: 18990, saleUnit: 'unit', status: 'active' });
    expect(pb.body).toMatchObject({ priceCents: 640, saleUnit: 'kg', status: 'discontinued' });
    const plan = await model('Product')
      .findOne({
        organizationId: a,
        sku: 'SKU.EXACT-1',
        ownerId: { $type: 'objectId' },
        createdBy: { $type: 'objectId' },
        accessState: { $in: ['active', 'locked'] },
        archivedAt: null,
      })
      .collation({ locale: 'simple' })
      .explain('executionStats');
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain('product_org_sku_unique');
    expect(plan.executionStats).toMatchObject({
      nReturned: 1,
      totalKeysExamined: 1,
      totalDocsExamined: 1,
    });
    expect((await archive(pa.body.id)).status).toBe(200);
    for (const sku of ['sku.exact-1', 'SKU.EXACT', 'FOREIGN-ONLY', 'NONEXISTENT']) {
      const response = await exactSku(sku);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ items: [], nextCursor: null });
    }
    expect((await exactSku('SKU.EXACT-1', tokenB)).body.items).toEqual([pb.body]);
    expect(await model('Product').countDocuments()).toBe(3);
  });

  const listWithQuery = (query: string, token = tokenA) =>
    http()
      .get('/api/products?' + query)
      .auth(token, { type: 'bearer' });

  it('filters each commercial status before paginating without exposing foreign or archived products', async () => {
    const first = await post(product({ sku: 'ACTIVE-ONE' }));
    const middle = await post(product({ sku: 'DISCONTINUED', status: 'discontinued' }));
    const last = await post(product({ sku: 'ACTIVE-TWO', status: 'active' }));
    const archived = await post(product({ sku: 'ARCHIVED', status: 'discontinued' }));
    const foreign = await post(product({ sku: 'FOREIGN', status: 'discontinued' }), tokenB);
    for (const response of [first, middle, last, archived, foreign])
      expect(response.status).toBe(201);
    expect(first.body.status).toBe('active');
    expect((await archive(archived.body.id)).status).toBe(200);

    const active = await listWithQuery('status=active&limit=1');
    expect(active.status).toBe(200);
    expect(active.body).toEqual({ items: [last.body], nextCursor: last.body.id });
    const tail = await listWithQuery('status=active&limit=1&before=' + active.body.nextCursor);
    expect(tail.status).toBe(200);
    expect(tail.body).toEqual({ items: [first.body], nextCursor: null });

    for (const [token, expected] of [
      [tokenA, middle.body],
      [tokenB, foreign.body],
    ]) {
      const discontinued = await listWithQuery('status=discontinued', token);
      expect(discontinued.status).toBe(200);
      expect(discontinued.body).toEqual({ items: [expected], nextCursor: null });
    }
    const unfiltered = await listWithQuery('limit=3');
    expect(unfiltered.status).toBe(200);
    expect(unfiltered.body).toEqual({
      items: [last.body, middle.body, first.body],
      nextCursor: null,
    });
  });

  it('intersects commercial status with exact SKU without changing the singleton contract', async () => {
    const pa = await post(product({ sku: 'MIXED' }));
    const pb = await post(product({ sku: 'MIXED', status: 'discontinued' }), tokenB);
    expect(pa.status).toBe(201);
    expect(pb.status).toBe(201);
    for (const [token, status, expected] of [
      [tokenA, 'active', [pa.body]],
      [tokenA, 'discontinued', []],
      [tokenB, 'active', []],
      [tokenB, 'discontinued', [pb.body]],
    ] as const) {
      const response = await listWithQuery('sku=%20mixed%20&limit=1&status=' + status, token);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ items: expected, nextCursor: null });
    }
    expect((await archive(pa.body.id)).status).toBe(200);
    const archived = await listWithQuery('sku=MIXED&status=active');
    expect(archived.status).toBe(200);
    expect(archived.body).toEqual({ items: [], nextCursor: null });
  });

  it('rejects invalid commercial status and invalid pagination combinations', async () => {
    for (const query of [
      'status=',
      'status=null',
      'status=ACTIVE',
      'status=active%20',
      'status=archived',
      'status=active&status=active',
      'status[]=active',
      'status=active&limit=101',
      'status=active&sku=A&limit=0',
      'status=active&before=invalid',
      'status=active&sku=A&before=' + new Types.ObjectId(),
    ]) {
      const response = await listWithQuery(query);
      expect(response.status).toBe(400);
      expect(response.body).not.toHaveProperty('items');
    }
    const actor = await subject(),
      service = apps[0].get(ProductsService);
    for (const status of [null, false, 1, ['active'], {}, 'archived'])
      await expect(service.list({ limit: 25, status } as any, actor)).rejects.toMatchObject({
        status: 400,
      });
  });

  it('applies species and status before pagination, keeping non-matches, archives and foreign rows out', async () => {
    const first = await post(product({ sku: 'DOG-FIRST', targetSpecies: 'dog' }));
    const cat = await post(product({ sku: 'CAT-ONLY', targetSpecies: 'cat' }));
    const discontinued = await post(
      product({ sku: 'DOG-DISCONTINUED', targetSpecies: 'dog', status: 'discontinued' }),
    );
    const last = await post(product({ sku: 'DOG-LAST', targetSpecies: 'dog' }));
    const archived = await post(product({ sku: 'DOG-ARCHIVED', targetSpecies: 'dog' }));
    const foreign = await post(product({ sku: 'DOG-FOREIGN', targetSpecies: 'dog' }), tokenB);
    for (const r of [first, cat, discontinued, last, archived, foreign]) expect(r.status).toBe(201);
    expect((await archive(archived.body.id)).status).toBe(200);

    const filter = 'targetSpecies=dog&status=active&limit=1';
    const page = await listWithQuery(filter);
    expect(page.status).toBe(200);
    expect(page.body).toEqual({ items: [last.body], nextCursor: last.body.id });
    const tail = await listWithQuery(filter + '&before=' + page.body.nextCursor);
    expect(tail.status).toBe(200);
    expect(tail.body).toEqual({ items: [first.body], nextCursor: null });

    const everyStatus = await listWithQuery('targetSpecies=dog');
    expect(everyStatus.status).toBe(200);
    expect(everyStatus.body).toEqual({
      items: [last.body, discontinued.body, first.body],
      nextCursor: null,
    });
    const allSpecies = await listWithQuery('status=active&limit=3');
    expect(allSpecies.status).toBe(200);
    expect(allSpecies.body).toEqual({ items: [last.body, cat.body, first.body], nextCursor: null });
    const otherOrg = await listWithQuery(filter, tokenB);
    expect(otherOrg.status).toBe(200);
    expect(otherOrg.body).toEqual({ items: [foreign.body], nextCursor: null });
  });

  it('intersects species, normalized SKU and status without changing the singleton contract', async () => {
    const pa = await post(product({ sku: 'SAME-SPECIES-TEST', targetSpecies: 'dog' }));
    const pb = await post(
      product({ sku: 'SAME-SPECIES-TEST', targetSpecies: 'cat', status: 'discontinued' }),
      tokenB,
    );
    expect(pa.status).toBe(201);
    expect(pb.status).toBe(201);
    for (const [suffix, token, items] of [
      ['targetSpecies=dog&status=active', tokenA, [pa.body]],
      ['targetSpecies=cat&status=active', tokenA, []],
      ['targetSpecies=dog&status=discontinued', tokenA, []],
      ['targetSpecies=cat&status=discontinued', tokenA, []],
      ['targetSpecies=cat&status=discontinued', tokenB, [pb.body]],
    ] as const) {
      const r = await listWithQuery('sku=%20same-species-test%20&limit=1&' + suffix, token);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ items, nextCursor: null });
    }
    expect((await archive(pa.body.id)).status).toBe(200);
    const archived = await listWithQuery('sku=SAME-SPECIES-TEST&targetSpecies=dog');
    expect(archived.status).toBe(200);
    expect(archived.body).toEqual({ items: [], nextCursor: null });
  });

  it('accepts every model species literally and rejects malformed species in HTTP and service', async () => {
    const other = await post(product({ sku: 'OTHER-SPECIES', targetSpecies: 'other' }));
    const dog = await post(product({ sku: 'DOG-SPECIES', targetSpecies: 'dog' }));
    expect(other.status).toBe(201);
    expect(dog.status).toBe(201);
    for (const species of Object.values(TargetSpecies)) {
      const r = await listWithQuery('targetSpecies=' + species);
      expect(r.status).toBe(200);
      const expected =
        species === TargetSpecies.OTHER
          ? [other.body]
          : species === TargetSpecies.DOG
            ? [dog.body]
            : [];
      expect(r.body).toEqual({ items: expected, nextCursor: null });
    }
    for (const query of [
      'targetSpecies=',
      'targetSpecies=null',
      'targetSpecies=dogs',
      'targetSpecies=DOG',
      'targetSpecies=%20dog',
      'targetSpecies=dog&targetSpecies=dog',
      'targetSpecies[]=dog',
      'targetSpecies=dog&before=invalid',
      'targetSpecies=dog&limit=101',
      'targetSpecies=dog&sku=DOG-SPECIES&before=' + dog.body.id,
    ]) {
      const r = await listWithQuery(query);
      expect(r.status).toBe(400);
      expect(r.body).not.toHaveProperty('items');
    }
    const actor = await subject(),
      service = apps[0].get(ProductsService);
    for (const targetSpecies of [null, false, 1, ['dog'], {}, 'wildcard'])
      await expect(service.list({ limit: 25, targetSpecies } as any, actor)).rejects.toMatchObject({
        status: 400,
      });
  });

  it('rejects malformed SKU and cursor combinations at the HTTP and service boundaries', async () => {
    for (const query of [
      'sku=',
      'sku=%20',
      'sku=%C3%9F',
      'sku=A%2AB',
      'sku=' + 'A'.repeat(65),
      'sku=A&sku=B',
      'sku[]=A',
      'sku[$ne]=A',
      'sku=A&limit=0',
      'sku=A&organizationId=' + b,
      'sku=A&before=' + new Types.ObjectId(),
    ]) {
      const response = await http()
        .get('/api/products?' + query)
        .auth(tokenA, { type: 'bearer' });
      expect(response.status).toBe(400);
      expect(response.body).not.toHaveProperty('items');
    }
    const actor = await subject(),
      service = apps[0].get(ProductsService);
    for (const invalid of [null, ['A'], { $ne: 'A' }, 123])
      await expect(service.list({ limit: 25, sku: invalid } as any, actor)).rejects.toMatchObject({
        status: 400,
      });
    await expect(
      service.list({ limit: 25, sku: 'A', before: new Types.ObjectId().toString() }, actor),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('revalidates catalog permissions and session revocation for SKU and filtered listings', async () => {
    expect((await post()).status).toBe(201);
    expect((await exactSku('RACAO-CAO-15KG')).status).toBe(200);
    expect((await listWithQuery('status=active')).status).toBe(200);
    expect((await listWithQuery('targetSpecies=dog&status=active')).status).toBe(200);
    const scope = { userId: uid, organizationId: a };
    await model('OrganizationMembership').updateOne(scope, { $set: { roles: ['CUSTOMER'] } });
    expect((await exactSku('RACAO-CAO-15KG')).status).toBe(403);
    expect((await listWithQuery('status=active')).status).toBe(403);
    expect((await listWithQuery('targetSpecies=dog&status=active')).status).toBe(403);
    await model('OrganizationMembership').updateOne(scope, { $set: { roles: ['MANAGER'] } });
    expect((await http().post('/api/auth/logout').auth(tokenA, { type: 'bearer' })).status).toBe(
      200,
    );
    const revoked = await exactSku('RACAO-CAO-15KG');
    expect(revoked.status).toBe(401);
    expect(revoked.body).not.toHaveProperty('items');
    expect((await listWithQuery('status=active')).status).toBe(401);
    expect((await listWithQuery('targetSpecies=dog&status=active')).status).toBe(401);
  });

  it('fails closed when Mongo rejects list authorization audit without writing SKU or query data', async () => {
    const sku = 'PRIVATE-LOOKUP-ONLY-441';
    expect((await post(product({ sku }))).status).toBe(201);
    const before = await model('Product').find().lean();
    const validator = {
      $or: [
        { event: { $ne: AuditEvent.AUTHORIZATION } },
        { action: { $ne: 'list' } },
        { result: { $ne: 'allowed' } },
      ],
    };
    await db.db.command({ collMod: 'security_audit_events', validator, validationLevel: 'strict' });
    try {
      for (const failure of [
        await exactSku(sku),
        await listWithQuery('status=active'),
        await listWithQuery('status=active&sku=' + sku),
        await listWithQuery('targetSpecies=dog&status=active'),
        await listWithQuery('targetSpecies=dog&status=active&sku=' + sku),
      ]) {
        expect(failure.status).toBe(503);
        expect(failure.body).not.toHaveProperty('items');
        expect(JSON.stringify(failure.body)).not.toContain(sku);
      }
      expect(await model('Product').find().lean()).toEqual(before);
    } finally {
      await db.db.command({
        collMod: 'security_audit_events',
        validator: {},
        validationLevel: 'strict',
      });
    }
    const recovered = await exactSku(sku);
    expect(recovered.status).toBe(200);
    expect(recovered.body.items).toHaveLength(1);
    const filtered = await listWithQuery('status=active&sku=' + sku);
    expect(filtered.status).toBe(200);
    expect(filtered.body).toEqual(recovered.body);
    const combined = await listWithQuery('targetSpecies=dog&status=active&sku=' + sku);
    expect(combined.status).toBe(200);
    expect(combined.body).toEqual(recovered.body);
    for (const response of [recovered, filtered, combined, await exactSku(sku + '-MISSING')]) {
      const events = await model('SecurityAuditRecord')
        .find({ requestId: response.headers['x-request-id'] })
        .lean();
      expect(events.length).toBeGreaterThan(0);
      expect(JSON.stringify(events)).not.toContain(sku);
      expect(JSON.stringify(events)).not.toContain('sku=');
      expect(JSON.stringify(events)).not.toContain('status=');
      expect(JSON.stringify(events)).not.toContain('targetSpecies');
    }
  });

  it('defends direct service callers and does not expose products through user readers', async () => {
    const actor = await subject(),
      service = apps[0].get(ProductsService),
      generic = apps[0].get(ScopedResourcesService);
    for (const data of [
      product({ ownerId: uid.toString() }),
      product({ student: uid.toString() }),
      product({ priceCents: '1' }),
      product({ roles: ['SYSTEM_ADMIN'] }),
    ])
      await expect(service.create(data as any, actor)).rejects.toThrow();
    const p = await service.create(product() as any, actor);
    expect(p.sku).toBe('RACAO-CAO-15KG');
    await expect(
      service.update(p._id.toString(), { sku: 'OTHER' } as any, actor),
    ).rejects.toThrow();
    await expect(service.update(p._id.toString(), {} as any, actor)).rejects.toThrow();
    await expect(generic.get(PolicyResource.PRODUCT, p._id.toString(), actor)).rejects.toThrow();
    await expect(generic.list(PolicyResource.PRODUCT, actor)).rejects.toThrow();
    await model('OrganizationMembership').updateOne(
      { userId: uid, organizationId: a },
      { $set: { roles: ['CUSTOMER'] } },
    );
    await expect(service.create(product({ sku: 'DENIED' }) as any, actor)).rejects.toThrow();
    expect(await model('Product').countDocuments()).toBe(1);
  });

  it('keeps mutation outcomes correlated and audit bodies free of product text, password and credentials', async () => {
    const p = await post(product({ description: 'private-catalog-description' }));
    expect(p.status).toBe(201);
    expect((await patch(p.body.id, { priceCents: 20000 })).status).toBe(200);
    expect((await archive(p.body.id)).status).toBe(200);
    const events = await model('SecurityAuditRecord')
      .find({ event: AuditEvent.PRODUCT, result: 'allowed' })
      .sort({ _id: 1 })
      .lean();
    expect(events.map((e) => e.action)).toEqual(['create', 'update', 'delete']);
    expect(
      events.every(
        (e) =>
          e.targetId === p.body.id &&
          e.organizationId.toString() === a.toString() &&
          e.actorUserId.toString() === uid.toString(),
      ),
    ).toBe(true);
    const dump = JSON.stringify(await model('SecurityAuditRecord').find().lean());
    for (const secret of [
      password,
      tokenA,
      tokenB,
      'private-catalog-description',
      'Marca de teste',
    ])
      expect(dump).not.toContain(secret);
  });

  it.each(['source', 'compiled'])(
    'initializes empty storage via %s CLI, refuses duplicates without repair and requires its dedicated URI',
    async (variant) => {
      const uri = new URL(process.env.SESSIONS_TEST_MONGO_URL);
      uri.pathname = '/' + database;
      const args =
        variant === 'source'
          ? [
              '-r',
              'ts-node/register',
              '-r',
              'tsconfig-paths/register',
              'src/commands/initialize-products.script.ts',
            ]
          : ['dist/commands/initialize-products.script.js'];
      await model('Product').collection.drop();
      const result = execFileSync(process.execPath, args, {
        cwd: process.cwd(),
        env: { ...process.env, PRODUCTS_MONGO_URL: uri.toString() },
        encoding: 'utf8',
        timeout: 30000,
      });
      expect(result).toContain('Product catalog storage initialized');
      expect(await model('Product').countDocuments()).toBe(0);
      const first = await post(product({ sku: 'FIRST' }));
      const second = await post(product({ sku: 'SECOND' }));
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      await model('Product').collection.dropIndex('product_org_sku_unique');
      await model('Product').collection.updateOne(
        { _id: new Types.ObjectId(second.body.id) },
        { $set: { sku: 'FIRST' } },
      );
      try {
        expect(() =>
          execFileSync(process.execPath, args, {
            cwd: process.cwd(),
            env: { ...process.env, PRODUCTS_MONGO_URL: uri.toString() },
            encoding: 'utf8',
            timeout: 30000,
            stdio: 'pipe',
          }),
        ).toThrow();
        expect(await model('Product').countDocuments({ sku: 'FIRST' })).toBe(2);
        expect((await post(product({ sku: 'BLOCKED' }))).status).toBe(503);
      } finally {
        await model('Product').deleteOne({ _id: second.body.id });
        await model('Product').createIndexes();
      }
      expect(() =>
        execFileSync(process.execPath, args, {
          cwd: process.cwd(),
          env: { ...process.env, PRODUCTS_MONGO_URL: '', MONGO_URL: uri.toString() },
          encoding: 'utf8',
          timeout: 30000,
          stdio: 'pipe',
        }),
      ).toThrow();
    },
  );
});
