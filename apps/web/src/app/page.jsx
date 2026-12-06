'use client';

import { useCallback, useEffect, useState } from 'react';

import JunctionScene from '../components/JunctionScene';
import LiveStatus from '../components/LiveStatus';
import ControlPanel from '../components/ControlPanel';
import AuditTable from '../components/AuditTable';
import JunctionManager from '../components/JunctionManager';
import { useJunctionStream } from '../hooks/useJunctionStream';
import * as api from '../lib/api';

export default function OperatorConsole() {
  const [junctions, setJunctions] = useState([]);
  const [selected, setSelected] = useState(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState(null);
  const [bootError, setBootError] = useState(null);

  const { state, connected, refresh } = useJunctionStream(selected);

  const loadJunctions = useCallback(async () => {
    try {
      const data = await api.listJunctions();
      setJunctions(data.junctions);
      setBootError(null);
      return data.junctions;
    } catch (err) {
      setBootError(err);
      return [];
    }
  }, []);

  useEffect(() => {
    loadJunctions().then((list) => {
      if (list.length > 0) setSelected((cur) => cur ?? list[0].id);
    });
  }, [loadJunctions]);

  // Refresh the junction list as modes change, so the picker stays honest.
  useEffect(() => {
    if (state) loadJunctions();
  }, [state?.mode, loadJunctions]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * One place where every action is run.
   *
   * Buttons are disabled while a request is in flight — not because the
   * backend needs protecting (it serialises everything per junction anyway)
   * but so the operator gets honest feedback instead of a UI that looks idle
   * while a command is being arbitrated.
   */
  const onAction = useCallback(
    async (fn) => {
      setBusy(true);
      setToast(null);
      try {
        const out = await fn();
        await refresh();
        return out;
      } catch (err) {
        setToast({
          kind: 'error',
          code: err.code,
          message:
            err.details?.length
              ? `${err.message} — ${err.details.map((d) => `${d.path}: ${d.message}`).join('; ')}`
              : err.message,
        });
      } finally {
        setBusy(false);
      }
    },
    [refresh],
  );

  if (bootError) {
    return (
      <main className="shell shell--center">
        <div className="panel panel--boot">
          <h1 className="panel__title">Cannot reach the API</h1>
          <p className="banner banner--error">{bootError.message}</p>
          <p className="hint">Start the backend, then reload:</p>
          <pre className="detail">npm run dev:api</pre>
          <button className="btn btn--primary" onClick={() => loadJunctions()}>Retry</button>
        </div>
      </main>
    );
  }

  return (
    <main className="shell">
      <header className="masthead">
        <div>
          <h1 className="masthead__title">Factory Floor Traffic &amp; Bay Interlock</h1>
          <p className="masthead__sub">Operator console</p>
        </div>
        <div className="masthead__right">
          <span className={`pill ${connected ? 'pill--live' : 'pill--offline'}`}>
            {connected ? 'live' : 'reconnecting'}
          </span>
          <JunctionManager
            junctions={junctions}
            selected={selected}
            onSelect={setSelected}
            onCreated={async (id) => { await loadJunctions(); setSelected(id); }}
          />
        </div>
      </header>

      {toast && (
        <div className={`banner banner--${toast.kind === 'error' ? 'error' : 'info'} banner--toast`}>
          <strong>{toast.code ?? 'Error'}</strong> — {toast.message}
          <button className="btn btn--tiny" onClick={() => setToast(null)}>dismiss</button>
        </div>
      )}

      {junctions.length === 0 ? (
        <div className="panel">
          <h2 className="panel__title">No junctions yet</h2>
          <p className="hint">Seed Junction A, or create one with the form above.</p>
          <pre className="detail">npm run db:seed</pre>
        </div>
      ) : (
        <div className="grid">
          <section className="grid__scene">
            <JunctionScene state={state} className="scene" />
          </section>

          <section className="grid__status">
            <LiveStatus state={state} connected={connected} />
          </section>

          <section className="grid__controls">
            <ControlPanel state={state} onAction={onAction} busy={busy} />
          </section>

          <section className="grid__audit">
            <AuditTable junctionId={selected} version={state?.version} />
          </section>
        </div>
      )}
    </main>
  );
}
