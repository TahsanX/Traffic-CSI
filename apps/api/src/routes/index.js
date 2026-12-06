/**
 * Route table.  Kept in one file so the whole API surface is readable at once.
 */

import { Router } from 'express';

import * as junctions from '../controllers/junctionController.js';
import * as telemetry from '../controllers/telemetryController.js';
import { validate, asyncHandler } from '../middleware/index.js';
import {
  telemetryEventSchema,
  telemetryBatchSchema,
  createJunctionSchema,
  commandSchema,
  controllerAckSchema,
  controllerModeSchema,
  historyQuerySchema,
} from '../validators/schemas.js';

export const router = Router();

// --- health / introspection -------------------------------------------------
router.get('/health', telemetry.health);
router.get('/event-id', telemetry.mintEventId);

// --- telemetry ingestion ----------------------------------------------------
router.post('/telemetry/events', validate(telemetryEventSchema), asyncHandler(telemetry.ingest));
router.post('/telemetry/events/batch', validate(telemetryBatchSchema), asyncHandler(telemetry.ingestBatch));

// --- controller simulator ---------------------------------------------------
router.post('/controller/ack', validate(controllerAckSchema), asyncHandler(telemetry.ack));
router.post('/controller/mode', validate(controllerModeSchema), asyncHandler(telemetry.setMode));

// --- junctions --------------------------------------------------------------
router.get('/junctions', asyncHandler(junctions.list));
router.post('/junctions', validate(createJunctionSchema), asyncHandler(junctions.create));

router.get('/junctions/:id', asyncHandler(junctions.get));
router.delete('/junctions/:id', asyncHandler(junctions.remove));

router.post('/junctions/:id/commands', validate(commandSchema), asyncHandler(junctions.command));

router.get('/junctions/:id/history', validate(historyQuerySchema, 'query'), asyncHandler(junctions.history));
router.get('/junctions/:id/history/facets', asyncHandler(junctions.historyFacets));

// Server-Sent Events — must come after the more specific /junctions/:id routes
// only in the sense of readability; Express matches on the full path anyway.
router.get('/junctions/:id/stream', asyncHandler(junctions.stream));
