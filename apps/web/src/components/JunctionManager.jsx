'use client';

/**
 * Switch between junctions and create new ones.
 *
 * The create form is the demonstration that no geometry is hardcoded: a
 * junction's phases are data, so Junction B can be given a completely
 * different set of approaches at runtime and the engine, the API and the 3D
 * view all follow it without a code change.
 */

import { useState } from 'react';
import * as api from '../lib/api';

const PRESETS = {
  crossroads: {
    label: 'Four-way crossroads',
    phases: [
      { id: 'NS', directions: ['NORTH', 'SOUTH'] },
      { id: 'EW', directions: ['EAST', 'WEST'] },
    ],
  },
  bay: {
    label: 'Loading bay (3 approaches)',
    phases: [
      { id: 'MAIN', directions: ['NORTH', 'SOUTH'] },
      { id: 'DOCK', directions: ['DOCK_A'] },
    ],
  },
};

export default function JunctionManager({ junctions, selected, onSelect, onCreated }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ id: 'JUNCTION_B', name: 'Junction B — East Wing', preset: 'crossroads' });
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const created = await api.createJunction({
        id: form.id.trim(),
        name: form.name.trim(),
        config: { phases: PRESETS[form.preset].phases },
      });
      setOpen(false);
      onCreated?.(created.junctionId);
    } catch (err) {
      // The API's validation messages are specific (duplicate direction across
      // phases, ambiguous conflict matrix, etc.) — show them rather than a
      // generic failure.
      setError(
        err.details?.length
          ? err.details.map((d) => `${d.path}: ${d.message}`).join('; ')
          : err.message,
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="junction-bar">
      <label className="field field--inline">
        <span className="field__label">Junction</span>
        <select value={selected ?? ''} onChange={(e) => onSelect(e.target.value)}>
          {junctions.length === 0 && <option value="">No junctions yet</option>}
          {junctions.map((j) => (
            <option key={j.id} value={j.id}>
              {j.name} — {j.mode}
            </option>
          ))}
        </select>
      </label>

      <button className="btn btn--ghost" onClick={() => setOpen((o) => !o)}>
        {open ? 'Cancel' : '+ New junction'}
      </button>

      {open && (
        <form className="create-form" onSubmit={submit}>
          <label className="field">
            <span className="field__label">ID</span>
            <input
              value={form.id}
              onChange={(e) => setForm((f) => ({ ...f, id: e.target.value }))}
              pattern="[A-Za-z0-9_-]+"
              required
            />
          </label>

          <label className="field">
            <span className="field__label">Name</span>
            <input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} required />
          </label>

          <label className="field">
            <span className="field__label">Layout</span>
            <select value={form.preset} onChange={(e) => setForm((f) => ({ ...f, preset: e.target.value }))}>
              {Object.entries(PRESETS).map(([k, v]) => (
                <option key={k} value={k}>{v.label}</option>
              ))}
            </select>
          </label>

          <button className="btn btn--primary" type="submit" disabled={saving}>
            {saving ? 'Creating…' : 'Create'}
          </button>

          <p className="hint">
            Phases: {PRESETS[form.preset].phases.map((p) => `${p.id} = ${p.directions.join('+')}`).join(', ')}
          </p>

          {error && <p className="banner banner--error">{error}</p>}
        </form>
      )}
    </div>
  );
}
