import { ExecutionContext, SetMetadata } from '@nestjs/common';

const ENFORCE_THROTTLE = Symbol('enforce-throttle');
export const EnforceThrottle = () => SetMetadata(ENFORCE_THROTTLE, true);

const SENSITIVE_THROTTLED_ENDPOINTS = [
  { method: 'POST', path: '/auth/login' },
  { method: 'POST', path: '/auth/refresh' },
];

export function shouldSkipThrottle(context: ExecutionContext): boolean {
  // ThrottlerGuard checks skipIf before consulting a handler's @Throttle limits.
  if (Reflect.getOwnMetadata(ENFORCE_THROTTLE, context.getHandler()) === true) return false;

  const request = context.switchToHttp().getRequest<{
    method?: string;
    originalUrl?: string;
    path?: string;
    route?: { path?: string };
    url?: string;
  }>();

  const method = request.method?.toUpperCase();
  const path = getRequestPath(request);

  return !SENSITIVE_THROTTLED_ENDPOINTS.some(
    (endpoint) => method === endpoint.method && path.endsWith(endpoint.path),
  );
}

function getRequestPath(request: {
  originalUrl?: string;
  path?: string;
  route?: { path?: string };
  url?: string;
}) {
  const path = request.path ?? request.originalUrl ?? request.url ?? request.route?.path ?? '';
  return path.split('?')[0];
}
