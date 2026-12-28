import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigType } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './auth/auth.module';
import appConfig from './config/app.config';
import authConfig from './config/auth.config';
import databaseConfig from './config/database.config';
import mailConfig from './config/mail.config';
import queueConfig from './config/queue.config';
import storageConfig from './config/storage.config';
import swaggerConfig from './config/swagger.config';
import videosConfig from './config/videos.config';
import { envValidationSchema } from './config/env.validation';
import { VideosModule } from './videos/videos.module';
import {
  PROCESSING_JOB_BACKOFF,
  PROCESSING_JOBS_KEPT_ON_COMPLETE,
  PROCESSING_JOBS_KEPT_ON_FAIL,
} from './videos/videos.constants';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [
        appConfig,
        authConfig,
        databaseConfig,
        mailConfig,
        swaggerConfig,
        storageConfig,
        videosConfig,
        queueConfig,
      ],
      validationSchema: envValidationSchema,
      validationOptions: { allowUnknown: true, abortEarly: false },
    }),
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
    // The shared BullMQ registration (TD-01): a global root, so every registered queue
    // inherits the connection and the default retry policy. The connection is built from
    // the queue config namespace and, because it is a plain options object rather than a
    // hand-built IORedis instance, bullmq sets `maxRetriesPerRequest = null` itself for
    // the blocking workers (library-refs, bullmq/ioredis).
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
    AuthModule,
    VideosModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
