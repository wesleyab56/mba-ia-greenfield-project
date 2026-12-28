import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChannelsModule } from '../channels/channels.module';
import { Video } from './entities/video.entity';
import { StorageService } from './storage/storage.service';
import { VideosController } from './videos.controller';
import { VideosQueueService } from './videos-queue.service';
import { VideosService } from './videos.service';
import { VIDEO_QUEUE_NAME } from './videos.constants';

@Module({
  imports: [
    TypeOrmModule.forFeature([Video]),
    ChannelsModule,
    // The processing queue the producer publishes to; the name comes from the queue
    // config namespace so it is never duplicated as a bare string (SI-03.7).
    BullModule.registerQueue({ name: VIDEO_QUEUE_NAME }),
  ],
  controllers: [VideosController],
  providers: [VideosService, StorageService, VideosQueueService],
  exports: [StorageService],
})
export class VideosModule {}
