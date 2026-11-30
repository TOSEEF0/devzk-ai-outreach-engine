import './server/config/loadEnv.ts';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { logger } from './server/config/logger.ts';
import { EmailProviderRegistry } from './server/integrations/emailProviders.ts';
import { createApiRouter } from './server/routes/api.ts';
import { DiscoveryWorkerService } from './server/services/discoveryWorkerService.ts';
import { DurableSendingScheduler } from './server/services/sendingSchedulerService.ts';

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '5mb' }));

  const providerRegistry = new EmailProviderRegistry();
  const scheduler = new DurableSendingScheduler({ providerRegistry });
  scheduler.startBackgroundLoop(15_000);
  const discoveryWorker = new DiscoveryWorkerService();

  app.use('/api', createApiRouter({ providerRegistry, scheduler, discoveryWorker }));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(process.cwd(), 'dist');

  if (isProd && fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      logger.error('Unhandled Express error', { error: err.message });
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error.' });
      }
    }
  );

  const PORT = Number(process.env.PORT) || 3000;
  const server = app.listen(PORT, '0.0.0.0', () => {
    logger.info('DEVZK AI Outreach Engine listening', {
      port: PORT,
      database: 'firebase_firestore',
      scheduler_running: scheduler.isRunning(),
      mode: isProd ? 'production' : 'development',
    });
  });

  const shutdown = (signal: string) => {
    logger.info('Graceful shutdown initiated', { signal });
    scheduler.stopBackgroundLoop();
    discoveryWorker.stopAll();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => {
      process.exit(0);
    }, 4000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void startServer();
