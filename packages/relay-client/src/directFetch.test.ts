// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { directFetch } from './directFetch';

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

async function serve(
  handler: (res: ServerResponse, body: string, headers: Record<string, unknown>) => void,
): Promise<string> {
  const s = createServer((req, res) => {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString('utf8')));
    req.on('end', () => handler(res, body, req.headers));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

describe('directFetch', () => {
  it('posts a body with headers and returns status, headers and a streaming body', async () => {
    const url = await serve((res, body, headers) => {
      res.writeHead(201, { 'content-type': 'text/plain', 'x-echo': String(headers['x-in']) });
      res.write(`got:${body}|`);
      setTimeout(() => res.end('end'), 20);
    });
    const res = await directFetch(`${url}/p`, {
      method: 'POST',
      headers: { 'x-in': 'v' },
      body: '日本',
      redirect: 'error',
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('x-echo')).toBe('v');
    expect(await res.text()).toBe('got:日本|end');
  });

  it('refuses a redirect (the token must not follow it)', async () => {
    const url = await serve((res) => {
      res.writeHead(307, { location: 'http://127.0.0.1:1/elsewhere' });
      res.end();
    });
    await expect(directFetch(`${url}/`, { method: 'POST', redirect: 'error' })).rejects.toThrow(
      TypeError,
    );
  });

  it('answers a bodiless status without a body, and exposes repeated headers', async () => {
    const url = await serve((res) => {
      res.writeHead(204, [
        ['x-a', '1'],
        ['x-a', '2'],
      ]);
      res.end();
    });
    const res = await directFetch(`${url}/`, {});
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect(res.headers.get('x-a')).toBe('1, 2');
  });

  it('rejects with the signal reason when aborted before and while waiting, and errors a body being read', async () => {
    const url = await serve((res) => {
      res.writeHead(200);
      res.write('start');
      // never ends
    });
    const pre = AbortSignal.abort();
    await expect(directFetch(`${url}/`, { signal: pre })).rejects.toMatchObject({
      name: 'AbortError',
    });

    const ac = new AbortController();
    const res = await directFetch(`${url}/`, { signal: ac.signal });
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('start');
    ac.abort();
    await expect(reader.read()).rejects.toBeTruthy();

    const hang = await serve(() => undefined);
    const ac2 = new AbortController();
    const p = directFetch(`${hang}/`, { signal: ac2.signal });
    setTimeout(() => ac2.abort(), 30);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('reports a refused connection as a fetch-shaped TypeError with the cause code', async () => {
    const e = await directFetch('http://127.0.0.1:1/', {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TypeError);
    expect((e as { cause?: { code?: string } }).cause?.code).toBe('ECONNREFUSED');
  });

  it('does not go through an environment proxy, which global fetch does when NODE_USE_ENV_PROXY=1', async () => {
    const url = await serve((res) => res.end('direct'));
    // Node reads the proxy variables at start-up, so this needs a child process. Type stripping runs the .ts file as it is.
    const script = `
      const { directFetch } = await import(${JSON.stringify('file://' + join(import.meta.dirname, 'directFetch.ts'))});
      const direct = await directFetch(${JSON.stringify(url + '/')}, {}).then((r) => r.text(), (e) => 'FAIL ' + e.cause?.code);
      const global = await fetch(${JSON.stringify(url + '/')}).then((r) => r.text(), (e) => 'FAIL ' + e.cause?.code);
      console.log(JSON.stringify({ direct, global }));
    `;
    // Not execFileSync: the server above lives in this process and has to keep answering.
    const { stdout: out } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', script],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          NODE_USE_ENV_PROXY: '1',
          HTTP_PROXY: 'http://127.0.0.1:1',
          http_proxy: 'http://127.0.0.1:1',
        },
        encoding: 'utf8',
      },
    );
    expect(JSON.parse(out.trim())).toEqual({ direct: 'direct', global: 'FAIL ECONNREFUSED' });
  });
});
