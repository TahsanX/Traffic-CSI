'use client';

/**
 * Operator controls and the simulation panel.
 *
 * Every button here submits an *intent* — there is no control anywhere in this
 * console that writes a signal state directly, because the API exposes no such
 * endpoint. Safety Invariant #3 is enforced by the shape of the protocol, not
 * by the UI being careful.
 */

import { useState } from 'react';
import * as api from '../lib/api';

const VEHICLE_TYPES = ['FORKLIFT', 'TRUCK', 'EMPLOYEE_VEHICLE', 'EMERGENCY'];

const CONTROLLER_MODES = [
  { value: 'AUTO_ACK', label: 'Healthy', hint: 'Confirms every command promptly.' },
  { value: 'NACK', label: 'Refuse', hint: 'Rejects the next command — junction fails safe.' },
  { value: 'OFFLINE', label: 'Offline', hint: 'Silent. The command times out and the junction degrades.' },
  { value: 'DELAYED', label: 'Late ACK', hint: 'Answers after the deadline — must be rejected as stale.' },
  { value: 'MANUAL', label: 'Manual', hint: 'No automatic reply; use the ACK / NACK buttons.' },
];

export default function ControlPanel({ state, onAction, busy }) {
  const junctionId = state?.junctionId;
  const directions = state?.config?.phases?.flatMap((p) => p.directions) ?? [];
  const phases = state?.config?.phases ?? [];

  const [direction, setDirection] = useState(directions[0] ?? '');
  const [vehicleType, setVehicleType] = useState('FORKLIFT');
  const [stressResult, setStressResult] = useState(null);

  const activeDirection = directions.includes(direction) ? direction : directions[0];
  const queued = state?.queues?.[activeDirection]?.vehicles ?? [];
  const degraded = state?.mode === 'DEGRADED';
  const inEmergency = state?.mode === 'EMERGENCY';

  const run = (fn) => onAction(fn);

  // --- telemetry -----------------------------------------------------------

  const arrive = () =>
    run(() =>
      api.sendTelemetry(
        api.buildEvent({ junctionId, type: 'VEHICLE_ARRIVED', direction: activeDirection, vehicleType }),
      ),
    );

  const clearOldest = () => {
    const oldest = queued[0];
    if (!oldest) return;
    return run(() =>
      api.sendTelemetry(
        api.buildEvent({
          junctionId,
          type: 'VEHICLE_CLEARED',
          direction: activeDirection,
          vehicleId: oldest.vehicleId,
        }),
      ),
    );
  };

  /**
   * Clear the emergency vehicle that currently holds the junction.
   *
   * This exists because "Clear oldest" is not enough: an ambulance that
   * arrived behind other traffic is not the oldest in its direction, so there
   * was no way to release EMERGENCY mode from the console at all — and the
   * stress test deliberately creates exactly that state.
   */
  const clearEmergency = () => {
    const e = state.emergency;
    if (!e) return;
    return run(() =>
      api.sendTelemetry(
        api.buildEvent({
          junctionId,
          type: 'VEHICLE_CLEARED',
          direction: e.direction,
          vehicleId: e.vehicleId,
        }),
      ),
    );
  };

  /** How many emergency vehicles are queued anywhere on the junction. */
  const emergencyCount = Object.values(state?.queues ?? {}).reduce(
    (n, q) => n + (q.vehicles ?? []).filter((v) => v.vehicleType === 'EMERGENCY').length,
    0,
  );

  /**
   * Fires the same event_id twice, concurrently. The second must come back as
   * a duplicate without touching the queue — this is the idempotency guarantee
   * made visible.
   */
  const sendDuplicate = () => {
    const event = api.buildEvent({
      junctionId,
      type: 'VEHICLE_ARRIVED',
      direction: activeDirection,
      vehicleType,
    });
    return run(async () => {
      const [first, second] = await Promise.all([
        api.sendTelemetry(event).catch((e) => ({ status: 'ERROR', error: e.message })),
        api.sendTelemetry(event).catch((e) => ({ status: 'ERROR', error: e.message })),
      ]);
      setStressResult({
        title: 'Same event_id sent twice, concurrently',
        rows: [
          { label: 'Request A', value: first.status, note: first.detectedBy ?? 'applied' },
          { label: 'Request B', value: second.status, note: second.detectedBy ?? 'applied' },
        ],
        note: 'Exactly one may be APPLIED. The other is DUPLICATE — the queue grew by one, not two.',
      });
      return first;
    });
  };

  // --- the concurrency demo ------------------------------------------------

  /**
   * Five genuinely concurrent HTTP requests against one junction.
   *
   * They are separate fetches rather than one batch call on purpose: this is
   * the shape of the race the assessment asks about — independent requests
   * arriving milliseconds apart — and it exercises the per-junction actor
   * across the whole transport layer rather than inside a single handler.
   */
  const stressTest = () => {
    const [a, b] = directions;
    const duplicated = api.buildEvent({ junctionId, type: 'VEHICLE_ARRIVED', direction: a, vehicleType: 'TRUCK' });

    const calls = [
      ['Truck arrives', () => api.sendTelemetry(duplicated)],
      ['Same event again', () => api.sendTelemetry(duplicated)],
      [
        'Emergency arrives',
        () =>
          api.sendTelemetry(
            api.buildEvent({ junctionId, type: 'VEHICLE_ARRIVED', direction: b ?? a, vehicleType: 'EMERGENCY' }),
          ),
      ],
      [
        'Forklift arrives',
        () =>
          api.sendTelemetry(
            api.buildEvent({ junctionId, type: 'VEHICLE_ARRIVED', direction: a, vehicleType: 'FORKLIFT' }),
          ),
      ],
      ['Manual override', () => api.manualGreen(junctionId, phases[0]?.id)],
    ];

    return run(async () => {
      const settled = await Promise.allSettled(calls.map(([, fn]) => fn()));

      setStressResult({
        title: 'Five concurrent requests',
        rows: settled.map((r, i) => ({
          label: calls[i][0],
          value:
            r.status === 'fulfilled'
              ? (r.value?.status ?? (r.value?.accepted ? 'ACCEPTED' : 'OK'))
              : (r.reason?.code ?? 'REJECTED'),
          note:
            r.status === 'fulfilled'
              ? (r.value?.detectedBy ?? '')
              : (r.reason?.message ?? '').slice(0, 90),
        })),
        note:
          'The duplicate is suppressed, the emergency outranks the manual request, and the audit log shows one ' +
          'ordered sequence with no conflicting greens — the actor serialised all five.',
      });
    });
  };

  // --- commands ------------------------------------------------------------

  const manual = (phaseId) => run(() => api.manualGreen(junctionId, phaseId));
  const toAuto = () => run(() => api.returnToAutomatic(junctionId));
  const doRecover = () => run(() => api.recover(junctionId));
  const setMode = (mode) => run(() => api.setControllerMode(junctionId, mode));

  const ackPending = (result) => {
    const commandId = state?.pendingCommand?.id;
    if (!commandId) return;
    return run(() => api.sendAck(junctionId, commandId, result));
  };

  if (!state) return null;

  return (
    <div className="panel">
      <h2 className="panel__title">Operator Controls</h2>

      {/* The one control that must always be reachable: an emergency holds the
          junction until its vehicle is cleared, and it is rarely the oldest in
          its direction, so "Clear oldest" cannot release it. */}
      {state.emergency && (
        <section className="panel__section">
          <h3 className="panel__heading">Emergency in progress</h3>
          <p className="hint hint--warn">
            <code>{state.emergency.vehicleId}</code> on <strong>{state.emergency.direction}</strong> holds the
            junction. {state.previousMode ? `${state.previousMode} is suspended and resumes when it clears.` : ''}
            {emergencyCount > 1 && ` ${emergencyCount} emergency vehicles are queued in total.`}
          </p>
          <div className="btn-row">
            <button className="btn btn--danger" onClick={clearEmergency} disabled={busy}>
              Clear this emergency{emergencyCount > 1 ? ` (${emergencyCount} queued)` : ''}
            </button>
          </div>
        </section>
      )}

      {/* ---------------- traffic simulation ---------------- */}
      <section className="panel__section">
        <h3 className="panel__heading">Vehicle Telemetry</h3>

        <div className="field-row">
          <label className="field">
            <span className="field__label">Direction</span>
            <select value={activeDirection} onChange={(e) => setDirection(e.target.value)} disabled={busy}>
              {directions.map((d) => (
                <option key={d} value={d}>
                  {d} ({state.queues?.[d]?.count ?? 0})
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span className="field__label">Vehicle</span>
            <select value={vehicleType} onChange={(e) => setVehicleType(e.target.value)} disabled={busy}>
              {VEHICLE_TYPES.map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
          </label>
        </div>

        <div className="btn-row">
          <button className="btn" onClick={arrive} disabled={busy}>Vehicle arrives</button>
          <button className="btn" onClick={clearOldest} disabled={busy || queued.length === 0}>
            Clear oldest{queued.length ? ` (${queued.length})` : ''}
          </button>
          <button className="btn btn--ghost" onClick={sendDuplicate} disabled={busy}>
            Send duplicate event_id
          </button>
        </div>

        {vehicleType === 'EMERGENCY' && (
          <p className="hint hint--warn">
            An emergency arrival preempts whatever is running — including a manual override — and is released
            back to the previous mode when you clear it.
          </p>
        )}
      </section>

      {/* ---------------- override ---------------- */}
      <section className="panel__section">
        <h3 className="panel__heading">Manual Override</h3>

        <div className="btn-row">
          {phases.map((p) => (
            <button
              key={p.id}
              className={`btn ${state.manual?.phaseId === p.id ? 'btn--active' : ''}`}
              onClick={() => manual(p.id)}
              disabled={busy || degraded || inEmergency}
              title={degraded ? 'Refused while DEGRADED' : inEmergency ? 'Refused during an emergency' : ''}
            >
              Green: {p.id} ({p.directions.join('+')})
            </button>
          ))}
          <button className="btn" onClick={toAuto} disabled={busy || state.mode !== 'MANUAL'}>
            Return to automatic
          </button>
        </div>

        {state.manual && (
          <p className="hint">
            Lease{state.manual.paused ? ' (paused for emergency)' : ''}:
            {' '}idle {Math.ceil((state.manual.msUntilIdleExpiry ?? 0) / 1000)}s,
            {' '}cap {Math.ceil((state.manual.msUntilHardExpiry ?? 0) / 1000)}s
          </p>
        )}
        {(degraded || inEmergency) && (
          <p className="hint hint--warn">
            {degraded
              ? 'Manual control is refused while the junction is in fail-safe. Recover it first.'
              : 'Manual control is refused while an emergency is in progress.'}
          </p>
        )}
      </section>

      {/* ---------------- controller simulator ---------------- */}
      <section className="panel__section">
        <h3 className="panel__heading">Controller Simulator</h3>
        <p className="hint">Choose how the simulated PLC behaves, then issue a command and watch the junction react.</p>

        <div className="btn-row">
          {CONTROLLER_MODES.map((m) => (
            <button
              key={m.value}
              className={`btn ${state.controllerMode === m.value ? 'btn--active' : ''}`}
              onClick={() => setMode(m.value)}
              disabled={busy}
              title={m.hint}
            >
              {m.label}
            </button>
          ))}
        </div>

        <div className="btn-row">
          <button className="btn" onClick={() => ackPending('ACK')} disabled={busy || !state.pendingCommand}>
            Send ACK
          </button>
          <button className="btn" onClick={() => ackPending('NACK')} disabled={busy || !state.pendingCommand}>
            Send NACK
          </button>
          <button className="btn btn--danger" onClick={doRecover} disabled={busy || !degraded}>
            RECOVER
          </button>
        </div>

        {state.pendingCommand && (
          <p className="hint">
            Awaiting ACK for <code>{state.pendingCommand.id.slice(0, 8)}</code> →{' '}
            {state.pendingCommand.phaseState}
            {state.pendingCommand.phaseId ? ` on ${state.pendingCommand.phaseId}` : ''},{' '}
            {Math.ceil(state.pendingCommand.msRemaining / 1000)}s left
          </p>
        )}
      </section>

      {/* ---------------- concurrency demo ---------------- */}
      <section className="panel__section">
        <h3 className="panel__heading">Concurrency</h3>
        <div className="btn-row">
          <button className="btn btn--primary" onClick={stressTest} disabled={busy}>
            Run concurrent stress test
          </button>
        </div>
        <p className="hint">
          Fires five independent requests at once: a truck, the same event again, an emergency, a forklift and a
          manual override.
        </p>

        {stressResult && (
          <div className="result">
            <p className="result__title">{stressResult.title}</p>
            <table className="result__table">
              <tbody>
                {stressResult.rows.map((r, i) => (
                  <tr key={i}>
                    <td>{r.label}</td>
                    <td><span className={`tag tag--${String(r.value).toLowerCase()}`}>{r.value}</span></td>
                    <td className="result__note">{r.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="result__footnote">{stressResult.note}</p>
          </div>
        )}
      </section>
    </div>
  );
}
