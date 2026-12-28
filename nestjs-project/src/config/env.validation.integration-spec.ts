import { envValidationSchema } from './env.validation';

const requiredEnv = {
  DB_USERNAME: 'user',
  DB_PASSWORD: 'pass',
  DB_NAME: 'db',
  JWT_SECRET: 'secret',
  JWT_REFRESH_SECRET: 'refresh-secret',
  STORAGE_ACCESS_KEY: 'streamtube',
  STORAGE_SECRET_KEY: 'streamtube-secret',
};

const validate = (env: Record<string, string>) =>
  envValidationSchema.validate(
    { ...requiredEnv, ...env },
    { allowUnknown: true, abortEarly: false },
  );

describe('envValidationSchema — SWAGGER_ENABLED', () => {
  it('should reject SWAGGER_ENABLED with an invalid value', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'invalid' });
    expect(error).toBeDefined();
    expect(error!.message).toContain('SWAGGER_ENABLED');
  });

  it('should accept SWAGGER_ENABLED=true', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'true' });
    expect(error).toBeUndefined();
  });

  it('should accept SWAGGER_ENABLED=false', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'false' });
    expect(error).toBeUndefined();
  });

  it('should apply default false when SWAGGER_ENABLED is not set', () => {
    const { value, error } = validate({});
    expect(error).toBeUndefined();
    expect(value.SWAGGER_ENABLED).toBe('false');
  });
});

describe('envValidationSchema — storage keys', () => {
  it('should apply the documented defaults when only the storage credentials are set', () => {
    const { value, error } = validate({});
    expect(error).toBeUndefined();
    expect(value.STORAGE_ENDPOINT).toBe('http://storage:9000');
    expect(value.STORAGE_REGION).toBe('us-east-1');
    expect(value.STORAGE_BUCKET).toBe('streamtube');
    expect(value.STORAGE_FORCE_PATH_STYLE).toBe('true');
    expect(value.STORAGE_PRESIGN_EXPIRATION_SECONDS).toBe(3600);
  });

  it('should fail validation when STORAGE_ACCESS_KEY is absent', () => {
    const env: Record<string, string> = { ...requiredEnv };
    delete env.STORAGE_ACCESS_KEY;

    const { error } = envValidationSchema.validate(env, {
      allowUnknown: true,
      abortEarly: false,
    });

    expect(error).toBeDefined();
    expect(error!.message).toContain('STORAGE_ACCESS_KEY');
  });

  it('should fail validation when STORAGE_SECRET_KEY is absent', () => {
    const env: Record<string, string> = { ...requiredEnv };
    delete env.STORAGE_SECRET_KEY;

    const { error } = envValidationSchema.validate(env, {
      allowUnknown: true,
      abortEarly: false,
    });

    expect(error).toBeDefined();
    expect(error!.message).toContain('STORAGE_SECRET_KEY');
  });
});

describe('envValidationSchema — videos keys', () => {
  it('should apply the documented videos defaults', () => {
    const { value, error } = validate({});
    expect(error).toBeUndefined();
    expect(value.VIDEO_MAX_SIZE_BYTES).toBe(10737418240);
    expect(value.VIDEO_UPLOAD_PART_SIZE_BYTES).toBe(67108864);
    expect(value.VIDEO_ALLOWED_CONTENT_TYPES).toBe(
      'video/mp4, video/quicktime, video/x-matroska, video/webm, video/x-msvideo, video/mpeg',
    );
    expect(value.VIDEO_THUMBNAIL_WIDTH).toBe(1280);
    expect(value.VIDEO_THUMBNAIL_QUALITY).toBe(2);
    expect(value.VIDEO_PROCESSING_MAX_ATTEMPTS).toBe(3);
  });

  it('should reject a non-numeric VIDEO_MAX_SIZE_BYTES', () => {
    const { error } = validate({ VIDEO_MAX_SIZE_BYTES: 'not-a-number' });
    expect(error).toBeDefined();
    expect(error!.message).toContain('VIDEO_MAX_SIZE_BYTES');
  });

  it('should accept a numeric VIDEO_MAX_SIZE_BYTES override', () => {
    const { value, error } = validate({ VIDEO_MAX_SIZE_BYTES: '2048' });
    expect(error).toBeUndefined();
    expect(value.VIDEO_MAX_SIZE_BYTES).toBe(2048);
  });
});

describe('envValidationSchema — queue keys', () => {
  it('should apply the documented queue defaults and leave REDIS_PASSWORD optional', () => {
    const { value, error } = validate({});
    expect(error).toBeUndefined();
    expect(value.REDIS_HOST).toBe('redis');
    expect(value.REDIS_PORT).toBe(6379);
    expect(value.REDIS_PASSWORD).toBeUndefined();
    expect(value.VIDEO_QUEUE_NAME).toBe('video-processing');
  });
});
