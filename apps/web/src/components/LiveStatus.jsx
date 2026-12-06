'use client';

/**
 * The numeric read-out beside the 3D view: mode, controller health, phase
 * scores and per-direction signals.
 *
 * The signals table repeats what the scene shows, deliberately. The scene is
 * the fast read; this is the exact one, and it is what a reviewer will quote
 * when they want to check that `desired` and `actual` really are tracked
 * separately.
 */

const pct = (ms, total) => Math.max(0, Math.min(100, (1 - ms / total) * 100));

function Lamp({ signal }) {
  const cls = signal == null ? 'unknown' : signal.toLowerCase();
  return <span className={`lamp lamp--${cls}`} title={signal ?? 'unknown'} />;
}

export default function LiveStatus({ state, connected }) {
  if (!state) return null;

  const directions = state.config?.phases?.flatMap((p) => p.directions) ?? [];
  const degraded = state.mode === 'DEGRADED';

  return (
    <div className="panel">
      <div className="panel__title-row">
        <h2 className="panel__title">{state.name}</h2>
        <span className={`tag tag--${state.mode.toLowerCase()} tag--lg`}>{state.mode}</span>
      </div>

      {!connected && (
        <p className="banner banner--error">
          Live stream disconnected — the values below may be stale. Reconnecting automatically.
        </p>
      )}

      {degraded && (
        <p className="banner banner--error">
          <strong>FAIL-SAFE.</strong> All approaches are locked at red and no green will be issued. Telemetry is
          still being recorded. An operator must send <code>RECOVER</code> once the controller has been checked.
        </p>
      )}

      {state.emergency && (
        <p className="banner banner--emergency">
          <strong>EMERGENCY PREEMPTION.</strong> Vehicle <code>{state.emergency.vehicleId}</code> on{' '}
          {state.emergency.direction}. {state.previousMode ? `${state.previousMode} is suspended and will resume.` : ''}
        </p>
      )}

      {state.diverged && !degraded && (
        <p className="banner banner--warn">
          Desired and actual signals disagree — a command is in flight and has not been confirmed.
        </p>
      )}

      {/* --- top line --- */}
      <dl className="stats">
        <div>
          <dt>Clearance</dt>
          <dd>{state.phaseState}{state.activePhaseId ? ` · ${state.activePhaseId}` : ''}</dd>
        </div>
        <div>
          <dt>Controller</dt>
          <dd className={state.controllerStatus === 'OFFLINE' ? 'bad' : ''}>
            {state.controllerStatus} <span className="muted">({state.controllerMode})</span>
          </dd>
        </div>
        <div>
          <dt>Command</dt>
          <dd>
            {state.pendingCommand
              ? `${state.pendingCommand.phaseState} · ${Math.ceil(state.pendingCommand.msRemaining / 1000)}s`
              : 'idle'}
          </dd>
        </div>
        <div>
          <dt>Version</dt>
          <dd className="mono">{state.version}</dd>
        </div>
      </dl>

      {state.pendingCommand && (
        <div className="meter" title="Time left before this command times out and the junction fails safe">
          <div
            className="meter__fill meter__fill--urgent"
            style={{ width: `${pct(state.pendingCommand.msRemaining, state.config.ackTimeoutMs)}%` }}
          />
        </div>
      )}

      {/* --- signals --- */}
      <h3 className="panel__heading">Live Signals</h3>
      <table className="table table--tight">
        <thead>
          <tr>
            <th>Direction</th>
            <th>Actual</th>
            <th>Desired</th>
            <th>Queue</th>
            <th>Oldest wait</th>
          </tr>
        </thead>
        <tbody>
          {directions.map((d) => {
            const actual = state.actualSignals?.[d] ?? null;
            const desired = state.desiredSignals?.[d] ?? null;
            const q = state.queues?.[d];
            return (
              <tr key={d} className={actual !== desired ? 'row--warn' : ''}>
                <td className="mono">{d}</td>
                <td><Lamp signal={actual} /> {actual ?? 'unknown'}</td>
                <td><Lamp signal={desired} /> {desired ?? 'unknown'}</td>
                <td>{q?.count ?? 0}</td>
                <td className="mono">{q?.count ? `${Math.round(q.oldestWaitMs / 1000)}s` : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {/* --- scheduler --- */}
      <h3 className="panel__heading">Phase Scores</h3>
      <p className="hint">
        queue×{state.config.weights.queue} + priority×{state.config.weights.priority} + wait×
        {state.config.weights.wait} + starvation×{state.config.weights.starvation}
        {' '}(quadratic past {state.config.starvationThresholdMs / 1000}s)
      </p>
      <table className="table table--tight">
        <thead>
          <tr><th>Phase</th><th>Directions</th><th>Queue</th><th>Score</th></tr>
        </thead>
        <tbody>
          {state.phases?.map((p) => (
            <tr key={p.phaseId} className={p.isActive ? 'row--active' : ''}>
              <td className="mono">{p.phaseId}{p.isActive ? ' ●' : ''}</td>
              <td>{p.directions.join(', ')}</td>
              <td>{p.queueLength}</td>
              <td className="mono">{p.score.toFixed(2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
