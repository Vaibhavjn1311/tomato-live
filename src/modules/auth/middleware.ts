import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import { Errors } from '../../errors';
import type { AuthUser, UserRole } from '../../types';
import { verifyJwt } from './jwt';

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
    rawBody?: Buffer;
  }
}

export function createAuthenticate(jwtSecret: string): preHandlerHookHandler {
  return async function authenticate(req: FastifyRequest) {
    const authHeader = req.headers.authorization;
    let token: string | undefined;

    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (
      req.method === 'GET' &&
      req.url.includes('/track') &&
      typeof (req.query as Record<string, unknown> | undefined)?.token === 'string'
    ) {
      // EventSource in browsers cannot set custom Authorization headers, so SSE accepts ?token=
      token = (req.query as Record<string, string>).token;
    }

    if (!token) {
      throw Errors.unauthorized('MISSING_TOKEN', 'Missing Bearer authorization token');
    }

    const user = verifyJwt(token, jwtSecret);
    if (!user) {
      throw Errors.unauthorized('INVALID_TOKEN', 'Invalid or expired authorization token');
    }

    req.user = user;
  };
}

export function requireRole(...allowedRoles: UserRole[]): preHandlerHookHandler {
  return async function roleGuard(req: FastifyRequest) {
    if (!req.user) {
      throw Errors.unauthorized('MISSING_TOKEN', 'Authentication required');
    }
    if (!allowedRoles.includes(req.user.role)) {
      throw Errors.forbidden(
        'INSUFFICIENT_ROLE',
        `Role '${req.user.role}' is not allowed. Required: ${allowedRoles.join(', ')}`
      );
    }
  };
}
