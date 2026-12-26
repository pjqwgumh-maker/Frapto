// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { createMemoryTransportPair } from './memory';
import type { TransportCloseInfo } from './transport';

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const text = (b: Uint8Array): string => new TextDecoder().decode(b);
const tick = async (n = 5): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

describe('createMemoryTransportPair', () => {
  it('delivers what one end writes to the other, in order, and not back to the writer', async () => {
    const [a, b] = createMemoryTransportPair();
    const atA: string[] = [];
    const atB: string[] = [];
    a.onData((c) => atA.push(text(c)));
    b.onData((c) => atB.push(text(c)));
    a.write(bytes('one'));
    a.write(bytes('two'));
    b.write(bytes('back'));
    await tick();
    expect(atB).toEqual(['one', 'two']);
    expect(atA).toEqual(['back']);
  });

  it('copies the chunk: changing it after write changes nothing', async () => {
    const [a, b] = createMemoryTransportPair();
    const got: string[] = [];
    b.onData((c) => got.push(text(c)));
    const chunk = bytes('abc');
    a.write(chunk);
    chunk.fill(0x7a);
    await tick();
    expect(got).toEqual(['abc']);
  });

  it('keeps data that arrives before the reader is registered', async () => {
    const [a, b] = createMemoryTransportPair();
    a.write(bytes('early'));
    await tick();
    const got: string[] = [];
    b.onData((c) => got.push(text(c)));
    await tick();
    expect(got).toEqual(['early']);
  });

  it('says "full" past the high-water mark and calls the drain callback once when it is empty again', async () => {
    const [a, b] = createMemoryTransportPair({ highWaterBytes: 8 });
    const got: string[] = [];
    b.onData((c) => got.push(text(c)));
    expect(a.write(bytes('1234'))).toBe(true);
    expect(a.write(bytes('56789'))).toBe(false);
    let drains = 0;
    a.onDrain(() => void drains++);
    expect(drains).toBe(0);
    await tick();
    expect(drains).toBe(1);
    expect(got.join('')).toBe('123456789');
    await tick();
    expect(drains).toBe(1);
    expect(a.write(bytes('x'))).toBe(true);
  });

  it('close(): the other end sees eof after the data written before it; the closing end sees it too, once', async () => {
    const [a, b] = createMemoryTransportPair();
    const log: string[] = [];
    b.onData((c) => log.push(`data:${text(c)}`));
    b.onClose((i: TransportCloseInfo) => log.push(`b:${i.reason}`));
    a.onClose((i: TransportCloseInfo) => log.push(`a:${i.reason}`));
    a.write(bytes('last'));
    a.close();
    a.close();
    await tick();
    expect(log).toEqual(['data:last', 'b:eof', 'a:eof']);
  });

  it('write after close is dropped and never throws; a late onClose still fires', async () => {
    const [a, b] = createMemoryTransportPair();
    const got: string[] = [];
    b.onData((c) => got.push(text(c)));
    a.close();
    await tick();
    expect(() => a.write(bytes('late'))).not.toThrow();
    expect(() => b.write(bytes('late'))).not.toThrow();
    await tick();
    expect(got).toEqual([]);
    const reasons: string[] = [];
    b.onClose((i) => reasons.push(i.reason));
    await tick();
    expect(reasons).toEqual(['eof']);
  });

  it('a callback that throws does not break the pipe', async () => {
    const [a, b] = createMemoryTransportPair();
    const got: string[] = [];
    let first = true;
    b.onData((c) => {
      if (first) {
        first = false;
        throw new Error('boom');
      }
      got.push(text(c));
    });
    a.write(bytes('1'));
    a.write(bytes('2'));
    await tick();
    expect(got).toEqual(['2']);
  });

  it('many small writes are delivered in order without a quadratic queue', async () => {
    const [a, b] = createMemoryTransportPair({ highWaterBytes: 1 << 30 });
    let n = 0;
    let inOrder = true;
    b.onData((c) => {
      if (c[0] !== n % 251) inOrder = false;
      n++;
    });
    for (let i = 0; i < 200_000; i++) a.write(Uint8Array.of(i % 251));
    await tick();
    expect(n).toBe(200_000);
    expect(inOrder).toBe(true);
  });
});
