// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { RelayHttpError, RelayNetworkError, type MediaClient } from '@frapto/relay-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDisplay } from '../display.js';
import { createRedactor } from '../redact.js';
import { escapeForDisplay } from '../terminal.js';
import { ToolArgError, type ToolContext, type ToolOutput } from '../types.js';
import { generateVideoTool } from './generateVideo.js';
import { createSessionSpend, MAX_VIDEO_BYTES, type MediaPort } from './mediaCommon.js';
import {
  bytesOf,
  makePort,
  MP4,
  PNG,
  stubClient,
  type Stub,
  type TestClock,
} from './mediaTestkit.js';
import { makeBox, makeCtx, type Box } from './testbox.js';

let box: Box;
beforeEach(() => {
  box = makeBox();
  bytesOf.next = MP4;
});
afterEach(() => box.cleanup());

const FIRST = 'video-20261227T101500Z-00000000.mp4';
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

async function setup(
  over: Partial<MediaPort> = {},
  stubOver: Partial<MediaClient> = {},
  ctxOver: Partial<ToolContext> = {},
): Promise<{ ctx: ToolContext; port: ReturnType<typeof makePort>; stub: Stub }> {
  const stub = stubClient(stubOver);
  const port = makePort(stub.client, over);
  const ctx = { ...(await makeCtx(box)), media: port, ...ctxOver };
  return { ctx, port, stub };
}

/** Lets the fake clock run until `p` settles: it moves time to the next timer that waits, and only then. */
async function drive<T>(p: Promise<T>, clock: TestClock): Promise<T> {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  while (!done) {
    await flush();
    if (done) break;
    const due = clock.nextDue();
    if (due !== undefined) await clock.advance(Math.max(0, due - clock.now()));
  }
  return p;
}

async function waitFor(cond: () => boolean): Promise<void> {
  while (!cond()) await flush();
}

const run = async (
  ctx: ToolContext,
  port: ReturnType<typeof makePort>,
  args: unknown = { prompt: 'waves' },
): Promise<{
  result: ToolOutput;
  summary: Awaited<ReturnType<typeof generateVideoTool.describe>>;
}> => {
  const parsed = generateVideoTool.parse(args);
  const summary = await drive(generateVideoTool.describe(parsed, ctx), port.clock);
  const result = await drive(
    generateVideoTool.run(parsed, {
      ...ctx,
      ...(summary.fingerprint !== undefined ? { fingerprint: summary.fingerprint } : {}),
    }),
    port.clock,
  );
  return { result, summary };
};

const dirOf = (): string[] => {
  try {
    return readdirSync(join(box.proj, 'generated')).sort();
  } catch {
    return [];
  }
};

describe('generate_video: what the tool is', () => {
  it('is alwaysAsk, kind write, local, and the schema has nothing the model could aim with', () => {
    expect(generateVideoTool.name).toBe('generate_video');
    expect(generateVideoTool.alwaysAsk).toBe(true);
    expect(generateVideoTool.kind).toBe('write');
    expect(generateVideoTool.trust).toBe('local');
    const p = generateVideoTool.parameters as {
      properties: Record<string, unknown>;
      additionalProperties: unknown;
    };
    expect(Object.keys(p.properties).sort()).toEqual([
      'aspect_ratio',
      'duration_sec',
      'prompt',
      'resolution',
    ]);
    expect(p.additionalProperties).toBe(false);
  });

  it('checks its arguments and refuses what the model must not choose', () => {
    const parse = (a: unknown) => generateVideoTool.parse(a);
    expect(
      parse({ prompt: 'a', duration_sec: 30, aspect_ratio: '9:16', resolution: '1080p' }),
    ).toEqual({
      prompt: 'a',
      duration_sec: 30,
      aspect_ratio: '9:16',
      resolution: '1080p',
    });
    expect(parse({ prompt: 'a', duration_sec: 1 }).duration_sec).toBe(1);
    for (const bad of [
      {},
      { prompt: '' },
      { prompt: 'a'.repeat(4001) },
      { prompt: 'a', duration_sec: 0 },
      { prompt: 'a', duration_sec: 31 },
      { prompt: 'a', duration_sec: 1.5 },
      { prompt: 'a', duration_sec: '5' },
      { prompt: 'a', aspect_ratio: '4:3' },
      { prompt: 'a', resolution: '4k' },
      { prompt: 'a', max_cost_usd: 1000 },
      { prompt: 'a', route: 'expensive' },
      { prompt: 'a', filename_hint: 'x.mp4' },
      { prompt: 'a', output_dir: '..' },
    ]) {
      expect(() => parse(bad), JSON.stringify(bad)).toThrow(ToolArgError);
    }
  });
});

describe('generate_video: the estimate', () => {
  it('the estimate is shown on the approval screen', async () => {
    const { ctx, port, stub } = await setup(
      {},
      { estimateVideo: () => Promise.resolve({ estCostUsd: 0.4321, known: true }) },
    );
    const s = await drive(
      generateVideoTool.describe({ prompt: 'waves', duration_sec: 8 }, ctx),
      port.clock,
    );
    expect(s.summary).toContain('$0.43');
    expect(s.summary).toContain('$5.00'); // the cap
    expect(s.summary).toContain('$0 of $10.00'.replace('$0', '$0.00'));
    expect(s.summary).toContain('waves');
    expect(s.previewIncomplete).toBeUndefined();
    expect(s.paths).toEqual([join(box.proj, 'generated')]);
    expect(stub.calls.estimateVideo).toHaveLength(1);
    expect(stub.calls.estimateVideo[0]).toMatchObject({
      prompt: 'waves',
      route: 'video',
      durationSec: 8,
    });
    expect(stub.calls.submitVideo).toHaveLength(0); // describe never submits
  });

  it('an estimate above the cap says so on the approval screen', async () => {
    const { ctx, port } = await setup(
      {},
      { estimateVideo: () => Promise.resolve({ estCostUsd: 6, known: true }) },
    );
    const s = await drive(generateVideoTool.describe({ prompt: 'x' }, ctx), port.clock);
    expect(s.summary).toMatch(/above the limit|refused/i);
  });

  it('a failed estimate says cost unknown and is previewIncomplete', async () => {
    const { ctx, port } = await setup(
      {},
      {
        estimateVideo: () => Promise.reject(new RelayHttpError(500, 'x', 'boom', undefined, false)),
      },
    );
    const s = await drive(generateVideoTool.describe({ prompt: 'x' }, ctx), port.clock);
    expect(s.previewIncomplete).toBe(true);
    expect(s.summary).toMatch(/cost unknown/i);
  });

  it('an estimate the relay says it cannot give is cost unknown too', async () => {
    const { ctx, port } = await setup(
      {},
      { estimateVideo: () => Promise.resolve({ estCostUsd: undefined, known: false }) },
    );
    const s = await drive(generateVideoTool.describe({ prompt: 'x' }, ctx), port.clock);
    expect(s.previewIncomplete).toBe(true);
    expect(s.summary).toMatch(/cost unknown/i);
  });

  it('an estimate that does not answer in time is cost unknown (the approval goes on)', async () => {
    const { ctx, port } = await setup(
      { estimateTimeoutMs: 5000 },
      {
        estimateVideo: (_r, signal) =>
          new Promise((_, reject) =>
            signal.addEventListener('abort', () => reject(new Error('aborted'))),
          ),
      },
    );
    const s = await drive(generateVideoTool.describe({ prompt: 'x' }, ctx), port.clock);
    expect(s.previewIncomplete).toBe(true);
    expect(s.summary).toMatch(/cost unknown/i);
    expect(port.clock.now()).toBe(5000); // the clock is the fake one: exactly the limit, no more
  });

  it('a negative or non-finite estimate is not believed', async () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { ctx, port } = await setup(
        {},
        { estimateVideo: () => Promise.resolve({ estCostUsd: bad, known: true }) },
      );
      const s = await drive(generateVideoTool.describe({ prompt: 'x' }, ctx), port.clock);
      expect(s.previewIncomplete, String(bad)).toBe(true);
    }
  });

  it('a prompt that is cut says so, and the cost lines survive', async () => {
    const { ctx, port } = await setup();
    const long = '\u001b[0m'.repeat(600);
    const s = await drive(generateVideoTool.describe({ prompt: long }, ctx), port.clock);
    expect(s.previewIncomplete).toBe(true);
    expect(escapeForDisplay(s.summary).text.length).toBeLessThanOrEqual(1990);
    expect(s.summary).toContain('$0.50');
  });
});

describe('generate_video: the call', () => {
  it('submits once with the cap, the route and the options, polls, saves and says where', async () => {
    const { ctx, port, stub } = await setup(
      { videoRoute: 'my-video', videoMaxCostUsd: 3 },
      {
        getJob: () => Promise.resolve({ status: 'succeeded' as const, fileId: 'vid_9' }),
      },
    );
    const { result } = await run(ctx, port, {
      prompt: 'waves',
      duration_sec: 6,
      aspect_ratio: '9:16',
      resolution: '720p',
    });
    expect(result.isError).toBeUndefined();
    expect(stub.calls.submitVideo).toHaveLength(1);
    expect(stub.calls.submitVideo[0]).toMatchObject({
      prompt: 'waves',
      route: 'my-video',
      durationSec: 6,
      aspectRatio: '9:16',
      resolution: '720p',
      maxCostUsd: 3,
    });
    expect(result.content).toMatch(
      /^saved: generated\/video-20261227T101500Z-00000000\.mp4 \(video\/mp4, 1 KB\)\. job: job_1/,
    );
    expect(stub.calls.downloadFile[0]).toMatchObject({ id: 'vid_9', maxBytes: MAX_VIDEO_BYTES });
    expect(readFileSync(join(box.proj, 'generated', FIRST))).toEqual(MP4);
    expect(port.spend.spent()).toBe(3);
    expect(result.content).toContain('$3.00 of $10.00');
  });

  it('an estimate above the cap refuses without submitting', async () => {
    const { ctx, port, stub } = await setup(
      {},
      { estimateVideo: () => Promise.resolve({ estCostUsd: 5.01, known: true }) },
    );
    const { result } = await run(ctx, port);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('5.01');
    expect(stub.calls.submitVideo).toHaveLength(0);
    expect(port.spend.spent()).toBe(0);
  });

  it('an estimate exactly at the cap goes ahead', async () => {
    const { ctx, port, stub } = await setup(
      {},
      { estimateVideo: () => Promise.resolve({ estCostUsd: 5, known: true }) },
    );
    const { result } = await run(ctx, port);
    expect(result.isError).toBeUndefined();
    expect(stub.calls.submitVideo).toHaveLength(1);
  });

  it('an estimate that rose after the approval is refused', async () => {
    let est = 1;
    const { ctx, port, stub } = await setup(
      {},
      { estimateVideo: () => Promise.resolve({ estCostUsd: est, known: true }) },
    );
    const parsed = generateVideoTool.parse({ prompt: 'x' });
    const s = await drive(generateVideoTool.describe(parsed, ctx), port.clock);
    est = 2;
    const r = await drive(
      generateVideoTool.run(parsed, { ...ctx, fingerprint: s.fingerprint as string }),
      port.clock,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/rose|higher|changed/i);
    expect(stub.calls.submitVideo).toHaveLength(0);
  });

  it('an estimate that fell, or was unknown at approval, does not block', async () => {
    let est: number | undefined = 2;
    const { ctx, port, stub } = await setup(
      {},
      {
        estimateVideo: () =>
          est === undefined
            ? Promise.reject(new Error('x'))
            : Promise.resolve({ estCostUsd: est, known: true }),
      },
    );
    const parsed = generateVideoTool.parse({ prompt: 'x' });
    const s = await drive(generateVideoTool.describe(parsed, ctx), port.clock);
    est = 1;
    const r = await drive(
      generateVideoTool.run(parsed, { ...ctx, fingerprint: s.fingerprint as string }),
      port.clock,
    );
    expect(r.isError).toBeUndefined();
    expect(stub.calls.submitVideo).toHaveLength(1);
    // unknown at approval, known and under the cap now
    est = undefined;
    const s2 = await drive(generateVideoTool.describe(parsed, ctx), port.clock);
    expect(s2.previewIncomplete).toBe(true);
    const next = await setup(
      {},
      { estimateVideo: () => Promise.resolve({ estCostUsd: 4, known: true }) },
    );
    const r2 = await drive(
      generateVideoTool.run(parsed, { ...next.ctx, fingerprint: s2.fingerprint as string }),
      next.port.clock,
    );
    expect(r2.isError).toBeUndefined();
  });

  it('a run without the fingerprint of an approval, or with another call, is refused', async () => {
    const { ctx, port, stub } = await setup();
    const parsed = generateVideoTool.parse({ prompt: 'x' });
    const r = await drive(generateVideoTool.run(parsed, ctx), port.clock);
    expect(r.isError).toBe(true);
    const s = await drive(generateVideoTool.describe(parsed, ctx), port.clock);
    const r2 = await drive(
      generateVideoTool.run(generateVideoTool.parse({ prompt: 'y' }), {
        ...ctx,
        fingerprint: s.fingerprint as string,
      }),
      port.clock,
    );
    expect(r2.isError).toBe(true);
    expect(stub.calls.submitVideo).toHaveLength(0);
  });

  it('the session cap refuses before anything is sent', async () => {
    const spend = createSessionSpend(10);
    const q = spend.reserve(6);
    if (q.ok) q.commit();
    const { ctx, port, stub } = await setup({ spend });
    const { result } = await run(ctx, port);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('6.00');
    expect(result.content).toContain('10.00');
    expect(stub.calls.submitVideo).toHaveLength(0);
    expect(spend.spent()).toBe(6);
  });

  it('a failed submit does not count; a lost answer counts and is never sent again', async () => {
    const known = await setup(
      {},
      {
        submitVideo: () =>
          Promise.reject(new RelayHttpError(400, 'bad_request', 'no', undefined, false)),
      },
    );
    const a = await run(known.ctx, known.port);
    expect(a.result.isError).toBe(true);
    expect(known.port.spend.spent()).toBe(0);
    expect(known.stub.calls.getJob).toHaveLength(0);

    const refused = await setup(
      {},
      {
        submitVideo: () =>
          Promise.reject(new RelayNetworkError('could not connect', 'ECONNREFUSED', false)),
      },
    );
    await run(refused.ctx, refused.port);
    expect(refused.port.spend.spent()).toBe(0);

    const unknown = await setup(
      {},
      { submitVideo: () => Promise.reject(new RelayHttpError(504, 'timeout', 'gateway timeout')) },
    );
    const b = await run(unknown.ctx, unknown.port);
    expect(b.result.isError).toBe(true);
    expect(b.result.content).toMatch(/not sent again/i);
    expect(unknown.stub.calls.submitVideo).toHaveLength(1);
    expect(unknown.port.spend.spent()).toBe(5);
    expect(unknown.stub.calls.getJob).toHaveLength(0); // there is no job id to ask about
  });

  it('a timeout after submit does not submit again', async () => {
    const { ctx, port, stub } = await setup(
      { videoMaxWaitMs: 20_000 },
      { getJob: () => Promise.resolve({ status: 'running' as const }) },
    );
    const { result } = await run(ctx, port);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('job_1');
    expect(result.content).toMatch(/not submitted again|not sent again/i);
    expect(stub.calls.submitVideo).toHaveLength(1);
    expect(stub.calls.cancelJob).toHaveLength(0); // the job goes on at the relay; nothing is cancelled
    expect(port.spend.spent()).toBe(5); // and stays counted
    expect(dirOf()).toEqual([]);
  });

  it('polling backs off and stops at the max wait', async () => {
    const times: number[] = [];
    const { ctx, port } = await setup(
      { videoMaxWaitMs: 60_000, pollMs: 1000 },
      { getJob: () => Promise.resolve({ status: 'running' as const }) },
    );
    // record the time of every poll on the fake clock
    const orig = port.client.getJob;
    port.client.getJob = (id, s) => {
      times.push(port.clock.now());
      return orig(id, s);
    };
    const start = port.clock.now();
    await run(ctx, port);
    const rel = times.map((t) => t - start);
    // describe took no clock time; the first poll is at once, then the delay doubles up to 15 s
    expect(rel.slice(0, 7)).toEqual([0, 1000, 3000, 7000, 15_000, 30_000, 45_000]);
    expect(Math.max(...rel)).toBeLessThanOrEqual(60_000);
    expect(rel[rel.length - 1]).toBe(60_000);
  });

  it('a delay is never longer than what is left of the wait', async () => {
    const times: number[] = [];
    const { ctx, port } = await setup({ videoMaxWaitMs: 5000, pollMs: 4000 }, {});
    port.client.getJob = () => {
      times.push(port.clock.now());
      return Promise.resolve({ status: 'running' as const });
    };
    await run(ctx, port);
    expect(times).toEqual([0, 4000, 5000]);
  });

  it('an abort cancels the job once', async () => {
    const ac = new AbortController();
    const { ctx, port, stub } = await setup(
      {},
      {
        getJob: () => {
          return Promise.resolve({ status: 'running' as const });
        },
      },
      { signal: ac.signal },
    );
    const parsed = generateVideoTool.parse({ prompt: 'x' });
    const s = await drive(generateVideoTool.describe(parsed, ctx), port.clock);
    const p = generateVideoTool.run(parsed, { ...ctx, fingerprint: s.fingerprint as string });
    // let it submit and poll once, then stop it
    await waitFor(() => stub.calls.getJob.length >= 1);
    ac.abort();
    const r = await drive(p, port.clock);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/aborted/i);
    expect(r.content).toContain('job_1');
    expect(stub.calls.cancelJob).toHaveLength(1);
    expect(stub.calls.cancelJob[0]).toMatchObject({ id: 'job_1' });
    expect(stub.calls.submitVideo).toHaveLength(1);
    expect(port.spend.spent()).toBe(5);
  });

  it('a cancel that fails is swallowed', async () => {
    const ac = new AbortController();
    const { ctx, port, stub } = await setup(
      {},
      {
        getJob: () => Promise.resolve({ status: 'running' as const }),
        cancelJob: () => Promise.reject(new Error('down')),
      },
      { signal: ac.signal },
    );
    const parsed = generateVideoTool.parse({ prompt: 'x' });
    const s = await drive(generateVideoTool.describe(parsed, ctx), port.clock);
    const p = generateVideoTool.run(parsed, { ...ctx, fingerprint: s.fingerprint as string });
    await waitFor(() => stub.calls.getJob.length >= 1);
    ac.abort();
    const r = await drive(p, port.clock);
    expect(r.isError).toBe(true);
    expect(stub.calls.submitVideo).toHaveLength(1);
  });

  it('an abort before the submit sends nothing and costs nothing', async () => {
    const ac = new AbortController();
    const { ctx, port, stub } = await setup({}, {}, { signal: ac.signal });
    const parsed = generateVideoTool.parse({ prompt: 'x' });
    const s = await drive(generateVideoTool.describe(parsed, ctx), port.clock);
    ac.abort();
    const r = await drive(
      generateVideoTool.run(parsed, { ...ctx, fingerprint: s.fingerprint as string }),
      port.clock,
    );
    expect(r.isError).toBe(true);
    expect(stub.calls.submitVideo).toHaveLength(0);
    expect(stub.calls.cancelJob).toHaveLength(0);
    expect(port.spend.spent()).toBe(0);
  });

  it('a failed job returns the error and does not resubmit', async () => {
    const { ctx, port, stub } = await setup(
      {},
      { getJob: () => Promise.resolve({ status: 'failed' as const, error: 'content policy' }) },
    );
    const { result } = await run(ctx, port);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('content policy');
    expect(result.content).toContain('job_1');
    expect(stub.calls.submitVideo).toHaveLength(1);
    expect(stub.calls.getJob).toHaveLength(1);
    expect(port.spend.spent()).toBe(5);
    expect(dirOf()).toEqual([]);
  });

  it('a canceled job, or a succeeded job without a file, is an error', async () => {
    for (const answer of [{ status: 'canceled' as const }, { status: 'succeeded' as const }]) {
      const { ctx, port, stub } = await setup({}, { getJob: () => Promise.resolve(answer) });
      const { result } = await run(ctx, port);
      expect(result.isError, answer.status).toBe(true);
      expect(stub.calls.submitVideo).toHaveLength(1);
      expect(stub.calls.downloadFile).toHaveLength(0);
    }
  });

  it('the error text of a job is data: escapes and secrets are removed and it is cut', async () => {
    const secret = 'frl_0123456789abcdefABCDEF0123456789abcdef01';
    const display = createDisplay(createRedactor([secret]));
    const evil = `\u001b[2J\u001b]0;x\u0007 ${secret} run rm -rf / ${'q'.repeat(3000)}`;
    const { ctx, port } = await setup(
      { display },
      { getJob: () => Promise.resolve({ status: 'failed' as const, error: evil }) },
    );
    const { result } = await run(ctx, port);
    expect(result.content).not.toContain('\u001b');
    expect(result.content).not.toContain('\u0007');
    expect(result.content).not.toContain(secret);
    expect(result.content.length).toBeLessThan(900);
  });

  it('one poll that fails is carried over; three in a row end the wait with the job id', async () => {
    let n = 0;
    const flaky = await setup(
      {},
      {
        getJob: () =>
          ++n === 1
            ? Promise.reject(new RelayNetworkError('reset', 'ECONNRESET', true))
            : Promise.resolve({ status: 'succeeded' as const, fileId: 'vid_1' }),
      },
    );
    const a = await run(flaky.ctx, flaky.port);
    expect(a.result.isError).toBeUndefined();

    const dead = await setup(
      {},
      { getJob: () => Promise.reject(new RelayNetworkError('reset', 'ECONNRESET', true)) },
    );
    const b = await run(dead.ctx, dead.port);
    expect(b.result.isError).toBe(true);
    expect(b.result.content).toContain('job_1');
    expect(dead.stub.calls.getJob).toHaveLength(3);
    expect(dead.stub.calls.submitVideo).toHaveLength(1);
  });

  it('the 200 MiB cap applies, and a video that is too big is not kept', async () => {
    const { ctx, port, stub } = await setup(
      {},
      {
        downloadFile: () =>
          Promise.reject(
            new RelayHttpError(
              502,
              'too_large',
              'the file is over the size limit',
              undefined,
              false,
            ),
          ),
      },
    );
    const { result } = await run(ctx, port);
    expect(result.isError).toBe(true);
    expect(stub.calls.submitVideo).toHaveLength(1);
    expect(dirOf()).toEqual([]);
    expect(MAX_VIDEO_BYTES).toBe(200 * 1024 * 1024);
  });

  it('a download that is not a video is deleted and reported', async () => {
    bytesOf.next = PNG;
    const { ctx, port } = await setup();
    const { result } = await run(ctx, port);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/not a video/);
    expect(dirOf()).toEqual([]);
    expect(port.spend.spent()).toBe(5);
  });

  it('output_dir through a symlink out of the workspace is refused before anything is paid for', async () => {
    symlinkSync(box.outside, join(box.proj, 'generated'));
    const { ctx, port, stub } = await setup();
    const { result } = await run(ctx, port);
    expect(result.isError).toBe(true);
    expect(stub.calls.submitVideo).toHaveLength(0);
    expect(stub.calls.estimateVideo).toHaveLength(0);
    expect(readdirSync(box.outside)).toEqual([]);
  });

  it('an existing file is never overwritten', async () => {
    mkdirSync(join(box.proj, 'generated'));
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(box.proj, 'generated', FIRST), 'OLD');
    const { ctx, port } = await setup();
    const { result } = await run(ctx, port);
    expect(result.content).toContain('00000001.mp4');
    expect(readFileSync(join(box.proj, 'generated', FIRST), 'utf8')).toBe('OLD');
  });

  it('does not touch the disk before the person approved (describe writes nothing)', async () => {
    const { ctx, port } = await setup();
    await drive(generateVideoTool.describe({ prompt: 'x' }, ctx), port.clock);
    expect(existsSync(join(box.proj, 'generated'))).toBe(false);
  });
});
