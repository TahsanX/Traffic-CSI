/**
 * HTTP handlers for telemetry ingestion and the controller simulator.
 */

import { randomUUID } from 'node:crypto';

import * as telemetry from '../services/telemetryService.js';
import * as service from '../services/junctionService.js';

/**
 * POST /api/telemetry/events
 *
 * Always 200 for a duplicate rather than 409: the sender did nothing wrong and
 * retrying is the correct behaviour for a field device that did not see our
 * first response.  The body says plainly what happened.
 */
export async function ingest(req, res) {
  const outcome = await telemetry.ingest(req.body);

  if (outcome.status !== 'REJECTED') return res.json(outcome);

  // A rejection is a client error, so it keeps the 422 — but it also has to
  // carry the same { error: { code, message } } envelope every other failure
  // in this API uses. Returning a bare outcome object here was the one place
  // that broke that promise, which meant a client could not handle failures
  // uniformly. The outcome fields are kept alongside it, so nothing is lost.
  res.status(422).json({
    error: {
      code: outcome.reason ?? 'TELEMETRY_REJECTED',
      message:
        outcome.reason === 'UNKNOWN_DIRECTION'
          ? `Direction "${req.body.direction}" is not configured on junction "${req.body.junction_id}".`
          : (outcome.message ?? 'The event was not applied.'),
    },
    ...outcome,
    requestId: req.id,
  });
}

/**
 * POST /api/telemetry/events/batch
 *
 * Used by the console's "Concurrent Stress Test".  The events are dispatched
 * with Promise.all — genuinely concurrently — so the per-junction actor is
 * exercised rather than tiptoed around.  Each result reports what the engine
 * decided, which is what makes the race handling visible in the UI.
 */
export async function ingestBatch(req, res) {
  const results = await Promise.all(
    req.body.events.map((event) =>
      telemetry
        .ingest(event)
        .then((r) => ({ event_id: event.event_id, ok: true, ...r, state: undefined }))
        .catch((err) => ({
          event_id: event.event_id,
          ok: false,
          status: 'REJECTED',
          error: { code: err.code ?? 'INTERNAL_ERROR', message: err.message },
        })),
    ),
  );

  const junctionId = req.body.events[0]?.junction_id;
  const state = junctionId ? await service.getState(junctionId).catch(() => null) : null;

  res.json({
    submitted: results.length,
    applied: results.filter((r) => r.status === 'APPLIED').length,
    duplicates: results.filter((r) => r.status === 'DUPLICATE').length,
    outOfOrder: results.filter((r) => r.status === 'OUT_OF_ORDER').length,
    rejected: results.filter((r) => r.status === 'REJECTED').length,
    results,
    state,
  });
}

/**
 * POST /api/controller/ack
 *
 * The controller (or a human standing in for it) reports the outcome of a
 * command.  A `command_id` that is not the one in flight gets 409 and is
 * recorded as STALE_ACK_REJECTED — see the ADR for why a late ACK is refused
 * rather than applied.
 */
export async function ack(req, res) {
  const { junction_id: junctionId, command_id: commandId, result } = req.body;

  const outcome = await service.controllerResponse(junctionId, commandId, result);

  if (outcome.result?.accepted === false) {
    return res.status(outcome.result.status ?? 409).json({
      error: {
        code: outcome.result.code,
        message:
          'This command is no longer in flight — it timed out, was superseded, or never existed. ' +
          'Applying it now could write a signal state that is not true.',
      },
      commandId,
      state: outcome.view,
      requestId: req.id,
    });
  }

  res.json({ accepted: true, commandId, result, state: outcome.view });
}

/**
 * POST /api/controller/mode — choose how the simulated hardware misbehaves.
 */
export async function setMode(req, res) {
  const { junction_id: junctionId, mode } = req.body;
  const applied = service.setControllerMode(junctionId, mode);
  res.json({
    junctionId,
    controllerMode: applied,
    note:
      mode === 'OFFLINE'
        ? 'The controller will now ignore commands; the next one will time out and the junction will fail safe to DEGRADED.'
        : mode === 'DELAYED'
          ? 'ACKs will arrive after the command deadline and must be rejected as stale.'
          : mode === 'NACK'
            ? 'The controller will refuse the next command.'
            : mode === 'MANUAL'
              ? 'No automatic reply; drive it from POST /api/controller/ack.'
              : 'Healthy controller.',
  });
}

export function health(req, res) {
  res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()), ...service.stats() });
}

/** A fresh event id for a client that just wants to fire a simulated vehicle. */
export function mintEventId(req, res) {
  res.json({ event_id: randomUUID() });
}
