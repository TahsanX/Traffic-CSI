/**
 * Cross-cutting HTTP concerns: validation, error shaping, request ids.
 */

import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';

import { InvariantViolation } from '../domain/invariants.js';
import { JunctionNotFound } from '../services/junctionService.js';

/** Attach a request id so a client can quote it when reporting a problem. */
export function requestId(req, res, next) {
  req.id = req.get('x-request-id') ?? randomUUID();
  res.setHeader('x-request-id', req.id);
  next();
}

/**
 * Validate `req[source]` against a Zod schema and replace it with the parsed
 * value, so handlers never see unvalidated input.
 */
export function validate(schema, source = 'body') {
  return (req, res, next) => {
    const parsed = schema.safeParse(req[source]);
    if (!parsed.success) {
      return next(parsed.error);
    }
    // req.query is a getter on newer Express; assign to a parallel field.
    if (source === 'query') req.validatedQuery = parsed.data;
    else req[source] = parsed.data;
    next();
  };
}

/** Wrap an async handler so a rejected promise reaches the error middleware. */
export const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function notFound(req, res) {
  res.status(404).json({
    error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.originalUrl}` },
    requestId: req.id,
  });
}

/**
 * One error shape for the whole API: { error: { code, message, details } }.
 *
 * The interesting case is InvariantViolation.  That is not a client error —
 * it means the state machine tried to do something unsafe and the guard caught
 * it.  It is reported as 500 and logged loudly, because the correct response
 * is to fix the engine, not to retry the request.
 */
export function errorHandler(err, req, res, _next) {
  if (err instanceof ZodError) {
    return res.status(422).json({
      error: {
        code: 'VALIDATION_FAILED',
        message: 'The request payload is not valid.',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
      requestId: req.id,
    });
  }

  if (err instanceof JunctionNotFound) {
    return res.status(404).json({
      error: { code: err.code, message: err.message },
      requestId: req.id,
    });
  }

  if (err instanceof InvariantViolation) {
    console.error(`[SAFETY] ${err.message}`, err.context);
    return res.status(500).json({
      error: {
        code: 'SAFETY_INVARIANT_VIOLATION',
        message: 'A safety invariant was violated and the operation was refused.',
        invariant: err.invariant,
        details: err.context,
      },
      requestId: req.id,
    });
  }

  if (err.code === 'VERSION_CONFLICT') {
    return res.status(409).json({
      error: {
        code: 'VERSION_CONFLICT',
        message: 'The junction was modified concurrently. Retry the request.',
      },
      requestId: req.id,
    });
  }

  // Prisma unique-constraint violation, most often a duplicate event_id that
  // slipped past both the cache and the pre-check.
  if (err.code === 'P2002') {
    return res.status(200).json({
      status: 'DUPLICATE',
      duplicate: true,
      detectedBy: 'database-constraint',
      message: 'This event has already been ingested.',
      requestId: req.id,
    });
  }

  if (err.code === 'P2025') {
    return res.status(404).json({
      error: { code: 'NOT_FOUND', message: 'The requested record does not exist.' },
      requestId: req.id,
    });
  }

  if (err.status && err.code) {
    return res.status(err.status).json({
      error: { code: err.code, message: err.message },
      requestId: req.id,
    });
  }

  console.error(`[error] ${req.method} ${req.originalUrl}`, err);
  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: process.env.NODE_ENV === 'production' ? 'Something went wrong.' : err.message,
    },
    requestId: req.id,
  });
}
