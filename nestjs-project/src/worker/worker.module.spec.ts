import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Video } from '../videos/entities/video.entity';
import { MetadataExtractor } from '../videos/processing/metadata-extractor';
import { ThumbnailGenerator } from '../videos/processing/thumbnail-generator';
import { VideoProcessingProcessor } from '../videos/processing/video-processing.processor';
import { StorageService } from '../videos/storage/storage.service';
import { WorkerModule } from './worker.module';

// The worker's root is a NestJS application context, so its module must compile and
// resolve every provider the processor needs without any HTTP server being booted.
// The database and Redis the module wires are the real ones from Compose; connecting
// is enough — this test reads no table.
describe('WorkerModule', () => {
  it('compiles and resolves its providers without booting HTTP', async () => {
    const module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    expect(module).toBeDefined();

    const processor: VideoProcessingProcessor = module.get(
      VideoProcessingProcessor,
    );
    expect(processor).toBeDefined();

    const metadataExtractor: MetadataExtractor = module.get(MetadataExtractor);
    expect(metadataExtractor).toBeDefined();

    const thumbnailGenerator: ThumbnailGenerator =
      module.get(ThumbnailGenerator);
    expect(thumbnailGenerator).toBeDefined();

    // Reused from the videos feature module rather than forked by the worker.
    const storage: StorageService = module.get(StorageService);
    expect(storage).toBeDefined();

    const videoRepository: Repository<Video> = module.get(
      getRepositoryToken(Video),
    );
    expect(videoRepository.target).toBe(Video);

    await module.close();
  }, 30000);
});
