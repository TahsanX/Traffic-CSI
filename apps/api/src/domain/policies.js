/**
 * Mode arbitration: who gets to decide the next phase.
 *
 * The assessment leaves three questions open and asks for a documented
 * policy.  All three are answered here, in one file, so the README and the
 * code cannot drift apart.
 *
 *   1. Conflicting operator commands
 *      Last-write-wins, but an in-flight clearance sequence is never
 *      cancelled.  A command that arrives mid-sequence is parked as the
 *      junction's `pendingIntent` and applied when the sequence completes;
 *      a newer command replaces a parked one and the replaced command is
 *      audited as COMMAND_SUPERSEDED.
 *
 *   2. EMERGENCY arriving during MANUAL
 *      Emergency wins unconditionally.  Manual depends on an operator being
 *      present and attentive, which is not a guarantee a life-safety path can
 *      rest on.  But preemption *suspends* the operator's intent rather than
 *      discarding it: previousMode is stored, the manual lease timers are
 *      paused, and both are restored when the last emergency vehicle clears.
 *
 *   3. Manual override expiry
 *      A manual override is a lease, not a mode.  It has two independent
 *      bounds: 30s of inactivity (catches an operator who walked away) and a
 *      120s absolute cap (catches an operator — or a retrying client — holding
 *      the junction indefinitely).  Whichever fires first returns the junction
 *      to AUTOMATIC, and each emits its own audit event so the handback is
 *      never silent.
 */

import { MODE, VEHICLE_TYPE } from './types.js';
import { phaseOfDirection } from './invariants.js';

// ---------------------------------------------------------------------------
// Emergency detection
// ---------------------------------------------------------------------------

/**
 * Emergency status is *derived* from the queues rather than stored as a flag.
 *
 * That removes a whole class of bugs: two ambulances arriving and one leaving
 * cannot desynchronise a counter, and a crash cannot leave a stale
 * "emergencyActive = true" behind, because the queues themselves are the
 * single source of truth and they are persisted.
 *
 * When several emergency vehicles are waiting, the earliest arrival wins, so
 * the choice is stable and does not oscillate between phases.
 */
export function activeEmergency(state) {
  let winner = null;

  for (const [direction, queue] of Object.entries(state.queues ?? {})) {
    for (const v of queue) {
      if (v.vehicleType !== VEHICLE_TYPE.EMERGENCY) continue;
      if (winner === null || v.arrivedAt < winner.arrivedAt) {
        winner = { ...v, direction };
      }
    }
  }

  if (!winner) return null;

  const phase = phaseOfDirection(state.config, winner.direction);
  return phase ? { ...winner, phaseId: phase.id } : null;
}

export function hasEmergency(state) {
  return activeEmergency(state) !== null;
}

// ---------------------------------------------------------------------------
// Manual lease
// ---------------------------------------------------------------------------

/**
 * Start (or refresh) the operator's lease.
 *
 * The hard cap is set only when the lease is first taken.  Refreshing on a
 * later command extends the idle window but deliberately does NOT extend the
 * hard cap — that is the whole point of having two bounds.
 */
export function engageManualLease(state, now) {
  const { config } = state;
  return {
    manualIdleExpiresAt: now + config.manualIdleMs,
    manualHardExpiresAt: state.manualHardExpiresAt ?? now + config.manualHardMs,
  };
}

export function clearManualLease() {
  return {
    manualIdleExpiresAt: null,
    manualHardExpiresAt: null,
    manualPhaseId: null,
    manualPausedIdleMs: null,
    manualPausedHardMs: null,
  };
}

/**
 * Pause the lease clocks for the duration of an emergency.
 *
 * Without this, a 40-second preemption would silently eat most of a 30-second
 * idle window and the operator would come back to find the junction had
 * "forgotten" their command — which reads as a bug even though every
 * individual rule behaved as written.
 */
export function pauseManualLease(state, now) {
  if (state.manualIdleExpiresAt == null && state.manualHardExpiresAt == null) return {};
  return {
    manualPausedIdleMs: state.manualIdleExpiresAt != null ? Math.max(0, state.manualIdleExpiresAt - now) : null,
    manualPausedHardMs: state.manualHardExpiresAt != null ? Math.max(0, state.manualHardExpiresAt - now) : null,
    manualIdleExpiresAt: null,
    manualHardExpiresAt: null,
  };
}

export function resumeManualLease(state, now) {
  if (state.manualPausedIdleMs == null && state.manualPausedHardMs == null) return {};
  return {
    manualIdleExpiresAt: state.manualPausedIdleMs != null ? now + state.manualPausedIdleMs : null,
    manualHardExpiresAt: state.manualPausedHardMs != null ? now + state.manualPausedHardMs : null,
    manualPausedIdleMs: null,
    manualPausedHardMs: null,
  };
}

/**
 * Has the lease run out?  Returns the specific reason so the audit log can
 * distinguish "operator walked away" from "operator held on too long".
 */
export function manualLeaseExpiry(state, now) {
  if (state.mode !== MODE.MANUAL) return null;
  if (state.manualHardExpiresAt != null && now >= state.manualHardExpiresAt) return 'HARD';
  if (state.manualIdleExpiresAt != null && now >= state.manualIdleExpiresAt) return 'IDLE';
  return null;
}

/** Earliest moment the engine must be woken up to enforce the lease. */
export function nextLeaseDeadline(state) {
  const candidates = [state.manualIdleExpiresAt, state.manualHardExpiresAt].filter((t) => t != null);
  return candidates.length ? Math.min(...candidates) : null;
}

// ---------------------------------------------------------------------------
// Command admission
// ---------------------------------------------------------------------------

/**
 * Decide whether an operator command may be accepted at all.
 *
 * Returning a reason string rather than throwing lets the transport layer map
 * each refusal onto a precise HTTP status and an audit row, instead of
 * collapsing every rejection into a generic 400.
 */
export function admitOperatorCommand(state, commandType) {
  if (state.mode === MODE.DEGRADED && commandType !== 'RECOVER') {
    return {
      ok: false,
      code: 'JUNCTION_DEGRADED',
      status: 409,
      message:
        'Junction is in DEGRADED/FAIL_SAFE. Signals are locked at ALL_RED and no GREEN may be issued. ' +
        'Send RECOVER once the controller has been verified.',
    };
  }

  if (state.mode === MODE.EMERGENCY && commandType === 'MANUAL_GREEN_REQUEST') {
    return {
      ok: false,
      code: 'EMERGENCY_IN_PROGRESS',
      status: 409,
      message:
        'Emergency preemption is in progress and outranks manual control. ' +
        'The junction will return to its previous mode when the emergency clears.',
    };
  }

  if (commandType === 'RECOVER' && state.mode !== MODE.DEGRADED) {
    return {
      ok: false,
      code: 'NOT_DEGRADED',
      status: 409,
      message: 'RECOVER is only meaningful while the junction is DEGRADED.',
    };
  }

  return { ok: true };
}

/**
 * Which phase should hold green, ignoring timing — i.e. who is in charge right
 * now.  Emergency outranks manual, manual outranks the scheduler, and the
 * scheduler is consulted only in AUTOMATIC.
 */
export function governingPhase(state, now, scheduler) {
  const emergency = activeEmergency(state);
  if (emergency) {
    return { phaseId: emergency.phaseId, authority: MODE.EMERGENCY, emergency };
  }

  if (state.mode === MODE.MANUAL && state.manualPhaseId) {
    return { phaseId: state.manualPhaseId, authority: MODE.MANUAL };
  }

  const { phaseId } = scheduler.selectNextPhase(state, now);
  return { phaseId, authority: MODE.AUTOMATIC };
}
