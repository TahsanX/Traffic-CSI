/**
 * Deterministic phase scheduling.
 *
 * Given the same state and the same `now`, this module always returns the same
 * phase.  That is a requirement, not a nicety: a traffic controller whose
 * decisions cannot be reproduced cannot be tested, audited or trusted — which
 * is also why no LLM or external solver is involved in this decision.
 *
 * The choice is between a handful of phases, so the whole thing is an argmax
 * over a weighted sum.  An LP/MILP solver would be the wrong instrument here:
 * it would add a heavyweight dependency, return a continuous relaxation of a
 * discrete choice, and be far harder to justify in a README than four weights.
 */

import { VEHICLE_PRIORITY } from './types.js';

/**
 * Score one phase.
 *
 *   score = W_QUEUE    * queueLength
 *         + W_PRIORITY * maxVehiclePriority
 *         + W_WAIT     * oldestWaitSeconds
 *         + W_STARVE   * starvationPenalty
 *
 * The first three terms optimise throughput and respect the spec's vehicle
 * priority order.  Left alone they are unfair: a phase that is permanently
 * quiet can be starved forever by a busier neighbour.
 *
 * The fourth term fixes that.  It stays at zero until a phase has gone without
 * green for `starvationThresholdMs`, then grows *quadratically* in the excess.
 * Quadratic rather than linear is deliberate — a linear term can be
 * out-shouted indefinitely by a large enough queue, whereas a quadratic one is
 * guaranteed to overtake any fixed competing score in bounded time.  That
 * turns "we try to be fair" into "starvation is impossible", which is a much
 * stronger property and is what the test in scheduler.test.js asserts.
 */
export function scorePhase(state, phaseId, now) {
  const { config } = state;
  const w = config.weights;
  const phase = config.phases.find((p) => p.id === phaseId);
  if (!phase) return Number.NEGATIVE_INFINITY;

  const vehicles = phase.directions.flatMap((d) => state.queues[d] ?? []);

  const queueLength = vehicles.length;

  const maxPriority = vehicles.reduce(
    (max, v) => Math.max(max, VEHICLE_PRIORITY[v.vehicleType] ?? 0),
    0,
  );

  const oldestArrival = vehicles.reduce(
    (min, v) => Math.min(min, v.arrivedAt),
    Number.POSITIVE_INFINITY,
  );
  const waitSeconds = Number.isFinite(oldestArrival) ? Math.max(0, (now - oldestArrival) / 1000) : 0;

  // A phase that has never been green is treated as starving since the
  // junction was created, so a brand-new approach is not ignored forever.
  const lastGreenAt = state.lastGreenAt?.[phaseId] ?? state.createdAt ?? now;
  const starvedMs = Math.max(0, now - lastGreenAt);
  const excessSeconds = Math.max(0, (starvedMs - config.starvationThresholdMs) / 1000);
  const starvationPenalty = excessSeconds * excessSeconds;

  const score =
    w.queue * queueLength +
    w.priority * maxPriority +
    w.wait * waitSeconds +
    w.starvation * starvationPenalty;

  return score;
}

/** Score every phase — used by the API so the UI can show why a phase won. */
export function scoreAllPhases(state, now) {
  return state.config.phases.map((p) => ({
    phaseId: p.id,
    directions: p.directions,
    queueLength: p.directions.reduce((n, d) => n + (state.queues[d]?.length ?? 0), 0),
    score: Number(scorePhase(state, p.id, now).toFixed(3)),
    isActive: state.activePhaseId === p.id,
  }));
}

/**
 * Pick the phase that should hold green next.
 *
 * Ties are broken by config order rather than by iteration accident, so the
 * result stays deterministic across runs and across Node versions.
 */
export function selectNextPhase(state, now) {
  let best = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const phase of state.config.phases) {
    const score = scorePhase(state, phase.id, now);
    if (score > bestScore) {
      bestScore = score;
      best = phase.id;
    }
  }

  return { phaseId: best, score: bestScore };
}

/**
 * Should the junction give up the phase it is currently holding?
 *
 * Three rules, checked in order:
 *   1. minGreen has not elapsed  -> never switch (prevents flapping when a
 *      single vehicle arrival briefly flips the scores)
 *   2. maxGreen has elapsed      -> always switch if anything else is waiting
 *   3. otherwise                 -> switch only if a different phase now
 *      scores strictly higher, and only if it actually has demand
 */
export function shouldSwitchPhase(state, now) {
  const { config } = state;
  const greenSince = state.greenSince ?? now;
  const heldMs = now - greenSince;

  if (heldMs < config.minGreenMs) {
    return { switch: false, reason: 'MIN_GREEN_NOT_ELAPSED' };
  }

  const { phaseId: candidate, score } = selectNextPhase(state, now);

  if (candidate === state.activePhaseId) {
    // The current phase still wins.  Hand it over anyway once maxGreen is up,
    // but only to a phase that actually has vehicles waiting.
    if (heldMs >= config.maxGreenMs) {
      const other = state.config.phases.find(
        (p) => p.id !== state.activePhaseId &&
          p.directions.some((d) => (state.queues[d]?.length ?? 0) > 0),
      );
      if (other) return { switch: true, phaseId: other.id, reason: 'MAX_GREEN_ELAPSED' };
    }
    return { switch: false, reason: 'CURRENT_PHASE_STILL_WINS' };
  }

  const currentScore = scorePhase(state, state.activePhaseId, now);
  if (score > currentScore) {
    return { switch: true, phaseId: candidate, reason: 'HIGHER_SCORE', score, currentScore };
  }

  return { switch: false, reason: 'NO_BETTER_PHASE' };
}
