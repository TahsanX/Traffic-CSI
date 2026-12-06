/**
 * Non-blocking timer registry.
 *
 * The assessment forbids `sleep()` inside HTTP handlers, and this is how that
 * is avoided: a request handler never waits for a phase to elapse.  It records
 * *when* the junction next needs attention and returns immediately; this
 * registry delivers a TICK at that moment, which re-enters the engine through
 * the junction's actor exactly like any other event.
 *
 * One timer per junction, always replaced rather than accumulated.  The engine
 * returns a single `nextWakeupAt` for the whole junction, so there is never a
 * set of competing timers to reconcile — the latest schedule simply wins.
 *
 * Authoritative deadlines live in Postgres (phase_deadline_at,
 * pending_command_deadline_at, manual_*_expires_at).  These timers are only an
 * in-memory delivery mechanism, which is what makes crash recovery possible:
 * after a restart the deadlines are re-read from the database rather than
 * being lost with the process.
 */

export class TimerRegistry {
  constructor({ onFire, clock = Date } = {}) {
    this.onFire = onFire;
    this.clock = clock;
    this.timers = new Map(); // junctionId -> { handle, at }
    this.fired = 0;
  }

  /**
   * Ensure a TICK is delivered for `junctionId` at epoch-ms `at`.
   * Passing null cancels any pending timer.
   */
  schedule(junctionId, at) {
    this.cancel(junctionId);
    if (at == null) return;

    // Never negative; a deadline already in the past fires on the next tick of
    // the event loop rather than synchronously, so we cannot recurse inside
    // the actor turn that scheduled it.
    const delay = Math.max(0, at - this.clock.now());

    const handle = setTimeout(() => {
      this.timers.delete(junctionId);
      this.fired += 1;
      // The handler is invoked inside an async IIFE rather than passed to
      // Promise.resolve(): a *synchronous* throw from onFire would otherwise
      // escape as an uncaught exception in a timer callback and take the whole
      // process down. One junction's bad tick must not stop every other
      // junction from being serviced.
      (async () => this.onFire(junctionId))().catch((err) => {
        console.error(`[timers] TICK for ${junctionId} failed:`, err);
      });
    }, delay);

    // Do not hold the process open just because a junction is idling.
    if (typeof handle.unref === 'function') handle.unref();

    this.timers.set(junctionId, { handle, at });
  }

  cancel(junctionId) {
    const existing = this.timers.get(junctionId);
    if (existing) {
      clearTimeout(existing.handle);
      this.timers.delete(junctionId);
    }
  }

  cancelAll() {
    for (const id of [...this.timers.keys()]) this.cancel(id);
  }

  pendingAt(junctionId) {
    return this.timers.get(junctionId)?.at ?? null;
  }

  stats() {
    return {
      scheduled: this.timers.size,
      fired: this.fired,
      next: [...this.timers.entries()].map(([id, t]) => ({ junctionId: id, at: t.at })),
    };
  }
}
