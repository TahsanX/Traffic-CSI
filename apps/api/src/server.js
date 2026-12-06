/**
 * Startup, wiring and shutdown.
 *
 * The order here matters.  Crash recovery runs *before* the port is opened, so
 * there is no window in which the API accepts commands for a junction whose
 * physical state we have not yet resolved.
 */

import 'dotenv/config';
import http from 'node:http';

import { createApp } from './app.js';
import { createCache } from './infra/cache.js';
import { prisma, assertDatabaseReachable, disconnect } from './infra/prisma.js';
import { TimerRegistry } from './infra/timers.js';
import { ControllerAdapter } from './infra/controllerAdapter.js';
import { sseHub } from './infra/sseHub.js';
import * as service from './services/junctionService.js';

const PORT = Number(process.env.PORT ?? 4000);
const CORS_ORIGIN = process.env.CORS_ORIGIN ?? 'http://localhost:3000';

async function main() {
  console.log('--- Factory Floor Traffic & Bay Interlock System ---');

  // 1. Database must be reachable; without it there is nothing safe to do.
  const db = await assertDatabaseReachable();
  if (!db.ok) {
    console.error(
      '\n[fatal] Cannot reach the database.\n' +
        `        ${db.error}\n\n` +
        '        Copy .env.example to .env and set DATABASE_URL / DIRECT_URL to your\n' +
        '        Supabase connection strings, then run: npm run db:push -w apps/api\n',
    );
    process.exit(1);
  }
  console.log('[db] connected');

  // 2. Cache is optional by design — an absent Redis degrades, never fails.
  await createCache();

  // 3. Wire the side-effect adapters into the service layer.
  const timerRegistry = new TimerRegistry({
    onFire: (junctionId) =>
      service.tick(junctionId).catch((err) => {
        console.error(`[tick] ${junctionId}:`, err.message);
      }),
  });

  // The DELAYED mode only demonstrates anything if its reply lands *after*
  // the engine has already given up, so it is derived from the ACK budget
  // rather than fixed. Hard-coding 6s silently stopped simulating a late ACK
  // the moment the timeout was raised to 8s — the "late" reply was arriving
  // early and being accepted.
  const ackTimeoutMs = Number(process.env.CONTROLLER_ACK_TIMEOUT_MS ?? 8000);
  const controllerAdapter = new ControllerAdapter({
    ackDelayMs: Number(process.env.CONTROLLER_ACK_DELAY_MS ?? 120),
    delayedAckMs: Number(process.env.CONTROLLER_DELAYED_ACK_MS ?? Math.round(ackTimeoutMs * 1.75)),
    onResponse: (junctionId, commandId, result) =>
      service.controllerResponse(junctionId, commandId, result).catch((err) => {
        // A stale ACK reaching us here is an expected outcome, not a crash.
        if (err.code !== 'STALE_ACK') console.error(`[controller] ${junctionId}:`, err.message);
      }),
  });

  service.wire({ controllerAdapter, timerRegistry });

  // 4. Recover every junction BEFORE accepting traffic.
  const recovered = await service.recoverAllJunctions();
  if (recovered.length === 0) {
    console.log('[recovery] no junctions yet — create one with POST /api/junctions, or run: npm run db:seed');
  } else {
    for (const r of recovered) {
      console.log(
        `[recovery] ${r.junctionId}: ALL_RED -> ${r.mode}` +
          (r.hadCommandInFlight ? '  (a command was in flight at shutdown; operator RECOVER required)' : ''),
      );
    }
  }

  // 5. Open the port.
  const app = createApp({ corsOrigin: CORS_ORIGIN });
  const server = http.createServer(app);

  // SSE connections are long-lived by definition.
  server.keepAliveTimeout = 0;
  server.headersTimeout = 0;
  server.requestTimeout = 0;

  server.listen(PORT, () => {
    console.log(`[api] listening on http://localhost:${PORT}`);
    console.log(`[api] CORS origin: ${CORS_ORIGIN}`);
    console.log(`[api] try: curl -N http://localhost:${PORT}/api/junctions/JUNCTION_A/stream`);
  });

  // --- graceful shutdown ---------------------------------------------------
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[shutdown] ${signal} received`);

    // Stop new work first, then let in-flight actor turns finish writing.
    timerRegistry.cancelAll();
    controllerAdapter.shutdown();
    sseHub.shutdown();

    server.close(async () => {
      await disconnect();
      console.log('[shutdown] clean');
      process.exit(0);
    });

    // Do not hang forever if a socket refuses to close.
    setTimeout(() => {
      console.warn('[shutdown] forcing exit');
      process.exit(0);
    }, 5000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  process.on('unhandledRejection', (err) => {
    console.error('[unhandledRejection]', err);
  });
}

main().catch(async (err) => {
  console.error('[fatal]', err);
  await disconnect().catch(() => {});
  process.exit(1);
});
