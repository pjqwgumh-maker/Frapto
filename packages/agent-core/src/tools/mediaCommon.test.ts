// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSessionSpend,
  mediaFileName,
  planOutputDir,
  sniffMedia,
  MAX_IMAGE_BYTES,
  MAX_VIDEO_BYTES,
} from './mediaCommon.js';
import { makePort, stubClient } from './mediaTestkit.js';
import { makeBox, makeCtx, type Box } from './testbox.js';

const bytes = (...b: number[]): Uint8Array => Uint8Array.from(b);
const ascii = (s: string): number[] => [...Buffer.from(s, 'latin1')];
const pad = (b: number[], n = 64): Uint8Array =>
  Uint8Array.from([...b, ...new Array(n - b.length).fill(0)]);

describe('sniffMedia', () => {
  it('sniff accepts png jpeg webp mp4 webm and nothing else', () => {
    expect(sniffMedia(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toEqual({
      kind: 'image',
      ext: 'png',
    });
    expect(sniffMedia(pad([0xff, 0xd8, 0xff, 0xe0]))).toEqual({ kind: 'image', ext: 'jpg' });
    expect(sniffMedia(pad([...ascii('RIFF'), 1, 2, 3, 4, ...ascii('WEBPVP8 ')]))).toEqual({
      kind: 'image',
      ext: 'webp',
    });
    expect(sniffMedia(pad([0, 0, 0, 0x18, ...ascii('ftypisom')]))).toEqual({
      kind: 'video',
      ext: 'mp4',
    });
    expect(sniffMedia(pad([0, 0, 0, 0x20, ...ascii('ftypmp42')]))).toEqual({
      kind: 'video',
      ext: 'mp4',
    });
    expect(
      sniffMedia(pad([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, ...ascii('webm')])),
    ).toEqual({ kind: 'video', ext: 'webm' });
  });

  it('the extension comes from the bytes: a fake name, svg, gif, an executable or html are refused', () => {
    expect(
      sniffMedia(pad(ascii('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))),
    ).toBeUndefined();
    expect(sniffMedia(pad(ascii('<?xml version="1.0"?><svg/>')))).toBeUndefined();
    expect(sniffMedia(pad(ascii('GIF89a')))).toBeUndefined();
    expect(sniffMedia(pad(ascii('GIF87a')))).toBeUndefined();
    expect(sniffMedia(pad(ascii('MZ')))).toBeUndefined();
    expect(sniffMedia(pad([0x7f, ...ascii('ELF')]))).toBeUndefined();
    expect(sniffMedia(pad(ascii('#!/bin/sh\necho hi')))).toBeUndefined();
    expect(sniffMedia(pad(ascii('<!doctype html><script>')))).toBeUndefined();
    expect(sniffMedia(pad(ascii('%PDF-1.7')))).toBeUndefined();
    expect(sniffMedia(new Uint8Array(0))).toBeUndefined();
  });

  it('sniff looks at the whole signature, not a prefix', () => {
    // a PNG needs all 8 bytes; a RIFF file must say WEBP at 8; a box must say ftyp at 4 and a known brand
    expect(sniffMedia(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x00]))).toBeUndefined();
    expect(sniffMedia(pad([0xff, 0xd8, 0x00]))).toBeUndefined();
    expect(sniffMedia(pad([...ascii('RIFF'), 1, 2, 3, 4, ...ascii('WAVEfmt ')]))).toBeUndefined();
    expect(sniffMedia(pad([...ascii('RIFF'), 1, 2, 3, 4, ...ascii('AVI LIST')]))).toBeUndefined();
    expect(sniffMedia(pad([0, 0, 0, 0x18, ...ascii('ftypheic')]))).toBeUndefined();
    expect(sniffMedia(pad([0, 0, 0, 0x18, ...ascii('ftypavif')]))).toBeUndefined();
    expect(sniffMedia(pad([0, 0, 0, 0x18, ...ascii('ftypM4A ')]))).toBeUndefined();
    expect(sniffMedia(pad([0, 0, 0, 0x18, ...ascii('ftypqt  ')]))).toBeUndefined();
    expect(sniffMedia(pad([0, 0, 0, 0x18, ...ascii('ftxxisom')]))).toBeUndefined();
    // matroska is not webm
    expect(
      sniffMedia(pad([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88, ...ascii('matroska')])),
    ).toBeUndefined();
    expect(sniffMedia(pad([0x1a, 0x45, 0xdf, 0xa4]))).toBeUndefined();
  });

  it('a head that is too short for its signature is refused', () => {
    expect(sniffMedia(bytes(0x89, 0x50, 0x4e, 0x47))).toBeUndefined();
    expect(sniffMedia(bytes(...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEB')))).toBeUndefined();
    expect(sniffMedia(bytes(0, 0, 0, 0x18, ...ascii('ftypiso')))).toBeUndefined();
    expect(sniffMedia(bytes(0xff, 0xd8))).toBeUndefined();
  });
});

describe('mediaFileName', () => {
  const now = new Date(Date.UTC(2026, 11, 27, 10, 15, 0, 123));

  it('the file name has no part from the model or the relay', () => {
    expect(mediaFileName('image', 'png', now, () => 'ab12cd34')).toBe(
      'image-20261227T101500Z-ab12cd34.png',
    );
    expect(mediaFileName('video', 'webm', now, () => '00ff00ff')).toBe(
      'video-20261227T101500Z-00ff00ff.webm',
    );
    expect(mediaFileName('image', 'jpg', now, () => '12345678')).toBe(
      'image-20261227T101500Z-12345678.jpg',
    );
  });

  it('refuses a random part or an extension that could carry anything else', () => {
    for (const bad of ['../x', 'AB12CD34', 'ab12cd3', 'ab12cd345', 'ab12cd3/', '', 'ab12 d34'])
      expect(() => mediaFileName('image', 'png', now, () => bad), bad).toThrow();
    expect(() => mediaFileName('image', 'exe', now, () => 'ab12cd34')).toThrow();
    expect(() => mediaFileName('image', 'mp4', now, () => 'ab12cd34')).toThrow();
    expect(() => mediaFileName('video', 'png', now, () => 'ab12cd34')).toThrow();
    expect(() => mediaFileName('image', 'png/../x', now, () => 'ab12cd34')).toThrow();
  });
});

describe('the size caps', () => {
  it('are 20 MiB for an image and 200 MiB for a video', () => {
    expect(MAX_IMAGE_BYTES).toBe(20 * 1024 * 1024);
    expect(MAX_VIDEO_BYTES).toBe(200 * 1024 * 1024);
  });
});

describe('the session ledger', () => {
  it('counts what is reserved, commits it and gives back what is released', () => {
    const s = createSessionSpend(10);
    expect(s.spent()).toBe(0);
    const a = s.reserve(4);
    expect(a.ok).toBe(true);
    expect(s.spent()).toBe(4); // a call in flight already counts
    if (a.ok) a.commit();
    expect(s.spent()).toBe(4);
    const b = s.reserve(3);
    expect(s.spent()).toBe(7);
    if (b.ok) b.release();
    expect(s.spent()).toBe(4);
  });

  it('the cap itself may be reached and not passed, and a refusal names the numbers', () => {
    const s = createSessionSpend(10);
    const a = s.reserve(10);
    expect(a.ok).toBe(true);
    if (a.ok) a.commit();
    expect(s.reserve(0.01)).toEqual({ ok: false, spent: 10, cap: 10 });
    const t = createSessionSpend(10);
    expect(t.reserve(10.01)).toEqual({ ok: false, spent: 0, cap: 10 });
  });

  it('commit and release do their work once', () => {
    const s = createSessionSpend(10);
    const a = s.reserve(2);
    if (!a.ok) throw new Error('no');
    a.commit();
    a.commit();
    a.release(); // after a commit: nothing comes back
    expect(s.spent()).toBe(2);
    const b = s.reserve(3);
    if (!b.ok) throw new Error('no');
    b.release();
    b.release();
    b.commit(); // after a release: nothing is added
    expect(s.spent()).toBe(2);
  });

  it('a nonsense amount is refused, not counted as zero', () => {
    const s = createSessionSpend(10);
    for (const v of [Number.NaN, -1, 0, Number.POSITIVE_INFINITY]) {
      expect(s.reserve(v).ok, String(v)).toBe(false);
    }
    expect(s.spent()).toBe(0);
  });

  it('floating point sums do not refuse a call that fits', () => {
    const s = createSessionSpend(0.3);
    for (const x of [0.1, 0.1, 0.1]) {
      const r = s.reserve(x);
      expect(r.ok).toBe(true);
      if (r.ok) r.commit();
    }
    expect(s.reserve(0.01).ok).toBe(false);
  });
});

describe('the session ledger: a hold settles once', () => {
  it('a second commit, or a release after a commit, changes nothing', () => {
    const s = createSessionSpend(10);
    const r = s.reserve(4);
    if (!r.ok) throw new Error('reserve');
    r.commit();
    r.commit();
    r.release();
    expect(s.spent()).toBe(4);
    const r2 = s.reserve(6);
    expect(r2.ok).toBe(true);
    expect(s.reserve(0.5).ok).toBe(false);
  });
});

describe('planOutputDir', () => {
  let box: Box;
  beforeEach(() => {
    box = makeBox();
  });
  afterEach(() => box.cleanup());

  async function plan(outputDir: string) {
    const ctx = await makeCtx(box);
    return planOutputDir(ctx, makePort(stubClient().client, { outputDir }));
  }

  it('accepts a directory that does not exist yet (one level) and one that does', async () => {
    const a = await plan('generated');
    expect(a).toMatchObject({ ok: true, missing: true, real: join(box.proj, 'generated') });
    mkdirSync(join(box.proj, 'art'));
    const b = await plan('art');
    expect(b).toMatchObject({ ok: true, missing: false, real: join(box.proj, 'art') });
  });

  it('one level only: a missing parent is not created', async () => {
    const r = await plan('a/b');
    expect(r.ok).toBe(false);
    expect(readdirSync(box.proj)).not.toContain('a');
  });

  it('refuses a symlink that leads out, a symlink anywhere on the way, .git, .env and the root', async () => {
    symlinkSync(box.outside, join(box.proj, 'out'));
    expect((await plan('out')).ok).toBe(false);
    expect((await plan('out/sub')).ok).toBe(false);
    mkdirSync(join(box.proj, '.git'));
    expect((await plan('.git')).ok).toBe(false);
    expect((await plan('.git/media')).ok).toBe(false);
    mkdirSync(join(box.proj, '.frapto'));
    expect((await plan('.frapto')).ok).toBe(false);
    expect((await plan('.github/workflows')).ok).toBe(false);
    expect((await plan('.env')).ok).toBe(false);
    expect((await plan('.')).ok).toBe(false);
    expect((await plan('..')).ok).toBe(false);
    expect((await plan(box.outside)).ok).toBe(false);
    expect(readdirSync(box.outside)).toEqual([]);
  });

  it('refuses a name that is a file', async () => {
    writeFileSync(join(box.proj, 'generated'), 'x');
    expect((await plan('generated')).ok).toBe(false);
  });
});
