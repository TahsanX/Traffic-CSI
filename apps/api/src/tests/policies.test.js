/**
 * The three arbitration policies the assessment asks to be documented:
 * conflicting operator commands, EMERGENCY during MANUAL, and override expiry.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { Junction } from './helpers.js';
import { MODE, AUDIT, PHASE_STATE } from '../domain/types.js';
import { admitOperatorCommand } from '../domain/policies.js';

describe('Emergency preemption', () => {
  test('an emergency arrival preempts AUTOMATIC and takes its own phase green', () => {
    const j = new Junction();
    j.forceGreen('NS');
    assert.equal(j.state.mode, MODE.AUTOMATIC);

    j.arrive('EAST', 'EMERGENCY');
    assert.equal(j.state.mode, MODE.EMERGENCY);
    assert.ok(j.hasAudit(AUDIT.EMERGENCY_PREEMPTION_STARTED));

    j.settle();
    assert.equal(j.state.activePhaseId, 'EW');
    assert.equal(j.state.phaseState, PHASE_STATE.GREEN);
  });

  test('emergency does NOT skip the clearance sequence', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.arrive('EAST', 'EMERGENCY');

    const sequence = [];
    for (let i = 0; i < 12 && j.state.activePhaseId !== 'EW'; i++) {
      if (j.pending) { sequence.push(j.state.pendingPhaseState); j.ack(); }
      else if (j.state.phaseDeadlineAt != null) { j.now = Math.max(j.now, j.state.phaseDeadlineAt); j.tick(); }
      else break;
    }

    assert.deepEqual(sequence, ['YELLOW', 'ALL_RED', 'GREEN']);
  });

  test('emergency bypasses minGreen but still clears safely', () => {
    const j = new Junction();
    j.forceGreen('NS');
    // minGreen has NOT elapsed — an ordinary truck would have to wait.
    const heldMs = 0;
    assert.ok(heldMs < j.state.config.minGreenMs);

    j.arrive('EAST', 'EMERGENCY');
    // A command was issued immediately, despite minGreen.
    assert.equal(j.state.pendingPhaseState, 'YELLOW');
  });

  test('EMERGENCY during MANUAL wins, then restores MANUAL', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.manual('NS');
    assert.equal(j.state.mode, MODE.MANUAL);

    j.arrive('EAST', 'EMERGENCY', 'amb-1');
    assert.equal(j.state.mode, MODE.EMERGENCY);
    assert.equal(j.lastAudit(AUDIT.EMERGENCY_PREEMPTION_STARTED).detail.suspendedMode, MODE.MANUAL);

    j.settle();
    assert.equal(j.state.activePhaseId, 'EW');

    j.clear('EAST', 'amb-1');
    assert.equal(j.state.mode, MODE.MANUAL, 'must return to MANUAL, not AUTOMATIC');
    assert.equal(j.lastAudit(AUDIT.EMERGENCY_CLEARED).detail.restoredMode, MODE.MANUAL);
  });

  test('the manual lease clock is paused for the whole emergency', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.manual('NS');
    const idleDeadlineBefore = j.state.manualIdleExpiresAt;
    const remainingBefore = idleDeadlineBefore - j.now;

    j.arrive('EAST', 'EMERGENCY', 'amb-1');
    assert.equal(j.state.manualIdleExpiresAt, null, 'lease clock must be paused during emergency');

    // A long preemption: 40s, well past the 30s idle window.
    j.settle();
    j.advanceAcked(40_000);
    j.tick();
    assert.equal(j.state.mode, MODE.EMERGENCY, 'emergency must not be expired by the manual timer');

    j.clear('EAST', 'amb-1');
    assert.equal(j.state.mode, MODE.MANUAL);
    const remainingAfter = j.state.manualIdleExpiresAt - j.now;
    assert.equal(remainingAfter, remainingBefore, 'lease must resume with the time it had left');
  });

  test('a manual command is refused while an emergency is running', () => {
    const j = new Junction();
    j.arrive('EAST', 'EMERGENCY', 'amb-1');
    j.settle();
    assert.equal(j.state.mode, MODE.EMERGENCY);

    // The engine keeps emergency authority; policies.admitOperatorCommand is
    // what the transport layer uses to turn this into a 409.
    const verdict = admitOperatorCommand(j.state, 'MANUAL_GREEN_REQUEST');
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, 'EMERGENCY_IN_PROGRESS');
    assert.equal(verdict.status, 409);
  });

  test('two emergencies: mode holds until the last one clears', () => {
    const j = new Junction();
    j.arrive('EAST', 'EMERGENCY', 'amb-1');
    j.arrive('NORTH', 'EMERGENCY', 'amb-2');
    j.settle();
    assert.equal(j.state.mode, MODE.EMERGENCY);

    j.clear('EAST', 'amb-1');
    assert.equal(j.state.mode, MODE.EMERGENCY, 'second emergency still queued');

    j.clear('NORTH', 'amb-2');
    assert.equal(j.state.mode, MODE.AUTOMATIC);
  });
});

describe('Manual override — conflicting commands', () => {
  test('last-write-wins and the superseded target is audited', () => {
    const j = new Junction();
    j.forceGreen('NS');

    j.manual('NS');
    j.manual('EW');

    assert.equal(j.state.manualPhaseId, 'EW');
    const sup = j.lastAudit(AUDIT.COMMAND_SUPERSEDED);
    assert.ok(sup, 'a COMMAND_SUPERSEDED audit row must exist');
    assert.equal(sup.detail.supersededPhaseId, 'NS');
    assert.equal(sup.detail.newPhaseId, 'EW');
  });

  test('an in-flight clearance sequence is never cancelled by a new command', () => {
    const j = new Junction();
    j.forceGreen('NS');

    // Start a switch to EW, get as far as YELLOW.
    j.manual('EW');
    assert.equal(j.state.pendingPhaseState, 'YELLOW');
    j.ack();
    assert.equal(j.state.phaseState, 'YELLOW');

    // Operator changes their mind mid-yellow.
    j.manual('NS');
    assert.equal(j.state.phaseState, 'YELLOW', 'yellow must still be running');
    assert.equal(j.state.pendingCommandId, null, 'no second command may be issued mid-sequence');

    // The sequence completes, then lands on the NEW target.
    j.settle();
    assert.equal(j.state.activePhaseId, 'NS');
  });
});

describe('Manual override — expiry', () => {
  test('idle timeout returns the junction to AUTOMATIC after 30s of silence', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.manual('NS');

    j.advanceAcked(29_000);
    j.tick();
    assert.equal(j.state.mode, MODE.MANUAL);

    j.advanceAcked(1_500);
    j.tick();
    assert.equal(j.state.mode, MODE.AUTOMATIC);
    assert.ok(j.hasAudit(AUDIT.MANUAL_IDLE_EXPIRED));
    assert.equal(j.lastAudit(AUDIT.MANUAL_OVERRIDE_RELEASED).detail.by, 'IDLE_TIMEOUT');
  });

  test('refreshing the lease extends the idle window but NOT the hard cap', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.manual('NS');
    const hardCap = j.state.manualHardExpiresAt;

    // Keep poking it every 20s (inside the 30s idle window) for 140s — this
    // would hold the junction forever if the idle timeout were the only bound.
    for (let i = 0; i < 7; i++) {
      j.advanceAcked(20_000);
      j.tick();
      if (j.state.mode === MODE.MANUAL) j.manual('NS');
    }
    assert.ok(j.now - hardCap > 0, 'the test must actually run past the hard cap');

    assert.equal(j.state.mode, MODE.AUTOMATIC, 'the 120s hard cap must have fired');
    assert.ok(j.hasAudit(AUDIT.MANUAL_HARD_EXPIRED));
    assert.equal(j.lastAudit(AUDIT.MANUAL_OVERRIDE_RELEASED).detail.by, 'HARD_CAP');
    assert.equal(hardCap, j.audits.find((a) => a.eventType === AUDIT.MANUAL_OVERRIDE_ENGAGED).detail.hardExpiresAt);
  });

  test('explicit RETURN_TO_AUTOMATIC releases the lease immediately', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.manual('NS');
    j.auto();

    assert.equal(j.state.mode, MODE.AUTOMATIC);
    assert.equal(j.state.manualIdleExpiresAt, null);
    assert.equal(j.state.manualHardExpiresAt, null);
    assert.equal(j.lastAudit(AUDIT.MANUAL_OVERRIDE_RELEASED).detail.by, 'OPERATOR');
  });

  test('RETURN_TO_AUTOMATIC outside MANUAL is refused rather than silently ignored', () => {
    const j = new Junction();
    const out = j.auto();
    assert.equal(out.result.accepted, false);
    assert.equal(out.result.code, 'NOT_IN_MANUAL');
  });
});
