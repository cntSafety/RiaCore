/*
 * Copyright (c) Samir Sarkic and Simon Roth
 *
 * This file is part of RiaCore.
 *
 * RiaCore is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 */
/**
 * Length-prefixed frames of `ria-importer/1`.
 *
 * A frame is a four-byte unsigned big-endian payload length followed by that
 * many bytes of UTF-8 JSON. The decoder:
 *
 * - rejects a length above its limit as soon as the four header bytes are in,
 *   before it allocates the payload or parses any JSON;
 * - rejects a zero length, invalid UTF-8 and a payload that is not JSON;
 * - holds at most one incomplete frame (header plus at most the limit), so a
 *   sender cannot grow its buffers beyond the limit.
 *
 * Frames may arrive split across any number of chunks (fragmented) or several
 * in one chunk (coalesced); both decode identically.
 */

import { ProtocolError } from './messages.js';

export const FRAME_HEADER_BYTES = 4;
/** The largest length a four-byte header can express. */
const MAX_HEADER_LENGTH = 0xffffffff;

/** Encode one JSON value as a frame. Throws when the payload exceeds `maxFrameBytes`. */
export function encodeFrame(value: unknown, maxFrameBytes: number): Buffer {
  return encodeJsonFrame(JSON.stringify(value), maxFrameBytes);
}

/** Encode already-serialized JSON text as a frame. */
export function encodeJsonFrame(json: string, maxFrameBytes: number): Buffer {
  const payloadBytes = Buffer.byteLength(json, 'utf8');
  if (payloadBytes === 0) throw new ProtocolError('cannot send an empty frame');
  if (payloadBytes > maxFrameBytes || payloadBytes > MAX_HEADER_LENGTH) {
    throw new ProtocolError(`frame of ${payloadBytes} bytes exceeds the limit of ${maxFrameBytes} bytes`, 'frame-too-large');
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payloadBytes);
  frame.writeUInt32BE(payloadBytes, 0);
  frame.write(json, FRAME_HEADER_BYTES, 'utf8');
  return frame;
}

export interface DecodedFrame {
  value: unknown;
  /** Payload length in bytes (the header excluded); credits count this. */
  bytes: number;
}

export class FrameDecoder {
  private readonly chunks: Buffer[] = [];
  private buffered = 0;
  /** Payload length of the frame being assembled, once its header is in. */
  private pending: number | null = null;
  private failed = false;
  private readonly utf8 = new TextDecoder('utf-8', { fatal: true });

  constructor(private readonly maxFrameBytes: number) {}

  /** Bytes held for an incomplete frame. */
  get bufferedBytes(): number {
    return this.buffered;
  }

  /**
   * Add received bytes and return every frame they complete. After a
   * `ProtocolError` the decoder stays failed: the stream is unusable.
   */
  push(chunk: Uint8Array): DecodedFrame[] {
    if (this.failed) throw new ProtocolError('the frame stream already failed');
    if (chunk.length === 0) return [];
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length));
    this.buffered += chunk.length;
    const frames: DecodedFrame[] = [];
    try {
      for (;;) {
        if (this.pending === null) {
          if (this.buffered < FRAME_HEADER_BYTES) break;
          const length = this.take(FRAME_HEADER_BYTES).readUInt32BE(0);
          if (length === 0) throw new ProtocolError('received an empty frame');
          // Checked before the payload is allocated or parsed.
          if (length > this.maxFrameBytes) {
            throw new ProtocolError(`frame of ${length} bytes exceeds the limit of ${this.maxFrameBytes} bytes`, 'frame-too-large');
          }
          this.pending = length;
        }
        if (this.buffered < this.pending) break;
        const payload = this.take(this.pending);
        const bytes = this.pending;
        this.pending = null;
        frames.push({ value: this.parse(payload), bytes });
      }
    } catch (err) {
      this.failed = true;
      this.chunks.length = 0;
      this.buffered = 0;
      throw err;
    }
    return frames;
  }

  /** True when the stream ended in the middle of a frame. */
  get hasPartialFrame(): boolean {
    return this.buffered > 0 || this.pending !== null;
  }

  private parse(payload: Buffer): unknown {
    let text: string;
    try {
      text = this.utf8.decode(payload);
    } catch {
      throw new ProtocolError('frame payload is not valid UTF-8', 'invalid-utf8');
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new ProtocolError('frame payload is not valid JSON', 'invalid-json');
    }
  }

  /** Remove exactly `n` buffered bytes (n <= buffered). */
  private take(n: number): Buffer {
    const first = this.chunks[0]!;
    if (first.length >= n) {
      const out = first.subarray(0, n);
      if (first.length === n) this.chunks.shift();
      else this.chunks[0] = first.subarray(n);
      this.buffered -= n;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let filled = 0;
    while (filled < n) {
      const head = this.chunks[0]!;
      const need = n - filled;
      if (head.length <= need) {
        head.copy(out, filled);
        filled += head.length;
        this.chunks.shift();
      } else {
        head.copy(out, filled, 0, need);
        this.chunks[0] = head.subarray(need);
        filled += need;
      }
    }
    this.buffered -= n;
    return out;
  }
}
