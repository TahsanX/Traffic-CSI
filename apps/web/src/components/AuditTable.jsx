'use client';

/**
 * Filterable audit history.
 *
 * Filtering is done server-side (the API takes event_type, direction and mode
 * as query parameters) rather than in the browser, because the log is
 * append-only and unbounded — paging a thousand rows to the client in order to
 * hide most of them is the wrong shape.
 */

import { useCallback, useEffect, useState } from 'react';
import * as api from '../lib/api';

const MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED'];

/** Rows worth colouring, because they are the ones a reviewer is looking for. */
const SEVERITY = {
  ENTERED_DEGRADED: 'bad',
  CONTROLLER_TIMEOUT: 'bad',
  CONTROLLER_NACK_RECEIVED: 'bad',
  STALE_ACK_REJECTED: 'bad',
  COMMAND_REJECTED: 'warn',
  OUT_OF_ORDER_IGNORED: 'warn',
  DUPLICATE_EVENT_IGNORED: 'warn',
  UNKNOWN_VEHICLE_CLEAR_IGNORED: 'warn',
  COMMAND_SUPERSEDED: 'warn',
  MANUAL_IDLE_EXPIRED: 'warn',
  MANUAL_HARD_EXPIRED: 'warn',
  EMERGENCY_PREEMPTION_STARTED: 'emergency',
  EMERGENCY_CLEARED: 'good',
  RECOVERED_BY_OPERATOR: 'good',
  RECOVERED_FROM_RESTART: 'good',
  PHASE_TRANSITION_CONFIRMED: 'good',
};

const time = (iso) =>
  new Date(iso).toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

export default function AuditTable({ junctionId, version }) {
  const [entries, setEntries] = useState([]);
  const [facets, setFacets] = useState([]);
  const [filters, setFilters] = useState({ event_type: '', direction: '', mode: '' });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [expanded, setExpanded] = useState(null);

  const load = useCallback(async () => {
    if (!junctionId) return;
    setLoading(true);
    try {
      const data = await api.getHistory(junctionId, { ...filters, limit: 80 });
      setEntries(data.entries);
      setError(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [junctionId, filters]);

  // `version` changes on every engine turn, so the table follows the live
  // stream without polling on a timer of its own.
  useEffect(() => { load(); }, [load, version]);

  useEffect(() => {
    if (!junctionId) return;
    api.getHistoryFacets(junctionId).then((d) => setFacets(d.eventTypes)).catch(() => setFacets([]));
  }, [junctionId]);

  const directions = [...new Set(entries.map((e) => e.direction).filter(Boolean))];

  return (
    <div className="panel">
      <div className="panel__title-row">
        <h2 className="panel__title">Audit History</h2>
        <span className="muted">{entries.length} rows{loading ? ' · loading' : ''}</span>
      </div>

      <div className="field-row">
        <label className="field">
          <span className="field__label">Event type</span>
          <select
            value={filters.event_type}
            onChange={(e) => setFilters((f) => ({ ...f, event_type: e.target.value }))}
          >
            <option value="">All</option>
            {facets.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>

        <label className="field">
          <span className="field__label">Direction</span>
          <select
            value={filters.direction}
            onChange={(e) => setFilters((f) => ({ ...f, direction: e.target.value }))}
          >
            <option value="">All</option>
            {directions.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>

        <label className="field">
          <span className="field__label">Mode</span>
          <select value={filters.mode} onChange={(e) => setFilters((f) => ({ ...f, mode: e.target.value }))}>
            <option value="">All</option>
            {MODES.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </label>

        <button
          className="btn btn--ghost"
          onClick={() => setFilters({ event_type: '', direction: '', mode: '' })}
        >
          Reset
        </button>
      </div>

      {error && <p className="banner banner--error">{error}</p>}

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Time</th>
              <th>Event</th>
              <th>Dir</th>
              <th>Mode</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {entries.length === 0 && !loading && (
              <tr><td colSpan={5} className="muted">No entries match these filters.</td></tr>
            )}
            {entries.map((e) => (
              <tr key={e.id} className={`row row--${SEVERITY[e.eventType] ?? 'plain'}`}>
                <td className="mono">{time(e.at)}</td>
                <td className="mono">{e.eventType}</td>
                <td>{e.direction ?? '—'}</td>
                <td><span className={`tag tag--${(e.mode ?? '').toLowerCase()}`}>{e.mode ?? '—'}</span></td>
                <td>
                  {e.detail && Object.keys(e.detail).length > 0 && (
                    <button
                      className="btn btn--tiny"
                      onClick={() => setExpanded(expanded === e.id ? null : e.id)}
                      aria-expanded={expanded === e.id}
                    >
                      {expanded === e.id ? 'hide' : 'detail'}
                    </button>
                  )}
                  {expanded === e.id && <pre className="detail">{JSON.stringify(e.detail, null, 2)}</pre>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
