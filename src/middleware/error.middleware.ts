import type { ErrorRequestHandler } from 'express';

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code: string) {
    super(message);
  }
}

export function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
}

export const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof ApiError) {
    res.status(error.status).json({ message: error.message, code: error.code });
    return;
  }

  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined;
  if (status === 400 || status === 413 || status === 415) {
    const message = status === 413 ? 'Request body is too large.'
      : status === 415 ? 'Unsupported request encoding.'
      : 'The request contains invalid JSON or an invalid URL.';
    res.status(status).json({ message, code: 'INVALID_REQUEST' });
    return;
  }

  const code = errorCode(error);
  console.error('API request failed.', code && /^[A-Z0-9_]{3,40}$/.test(code) ? code : '');
  res.status(500).json({
    message: 'The store could not complete the request. Please try again.',
    code: 'INTERNAL_ERROR',
  });
};

