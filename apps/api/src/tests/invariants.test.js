/**
 * Safety Invariants #1 and #2 — the two rules the assessment calls
 * non-negotiable.  These run with no HTTP server and no database.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { Junction } from './helpers.js';
import {
  assertNoConflictingGreens,
  assertClearanceSequence,
  signalsFor,
  InvariantViolation,
} from '../domain/invariants.js';
import { DEFAULT_CONFIG, PHASE_STATE, MODE, AUDIT } from '../domain/types.js';

describe('Invariant #1 — no conflicting greens', () => {
  test('rejects a signal set with greens from two different phases', () => {
    assert.throws(
      () =>
        assertNoConflictingGreens(DEFAULT_CONFIG, {
          NORTH: 'GREEN',
          SOUTH: 'GREEN',
          EAST: 'GREEN',
          WEST: 'RED',
        }),
      InvariantViolation,
    );
  });

  test('allows greens that belong to the same phase', () => {
    assert.doesNotThrow(() =>
      assertNoConflictingGreens(DEFAULT_CONFIG, {
        NORTH: 'GREEN',
        SOUTH: 'GREEN',
        EAST: 'RED',
        WEST: 'RED',
      }),
    );
  });

  test('signalsFor can only ever produce one phase worth of green', () => {
    for (const phase of DEFAULT_CONFIG.phases) {
      const signals = signalsFor(DEFAULT_CONFIG, phase.id, PHASE_STATE.GREEN);
      assert.doesNotThrow(() => assertNoConflictingGreens(DEFAULT_CONFIG, signals));
      const greens = Object.entries(signals).filter(([, s]) => s === 'GREEN').map(([d]) => d);
      assert.deepEqual(greens.sort(), [...phase.directions].sort());
    }
  });

  test('holds for a non-default junction geometry (nothing is hardcoded)', () => {
    const config = {
      ...DEFAULT_CONFIG,
      phases: [
        { id: 'MAIN', directions: ['GATE_IN', 'GATE_OUT'] },
        { id: 'DOCK', directions: ['DOCK_A'] },
        { id: 'YARD', directions: ['YARD_1', 'YARD_2'] },
      ],
    };
    assert.throws(
      () => assertNoConflictingGreens(config, { GATE_IN: 'GREEN', DOCK_A: 'GREEN' }),
      InvariantViolation,
    );
    assert.doesNotThrow(() =>
      assertNoConflictingGreens(config, { YARD_1: 'GREEN', YARD_2: 'GREEN', DOCK_A: 'RED' }),
    );
  });

  test('a full automatic run never asserts two conflicting greens', () => {
    const j = new Junction();
    // Hammer both phases with traffic and run a long while.
    for (let i = 0; i < 30; i++) {
      j.arrive(i % 2 === 0 ? 'NORTH' : 'EAST', 'TRUCK');
      j.settle();
      j.advance(3000);
      j.tick();
      // Check the *commanded* signals at every step, not just at the end.
      assert.doesNotThrow(() => assertNoConflictingGreens(j.state.config, j.state.desiredSignals));
      assert.doesNotThrow(() => assertNoConflictingGreens(j.state.config, j.state.actualSignals));
    }
  });
});

describe('Invariant #2 — mandatory clearance sequence', () => {
  test('GREEN -> GREEN is rejected outright', () => {
    assert.throws(
      () => assertClearanceSequence(PHASE_STATE.GREEN, PHASE_STATE.GREEN, { fromPhaseId: 'NS', toPhaseId: 'EW' }),
      /GREEN -> GREEN transition is forbidden/,
    );
  });

  test('GREEN -> ALL_RED skips the yellow and is rejected', () => {
    assert.throws(
      () => assertClearanceSequence(PHASE_STATE.GREEN, PHASE_STATE.ALL_RED),
      InvariantViolation,
    );
  });

  test('YELLOW must stay on the phase that holds green', () => {
    assert.throws(
      () => assertClearanceSequence(PHASE_STATE.GREEN, PHASE_STATE.YELLOW, { fromPhaseId: 'NS', toPhaseId: 'EW' }),
      /YELLOW must be shown on the phase that currently holds GREEN/,
    );
  });

  test('the legal edges are accepted', () => {
    assert.doesNotThrow(() =>
      assertClearanceSequence(PHASE_STATE.GREEN, PHASE_STATE.YELLOW, { fromPhaseId: 'NS', toPhaseId: 'NS' }),
    );
    assert.doesNotThrow(() => assertClearanceSequence(PHASE_STATE.YELLOW, PHASE_STATE.ALL_RED));
    assert.doesNotThrow(() => assertClearanceSequence(PHASE_STATE.ALL_RED, PHASE_STATE.GREEN));
  });

  test('switching phases walks GREEN -> YELLOW -> ALL_RED -> GREEN in order', () => {
    const j = new Junction();
    j.forceGreen('NS');
    assert.equal(j.state.phaseState, PHASE_STATE.GREEN);
    assert.equal(j.state.activePhaseId, 'NS');

    // Give the other phase overwhelming demand and let minGreen elapse.
    j.arrive('EAST', 'TRUCK');
    j.arrive('EAST', 'TRUCK');
    j.arrive('EAST', 'TRUCK');
    j.advance(j.state.config.minGreenMs + 1);
    j.tick();

    const seen = [];
    for (let i = 0; i < 12 && j.state.activePhaseId !== 'EW'; i++) {
      if (j.pending) {
        seen.push(j.state.pendingPhaseState);
        j.ack();
      } else if (j.state.phaseDeadlineAt != null) {
        j.now = Math.max(j.now, j.state.phaseDeadlineAt);
        j.tick();
      } else break;
    }

    assert.deepEqual(seen, ['YELLOW', 'ALL_RED', 'GREEN']);
    assert.equal(j.state.activePhaseId, 'EW');
  });

  test('yellow lasts 5s and all-red 2s, measured from the controller ACK', () => {
    const j = new Junction();
    j.forceGreen('NS');
    j.arrive('EAST', 'TRUCK');
    j.advance(j.state.config.minGreenMs + 1);
    j.tick();

    // YELLOW command issued; ACK it and check the dwell time.
    assert.equal(j.state.pendingPhaseState, 'YELLOW');
    const ackAt = j.now;
    j.ack();
    assert.equal(j.state.phaseDeadlineAt - ackAt, 5000);

    j.now = j.state.phaseDeadlineAt;
    j.tick();
    assert.equal(j.state.pendingPhaseState, 'ALL_RED');
    const redAckAt = j.now;
    j.ack();
    assert.equal(j.state.phaseDeadlineAt - redAckAt, 2000);
  });
});

describe('Invariant #3 — clients submit intents, never raw signal states', () => {
  test('the engine exposes no event that writes signals directly', () => {
    const j = new Junction();
    const before = { ...j.state.desiredSignals };
    // A made-up "set the lights" event is simply unknown to the reducer.
    const out = j.send('SET_SIGNALS', { signals: { NORTH: 'GREEN', EAST: 'GREEN' } });
    assert.match(out.result.error ?? '', /Unknown event type/);
    assert.deepEqual(j.state.desiredSignals, before);
  });
});
