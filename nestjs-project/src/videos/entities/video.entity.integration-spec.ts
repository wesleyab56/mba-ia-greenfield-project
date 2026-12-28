import { DataSource, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let channelRepository: Repository<Channel>;
  let userRepository: Repository<User>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    videoRepository = dataSource.getRepository(Video);
    channelRepository = dataSource.getRepository(Channel);
    userRepository = dataSource.getRepository(User);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;
  async function createChannel(): Promise<Channel> {
    const n = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `video_entity_${n}@example.com`,
        password: 'hashed',
      }),
    );
    return channelRepository.save(
      channelRepository.create({
        name: `owner ${n}`,
        nickname: `owner_${n}`,
        user_id: user.id,
      }),
    );
  }

  function draftFor(channel: Channel, publicId: string): Partial<Video> {
    return {
      channel_id: channel.id,
      public_id: publicId,
      title: 'A video',
      content_type: 'video/mp4',
    };
  }

  describe('status enum', () => {
    it('round-trips each of the four statuses', async () => {
      const channel = await createChannel();

      for (const status of Object.values(VideoStatus)) {
        const saved = await videoRepository.save(
          videoRepository.create({
            ...draftFor(channel, `status_${status}`),
            status,
          }),
        );

        const reloaded = await videoRepository.findOneByOrFail({
          id: saved.id,
        });
        expect(reloaded.status).toBe(status);
      }
    });

    it('rejects an unknown status through the PostgreSQL enum', async () => {
      const channel = await createChannel();

      const unknownStatus = 'archived' as VideoStatus;
      await expect(
        videoRepository.save(
          videoRepository.create({
            ...draftFor(channel, 'bad_status'),
            status: unknownStatus,
          }),
        ),
      ).rejects.toThrow();
    });

    it('defaults a new video to draft', async () => {
      const channel = await createChannel();

      const saved = await videoRepository.save(
        videoRepository.create(draftFor(channel, 'default_status')),
      );

      expect(saved.status).toBe(VideoStatus.Draft);
    });
  });

  describe('public_id uniqueness', () => {
    it('rejects a duplicate public_id', async () => {
      const channel = await createChannel();

      await videoRepository.save(
        videoRepository.create(draftFor(channel, 'duplicated_id')),
      );

      await expect(
        videoRepository.save(
          videoRepository.create(draftFor(channel, 'duplicated_id')),
        ),
      ).rejects.toThrow();
    });
  });

  describe('channel foreign key', () => {
    it('rejects a video pointing at a non-existent channel', async () => {
      await expect(
        videoRepository.save(
          videoRepository.create({
            channel_id: '00000000-0000-0000-0000-000000000000',
            public_id: 'orphan_video',
            title: 'Orphan',
          }),
        ),
      ).rejects.toThrow();
    });
  });

  describe('column mapping', () => {
    it('survives a jsonb metadata write/read', async () => {
      const channel = await createChannel();
      const metadata = {
        width: 1920,
        height: 1080,
        codec_name: 'h264',
        bit_rate: '5000000',
        size: 1048576,
        format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
        nb_streams: 2,
      };

      const saved = await videoRepository.save(
        videoRepository.create({
          ...draftFor(channel, 'metadata_video'),
          metadata,
        }),
      );

      const reloaded = await videoRepository.findOneByOrFail({ id: saved.id });
      expect(reloaded.metadata).toEqual(metadata);
    });

    it('returns bigint and numeric columns as numbers', async () => {
      const channel = await createChannel();

      const saved = await videoRepository.save(
        videoRepository.create({
          ...draftFor(channel, 'numeric_video'),
          size_bytes: 1073741824,
          duration_seconds: 12.345,
        }),
      );

      const reloaded = await videoRepository.findOneByOrFail({ id: saved.id });
      expect(typeof reloaded.size_bytes).toBe('number');
      expect(reloaded.size_bytes).toBe(1073741824);
      expect(typeof reloaded.duration_seconds).toBe('number');
      expect(reloaded.duration_seconds).toBeCloseTo(12.345);
    });

    it('leaves nullable columns null before the upload starts', async () => {
      const channel = await createChannel();

      const saved = await videoRepository.save(
        videoRepository.create(draftFor(channel, 'nullable_video')),
      );

      const reloaded = await videoRepository.findOneByOrFail({ id: saved.id });
      expect(reloaded.storage_key).toBeNull();
      expect(reloaded.multipart_upload_id).toBeNull();
      expect(reloaded.size_bytes).toBeNull();
      expect(reloaded.duration_seconds).toBeNull();
      expect(reloaded.metadata).toBeNull();
      expect(reloaded.processed_at).toBeNull();
    });
  });
});
