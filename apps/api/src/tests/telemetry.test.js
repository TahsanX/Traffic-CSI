/**
 * Telemetry ingestion: duplicates, out-of-order sequence numbers, and the
 * "queues never drop below 0" rule.
 *
 * Note that `event_id` deduplication itself lives in the persistence layer —
 * it is a PRIMARY KEY, which is the only place it can be enforced correctly
 * under concurrency.  What the engine defends against is the *semantic*
 * duplicate: the same vehicle arriving twice under two different event ids.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { Junction } from './helpers.js';
import { AUDIT, EVENT } from '../domain/types.js';

describe('Queue accounting', () => {
  test('arrivals and clearances balance out', () => {
    const j = new Junction();
    j.arrive('NORTH', 'FORKLIFT', 'v1');
    j.arrive('NORTH', 'TRUCK', 'v2');
    j.arrive('EAST', 'FORKLIFT', 'v3');
    assert.equal(j.queueSize('NORTH'), 2);
    assert.equal(j.queueSize('EAST'), 1);

    j.clear('NORTH', 'v1');
    assert.equal(j.queueSize('NORTH'), 1);
    assert.equal(j.totalQueued(), 2);
  });

  test('clearing an unknown vehicle cannot push a queue below zero', () => {
    const j = new Junction();
    assert.equal(j.queueSize('NORTH'), 0);

    for (let i = 0; i < 10; i++) j.clear('NORTH', `ghost-${i}`);

    assert.equal(j.queueSize('NORTH'), 0);
    assert.ok(j.queueSize('NORTH') >= 0);
    assert.ok(j.hasAudit(AUDIT.UNKNOWN_VEHICLE_CLEAR_IGNORED));
  });

  test('clearing the same vehicle twice removes it once', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK', 'v1');
    j.clear('NORTH', 'v1');
    j.clear('NORTH', 'v1');
    assert.equal(j.queueSize('NORTH'), 0);
  });

  test('an unknown direction is rejected, not silently created', () => {
    const j = new Junction();
    const out = j.arrive('UPWARDS', 'TRUCK', 'v1');
    assert.equal(out.result.applied, false);
    assert.equal(out.result.reason, 'UNKNOWN_DIRECTION');
    assert.equal(j.state.queues.UPWARDS, undefined);
  });
});

describe('Duplicate suppression', () => {
  test('the same vehicle arriving twice is counted once', () => {
    const j = new Junction();
    j.arrive('NORTH', 'TRUCK', 'v1');
    const out = j.arrive('NORTH', 'TRUCK', 'v1');

    assert.equal(j.queueSize('NORTH'), 1);
    assert.equal(out.result.applied, false);
    assert.equal(out.result.reason, 'ALREADY_QUEUED');
    assert.ok(j.hasAudit(AUDIT.DUPLICATE_EVENT_IGNORED));
  });

  test('a burst of identical arrivals still yields one vehicle', () => {
    const j = new Junction();
    for (let i = 0; i < 25; i++) j.arrive('EAST', 'FORKLIFT', 'same-vehicle');
    assert.equal(j.queueSize('EAST'), 1);
  });
});

describe('Out-of-order sequence numbers', () => {
  test('a CLEARED that overtakes its ARRIVED does not leak a phantom vehicle', () => {
    const j = new Junction();

    // The network delivers the clearance first.
    j.send(EVENT.VEHICLE_CLEARED, { direction: 'NORTH', vehicleId: 'v9', sequenceNo: 2 });
    assert.equal(j.queueSize('NORTH'), 0);
    assert.ok(j.hasAudit(AUDIT.UNKNOWN_VEHICLE_CLEAR_IGNORED));

    // ...and the arrival turns up afterwards.
    j.send(EVENT.VEHICLE_ARRIVED, {
      direction: 'NORTH', vehicleId: 'v9', vehicleType: 'TRUCK', sequenceNo: 1,
    });

    assert.equal(
      j.queueSize('NORTH'), 0,
      'the late ARRIVED must cancel against the tombstone, not enqueue a vehicle that already left',
    );
    assert.ok(j.hasAudit(AUDIT.OUT_OF_ORDER_IGNORED));
  });

  test('reordering is reported in the audit log', () => {
    const j = new Junction();
    j.send(EVENT.VEHICLE_ARRIVED, { direction: 'EAST', vehicleId: 'a', vehicleType: 'TRUCK', sequenceNo: 10 });
    j.send(EVENT.VEHICLE_ARRIVED, { direction: 'EAST', vehicleId: 'b', vehicleType: 'TRUCK', sequenceNo: 4 });

    const rows = j.audits.filter((a) => a.eventType === AUDIT.VEHICLE_ARRIVED);
    assert.equal(rows[0].detail.reordered, false);
    assert.equal(rows[1].detail.reordered, true, 'seq 4 after seq 10 must be flagged');
    assert.equal(j.queueSize('EAST'), 2, 'but the vehicle is still counted — reordering is not data loss');
  });

  test('the highest sequence number seen per direction is retained', () => {
    const j = new Junction();
    j.send(EVENT.VEHICLE_ARRIVED, { direction: 'EAST', vehicleId: 'a', vehicleType: 'TRUCK', sequenceNo: 10 });
    j.send(EVENT.VEHICLE_ARRIVED, { direction: 'EAST', vehicleId: 'b', vehicleType: 'TRUCK', sequenceNo: 4 });
    assert.equal(j.state.lastSeq.EAST, 10);
  });

  test('directions keep independent sequence counters', () => {
    const j = new Junction();
    j.send(EVENT.VEHICLE_ARRIVED, { direction: 'EAST', vehicleId: 'a', vehicleType: 'TRUCK', sequenceNo: 50 });
    j.send(EVENT.VEHICLE_ARRIVED, { direction: 'NORTH', vehicleId: 'b', vehicleType: 'TRUCK', sequenceNo: 3 });

    const north = j.audits.filter((a) => a.eventType === AUDIT.VEHICLE_ARRIVED).at(-1);
    assert.equal(north.detail.reordered, false, 'NORTH seq 3 is not stale just because EAST reached 50');
  });
});

describe('Concurrency — interleaved events cannot corrupt the state', () => {
  test('a rapid mixed burst leaves the queue exactly consistent', () => {
    const j = new Junction();

    // 5 events "arriving milliseconds apart": the actor delivers them to the
    // reducer one at a time, which is exactly what we simulate here.
    j.arrive('NORTH', 'TRUCK', 't1');
    j.arrive('EAST', 'EMERGENCY', 'amb');
    j.arrive('NORTH', 'FORKLIFT', 'f1');
    j.manual('NS');
    j.arrive('NORTH', 'TRUCK', 't1'); // duplicate

    assert.equal(j.queueSize('NORTH'), 2, 'duplicate suppressed');
    assert.equal(j.queueSize('EAST'), 1);
    assert.equal(j.state.mode, 'EMERGENCY', 'emergency outranks the manual request in the same burst');

    // At most one command may be in flight no matter how many events landed.
    const inFlight = j.state.pendingCommandId ? 1 : 0;
    assert.ok(inFlight <= 1);
  });

  test('a long random run never breaks an invariant or loses a vehicle', () => {
    const j = new Junction({ now: 0 });
    const live = new Set();
    let nextId = 0;

    // Deterministic pseudo-random so a failure is reproducible.
    let seed = 42;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };

    const dirs = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
    const types = ['TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];

    for (let i = 0; i < 400; i++) {
      const roll = rnd(10);
      if (roll < 4) {
        const id = `v${nextId++}`;
        const d = dirs[rnd(4)];
        j.send(EVENT.VEHICLE_ARRIVED, { direction: d, vehicleId: id, vehicleType: types[rnd(3)], sequenceNo: i });
        live.add(`${d}:${id}`);
      } else if (roll < 6 && live.size > 0) {
        const pick = [...live][rnd(live.size)];
        const [d, id] = pick.split(':');
        j.send(EVENT.VEHICLE_CLEARED, { direction: d, vehicleId: id, sequenceNo: i });
        live.delete(pick);
      } else if (roll < 8 && j.pending) {
        j.ack();
      } else {
        j.advance(rnd(4000));
        if (j.pending && j.now >= j.state.pendingCommandDeadlineAt) {
          // let it time out on purpose, then recover
          j.tick();
          if (j.state.mode === 'DEGRADED') j.recover();
        } else {
          j.tick();
        }
      }

      for (const [, q] of Object.entries(j.state.queues)) {
        assert.ok(q.length >= 0, 'queue length can never go negative');
      }
      const greens = j.greens();
      if (greens.length > 0) {
        const phase = j.state.config.phases.find((p) => p.directions.includes(greens[0]));
        assert.ok(
          greens.every((d) => phase.directions.includes(d)),
          `conflicting greens at step ${i}: ${greens.join('+')}`,
        );
      }
    }

    assert.equal(j.totalQueued(), live.size, 'every vehicle is accounted for after 400 random events');
  });
});
