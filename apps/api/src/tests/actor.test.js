/**
 * The concurrency primitive itself.
 *
 * These tests do not touch the database — they prove the property the whole
 * strategy rests on: for one junction, turns never overlap; for different
 * junctions, they do.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { JunctionActor, actors } from '../infra/actor.js';
import { TimerRegistry } from '../infra/timers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('JunctionActor', () => {
  test('turns for one junction never overlap', async () => {
    const actor = new JunctionActor('J1');
    let inside = 0;
    let maxConcurrent = 0;

    const task = async () => {
      inside += 1;
      maxConcurrent = Math.max(maxConcurrent, inside);
      await sleep(5); // an await in the middle is where a lock-free version breaks
      inside -= 1;
    };

    await Promise.all(Array.from({ length: 25 }, () => actor.run(task)));

    assert.equal(maxConcurrent, 1, 'two turns ran at the same time — the actor is not serialising');
    assert.equal(actor.processed, 25);
  });

  test('turns run in submission order', async () => {
    const actor = new JunctionActor('J1');
    const order = [];

    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        actor.run(async () => {
          // Later tasks sleep less, so out-of-order completion would show up.
          await sleep(10 - i);
          order.push(i);
        }),
      ),
    );

    assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  test('a failing turn does not wedge the junction', async () => {
    const actor = new JunctionActor('J1');
    const done = [];

    const bad = actor.run(async () => { throw new Error('boom'); });
    await assert.rejects(bad, /boom/);

    await actor.run(async () => { done.push('after'); });
    assert.deepEqual(done, ['after'], 'the queue must keep running after a failed turn');
  });

  test('the caller still sees the error', async () => {
    const actor = new JunctionActor('J1');
    await assert.rejects(actor.run(async () => { throw new Error('propagated'); }), /propagated/);
  });

  test('different junctions run in parallel', async () => {
    const started = [];
    const release = [];
    const gate = () => new Promise((r) => release.push(r));

    const a = actors.run('A', async () => { started.push('A'); await gate(); });
    const b = actors.run('B', async () => { started.push('B'); await gate(); });

    await sleep(5);
    assert.deepEqual(started.sort(), ['A', 'B'], 'B must not be blocked behind A');

    release.forEach((r) => r());
    await Promise.all([a, b]);
  });

  test('queue depth is observable (used by /api/health)', async () => {
    const actor = new JunctionActor('J1');

    // Each task gets its own gate created up front. Creating the resolver
    // inside the task would deadlock: task 2 does not start until task 1
    // resolves, so its resolver would not exist yet to be released.
    const gates = Array.from({ length: 5 }, () => {
      let release;
      const promise = new Promise((r) => { release = r; });
      return { promise, release };
    });

    const tasks = gates.map((g) => actor.run(() => g.promise));

    await sleep(5);
    assert.equal(actor.queueDepth, 5, 'depth is counted at submission, not at execution');
    assert.equal(actor.maxObservedDepth, 5);

    gates.forEach((g) => g.release());
    await Promise.all(tasks);

    assert.equal(actor.queueDepth, 0);
    assert.equal(actor.processed, 5);
  });
});

describe('TimerRegistry', () => {
  test('fires once at the scheduled moment', async () => {
    const fired = [];
    const timers = new TimerRegistry({ onFire: (id) => fired.push(id) });

    timers.schedule('J1', Date.now() + 20);
    await sleep(60);

    assert.deepEqual(fired, ['J1']);
    assert.equal(timers.pendingAt('J1'), null, 'the timer is consumed once it fires');
  });

  test('rescheduling replaces rather than accumulates', async () => {
    const fired = [];
    const timers = new TimerRegistry({ onFire: (id) => fired.push(id) });

    timers.schedule('J1', Date.now() + 10);
    timers.schedule('J1', Date.now() + 20);
    timers.schedule('J1', Date.now() + 30);

    await sleep(80);
    assert.equal(fired.length, 1, 'a junction has at most one pending timer');
  });

  test('scheduling null cancels', async () => {
    const fired = [];
    const timers = new TimerRegistry({ onFire: (id) => fired.push(id) });

    timers.schedule('J1', Date.now() + 10);
    timers.schedule('J1', null);

    await sleep(50);
    assert.deepEqual(fired, []);
  });

  test('a deadline already in the past fires asynchronously, not re-entrantly', async () => {
    const fired = [];
    const timers = new TimerRegistry({ onFire: (id) => fired.push(id) });

    timers.schedule('J1', Date.now() - 10_000);
    assert.deepEqual(fired, [], 'must not fire synchronously inside the scheduling turn');

    await sleep(20);
    assert.deepEqual(fired, ['J1']);
  });

  test('a throwing handler does not crash the registry', async () => {
    const timers = new TimerRegistry({ onFire: () => { throw new Error('handler blew up'); } });
    timers.schedule('J1', Date.now() + 5);
    await sleep(40);
    timers.schedule('J2', Date.now() + 5);
    await sleep(40);
    assert.equal(timers.fired, 2);
  });
});
