import { Injectable, Logger } from '@nestjs/common';
import { spawn } from 'node:child_process';

/**
 * The subset of an ffprobe result the phase persists (TD-04). Every field is a
 * `number` or `null` because ffprobe reports numerics as strings that may be
 * `"N/A"`; the parsing below is the boundary that turns them into numbers.
 */
export interface VideoMetadata {
  /** Authoritative duration, taken from `format.duration` (seconds). */
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  videoCodec: string | null;
  /** Container bit rate (`format.bit_rate`), not the elementary stream's. */
  bitRate: number | null;
  /** Total container size in bytes (`format.size`). */
  sizeBytes: number | null;
  containerFormat: string | null;
  streamCount: number | null;
}

/**
 * Raised when ffprobe cannot read the file — a corrupt or non-video input, or a
 * missing binary. It carries a fixed, redacted message: the raw stderr and the file
 * path must never reach persistence or a log that a caller reads back.
 */
export class MetadataExtractionException extends Error {
  constructor() {
    super('Video metadata could not be extracted');
    this.name = 'MetadataExtractionException';
  }
}

/** The exact invocation the phase fixes (TD-04 / library-refs): JSON on stdout. */
const FFPROBE_ARGS = [
  '-v',
  'quiet',
  '-print_format',
  'json',
  '-show_format',
  '-show_streams',
];

@Injectable()
export class MetadataExtractor {
  private readonly logger = new Logger(MetadataExtractor.name);

  /** Probe a local file and return the persisted field set. */
  async extract(filePath: string): Promise<VideoMetadata> {
    const stdout = await this.runFfprobe(filePath);

    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      // ffprobe's `-print_format json` always emits valid JSON on success, so an
      // unparseable payload means the run did not really succeed.
      throw new MetadataExtractionException();
    }

    return parseFfprobeOutput(parsed);
  }

  private runFfprobe(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      // stderr is discarded: `-v quiet` silences it, and piping it into the message
      // would carry the file path and ffmpeg internals out of this boundary.
      const child = spawn('ffprobe', [...FFPROBE_ARGS, filePath], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });

      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });

      child.on('error', () => reject(new MetadataExtractionException()));
      child.on('close', (code) => {
        if (code !== 0) {
          reject(new MetadataExtractionException());
          return;
        }
        resolve(stdout);
      });
    });
  }
}

/**
 * Turn ffprobe's JSON into the typed field set. Kept as a pure, exported function
 * so the parsing rules — string-typed numerics, `"N/A"`, the `"0/0"` frame-rate
 * rational, and the `format.duration` precedence — are exercised without a binary.
 */
export function parseFfprobeOutput(probe: unknown): VideoMetadata {
  const root = asRecord(probe);
  const format = asRecord(root?.format);
  const videoStream = firstVideoStream(root?.streams);

  return {
    // `format.duration` is authoritative: `streams[].duration` is frequently absent
    // (MKV/MPEG-TS) and, when present, describes only the elementary stream.
    durationSeconds: parseNumeric(format?.duration),
    width: parseNumeric(videoStream?.width),
    height: parseNumeric(videoStream?.height),
    videoCodec: parseString(videoStream?.codec_name),
    bitRate: parseNumeric(format?.bit_rate),
    sizeBytes: parseNumeric(format?.size),
    containerFormat: parseString(format?.format_name),
    streamCount: parseNumeric(format?.nb_streams),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function firstVideoStream(streams: unknown): Record<string, unknown> | null {
  if (!Array.isArray(streams)) {
    return null;
  }
  for (const stream of streams) {
    const record = asRecord(stream);
    if (record?.codec_type === 'video') {
      return record;
    }
  }
  return null;
}

// ffprobe reports every numeric as a string; `"N/A"`, an empty string, an absent
// field and a null all collapse to `null` instead of `NaN`, so a consumer never
// persists a poison value into a numeric column.
function parseNumeric(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string') {
    return null;
  }
  // `r_frame_rate` is a rational like "30/1" — and can be "0/0". `Number()` on it
  // yields NaN, so a rational is resolved by dividing its parts instead of being
  // coerced; a zero denominator is treated as unknown rather than Infinity.
  if (value.includes('/')) {
    const [numerator, denominator] = value.split('/').map(Number);
    if (!denominator || !Number.isFinite(numerator)) {
      return null;
    }
    const ratio = numerator / denominator;
    return Number.isFinite(ratio) ? ratio : null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function parseString(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value === 'N/A') {
    return null;
  }
  return value;
}
