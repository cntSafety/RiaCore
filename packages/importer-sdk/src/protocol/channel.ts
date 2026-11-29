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
 * One direction-pair of `ria-importer/1` frames over byte streams.
 *
 * The channel numbers outgoing messages, checks incoming sequence numbers,
 * protocol and operation ID, and hands each decoded message to its owner
 * synchronously, in order. Owners (the host session and the importer harness)
 * apply their state machines on top.
 *
 * Streams are plain Node streams, so the same code runs over the dedicated
 * pipes of an importer process (plan WP7) and over an in-memory loopback.
 */

import type { Readable, Writable } from 'node:stream';
import { encodeJsonFrame, FrameDecoder, FRAME_HEADER_BYTES } from './framing.js';
import { IMPORTER_PROTOCOL, MAX_ID_LENGTH, ProtocolError, type Envelope } from './messages.js';

/** The envelope text before the body: `{"protocol":…,"body":`. */
function envelopePrefix(operationId: string, requestId: string, seq: number, type: string): string {
  return `{"protocol":${JSON.stringify(IMPORTER_PROTOCOL)},"operationId":${JSON.stringify(operationId)},` +
    `"requestId":${JSON.stringify(requestId)},"seq":${seq},"type":${JSON.stringify(type)},"body":`;
}

/**
 * Upper bound of the envelope bytes around a body, for credit and size
 * planning. IDs are bounded by `MAX_ID_LENGTH`.
 */

export const ENVELOPE_OVERHEAD_BYTES = 160 + 2 * 6 * MAX_ID_LENGTH;

export interface ProtocolStreams {
  /** Bytes from the peer. */
  input: Readable;
  /** Bytes to the peer. */
  output: Writable;
}

export interface ChannelEvents<M> {
  /** One validated message; `bytes` is its frame payload length. */
  message(message: M, bytes: number): void;
  /** A protocol failure on the input; the channel is closed. */
  failure(error: ProtocolError): void;
  /** The peer closed its output. `partial` is true when a frame was cut off. */
  end(partial: boolean): void;
}

export class ProtocolChannel<In extends Envelope, Out extends string> {
  private outSeq = 0;
  private inSeq = 0;
  /** Reading stopped: failure, peer end or `close`. */
  private closed = false;
  private outputEnded = false;
  private readonly decoder: FrameDecoder;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly streams: ProtocolStreams,
    private readonly operationId: () => string | null,
    private readonly parse: (value: unknown, operationId: string | null) => In,
    private readonly maxFrameBytes: () => number,
    private readonly events: ChannelEvents<In>,
    inputFrameLimit: number,
  ) {
    this.decoder = new FrameDecoder(inputFrameLimit);
    streams.input.on('data', this.onData);
    streams.input.on('end', this.onEnd);
    streams.input.on('close', this.onEnd);
    streams.input.on('error', this.onInputError);
    // A write after the peer went away raises EPIPE; it is reported as `end`.
    streams.output.on('error', () => this.onEnd());
  }

  /** Messages sent so far in this direction. */
  get sentCount(): number {
    return this.outSeq;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Encode and queue one message. Returns its sequence number and payload
   * size. Throws a `ProtocolError` when the frame exceeds the limit; nothing
   * is sent in that case and the sequence number is not consumed.
   */
  send(type: Out, body: unknown, requestId: string): { seq: number; bytes: number } {
    return this.sendSerialized(type, JSON.stringify(body), requestId);
  }

  /**
   * As `send`, with the body already serialized to JSON. Batches are
   * serialized once, measured, and sent without a second serialization.
   */
  sendSerialized(type: Out, bodyJson: string, requestId: string): { seq: number; bytes: number } {
    if (this.outputEnded) throw new ProtocolError('the channel is closed', 'closed');
    const operationId = this.operationId();
    if (!operationId) throw new ProtocolError('no operation is set', 'closed');
    const seq = this.outSeq + 1;
    const json = envelopePrefix(operationId, requestId, seq, type) + bodyJson + '}';
    const frame = encodeJsonFrame(json, this.maxFrameBytes());
    this.outSeq = seq;
    this.write(frame);
    return { seq, bytes: frame.length - FRAME_HEADER_BYTES };
  }

  /** Write raw bytes; used by `send` and by conformance tests that forge frames. */
  write(bytes: Uint8Array): void {
    const output = this.streams.output;
    this.writeChain = this.writeChain.then(() => new Promise<void>((resolve) => {
      if (output.destroyed || output.writableEnded) { resolve(); return; }
      if (output.write(bytes)) resolve();
      else {
        const done = (): void => { output.off('drain', done); output.off('close', done); resolve(); };
        output.on('drain', done);
        output.on('close', done);
      }
    }));
  }

  /** Resolves when every queued frame was handed to the output stream. */
  flush(): Promise<void> {
    return this.writeChain;
  }

  /** Stop reading and end the output after queued frames are written. */
  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.detach();
    }
    this.endOutput();
  }

  /** End the output after queued frames are written; reading continues. */
  endOutput(): void {
    if (this.outputEnded) return;
    this.outputEnded = true;
    void this.writeChain.then(() => {
      if (!this.streams.output.writableEnded && !this.streams.output.destroyed) this.streams.output.end();
    });
  }

  private detach(): void {
    this.streams.input.off('data', this.onData);
    this.streams.input.off('end', this.onEnd);
    this.streams.input.off('close', this.onEnd);
    // Keep an error listener so a late stream error is not unhandled.
    this.streams.input.off('error', this.onInputError);
    this.streams.input.on('error', () => {});
    // Discard whatever the peer still sends so its pipe cannot block it.
    this.streams.input.resume();
  }

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.closed) return;
    try {
      const frames = this.decoder.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
      for (const frame of frames) {
        if (this.closed) return;
        const message = this.parse(frame.value, this.operationId());
        if (message.seq !== this.inSeq + 1) {
          throw new ProtocolError(`sequence number ${message.seq} after ${this.inSeq}`, 'sequence');
        }
        this.inSeq = message.seq;
        this.events.message(message, frame.bytes);
      }
    } catch (err) {
      this.fail(err instanceof ProtocolError ? err : new ProtocolError(err instanceof Error ? err.message : String(err)));
    }
  };

  private readonly onEnd = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    this.events.end(this.decoder.hasPartialFrame);
  };

  private readonly onInputError = (): void => {
    this.onEnd();
  };

  private fail(error: ProtocolError): void {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    this.events.failure(error);
  }
}
