import { createApp } from './app.js';
import { config } from './config/index.js';
import { runMigrations } from './db/migrate.js';
import { closePool } from './db/pool.js';
import { disconnectPrisma } from './db/prisma.js';
import { initializeQueueServices, closeAllQueueServices } from './services/queue/index.js';
import { startSocialScheduler, stopSocialScheduler } from './services/social/socialSchedulerService.js';

async function bootstrap() {
  try {
    if (!config.auth.jwtSecret || config.auth.jwtSecret.length < 32) {
      throw new Error('FATAL: JWT_SECRET environment variable must be configured (minimum 32 characters).');
    }

    console.log('[Startup] Running database migrations...');
    await runMigrations();

    // Initialize BullMQ worker & Redis connections (with automatic in-memory fallback)
    initializeQueueServices();

    // Start database-backed Social Media Scheduling & Reminder Worker
    startSocialScheduler();

    const app = createApp();

    const server = app.listen(config.port, () => {
      console.log(`===============================================`);
      console.log(`  Kiaan AI Backend Server Running`);
      console.log(`  Port: http://localhost:${config.port}`);
      console.log(`  Health Check: http://localhost:${config.port}/api/health`);
      console.log(`  AI Provider: ${config.ai.provider}`);
      console.log(`===============================================`);
    });

    const shutdown = async (signal) => {
      console.log(`\n[Shutdown] Received ${signal}, closing server gracefully...`);
      server.close(async () => {
        stopSocialScheduler();
        await closeAllQueueServices();
        await disconnectPrisma();
        await closePool();
        console.log('[Shutdown] Database connections closed. Process exited.');
        process.exit(0);
      });
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  } catch (err) {
    console.error('[Fatal Startup Error]', err);
    process.exit(1);
  }
}

bootstrap();
