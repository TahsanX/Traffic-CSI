/**
 * Orchestration: turns an incoming request into one serialised engine turn.
 *
 * The shape of every mutation in this system is the same:
 *
 *   actor.run(junctionId, async () => {
 *     load state  ->  reduce (pure)  ->  commit in one transaction
 *                                    ->  then perform side effects
 *   })
 *
 * Two ordering rules are load-bearing here.
 *
 * 1. The engine runs *synchronously* between the load and the commit.  There
 *    is no `await` in the middle of the decision, so there is no window for a
 *    second event to observe a half-applied state.
 *
 * 2. The database transaction commits *before* the command reaches the
 *    controller.  Doing it the other way round means that if the write fails,
 *    the physical hardware is acting on a command we have no record of — the
 *    worst possible divergence.  Committing first means the worst case is a
 *    command the controller never receives, which the ACK deadline turns into
 *    DEGRADED: unpleasant, but safe and visible.
 */

import { randomUUID } from 'node:crypto';

import { reduce, recoverFromPersistedState } from '../domain/stateMachine.js';
import { EFFECT, EVENT, AUDIT, COMMAND_STATUS, MODE } from '../domain/types.js';
import { scoreAllPhases } from '../domain/scheduler.js';
import { activeEmergency } from '../domain/policies.js';
import { hasDiverged } from '../domain/invariants.js';

import * as repo from '../models/junctionRepo.js';
import { actors } from '../infra/actor.js';
import { sseHub } from '../infra/sseHub.js';

export class JunctionNotFound extends Error {
  constructor(id) {
    super(`Junction "${id}" does not exist`);
    this.name = 'JunctionNotFound';
    this.status = 404;
    this.code = 'JUNCTION_NOT_FOUND';
  }
}

/** Wired up in server.js so this module has no import cycle with infra. */
let controller = null;
let timers = null;

export function wire({ controllerAdapter, timerRegistry }) {
  controller = controllerAdapter;
  timers = timerRegistry;
}

// ---------------------------------------------------------------------------
// Effect translation
// ---------------------------------------------------------------------------

function auditRowsFrom(junctionId, effects, state) {
  return effects
    .filter((e) => e.type === EFFECT.AUDIT)
    .map((e) => ({
      junctionId,
      eventType: e.eventType,
      direction: e.detail?.direction ?? null,
      mode: state.mode,
      fromState: e.detail?.from ?? null,
      toState: e.detail?.to ?? e.detail?.phaseState ?? null,
      detail: e.detail ?? {},
    }));
}

function commandRowFrom(junctionId, effect) {
  return {
    id: effect.commandId,
    junctionId,
    type: effect.failSafe ? 'FAIL_SAFE' : 'SET_SIGNALS',
    phaseState: effect.phaseState,
    phaseId: effect.phaseId ?? null,
    signals: effect.signals,
    reason: effect.reason ?? null,
    status: COMMAND_STATUS.PENDING,
    deadlineAt: new Date(effect.deadlineAt),
  };
}

// ---------------------------------------------------------------------------
// The one path every mutation takes
// ---------------------------------------------------------------------------

/**
 * @param {string} junctionId
 * @param {object} event        engine event (without `now` / `commandId`)
 * @param {object} [opts]
 * @param {object} [opts.telemetry]  row to insert in the same transaction
 */
export async function dispatch(junctionId, event, { telemetry = null } = {}) {
  return actors.run(junctionId, async () => {
    const before = await repo.loadState(junctionId);
    if (!before) throw new JunctionNotFound(junctionId);

    const now = Date.now();
    // `nextCommandId`, never `commandId`: an ACK event arrives carrying the id
    // of the command it confirms, and clobbering that with a freshly minted
    // one makes every ACK look stale, so nothing is ever confirmed.
    const nextCommandId = randomUUID();

    // --- pure decision, no I/O, no await ---------------------------------
    const { state: after, effects, result } = reduce(before, { ...event, now, nextCommandId });

    const sendEffect = effects.find((e) => e.type === EFFECT.SEND_COMMAND) ?? null;
    const timerEffect = effects.find((e) => e.type === EFFECT.SCHEDULE_TIMER) ?? null;

    // --- command bookkeeping ---------------------------------------------
    const commandUpdates = [];

    // The command that was in flight before this turn has been resolved if it
    // is no longer pending afterwards.
    if (before.pendingCommandId && before.pendingCommandId !== after.pendingCommandId) {
      const resolvedTo =
        event.type === EVENT.CONTROLLER_ACK && result?.accepted
          ? COMMAND_STATUS.ACKED
          : event.type === EVENT.CONTROLLER_NACK && result?.accepted
            ? COMMAND_STATUS.NACKED
            : COMMAND_STATUS.TIMED_OUT;
      commandUpdates.push({ id: before.pendingCommandId, status: resolvedTo });
    }

    // A late ACK quoting a command we have already given up on.
    if (result?.code === 'STALE_ACK' && event.commandId) {
      commandUpdates.push({ id: event.commandId, status: COMMAND_STATUS.STALE });
    }

    // --- persist atomically ----------------------------------------------
    await repo.commitTurn({
      junctionId,
      before,
      after,
      auditRows: auditRowsFrom(junctionId, effects, after),
      command: sendEffect ? commandRowFrom(junctionId, sendEffect) : null,
      commandUpdates,
      telemetry,
    });

    // --- side effects, only once the turn is durably recorded ------------
    if (sendEffect) controller?.send(junctionId, sendEffect);

    // Note what is deliberately NOT done here: a timed-out command's pending
    // reply is not cancelled.
    //
    // An earlier version called controller.abandon() on timeout to keep the
    // logs tidy. That is not something you can do to real hardware — a PLC
    // that is simply slow will answer eventually, whatever we have decided in
    // the meantime — and cancelling the reply deleted the exact scenario the
    // simulator's DELAYED mode exists to produce. Letting it land is what
    // proves the fencing token works: it arrives, it is refused with 409, and
    // STALE_ACK_REJECTED appears in the audit log.

    timers?.schedule(junctionId, timerEffect?.at ?? null);

    const view = snapshot(after);
    sseHub.publish(junctionId, 'state', view);
    for (const row of effects.filter((e) => e.type === EFFECT.AUDIT)) {
      sseHub.publish(junctionId, 'audit', { eventType: row.eventType, detail: row.detail, at: now });
    }

    return { state: after, result, view };
  });
}

// ---------------------------------------------------------------------------
// Public operations
// ---------------------------------------------------------------------------

export function tick(junctionId) {
  return dispatch(junctionId, { type: EVENT.TICK });
}

export function manualGreen(junctionId, phaseId) {
  return dispatch(junctionId, { type: EVENT.MANUAL_GREEN_REQUEST, phaseId });
}

export function returnToAutomatic(junctionId) {
  return dispatch(junctionId, { type: EVENT.RETURN_TO_AUTOMATIC });
}

export function recover(junctionId) {
  return dispatch(junctionId, { type: EVENT.RECOVER });
}

export function controllerResponse(junctionId, commandId, result) {
  return dispatch(junctionId, {
    type: result === 'NACK' ? EVENT.CONTROLLER_NACK : EVENT.CONTROLLER_ACK,
    commandId,
  });
}

export async function getState(junctionId) {
  const state = await repo.loadState(junctionId);
  if (!state) throw new JunctionNotFound(junctionId);
  return snapshot(state);
}

export async function createJunction({ id, name, config }) {
  await repo.createJunction({ id, name, config });
  return getState(id);
}

export const listJunctions = repo.listJunctions;
export const queryHistory = repo.queryHistory;
export const distinctAuditEventTypes = repo.distinctAuditEventTypes;

// ---------------------------------------------------------------------------
// View model
// ---------------------------------------------------------------------------

/**
 * Everything the operator console needs in one object.
 *
 * `desiredSignals` and `actualSignals` are both exposed, plus an explicit
 * `diverged` flag — the UI colours the lamp from `actual` and draws a ring
 * from `desired`, so a divergence is visible at a glance rather than being
 * something you have to read two tables to notice.
 */
export function snapshot(state, now = Date.now()) {
  const emergency = activeEmergency(state);

  return {
    junctionId: state.junctionId,
    name: state.name,
    at: now,
    version: state.version,

    mode: state.mode,
    previousMode: state.previousMode,
    phaseState: state.phaseState,
    activePhaseId: state.activePhaseId,

    desiredSignals: state.desiredSignals,
    actualSignals: state.actualSignals,
    diverged: hasDiverged(state),

    controllerStatus: state.controllerStatus,
    controllerMode: controller?.modeFor(state.junctionId) ?? 'AUTO_ACK',

    pendingCommand: state.pendingCommandId
      ? {
          id: state.pendingCommandId,
          phaseState: state.pendingPhaseState,
          phaseId: state.pendingPhaseId,
          deadlineAt: state.pendingCommandDeadlineAt,
          msRemaining: Math.max(0, state.pendingCommandDeadlineAt - now),
        }
      : null,

    phaseDeadlineAt: state.phaseDeadlineAt,
    msUntilPhaseDeadline: state.phaseDeadlineAt ? Math.max(0, state.phaseDeadlineAt - now) : null,

    manual: state.mode === MODE.MANUAL || state.manualPhaseId
      ? {
          phaseId: state.manualPhaseId,
          idleExpiresAt: state.manualIdleExpiresAt,
          hardExpiresAt: state.manualHardExpiresAt,
          msUntilIdleExpiry: state.manualIdleExpiresAt ? Math.max(0, state.manualIdleExpiresAt - now) : null,
          msUntilHardExpiry: state.manualHardExpiresAt ? Math.max(0, state.manualHardExpiresAt - now) : null,
          paused: state.manualPausedIdleMs != null,
        }
      : null,

    emergency: emergency
      ? { vehicleId: emergency.vehicleId, direction: emergency.direction, phaseId: emergency.phaseId }
      : null,

    phases: scoreAllPhases(state, now),

    queues: Object.fromEntries(
      Object.entries(state.queues).map(([d, q]) => [
        d,
        {
          count: q.length,
          oldestWaitMs: q.length ? now - Math.min(...q.map((v) => v.arrivedAt)) : 0,
          vehicles: q.map((v) => ({ ...v, waitingMs: now - v.arrivedAt })),
        },
      ]),
    ),

    config: {
      phases: state.config.phases,
      yellowMs: state.config.yellowMs,
      allRedMs: state.config.allRedMs,
      minGreenMs: state.config.minGreenMs,
      maxGreenMs: state.config.maxGreenMs,
      ackTimeoutMs: state.config.ackTimeoutMs,
      manualIdleMs: state.config.manualIdleMs,
      manualHardMs: state.config.manualHardMs,
      weights: state.config.weights,
      starvationThresholdMs: state.config.starvationThresholdMs,
    },
  };
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

/**
 * Bring every persisted junction back to a safe state after a restart.
 *
 * Runs through the same commit path as any other turn, so the recovery itself
 * is audited and visible in the history the reviewer reads.
 */
export async function recoverAllJunctions() {
  const junctions = await repo.listJunctions();
  const results = [];

  for (const j of junctions) {
    const outcome = await actors.run(j.id, async () => {
      const before = await repo.loadState(j.id);
      if (!before) return null;

      const now = Date.now();
      const { state: after, effects } = recoverFromPersistedState(before, now);

      // Any command that was in flight is dead the moment we restart.
      const commandUpdates = before.pendingCommandId
        ? [{ id: before.pendingCommandId, status: COMMAND_STATUS.TIMED_OUT }]
        : [];

      await repo.commitTurn({
        junctionId: j.id,
        before,
        after,
        auditRows: auditRowsFrom(j.id, effects, after),
        commandUpdates,
      });

      timers?.schedule(j.id, after.phaseDeadlineAt ?? null);

      return { junctionId: j.id, mode: after.mode, hadCommandInFlight: !!before.pendingCommandId };
    });

    if (outcome) results.push(outcome);
  }

  return results;
}

export function stats() {
  return {
    actors: actors.stats(),
    timers: timers?.stats() ?? null,
    controller: controller?.stats() ?? null,
    sse: sseHub.stats(),
  };
}

export function setControllerMode(junctionId, mode) {
  if (!controller) throw new Error('controller adapter not wired');
  return controller.setMode(junctionId, mode);
}
