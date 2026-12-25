export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export function formatError(code: string, message: string, details?: unknown): ErrorEnvelope {
  const payload: ErrorEnvelope = {
    error: { code, message },
  };
  if (details !== undefined) {
    payload.error.details = details;
  }
  return payload;
}

export const Errors = {
  badRequest: (code: string, message: string, details?: unknown) =>
    new AppError(400, code, message, details),
  unauthorized: (code = 'UNAUTHORIZED', message = 'Authentication required') =>
    new AppError(401, code, message),
  forbidden: (code = 'FORBIDDEN', message = 'You do not have permission to perform this action') =>
    new AppError(403, code, message),
  notFound: (code = 'NOT_FOUND', message = 'Resource not found') =>
    new AppError(404, code, message),
  conflict: (code: string, message: string, details?: unknown) =>
    new AppError(409, code, message, details),
  tooManyRequests: (message = 'Rate limit exceeded', details?: unknown) =>
    new AppError(429, 'RATE_LIMIT_EXCEEDED', message, details),
  serviceUnavailable: (code: string, message: string) =>
    new AppError(503, code, message),
};
