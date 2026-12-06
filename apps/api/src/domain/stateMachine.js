/**
 * The junction state machine.
 *
 *   reduce(state, event) -> { state, effects, result }
 *
 * Pure.  No imports from Express, Prisma, Redis or `node:*`.  Every decision
 * the junction makes happens synchronously inside this function; all I/O is
 * described as an *effect* and executed afterwards by the service layer.
 *
 * That split is what makes the concurrency story simple.  Because deciding is
 * synchronous and side-effect free, there is no `await` between reading the
 * state and writing the next one — so there is no window in which a second
 * event can interleave and corrupt a half-applied decision.  The actor
 * (infra/actor.js) only has to serialise *turns*, not individual field writes.
 */

import {
  MODE,
  PHASE_STATE,
  EVENT,
  EFFECT,
  AUDIT,
  SIGNAL,
  CONTROLLER_STATUS,
  VEHICLE_TYPE,
  DEFAULT_CONFIG,
} from './types.js';

import {
  signalsFor,
  allRedSignals,
  allDirections,
  findPhase,
  phaseOfDirection,
  assertSafeTransition,
  signalsEqual,
} from './invariants.js';

import * as scheduler from './scheduler.js';

import {
  activeEmergency,
  hasEmergency,
  engageManualLease,
  clearManualLease,
  pauseManualLease,
  resumeManualLease,
  manualLeaseExpiry,
  nextLeaseDeadline,
  governingPhase,
  admitOperatorCommand,
} from './policies.js';

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

/**
 * A junction always starts at ALL_RED.
 *
 * Resting at ALL_RED rather than on a default green is a deliberate choice:
 * it is the only signal set that is safe without knowing anything about the
 * controller, so it is equally correct for a brand-new junction and for one
 * recovering from a crash.  The cost is one extra clearance before the first
 * vehicle moves, which is 2 seconds.
 */
export function createInitialState({ junctionId, name, config = {}, now = Date.now() }) {
  const merged = { ...DEFAULT_CONFIG, ...config };
  const directions = allDirections(merged);

  return {
    junctionId,
    name,
    config: merged,
    createdAt: now,

    mode: MODE.AUTOMATIC,
    previousMode: null,

    phaseState: PHASE_STATE.ALL_RED,
    activePhaseId: null,
    greenSince: null,

    desiredSignals: allRedSignals(merged),
    actualSignals: allRedSignals(merged),

    controllerStatus: CONTROLLER_STATUS.UNKNOWN,

    // The command currently in flight, if any.  While this is set the junction
    // is "busy" and will not issue another command — that is what guarantees
    // an in-flight clearance sequence is never cancelled.
    pendingCommandId: null,
    pendingCommandDeadlineAt: null,
    pendingPhaseState: null,
    pendingPhaseId: null,

    /** When the current phaseState is allowed to end. */
    phaseDeadlineAt: null,

    // Manual lease
    manualPhaseId: null,
    manualIdleExpiresAt: null,
    manualHardExpiresAt: null,
    manualPausedIdleMs: null,
    manualPausedHardMs: null,

    lastGreenAt: {},

    /** vehicleId-keyed queues, one list per direction. */
    queues: Object.fromEntries(directions.map((d) => [d, []])),

    /**
     * CLEARED events that arrived before their ARRIVED.  Holding a tombstone
     * instead of dropping the event is what stops an out-of-order pair from
     * leaving a phantom vehicle stuck in the queue forever.
     */
    pendingClears: {},

    /** Highest sequence_no seen per direction, used to report reordering. */
    lastSeq: {},

    version: 0,
  };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const audit = (eventType, detail = {}) => ({ type: EFFECT.AUDIT, eventType, detail });

function isBusy(state) {
  return state.pendingCommandId != null;
}

function queueCount(state) {
  return Object.values(state.queues).reduce((n, q) => n + q.length, 0);
}

function hasDemandFor(state, phaseId) {
  const phase = findPhase(state.config, phaseId);
  if (!phase) return false;
  return phase.directions.some((d) => (state.queues[d]?.length ?? 0) > 0);
}

/**
 * The next moment the engine must be woken up.
 *
 * Returning a single earliest deadline — rather than letting each concern set
 * its own timer — keeps the timer registry trivial: one pending timeout per
 * junction, replaced whenever the state changes.
 */
function nextWakeupAt(state) {
  const candidates = [
    state.pendingCommandDeadlineAt,
    state.phaseDeadlineAt,
    nextLeaseDeadline(state),
  ].filter((t) => t != null);

  return candidates.length ? Math.min(...candidates) : null;
}

function withWakeup(state, effects) {
  const at = nextWakeupAt(state);
  if (at != null) effects.push({ type: EFFECT.SCHEDULE_TIMER, at });
  return { state, effects };
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

/**
 * Issue one command to the controller.
 *
 * Nothing is marked as achieved here.  `desiredSignals` moves, `actualSignals`
 * does not, and the junction stays in its old phaseState until the controller
 * ACKs (see applyAck).  That separation *is* Safety Invariant #4: sending a
 * command is not the same as it having been executed.
 */
function issueCommand(state, { toPhaseState, toPhaseId, now, commandId, reason }) {
  const signals = signalsFor(state.config, toPhaseId, toPhaseState);

  // Blows up rather than returning an error: reaching here with an unsafe
  // transition means the machine has a bug, and a bug must not be shipped to
  // the physical controller.
  assertSafeTransition(state.config, {
    from: state.phaseState,
    to: toPhaseState,
    fromPhaseId: state.activePhaseId,
    toPhaseId,
    signals,
  });

  const next = {
    ...state,
    desiredSignals: signals,
    pendingCommandId: commandId,
    pendingCommandDeadlineAt: now + state.config.ackTimeoutMs,
    pendingPhaseState: toPhaseState,
    pendingPhaseId: toPhaseId,
    // The outgoing phase's deadline is consumed the moment we start leaving
    // it. The next one is set from the ACK, not from here.
    phaseDeadlineAt: null,
  };

  const effects = [
    {
      type: EFFECT.SEND_COMMAND,
      commandId,
      signals,
      phaseState: toPhaseState,
      phaseId: toPhaseId,
      deadlineAt: next.pendingCommandDeadlineAt,
    },
    audit(AUDIT.PHASE_TRANSITION_STARTED, {
      from: state.phaseState,
      to: toPhaseState,
      fromPhaseId: state.activePhaseId,
      toPhaseId,
      commandId,
      reason,
      desiredSignals: signals,
    }),
  ];

  return { state: next, effects };
}

/**
 * Drop into DEGRADED / FAIL_SAFE.
 *
 * Re-entry is guarded: if the fail-safe ALL_RED command itself times out we
 * record the timeout but do not issue another command, otherwise an offline
 * controller would produce an unbounded retry storm.
 */
function degrade(state, { reason, now, commandId }) {
  const alreadyDegraded = state.mode === MODE.DEGRADED;

  let next = {
    ...state,
    mode: MODE.DEGRADED,
    previousMode: alreadyDegraded ? state.previousMode : state.mode,
    pendingCommandId: null,
    pendingCommandDeadlineAt: null,
    pendingPhaseState: null,
    pendingPhaseId: null,
    phaseDeadlineAt: null,
    greenSince: null,
    ...clearManualLease(),
  };

  const effects = [];

  if (alreadyDegraded) {
    // Fail-safe assertion failed too.  Record it; the junction is already in
    // the safest mode we have.
    effects.push(audit(AUDIT.CONTROLLER_TIMEOUT, { reason, note: 'fail-safe command also failed' }));
    next.controllerStatus = CONTROLLER_STATUS.OFFLINE;
    next.actualSignals = Object.fromEntries(
      Object.keys(state.actualSignals).map((d) => [d, null]),
    ); // actual state is genuinely unknown
    return { state: next, effects };
  }

  effects.push(
    audit(AUDIT.ENTERED_DEGRADED, {
      reason,
      fromMode: state.mode,
      lastDesired: state.desiredSignals,
      lastActual: state.actualSignals,
    }),
  );

  // Assert ALL_RED once.  ALL_RED is reachable from every clearance state, so
  // this never violates the sequence invariant.
  const signals = allRedSignals(state.config);

  // Anything we previously knew to be moving is now *unknown*, not still
  // moving: we have just commanded it to red and have no confirmation either
  // way.  Leaving a stale GREEN in actualSignals would paint a green lamp on
  // a junction that is in fail-safe, which is the single most dangerous
  // misreading this console could offer.  `null` says what is true — we do
  // not know — and the fail-safe ACK, if it ever lands, turns it into RED.
  const unknownActual = Object.fromEntries(
    Object.entries(state.actualSignals ?? {}).map(([d, s]) => [d, s === SIGNAL.RED ? SIGNAL.RED : null]),
  );

  next = {
    ...next,
    activePhaseId: null,
    phaseState: PHASE_STATE.ALL_RED,
    desiredSignals: signals,
    actualSignals: unknownActual,
    pendingCommandId: commandId,
    pendingCommandDeadlineAt: now + state.config.ackTimeoutMs,
    pendingPhaseState: PHASE_STATE.ALL_RED,
    pendingPhaseId: null,
  };

  effects.push({
    type: EFFECT.SEND_COMMAND,
    commandId,
    signals,
    phaseState: PHASE_STATE.ALL_RED,
    phaseId: null,
    deadlineAt: next.pendingCommandDeadlineAt,
    failSafe: true,
  });

  return { state: next, effects };
}

// ---------------------------------------------------------------------------
// evaluate — the single place that decides what to do next
// ---------------------------------------------------------------------------

/**
 * Called after every event.  Drives the clearance sequence forward and starts
 * new transitions when the junction is idle.
 *
 * Only ever issues ONE command, and only when nothing is in flight.  That is
 * the rule that makes "an in-flight clearance sequence is never cancelled"
 * true by construction rather than by careful coding.
 */
function evaluate(state, { now, commandId }) {
  // DEGRADED is a terminal mode until an operator recovers it.  The control
  // plane is frozen here; note that telemetry ingestion is NOT, so the queues
  // stay accurate for the moment recovery happens.
  if (state.mode === MODE.DEGRADED) return { state, effects: [] };

  // A command is in flight.  Wait for the ACK or for its deadline.
  if (isBusy(state)) return { state, effects: [] };

  const deadlinePassed = state.phaseDeadlineAt == null || now >= state.phaseDeadlineAt;

  switch (state.phaseState) {
    // ---- mid-sequence: finish it ----------------------------------------
    case PHASE_STATE.YELLOW: {
      if (!deadlinePassed) return { state, effects: [] };
      return issueCommand(state, {
        toPhaseState: PHASE_STATE.ALL_RED,
        toPhaseId: null,
        now,
        commandId,
        reason: 'CLEARANCE_YELLOW_ELAPSED',
      });
    }

    case PHASE_STATE.ALL_RED: {
      if (!deadlinePassed) return { state, effects: [] };

      const { phaseId, authority, emergency } = governingPhase(state, now, scheduler);
      if (!phaseId) return { state, effects: [] };

      // In AUTOMATIC with nothing waiting anywhere, rest at ALL_RED rather
      // than handing green to an empty approach.
      if (authority === MODE.AUTOMATIC && queueCount(state) === 0) {
        return { state, effects: [] };
      }

      return issueCommand(state, {
        toPhaseState: PHASE_STATE.GREEN,
        toPhaseId: phaseId,
        now,
        commandId,
        reason:
          authority === MODE.EMERGENCY
            ? `EMERGENCY_PREEMPTION:${emergency.vehicleId}`
            : authority === MODE.MANUAL
              ? 'MANUAL_OVERRIDE'
              : 'SCHEDULED',
      });
    }

    // ---- holding green: decide whether to give it up ---------------------
    case PHASE_STATE.GREEN: {
      const { phaseId: wanted, authority } = governingPhase(state, now, scheduler);

      // Emergency and manual bypass minGreen — but not the clearance
      // sequence: they still leave via YELLOW -> ALL_RED like everyone else.
      if (authority !== MODE.AUTOMATIC) {
        if (wanted === state.activePhaseId) return { state, effects: [] };
        return issueCommand(state, {
          toPhaseState: PHASE_STATE.YELLOW,
          toPhaseId: state.activePhaseId,
          now,
          commandId,
          reason: authority === MODE.EMERGENCY ? 'EMERGENCY_PREEMPTION' : 'MANUAL_OVERRIDE',
        });
      }

      const decision = scheduler.shouldSwitchPhase(state, now);
      if (!decision.switch) {
        // Make sure we wake up again when minGreen/maxGreen elapses.
        const greenSince = state.greenSince ?? now;
        const nextCheck =
          decision.reason === 'MIN_GREEN_NOT_ELAPSED'
            ? greenSince + state.config.minGreenMs
            : greenSince + state.config.maxGreenMs;

        // If that moment has already passed there is genuinely nothing left to
        // wait for: maxGreen has elapsed and no other phase has demand, so the
        // junction rests on its current green.  Clearing the deadline instead
        // of re-arming it in the past is what stops the timer registry from
        // spinning on an already-expired wakeup.
        return {
          state: { ...state, phaseDeadlineAt: nextCheck > now ? nextCheck : null },
          effects: [],
        };
      }

      if (!hasDemandFor(state, decision.phaseId)) return { state, effects: [] };

      return issueCommand(state, {
        toPhaseState: PHASE_STATE.YELLOW,
        toPhaseId: state.activePhaseId,
        now,
        commandId,
        reason: decision.reason,
      });
    }

    default:
      return { state, effects: [] };
  }
}

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

function applyArrival(state, event) {
  const { direction, vehicleId, vehicleType, sequenceNo, now } = event;
  const effects = [];

  if (!phaseOfDirection(state.config, direction)) {
    return {
      state,
      effects: [audit(AUDIT.COMMAND_REJECTED, { reason: 'UNKNOWN_DIRECTION', direction })],
      result: { applied: false, reason: 'UNKNOWN_DIRECTION' },
    };
  }

  let next = { ...state, queues: { ...state.queues } };
  const reordered = sequenceNo != null && sequenceNo <= (state.lastSeq[direction] ?? -Infinity);

  if (sequenceNo != null) {
    next.lastSeq = {
      ...state.lastSeq,
      [direction]: Math.max(state.lastSeq[direction] ?? -Infinity, sequenceNo),
    };
  }

  // Its CLEARED already arrived, out of order.  Cancel the tombstone instead
  // of enqueuing a vehicle that has in fact already left — this is the case
  // that would otherwise leak a phantom vehicle for the junction's lifetime.
  if (state.pendingClears[vehicleId] != null) {
    const { [vehicleId]: _consumed, ...rest } = state.pendingClears;
    next.pendingClears = rest;
    effects.push(
      audit(AUDIT.OUT_OF_ORDER_IGNORED, {
        direction,
        vehicleId,
        sequenceNo,
        note: 'ARRIVED matched an earlier out-of-order CLEARED; vehicle not enqueued',
      }),
    );
    return { state: next, effects, result: { applied: true, reconciled: true } };
  }

  // Same vehicle already queued: a duplicate that slipped past event_id
  // dedupe (different event_id, same vehicle).  Queues are vehicleId-keyed
  // precisely so this cannot double-count.
  if ((state.queues[direction] ?? []).some((v) => v.vehicleId === vehicleId)) {
    effects.push(audit(AUDIT.DUPLICATE_EVENT_IGNORED, { direction, vehicleId, sequenceNo }));
    return { state: next, effects, result: { applied: false, reason: 'ALREADY_QUEUED' } };
  }

  next.queues[direction] = [
    ...(state.queues[direction] ?? []),
    { vehicleId, vehicleType, arrivedAt: now },
  ];

  effects.push(
    audit(AUDIT.VEHICLE_ARRIVED, { direction, vehicleId, vehicleType, sequenceNo, reordered }),
  );

  // Emergency preemption: store the mode we are suspending and pause the
  // operator's lease clocks so a long preemption does not silently consume
  // their override window.
  //
  // DEGRADED is the one mode emergency does NOT outrank.  Emergency beats
  // manual because an absent operator must not block an ambulance, but it
  // cannot beat DEGRADED: there we do not know what the physical signals are
  // doing, so "give the ambulance a green" is a promise we are unable to keep
  // and could put it into a conflicting movement.  The vehicle still queues,
  // and RECOVER hands it the junction first.
  if (
    vehicleType === VEHICLE_TYPE.EMERGENCY &&
    state.mode !== MODE.EMERGENCY &&
    state.mode !== MODE.DEGRADED
  ) {
    next = {
      ...next,
      previousMode: state.mode,
      mode: MODE.EMERGENCY,
      ...pauseManualLease(state, now),
    };
    effects.push(
      audit(AUDIT.EMERGENCY_PREEMPTION_STARTED, {
        direction,
        vehicleId,
        suspendedMode: state.mode,
      }),
    );
  } else if (vehicleType === VEHICLE_TYPE.EMERGENCY && state.mode === MODE.DEGRADED) {
    effects.push(
      audit(AUDIT.COMMAND_REJECTED, {
        reason: 'EMERGENCY_QUEUED_WHILE_DEGRADED',
        direction,
        vehicleId,
        note:
          'Junction is in fail-safe; the signal state is unknown so no green can be promised. ' +
          'The vehicle is queued and will be served first once an operator RECOVERs.',
      }),
    );
  }

  return { state: next, effects, result: { applied: true } };
}

function applyClearance(state, event) {
  const { direction, vehicleId, sequenceNo, now } = event;
  const effects = [];

  if (!phaseOfDirection(state.config, direction)) {
    return {
      state,
      effects: [audit(AUDIT.COMMAND_REJECTED, { reason: 'UNKNOWN_DIRECTION', direction })],
      result: { applied: false, reason: 'UNKNOWN_DIRECTION' },
    };
  }

  let next = { ...state, queues: { ...state.queues } };
  const reordered = sequenceNo != null && sequenceNo <= (state.lastSeq[direction] ?? -Infinity);

  if (sequenceNo != null) {
    next.lastSeq = {
      ...state.lastSeq,
      [direction]: Math.max(state.lastSeq[direction] ?? -Infinity, sequenceNo),
    };
  }

  const queue = state.queues[direction] ?? [];
  const departing = queue.find((v) => v.vehicleId === vehicleId);

  if (!departing) {
    // Either the ARRIVED has not landed yet (reordering) or this vehicle was
    // never here.  Leave a tombstone so a late ARRIVED can cancel itself out.
    // Note what we do NOT do: decrement anything.  Queue length can never go
    // below zero because removal is by identity, never by counter.
    next.pendingClears = { ...state.pendingClears, [vehicleId]: now };
    effects.push(
      audit(AUDIT.UNKNOWN_VEHICLE_CLEAR_IGNORED, {
        direction,
        vehicleId,
        sequenceNo,
        note: 'no such vehicle queued; tombstone recorded for a possible out-of-order ARRIVED',
      }),
    );
    return { state: next, effects, result: { applied: false, reason: 'NOT_QUEUED' } };
  }

  next.queues[direction] = queue.filter((v) => v.vehicleId !== vehicleId);
  effects.push(
    audit(AUDIT.VEHICLE_CLEARED, {
      direction,
      vehicleId,
      vehicleType: departing.vehicleType,
      sequenceNo,
      reordered,
      waitedMs: now - departing.arrivedAt,
    }),
  );

  // Last emergency vehicle gone: restore whatever mode was suspended and
  // resume the operator's lease where it left off.
  if (state.mode === MODE.EMERGENCY && !hasEmergency(next)) {
    const restored = next.previousMode ?? MODE.AUTOMATIC;
    next = {
      ...next,
      mode: restored,
      previousMode: null,
      ...resumeManualLease(next, now),
    };
    effects.push(audit(AUDIT.EMERGENCY_CLEARED, { vehicleId, restoredMode: restored }));
  }

  return { state: next, effects, result: { applied: true } };
}

// ---------------------------------------------------------------------------
// Controller responses
// ---------------------------------------------------------------------------

/**
 * Accept an ACK only for the command that is actually in flight.
 *
 * `command_id` is a fencing token.  A late ACK tells us something was true at
 * an unknown point in the past, not what is true now — applying it would write
 * a false `actual_state` and could, in the worst case, let two phases believe
 * they hold green.  So an ACK for anything other than the pending command is
 * refused and audited, and the junction stays exactly where it is.
 */
function applyAck(state, event) {
  const { commandId, now } = event;

  if (state.pendingCommandId == null || state.pendingCommandId !== commandId) {
    return {
      state,
      effects: [
        audit(AUDIT.STALE_ACK_REJECTED, {
          commandId,
          expected: state.pendingCommandId,
          mode: state.mode,
          note: 'command already timed out, superseded, or never issued',
        }),
      ],
      result: { accepted: false, code: 'STALE_ACK', status: 409 },
    };
  }

  const confirmedState = state.pendingPhaseState;
  const confirmedPhase = state.pendingPhaseId;

  let next = {
    ...state,
    actualSignals: { ...state.desiredSignals },
    controllerStatus: CONTROLLER_STATUS.ONLINE,
    pendingCommandId: null,
    pendingCommandDeadlineAt: null,
    pendingPhaseState: null,
    pendingPhaseId: null,
    phaseState: confirmedState,
    activePhaseId: confirmedState === PHASE_STATE.ALL_RED ? null : confirmedPhase,
  };

  // The clearance clock starts when the controller confirms, not when we ask.
  // Starting it at send time would shorten a real yellow by the round-trip.
  switch (confirmedState) {
    case PHASE_STATE.YELLOW:
      next.phaseDeadlineAt = now + state.config.yellowMs;
      break;
    case PHASE_STATE.ALL_RED:
      next.phaseDeadlineAt = now + state.config.allRedMs;
      break;
    case PHASE_STATE.GREEN:
      next.greenSince = now;
      next.phaseDeadlineAt = now + state.config.minGreenMs;
      next.lastGreenAt = { ...state.lastGreenAt, [confirmedPhase]: now };
      break;
  }

  return {
    state: next,
    effects: [
      audit(AUDIT.CONTROLLER_ACK_RECEIVED, { commandId, phaseState: confirmedState, phaseId: confirmedPhase }),
      audit(AUDIT.PHASE_TRANSITION_CONFIRMED, {
        phaseState: confirmedState,
        phaseId: confirmedPhase,
        actualSignals: next.actualSignals,
      }),
    ],
    result: { accepted: true },
  };
}

function applyNack(state, event) {
  const { commandId, now, nextCommandId } = event;

  if (state.pendingCommandId == null || state.pendingCommandId !== commandId) {
    return {
      state,
      effects: [audit(AUDIT.STALE_ACK_REJECTED, { commandId, expected: state.pendingCommandId, kind: 'NACK' })],
      result: { accepted: false, code: 'STALE_ACK', status: 409 },
    };
  }

  const degraded = degrade(state, { reason: 'CONTROLLER_NACK', now, commandId: nextCommandId });
  return {
    state: degraded.state,
    effects: [audit(AUDIT.CONTROLLER_NACK_RECEIVED, { commandId }), ...degraded.effects],
    result: { accepted: true, degraded: true },
  };
}

// ---------------------------------------------------------------------------
// Operator commands
// ---------------------------------------------------------------------------

function applyManualGreen(state, event) {
  const { phaseId, now } = event;
  const effects = [];

  // Admission is enforced *here*, in the engine, not only in the HTTP layer.
  // The transport calls admitOperatorCommand too so it can return a precise
  // status code, but the reducer is the authority: a command arriving by any
  // other route (a test, a future MQTT adapter, a replayed event) must hit the
  // same rule.  Without this, a manual request landing in the same millisecond
  // burst as an emergency would quietly overwrite EMERGENCY mode.
  const verdict = admitOperatorCommand(state, 'MANUAL_GREEN_REQUEST');
  if (!verdict.ok) {
    return {
      state,
      effects: [audit(AUDIT.COMMAND_REJECTED, { reason: verdict.code, mode: state.mode, phaseId })],
      result: { accepted: false, code: verdict.code, status: verdict.status, message: verdict.message },
    };
  }

  if (!findPhase(state.config, phaseId)) {
    return {
      state,
      effects: [audit(AUDIT.COMMAND_REJECTED, { reason: 'UNKNOWN_PHASE', phaseId })],
      result: { accepted: false, code: 'UNKNOWN_PHASE', status: 422 },
    };
  }

  // Last-write-wins.  The previous target is superseded, but note that no
  // in-flight command is cancelled: evaluate() simply steers the remaining
  // clearance toward the new phase instead of the old one.
  if (state.mode === MODE.MANUAL && state.manualPhaseId && state.manualPhaseId !== phaseId) {
    effects.push(
      audit(AUDIT.COMMAND_SUPERSEDED, {
        supersededPhaseId: state.manualPhaseId,
        newPhaseId: phaseId,
        inFlightCommandId: state.pendingCommandId,
      }),
    );
  }

  const next = {
    ...state,
    mode: MODE.MANUAL,
    manualPhaseId: phaseId,
    ...engageManualLease(state, now),
  };

  effects.push(
    audit(AUDIT.MANUAL_OVERRIDE_ENGAGED, {
      phaseId,
      idleExpiresAt: next.manualIdleExpiresAt,
      hardExpiresAt: next.manualHardExpiresAt,
      previousMode: state.mode,
    }),
  );

  return { state: next, effects, result: { accepted: true } };
}

function applyReturnToAutomatic(state, event) {
  // The operator released control while an emergency had their override
  // suspended.  Honour it by rewriting what we will restore to, so the
  // junction does not snap back into MANUAL once the ambulance has gone.
  if (state.mode === MODE.EMERGENCY && state.previousMode === MODE.MANUAL) {
    return {
      state: { ...state, previousMode: MODE.AUTOMATIC, ...clearManualLease() },
      effects: [
        audit(AUDIT.MANUAL_OVERRIDE_RELEASED, {
          by: 'OPERATOR',
          note: 'released while suspended by an emergency; will resume as AUTOMATIC',
        }),
      ],
      result: { accepted: true, deferred: true },
    };
  }

  if (state.mode !== MODE.MANUAL) {
    return {
      state,
      effects: [audit(AUDIT.COMMAND_REJECTED, { reason: 'NOT_IN_MANUAL', mode: state.mode })],
      result: { accepted: false, code: 'NOT_IN_MANUAL', status: 409 },
    };
  }

  return {
    state: { ...state, mode: MODE.AUTOMATIC, ...clearManualLease() },
    effects: [audit(AUDIT.MANUAL_OVERRIDE_RELEASED, { by: 'OPERATOR' })],
    result: { accepted: true },
  };
}

/**
 * Operator-gated recovery out of DEGRADED.
 *
 * Recovery is manual because DEGRADED means the junction no longer trusts its
 * own view of the controller — recovering on the basis of that same view would
 * be circular.  A human can walk over and look at the lights; the process
 * cannot.  Recovery always restarts from ALL_RED, never from a remembered
 * green.
 */
function applyRecover(state, event) {
  const { now } = event;

  if (state.mode !== MODE.DEGRADED) {
    return {
      state,
      effects: [audit(AUDIT.COMMAND_REJECTED, { reason: 'NOT_DEGRADED', mode: state.mode })],
      result: { accepted: false, code: 'NOT_DEGRADED', status: 409 },
    };
  }

  // If an emergency vehicle queued up while we were in fail-safe, recovery
  // hands it the junction immediately rather than letting the scheduler pick.
  const queuedEmergency = activeEmergency(state);

  const signals = allRedSignals(state.config);
  const next = {
    ...state,
    mode: queuedEmergency ? MODE.EMERGENCY : MODE.AUTOMATIC,
    previousMode: queuedEmergency ? MODE.AUTOMATIC : null,
    phaseState: PHASE_STATE.ALL_RED,
    activePhaseId: null,
    greenSince: null,
    desiredSignals: signals,
    actualSignals: signals,
    controllerStatus: CONTROLLER_STATUS.UNKNOWN,
    pendingCommandId: null,
    pendingCommandDeadlineAt: null,
    pendingPhaseState: null,
    pendingPhaseId: null,
    // Serve one full clearance before any green, so recovery is not instant.
    phaseDeadlineAt: now + state.config.allRedMs,
    ...clearManualLease(),
  };

  return {
    state: next,
    effects: [
      audit(AUDIT.RECOVERED_BY_OPERATOR, {
        fromMode: state.mode,
        resumingAs: next.mode,
        pendingEmergency: queuedEmergency?.vehicleId ?? null,
      }),
    ],
    result: { accepted: true },
  };
}

// ---------------------------------------------------------------------------
// Tick: deadlines
// ---------------------------------------------------------------------------

function applyTick(state, event) {
  const { now, nextCommandId } = event;
  const effects = [];
  let next = state;

  // 1. Command timeout -> fail safe.  Checked first: a junction that has lost
  //    its controller must not then act on a scheduling decision.
  if (next.pendingCommandId != null && next.pendingCommandDeadlineAt != null && now >= next.pendingCommandDeadlineAt) {
    const timedOutId = next.pendingCommandId;
    effects.push(
      audit(AUDIT.CONTROLLER_TIMEOUT, {
        commandId: timedOutId,
        waitedMs: now - (next.pendingCommandDeadlineAt - next.config.ackTimeoutMs),
      }),
    );
    const degraded = degrade(
      { ...next, controllerStatus: CONTROLLER_STATUS.OFFLINE },
      { reason: 'ACK_TIMEOUT', now, commandId: nextCommandId },
    );
    next = degraded.state;
    effects.push(...degraded.effects);
    return { state: next, effects, result: { timedOutCommandId: timedOutId } };
  }

  // 2. Manual lease expiry.
  const expiry = manualLeaseExpiry(next, now);
  if (expiry) {
    effects.push(
      audit(expiry === 'HARD' ? AUDIT.MANUAL_HARD_EXPIRED : AUDIT.MANUAL_IDLE_EXPIRED, {
        phaseId: next.manualPhaseId,
        heldMs:
          next.manualHardExpiresAt != null
            ? now - (next.manualHardExpiresAt - next.config.manualHardMs)
            : null,
      }),
      audit(AUDIT.MANUAL_OVERRIDE_RELEASED, { by: expiry === 'HARD' ? 'HARD_CAP' : 'IDLE_TIMEOUT' }),
    );
    next = { ...next, mode: MODE.AUTOMATIC, ...clearManualLease() };
  }

  return { state: next, effects, result: {} };
}

// ---------------------------------------------------------------------------
// The reducer
// ---------------------------------------------------------------------------

/**
 * @param {object} state   current junction state
 * @param {object} event   { type, now, commandId?, nextCommandId?, ...payload }
 *
 * Two different ids, deliberately kept apart:
 *
 *   event.commandId      the command this event REFERS to. Only an ACK or a
 *                        NACK carries one, and it is the fencing token the
 *                        engine checks against `pendingCommandId`.
 *
 *   event.nextCommandId  the id to assign if this turn ISSUES a new command.
 *
 * Conflating them is subtly fatal in both directions: overwrite `commandId`
 * with a freshly minted id and every ACK is rejected as stale, so no command
 * is ever confirmed; reuse the ACK's id for the command it unblocks and the
 * new command collides with the one it replaced.
 *
 * Both are supplied by the caller rather than generated here, so the reducer
 * stays pure and tests stay deterministic.
 */
export function reduce(state, event) {
  const now = event.now ?? Date.now();
  // Deterministic fallback so a caller that forgets nextCommandId still gets
  // a unique, non-null id rather than a command keyed on null.
  const nextCommandId = event.nextCommandId ?? `cmd-${state.junctionId}-${state.version + 1}`;
  const ev = { ...event, now, nextCommandId };

  let step;
  switch (event.type) {
    case EVENT.VEHICLE_ARRIVED:
      step = applyArrival(state, ev);
      break;
    case EVENT.VEHICLE_CLEARED:
      step = applyClearance(state, ev);
      break;
    case EVENT.MANUAL_GREEN_REQUEST:
      step = applyManualGreen(state, ev);
      break;
    case EVENT.RETURN_TO_AUTOMATIC:
      step = applyReturnToAutomatic(state, ev);
      break;
    case EVENT.RECOVER:
      step = applyRecover(state, ev);
      break;
    case EVENT.CONTROLLER_ACK:
      step = applyAck(state, ev);
      break;
    case EVENT.CONTROLLER_NACK:
      step = applyNack(state, ev);
      break;
    case EVENT.TICK:
      step = applyTick(state, ev);
      break;
    default:
      return { state, effects: [], result: { error: `Unknown event type: ${event.type}` } };
  }

  // Every event is followed by exactly one evaluation pass, so there is a
  // single place where transitions are decided no matter what woke the
  // junction up.
  const after = evaluate(step.state, { now, commandId: nextCommandId });

  // A phase deadline that has already fired and produced no transition is
  // spent, so it must be cleared.
  //
  // Leaving it set makes nextWakeupAt schedule a timer in the past; that
  // timer fires at once, changes nothing, and schedules itself again. An
  // idle junction then spins forever — and because every turn is a database
  // transaction, it spins against the database rather than merely burning
  // CPU. Any branch that still wants to be woken sets a *future* deadline
  // explicitly, so clearing a spent one here is always safe.
  let settled = after.state;
  if (settled.phaseDeadlineAt != null && settled.phaseDeadlineAt <= now) {
    settled = { ...settled, phaseDeadlineAt: null };
  }

  const nextState = { ...settled, version: state.version + 1 };
  const effects = [...step.effects, ...after.effects];

  return { ...withWakeup(nextState, effects), result: step.result ?? {} };
}

// ---------------------------------------------------------------------------
// Crash recovery
// ---------------------------------------------------------------------------

/**
 * Rebuild a safe state after a restart.
 *
 * Two cases, and the distinction matters:
 *
 *   - A command was in flight when the process died.  We asked the controller
 *     for something and never learned the answer, so the physical signals
 *     could be anything.  That is exactly the condition DEGRADED exists for,
 *     and it requires a human to resolve.
 *
 *   - Nothing was in flight.  The last ACK we recorded is still our best
 *     information, but we deliberately do not resume from a remembered green:
 *     we cannot know how long ago it was, and a stale green is the one thing
 *     that must never be re-asserted blindly.  Start from ALL_RED instead.
 */
export function recoverFromPersistedState(persisted, now = Date.now()) {
  const signals = allRedSignals(persisted.config);
  const hadCommandInFlight = persisted.pendingCommandId != null;

  const base = {
    ...persisted,
    phaseState: PHASE_STATE.ALL_RED,
    activePhaseId: null,
    greenSince: null,
    desiredSignals: signals,
    actualSignals: signals,
    controllerStatus: CONTROLLER_STATUS.UNKNOWN,
    pendingCommandId: null,
    pendingCommandDeadlineAt: null,
    pendingPhaseState: null,
    pendingPhaseId: null,
    phaseDeadlineAt: now + persisted.config.allRedMs,
    ...clearManualLease(),
  };

  if (hadCommandInFlight) {
    return {
      state: { ...base, mode: MODE.DEGRADED, previousMode: persisted.mode },
      effects: [
        audit(AUDIT.RECOVERED_FROM_RESTART, {
          outcome: 'DEGRADED',
          orphanedCommandId: persisted.pendingCommandId,
          reason:
            'A command was in flight when the process stopped, so the physical signal state is unknown. ' +
            'Operator RECOVER required.',
        }),
      ],
    };
  }

  return {
    state: { ...base, mode: MODE.AUTOMATIC, previousMode: null },
    effects: [
      audit(AUDIT.RECOVERED_FROM_RESTART, {
        outcome: 'AUTOMATIC',
        restoredQueueSize: Object.values(persisted.queues ?? {}).reduce((n, q) => n + q.length, 0),
        reason: 'No command was in flight. Restarting from ALL_RED rather than resuming a remembered GREEN.',
      }),
    ],
  };
}

export { evaluate, isBusy, queueCount, nextWakeupAt };
