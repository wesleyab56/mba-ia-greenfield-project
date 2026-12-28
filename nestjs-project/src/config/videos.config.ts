import { registerAs } from '@nestjs/config';

const DEFAULT_ALLOWED_CONTENT_TYPES =
  'video/mp4, video/quicktime, video/x-matroska, video/webm, video/x-msvideo, video/mpeg';

export default registerAs('videos', () => ({
  maxSizeBytes: parseInt(process.env.VIDEO_MAX_SIZE_BYTES || '10737418240', 10),
  uploadPartSizeBytes: parseInt(
    process.env.VIDEO_UPLOAD_PART_SIZE_BYTES || '67108864',
    10,
  ),
  allowedContentTypes: (
    process.env.VIDEO_ALLOWED_CONTENT_TYPES ?? DEFAULT_ALLOWED_CONTENT_TYPES
  )
    .split(',')
    .map((contentType) => contentType.trim())
    .filter((contentType) => contentType.length > 0),
  thumbnailWidth: parseInt(process.env.VIDEO_THUMBNAIL_WIDTH || '1280', 10),
  thumbnailQuality: parseInt(process.env.VIDEO_THUMBNAIL_QUALITY || '2', 10),
  processingMaxAttempts: parseInt(
    process.env.VIDEO_PROCESSING_MAX_ATTEMPTS || '3',
    10,
  ),
}));
