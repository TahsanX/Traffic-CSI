/**
 * Per-junction serialisation.
 *
 * The concurrency strategy for this system, in one sentence: **every mutation
 * of a junction runs inside that junction's own single-threaded queue, one at
 * a time, and different junctions run in parallel.**
 *
 * Why an actor rather than locks
 * ------------------------------
 * The dangerous interleaving here is not two writers racing on one column —
 * it is a *decision* made from stale state.  Reading the junction, asking the
 * engine what to do, sending a command and writing the result is a read-
 * modify-write that spans several awaits.  A row lock held across all of that
 * would serialise the database connection for the whole round trip; a lock
 * held across only the writes would leave the decision itself racy and could
 * produce two commands for the same junction, which is exactly the conflicting
 * -green scenario the invariants exist to prevent.
 *
 * Serialising *turns* instead sidesteps the problem: while one event is being
 * handled, the next cannot even begin to read.  No lock, no retry loop, no
 * deadlock ordering to reason about.
 *
 * Second line of defence
 * ----------------------
 * This queue is in-process, so it only covers a single API instance.  The
 * `version` column on junction_state is the optimistic lock that covers the
 * multi-instance case — see models/junctionRepo.js.  The two are complementary:
 * the actor makes the common path cheap and correct, the version column makes
 * a scaled-out deployment safe rather than silently wrong.
 */

export class JunctionActor {
  constructor(junctionId) {
    this.junctionId = junctionId;
    /** Promise chain: each task is appended to the tail of the previous one. */
    this.tail = Promise.resolve();
    this.queueDepth = 0;
    this.maxObservedDepth = 0;
    this.processed = 0;
  }

  /**
   * Run `task` exclusively for this junction.
   *
   * Returns a promise that settles with the task's result.  A rejection is
   * delivered to the caller but deliberately does NOT poison the chain —
   * one bad event must not wedge the junction forever.
   */
  run(task) {
    this.queueDepth += 1;
    this.maxObservedDepth = Math.max(this.maxObservedDepth, this.queueDepth);

    const result = this.tail.then(
      () => task(),
      () => task(), // previous task failed; this one still gets its turn
    );

    // The chain swallows errors so the next task is not cancelled; the caller
    // still sees them through `result`.
    this.tail = result.then(
      () => { this.queueDepth -= 1; this.processed += 1; },
      () => { this.queueDepth -= 1; this.processed += 1; },
    );

    return result;
  }

  stats() {
    return {
      junctionId: this.junctionId,
      queueDepth: this.queueDepth,
      maxObservedDepth: this.maxObservedDepth,
      processed: this.processed,
    };
  }
}

/**
 * Registry of live actors, one per junction, created on first use.
 */
class ActorRegistry {
  constructor() {
    this.actors = new Map();
  }

  for(junctionId) {
    let actor = this.actors.get(junctionId);
    if (!actor) {
      actor = new JunctionActor(junctionId);
      this.actors.set(junctionId, actor);
    }
    return actor;
  }

  /** Serialise `task` against everything else touching this junction. */
  run(junctionId, task) {
    return this.for(junctionId).run(task);
  }

  forget(junctionId) {
    this.actors.delete(junctionId);
  }

  stats() {
    return [...this.actors.values()].map((a) => a.stats());
  }
}

export const actors = new ActorRegistry();
