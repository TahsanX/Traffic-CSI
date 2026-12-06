/**
 * Domain vocabulary.
 *
 * This file — and every other file under src/domain — is deliberately free of
 * Express, Prisma, Redis and any other I/O.  The engine is a pure function of
 * (state, event) so it can be unit-tested without HTTP, a database or a
 * browser, which the assessment requires explicitly.
 */

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

export const SIGNAL = Object.freeze({
  RED: 'RED',
  YELLOW: 'YELLOW',
  GREEN: 'GREEN',
});

/**
 * Where the junction is inside the mandatory clearance sequence.
 *
 *   GREEN  -> YELLOW (yellowMs) -> ALL_RED (allRedMs) -> GREEN
 *
 * A direct GREEN -> GREEN transition is forbidden by Safety Invariant #2, and
 * the only way to reach GREEN in this machine is out of ALL_RED.
 */
export const PHASE_STATE = Object.freeze({
  GREEN: 'GREEN',
  YELLOW: 'YELLOW',
  ALL_RED: 'ALL_RED',
});

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------

export const MODE = Object.freeze({
  /** Scheduler picks the next phase from the scoring formula. */
  AUTOMATIC: 'AUTOMATIC',
  /** An operator holds a lease on the junction. */
  MANUAL: 'MANUAL',
  /** An emergency vehicle is queued somewhere; it outranks everything. */
  EMERGENCY: 'EMERGENCY',
  /** desired/actual diverged or a command timed out.  Fail-safe, ALL_RED. */
  DEGRADED: 'DEGRADED',
});

export const CONTROLLER_STATUS = Object.freeze({
  ONLINE: 'ONLINE',
  OFFLINE: 'OFFLINE',
  UNKNOWN: 'UNKNOWN',
});

// ---------------------------------------------------------------------------
// Vehicles
// ---------------------------------------------------------------------------

export const VEHICLE_TYPE = Object.freeze({
  EMERGENCY: 'EMERGENCY',
  TRUCK: 'TRUCK',
  FORKLIFT: 'FORKLIFT',
  EMPLOYEE_VEHICLE: 'EMPLOYEE_VEHICLE',
});

/**
 * Spec order: EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE.
 *
 * EMERGENCY carries a weight far above the rest, but note that it never
 * actually reaches the scoring formula: an emergency vehicle triggers
 * preemption *before* scores are compared (see policies.js).  The weight is
 * kept here so the ordering is total and the comparison stays well-defined.
 */
export const VEHICLE_PRIORITY = Object.freeze({
  EMERGENCY: 100,
  TRUCK: 10,
  FORKLIFT: 5,
  EMPLOYEE_VEHICLE: 1,
});

// ---------------------------------------------------------------------------
// Events accepted by the engine
// ---------------------------------------------------------------------------

export const EVENT = Object.freeze({
  VEHICLE_ARRIVED: 'VEHICLE_ARRIVED',
  VEHICLE_CLEARED: 'VEHICLE_CLEARED',
  MANUAL_GREEN_REQUEST: 'MANUAL_GREEN_REQUEST',
  RETURN_TO_AUTOMATIC: 'RETURN_TO_AUTOMATIC',
  RECOVER: 'RECOVER',
  CONTROLLER_ACK: 'CONTROLLER_ACK',
  CONTROLLER_NACK: 'CONTROLLER_NACK',
  /** Fired by the timer registry or the scheduler poll; never blocks. */
  TICK: 'TICK',
});

// ---------------------------------------------------------------------------
// Effects emitted by the engine
// ---------------------------------------------------------------------------

/**
 * The engine never performs I/O.  It returns a list of effects and the service
 * layer executes them.  This is what keeps the core testable and what makes
 * the concurrency story simple: all decisions happen synchronously inside the
 * reducer, all I/O happens afterwards, inside the junction's actor turn.
 */
export const EFFECT = Object.freeze({
  /** Push a desired signal set to the controller adapter and await an ACK. */
  SEND_COMMAND: 'SEND_COMMAND',
  /** Ask the timer registry to deliver a TICK at a given epoch-ms. */
  SCHEDULE_TIMER: 'SCHEDULE_TIMER',
  /** Append an immutable row to the audit log. */
  AUDIT: 'AUDIT',
});

// ---------------------------------------------------------------------------
// Audit event types (the vocabulary of GET /api/junctions/:id/history)
// ---------------------------------------------------------------------------

export const AUDIT = Object.freeze({
  JUNCTION_CREATED: 'JUNCTION_CREATED',

  VEHICLE_ARRIVED: 'VEHICLE_ARRIVED',
  VEHICLE_CLEARED: 'VEHICLE_CLEARED',
  DUPLICATE_EVENT_IGNORED: 'DUPLICATE_EVENT_IGNORED',
  OUT_OF_ORDER_IGNORED: 'OUT_OF_ORDER_IGNORED',
  UNKNOWN_VEHICLE_CLEAR_IGNORED: 'UNKNOWN_VEHICLE_CLEAR_IGNORED',

  PHASE_TRANSITION_STARTED: 'PHASE_TRANSITION_STARTED',
  PHASE_TRANSITION_CONFIRMED: 'PHASE_TRANSITION_CONFIRMED',

  EMERGENCY_PREEMPTION_STARTED: 'EMERGENCY_PREEMPTION_STARTED',
  EMERGENCY_CLEARED: 'EMERGENCY_CLEARED',

  MANUAL_OVERRIDE_ENGAGED: 'MANUAL_OVERRIDE_ENGAGED',
  MANUAL_OVERRIDE_RELEASED: 'MANUAL_OVERRIDE_RELEASED',
  MANUAL_IDLE_EXPIRED: 'MANUAL_IDLE_EXPIRED',
  MANUAL_HARD_EXPIRED: 'MANUAL_HARD_EXPIRED',
  COMMAND_SUPERSEDED: 'COMMAND_SUPERSEDED',
  COMMAND_REJECTED: 'COMMAND_REJECTED',

  CONTROLLER_ACK_RECEIVED: 'CONTROLLER_ACK_RECEIVED',
  CONTROLLER_NACK_RECEIVED: 'CONTROLLER_NACK_RECEIVED',
  CONTROLLER_TIMEOUT: 'CONTROLLER_TIMEOUT',
  STALE_ACK_REJECTED: 'STALE_ACK_REJECTED',

  ENTERED_DEGRADED: 'ENTERED_DEGRADED',
  RECOVERED_BY_OPERATOR: 'RECOVERED_BY_OPERATOR',
  RECOVERED_FROM_RESTART: 'RECOVERED_FROM_RESTART',
});

// ---------------------------------------------------------------------------
// Command lifecycle (mirrors the `commands` table)
// ---------------------------------------------------------------------------

export const COMMAND_STATUS = Object.freeze({
  PENDING: 'PENDING',
  ACKED: 'ACKED',
  NACKED: 'NACKED',
  TIMED_OUT: 'TIMED_OUT',
  /** An ACK arrived after the command had already timed out. */
  STALE: 'STALE',
  /** Replaced by a newer operator command before it was ever sent. */
  SUPERSEDED: 'SUPERSEDED',
});

// ---------------------------------------------------------------------------
// Default junction configuration
// ---------------------------------------------------------------------------

/**
 * Note what is NOT here: the string "Junction A", and any assumption that a
 * junction has exactly four approaches called NORTH/SOUTH/EAST/WEST.  A
 * junction's phases live in its own `config` row, so Junctions B–D can have a
 * different geometry without touching the engine.
 *
 * `phases` doubles as the conflict matrix: two directions may be green
 * together if and only if they appear in the same phase.
 */
export const DEFAULT_CONFIG = Object.freeze({
  phases: [
    { id: 'NS', directions: ['NORTH', 'SOUTH'] },
    { id: 'EW', directions: ['EAST', 'WEST'] },
  ],

  /** Safety Invariant #2 timings. */
  yellowMs: 5000,
  allRedMs: 2000,

  /** Scheduler bounds. */
  minGreenMs: 8000,
  maxGreenMs: 45000,

  /** Scoring weights — documented in README "Scheduling & State Machine". */
  weights: { queue: 1.0, priority: 10.0, wait: 0.5, starvation: 2.0 },
  starvationThresholdMs: 60000,

  /** Manual override is a lease with two independent bounds. */
  manualIdleMs: 30000,
  manualHardMs: 120000,

  /**
   * How long the controller has to ACK before we fail safe.
   *
   * This budget is NOT just the controller's round trip. The clock starts
   * when the engine decides, and the command only reaches the controller
   * after the turn has been committed — so it has to cover
   *
   *     persist the turn  +  send  +  controller reply  +  persist the ACK
   *
   * With a co-located database those writes are single-digit milliseconds and
   * 2–3s is a sensible production value. Against a remote managed Postgres
   * (this project points at Supabase in ap-northeast-1) each turn costs the
   * best part of a second, and a 3s budget was being consumed by our own
   * persistence before the simulated PLC had even been asked — the junction
   * then failed safe on a controller that had answered in 120 ms.
   *
   * 8s is chosen to sit comfortably above observed round trips. It is a plain
   * constant here — reading an environment variable would make this module
   * depend on the runtime, and the whole point of src/domain is that it does
   * not. The deployment override (CONTROLLER_ACK_TIMEOUT_MS) is applied in
   * models/junctionRepo.js, and a junction can also carry its own
   * `ackTimeoutMs` in its stored config.
   */
  ackTimeoutMs: 8000,
});
