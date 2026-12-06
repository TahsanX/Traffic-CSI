/**
 * HTTP handlers for junctions.
 *
 * Thin by design: parse, call a service, shape a response.  No domain logic
 * lives here — if a rule is worth writing down it belongs in src/domain, where
 * it can be tested without a server.
 */

import * as service from '../services/junctionService.js';
import { sseHub } from '../infra/sseHub.js';
import { admitOperatorCommand } from '../domain/policies.js';
import * as repo from '../models/junctionRepo.js';

export async function list(req, res) {
  res.json({ junctions: await service.listJunctions() });
}

export async function get(req, res) {
  res.json(await service.getState(req.params.id));
}

export async function create(req, res) {
  const { id, name, config } = req.body;

  if (await repo.junctionExists(id)) {
    return res.status(409).json({
      error: { code: 'JUNCTION_EXISTS', message: `A junction with id "${id}" already exists.` },
      requestId: req.id,
    });
  }

  const state = await service.createJunction({ id, name, config });
  res.status(201).json(state);
}

export async function remove(req, res) {
  await repo.deleteJunction(req.params.id);
  res.status(204).end();
}

/**
 * POST /api/junctions/:id/commands
 *
 * Clients submit intents here, never raw signal states — the request schema
 * has no shape that could express one.
 */
export async function command(req, res) {
  const junctionId = req.params.id;
  const body = req.body;

  // Pre-flight the admission rules so a refusal carries a precise status code
  // and an explanation.  The engine enforces them again; this is for the
  // operator's benefit, not for safety.
  const current = await service.getState(junctionId);
  const verdict = admitOperatorCommand(
    { mode: current.mode },
    body.type,
  );
  if (!verdict.ok) {
    return res.status(verdict.status).json({
      error: { code: verdict.code, message: verdict.message },
      mode: current.mode,
      requestId: req.id,
    });
  }

  let outcome;
  switch (body.type) {
    case 'MANUAL_GREEN_REQUEST':
      outcome = await service.manualGreen(junctionId, body.phase_id);
      break;
    case 'RETURN_TO_AUTOMATIC':
      outcome = await service.returnToAutomatic(junctionId);
      break;
    case 'RECOVER':
      outcome = await service.recover(junctionId);
      break;
  }

  if (outcome.result && outcome.result.accepted === false) {
    return res.status(outcome.result.status ?? 409).json({
      error: { code: outcome.result.code, message: outcome.result.message ?? 'Command refused.' },
      state: outcome.view,
      requestId: req.id,
    });
  }

  res.status(202).json({ accepted: true, command: body.type, state: outcome.view });
}

export async function history(req, res) {
  const q = req.validatedQuery;
  const entries = await service.queryHistory(req.params.id, {
    eventType: q.event_type,
    direction: q.direction,
    mode: q.mode,
    since: q.since,
    limit: q.limit,
    cursor: q.cursor,
  });

  res.json({
    junctionId: req.params.id,
    count: entries.length,
    nextCursor: entries.length === q.limit ? entries.at(-1).id : null,
    entries,
  });
}

export async function historyFacets(req, res) {
  res.json({ eventTypes: await service.distinctAuditEventTypes(req.params.id) });
}

/**
 * GET /api/junctions/:id/stream — Server-Sent Events.
 *
 *   curl -N http://localhost:4000/api/junctions/JUNCTION_A/stream
 */
export async function stream(req, res) {
  const junctionId = req.params.id;

  // Fail before upgrading to a stream, so the client gets a real 404.
  const snapshot = await service.getState(junctionId);

  const detach = sseHub.subscribe(junctionId, res, { snapshot });

  // The timeout is per-response in Express; a stream must not be reaped.
  req.socket.setTimeout(0);
  res.on('close', detach);
}
