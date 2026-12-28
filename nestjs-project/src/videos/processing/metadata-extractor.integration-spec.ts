import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MetadataExtractor, parseFfprobeOutput } from './metadata-extractor';

// Integration: exercises the real ffprobe binary the worker image ships with (TD-04).
// The fixture is generated with ffmpeg during setup — never committed as a binary —
// and removed in `afterAll`.
const FIXTURE_WIDTH = 320;
const FIXTURE_HEIGHT = 240;
const FIXTURE_DURATION_SECONDS = 2;

describe('MetadataExtractor (integration)', () => {
  let module: TestingModule;
  let extractor: MetadataExtractor;
  let workDir: string;
  let videoPath: string;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      providers: [MetadataExtractor],
    }).compile();
    extractor = module.get(MetadataExtractor);

    workDir = await mkdtemp(join(tmpdir(), 'metadata-extractor-'));
    videoPath = join(workDir, 'fixture.mp4');
    // A short synthetic video: 320x240 at 15fps for 2 seconds, H.264 in an mp4.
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

  it('reads duration, dimensions and codec from a real fixture', async () => {
    const metadata = await extractor.extract(videoPath);
    console.log('[ffprobe] metadata:', JSON.stringify(metadata));

    expect(metadata.width).toBe(FIXTURE_WIDTH);
    expect(metadata.height).toBe(FIXTURE_HEIGHT);
    expect(metadata.videoCodec).toBe('h264');
    // `format.duration` is authoritative and the synthetic video lasts ~2s.
    expect(metadata.durationSeconds).toBeGreaterThan(1.5);
    expect(metadata.durationSeconds).toBeLessThan(2.5);
    expect(metadata.sizeBytes).toBeGreaterThan(0);
  });

  it('parses ffprobe’s string-typed numerics into numbers', async () => {
    // The raw JSON proves the value arrives as a string; the extractor's output
    // proves it was parsed — the two together are the whole claim.
    const raw = execFileSync(
      'ffprobe',
      [
        '-v',
        'quiet',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        videoPath,
      ],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(raw) as { format: { duration: unknown } };
    expect(typeof parsed.format.duration).toBe('string');

    const metadata = await extractor.extract(videoPath);
    expect(typeof metadata.durationSeconds).toBe('number');
  });

  it('tolerates "N/A"-style values and the "0/0" frame-rate rational', async () => {
    // ffprobe cannot always determine a field (MKV/MPEG-TS streams report `"N/A"`,
    // and `r_frame_rate` can be the `"0/0"` rational). The parser is fed the exact
    // shape ffprobe emits in those cases and must not throw or produce NaN.
    const probe = {
      streams: [
        {
          codec_type: 'video',
          codec_name: 'h264',
          width: 640,
          height: 360,
          r_frame_rate: '0/0',
          duration: 'N/A',
        },
      ],
      format: {
        duration: 'N/A',
        bit_rate: 'N/A',
        size: '1200',
        nb_streams: 1,
        format_name: 'matroska,webm',
      },
    };

    const metadata = parseFfprobeOutput(probe);

    expect(metadata.durationSeconds).toBeNull();
    expect(metadata.bitRate).toBeNull();
    expect(metadata.width).toBe(640);
    expect(metadata.height).toBe(360);
    expect(metadata.videoCodec).toBe('h264');
    expect(metadata.sizeBytes).toBe(1200);
    expect(metadata.streamCount).toBe(1);
  });
});
