/**
 * Express application assembly, separated from server.js so the app can be
 * imported by a test without binding a port.
 */

import express from 'express';
import cors from 'cors';

import { router } from './routes/index.js';
import { requestId, errorHandler, notFound } from './middleware/index.js';

export function createApp({ corsOrigin = 'http://localhost:3000' } = {}) {
  const app = express();

  app.disable('x-powered-by');
  // Streaming responses must not be buffered or compressed by Express either.
  app.set('etag', false);

  app.use(
    cors({
      origin: corsOrigin === '*' ? true : corsOrigin.split(',').map((s) => s.trim()),
      credentials: false,
    }),
  );

  app.use(express.json({ limit: '256kb' }));
  app.use(requestId);

  app.use('/api', router);

  app.get('/', (req, res) => {
    res.json({
      service: 'Factory Floor Traffic & Bay Interlock System',
      docs: '/api/health',
      endpoints: [
        'POST   /api/telemetry/events',
        'POST   /api/telemetry/events/batch',
        'POST   /api/controller/ack',
        'POST   /api/controller/mode',
        'GET    /api/junctions',
        'POST   /api/junctions',
        'GET    /api/junctions/:id',
        'POST   /api/junctions/:id/commands',
        'GET    /api/junctions/:id/history',
        'GET    /api/junctions/:id/stream   (SSE)',
      ],
    });
  });

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
