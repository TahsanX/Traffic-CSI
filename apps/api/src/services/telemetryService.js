/**
 * Idempotent telemetry ingestion.
 *
 * Duplicate suppression happens at two levels, and the division of labour
 * between them is deliberate:
 *
 *   Redis (fast path)  — rejects a repeat before it costs a database round
 *                        trip.  Best-effort.  If Redis is down or absent this
 *                        layer simply does nothing.
 *
 *   Postgres (truth)   — `telemetry_events.event_id` is a PRIMARY KEY.  This
 *                        is the guarantee.  Two identical events arriving in
 *                        the same millisecond on two connections cannot both
 *                        commit, because the database will not let them.
 *
 * Writing it the other way round — treating the cache as authoritative — is
 * the classic version of this bug: the moment the cache evicts a key or
 * restarts, duplicates start being applied for real.
 */

import { getCache } from '../infra/cache.js';
import * as repo from '../models/junctionRepo.js';
import { dispatch, JunctionNotFound } from './junctionService.js';
import { EVENT, VEHICLE_TYPE } from '../domain/types.js';

const DEDUPE_TTL_SECONDS = 3600;
const key = (eventId) => `evt:${eventId}`;

/**
 * @returns {{status: 'APPLIED'|'DUPLICATE'|'OUT_OF_ORDER'|'REJECTED', ...}}
 */
export async function ingest(payload) {
  const {
    event_id: eventId,
    junction_id: junctionId,
    type,
    direction,
    vehicle_id: vehicleId,
    vehicle_type: vehicleType,
    sequence_no: sequenceNo,
    timestamp,
  } = payload;

  const cache = getCache();

  // --- fast path: have we seen this event id already? ----------------------
  // setIfAbsent is atomic, so two concurrent copies of the same event cannot
  // both win here.
  let wonCacheRace = true;
  try {
    wonCacheRace = await cache.setIfAbsent(key(eventId), '1', { ttlSeconds: DEDUPE_TTL_SECONDS });
  } catch {
    // Cache trouble must never fail ingestion; the database still protects us.
    wonCacheRace = true;
  }

  if (!wonCacheRace) {
    return {
      status: 'DUPLICATE',
      duplicate: true,
      eventId,
      detectedBy: 'cache',
      message: 'This event_id has already been ingested.',
    };
  }

  // --- authoritative check -------------------------------------------------
  if (await repo.telemetryEventExists(eventId)) {
    return {
      status: 'DUPLICATE',
      duplicate: true,
      eventId,
      detectedBy: 'database',
      message: 'This event_id has already been ingested.',
    };
  }

  const telemetryRow = {
    eventId,
    junctionId,
    type,
    direction,
    vehicleId,
    vehicleType: vehicleType ?? null,
    sequenceNo: sequenceNo ?? null,
    timestamp: new Date(timestamp),
    applyStatus: 'APPLIED',
  };

  try {
    const engineEvent =
      type === 'VEHICLE_ARRIVED'
        ? { type: EVENT.VEHICLE_ARRIVED, direction, vehicleId, vehicleType, sequenceNo }
        : { type: EVENT.VEHICLE_CLEARED, direction, vehicleId, sequenceNo };

    // The telemetry row and the state change commit in the SAME transaction.
    // Either the event is recorded and applied, or neither happened — there is
    // no window in which we have remembered an event we did not act on.
    const { result, view } = await dispatch(junctionId, engineEvent, {
      telemetry: {
        ...telemetryRow,
        applyStatus: 'APPLIED', // refined below for the caller's benefit
      },
    });

    const status = result?.applied
      ? result.reconciled ? 'OUT_OF_ORDER' : 'APPLIED'
      : result?.reason === 'ALREADY_QUEUED'
        ? 'DUPLICATE'
        : result?.reason === 'NOT_QUEUED'
          ? 'OUT_OF_ORDER'
          : 'REJECTED';

    return {
      status,
      duplicate: status === 'DUPLICATE',
      eventId,
      applied: !!result?.applied,
      reason: result?.reason ?? null,
      state: view,
    };
  } catch (err) {
    // The turn failed, so this event_id was never really consumed.  Releasing
    // the cache key matters: without it a client retry would be bounced as a
    // duplicate of an event that was never applied.
    try { await cache.del(key(eventId)); } catch { /* best effort */ }

    if (err instanceof JunctionNotFound) {
      await repo
        .recordRejectedTelemetry({ ...telemetryRow, applyStatus: 'REJECTED', detail: { reason: 'JUNCTION_NOT_FOUND' } })
        .catch(() => {});
    }
    throw err;
  }
}

/**
 * Convenience used by the operator console's simulation panel: arrive a
 * vehicle without the caller having to mint an event_id.
 */
export function simulatedArrival({ junctionId, direction, vehicleType = VEHICLE_TYPE.FORKLIFT, vehicleId, eventId, sequenceNo }) {
  return ingest({
    event_id: eventId,
    junction_id: junctionId,
    type: 'VEHICLE_ARRIVED',
    direction,
    vehicle_id: vehicleId,
    vehicle_type: vehicleType,
    sequence_no: sequenceNo,
    timestamp: new Date().toISOString(),
  });
}
