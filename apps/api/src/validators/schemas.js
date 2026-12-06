/**
 * Zod schemas — the only place an untrusted payload becomes a trusted object.
 *
 * `.strict()` everywhere is intentional: an unexpected field usually means the
 * client is out of date or is trying something the API does not support, and
 * silently ignoring it hides the mistake.  For a system where a malformed
 * command could move a signal, failing loudly is the right default.
 */

import { z } from 'zod';
import { VEHICLE_TYPE } from '../domain/types.js';
import { CONTROLLER_MODE } from '../infra/controllerAdapter.js';

const identifier = z
  .string()
  .trim()
  .min(1, 'must not be empty')
  .max(128, 'must be at most 128 characters');

const directionName = identifier.regex(
  /^[A-Z][A-Z0-9_]*$/,
  'direction must be UPPER_SNAKE_CASE (e.g. NORTH, DOCK_A)',
);

/** Accepts ISO-8601 or epoch milliseconds; both are common from field devices. */
const timestamp = z.union([
  z.string().datetime({ offset: true }),
  z.string().datetime(),
  z.number().int().positive(),
]);

// ---------------------------------------------------------------------------
// POST /api/telemetry/events
// ---------------------------------------------------------------------------

export const telemetryEventSchema = z
  .object({
    event_id: identifier,
    junction_id: identifier,
    type: z.enum(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED']),
    direction: directionName,
    vehicle_id: identifier,
    vehicle_type: z.nativeEnum(VEHICLE_TYPE).optional(),
    sequence_no: z.number().int().nonnegative().optional(),
    timestamp,
  })
  .strict()
  // vehicle_type drives priority and emergency preemption, so an arrival
  // without one is not something we should quietly default.
  .refine((d) => d.type !== 'VEHICLE_ARRIVED' || d.vehicle_type != null, {
    message: 'vehicle_type is required for VEHICLE_ARRIVED',
    path: ['vehicle_type'],
  });

/** Batch ingestion, used by the UI's concurrent stress test. */
export const telemetryBatchSchema = z
  .object({ events: z.array(telemetryEventSchema).min(1).max(50) })
  .strict();

// ---------------------------------------------------------------------------
// POST /api/junctions
// ---------------------------------------------------------------------------

const phaseSchema = z
  .object({
    id: identifier,
    directions: z.array(directionName).min(1, 'a phase needs at least one direction'),
  })
  .strict();

export const createJunctionSchema = z
  .object({
    id: identifier.regex(/^[A-Za-z0-9_-]+$/, 'id may contain letters, digits, underscore and hyphen only'),
    name: z.string().trim().min(1).max(200),
    config: z
      .object({
        phases: z.array(phaseSchema).min(2, 'a junction needs at least two phases to be worth signalling'),
        yellowMs: z.number().int().min(1000).max(30_000).optional(),
        allRedMs: z.number().int().min(500).max(30_000).optional(),
        minGreenMs: z.number().int().min(1000).max(300_000).optional(),
        maxGreenMs: z.number().int().min(2000).max(600_000).optional(),
        manualIdleMs: z.number().int().min(5000).max(600_000).optional(),
        manualHardMs: z.number().int().min(10_000).max(1_800_000).optional(),
        ackTimeoutMs: z.number().int().min(250).max(60_000).optional(),
        starvationThresholdMs: z.number().int().min(1000).max(600_000).optional(),
        weights: z
          .object({
            queue: z.number().nonnegative(),
            priority: z.number().nonnegative(),
            wait: z.number().nonnegative(),
            starvation: z.number().nonnegative(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const phases = data.config?.phases;
    if (!phases) return;

    // A direction in two phases would make the conflict matrix ambiguous:
    // "may these two be green together" would have two different answers.
    const seen = new Map();
    for (const phase of phases) {
      for (const d of phase.directions) {
        if (seen.has(d)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['config', 'phases'],
            message: `Direction "${d}" appears in both "${seen.get(d)}" and "${phase.id}". A direction must belong to exactly one phase, otherwise the conflict matrix is ambiguous.`,
          });
        }
        seen.set(d, phase.id);
      }
    }

    const ids = phases.map((p) => p.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['config', 'phases'], message: 'phase ids must be unique' });
    }

    const { minGreenMs, maxGreenMs } = data.config ?? {};
    if (minGreenMs != null && maxGreenMs != null && maxGreenMs <= minGreenMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['config', 'maxGreenMs'],
        message: 'maxGreenMs must be greater than minGreenMs',
      });
    }

    const { manualIdleMs, manualHardMs } = data.config ?? {};
    if (manualIdleMs != null && manualHardMs != null && manualHardMs <= manualIdleMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['config', 'manualHardMs'],
        message: 'manualHardMs (the absolute cap) must be greater than manualIdleMs',
      });
    }
  });

// ---------------------------------------------------------------------------
// POST /api/junctions/:id/commands
// ---------------------------------------------------------------------------

/**
 * Note what a client may send: an *intent*.  There is no endpoint anywhere in
 * this API that accepts a raw signal state — Safety Invariant #3 is enforced
 * by the shape of the schema, not by a runtime check someone could forget.
 */
export const commandSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('MANUAL_GREEN_REQUEST'), phase_id: identifier }).strict(),
    z.object({ type: z.literal('RETURN_TO_AUTOMATIC') }).strict(),
    z.object({ type: z.literal('RECOVER') }).strict(),
  ]);

// ---------------------------------------------------------------------------
// POST /api/controller/ack  and  POST /api/controller/mode
// ---------------------------------------------------------------------------

export const controllerAckSchema = z
  .object({
    junction_id: identifier,
    command_id: identifier,
    result: z.enum(['ACK', 'NACK']),
  })
  .strict();

export const controllerModeSchema = z
  .object({
    junction_id: identifier,
    mode: z.nativeEnum(CONTROLLER_MODE),
  })
  .strict();

// ---------------------------------------------------------------------------
// GET /api/junctions/:id/history
// ---------------------------------------------------------------------------

export const historyQuerySchema = z
  .object({
    event_type: z.union([z.string(), z.array(z.string())]).optional(),
    direction: z.string().optional(),
    mode: z.enum(['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED']).optional(),
    since: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    cursor: z.string().optional(),
  })
  .strip();

export const junctionIdParam = z.object({ id: identifier });
