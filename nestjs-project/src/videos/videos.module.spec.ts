import { BullModule } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { User } from '../users/entities/user.entity';
import { createTestDataSource } from '../test/create-test-data-source';
import { Video } from './entities/video.entity';
import { StorageService } from './storage/storage.service';
import { VideosModule } from './videos.module';

const ALL_ENTITIES = [User, Channel, Video];

describe('VideosModule', () => {
  it('compiles and resolves the Video repository and the storage adapter', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        // VideosModule now owns the queue registration (SI-03.7); the root it needs is
        // provided by AppModule in the real app, so the suite supplies it here.
        BullModule.forRoot({
          connection: {
            host: process.env.REDIS_HOST ?? 'redis',
            port: Number(process.env.REDIS_PORT ?? 6379),
          },
        }),
        VideosModule,
      ],
    }).compile();

    expect(module).toBeDefined();

    const videoRepository: Repository<Video> = module.get(
      getRepositoryToken(Video),
    );
    expect(videoRepository).toBeDefined();
    expect(videoRepository.target).toBe(Video);

    // The storage adapter is now a provider of this module — the consumer that was
    // missing since SI-03.5 — and it is exported for the worker module in SI-03.8.
    const storageService: StorageService = module.get(StorageService);
    expect(storageService).toBeDefined();

    await module.close();
  }, 30000);
});
