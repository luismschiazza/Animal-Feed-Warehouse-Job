import { INestApplication } from '@nestjs/common';
import { Connection } from 'mongoose';
import { deepEqual, equal, ok } from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { mock } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { AuditEvent } from '@/common/audit/security-audit.schema';
import { SessionReplacementService } from '@/features/auth/services/session-replacement.service';
import { generateReplacementToken } from '@/features/auth/tokens/session-replacement-token';

// Run in the real AppModule smoke. The local address exercises the actual IP tracker;
// we do not trust forwarded headers, override the guard/storage, or change the real TTL.
function call(base: string, path: string, body?: object, localAddress = '127.0.0.2') {
  return new Promise<{
    status: number;
    limit?: string;
    remaining?: string;
    reset?: string;
    retryAfter: number;
    requestId?: string;
    message?: string;
  }>((resolve, reject) => {
    const req = request(
      base + '/api' + path,
      {
        localAddress,
        agent: false,
        method: body ? 'POST' : 'GET',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('error', reject);
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => {
          try {
            const json = text && res.headers['content-type']?.includes('application/json');
            resolve({
              status: res.statusCode,
              limit: res.headers['x-ratelimit-limit']?.toString(),
              remaining: res.headers['x-ratelimit-remaining']?.toString(),
              reset: res.headers['x-ratelimit-reset']?.toString(),
              retryAfter: Number(res.headers['retry-after']),
              requestId: res.headers['x-request-id']?.toString(),
              message: json ? JSON.parse(text).message : undefined,
            });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

export async function verifySessionReplacementThrottling(
  app: INestApplication,
  db: Connection,
  credentials: { email: string; password: string; organizationId: string },
) {
  const base = await app.getUrl();
  const root = '/auth/session-replacement/';
  const ticket = { replacementToken: generateReplacementToken().token };
  const service = app.get(SessionReplacementService);
  const cases = [
    { route: 'start', method: 'start', limit: 5, status: 409, body: credentials },
    {
      route: 'recover',
      method: 'recover',
      limit: 5,
      status: 401,
      body: {
        ...credentials,
        flowId: randomUUID(),
        recoveryRequestId: randomUUID(),
        recoveryVerifier: randomBytes(32).toString('base64url'),
      },
    },
    {
      route: 'confirm',
      method: 'confirm',
      limit: 5,
      status: 401,
      body: { ...ticket, sessionId: randomUUID() },
    },
    { route: 'cancel', method: 'cancel', limit: 5, status: 401, body: ticket },
    { route: 'sessions', method: 'list', limit: 10, status: 401, body: ticket },
  ] as const;
  const spies = cases.map(({ method }) => mock.method(service, method));
  const audit = db.models.SecurityAuditRecord;
  const denied = (requestId: string) => ({
    requestId,
    event: AuditEvent.REQUEST,
    result: 'denied',
    phase: 'http',
  });
  try {
    const observations = [];
    for (const spec of cases) {
      const send = () => call(base, root + spec.route, spec.body);
      const admitted = [];
      for (let i = 0; i < spec.limit; i++) admitted.push(await send());
      observations.push({ spec, admitted, blocked: await send() });
    }
    const boundary = observations.map(({ spec, blocked }) => `${spec.route}=${blocked.status}`);
    deepEqual(
      boundary,
      cases.map(({ route }) => `${route}=429`),
      `Observed boundaries: ${boundary.join(', ')}`,
    );
    for (const [i, { spec, admitted, blocked }] of observations.entries()) {
      equal(admitted[0].reset, '60', spec.route);
      deepEqual(
        admitted.map((r) => r.status),
        Array(spec.limit).fill(spec.status),
        spec.route,
      );
      deepEqual(
        admitted.map((r) => r.limit),
        Array(spec.limit).fill(String(spec.limit)),
        spec.route,
      );
      deepEqual(
        admitted.map((r) => r.remaining),
        Array.from({ length: spec.limit }, (_, i) => String(spec.limit - i - 1)),
        spec.route,
      );
      equal(
        spies[i].mock.callCount(),
        spec.limit,
        `${spec.route}: blocked request entered the service`,
      );
      ok(blocked.retryAfter > 0 && blocked.retryAfter <= 60, spec.route);
      ok(blocked.requestId, spec.route);
      equal(await audit.countDocuments(denied(blocked.requestId)), 1, spec.route);
    }
    console.info(
      `PASS H-01 boundaries, independent route counters, audited 429 and no service entry: ${boundary.join(', ')}`,
    );

    const [start] = cases;
    const separateTracker = await call(base, root + start.route, start.body, '127.0.0.1');
    equal(separateTracker.status, start.status);
    equal(separateTracker.remaining, '4');
    equal(spies[0].mock.callCount(), 6);
    console.info('PASS H-01 independent tracker for a different loopback address');

    // Fail the same mandatory HTTP audit insert in Mongo, not an earlier business audit.
    await db.db.command({
      collMod: 'security_audit_events',
      validator: { $nor: [{ event: AuditEvent.REQUEST, result: 'denied', phase: 'http' }] },
      validationLevel: 'strict',
    });
    try {
      const failed = await call(base, root + start.route, start.body);
      equal(failed.status, 503);
      equal(failed.message, 'Security service unavailable');
      ok(failed.retryAfter > 0);
      ok(failed.requestId);
      equal(await audit.countDocuments({ requestId: failed.requestId }), 0);
      equal(spies[0].mock.callCount(), 6);
    } finally {
      await db.db.command({
        collMod: 'security_audit_events',
        validator: {},
        validationLevel: 'strict',
      });
    }
    equal((await call(base, root + start.route, start.body)).status, 429);
    console.info(
      'PASS H-01 mandatory audit rejection fails closed with 503; restored audit returns 429',
    );

    for (const [route, status] of [
      ['login', 401],
      ['refresh', 400],
    ] as const) {
      for (let i = 0; i < 5; i++) {
        const control = await call(base, '/auth/' + route, {});
        equal(control.status, status, route);
        equal(control.remaining, String(4 - i), route);
        if (i === 0) equal(control.reset, '60', route);
      }
      equal((await call(base, '/auth/' + route, {})).status, 429, route);
    }
    for (let i = 0; i < 6; i++) {
      const control = await call(base, '');
      equal(control.status, 200);
      equal(control.limit, undefined);
    }
    console.info('PASS H-01 login and refresh retain 5/60; unrelated GET remains unthrottled');

    // Wait out the real default 60-second block, including the last replacement key.
    const last = cases[cases.length - 1];
    const waiting = await call(base, root + last.route, last.body);
    equal(waiting.status, 429);
    ok(waiting.retryAfter > 0 && waiting.retryAfter <= 60);
    await setTimeout(waiting.retryAfter * 1_000 + 250);
    for (const [i, spec] of cases.entries()) {
      const before = spies[i].mock.callCount();
      const reset = await call(base, root + spec.route, spec.body);
      equal(reset.status, spec.status, spec.route);
      equal(reset.remaining, String(spec.limit - 1), spec.route);
      equal(spies[i].mock.callCount(), before + 1, spec.route);
    }
    console.info('PASS H-01 all five replacement counters expire and admit the next request');
  } finally {
    for (const spy of spies) spy.mock.restore();
  }
}
