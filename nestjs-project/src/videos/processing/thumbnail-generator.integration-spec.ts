import { ConfigModule } from '@nestjs/config';
import type { ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import videosConfig from '../../config/videos.config';
import { ThumbnailGenerator, thumbnailTimestamp } from './thumbnail-generator';

// Integration: exercises the real ffmpeg binary the worker image ships with (TD-05).
// The fixture is generated with ffmpeg during setup and removed in `afterAll`.
const FIXTURE_DURATION_SECONDS = 2;
const FIXTURE_WIDTH = 320;
const FIXTURE_HEIGHT = 240;

// The JPEG start-of-image marker, proving the output is a real image, not empty bytes.
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

describe('ThumbnailGenerator (integration)', () => {
  let module: TestingModule;
  let generator: ThumbnailGenerator;
  let config: ConfigType<typeof videosConfig>;
  let workDir: string;
  let videoPath: string;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, load: [videosConfig] })],
      providers: [ThumbnailGenerator],
    }).compile();
    generator = module.get(ThumbnailGenerator);
    config = module.get<ConfigType<typeof videosConfig>>(videosConfig.KEY);

    workDir = await mkdtemp(join(tmpdir(), 'thumbnail-generator-'));
    videoPath = join(workDir, 'fixture.mp4');
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        `testsrc=duration=${FIXTURE_DURATION_SECONDS}:size=${FIXTURE_WIDTH}x${FIXTURE_HEIGHT}:rate=15`,
        '-pix_fmt',
        'yuv420p',
        '-c:v',
        'libx264',
        videoPath,
      ],
      { stdio: 'ignore' },
    );
  }, 30000);

  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
    await module?.close();
  });

  it('produces a non-empty JPEG scaled to the configured width', async () => {
    const outputPath = join(workDir, 'thumbnail.jpg');

    await generator.generate(videoPath, FIXTURE_DURATION_SECONDS, outputPath);

    const info = await stat(outputPath);
    console.log('[ffmpeg] thumbnail bytes:', info.size);
    expect(info.size).toBeGreaterThan(0);

    const bytes = await readFile(outputPath);
    expect(bytes.subarray(0, 3)).toEqual(JPEG_MAGIC);

    // The frame really is the configured width and keeps the aspect ratio; ffprobe
    // reads the generated image back, so this is not inferred from the command.
    const raw = execFileSync(
      'ffprobe',
      ['-v', 'quiet', '-print_format', 'json', '-show_streams', outputPath],
      { encoding: 'utf8' },
    );
    const { streams } = JSON.parse(raw) as {
      streams: { width: number; height: number }[];
    };
    expect(streams[0].width).toBe(config.thumbnailWidth);
    expect(streams[0].height).toBe(
      (config.thumbnailWidth * FIXTURE_HEIGHT) / FIXTURE_WIDTH,
    );
  });

  it('clamps the frame timestamp so it never lands beyond the media', () => {
    // `format.duration` short (2s): the proportional 0.2s is raised to the 1s floor.
    expect(thumbnailTimestamp(FIXTURE_DURATION_SECONDS)).toBe(1);
    // A long video keeps the proportional offset, capped at the 10s ceiling.
    expect(thumbnailTimestamp(100)).toBe(10);
    // A very short video is clamped to `duration - 0.1`, never negative.
    expect(thumbnailTimestamp(0.5)).toBeCloseTo(0.4);
    expect(thumbnailTimestamp(0)).toBe(0);
  });

  it('falls back to -ss 0 instead of returning an empty file when the seek overshoots', async () => {
    const outputPath = join(workDir, 'thumbnail-overshoot.jpg');

    // A duration larger than the fixture makes the first attempt seek past the real
    // end — ffmpeg reports that as success but writes nothing. The `-ss 0` retry must
    // recover a real frame rather than surface the empty output.
    await generator.generate(videoPath, 100, outputPath);

    const info = await stat(outputPath);
    expect(info.size).toBeGreaterThan(0);

    const bytes = await readFile(outputPath);
    expect(bytes.subarray(0, 3)).toEqual(JPEG_MAGIC);
  });
});
