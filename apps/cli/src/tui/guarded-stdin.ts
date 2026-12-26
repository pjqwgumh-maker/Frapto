// SPDX-License-Identifier: Apache-2.0
//
// The stdin Ink reads: the terminal's input, passed through the paste guard (paste-guard.ts) first. It stands in for
// the real stream where Ink looks (`isTTY`, `setRawMode`, `ref`, `unref`, `read`, `readable`), and the real stream
// stays what the caller owns (the caller restores it).
import { PassThrough, type Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createPasteGuard, type PasteGuard, type PasteGuardOptions } from './paste-guard.ts';

export type RealStdin = Readable & {
  isTTY?: boolean;
  setRawMode?: (on: boolean) => unknown;
  ref?: () => unknown;
  unref?: () => unknown;
};

export class GuardedStdin extends PassThrough {
  private readonly guard: PasteGuard;
  private readonly decoder = new StringDecoder('utf8');
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;
  private readonly onData = (chunk: Buffer | string): void => {
    if (this.disposed) return;
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    this.emit_(this.guard.feed(text, Date.now()));
    this.arm();
  };

  constructor(
    private readonly real: RealStdin,
    o: PasteGuardOptions = {},
  ) {
    super();
    this.setEncoding('utf8');
    this.guard = createPasteGuard(o);
    real.on('data', this.onData);
  }

  get isTTY(): boolean | undefined {
    return this.real.isTTY;
  }

  setRawMode(on: boolean): this {
    this.real.setRawMode?.(on);
    return this;
  }

  ref(): this {
    this.real.ref?.();
    return this;
  }

  unref(): this {
    this.real.unref?.();
    return this;
  }

  /** When input was last thrown away (see PasteGuard); 0 when never. */
  lastDroppedAt(): number {
    return this.guard.lastDroppedAt();
  }

  /**
   * Throws away what has not been read yet and what the guard holds: used when a question opens, so that keys typed
   * before it cannot answer it.
   */
  discardPending(): void {
    this.guard.reset();
    while (this.read() !== null) {
      /* drained */
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.real.off('data', this.onData);
    this.destroy();
  }

  private emit_(text: string): void {
    if (text !== '' && !this.destroyed) this.write(text);
  }

  private arm(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed || !this.guard.pending()) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.emit_(this.guard.tick(Date.now()));
      this.arm();
    }, 10);
    this.timer.unref();
  }
}

export function createGuardedStdin(real: RealStdin, o: PasteGuardOptions = {}): GuardedStdin {
  return new GuardedStdin(real, o);
}
