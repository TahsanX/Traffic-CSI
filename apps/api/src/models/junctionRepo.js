/**
 * Model layer: the only place that knows both the engine's state shape and
 * the database schema.
 *
 * Everything above this file works with plain engine state (epoch-ms numbers,
 * nested queues); everything below it is Prisma rows (DateTime, foreign keys).
 * Keeping the translation in one place is what lets src/domain stay free of
 * any persistence concept at all.
 */

import { prisma } from '../infra/prisma.js';
import { createInitialState } from '../domain/stateMachine.js';
import { DEFAULT_CONFIG, COMMAND_STATUS } from '../domain/types.js';
import { allDirections } from '../domain/invariants.js';

// ---------------------------------------------------------------------------
// Boundary converters
// ---------------------------------------------------------------------------

const toDate = (ms) => (ms == null ? null : new Date(ms));
const toMs = (d) => (d == null ? null : new Date(d).getTime());

/**
 * Deployment-level overrides for the engine's defaults.
 *
 * This is the composition root for configuration: src/domain holds plain
 * constants and never reads the environment, so the knob that depends on
 * where the database lives is applied here, at the boundary.
 *
 * A value stored on the junction itself still wins — per-junction tuning is
 * more specific than a per-process default.
 */
function withEnvOverrides(config) {
  const out = { ...config };
  const ackTimeout = Number(process.env.CONTROLLER_ACK_TIMEOUT_MS);
  if (Number.isFinite(ackTimeout) && ackTimeout > 0) out.ackTimeoutMs = ackTimeout;
  return out;
}

/** DB rows -> the state object the engine expects. */
function hydrate(junction, stateRow, queueRows) {
  const config = withEnvOverrides({ ...DEFAULT_CONFIG, ...(junction.config ?? {}) });
  const queues = Object.fromEntries(allDirections(config).map((d) => [d, []]));

  for (const row of queueRows) {
    if (!queues[row.direction]) queues[row.direction] = [];
    queues[row.direction].push({
      vehicleId: row.vehicleId,
      vehicleType: row.vehicleType,
      arrivedAt: toMs(row.arrivedAt),
    });
  }
  // Stable ordering: the scheduler's "oldest arrival" term depends on it.
  for (const d of Object.keys(queues)) queues[d].sort((a, b) => a.arrivedAt - b.arrivedAt);

  return {
    junctionId: junction.id,
    name: junction.name,
    config,
    createdAt: toMs(junction.createdAt),

    mode: stateRow.mode,
    previousMode: stateRow.previousMode,

    phaseState: stateRow.phaseState,
    activePhaseId: stateRow.activePhaseId,
    greenSince: toMs(stateRow.greenSince),

    desiredSignals: stateRow.desiredSignals,
    actualSignals: stateRow.actualSignals,

    controllerStatus: stateRow.controllerStatus,

    pendingCommandId: stateRow.pendingCommandId,
    pendingCommandDeadlineAt: toMs(stateRow.pendingCommandDeadlineAt),
    pendingPhaseState: stateRow.pendingPhaseState,
    pendingPhaseId: stateRow.pendingPhaseId,

    phaseDeadlineAt: toMs(stateRow.phaseDeadlineAt),

    manualPhaseId: stateRow.manualPhaseId,
    manualIdleExpiresAt: toMs(stateRow.manualIdleExpiresAt),
    manualHardExpiresAt: toMs(stateRow.manualHardExpiresAt),
    manualPausedIdleMs: stateRow.manualPausedIdleMs,
    manualPausedHardMs: stateRow.manualPausedHardMs,

    lastGreenAt: stateRow.lastGreenAt ?? {},
    lastSeq: stateRow.lastSeq ?? {},
    pendingClears: stateRow.pendingClears ?? {},

    queues,
    version: stateRow.version,
  };
}

/** Engine state -> the junction_state column set (queues excluded). */
function dehydrate(state) {
  return {
    mode: state.mode,
    previousMode: state.previousMode,
    phaseState: state.phaseState,
    activePhaseId: state.activePhaseId,
    greenSince: toDate(state.greenSince),
    desiredSignals: state.desiredSignals,
    actualSignals: state.actualSignals,
    controllerStatus: state.controllerStatus,
    pendingCommandId: state.pendingCommandId,
    pendingCommandDeadlineAt: toDate(state.pendingCommandDeadlineAt),
    pendingPhaseState: state.pendingPhaseState,
    pendingPhaseId: state.pendingPhaseId,
    phaseDeadlineAt: toDate(state.phaseDeadlineAt),
    manualPhaseId: state.manualPhaseId,
    manualIdleExpiresAt: toDate(state.manualIdleExpiresAt),
    manualHardExpiresAt: toDate(state.manualHardExpiresAt),
    manualPausedIdleMs: state.manualPausedIdleMs,
    manualPausedHardMs: state.manualPausedHardMs,
    lastGreenAt: state.lastGreenAt ?? {},
    lastSeq: state.lastSeq ?? {},
    pendingClears: state.pendingClears ?? {},
  };
}

/**
 * Which vehicles entered and which left, by comparing the queues before and
 * after one engine turn.
 *
 * A turn changes at most one vehicle, so this is cheap — and deriving the
 * delta rather than trusting the event means the odd cases (a duplicate that
 * was suppressed, an out-of-order ARRIVED cancelled against a tombstone) are
 * persisted correctly without any special-casing here.
 */
function queueDelta(before, after) {
  const key = (d, v) => `${d}|${v.vehicleId}`;
  const beforeMap = new Map();
  const afterMap = new Map();

  for (const [d, q] of Object.entries(before.queues ?? {})) for (const v of q) beforeMap.set(key(d, v), { d, v });
  for (const [d, q] of Object.entries(after.queues ?? {})) for (const v of q) afterMap.set(key(d, v), { d, v });

  const added = [...afterMap.entries()].filter(([k]) => !beforeMap.has(k)).map(([, x]) => x);
  const removed = [...beforeMap.entries()].filter(([k]) => !afterMap.has(k)).map(([, x]) => x);

  return { added, removed };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export async function listJunctions() {
  const rows = await prisma.junction.findMany({
    include: { state: true },
    orderBy: { createdAt: 'asc' },
  });

  return rows.map((j) => ({
    id: j.id,
    name: j.name,
    createdAt: j.createdAt,
    phases: (j.config?.phases ?? DEFAULT_CONFIG.phases).map((p) => ({ id: p.id, directions: p.directions })),
    mode: j.state?.mode ?? 'UNKNOWN',
    phaseState: j.state?.phaseState ?? 'UNKNOWN',
    controllerStatus: j.state?.controllerStatus ?? 'UNKNOWN',
  }));
}

export async function loadState(junctionId) {
  const junction = await prisma.junction.findUnique({
    where: { id: junctionId },
    include: { state: true },
  });
  if (!junction || !junction.state) return null;

  const queueRows = await prisma.vehicleQueue.findMany({
    where: { junctionId, clearedAt: null },
    orderBy: { arrivedAt: 'asc' },
  });

  return hydrate(junction, junction.state, queueRows);
}

export async function junctionExists(junctionId) {
  return (await prisma.junction.count({ where: { id: junctionId } })) > 0;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export async function createJunction({ id, name, config = {} }) {
  const merged = withEnvOverrides({ ...DEFAULT_CONFIG, ...config });
  const initial = createInitialState({ junctionId: id, name, config: merged });

  return prisma.$transaction(async (tx) => {
    const junction = await tx.junction.create({ data: { id, name, config: merged } });
    await tx.junctionState.create({
      data: { junctionId: id, ...dehydrate(initial), version: 0 },
    });
    await tx.auditLog.create({
      data: {
        junctionId: id,
        eventType: 'JUNCTION_CREATED',
        mode: initial.mode,
        toState: initial.phaseState,
        detail: { name, phases: merged.phases },
      },
    });
    return junction;
  });
}

export async function deleteJunction(junctionId) {
  return prisma.junction.delete({ where: { id: junctionId } });
}

/**
 * Persist one engine turn atomically.
 *
 * Everything a single event produces — the new junction state, the queue
 * change, the command row, the audit rows — lands in one transaction.  If any
 * part fails the whole turn is rolled back, so the audit log can never claim
 * something the state does not reflect.
 *
 * The `version` guard is the optimistic lock.  Within one API instance the
 * per-junction actor already guarantees no concurrent turn, so this never
 * fires; it exists so that running two instances fails loudly with a retry
 * instead of silently losing a write.
 */
export async function commitTurn({
  junctionId,
  before,
  after,
  auditRows = [],
  command = null,
  commandUpdates = [],
  telemetry = null,
}) {
  const { added, removed } = queueDelta(before, after);

  return prisma.$transaction(async (tx) => {
    const updated = await tx.junctionState.updateMany({
      where: { junctionId, version: before.version },
      data: { ...dehydrate(after), version: { increment: 1 } },
    });

    if (updated.count === 0) {
      const err = new Error(
        `Optimistic lock conflict on junction ${junctionId} (expected version ${before.version}). ` +
          'Another writer changed this junction concurrently.',
      );
      err.code = 'VERSION_CONFLICT';
      throw err;
    }

    if (telemetry) {
      await tx.telemetryEvent.create({ data: telemetry });
    }

    for (const { d, v } of added) {
      await tx.vehicleQueue.create({
        data: {
          junctionId,
          direction: d,
          vehicleId: v.vehicleId,
          vehicleType: v.vehicleType,
          arrivedAt: new Date(v.arrivedAt),
        },
      });
    }

    for (const { d, v } of removed) {
      await tx.vehicleQueue.updateMany({
        where: { junctionId, direction: d, vehicleId: v.vehicleId, clearedAt: null },
        data: { clearedAt: new Date() },
      });
    }

    if (command) {
      await tx.command.create({ data: command });
    }

    for (const u of commandUpdates) {
      await tx.command.updateMany({
        where: { id: u.id, junctionId },
        data: { status: u.status, resolvedAt: u.resolvedAt ?? new Date() },
      });
    }

    if (auditRows.length) {
      await tx.auditLog.createMany({ data: auditRows });
    }

    return { version: before.version + 1 };
  });
}

// ---------------------------------------------------------------------------
// Telemetry idempotency
// ---------------------------------------------------------------------------

/**
 * True when this event_id has been seen before.
 *
 * This is the *authoritative* duplicate check, and it is a database lookup on
 * a primary key rather than a cache read, because only the database can make
 * the guarantee hold when two requests arrive at the same instant.  The Redis
 * check in the service layer runs first purely to avoid the round trip.
 */
export async function telemetryEventExists(eventId) {
  return (await prisma.telemetryEvent.count({ where: { eventId } })) > 0;
}

export async function recordRejectedTelemetry(row) {
  try {
    await prisma.telemetryEvent.create({ data: row });
  } catch (err) {
    // A duplicate event_id racing with itself: the other writer won, which is
    // exactly the outcome we wanted.
    if (err.code !== 'P2002') throw err;
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export async function findCommand(commandId) {
  return prisma.command.findUnique({ where: { id: commandId } });
}

export async function expireOverdueCommands(junctionId, now = new Date()) {
  return prisma.command.updateMany({
    where: { junctionId, status: COMMAND_STATUS.PENDING, deadlineAt: { lt: now } },
    data: { status: COMMAND_STATUS.TIMED_OUT, resolvedAt: now },
  });
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

/**
 * Filterable, append-only history.  There is no update or delete path for
 * audit rows anywhere in this codebase.
 */
export async function queryHistory(junctionId, { eventType, direction, mode, since, limit = 100, cursor } = {}) {
  const where = { junctionId };
  if (eventType) where.eventType = Array.isArray(eventType) ? { in: eventType } : eventType;
  if (direction) where.direction = direction;
  if (mode) where.mode = mode;
  if (since) where.at = { gte: new Date(since) };

  const rows = await prisma.auditLog.findMany({
    where,
    orderBy: { id: 'desc' },
    take: Math.min(limit, 500),
    ...(cursor ? { cursor: { id: BigInt(cursor) }, skip: 1 } : {}),
  });

  return rows.map((r) => ({
    id: r.id.toString(), // BigInt is not JSON-serialisable
    at: r.at,
    eventType: r.eventType,
    direction: r.direction,
    mode: r.mode,
    fromState: r.fromState,
    toState: r.toState,
    detail: r.detail,
  }));
}

export async function distinctAuditEventTypes(junctionId) {
  const rows = await prisma.auditLog.findMany({
    where: { junctionId },
    distinct: ['eventType'],
    select: { eventType: true },
  });
  return rows.map((r) => r.eventType).sort();
}

export { hydrate, dehydrate, queueDelta };
