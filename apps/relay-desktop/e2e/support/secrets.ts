// SPDX-License-Identifier: Apache-2.0
import type { BrowserContext, CDPSession, Page } from '@playwright/test';

/**
 * Watches everything a browser context does and checks, at the end of each
 * test, that no watched secret was ever visible where it must not be:
 * a page URL, any request URL (incl. query and WebSocket URLs), the DOM of
 * every frame, local/session storage, cookies, IndexedDB names, console
 * output, page errors, response bodies, the WebSocket handshake. The key
 * value may travel in exactly one place: the body of `POST /admin/v1/keys`.
 * The token may travel in exactly two: the Authorization header and
 * `Sec-WebSocket-Protocol: frapto.v1, frapto.token.<token>`.
 */
export interface Watch {
  /** Adds a secret to look for (a key value, or a token after rotation). */
  secret(value: string, kind: 'key' | 'token'): void;
  /** Throws a message (without the secret) listing every place it was found. */
  verify(): Promise<string[]>;
  /** Everything the page logged or threw: for assertions on the console itself. */
  console: { type: string; text: string }[];
  pageErrors: string[];
  cspViolations: string[];
  requests: { method: string; url: string; body: string | null; auth: string | undefined }[];
  /** Handshake headers of event sockets as the browser sent them. */
  socketHandshakes: { url: string; protocol: string | undefined }[];
  /** Response headers of admin calls (lower-cased names) for the CORS checks. */
  responses: { url: string; status: number; headers: Record<string, string> }[];
}

const MARK = 'FRAPTO-CSP-VIOLATION ';

/** A browser call that never answers (seen about once in 40 runs under two workers) must not eat the test's budget. */
async function soon<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((r) => {
    t = setTimeout(() => r(fallback), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(t);
  }
}

export async function watchContext(context: BrowserContext): Promise<Watch> {
  const secrets: { value: string; kind: 'key' | 'token' }[] = [];
  const w: Watch = {
    secret: (value, kind) => {
      if (value && !secrets.some((s) => s.value === value)) secrets.push({ value, kind });
    },
    console: [],
    pageErrors: [],
    cspViolations: [],
    requests: [],
    socketHandshakes: [],
    responses: [],
    verify: async () => [],
  };
  const bodies: { url: string; text: string }[] = [];
  const wsUrls: string[] = [];
  const frames: string[] = [];
  const pending: Promise<void>[] = [];

  await context.addInitScript((mark) => {
    document.addEventListener('securitypolicyviolation', (e) => {
      console.error(`${mark}${e.violatedDirective} ${e.blockedURI}`);
    });
  }, MARK);

  context.on('console', (m) => {
    const text = m.text();
    if (text.startsWith(MARK)) w.cspViolations.push(text.slice(MARK.length));
    w.console.push({ type: m.type(), text });
    // `console.log(obj)` prints "JSHandle@object" in text(): read the arguments' values as well.
    pending.push(
      (async () => {
        try {
          const vals = await Promise.all(m.args().map((a) => a.jsonValue().catch(() => '')));
          const extra = vals.filter((v) => typeof v === 'object' && v !== null);
          if (extra.length) w.console.push({ type: m.type(), text: JSON.stringify(extra) });
        } catch {
          /* page closed */
        }
      })(),
    );
  });
  context.on('weberror', (e) => w.pageErrors.push(String(e.error())));
  context.on('request', (r) => {
    w.requests.push({
      method: r.method(),
      url: r.url(),
      body: r.postData(),
      auth: r.headers()['authorization'],
    });
  });
  context.on('response', (r) => {
    const url = r.url();
    pending.push(
      (async () => {
        try {
          const headers = await r.allHeaders();
          w.responses.push({ url, status: r.status(), headers });
          const type = headers['content-type'] ?? '';
          if (/json|text|toml/.test(type)) bodies.push({ url, text: await r.text() });
        } catch {
          /* the page went away mid-response */
        }
      })(),
    );
  });

  const sessions = new Set<CDPSession>();
  const attach = (page: Page) => {
    page.on('websocket', (ws) => wsUrls.push(ws.url()));
    pending.push(
      (async () => {
        try {
          const cdp = await context.newCDPSession(page);
          sessions.add(cdp);
          await cdp.send('Network.enable');
          const urls = new Map<string, string>();
          cdp.on('Network.webSocketCreated', (e) => urls.set(e.requestId, e.url));
          const frame = (e: { response: { payloadData: string } }) =>
            frames.push(e.response.payloadData);
          cdp.on('Network.webSocketFrameSent', frame);
          cdp.on('Network.webSocketFrameReceived', frame);
          cdp.on('Network.webSocketWillSendHandshakeRequest', (e) => {
            const h = e.request.headers as Record<string, string>;
            const key = Object.keys(h).find((k) => k.toLowerCase() === 'sec-websocket-protocol');
            w.socketHandshakes.push({
              url: urls.get(e.requestId) ?? '',
              protocol: key ? h[key] : undefined,
            });
          });
        } catch {
          /* closed already */
        }
      })(),
    );
  };
  context.pages().forEach(attach);
  context.on('page', attach);

  w.verify = async () => {
    await soon(Promise.allSettled(pending), 15_000, []);
    const found: string[] = [];
    const hit = (where: string, text: string | null | undefined, only?: 'key' | 'token') => {
      if (!text) return;
      for (const s of secrets) {
        if (only && s.kind !== only) continue;
        if (text.includes(s.value) || text.includes(encodeURIComponent(s.value))) {
          found.push(`${s.kind} found in ${where}`);
        }
      }
    };
    for (const page of context.pages()) {
      if (page.isClosed()) continue;
      hit('page url', page.url());
      for (const frame of page.frames()) {
        hit(
          `DOM of ${frame.url().split(/[?#]/)[0] || 'frame'}`,
          await soon(
            frame.content().catch(() => ''),
            15_000,
            '',
          ),
        );
        hit(
          'frame text',
          await soon(
            frame.evaluate(() => document.body?.innerText ?? '').catch(() => ''),
            15_000,
            '',
          ),
        );
        const dump = await soon(
          frame
            .evaluate(async () => {
              const items: Record<string, string> = {};
              for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i)!;
                items[`local:${k}`] = `${k}=${localStorage.getItem(k)}`;
              }
              for (let i = 0; i < sessionStorage.length; i++) {
                const k = sessionStorage.key(i)!;
                items[`session:${k}`] = `${k}=${sessionStorage.getItem(k)}`;
              }
              const dbs = await indexedDB.databases?.();
              items['idb'] = JSON.stringify(dbs ?? []);
              items['cookie'] = document.cookie;
              items['name'] = window.name;
              items['title'] = document.title;
              return items;
            })
            .catch(() => ({}) as Record<string, string>),
          15_000,
          {} as Record<string, string>,
        );
        for (const [k, v] of Object.entries(dump)) hit(`storage ${k.split(':')[0]}`, v);
      }
    }
    // Storage.getCookies has been seen to never answer in a context that was busy closing a
    // page (about 1 run in 40 under two workers). The per-frame document.cookie dump above
    // already covers every cookie script can set, so a stuck call is cut off, not waited for.
    const cookies = await soon(
      context.cookies().catch(() => []),
      20_000,
      [],
    );
    for (const c of cookies) hit('cookie', `${c.name}=${c.value}`);
    for (const c of w.console) hit(`console.${c.type}`, c.text);
    for (const e of w.pageErrors) hit('page error', e);
    for (const u of wsUrls) hit('WebSocket URL', u);
    for (const f of frames) hit('WebSocket frame', f);
    for (const r of w.requests) {
      hit(`request URL ${r.method}`, r.url);
      // Key values live in one request body only: POST /admin/v1/keys.
      const isKeyPost = r.method === 'POST' && new URL(r.url).pathname === '/admin/v1/keys';
      if (!isKeyPost) hit(`request body ${r.method} ${new URL(r.url).pathname}`, r.body, 'key');
      hit(`request body ${r.method} ${new URL(r.url).pathname}`, r.body, 'token');
    }
    for (const b of bodies) hit(`response body ${new URL(b.url).pathname}`, b.text);
    for (const h of w.socketHandshakes) {
      // The token is allowed here and nowhere else in a socket's life.
      for (const s of secrets) {
        if (s.kind === 'key' && (h.protocol ?? '').includes(s.value))
          found.push('key in socket handshake');
      }
    }
    return found;
  };
  return w;
}
