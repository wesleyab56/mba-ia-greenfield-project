import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

/**
 * The worker's bootstrap (TD-03). It creates a NestJS **application context** — not
 * an HTTP application — so the `@Processor` classes run with the same DI, config and
 * repository conventions as the API while no request listener is ever opened.
 *
 * `enableShutdownHooks()` installs the SIGTERM handlers so an in-flight FFmpeg job
 * drains before the process exits (a verified BullMQ requirement; the API root calls
 * the same method in `src/main.ts`).
 */
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['error', 'warn', 'log'],
  });
  app.enableShutdownHooks();
  new Logger('VideoWorker').log('Video worker is consuming the queue');
}

void bootstrap();
