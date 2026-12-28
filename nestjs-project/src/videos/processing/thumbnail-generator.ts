import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import videosConfig from '../../config/videos.config';

/**
 * Raised when no frame could be written to the output path — after the retry at
 * `-ss 0` also produced nothing. The message is fixed and redacted: it never
 * carries the file path or ffmpeg's stderr.
 */
export class ThumbnailGenerationException extends Error {
  constructor() {
    super('Thumbnail could not be generated');
    this.name = 'ThumbnailGenerationException';
  }
}

// TD-05 bounds: a proportional offset, clamped to a window that is guaranteed to
// land inside the media even for a very short video.
const MIN_OFFSET_SECONDS = 1;
const MAX_OFFSET_SECONDS = 10;
const PROPORTIONAL_FRACTION = 0.1;
// Leave a hair of duration before the end so the seek never lands on or past the
// final frame, where ffmpeg would emit an empty file and still report success.
const END_MARGIN_SECONDS = 0.1;

/**
 * The frame timestamp TD-05 fixes: `clamp(duration * 0.1, 1s, 10s)`, then clamped
 * to `duration - 0.1`. Exported as a pure function so the clamp boundaries are
 * asserted directly.
 */
export function thumbnailTimestamp(durationSeconds: number): number {
  const duration = Number.isFinite(durationSeconds) ? durationSeconds : 0;
  const proportional = duration * PROPORTIONAL_FRACTION;
  const withinWindow = Math.min(
    Math.max(proportional, MIN_OFFSET_SECONDS),
    MAX_OFFSET_SECONDS,
  );

  return Math.max(0, Math.min(withinWindow, duration - END_MARGIN_SECONDS));
}

/**
 * Extracts a single frame from a real video with `ffmpeg` (TD-05). The frame is
 * taken at a proportional offset (not the black opening frame), scaled to the
 * configured width, and written as one JPEG. If the first attempt produces nothing
 * — the known "seek past the end yields an empty file that ffmpeg reports as
 * success" trap — it retries at the very start before giving up.
 */
@Injectable()
export class ThumbnailGenerator {
  private readonly logger = new Logger(ThumbnailGenerator.name);

  constructor(
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  async generate(
    filePath: string,
    durationSeconds: number,
    outputPath: string,
  ): Promise<void> {
    const target = thumbnailTimestamp(durationSeconds);

    await this.extractFrame(filePath, target, outputPath);
    if (await this.hasContent(outputPath)) {
      return;
    }

    // The proportional offset produced nothing (an empty seek or a degenerate
    // duration). Retry at the start of the media before declaring failure.
    this.logger.warn(`Thumbnail frame at ${target}s was empty; retrying at 0s`);
    await this.extractFrame(filePath, 0, outputPath);
    if (!(await this.hasContent(outputPath))) {
      throw new ThumbnailGenerationException();
    }
  }

  private extractFrame(
    filePath: string,
    offsetSeconds: number,
    outputPath: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      // The exact command TD-05 fixes: `-ss` before `-i` is the fast, frame-accurate
      // path for a single frame; `-update 1` writes one file without the
      // "Use a pattern such as %03d" warning.
      const args = [
        '-y',
        '-ss',
        String(offsetSeconds),
        '-i',
        filePath,
        '-frames:v',
        '1',
        '-vf',
        `scale=${this.config.thumbnailWidth}:-2`,
        '-q:v',
        String(this.config.thumbnailQuality),
        '-update',
        '1',
        outputPath,
      ];

      const child = spawn('ffmpeg', args, {
        stdio: ['ignore', 'ignore', 'ignore'],
      });

      // A non-zero exit is not surfaced here: ffmpeg reports the empty-output trap
      // as success, and a genuine decode failure leaves no file either. Both are
      // detected by the zero-byte check in `generate`, so this only resolves the run.
      child.on('error', () => reject(new ThumbnailGenerationException()));
      child.on('close', () => resolve());
    });
  }

  private async hasContent(path: string): Promise<boolean> {
    try {
      const info = await stat(path);
      return info.size > 0;
    } catch {
      return false;
    }
  }
}
