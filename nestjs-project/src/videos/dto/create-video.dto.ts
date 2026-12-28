import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class CreateVideoDto {
  /** Human-readable title for the video. */
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title: string;

  /** The client's original filename. */
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  filename: string;

  /** Declared media content type; must be in the configured allowlist. */
  @IsString()
  @IsNotEmpty()
  content_type: string;

  /** Total size of the file in bytes. */
  @Type(() => Number)
  @IsInt()
  @Min(1)
  size_bytes: number;
}
