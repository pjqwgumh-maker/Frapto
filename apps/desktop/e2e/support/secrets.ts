// SPDX-License-Identifier: Apache-2.0
import type { BrowserContext, CDPSession, Frame, Page } from '@playwright/test';
import { VIOLATION_MARK, collectSecurityViolations } from './audit';

/**
 * A token-shaped string that no relay ever issued (`frl_` + 43 characters). A test types it where a person
 * would type a token the relay then refuses, and then looks for it everywhere, as for a real one.
 */
export const CANARY_TOKEN = `frl_E2ECANARY${'x'.repeat(34)}`;

/** What a relay token looks like. Any such string where a token must not be is a leak, whoever issued it. */
const TOKEN_SHAPE = /frl_[0-9A-Za-z]{30,}/;

/**
 * A deadline, not a wait: a browser call that never answers must not eat the test's budget, so after `ms`
 * the fallback is used. Nothing is slept; an answer that comes sooner is used at once.
 */
async function soon<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  const late = new Promise<T>((r) =>
    AbortSignal.timeout(ms).addEventListener('abort', () => r(fallback), { once: true }),
  );
  return Promise.race([p, late]);
}

/** The spellings a secret can take on its way somewhere: as is, URL-encoded, base64 (Basic auth). */
function spellings(secret: string): string[] {
  return [secret, encodeURIComponent(secret), Buffer.from(secret, 'utf8').toString('base64')];
}

function look(where: string, text: string | null | undefined, secrets: string[], shape: boolean) {
  const found: string[] = [];
  if (!text) return found;
  if (secrets.some((s) => spellings(s).some((x) => text.includes(x)))) found.push(where);
  else if (shape && TOKEN_SHAPE.test(text)) found.push(`${where} (token-shaped)`);
  return found;
}

/** Everything in the page that holds text, in the browser: fields, storage, IndexedDB, caches, timing entries. */
async function pageDump(frame: Frame): Promise<Record<string, string>> {
  return frame
    .evaluate(async () => {
      const out: Record<string, string> = {};
      // Values of inputs are not in innerHTML; the attribute would be, and both are read.
      out['fields'] = [...document.querySelectorAll('input, textarea, select')]
        .map((e) => `${(e as HTMLInputElement).value}|${e.getAttribute('value') ?? ''}`)
        .join('\n');
      const items: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i) ?? '';
        items.push(`${k}=${localStorage.getItem(k)}`);
      }
      out['localStorage'] = items.join('\n');
      const sess: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i) ?? '';
        sess.push(`${k}=${sessionStorage.getItem(k)}`);
      }
      out['sessionStorage'] = sess.join('\n');
      out['cookie'] = document.cookie;
      out['window.name'] = window.name;
      out['title'] = document.title;
      out['referrer'] = document.referrer;
      out['history.state'] = JSON.stringify(history.state);
      out['resource urls'] = performance
        .getEntriesByType('resource')
        .map((e) => e.name)
        .join('\n');
      try {
        out['cache names'] = (await caches.keys()).join('\n');
      } catch {
        /* no CacheStorage on this origin */
      }
      try {
        const regs = await navigator.serviceWorker.getRegistrations();
        out['service workers'] = regs.map((r) => r.scope).join('\n');
      } catch {
        /* none */
      }
      try {
        const dbs = (await indexedDB.databases?.()) ?? [];
        const parts: string[] = [JSON.stringify(dbs)];
        for (const d of dbs) {
          const name = d.name;
          if (!name) continue;
          await new Promise<void>((done) => {
            const rq = indexedDB.open(name);
            rq.onerror = () => done();
            rq.onsuccess = () => {
              const db = rq.result;
              const stores = [...db.objectStoreNames];
              if (stores.length === 0) {
                db.close();
                done();
                return;
              }
              const tx = db.transaction(stores, 'readonly');
              let left = stores.length;
              const one = () => {
                if (--left === 0) {
                  db.close();
                  done();
                }
              };
              for (const s of stores) {
                const g = tx.objectStore(s).getAll();
                g.onsuccess = () => {
                  try {
                    parts.push(JSON.stringify(g.result));
                  } catch {
                    /* not serialisable */
                  }
                  one();
                };
                g.onerror = one;
              }
            };
          });
        }
        out['indexedDB'] = parts.join('\n');
      } catch {
        /* no IndexedDB */
      }
      return out;
    })
    .catch(() => ({}) as Record<string, string>);
}

/**
 * A snapshot of one page, now: its URL, the DOM of every frame (markup, visible text, the accessibility
 * tree, the values of fields), local / session storage, cookies, IndexedDB names AND contents, CacheStorage,
 * service worker scopes, the URLs of every resource it loaded, `document.title`, `window.name`, the referrer
 * and the history state. Returns where each secret (or, with `shape`, any token-shaped string) was found; the
 * secret itself is never in the answer. `[]` means none found.
 */
export async function scanForSecrets(
  page: Page,
  secrets: string[],
  o: { shape?: boolean } = {},
): Promise<string[]> {
  const shape = o.shape ?? true;
  const found: string[] = [];
  const hit = (where: string, text: string | null | undefined) =>
    found.push(...look(where, text, secrets, shape));
  hit('page url', page.url());
  for (const frame of page.frames()) {
    const at = frame.url().split(/[?#]/)[0] || 'frame';
    hit(
      `DOM markup of ${at}`,
      await soon(
        frame.content().catch(() => ''),
        15_000,
        '',
      ),
    );
    hit(
      `visible text of ${at}`,
      await soon(
        frame.evaluate(() => document.body?.innerText ?? '').catch(() => ''),
        15_000,
        '',
      ),
    );
    hit(
      `accessibility tree of ${at}`,
      await soon(
        frame
          .locator('body')
          .ariaSnapshot()
          .catch(() => ''),
        15_000,
        '',
      ),
    );
    const dump = await soon(pageDump(frame), 15_000, {} as Record<string, string>);
    for (const [k, v] of Object.entries(dump)) hit(k, v);
  }
  const cookies = await soon(
    page
      .context()
      .cookies()
      .catch(() => []),
    20_000,
    [],
  );
  for (const c of cookies) hit('cookie jar', `${c.name}=${c.value}`);
  return [...new Set(found)];
}

export interface Watch {
  /** Adds a secret to look for (a token after a restart, a typed canary). */
  secret(value: string): void;
  /** A place the token may be sent to (its relay's origin); any other request carrying it is a leak. */
  bearerOrigin(origin: string): void;
  /** Everything the page logged or threw, for assertions on the console itself. */
  console: { type: string; text: string }[];
  pageErrors: string[];
  /** `<directive> <blocked uri>` for every securitypolicyviolation in every page of the context. */
  cspViolations: string[];
  requests: { method: string; url: string; body: string | null; auth: string | undefined }[];
  /** The handshakes of event sockets as the browser sent them (the token may travel in the subprotocol only). */
  socketHandshakes: { url: string; protocol: string | undefined }[];
  /** Where a secret was found, over the whole life of the context (see `verify`). Never the secret. */
  verify(): Promise<string[]>;
}

/**
 * Watches everything a browser context does, from its creation, and checks at the end that no watched secret
 * was visible where it must not be: in the URL of any page or any request (query and fragment included), in
 * a request body, in a request header other than `Authorization` (and there only for the relay's own origin),
 * in the DOM and storage of every open page (see `scanForSecrets`), in console output, in page errors, in
 * response bodies (JSON, TOML, text: a chat stream is excluded on purpose, it is what the test made a model
 * say), or in a WebSocket URL or frame. A CSP violation anywhere is recorded as well.
 */
export async function watchContext(
  context: BrowserContext,
  secrets: string[] = [],
): Promise<Watch> {
  const known = [...secrets];
  const bearerOrigins = new Set<string>();
  const w: Watch = {
    secret: (v) => {
      if (v && !known.includes(v)) known.push(v);
    },
    bearerOrigin: (o) => void bearerOrigins.add(o),
    console: [],
    pageErrors: [],
    cspViolations: [],
    requests: [],
    socketHandshakes: [],
    verify: async () => [],
  };
  const headerLeaks: string[] = [];
  const bodies: { url: string; text: string }[] = [];
  const wsUrls: string[] = [];
  const frames: string[] = [];
  const pending: Promise<void>[] = [];

  await collectSecurityViolations(context);

  context.on('console', (m) => {
    const text = m.text();
    if (text.startsWith(VIOLATION_MARK)) w.cspViolations.push(text.slice(VIOLATION_MARK.length));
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
    pending.push(
      (async () => {
        try {
          const headers = await r.allHeaders();
          const origin = new URL(r.url()).origin;
          for (const [name, value] of Object.entries(headers)) {
            const carries = known.some((s) => spellings(s).some((x) => value.includes(x)));
            if (!carries) continue;
            if (name.toLowerCase() === 'authorization' && bearerOrigins.has(origin)) continue;
            headerLeaks.push(`token in request header ${name} to ${origin}`);
          }
        } catch {
          /* page went away */
        }
      })(),
    );
  });
  context.on('response', (r) => {
    const url = r.url();
    pending.push(
      (async () => {
        try {
          const type = (await r.allHeaders())['content-type'] ?? '';
          if (/json|toml|text\/plain|text\/html/.test(type))
            bodies.push({ url, text: await r.text() });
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
    const found: string[] = [...headerLeaks];
    const hit = (where: string, text: string | null | undefined) =>
      found.push(...look(where, text, known, true));
    for (const page of context.pages()) {
      if (page.isClosed()) continue;
      found.push(...(await scanForSecrets(page, known)));
    }
    for (const c of w.console) hit(`console.${c.type}`, c.text);
    for (const e of w.pageErrors) hit('page error', e);
    for (const u of wsUrls) hit('WebSocket URL', u);
    for (const f of frames) hit('WebSocket frame', f);
    for (const r of w.requests) {
      const path = new URL(r.url).pathname;
      hit(`request URL ${r.method} ${path}`, r.url);
      hit(`request body ${r.method} ${path}`, r.body);
    }
    for (const b of bodies) hit(`response body ${new URL(b.url).pathname}`, b.text);
    return [...new Set(found)];
  };
  return w;
}
