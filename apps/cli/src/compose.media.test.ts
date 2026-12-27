// SPDX-License-Identifier: Apache-2.0
//
// compose and the media tools: off unless the person's own cli.toml turns them on; then the two tools are
// registered (always asking), the port holds the person's limits, the person is told what they cost, the client
// follows the relay's token, and a project's files change none of it.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Approver } from '@frapto/agent-core';
import type { RelayConnection } from '@frapto/relay-client';
import { compose, resetMediaSpendForTests, type ComposeOptions, type Runtime } from './compose.ts';
import { startHarness, type Harness } from './testing.ts';

const approveAll: Approver = { request: () => Promise.resolve('approve') };
const BUILTINS = [
  'read_file',
  'list_dir',
  'glob',
  'grep',
  'write_file',
  'edit_file',
  'run_command',
];

let h: Harness;
const live: Runtime[] = [];
const servers: Server[] = [];
beforeEach(async () => {
  resetMediaSpendForTests();
  h = await startHarness();
});
afterEach(async () => {
  for (const rt of live.splice(0)) rt.dispose();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  await h.cleanup();
});

function config(text: string): void {
  mkdirSync(join(h.fraptoHome, 'config'), { recursive: true });
  writeFileSync(join(h.fraptoHome, 'config', 'cli.toml'), text, { mode: 0o600 });
}
async function build(over: Partial<ComposeOptions> = {}): Promise<Runtime> {
  const rt = await compose({
    args: h.args({ noSession: true }),
    env: h.env,
    cwd: h.workspace,
    version: '9.8.7',
    approver: approveAll,
    home: h.userHome,
    ...over,
  });
  live.push(rt);
  return rt;
}

describe('compose: media tools', () => {
  it('by default there are no media tools, no port and no warning about money', async () => {
    config('');
    const rt = await build();
    expect(rt.deps.tools.names()).toEqual(BUILTINS);
    expect(rt.deps.context.media).toBeUndefined();
    expect(rt.warnings.join('\n')).not.toMatch(/Media generation/);
  });

  it('enabled = false changes nothing', async () => {
    config('[media]\nenabled = false\n');
    const rt = await build();
    expect(rt.deps.tools.names()).toEqual(BUILTINS);
  });

  it('enabled: both tools are registered and always ask, and the port holds the limits', async () => {
    config(
      '[media]\nenabled = true\noutput_dir = "art"\nimage_model = "pic-1"\nvideo_route = "clip"\n' +
        'image_max_cost_usd = 0.5\nvideo_max_cost_usd = 2.5\nsession_max_cost_usd = 7\nvideo_max_wait_ms = 90000\n',
    );
    const rt = await build();
    expect(rt.deps.tools.names()).toEqual([...BUILTINS, 'generate_image', 'generate_video']);
    for (const n of ['generate_image', 'generate_video']) {
      expect(rt.deps.tools.get(n)?.alwaysAsk).toBe(true);
    }
    const m = rt.deps.context.media;
    expect(m).toMatchObject({
      outputDir: 'art',
      imageModel: 'pic-1',
      videoRoute: 'clip',
      imageMaxCostUsd: 0.5,
      videoMaxCostUsd: 2.5,
      sessionMaxCostUsd: 7,
      videoMaxWaitMs: 90_000,
    });
    expect(m?.spend.spent()).toBe(0);
    expect(m?.spend.reserve(7.01).ok).toBe(false); // the ledger has the session limit
  });

  it('the person is told what it costs, in their language', async () => {
    config('[media]\nenabled = true\n');
    const rt = await build();
    const line = rt.warnings.find((w) => /Media generation is ON/.test(w)) ?? '';
    expect(line).toContain('$1.00 per image');
    expect(line).toContain('$5.00 per video');
    expect(line).toContain('$10.00');
    expect(line).toContain('generated/');
    config('language = "ja"\n[media]\nenabled = true\n');
    const ja = await build();
    expect(ja.warnings.join('\n')).toMatch(/画像・動画の生成が有効/);
    expect(ja.warnings.join('\n')).toContain('$1.00');
  });

  it('a project file cannot turn media on', async () => {
    config('');
    mkdirSync(join(h.workspace, '.frapto'), { recursive: true });
    writeFileSync(join(h.workspace, '.frapto', 'cli.toml'), '[media]\nenabled = true\n');
    const rt = await build();
    expect(rt.deps.tools.names()).toEqual(BUILTINS);
    expect(rt.deps.context.media).toBeUndefined();
  });

  it('the media client uses the relay token as it is now, and finds a restarted relay after a 401', async () => {
    config('[media]\nenabled = true\n');
    const seen: string[] = [];
    let accepts = '';
    const srv = createServer((req, res) => {
      seen.push(req.headers.authorization ?? '');
      req.resume();
      req.on('end', () => {
        if (req.headers.authorization !== `Bearer ${accepts}`) {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { type: 'unauthorized', message: 'bad token' } }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ url: '/frapto/v1/files/img_1' }] }));
      });
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const rt0 = await build();
    const Tok = rt0.connection.token.constructor as new (v: string) => RelayConnection['token'];
    const connectionWith = (v: string): RelayConnection => ({
      ...rt0.connection,
      baseUrl: base,
      token: new Tok(v),
      warnings: [],
    });
    const mine = 'frl_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const next = 'frl_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    // 1. the token the CLI holds is the one the relay accepts: one request, with that token
    accepts = mine;
    const rt = await build({ discover: () => Promise.resolve(connectionWith(mine)) });
    const call = (r: Runtime) =>
      r.deps.context.media!.client.generateImage(
        { model: 'm', prompt: 'p', maxCostUsd: 1 },
        new AbortController().signal,
      );
    expect((await call(rt)).fileIds).toEqual(['img_1']);
    expect(seen).toEqual([`Bearer ${mine}`]);
    // 2. the relay restarted: the held token is refused, discovery gives the new one, exactly one retry
    seen.length = 0;
    accepts = next;
    let asked = 0;
    const rt2 = await build({
      discover: () => Promise.resolve(connectionWith(asked++ === 0 ? mine : next)),
    });
    expect((await call(rt2)).fileIds).toEqual(['img_1']);
    expect(seen).toEqual([`Bearer ${mine}`, `Bearer ${next}`]);
    expect(rt2.redact(`x ${next} y`)).not.toContain(next); // and the new token is masked from then on
    // 3. a relay that keeps refusing is not asked in a loop
    seen.length = 0;
    accepts = 'something-else';
    await expect(call(rt2)).rejects.toMatchObject({ status: 401 });
    expect(seen).toHaveLength(2);
  });

  async function relay(
    handler: (
      req: { method: string; url: string },
      res: import('node:http').ServerResponse,
    ) => void,
  ): Promise<{ base: string; seen: string[] }> {
    const seen: string[] = [];
    const srv = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      req.resume();
      req.on('end', () => handler({ method: req.method ?? '', url: req.url ?? '' }, res));
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    return { base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, seen };
  }
  async function against(base: string): Promise<Runtime> {
    config('[media]\nenabled = true\n');
    const rt0 = await build();
    return build({
      discover: () => Promise.resolve({ ...rt0.connection, baseUrl: base, warnings: [] }),
    });
  }
  const IMG = { model: 'm', prompt: 'p', maxCostUsd: 1 };

  it('a paid POST is sent exactly once after a 500, a 502 or an unreadable 200', async () => {
    const answers: ((res: import('node:http').ServerResponse) => void)[] = [
      (res) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'media_error', message: 'x' } }));
      },
      (res) => {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end('{}');
      },
      (res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('not json');
      },
    ];
    for (const answer of answers) {
      const r = await relay((_, res) => answer(res));
      const rt = await against(r.base);
      const e = await rt.deps.context
        .media!.client.generateImage(IMG, new AbortController().signal)
        .catch((x: unknown) => x);
      expect(e).toMatchObject({ outcomeUnknown: true });
      expect(r.seen).toHaveLength(1);
    }
  });

  it('a 401 on a paid POST asks once more, and a second 401 is the end', async () => {
    const r = await relay((_, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'unauthorized', message: 'x' } }));
    });
    const rt = await against(r.base);
    await expect(
      rt.deps.context.media!.client.generateImage(IMG, new AbortController().signal),
    ).rejects.toMatchObject({ status: 401 });
    expect(r.seen).toHaveLength(2);
  });

  it('a download that gets a 401 is not asked again by the port (the tool makes a new empty file)', async () => {
    const r = await relay((_, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'unauthorized', message: 'x' } }));
    });
    const rt = await against(r.base);
    const dest = join(h.workspace, 'empty.bin');
    writeFileSync(dest, '');
    await expect(
      rt.deps.context.media!.client.downloadFile('img_1', {
        maxBytes: 100,
        destPath: dest,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ status: 401 });
    expect(r.seen).toEqual(['GET /frapto/v1/files/img_1']);
  });

  it('the spending ledger is one per process: a recompose keeps what was spent', async () => {
    config('[media]\nenabled = true\nsession_max_cost_usd = 3\n');
    const a = await build();
    const hold = a.deps.context.media!.spend.reserve(2);
    expect(hold.ok).toBe(true);
    if (hold.ok) hold.commit();
    const b = await build(); // what /trust or a swap does
    expect(b.deps.context.media!.spend).toBe(a.deps.context.media!.spend);
    expect(b.deps.context.media!.spend.spent()).toBe(2);
    expect(b.deps.context.media!.spend.reserve(1.5).ok).toBe(false);
  });
});
