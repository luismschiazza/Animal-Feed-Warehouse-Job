import type { ExpressAdapter } from '@nestjs/platform-express';
import type { Request, RequestHandler } from 'express';

type Release = () => void;
const retainers = new WeakMap<Request, () => Release>();
const noop = () => undefined;

export function bindHttpWork(request: Request, retain: () => Release) {
  retainers.set(request, retain);
}

export function retainHttpWork(request: Request): Release {
  return retainers.get(request)?.() ?? noop;
}

// Nest registers the promise-returning route proxy on these adapter methods.
// A middleware's next() and an HTTP close event cannot observe that promise.
export function trackNestRoutes(adapter: ExpressAdapter) {
  const methods = [
    'get',
    'post',
    'head',
    'delete',
    'put',
    'patch',
    'propfind',
    'proppatch',
    'mkcol',
    'copy',
    'move',
    'lock',
    'unlock',
    'all',
    'search',
    'query',
    'options',
  ] as const;
  for (const method of methods) {
    const register = adapter[method].bind(adapter);
    adapter[method] = ((path: unknown, handler?: RequestHandler) => {
      if (handler) return register(path, tracked(handler));
      return register(tracked(path as RequestHandler));
    }) as typeof register;
  }
}

function tracked(run: RequestHandler): RequestHandler {
  return async (req, res, next) => {
    if (res.destroyed) return;
    const release = retainHttpWork(req);
    try {
      await run(req, res, next);
    } finally {
      release();
    }
  };
}
