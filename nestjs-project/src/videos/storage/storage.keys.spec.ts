import {
  originalStorageKey,
  suiteStoragePrefix,
  testPublicId,
  thumbnailStorageKey,
  videoPrefix,
} from './storage.keys';

describe('storage key builders', () => {
  const publicId = 'abc123def456ghi789jk';

  it('builds the original key as videos/{public_id}/original', () => {
    expect(originalStorageKey(publicId)).toBe(`videos/${publicId}/original`);
  });

  it('builds the thumbnail key as videos/{public_id}/thumbnail.jpg', () => {
    expect(thumbnailStorageKey(publicId)).toBe(
      `videos/${publicId}/thumbnail.jpg`,
    );
  });

  it('prefixes every object of a video with its per-video prefix', () => {
    const prefix = videoPrefix(publicId);
    expect(prefix).toBe(`videos/${publicId}`);
    expect(originalStorageKey(publicId).startsWith(`${prefix}/`)).toBe(true);
    expect(thumbnailStorageKey(publicId).startsWith(`${prefix}/`)).toBe(true);
  });

  it('is deterministic — the same public id always yields the same keys', () => {
    expect(originalStorageKey(publicId)).toBe(originalStorageKey(publicId));
    expect(thumbnailStorageKey(publicId)).toBe(thumbnailStorageKey(publicId));
  });

  it('cannot collide between two different videos', () => {
    const other = 'zyx987wvu654tsr321qp';
    const keys = [
      originalStorageKey(publicId),
      thumbnailStorageKey(publicId),
      originalStorageKey(other),
      thumbnailStorageKey(other),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('derives a per-suite prefix that contains the suite test ids', () => {
    const suite = 'storage-adapter';
    const prefix = suiteStoragePrefix(suite);
    expect(prefix).toBe('videos/test-storage-adapter-');

    const firstKey = originalStorageKey(testPublicId(suite, 1));
    const secondKey = thumbnailStorageKey(testPublicId(suite, 2));
    expect(firstKey.startsWith(prefix)).toBe(true);
    expect(secondKey.startsWith(prefix)).toBe(true);
  });

  it('keeps two suites from sharing a prefix', () => {
    expect(suiteStoragePrefix('alpha')).not.toBe(suiteStoragePrefix('beta'));
    expect(
      originalStorageKey(testPublicId('alpha', 1)).startsWith(
        suiteStoragePrefix('beta'),
      ),
    ).toBe(false);
  });
});
