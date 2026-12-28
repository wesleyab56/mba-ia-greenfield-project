import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { QueryFailedError } from 'typeorm';
import {
  StorageObjectNotFoundException,
  UnsupportedMediaTypeException,
  VideoNotFoundException,
  VideoTooLargeException,
  VideoUploadIncompleteException,
  VideoUploadStateConflictException,
} from '../common/exceptions/domain.exception';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import type { CreateVideoDto } from './dto/create-video.dto';
import { Video, VideoStatus } from './entities/video.entity';
import { StorageService } from './storage/storage.service';
import { VideosQueueService } from './videos-queue.service';
import { VideosService } from './videos.service';

const VIDEO_CONFIG = {
  maxSizeBytes: 100,
  uploadPartSizeBytes: 40,
  allowedContentTypes: ['video/mp4', 'video/webm'],
  thumbnailWidth: 1280,
  thumbnailQuality: 2,
  processingMaxAttempts: 3,
};

const STORAGE_CONFIG = {
  endpoint: 'http://storage:9000',
  region: 'us-east-1',
  bucket: 'streamtube',
  accessKey: 'test-access-key',
  secretKey: 'test-secret-key',
  forcePathStyle: true,
  presignExpirationSeconds: 3600,
};

function makeUniqueError(): QueryFailedError {
  const err = new QueryFailedError('INSERT', [], new Error());
  (err as { code?: string; detail?: string }).code = '23505';
  (err as { code?: string; detail?: string }).detail =
    'Key (public_id)=(abc) already exists.';
  return err;
}

function makeVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    channel_id: 'channel-1',
    public_id: 'public-1',
    title: 'A video',
    status: VideoStatus.Draft,
    storage_key: 'videos/public-1/original',
    multipart_upload_id: 'upload-1',
    upload_part_size: 40,
    size_bytes: 80,
    content_type: 'video/mp4',
    thumbnail_key: null,
    duration_seconds: null,
    metadata: null,
    error_message: null,
    processed_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    channel: undefined as never,
    ...overrides,
  };
}

describe('VideosService', () => {
  let module: TestingModule;
  let service: VideosService;
  let repository: { create: jest.Mock; save: jest.Mock; findOne: jest.Mock };
  let storage: {
    createMultipartUpload: jest.Mock;
    presignUploadPart: jest.Mock;
    listParts: jest.Mock;
    completeMultipartUpload: jest.Mock;
    abortMultipartUpload: jest.Mock;
  };
  let queue: { enqueueProcessing: jest.Mock };

  beforeEach(async () => {
    repository = {
      create: jest.fn((value) => value),
      save: jest.fn((value) => Promise.resolve({ ...value, id: 'video-uuid' })),
      findOne: jest.fn(),
    };
    storage = {
      createMultipartUpload: jest.fn().mockResolvedValue('upload-1'),
      presignUploadPart: jest.fn().mockResolvedValue('https://signed/part'),
      listParts: jest.fn().mockResolvedValue([]),
      completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
      abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
    };
    queue = { enqueueProcessing: jest.fn().mockResolvedValue(undefined) };

    module = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: repository },
        { provide: StorageService, useValue: storage },
        { provide: VideosQueueService, useValue: queue },
        { provide: videosConfig.KEY, useValue: VIDEO_CONFIG },
        { provide: storageConfig.KEY, useValue: STORAGE_CONFIG },
      ],
    }).compile();

    service = module.get(VideosService);
  });

  afterEach(async () => {
    await module.close();
  });

  describe('createDraft', () => {
    const dto: CreateVideoDto = {
      title: 'A video',
      filename: 'a.mp4',
      content_type: 'video/mp4',
      size_bytes: 80,
    };

    it('rejects a size above the cap before contacting the storage', async () => {
      await expect(
        service.createDraft('channel-1', { ...dto, size_bytes: 101 }),
      ).rejects.toBeInstanceOf(VideoTooLargeException);

      expect(storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('rejects a content type outside the allowlist before contacting the storage', async () => {
      await expect(
        service.createDraft('channel-1', {
          ...dto,
          content_type: 'application/pdf',
        }),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);

      expect(storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('accepts a size at the cap and persists the draft with the handshake data', async () => {
      const result = await service.createDraft('channel-1', {
        ...dto,
        size_bytes: 100,
      });

      expect(storage.createMultipartUpload).toHaveBeenCalledTimes(1);
      expect(repository.save).toHaveBeenCalledTimes(1);
      expect(result.status).toBe(VideoStatus.Draft);
      expect(result.public_id).toEqual(expect.any(String));
      expect(result.upload.upload_id).toBe('upload-1');
      expect(result.upload.part_size).toBe(40);
      // ceil(100 / 40) = 3 parts.
      expect(result.upload.part_count).toBe(3);

      const saved = repository.save.mock.calls[0][0];
      expect(saved.channel_id).toBe('channel-1');
      expect(saved.multipart_upload_id).toBe('upload-1');
      expect(saved.storage_key).toBe(`videos/${result.public_id}/original`);
    });

    it('retries the public id on a unique-constraint violation', async () => {
      repository.save
        .mockRejectedValueOnce(makeUniqueError())
        .mockImplementationOnce((value) =>
          Promise.resolve({ ...value, id: 'video-uuid' }),
        );

      const result = await service.createDraft('channel-1', dto);

      // One upload created per attempt, with the first attempt's upload released.
      expect(storage.createMultipartUpload).toHaveBeenCalledTimes(2);
      expect(storage.abortMultipartUpload).toHaveBeenCalledTimes(1);

      const firstPublicId = repository.save.mock.calls[0][0].public_id;
      const secondPublicId = repository.save.mock.calls[1][0].public_id;
      expect(firstPublicId).not.toBe(secondPublicId);
      expect(result.public_id).toBe(secondPublicId);
    });
  });

  describe('state guard', () => {
    it('rejects signParts on a video that is no longer draft', async () => {
      repository.findOne.mockResolvedValue(
        makeVideo({ status: VideoStatus.Processing }),
      );

      await expect(
        service.signParts('video-id', 'channel-1', [1]),
      ).rejects.toBeInstanceOf(VideoUploadStateConflictException);
    });

    it('rejects completeUpload when the upload id has been cleared', async () => {
      repository.findOne.mockResolvedValue(
        makeVideo({ multipart_upload_id: null }),
      );

      await expect(
        service.completeUpload('video-id', 'channel-1', {
          parts: [{ part_number: 1, etag: 'etag-1' }],
        }),
      ).rejects.toBeInstanceOf(VideoUploadStateConflictException);
    });

    it('rejects abortUpload on a video that is no longer draft', async () => {
      repository.findOne.mockResolvedValue(
        makeVideo({ status: VideoStatus.Ready }),
      );

      await expect(
        service.abortUpload('video-id', 'channel-1'),
      ).rejects.toBeInstanceOf(VideoUploadStateConflictException);
    });
  });

  describe('getForChannel', () => {
    it('reports an unknown id as not found', async () => {
      repository.findOne.mockResolvedValue(null);

      await expect(
        service.getForChannel('video-id', 'channel-1'),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });

    it('reports another channel’s video as not found', async () => {
      repository.findOne.mockResolvedValue(
        makeVideo({ channel_id: 'other-channel' }),
      );

      await expect(
        service.getForChannel('video-id', 'channel-1'),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });
  });

  describe('completeUpload', () => {
    beforeEach(() => {
      repository.findOne.mockResolvedValue(makeVideo());
    });

    it('completes when the submitted parts match the stored parts, ignoring ETag quoting', async () => {
      // The storage returns the ETag quoted; the client sent it bare.
      storage.listParts.mockResolvedValue([
        { partNumber: 1, etag: '"abc"', size: 40 },
      ]);

      const result = await service.completeUpload('video-id', 'channel-1', {
        parts: [{ part_number: 1, etag: 'abc' }],
      });

      expect(storage.listParts).toHaveBeenCalledWith(
        'videos/public-1/original',
        'upload-1',
      );
      expect(storage.completeMultipartUpload).toHaveBeenCalledTimes(1);
      expect(result.status).toBe(VideoStatus.Draft);

      const saved = repository.save.mock.calls[0][0];
      expect(saved.multipart_upload_id).toBeNull();

      // The processing job is published only after the row is committed (TD-01).
      expect(queue.enqueueProcessing).toHaveBeenCalledTimes(1);
      expect(queue.enqueueProcessing.mock.calls[0][0].id).toBe(result.id);
      expect(repository.save.mock.invocationCallOrder[0]).toBeLessThan(
        queue.enqueueProcessing.mock.invocationCallOrder[0],
      );
    });

    it('rejects a tampered ETag without calling completeMultipartUpload', async () => {
      storage.listParts.mockResolvedValue([
        { partNumber: 1, etag: '"abc"', size: 40 },
      ]);

      await expect(
        service.completeUpload('video-id', 'channel-1', {
          parts: [{ part_number: 1, etag: 'wrong' }],
        }),
      ).rejects.toBeInstanceOf(VideoUploadIncompleteException);

      expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
    });

    it('rejects a submitted part the storage does not hold', async () => {
      storage.listParts.mockResolvedValue([
        { partNumber: 1, etag: '"abc"', size: 40 },
      ]);

      await expect(
        service.completeUpload('video-id', 'channel-1', {
          parts: [{ part_number: 2, etag: 'abc' }],
        }),
      ).rejects.toBeInstanceOf(VideoUploadIncompleteException);

      expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
    });

    it('rejects a submitted list that omits a part the storage holds', async () => {
      storage.listParts.mockResolvedValue([
        { partNumber: 1, etag: '"abc"', size: 40 },
        { partNumber: 2, etag: '"def"', size: 40 },
      ]);

      await expect(
        service.completeUpload('video-id', 'channel-1', {
          parts: [{ part_number: 1, etag: 'abc' }],
        }),
      ).rejects.toBeInstanceOf(VideoUploadIncompleteException);

      expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
    });

    it('maps an unknown upload reported by listParts to an incomplete upload', async () => {
      storage.listParts.mockRejectedValue(new StorageObjectNotFoundException());

      await expect(
        service.completeUpload('video-id', 'channel-1', {
          parts: [{ part_number: 1, etag: 'abc' }],
        }),
      ).rejects.toBeInstanceOf(VideoUploadIncompleteException);

      expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
    });
  });
});
