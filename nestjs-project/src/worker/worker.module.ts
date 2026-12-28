import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigType } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import appConfig from '../config/app.config';
import authConfig from '../config/auth.config';
import databaseConfig from '../config/database.config';
import mailConfig from '../config/mail.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { envValidationSchema } from '../config/env.validation';
import { UsersModule } from '../users/users.module';
import { Video } from '../videos/entities/video.entity';
import { VideoProcessingProcessor } from '../videos/processing/video-processing.processor';
import { MetadataExtractor } from '../videos/processing/metadata-extractor';
import { ThumbnailGenerator } from '../videos/processing/thumbnail-generator';
import { VideosModule } from '../videos/videos.module';
import {
  PROCESSING_JOB_BACKOFF,
  PROCESSING_JOBS_KEPT_ON_COMPLETE,
  PROCESSING_JOBS_KEPT_ON_FAIL,
} from '../videos/videos.constants';

/**
 * The worker's application root (TD-03, Option A). It is a second NestJS root that
 * reuses the API's conventions rather than forking them: the same config namespaces
 * and validation, the same database wiring, and the same Bull root the API publishes
 * through — so the worker writes to the same `videos` table through the same
 * repository and reads the same queue.
 *
 * It deliberately reuses `VideosModule` (the feature module) for the `Video`
 * repository conventions, the `StorageService` adapter and the queue registration,
 * and registers only the processing pieces the API does not own: the processor and
 * its two media helpers. No HTTP server is created for this root (`main.ts`).
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [
        appConfig,
        authConfig,
        databaseConfig,
        mailConfig,
        storageConfig,
        videosConfig,
        queueConfig,
      ],
      validationSchema: envValidationSchema,
      validationOptions: { allowUnknown: true, abortEarly: false },
    }),
    // The same database wiring as AppModule: `autoLoadEntities` collects the entities
    // each imported module registers via forFeature, so the worker sees `Video` (and
    // the `Channel` VideosModule pulls in) without a separate entity list.
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [databaseConfig.KEY],
      useFactory: (dbConfig: ConfigType<typeof databaseConfig>) => ({
        type: 'postgres',
        host: dbConfig.host,
        port: dbConfig.port,
        username: dbConfig.username,
        password: dbConfig.password,
        database: dbConfig.name,
        autoLoadEntities: true,
        synchronize: false,
      }),
    }),
    // The worker needs the `Video` repository injected into its processor; the API
    // got this through VideosModule, but a module's forFeature providers are not
    // re-exported, so the worker imports the feature registration directly.
    TypeOrmModule.forFeature([Video]),
    // The same Bull root as AppModule, so `@Processor` workers drain the queue the
    // API's producer publishes to (the queue itself is registered by VideosModule).
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [queueConfig.KEY],
      useFactory: (queue: ConfigType<typeof queueConfig>) => ({
        connection: {
          host: queue.host,
          port: queue.port,
          ...(queue.password ? { password: queue.password } : {}),
        },
        defaultJobOptions: {
          backoff: PROCESSING_JOB_BACKOFF,
          removeOnComplete: PROCESSING_JOBS_KEPT_ON_COMPLETE,
          removeOnFail: PROCESSING_JOBS_KEPT_ON_FAIL,
        },
      }),
    }),
    // VideosModule pulls `Channel` in through ChannelsModule; `Channel` carries a
    // relation to `User`, so the worker must register that entity too or TypeORM
    // cannot build the `Channel#user` metadata. `UsersModule` is the entity's owning
    // module, so it is imported whole rather than re-registered by hand.
    UsersModule,
    VideosModule,
  ],
  providers: [MetadataExtractor, ThumbnailGenerator, VideoProcessingProcessor],
})
export class WorkerModule {}
