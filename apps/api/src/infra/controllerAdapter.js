/**
 * Simulated PLC / signal controller.
 *
 * Stands in for the physical hardware.  Its whole job is to be *unreliable on
 * demand*, so the fault-tolerance paths can be exercised deliberately instead
 * of being hoped about: an operator (or a reviewer, from the UI) chooses how
 * the controller behaves and then watches the junction react.
 *
 * Modes
 *   AUTO_ACK  healthy hardware: confirms after a short, realistic delay
 *   NACK      hardware refuses the command (relay fault, interlock trip)
 *   OFFLINE   hardware says nothing at all -> the command must time out
 *   DELAYED   hardware answers, but too late -> the ACK must be rejected as
 *             stale, which is the nastiest case and the one most likely to
 *             corrupt state in a naive implementation
 *   MANUAL    nothing automatic; the ACK/NACK arrives via POST /api/controller/ack
 *
 * The adapter never touches junction state.  It calls back into the service
 * layer, which routes the response through the junction's actor exactly like
 * any externally posted ACK — so the simulated and the real path are the same
 * path.
 */

export const CONTROLLER_MODE = Object.freeze({
  AUTO_ACK: 'AUTO_ACK',
  NACK: 'NACK',
  OFFLINE: 'OFFLINE',
  DELAYED: 'DELAYED',
  MANUAL: 'MANUAL',
});

export class ControllerAdapter {
  /**
   * @param {object} opts
   * @param {(junctionId, commandId, result) => Promise<any>} opts.onResponse
   * @param {number} opts.ackDelayMs      healthy round-trip time
   * @param {number} opts.delayedAckMs    how late a DELAYED ack arrives
   */
  constructor({ onResponse, ackDelayMs = 120, delayedAckMs = 6000 } = {}) {
    this.onResponse = onResponse;
    this.ackDelayMs = ackDelayMs;
    this.delayedAckMs = delayedAckMs;

    /** Per-junction behaviour; junctions not listed use AUTO_ACK. */
    this.modes = new Map();
    this.inFlight = new Map(); // commandId -> timeout handle
    this.sent = 0;
  }

  modeFor(junctionId) {
    return this.modes.get(junctionId) ?? CONTROLLER_MODE.AUTO_ACK;
  }

  setMode(junctionId, mode) {
    if (!Object.values(CONTROLLER_MODE).includes(mode)) {
      throw new Error(`Unknown controller mode: ${mode}`);
    }
    this.modes.set(junctionId, mode);
    return mode;
  }

  /**
   * Deliver a command to the "hardware".
   *
   * Returns immediately — this is the non-blocking boundary.  Whatever the
   * controller eventually says (or fails to say) comes back asynchronously
   * through onResponse.
   */
  send(junctionId, command) {
    this.sent += 1;
    const mode = this.modeFor(junctionId);

    const respond = (result, afterMs) => {
      const handle = setTimeout(() => {
        this.inFlight.delete(command.commandId);
        // Async IIFE, not Promise.resolve(fn()): a synchronous throw would
        // otherwise escape a timer callback and kill the process.
        (async () => this.onResponse(junctionId, command.commandId, result))().catch((err) => {
          console.error(`[controller] response for ${command.commandId} failed:`, err);
        });
      }, afterMs);
      if (typeof handle.unref === 'function') handle.unref();
      this.inFlight.set(command.commandId, handle);
    };

    switch (mode) {
      case CONTROLLER_MODE.AUTO_ACK:
        respond('ACK', this.ackDelayMs);
        break;

      case CONTROLLER_MODE.NACK:
        respond('NACK', this.ackDelayMs);
        break;

      case CONTROLLER_MODE.DELAYED:
        // Deliberately later than the engine's ackTimeoutMs. The junction will
        // have gone DEGRADED by then and must refuse this ACK with 409.
        respond('ACK', this.delayedAckMs);
        break;

      case CONTROLLER_MODE.OFFLINE:
        // Say nothing whatsoever. The engine's own deadline is the only thing
        // that will move the junction now.
        break;

      case CONTROLLER_MODE.MANUAL:
        // A human drives the response from the operator console.
        break;
    }

    return { delivered: mode !== CONTROLLER_MODE.OFFLINE, mode };
  }

  /** Drop any scheduled response for a command that no longer matters. */
  abandon(commandId) {
    const handle = this.inFlight.get(commandId);
    if (handle) {
      clearTimeout(handle);
      this.inFlight.delete(commandId);
    }
  }

  shutdown() {
    for (const handle of this.inFlight.values()) clearTimeout(handle);
    this.inFlight.clear();
  }

  stats() {
    return {
      sent: this.sent,
      inFlight: this.inFlight.size,
      modes: Object.fromEntries(this.modes),
      ackDelayMs: this.ackDelayMs,
      delayedAckMs: this.delayedAckMs,
    };
  }
}
