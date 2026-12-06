/**
 * Server-Sent Events hub.
 *
 * The data flow in this system is one-way — state out, commands in over POST —
 * so SSE matches the shape of the problem.  Commands genuinely want to be HTTP
 * requests: they need Zod validation, precise status codes (409 for a stale
 * ACK, 422 for an unknown phase) and an audit trail.  Putting them inside
 * socket frames would mean rebuilding all of that by hand.
 *
 * SSE also hands us reconnection and Last-Event-ID for free via the browser's
 * EventSource, and it is debuggable with nothing but curl:
 *
 *     curl -N http://localhost:4000/api/junctions/JUNCTION_A/stream
 *
 * Push rather than polling matters here for a concrete reason: ALL_RED lasts
 * only 2 seconds.  A 500ms poll would routinely skip past the middle of a
 * clearance sequence, which is exactly the part a reviewer is trying to watch
 * during the concurrent stress test.
 */

export class SseHub {
  constructor({ heartbeatMs = 20_000 } = {}) {
    /** junctionId -> Set<res> */
    this.channels = new Map();
    this.nextId = 1;
    this.heartbeatMs = heartbeatMs;
    this.connections = 0;

    // Comment frames keep intermediaries from closing an idle connection.
    this.heartbeat = setInterval(() => {
      for (const subscribers of this.channels.values()) {
        for (const res of subscribers) {
          try { res.write(': keep-alive\n\n'); } catch { /* cleaned up on close */ }
        }
      }
    }, heartbeatMs);
    if (typeof this.heartbeat.unref === 'function') this.heartbeat.unref();
  }

  /**
   * Attach an Express response as a subscriber.
   * Returns a detach function for the request's 'close' handler.
   */
  subscribe(junctionId, res, { snapshot = null } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Without this, a buffering proxy will hold the stream and the client
      // sees nothing until the response ends — which, for a stream, is never.
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    if (!this.channels.has(junctionId)) this.channels.set(junctionId, new Set());
    this.channels.get(junctionId).add(res);
    this.connections += 1;

    // Send the current state immediately so a fresh tab is never blank while
    // it waits for something to happen.
    res.write(`retry: 2000\n\n`);
    if (snapshot) this.#write(res, 'snapshot', snapshot);

    return () => {
      this.channels.get(junctionId)?.delete(res);
      if (this.channels.get(junctionId)?.size === 0) this.channels.delete(junctionId);
      this.connections -= 1;
    };
  }

  #write(res, event, data) {
    try {
      res.write(`id: ${this.nextId++}\n`);
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch {
      /* the close handler will remove it */
    }
  }

  /** Broadcast to everyone watching one junction. */
  publish(junctionId, event, data) {
    const subscribers = this.channels.get(junctionId);
    if (!subscribers?.size) return 0;
    for (const res of subscribers) this.#write(res, event, data);
    return subscribers.size;
  }

  /** Broadcast to every subscriber of every junction (used for health). */
  broadcast(event, data) {
    let n = 0;
    for (const [junctionId] of this.channels) n += this.publish(junctionId, event, data);
    return n;
  }

  stats() {
    return {
      connections: this.connections,
      channels: [...this.channels.entries()].map(([id, set]) => ({ junctionId: id, subscribers: set.size })),
    };
  }

  shutdown() {
    clearInterval(this.heartbeat);
    for (const subscribers of this.channels.values()) {
      for (const res of subscribers) {
        try { res.end(); } catch { /* already gone */ }
      }
    }
    this.channels.clear();
  }
}

export const sseHub = new SseHub();
