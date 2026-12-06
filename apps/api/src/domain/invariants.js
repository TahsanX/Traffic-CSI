/**
 * The four hard safety invariants, expressed as code.
 *
 * These are assertions, not validations: if one of them fails it means the
 * state machine itself has a bug, so the right response is to blow up loudly
 * rather than to return an error to a caller.  Every transition in
 * stateMachine.js runs through assertSafeTransition() before it is allowed to
 * produce a command, which means an invariant violation can never reach the
 * controller adapter.
 */

import { SIGNAL, PHASE_STATE } from './types.js';

export class InvariantViolation extends Error {
  constructor(invariant, message, context = {}) {
    super(`[${invariant}] ${message}`);
    this.name = 'InvariantViolation';
    this.invariant = invariant;
    this.context = context;
  }
}

// ---------------------------------------------------------------------------
// Helpers over the junction's phase configuration
// ---------------------------------------------------------------------------

/** Every direction this junction knows about, in config order. */
export function allDirections(config) {
  return config.phases.flatMap((p) => p.directions);
}

export function findPhase(config, phaseId) {
  return config.phases.find((p) => p.id === phaseId) ?? null;
}

/** The phase a given direction belongs to, or null if the direction is unknown. */
export function phaseOfDirection(config, direction) {
  return config.phases.find((p) => p.directions.includes(direction)) ?? null;
}

/** All directions RED — the universally safe signal set. */
export function allRedSignals(config) {
  return Object.fromEntries(allDirections(config).map((d) => [d, SIGNAL.RED]));
}

/**
 * Build the signal set for a phase in a given clearance state.
 *
 * Because signals are always derived from the phase config, it is structurally
 * impossible to produce a set in which two conflicting directions are green:
 * only directions inside the *same* phase ever receive a non-red signal.
 */
export function signalsFor(config, phaseId, phaseState) {
  const base = allRedSignals(config);
  if (phaseState === PHASE_STATE.ALL_RED || phaseId == null) return base;

  const phase = findPhase(config, phaseId);
  if (!phase) {
    throw new InvariantViolation('UNKNOWN_PHASE', `Phase "${phaseId}" is not in this junction's config`, {
      phaseId,
      known: config.phases.map((p) => p.id),
    });
  }

  const signal = phaseState === PHASE_STATE.GREEN ? SIGNAL.GREEN : SIGNAL.YELLOW;
  for (const d of phase.directions) base[d] = signal;
  return base;
}

// ---------------------------------------------------------------------------
// Invariant #1 — No Conflicting Greens
// ---------------------------------------------------------------------------

/**
 * Two directions may show green simultaneously only if the config puts them in
 * the same phase.  Nothing here is hardcoded to NORTH/SOUTH or EAST/WEST, so a
 * junction with a different geometry is checked just as strictly.
 */
export function assertNoConflictingGreens(config, signals) {
  const green = Object.entries(signals)
    .filter(([, s]) => s === SIGNAL.GREEN)
    .map(([d]) => d);

  if (green.length === 0) return;

  const phase = phaseOfDirection(config, green[0]);
  if (!phase) {
    throw new InvariantViolation('NO_CONFLICTING_GREENS', `Direction "${green[0]}" belongs to no phase`, { signals });
  }

  const foreign = green.filter((d) => !phase.directions.includes(d));
  if (foreign.length > 0) {
    throw new InvariantViolation(
      'NO_CONFLICTING_GREENS',
      `Directions ${green.join('+')} cannot be GREEN together: ${foreign.join(',')} conflict with phase "${phase.id}"`,
      { signals, phase: phase.id },
    );
  }
}

/** The same rule for yellow — a yellow in one phase while another is green is just as unsafe. */
export function assertNoConflictingMovement(config, signals) {
  assertNoConflictingGreens(config, signals);

  const moving = Object.entries(signals)
    .filter(([, s]) => s === SIGNAL.GREEN || s === SIGNAL.YELLOW)
    .map(([d]) => d);

  if (moving.length === 0) return;

  const phase = phaseOfDirection(config, moving[0]);
  const foreign = moving.filter((d) => !phase?.directions.includes(d));
  if (foreign.length > 0) {
    throw new InvariantViolation(
      'NO_CONFLICTING_GREENS',
      `Directions ${moving.join('+')} cannot move together`,
      { signals },
    );
  }
}

// ---------------------------------------------------------------------------
// Invariant #2 — Mandatory Clearance Sequence
// ---------------------------------------------------------------------------

/**
 * Legal edges of the clearance machine:
 *
 *   GREEN   -> YELLOW            (same phase; begin giving the phase up)
 *   YELLOW  -> ALL_RED           (same phase)
 *   ALL_RED -> GREEN             (any phase; this is the only way into GREEN)
 *   ALL_RED -> ALL_RED           (idle / fail-safe re-assert)
 *
 * Everything else — above all GREEN -> GREEN — is rejected.  Emergency
 * preemption uses exactly these edges too: it changes *which* phase is chosen
 * next and *when*, never the sequence itself.
 */
const LEGAL_EDGES = {
  [PHASE_STATE.GREEN]: [PHASE_STATE.YELLOW],
  [PHASE_STATE.YELLOW]: [PHASE_STATE.ALL_RED],
  [PHASE_STATE.ALL_RED]: [PHASE_STATE.GREEN, PHASE_STATE.ALL_RED],
};

export function assertClearanceSequence(from, to, { fromPhaseId, toPhaseId } = {}) {
  if (from === PHASE_STATE.GREEN && to === PHASE_STATE.GREEN) {
    throw new InvariantViolation(
      'MANDATORY_CLEARANCE',
      'Direct GREEN -> GREEN transition is forbidden; must pass through YELLOW and ALL_RED',
      { fromPhaseId, toPhaseId },
    );
  }

  const legal = LEGAL_EDGES[from] ?? [];
  if (!legal.includes(to)) {
    throw new InvariantViolation(
      'MANDATORY_CLEARANCE',
      `Illegal clearance transition ${from} -> ${to}; legal next states are [${legal.join(', ')}]`,
      { fromPhaseId, toPhaseId },
    );
  }

  // Yellow is the act of surrendering the phase that currently holds green, so
  // it must stay on that same phase.  Jumping the yellow onto the incoming
  // phase would leave the outgoing one green with no clearance at all.
  if (from === PHASE_STATE.GREEN && to === PHASE_STATE.YELLOW && fromPhaseId !== toPhaseId) {
    throw new InvariantViolation(
      'MANDATORY_CLEARANCE',
      'YELLOW must be shown on the phase that currently holds GREEN',
      { fromPhaseId, toPhaseId },
    );
  }
}

// ---------------------------------------------------------------------------
// Invariant #4 — Desired vs Actual
// ---------------------------------------------------------------------------

export function signalsEqual(a, b) {
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  for (const k of keys) if (a?.[k] !== b?.[k]) return false;
  return true;
}

/**
 * True when the controller is not known to be in the state we asked for.
 * Divergence is not itself an error — it is the normal condition while a
 * command is in flight.  It becomes DEGRADED only once the ACK deadline for
 * that command passes (see stateMachine.js).
 */
export function hasDiverged(state) {
  return !signalsEqual(state.desiredSignals, state.actualSignals);
}

// ---------------------------------------------------------------------------
// Composite guard used by every transition
// ---------------------------------------------------------------------------

export function assertSafeTransition(config, { from, to, fromPhaseId, toPhaseId, signals }) {
  assertClearanceSequence(from, to, { fromPhaseId, toPhaseId });
  assertNoConflictingMovement(config, signals);
}
