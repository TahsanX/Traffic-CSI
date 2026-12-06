/**
 * Invariant #4 (desired vs actual), the controller lifecycle, DEGRADED and
 * crash recovery.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { Junction } from './helpers.js';
import { reduce, recoverFromPersistedState } from '../domain/stateMachine.js';
import { MODE, AUDIT, PHASE_STATE, EVENT, CONTROLLER_STATUS } from '../domain/types.js';
import { hasDiverged } from '../domain/invariants.js';

describe('Invariant #4 — desired vs actual state', () => {
  test('issuing a command moves desired but NOT actual', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK');

    assert.equal(j.state.desiredSignals.NORTH, 'GREEN');
    assert.equal(j.state.actualSignals.NORTH, 'RED', 'actual must not move until the controller confirms');
    assert.ok(hasDiverged(j.state));
  });

  test('actual catches up only on ACK', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK');
    j.ack();

    assert.equal(j.state.actualSignals.NORTH, 'GREEN');
    assert.ok(!hasDiverged(j.state));
    assert.equal(j.state.controllerStatus, CONTROLLER_STATUS.ONLINE);
  });

  test('the phase clock starts at the ACK, not at the send', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.arrive('EAST', 'TRUCK');
    j.advance(j.state.config.minGreenMs + 1);
    j.tick();

    assert.equal(j.state.pendingPhaseState, 'YELLOW');
    // The controller takes 2s to answer — well inside the 3s ACK budget.
    j.advance(2000);
    const ackAt = j.now;
    j.ack();

    assert.equal(
      j.state.phaseDeadlineAt - ackAt,
      5000,
      'yellow must run for its full 5s from confirmation, not be shortened by the round trip',
    );
  });
});

describe('Controller failures', () => {
  test('an ACK timeout drops the junction into DEGRADED at ALL_RED', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK');
    assert.ok(j.pending);

    j.advance(j.state.config.ackTimeoutMs + 1);
    j.tick();

    assert.equal(j.state.mode, MODE.DEGRADED);
    assert.equal(j.state.phaseState, PHASE_STATE.ALL_RED);
    assert.equal(j.state.controllerStatus, CONTROLLER_STATUS.OFFLINE);
    assert.deepEqual(j.greens(), [], 'no direction may be green in DEGRADED');
    assert.ok(j.hasAudit(AUDIT.CONTROLLER_TIMEOUT));
    assert.ok(j.hasAudit(AUDIT.ENTERED_DEGRADED));
  });

  test('entering fail-safe marks the moving signals unknown, not still green', () => {
    const j = new Junction();
    j.forceGreen('NS');
    assert.equal(j.state.actualSignals.NORTH, 'GREEN');

    // Force a transition the controller will never answer.
    j.arrive('EAST', 'TRUCK');
    j.advance(j.state.config.minGreenMs + 1);
    j.tick();
    j.advance(j.state.config.ackTimeoutMs + 1);
    j.tick();

    assert.equal(j.state.mode, MODE.DEGRADED);
    assert.equal(
      j.state.actualSignals.NORTH,
      null,
      'a stale GREEN here would paint a green lamp on a junction that is in fail-safe',
    );
    assert.equal(j.state.actualSignals.EAST, 'RED', 'what was already red is still known to be red');
    assert.deepEqual(j.greens(), [], 'nothing is commanded green');
  });

  test('a NACK degrades immediately', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK');
    j.nack();

    assert.equal(j.state.mode, MODE.DEGRADED);
    assert.ok(j.hasAudit(AUDIT.CONTROLLER_NACK_RECEIVED));
  });

  test('a late ACK after a timeout is rejected with 409 and leaves the mode alone', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK');
    const orphaned = j.state.pendingCommandId;

    j.advance(j.state.config.ackTimeoutMs + 1);
    j.tick();
    assert.equal(j.state.mode, MODE.DEGRADED);

    // The controller finally answers, 5 seconds too late.
    j.advance(5000);
    const out = j.send(EVENT.CONTROLLER_ACK, { commandId: orphaned });

    assert.equal(out.result.accepted, false);
    assert.equal(out.result.code, 'STALE_ACK');
    assert.equal(out.result.status, 409);
    assert.ok(j.hasAudit(AUDIT.STALE_ACK_REJECTED));
    assert.equal(j.state.mode, MODE.DEGRADED, 'a stale ACK must not resurrect the junction');
    assert.deepEqual(j.greens(), []);
  });

  test('an ACK for a command that was never issued is rejected', () => {
    const j = new Junction();
    const out = j.send(EVENT.CONTROLLER_ACK, { commandId: 'made-up-id' });
    assert.equal(out.result.code, 'STALE_ACK');
  });

  /**
   * Regression test for a bug that only showed up against a live server: the
   * service built its engine event as `{ ...event, now, commandId }`, so the
   * freshly minted id overwrote the one the ACK was quoting. Every ACK was
   * then rejected as stale, nothing was ever confirmed, and every junction
   * eventually fell into DEGRADED on a controller that was answering in
   * 120 ms. The domain tests missed it because they call reduce() directly
   * with the right id already in place.
   */
  test('an ACK quoting the in-flight command is accepted, whatever else the turn carries', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK');
    const inFlight = j.state.pendingCommandId;
    assert.ok(inFlight);

    // A fresh nextCommandId rides along on the same turn, exactly as the
    // service supplies one for every dispatch.
    const out = j.send(EVENT.CONTROLLER_ACK, { commandId: inFlight, nextCommandId: 'brand-new-id' });

    assert.equal(out.result.accepted, true, 'the ACK must not be mistaken for a stale one');
    assert.equal(j.state.actualSignals.NORTH, 'GREEN');
    assert.equal(j.state.pendingCommandId, null);
  });

  test('a command issued on the same turn as an ACK gets its own id', () => {
    const j = new Junction();
    j.forceGreen('NS');

    // Drive a phase change so an ACK confirms one command and immediately
    // triggers the next.
    j.arrive('EAST', 'TRUCK');
    j.advance(j.state.config.minGreenMs + 1);
    j.tick();

    const yellowId = j.state.pendingCommandId;
    j.send(EVENT.CONTROLLER_ACK, { commandId: yellowId, nextCommandId: 'fresh-1' });
    j.now = j.state.phaseDeadlineAt;
    j.tick();

    const allRedId = j.state.pendingCommandId;
    assert.ok(allRedId);
    assert.notEqual(allRedId, yellowId, 'a new command must never reuse the id of the one it follows');

    const ids = j.commands.map((c) => c.commandId);
    assert.equal(new Set(ids).size, ids.length, 'every issued command id must be unique');
  });

  test('an offline controller does not produce a retry storm', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK');

    const commandsBefore = j.commands.length;
    // Fail the first command, then keep ticking for a long time.
    j.advance(j.state.config.ackTimeoutMs + 1);
    j.tick();
    const afterDegrade = j.commands.length;

    for (let i = 0; i < 20; i++) {
      j.advance(5000);
      j.tick();
    }

    assert.equal(
      j.commands.length,
      afterDegrade,
      'once DEGRADED, no further commands may be issued no matter how long we wait',
    );
    assert.ok(afterDegrade > commandsBefore, 'exactly one fail-safe ALL_RED command was sent');
  });

  test('DEGRADED keeps ingesting telemetry but issues no green', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK');
    j.advance(j.state.config.ackTimeoutMs + 1);
    j.tick();
    assert.equal(j.state.mode, MODE.DEGRADED);

    j.arrive('EAST', 'TRUCK');
    j.arrive('EAST', 'FORKLIFT');

    assert.equal(j.queueSize('EAST'), 2, 'the data plane keeps running');
    assert.deepEqual(j.greens(), [], 'the control plane stays frozen');
    assert.equal(j.state.mode, MODE.DEGRADED);
  });

  test('even an emergency cannot get a green out of DEGRADED', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK');
    j.advance(j.state.config.ackTimeoutMs + 1);
    j.tick();

    j.arrive('EAST', 'EMERGENCY', 'amb-1');
    assert.equal(j.state.mode, MODE.DEGRADED, 'DEGRADED outranks emergency: we cannot trust the controller');
    assert.deepEqual(j.greens(), []);
    assert.equal(j.queueSize('EAST'), 1, 'the vehicle is still queued, not dropped');

    // ...and it is served first the moment an operator recovers the junction.
    j.recover();
    assert.equal(j.state.mode, MODE.EMERGENCY);
    j.settle({ stopAt: 'GREEN' });
    assert.equal(j.state.activePhaseId, 'EW');
  });

  test('RECOVER returns to AUTOMATIC through a full ALL_RED clearance', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK');
    j.advance(j.state.config.ackTimeoutMs + 1);
    j.tick();

    j.recover();
    assert.equal(j.state.mode, MODE.AUTOMATIC);
    assert.equal(j.state.phaseState, PHASE_STATE.ALL_RED);
    assert.ok(j.hasAudit(AUDIT.RECOVERED_BY_OPERATOR));
    assert.equal(j.state.phaseDeadlineAt - j.now, 2000, 'recovery serves a full all-red before any green');

    j.settle();
    assert.equal(j.state.phaseState, PHASE_STATE.GREEN, 'normal scheduling resumes with the queue it kept');
  });

  test('RECOVER is refused when the junction is not DEGRADED', () => {
    const j = new Junction();
    const out = j.recover();
    assert.equal(out.result.accepted, false);
    assert.equal(out.result.code, 'NOT_DEGRADED');
  });
});

describe('Liveness — an idle junction must settle', () => {
  /**
   * Regression test for a spin discovered only by running the stack against a
   * real database: when evaluate() decided there was nothing to do, it left
   * `phaseDeadlineAt` sitting in the past. nextWakeupAt then scheduled a timer
   * for a moment already gone, which fired immediately, changed nothing, and
   * rescheduled itself. The junction never settled, and since every turn is a
   * database transaction it hammered Postgres rather than merely the CPU.
   *
   * The domain tests missed it because the test driver's settle() has a
   * no-progress break; only the live run showed the tick counter climbing on
   * a junction with no vehicles at all.
   */
  const assertSettles = (j, label) => {
    for (let i = 0; i < 25; i++) {
      if (j.state.phaseDeadlineAt == null) break;
      j.now = Math.max(j.now, j.state.phaseDeadlineAt);
      j.tick();
      if (j.pending) j.ack();
    }
    assert.equal(
      j.state.phaseDeadlineAt,
      null,
      `${label}: a spent deadline was left set, so the timer registry would spin`,
    );
  };

  test('an empty junction stops asking to be woken up', () => {
    const j = new Junction();
    j.tick();
    assertSettles(j, 'empty AUTOMATIC junction');
  });

  test('a junction resting on green with no other demand settles', () => {
    const j = new Junction();
    j.forceGreen('NS');
    assertSettles(j, 'green with no competing demand');
  });

  test('a junction held in MANUAL settles between lease deadlines', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.manual('NS');
    if (j.pending) j.ack();

    for (let i = 0; i < 25; i++) {
      const wake = j.state.phaseDeadlineAt;
      if (wake == null) break;
      j.now = Math.max(j.now, wake);
      j.tick();
      if (j.pending) j.ack();
    }
    assert.equal(j.state.phaseDeadlineAt, null, 'MANUAL left a spent phase deadline set');
  });

  test('a recovered junction settles instead of ticking forever', () => {
    const j = new Junction();
    const recovered = recoverFromPersistedState(structuredClone(j.state), j.now);
    const j2 = new Junction();
    j2.state = recovered.state;
    j2.now = j.now;

    // This is exactly the live scenario: boot, recover, no traffic at all.
    assertSettles(j2, 'freshly recovered junction');
  });

  test('a deadline in the future is NOT cleared', () => {
    const j = new Junction();
    j.forceGreen('NS');
    assert.ok(j.state.phaseDeadlineAt > j.now, 'minGreen is still pending and must stay scheduled');
  });
});

describe('Crash recovery', () => {
  test('killed mid-transition with a command in flight -> DEGRADED', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.arrive('EAST', 'TRUCK');
    j.advance(j.state.config.minGreenMs + 1);
    j.tick();
    assert.ok(j.state.pendingCommandId, 'a YELLOW command is in flight');

    // Simulate: the process dies here and this row is what the DB holds.
    const persisted = structuredClone(j.state);
    const recovered = recoverFromPersistedState(persisted, j.now + 60_000);

    assert.equal(recovered.state.mode, MODE.DEGRADED);
    assert.equal(recovered.state.phaseState, PHASE_STATE.ALL_RED);
    assert.equal(recovered.state.pendingCommandId, null);
    const a = recovered.effects.find((e) => e.eventType === AUDIT.RECOVERED_FROM_RESTART);
    assert.equal(a.detail.outcome, 'DEGRADED');
    assert.equal(a.detail.orphanedCommandId, persisted.pendingCommandId);
  });

  test('killed while resting on green -> ALL_RED then AUTOMATIC, queues intact', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.arrive('NORTH', 'FORKLIFT');
    j.arrive('EAST', 'TRUCK');
    if (j.pending) j.ack();
    assert.equal(j.state.pendingCommandId, null);

    const persisted = structuredClone(j.state);
    const queuedBefore = Object.values(persisted.queues).reduce((n, q) => n + q.length, 0);

    const recovered = recoverFromPersistedState(persisted, j.now + 60_000);

    assert.equal(recovered.state.mode, MODE.AUTOMATIC);
    assert.equal(recovered.state.phaseState, PHASE_STATE.ALL_RED, 'never resume a remembered GREEN');
    assert.equal(recovered.state.activePhaseId, null);
    assert.deepEqual(
      Object.values(recovered.state.queues).reduce((n, q) => n + q.length, 0),
      queuedBefore,
      'queues survive the restart',
    );
    const a = recovered.effects.find((e) => e.eventType === AUDIT.RECOVERED_FROM_RESTART);
    assert.equal(a.detail.outcome, 'AUTOMATIC');
  });

  test('a manual lease does not survive a restart', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.manual('NS');
    if (j.pending) j.ack();

    const recovered = recoverFromPersistedState(structuredClone(j.state), j.now + 1000);
    assert.notEqual(recovered.state.mode, MODE.MANUAL);
    assert.equal(recovered.state.manualIdleExpiresAt, null);
  });

  test('the recovered junction runs normally afterwards', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.arrive('EAST', 'TRUCK');
    if (j.pending) j.ack();

    const recovered = recoverFromPersistedState(structuredClone(j.state), j.now + 1000);

    const j2 = new Junction();
    j2.state = recovered.state;
    j2.now = j.now + 1000;
    j2.settle({ stopAt: 'GREEN' });

    assert.equal(j2.state.phaseState, PHASE_STATE.GREEN);
    assert.equal(j2.state.mode, MODE.AUTOMATIC);
    assert.ok(j2.state.activePhaseId, 'a phase holds green again');
  });
});
