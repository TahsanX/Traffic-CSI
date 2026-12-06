/**
 * Thin API client.
 *
 * Every call returns either data or throws an ApiError carrying the server's
 * own `code` and `message`.  The backend already speaks in precise codes
 * (STALE_ACK, EMERGENCY_IN_PROGRESS, JUNCTION_DEGRADED), so the UI can show
 * the real reason a command was refused instead of a generic failure.
 */

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message ?? `Request failed with ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.error?.code ?? 'UNKNOWN';
    this.details = body?.error?.details ?? null;
    this.body = body;
  }
}

async function request(path, { method = 'GET', body, signal } = {}) {
  let res;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    // fetch only rejects when the network itself failed, which here almost
    // always means the API process is not running.
    throw new ApiError(0, {
      error: { code: 'BACKEND_UNREACHABLE', message: `Cannot reach the API at ${API_URL}. Is it running?` },
    });
  }

  const text = await res.text();
  const data = text ? JSON.parse(text) : null;

  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

// --- junctions --------------------------------------------------------------

export const listJunctions = () => request('/api/junctions');
export const getJunction = (id) => request(`/api/junctions/${id}`);

export const createJunction = (payload) =>
  request('/api/junctions', { method: 'POST', body: payload });

export const sendCommand = (id, body) =>
  request(`/api/junctions/${id}/commands`, { method: 'POST', body });

export const manualGreen = (id, phaseId) =>
  sendCommand(id, { type: 'MANUAL_GREEN_REQUEST', phase_id: phaseId });

export const returnToAutomatic = (id) => sendCommand(id, { type: 'RETURN_TO_AUTOMATIC' });
export const recover = (id) => sendCommand(id, { type: 'RECOVER' });

// --- history ----------------------------------------------------------------

export function getHistory(id, filters = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) {
    if (v != null && v !== '') qs.set(k, v);
  }
  const q = qs.toString();
  return request(`/api/junctions/${id}/history${q ? `?${q}` : ''}`);
}

export const getHistoryFacets = (id) => request(`/api/junctions/${id}/history/facets`);

// --- telemetry --------------------------------------------------------------

const eventId = () =>
  (globalThis.crypto?.randomUUID?.() ?? `evt-${Date.now()}-${Math.random().toString(36).slice(2)}`);

export function buildEvent({ junctionId, type, direction, vehicleType, vehicleId, sequenceNo, id }) {
  return {
    event_id: id ?? eventId(),
    junction_id: junctionId,
    type,
    direction,
    vehicle_id: vehicleId ?? `veh-${Math.random().toString(36).slice(2, 8)}`,
    ...(type === 'VEHICLE_ARRIVED' ? { vehicle_type: vehicleType ?? 'FORKLIFT' } : {}),
    ...(sequenceNo != null ? { sequence_no: sequenceNo } : {}),
    timestamp: new Date().toISOString(),
  };
}

export const sendTelemetry = (event) =>
  request('/api/telemetry/events', { method: 'POST', body: event });

export const sendTelemetryBatch = (events) =>
  request('/api/telemetry/events/batch', { method: 'POST', body: { events } });

// --- controller simulator ---------------------------------------------------

export const setControllerMode = (junctionId, mode) =>
  request('/api/controller/mode', { method: 'POST', body: { junction_id: junctionId, mode } });

export const sendAck = (junctionId, commandId, result) =>
  request('/api/controller/ack', {
    method: 'POST',
    body: { junction_id: junctionId, command_id: commandId, result },
  });

export const getHealth = () => request('/api/health');
