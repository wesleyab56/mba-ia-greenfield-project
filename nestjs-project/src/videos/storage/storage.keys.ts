/**
 * Deterministic object-storage key builders for the TD-11 layout: one private
 * bucket, one prefix per video derived from its public id. The upload handshake
 * (API) and the processing worker both build keys through these helpers, so they
 * can never disagree on where a video's media lives.
 */

export const VIDEO_KEY_ROOT = 'videos';

// Object names under a video's prefix.
const ORIGINAL_OBJECT_NAME = 'original';
const THUMBNAIL_OBJECT_NAME = 'thumbnail.jpg';

// Namespace reserved for test fixtures, so a suite never writes near a real video.
const TEST_NAMESPACE = 'test';

/** Prefix shared by every object belonging to one video: `videos/{public_id}`. */
export function videoPrefix(publicId: string): string {
  return `${VIDEO_KEY_ROOT}/${publicId}`;
}

/** Key of a video's original media: `videos/{public_id}/original`. */
export function originalStorageKey(publicId: string): string {
  return `${videoPrefix(publicId)}/${ORIGINAL_OBJECT_NAME}`;
}

/** Key of a video's generated thumbnail: `videos/{public_id}/thumbnail.jpg`. */
export function thumbnailStorageKey(publicId: string): string {
  return `${videoPrefix(publicId)}/${THUMBNAIL_OBJECT_NAME}`;
}

/**
 * Public id a test suite uses for its fixtures: `test-{suite}-{suffix}`. Used
 * with the key builders it places objects under `videos/test-{suite}-...`, so
 * `suiteStoragePrefix` is a common prefix the suite can list and delete by.
 */
export function testPublicId(suite: string, suffix: string | number): string {
  return `${TEST_NAMESPACE}-${suite}-${suffix}`;
}

/**
 * Per-suite key prefix for test isolation. A suite creates only objects whose
 * keys start with this string and deletes exactly them, so one run cannot see,
 * or wipe, another suite's fixtures or a real video's objects. The SI-03.10
 * storage-isolation helper adopts this builder as the shared prefix mechanism.
 */
export function suiteStoragePrefix(suite: string): string {
  return `${VIDEO_KEY_ROOT}/${TEST_NAMESPACE}-${suite}-`;
}
