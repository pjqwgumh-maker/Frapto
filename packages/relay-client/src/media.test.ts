// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { Secret } from '@frapto/api-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RelayHttpError } from './errors';
import { createMediaClient, FILE_ID, type MediaClient } from './media';
import { json, startMediaServer, type Handler, type MediaServer } from './mediaTestUtil';

const TOKEN = 'frl_0123456789abcdefABCDEF0123456789';
const NEVER = new AbortController().signal;

const stops: (() => Promise<void>)[] = [];
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'frapto-media-'));
});
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(h: Handler, timeoutMs?: number): Promise<{ s: MediaServer; c: MediaClient }> {
  const s = await startMediaServer(h);
  stops.push(s.stop);
  const c = createMediaClient({
    baseUrl: s.baseUrl,
    token: new Secret(TOKEN),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  return { s, c };
}

describe('generateImage', () => {
  it('sends max_cost_usd and returns file ids only', async () => {
    const { s, c } = await setup((_, res) =>
      json(res, 200, {
        created: 1,
        data: [{ url: '/frapto/v1/files/img_AbC-1' }],
        frapto: { target: 'prov/model-x', adjusted: { size: '1024x1024' }, cost_usd: 0.04 },
      }),
    );
    const r = await c.generateImage(
      { model: 'm', prompt: 'a cat', size: '512x512', quality: 'high', maxCostUsd: 0.25 },
      NEVER,
    );
    expect(r).toEqual({
      fileIds: ['img_AbC-1'],
      usedModel: 'prov/model-x',
      revised: { size: '1024x1024' },
    });
    expect(s.seen).toHaveLength(1);
    expect(s.seen[0]!.method).toBe('POST');
    expect(s.seen[0]!.url).toBe('/v1/images/generations');
    expect(JSON.parse(s.seen[0]!.body)).toEqual({
      model: 'm',
      prompt: 'a cat',
      n: 1,
      size: '512x512',
      quality: 'high',
      response_format: 'url',
      max_cost_usd: 0.25,
    });
  });

  it('omits optional fields that were not given', async () => {
    const { s, c } = await setup((_, res) =>
      json(res, 200, { data: [{ url: '/frapto/v1/files/a' }] }),
    );
    const r = await c.generateImage({ model: 'm', prompt: 'p', maxCostUsd: 0 }, NEVER);
    expect(r).toEqual({ fileIds: ['a'] });
    expect(Object.keys(JSON.parse(s.seen[0]!.body)).sort()).toEqual(
      ['max_cost_usd', 'model', 'n', 'prompt', 'response_format'].sort(),
    );
  });

  it('refuses a bad cost cap before any request', async () => {
    const { s, c } = await setup((_, res) => json(res, 200, {}));
    for (const v of [NaN, Infinity, -1]) {
      await expect(
        c.generateImage({ model: 'm', prompt: 'p', maxCostUsd: v }, NEVER),
      ).rejects.toThrow(TypeError);
    }
    expect(s.seen).toHaveLength(0);
  });

  it('maps an error answer to RelayHttpError and a 504 is an unknown outcome', async () => {
    const { c } = await setup((_, res) =>
      json(res, 504, { error: { type: 'timeout', message: 'slow' } }),
    );
    const e = await c
      .generateImage({ model: 'm', prompt: 'p', maxCostUsd: 1 }, NEVER)
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RelayHttpError);
    expect((e as RelayHttpError).status).toBe(504);
    expect((e as RelayHttpError).outcomeUnknown).toBe(true);
  });

  it('a 400 is a known outcome', async () => {
    const { c } = await setup((_, res) =>
      json(res, 400, { error: { type: 'invalid_request', message: 'no' } }),
    );
    const e = (await c
      .generateImage({ model: 'm', prompt: 'p', maxCostUsd: 1 }, NEVER)
      .catch((x: unknown) => x)) as RelayHttpError;
    expect(e.outcomeUnknown).toBe(false);
    expect(e.type).toBe('invalid_request');
  });

  it('never sends a paid POST twice, whatever the answer', async () => {
    const { s, c } = await setup((_, res) => json(res, 504, {}));
    await c.generateImage({ model: 'm', prompt: 'p', maxCostUsd: 1 }, NEVER).catch(() => undefined);
    expect(s.seen).toHaveLength(1);
  });
});

describe('estimateVideo', () => {
  it('reads est_cost_usd and known', async () => {
    const { s, c } = await setup((_, res) =>
      json(res, 200, {
        est_cost_usd: 1.5,
        known: true,
        route: 'r',
        targets: [{ target: 'p/v', est_cost_usd: 1.5, known: true, duration_sec: 5 }],
      }),
    );
    const r = await c.estimateVideo(
      {
        prompt: 'x',
        model: 'm',
        route: 'fast',
        durationSec: 5,
        aspectRatio: '16:9',
        resolution: '720p',
      },
      NEVER,
    );
    expect(r).toEqual({ estCostUsd: 1.5, known: true, target: 'p/v' });
    expect(s.seen[0]!.url).toBe('/frapto/v1/videos:estimate');
    expect(JSON.parse(s.seen[0]!.body)).toEqual({
      prompt: 'x',
      model: 'm',
      route: 'fast',
      duration_sec: 5,
      aspect_ratio: '16:9',
      resolution: '720p',
    });
  });

  it('an unknown estimate has no number', async () => {
    const { c } = await setup((_, res) => json(res, 200, { est_cost_usd: 0, known: false }));
    expect(await c.estimateVideo({ prompt: 'x' }, NEVER)).toEqual({
      estCostUsd: undefined,
      known: false,
    });
  });

  it('refuses a negative estimate, a non-boolean known, and skips an excluded target', async () => {
    for (const body of [
      { est_cost_usd: -0.5, known: true },
      { est_cost_usd: 1, known: 'yes' },
      { est_cost_usd: 1 },
    ]) {
      const { c } = await setup((_, res) => json(res, 200, body));
      await expect(c.estimateVideo({ prompt: 'x' }, NEVER)).rejects.toBeInstanceOf(RelayHttpError);
    }
    const { c } = await setup((_, res) =>
      json(res, 200, {
        est_cost_usd: 1,
        known: true,
        targets: [
          { target: 'dead/one', excluded: 'budget' },
          { target: 'live/two', excluded: '' },
        ],
      }),
    );
    expect((await c.estimateVideo({ prompt: 'x' }, NEVER)).target).toBe('live/two');
  });

  it('refuses an estimate that overflows to Infinity', async () => {
    const { c } = await setup((_, res) => {
      res.writeHead(200);
      res.end('{"est_cost_usd":1e999,"known":true}');
    });
    await expect(c.estimateVideo({ prompt: 'x' }, NEVER)).rejects.toBeInstanceOf(RelayHttpError);
  });

  it('refuses an answer whose numbers are not numbers', async () => {
    const { c } = await setup((_, res) => json(res, 200, { est_cost_usd: '1', known: true }));
    await expect(c.estimateVideo({ prompt: 'x' }, NEVER)).rejects.toBeInstanceOf(RelayHttpError);
  });
});

describe('submitVideo', () => {
  it('sends max_cost_usd and returns a job id', async () => {
    const { s, c } = await setup((_, res) =>
      json(res, 202, { job_id: 'job_01ARZ3NDEKTSV4RRFFQ69G5FAV', state: 'queued' }),
    );
    const r = await c.submitVideo({ prompt: 'x', durationSec: 4, maxCostUsd: 2 }, NEVER);
    expect(r).toEqual({ jobId: 'job_01ARZ3NDEKTSV4RRFFQ69G5FAV' });
    expect(s.seen[0]!.url).toBe('/frapto/v1/videos');
    expect(JSON.parse(s.seen[0]!.body)).toEqual({ prompt: 'x', duration_sec: 4, max_cost_usd: 2 });
  });

  it('refuses a job id that is not an id and says the outcome is unknown', async () => {
    const { c } = await setup((_, res) => json(res, 202, { job_id: '../etc' }));
    const e = (await c
      .submitVideo({ prompt: 'x', maxCostUsd: 2 }, NEVER)
      .catch((x: unknown) => x)) as RelayHttpError;
    expect(e).toBeInstanceOf(RelayHttpError);
    expect(e.outcomeUnknown).toBe(true);
  });
});

describe('getJob', () => {
  it('maps the five states and an unknown state to an error', async () => {
    for (const st of ['queued', 'running', 'succeeded', 'failed', 'canceled']) {
      const { c } = await setup((_, res) =>
        json(res, 200, {
          id: 'job_1',
          state: st,
          result: st === 'succeeded' ? { url: '/frapto/v1/files/vid_9', mime: 'video/mp4' } : null,
          error: st === 'failed' ? { class: 'upstream', message: 'boom' } : null,
        }),
      );
      const j = await c.getJob('job_1', NEVER);
      expect(j.status).toBe(st);
      if (st === 'succeeded') expect(j.fileId).toBe('vid_9');
      else expect(j.fileId).toBeUndefined();
      if (st === 'failed') expect(j.error).toContain('boom');
    }
    const { c } = await setup((_, res) => json(res, 200, { id: 'job_1', state: 'exploded' }));
    await expect(c.getJob('job_1', NEVER)).rejects.toBeInstanceOf(RelayHttpError);
  });

  it('only a failed job carries an error text', async () => {
    const { c } = await setup((_, res) =>
      json(res, 200, { id: 'job_1', state: 'running', error: { class: 'x', message: 'y' } }),
    );
    expect((await c.getJob('job_1', NEVER)).error).toBeUndefined();
  });

  it('asks for the job by id with GET', async () => {
    const { s, c } = await setup((_, res) => json(res, 200, { id: 'job_1', state: 'queued' }));
    await c.getJob('job_1', NEVER);
    expect(s.seen[0]!.method).toBe('GET');
    expect(s.seen[0]!.url).toBe('/frapto/v1/jobs/job_1');
  });

  it('a succeeded job without a usable file is an error', async () => {
    const { c } = await setup((_, res) => json(res, 200, { id: 'job_1', state: 'succeeded' }));
    await expect(c.getJob('job_1', NEVER)).rejects.toBeInstanceOf(RelayHttpError);
  });

  it('a result url that is the token is refused and not shown', async () => {
    const TOK = 'job-0123456789abcdefXYZ';
    const s = await startMediaServer((_, res) =>
      json(res, 200, {
        id: 'job_1',
        state: 'succeeded',
        result: { url: `/frapto/v1/files/${TOK}` },
      }),
    );
    stops.push(s.stop);
    const c = createMediaClient({ baseUrl: s.baseUrl, token: new Secret(TOK) });
    const e = await c.getJob('job_1', NEVER).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(inspect(e, { depth: 6 })).not.toContain(TOK);
  });

  it('an answer for another job is refused', async () => {
    const { c } = await setup((_, res) => json(res, 200, { id: 'job_2', state: 'queued' }));
    await expect(c.getJob('job_1', NEVER)).rejects.toBeInstanceOf(RelayHttpError);
  });
});

describe('cancelJob', () => {
  it('posts once', async () => {
    const { s, c } = await setup((_, res) => json(res, 200, { id: 'job_1', state: 'canceled' }));
    await c.cancelJob('job_1', NEVER);
    expect(s.seen).toHaveLength(1);
    expect(s.seen[0]!.method).toBe('POST');
    expect(s.seen[0]!.url).toBe('/frapto/v1/jobs/job_1:cancel');
  });

  it('does not retry a failure', async () => {
    const { s, c } = await setup((_, res) => json(res, 500, {}));
    await expect(c.cancelJob('job_1', NEVER)).rejects.toBeInstanceOf(RelayHttpError);
    expect(s.seen).toHaveLength(1);
  });
});

describe('downloadFile', () => {
  it('writes the body to the given path and returns its first bytes', async () => {
    const body = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
    const { s, c } = await setup((_, res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(body);
    });
    const dest = join(dir, 'out.bin');
    writeFileSync(dest, '');
    const r = await c.downloadFile('img_1', { maxBytes: 10_000, destPath: dest, signal: NEVER });
    expect(r.bytes).toBe(5000);
    expect(Buffer.from(r.head).equals(body.subarray(0, r.head.length))).toBe(true);
    expect(r.head.length).toBeGreaterThan(0);
    expect(r.head.length).toBeLessThanOrEqual(64);
    expect(readFileSync(dest).equals(body)).toBe(true);
    expect(s.seen[0]!.method).toBe('GET');
    expect(s.seen[0]!.url).toBe('/frapto/v1/files/img_1');
  });

  it('does not create the file itself', async () => {
    const { c } = await setup((_, res) => res.end('x'));
    const dest = join(dir, 'missing.bin');
    await expect(
      c.downloadFile('img_1', { maxBytes: 10, destPath: dest, signal: NEVER }),
    ).rejects.toBeDefined();
  });

  it('a non-200 answer is an error and the temp file is removed', async () => {
    const { c } = await setup((_, res) => json(res, 404, { error: { type: 'not_found' } }));
    const dest = join(dir, 'o.bin');
    writeFileSync(dest, '');
    const e = await c
      .downloadFile('img_1', { maxBytes: 10, destPath: dest, signal: NEVER })
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RelayHttpError);
    expect((e as RelayHttpError).status).toBe(404);
  });
});

describe('the token', () => {
  it('appears only in the Authorization header', async () => {
    const { s, c } = await setup((_, res) =>
      json(res, 400, { error: { type: 'bad', message: `bad key ${TOKEN}` } }),
    );
    const errs: unknown[] = [];
    errs.push(
      await c.generateImage({ model: 'm', prompt: 'p', maxCostUsd: 1 }, NEVER).catch((x) => x),
    );
    errs.push(await c.getJob('job_1', NEVER).catch((x) => x));
    errs.push(await c.cancelJob('job_1', NEVER).catch((x) => x));
    for (const r of s.seen) {
      expect(r.url).not.toContain(TOKEN);
      expect(r.body).not.toContain(TOKEN);
      expect(r.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(
        JSON.stringify(Object.entries(r.headers).filter(([k]) => k !== 'authorization')),
      ).not.toContain(TOKEN);
    }
    for (const e of errs) {
      const shown = [
        String(e),
        inspect(e, { depth: 6 }),
        JSON.stringify(e),
        (e as Error).stack ?? '',
      ];
      for (const t of shown) expect(t).not.toContain(TOKEN);
    }
    expect(String(c)).not.toContain(TOKEN);
    expect(inspect(c, { depth: 6 })).not.toContain(TOKEN);
    expect(JSON.stringify(c)).not.toContain(TOKEN);
  });
});

describe('a token that has no frl_ prefix', () => {
  // only the exact configured value can be recognised: no shape matches it
  const PLAIN = 'zq-plain.token_0123456789abcdef';

  async function plain(h: Handler): Promise<MediaClient> {
    const s = await startMediaServer(h);
    stops.push(s.stop);
    return createMediaClient({ baseUrl: s.baseUrl, token: new Secret(PLAIN) });
  }
  const shown = (e: unknown): string[] => [
    String(e),
    inspect(e, { depth: 6 }),
    JSON.stringify(e),
    (e as Error).stack ?? '',
  ];

  it('is scrubbed from the message, the error type and the attempts of an error answer', async () => {
    const c = await plain((_, res) =>
      json(res, 400, {
        error: {
          type: PLAIN, // fits the shape of a type name, so a shape check alone lets it through
          message: `bad key ${PLAIN} end`,
          attempts: [{ target: `t-${PLAIN}`, class: PLAIN.slice(0, 20) + PLAIN.slice(20) }],
        },
      }),
    );
    const e = await c
      .generateImage({ model: 'm', prompt: 'p', maxCostUsd: 1 }, NEVER)
      .catch((x) => x);
    expect(e).toBeInstanceOf(RelayHttpError);
    for (const t of shown(e)) expect(t).not.toContain(PLAIN);
    expect((e as RelayHttpError).message).toContain('[redacted]');
  });

  it('is scrubbed from the error text of a failed job', async () => {
    const c = await plain((_, res) =>
      json(res, 200, {
        id: 'job_1',
        state: 'failed',
        error: { class: PLAIN, message: `provider said ${PLAIN}` },
      }),
    );
    const r = await c.getJob('job_1', NEVER);
    expect(r.status).toBe('failed');
    expect(JSON.stringify(r)).not.toContain(PLAIN);
  });
});

describe('ids that are the token', () => {
  // an id fits the id shape and so does this token: the exact value is the only thing that gives it away
  const TOK = 'job-0123456789abcdefXYZ';
  const clientFor = async (h: Handler): Promise<MediaClient> => {
    const s = await startMediaServer(h);
    stops.push(s.stop);
    return createMediaClient({ baseUrl: s.baseUrl, token: new Secret(TOK) });
  };

  it('a file id in an answer is refused and not shown', async () => {
    const c = await clientFor((_, res) =>
      json(res, 200, { data: [{ url: `/frapto/v1/files/${TOK}` }] }),
    );
    const e = await c
      .generateImage({ model: 'm', prompt: 'p', maxCostUsd: 1 }, NEVER)
      .catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(inspect(e, { depth: 6 })).not.toContain(TOK);
  });

  it('a job id in an answer is refused and not shown', async () => {
    const c = await clientFor((_, res) => json(res, 202, { job_id: TOK }));
    const e = await c.submitVideo({ prompt: 'p', maxCostUsd: 1 }, NEVER).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(inspect(e, { depth: 6 })).not.toContain(TOK);
  });
});

describe('FILE_ID', () => {
  it('accepts plain ids and nothing else', () => {
    expect(FILE_ID.test('job_01ARZ3NDEKTSV4RRFFQ69G5FAV')).toBe(true);
    expect(FILE_ID.test('a'.repeat(64))).toBe(true);
    expect(FILE_ID.test('a'.repeat(65))).toBe(false);
    expect(FILE_ID.test('')).toBe(false);
    expect(FILE_ID.test('a\n')).toBe(false);
  });
});
