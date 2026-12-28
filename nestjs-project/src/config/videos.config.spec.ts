import videosConfig from './videos.config';

const VIDEO_ENV_KEYS = [
  'VIDEO_MAX_SIZE_BYTES',
  'VIDEO_UPLOAD_PART_SIZE_BYTES',
  'VIDEO_ALLOWED_CONTENT_TYPES',
  'VIDEO_THUMBNAIL_WIDTH',
  'VIDEO_THUMBNAIL_QUALITY',
  'VIDEO_PROCESSING_MAX_ATTEMPTS',
] as const;

const DEFAULT_ALLOWED_CONTENT_TYPES = [
  'video/mp4',
  'video/quicktime',
  'video/x-matroska',
  'video/webm',
  'video/x-msvideo',
  'video/mpeg',
];

describe('videosConfig', () => {
  const originalValues: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of VIDEO_ENV_KEYS) {
      originalValues[key] = process.env[key];
    }
  });

  beforeEach(() => {
    for (const key of VIDEO_ENV_KEYS) {
      delete process.env[key];
    }
  });

  afterAll(() => {
    for (const key of VIDEO_ENV_KEYS) {
      const value = originalValues[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('should apply the documented defaults when no VIDEO_* variable is set', () => {
    const config = videosConfig();

    expect(config.maxSizeBytes).toBe(10737418240);
    expect(config.uploadPartSizeBytes).toBe(67108864);
    expect(config.thumbnailWidth).toBe(1280);
    expect(config.thumbnailQuality).toBe(2);
    expect(config.processingMaxAttempts).toBe(3);
    expect(config.allowedContentTypes).toEqual(DEFAULT_ALLOWED_CONTENT_TYPES);
  });

  it('should honour overrides for the size cap, part size and attempts', () => {
    process.env.VIDEO_MAX_SIZE_BYTES = '1024';
    process.env.VIDEO_UPLOAD_PART_SIZE_BYTES = '5242880';
    process.env.VIDEO_PROCESSING_MAX_ATTEMPTS = '7';

    const config = videosConfig();

    expect(config.maxSizeBytes).toBe(1024);
    expect(config.uploadPartSizeBytes).toBe(5242880);
    expect(config.processingMaxAttempts).toBe(7);
  });

  it('should parse the allowed content types CSV into a trimmed, non-empty array', () => {
    process.env.VIDEO_ALLOWED_CONTENT_TYPES =
      'video/mp4, video/webm ,video/quicktime,';

    const config = videosConfig();

    expect(config.allowedContentTypes).toEqual([
      'video/mp4',
      'video/webm',
      'video/quicktime',
    ]);
  });
});
