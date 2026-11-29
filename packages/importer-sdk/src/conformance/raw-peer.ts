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
 * Raw protocol peers for conformance tests: they forge frames byte by byte,
 * so tests can send what a correct peer never would (fragments, coalesced
 * frames, over-limit lengths, wrong sequence numbers, late terminals).
 */

import type { ProtocolStreams } from '../protocol/channel.js';
import { encodeFrame, FrameDecoder } from '../protocol/framing.js';
import { IMPORTER_PROTOCOL } from '../protocol/messages.js';

export interface RawMessage {
  type: string;
  seq: number;
  requestId: string;
  operationId: string;
  body: Record<string, unknown>;
}

export interface RawPeer {
  /** Messages received so far, in order. */
  readonly received: RawMessage[];
  /** Encode a message with the next sequence number (or `seq`) without sending it. */
  frame(type: string, body: unknown, overrides?: { seq?: number; requestId?: string; operationId?: string }): Buffer;
  /** Encode and send a message. */
  send(type: string, body: unknown, overrides?: { seq?: number; requestId?: string; operationId?: string }): void;
  /** Send raw bytes. */
  write(bytes: Uint8Array): void;
  /** Wait for the next message of `type` (or any type), up to `timeoutMs`. */
  next(type?: string, timeoutMs?: number): Promise<RawMessage>;
  /** Resolves when the other side closed its output. */
  readonly ended: Promise<void>;
  end(): void;
}

export function createRawPeer(streams: ProtocolStreams, operationId = 'op-1', maxFrameBytes = 64 * 1024 * 1024): RawPeer {
  const decoder = new FrameDecoder(maxFrameBytes);
  const received: RawMessage[] = [];
  let cursor = 0;
  let seq = 0;
  const waiters: Array<() => void> = [];
  let resolveEnded!: () => void;
  const ended = new Promise<void>((r) => { resolveEnded = r; });
  let lastRequestId = '';

  streams.input.on('data', (chunk: Buffer) => {
    for (const f of decoder.push(chunk)) {
      const m = f.value as RawMessage;
      received.push(m);
      if (typeof m.requestId === 'string' && m.requestId) lastRequestId = m.requestId;
    }
    for (const w of waiters.splice(0)) w();
  });
  const onEnd = (): void => { resolveEnded(); for (const w of waiters.splice(0)) w(); };
  streams.input.on('end', onEnd);
  streams.input.on('close', onEnd);
  streams.input.on('error', onEnd);
  streams.output.on('error', () => {});

  const peer: RawPeer = {
    received,
    frame(type, body, o = {}) {
      const s = o.seq ?? seq + 1;
      if (o.seq === undefined) seq = s;
      return encodeFrame({
        protocol: IMPORTER_PROTOCOL,
        operationId: o.operationId ?? operationId,
        requestId: o.requestId ?? lastRequestId,
        seq: s,
        type,
        body,
      }, maxFrameBytes);
    },
    send(type, body, o) {
      peer.write(peer.frame(type, body, o));
    },
    write(bytes) {
      if (!streams.output.writableEnded && !streams.output.destroyed) streams.output.write(bytes);
    },
    async next(type, timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        while (cursor < received.length) {
          const m = received[cursor++]!;
          if (!type || m.type === type) return m;
        }
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`timed out waiting for ${type ?? 'a message'}`);
        let ended = false;
        await Promise.race([
          new Promise<void>((r) => waiters.push(r)),
          new Promise<void>((r) => setTimeout(r, left)),
          peer.ended.then(() => { ended = true; }),
        ]);
        if (ended && cursor >= received.length) throw new Error(`the stream ended before ${type ?? 'a message'}`);
      }
    },
    ended,
    end() {
      if (!streams.output.writableEnded) streams.output.end();
    },
  };
  return peer;
}
