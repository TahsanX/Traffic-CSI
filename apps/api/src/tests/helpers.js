/**
 * Test driver for the domain engine.
 *
 * Note what is absent: no HTTP server, no database, no Redis, no timers, no
 * `await`.  Time is a number we control and command ids are deterministic, so
 * every scenario below is reproducible and runs in microseconds.  That is the
 * whole point of keeping src/domain pure.
 */

import { createInitialState, reduce } from '../domain/stateMachine.js';
import { EVENT, EFFECT } from '../domain/types.js';

export class Junction {
  constructor({ now = 1_000_000, config = {}, junctionId = 'TEST', name = 'Test Junction' } = {}) {
    this.now = now;
    this.seq = 0;
    this.commandSeq = 0;
    this.state = createInitialState({ junctionId, name, config, now });
    this.effects = [];
    this.audits = [];
    this.commands = [];
  }

  /** Advance the virtual clock without delivering an event. */
  advance(ms) {
    this.now += ms;
    return this;
  }

  /**
   * Deliver one event to the reducer and collect its effects.
   *
   * `nextCommandId` is always a fresh id, and is kept separate from any
   * `commandId` the payload carries — an ACK quotes an existing command, and
   * the id of the command it unblocks must not be the same value.
   */
  send(type, payload = {}) {
    const nextCommandId = `cmd-${++this.commandSeq}`;
    const out = reduce(this.state, { type, now: this.now, nextCommandId, ...payload });

    this.state = out.state;
    this.lastResult = out.result;
    this.effects = out.effects;

    for (const e of out.effects) {
      if (e.type === EFFECT.AUDIT) this.audits.push({ ...e, at: this.now });
      if (e.type === EFFECT.SEND_COMMAND) this.commands.push({ ...e, at: this.now });
    }
    return out;
  }

  /** The command the engine is currently waiting on, if any. */
  get pending() {
    return this.state.pendingCommandId;
  }

  /** Confirm the in-flight command, as a healthy controller would. */
  ack() {
    if (!this.state.pendingCommandId) throw new Error('ack() called with no command in flight');
    return this.send(EVENT.CONTROLLER_ACK, { commandId: this.state.pendingCommandId });
  }

  nack() {
    if (!this.state.pendingCommandId) throw new Error('nack() called with no command in flight');
    return this.send(EVENT.CONTROLLER_NACK, { commandId: this.state.pendingCommandId });
  }

  tick(ms = 0) {
    if (ms) this.advance(ms);
    return this.send(EVENT.TICK);
  }

  /**
   * Drive the junction forward the way a healthy system behaves: whenever a
   * command is in flight, ACK it; whenever a deadline is due, tick.
   * Bounded so a bug cannot hang the test run.
   */
  /**
   * Drive the junction to a steady state the way a healthy system behaves:
   * ACK whatever is in flight, then advance to the next deadline.
   *
   * `stopAt` lets a test stop the moment the junction reaches a given
   * phaseState, so it can inspect the middle of a clearance sequence.
   */
  settle({ maxSteps = 40, stopAt = null } = {}) {
    for (let i = 0; i < maxSteps; i++) {
      if (stopAt && this.state.phaseState === stopAt && !this.state.pendingCommandId) break;

      if (this.state.pendingCommandId) {
        this.ack();
        continue;
      }

      const wake = this.state.phaseDeadlineAt;
      if (wake == null) break; // genuinely idle

      const before = this.state.version;
      this.now = Math.max(this.now, wake);
      this.tick();

      // No command issued and no deadline moved: the junction is at rest and
      // further ticks cannot change anything.
      if (
        !this.state.pendingCommandId &&
        this.state.phaseDeadlineAt === wake &&
        this.state.version === before + 1
      ) {
        break;
      }
    }
    return this;
  }

  arrive(direction, vehicleType = 'FORKLIFT', vehicleId = null) {
    return this.send(EVENT.VEHICLE_ARRIVED, {
      direction,
      vehicleType,
      vehicleId: vehicleId ?? `v${++this.seq}`,
      sequenceNo: this.seq,
    });
  }

  clear(direction, vehicleId, sequenceNo = null) {
    return this.send(EVENT.VEHICLE_CLEARED, {
      direction,
      vehicleId,
      sequenceNo: sequenceNo ?? ++this.seq,
    });
  }

  manual(phaseId) {
    return this.send(EVENT.MANUAL_GREEN_REQUEST, { phaseId });
  }

  auto() {
    return this.send(EVENT.RETURN_TO_AUTOMATIC);
  }

  recover() {
    return this.send(EVENT.RECOVER);
  }

  /**
   * Put the junction into a confirmed GREEN on `phaseId` and stop there —
   * the clock is left at the moment green was confirmed, so `minGreenMs` has
   * not yet elapsed and the test controls what happens next.
   */
  forceGreen(phaseId, { vehicleType = 'FORKLIFT' } = {}) {
    const dir = this.state.config.phases.find((p) => p.id === phaseId).directions[0];
    this.arrive(dir, vehicleType);

    for (let i = 0; i < 20; i++) {
      if (this.state.phaseState === 'GREEN' && !this.state.pendingCommandId) break;
      if (this.state.pendingCommandId) { this.ack(); continue; }
      const wake = this.state.phaseDeadlineAt;
      if (wake == null) break;
      this.now = Math.max(this.now, wake);
      this.tick();
    }

    if (this.state.activePhaseId !== phaseId) {
      throw new Error(
        `forceGreen failed: wanted ${phaseId}, got ${this.state.activePhaseId} (${this.state.phaseState}/${this.state.mode})`,
      );
    }
    return this;
  }

  /**
   * Let `ms` of wall-clock pass the way a live system would: any command in
   * flight is ACKed first, so the controller never appears to have gone silent.
   * Use advance() directly when a test *wants* to trigger a timeout.
   */
  advanceAcked(ms) {
    if (this.state.pendingCommandId) this.ack();
    return this.advance(ms);
  }

  auditTypes() {
    return this.audits.map((a) => a.eventType);
  }

  hasAudit(eventType) {
    return this.audits.some((a) => a.eventType === eventType);
  }

  lastAudit(eventType) {
    return [...this.audits].reverse().find((a) => a.eventType === eventType) ?? null;
  }

  greens() {
    return Object.entries(this.state.desiredSignals)
      .filter(([, s]) => s === 'GREEN')
      .map(([d]) => d)
      .sort();
  }

  queueSize(direction) {
    return this.state.queues[direction]?.length ?? 0;
  }

  totalQueued() {
    return Object.values(this.state.queues).reduce((n, q) => n + q.length, 0);
  }
}

export { EVENT, EFFECT };
