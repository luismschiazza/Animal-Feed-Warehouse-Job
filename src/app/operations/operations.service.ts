import { BeforeApplicationShutdown, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { NextFunction, Request, Response } from 'express';
import { Connection } from 'mongoose';
import { Server } from 'node:http';
import { DatabaseWork, runWithDatabaseTracking } from '@/common/bootstrap/database-work';
import { bindHttpWork } from '@/common/bootstrap/http-work';

const READY_TIMEOUT_MS = 1_000;
const DRAIN_TIMEOUT_MS = 60_000;
const probes = new Set(['/api/health/live', '/api/health/ready']);

@Injectable()
export class OperationsService implements BeforeApplicationShutdown, OnModuleDestroy {
  private readonly logger = new Logger(OperationsService.name);
  private draining = false;
  private disposing = false;
  private drain?: Promise<void>;
  private active = 0;
  private readonly pending = {
    http_transport: 0,
    http_execution: 0,
    transaction: 0,
    session_cleanup: 0,
    audit_write: 0,
    audit_staged: 0,
  };
  private idle?: () => void;
  private server?: Server;
  private checking?: Promise<boolean>;

  constructor(@InjectConnection() private readonly connection: Connection) {}

  bindServer(server: Server) {
    this.server = server;
  }

  track = (req: Request, res: Response, next: NextFunction) => {
    const probe = (req.method === 'GET' || req.method === 'HEAD') && probes.has(req.path);
    if (probe && req.path === '/api/health/live') return next();
    if (this.disposing || (this.draining && !probe)) {
      return res
        .set({ Connection: 'close', 'Cache-Control': 'no-store' })
        .status(503)
        .json({ statusCode: 503, message: 'Service unavailable' });
    }
    bindHttpWork(req, () => this.retain('http_execution'));
    const release = this.retain('http_transport');
    const done = () => {
      res.off('finish', done).off('close', done);
      release();
    };
    res.once('finish', done).once('close', done);
    runWithDatabaseTracking(this.beginDatabaseWork, next);
  };

  private beginDatabaseWork = (kind: DatabaseWork) => {
    const release = this.retain(kind);
    return (outcome: 'acknowledged' | 'staged' | 'failed' | 'commit_unknown') => {
      if (outcome === 'commit_unknown' || (this.draining && outcome === 'failed')) {
        this.logger.warn(JSON.stringify({ event: 'database_work_unconfirmed', kind, outcome }));
      }
      release();
    };
  };

  private retain(kind: keyof OperationsService['pending']) {
    this.active++;
    this.pending[kind]++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.pending[kind]--;
      if (--this.active === 0) this.idle?.();
    };
  }

  async ready(): Promise<boolean> {
    if (this.draining) return false;
    // Coalesce simultaneous probes only. No cached successful result or authority.
    this.checking ??= this.probePrimary().finally(() => {
      this.checking = undefined;
    });
    const usable = await this.checking;
    return usable && !this.draining;
  }

  private async probePrimary(): Promise<boolean> {
    if (this.connection.readyState !== 1 || !this.connection.db) return false;
    try {
      const result = await this.connection.db
        .admin()
        .command({ hello: 1 }, { readPreference: 'primary', timeoutMS: READY_TIMEOUT_MS });
      return result.isWritablePrimary === true && typeof result.setName === 'string';
    } catch {
      return false;
    }
  }

  onModuleDestroy() {
    this.draining = true;
  }

  beforeApplicationShutdown() {
    return (this.drain ??= this.drainWork());
  }

  private async drainWork() {
    this.draining = true;
    let timer: NodeJS.Timeout;
    try {
      if (!this.active) return;
      // The timer bounds this wait only; it does not cancel MongoDB work.
      await new Promise<void>((resolve) => {
        this.idle = () => {
          // Atomically stop admitting probes before the waiter continues.
          this.disposing = true;
          resolve();
        };
        timer = setTimeout(this.idle, DRAIN_TIMEOUT_MS);
      });
      if (this.active) {
        this.logger.warn('http_drain_timeout');
        this.logger.error(
          JSON.stringify({
            event: 'shutdown_incomplete',
            budgetMs: DRAIN_TIMEOUT_MS,
            pending: this.pending,
            verification: 'primary_majority_reconciliation_required',
          }),
        );
        // Stop accepting before force-closing, otherwise sockets could race the close.
        if (this.server?.listening) this.server.close();
        this.server?.closeAllConnections();
      }
    } finally {
      this.disposing = true;
      clearTimeout(timer);
      this.idle = undefined;
    }
  }
}
