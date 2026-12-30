import {
  Controller,
  ForbiddenException,
  Get,
  INestApplication,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_FILTER } from '@nestjs/core';
import { getConnectionToken } from '@nestjs/mongoose';
import { ExpressAdapter } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Request, Response } from 'express';
import { EventEmitter } from 'node:events';
import { Server } from 'node:http';
import * as request from 'supertest';
import { HealthController } from '@/app/operations/health.controller';
import { OperationsService } from '@/app/operations/operations.service';
import { AuditContext } from '@/common/audit/audit-context.service';
import { SecurityAuditService } from '@/common/audit/security-audit.service';
import { SecurityExceptionFilter } from '@/common/audit/security-exception.filter';
import { configureApp } from '@/common/bootstrap/app-setup';
import { retainHttpWork, trackNestRoutes } from '@/common/bootstrap/http-work';

let arrived: () => void;
let release: () => void;
let gate: Promise<void>;

let guardArrived: () => void;
let guardGate: Promise<void>;
const guard = {
  async canActivate() {
    guardArrived();
    await guardGate;
    throw new ForbiddenException();
  },
};

@Controller('work')
class WorkController {
  @Get()
  async work() {
    arrived();
    await gate;
    return { completed: true };
  }

  @Get('guarded')
  @UseGuards(guard)
  guarded() {
    throw new Error('The denied guard must prevent the handler from executing');
  }
}

describe('Operational probes and drain', () => {
  let app: INestApplication;
  let operations: OperationsService;
  const command = jest.fn();
  const record = jest.fn();
  let disconnected: () => void;
  const connection = { readyState: 1, db: { admin: () => ({ command }) } };

  beforeEach(async () => {
    connection.readyState = 1;
    command.mockReset().mockResolvedValue({ isWritablePrimary: true, setName: 'test' });
    record.mockReset().mockResolvedValue(undefined);
    const module = await Test.createTestingModule({
      controllers: [HealthController, WorkController],
      providers: [
        OperationsService,
        AuditContext,
        { provide: getConnectionToken(), useValue: connection },
        { provide: SecurityAuditService, useValue: { record } },
        { provide: APP_FILTER, useClass: SecurityExceptionFilter },
      ],
    }).compile();
    const adapter = new ExpressAdapter();
    trackNestRoutes(adapter);
    app = module.createNestApplication(adapter, { logger: false });
    operations = app.get(OperationsService);
    operations.bindServer(app.getHttpServer());
    app.use(operations.track);
    app.use((_req: Request, res: Response, next: () => void) => {
      if (disconnected) res.once('close', disconnected);
      next();
    });
    configureApp(app, new ConfigService());
    await app.listen(0, '127.0.0.1');
  });

  afterEach(async () => {
    disconnected = undefined;
    release?.();
    await app.close();
  });

  it('reports process health independently, while readiness requires a writable replica primary', async () => {
    const http = request(app.getHttpServer());
    await http.get('/api/health/live').expect(200).expect('Cache-Control', 'no-store');
    expect(command).not.toHaveBeenCalled();
    await http.get('/api/health/ready').expect(200).expect('Cache-Control', 'no-store');
    expect(command).toHaveBeenCalledWith(
      { hello: 1 },
      { readPreference: 'primary', timeoutMS: 1000 },
    );
    command.mockResolvedValueOnce({ isWritablePrimary: true });
    await http.get('/api/health/ready').expect(503);
    command.mockResolvedValueOnce({ isWritablePrimary: false, setName: 'test' });
    await http.get('/api/health/ready').expect(503);
    command.mockRejectedValueOnce(new Error('fixture-sensitive-address'));
    const failure = await http.get('/api/health/ready').expect(503);
    expect(failure.text).not.toContain('fixture-sensitive-address');
    connection.readyState = 0;
    await http.get('/api/health/live').expect(200);
    await http.get('/api/health/ready').expect(503);
    expect(command).toHaveBeenCalledTimes(4);
    connection.readyState = 1;
    await http.get('/api/health/ready').expect(200);
    expect(record).not.toHaveBeenCalled();
  });

  it('completes negative readiness without starting a stalled persistent audit', async () => {
    const http = request(app.getHttpServer());
    let releaseAudit: () => void;
    const stalled = new Promise<void>((resolve) => (releaseAudit = resolve));
    const auditStarted = new Promise<string>((resolve) => {
      record.mockImplementation(() => {
        resolve('audit started');
        return stalled;
      });
    });
    connection.readyState = 0;
    const probe = http
      .get('/api/health/ready')
      .expect(503, { statusCode: 503, message: 'Security service unavailable' })
      .expect('Cache-Control', 'no-store')
      .expect('X-Request-Id', /^[a-f0-9-]{36}$/)
      .then(() => 'response completed');
    try {
      await expect(Promise.race([probe, auditStarted])).resolves.toBe('response completed');
      expect(record).not.toHaveBeenCalled();
    } finally {
      releaseAudit();
      await probe;
    }
  });

  it('keeps unexpected readiness exceptions under the global security filter', async () => {
    const http = request(app.getHttpServer());
    jest
      .spyOn(operations, 'ready')
      .mockRejectedValueOnce(new Error('fixture-sensitive-detail'))
      .mockRejectedValueOnce(new ServiceUnavailableException('fixture-sensitive-detail'));
    await http.get('/api/health/ready').expect(500, {
      statusCode: 500,
      message: 'Internal server error',
    });
    await http.get('/api/health/ready').expect(503, {
      statusCode: 503,
      message: 'Security service unavailable',
    });
    expect(record).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledWith('request', 'error', 'http', undefined);
  });

  it('still audits an ordinary denial and fails closed if that audit fails', async () => {
    guardArrived = jest.fn();
    guardGate = Promise.resolve();
    const http = request(app.getHttpServer());
    await http.get('/api/work/guarded').expect(403);
    expect(record).toHaveBeenCalledWith('request', 'denied', 'http', undefined);
    record.mockRejectedValueOnce(new Error('fixture-sensitive-detail'));
    await http.get('/api/work/guarded').expect(503, {
      statusCode: 503,
      message: 'Security service unavailable',
    });
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('shares only the in-flight check and observes a subsequent failure', async () => {
    let complete: (value: unknown) => void;
    command.mockImplementationOnce(() => new Promise((resolve) => (complete = resolve)));
    const first = operations.ready();
    const second = operations.ready();
    expect(command).toHaveBeenCalledTimes(1);
    complete({ isWritablePrimary: true, setName: 'test' });
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    command.mockRejectedValueOnce(new Error('unavailable'));
    await expect(operations.ready()).resolves.toBe(false);
  });

  it('stops readiness and new work during shutdown and waits for the admitted request', async () => {
    gate = new Promise<void>((resolve) => (release = resolve));
    const admitted = new Promise<void>((resolve) => (arrived = resolve));
    const http = request(app.getHttpServer());
    const first = http
      .get('/api/work')
      .expect(200)
      .then((response) => response.body);
    await admitted;
    const ready = jest.spyOn(operations, 'ready');
    let drained = false;
    const end = operations.beforeApplicationShutdown().then(() => (drained = true));
    try {
      await http.get('/api/health/live').expect(200);
      await http.get('/api/health/ready').expect(503).expect('Cache-Control', 'no-store');
      expect(ready).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
      await http.get('/api/work').expect(503).expect('Connection', 'close');
      expect(drained).toBe(false);
    } finally {
      release();
    }
    await expect(first).resolves.toMatchObject({ payload: { completed: true } });
    await end;
    expect(drained).toBe(true);
    // Disposal rejects probes in middleware, before the readiness handler.
    await http.get('/api/health/ready').expect(503).expect('Connection', 'close');
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it('drains a disconnected guard and the async exception audit even when Nest does not await the filter', async () => {
    let releaseGuard: () => void, releaseAudit: () => void;
    guardGate = new Promise<void>((resolve) => (releaseGuard = resolve));
    const admitted = new Promise<void>((resolve) => (guardArrived = resolve));
    const closed = new Promise<void>((resolve) => (disconnected = resolve));
    const auditStarted = new Promise<void>((arrive) => {
      record.mockImplementationOnce(() => {
        arrive();
        return new Promise<void>((resolve) => (releaseAudit = resolve));
      });
    });
    const client = new AbortController();
    const response = fetch((await app.getUrl()) + '/api/work/guarded', { signal: client.signal });
    const disconnectedResponse = expect(response).rejects.toMatchObject({ name: 'AbortError' });
    try {
      await admitted;
      client.abort();
      await disconnectedResponse;
      await closed;
      let drained = false;
      const end = operations.beforeApplicationShutdown().then(() => (drained = true));
      await request(app.getHttpServer()).get('/api/work').expect(503);
      expect(drained).toBe(false);
      releaseGuard();
      await auditStarted;
      // Let the route proxy settle; only the exception-filter lease should remain.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(drained).toBe(false);
      releaseAudit();
      await end;
      expect(drained).toBe(true);
    } finally {
      client.abort();
      releaseGuard();
      releaseAudit?.();
    }
  });

  it('stops accepting connections before force-closing after the grace budget', async () => {
    const order: string[] = [];
    operations.bindServer({
      listening: true,
      close: () => order.push('stop-accepting'),
      closeAllConnections: () => order.push('close-connections'),
    } as unknown as Server);
    const response = new EventEmitter();
    const req = { method: 'GET', path: '/api/work' } as Request;
    operations.track(req, response as unknown as Response, jest.fn());
    const releaseWork = retainHttpWork(req);
    response.emit('close');
    jest.useFakeTimers();
    try {
      const draining = operations.beforeApplicationShutdown();
      await jest.advanceTimersByTimeAsync(59_999);
      expect(order).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      await draining;
      expect(order).toEqual(['stop-accepting', 'close-connections']);
    } finally {
      jest.useRealTimers();
      releaseWork();
    }
  });
});
