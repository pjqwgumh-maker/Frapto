// SPDX-License-Identifier: Apache-2.0
import type { BrowserContext, CDPSession, Frame, Page } from '@playwright/test';
import { VIOLATION_MARK, collectSecurityViolations } from './audit';

/**
 * A token-shaped string that no relay ever issued (`frl_` + 43 characters). A test types it where a person
 * would type a token the relay then refuses, and then looks for it everywhere, as for a real one.
 */
export const CANARY_TOKEN = `frl_E2ECANARY${'x'.repeat(34)}`;

/**
 * What a relay token looks like: `frl_` + 43 base62 characters (relay/internal/discovery/token.go, `NewToken`:
 * "frl_" + base62 of 32 random bytes, zero-padded to 43). Any such string where a token must not be is a leak,
 * whoever issued it. Three shapes: a long prefix of a token (16 or more characters after `frl_`: a token cut
 * short is still most of a secret), and the bare random part without `frl_` (exactly 43 base62 characters with
 * a digit, a lower-case and an upper-case letter in them, and no word character next to it, so that an ordinary
 * word or a hash does not look like one).
 */
const TOKEN_SHAPES: RegExp[] = [
  /frl_[0-9A-Za-z]{16,}/,
  /(?<![0-9A-Za-z_-])(?=[0-9A-Za-z]*[0-9])(?=[0-9A-Za-z]*[a-z])(?=[0-9A-Za-z]*[A-Z])[0-9A-Za-z]{43}(?![0-9A-Za-z_-])/,
];
const tokenShaped = (text: string): boolean => TOKEN_SHAPES.some((r) => r.test(text));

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

/**
 * The spellings a secret can take on its way somewhere: as is, URL-encoded, base64 at each of the three
 * alignments it can have inside a longer base64 string (`user:token` in Basic auth, a JSON string), hex,
 * reversed, and, for a token with the `frl_` prefix, its bare random part. Not covered: encryption, hashes,
 * deliberate splitting of the secret over several places.
 */
function spellings(secret: string): string[] {
  const out = new Set<string>([secret, encodeURIComponent(secret)]);
  for (const pad of [0, 1, 2]) {
    const b = Buffer.from(' '.repeat(pad) + secret, 'utf8')
      .toString('base64')
      .replace(/=+$/, '');
    // The characters that depend on the bytes before or after the secret are left out.
    const start = [0, 2, 3][pad]!;
    const tail = (pad + secret.length) % 3 === 0 ? 0 : 2;
    const core = b.slice(start, b.length - tail);
    if (core.length >= 12) out.add(core);
  }
  out.add(Buffer.from(secret, 'utf8').toString('hex'));
  out.add([...secret].reverse().join(''));
  if (secret.startsWith('frl_') && secret.length >= 24) out.add(secret.slice(4));
  return [...out];
}

function look(where: string, text: string | null | undefined, secrets: string[], shape: boolean) {
  const found: string[] = [];
  if (!text) return found;
  if (secrets.some((s) => spellings(s).some((x) => text.includes(x)))) found.push(where);
  else if (shape && tokenShaped(text)) found.push(`${where} (token-shaped)`);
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
        const names = await caches.keys();
        out['cache names'] = names.join('\n');
        const parts: string[] = [];
        for (const n of names) {
          const c = await caches.open(n);
          for (const rq of await c.keys()) {
            parts.push(rq.url);
            const rs = await c.match(rq);
            if (rs) parts.push([...rs.headers].join('\n'), await rs.clone().text());
          }
        }
        out['cache contents'] = parts.join('\n');
      } catch {
        /* no CacheStorage on this origin */
      }
      try {
        // Properties the page itself added to `window` (a fresh iframe's window shows what a browser has).
        const probe = document.createElement('iframe');
        probe.style.display = 'none';
        document.body.append(probe);
        const base = new Set(Object.getOwnPropertyNames(probe.contentWindow ?? {}));
        probe.remove();
        const own: string[] = [];
        const seen = new WeakSet<object>();
        const walk = (v: unknown, depth: number): string => {
          if (typeof v === 'string') return v;
          if (typeof v === 'function' || typeof v === 'symbol' || v === undefined) return '';
          if (typeof v !== 'object' || v === null) return String(v);
          if (depth > 4 || seen.has(v)) return '';
          seen.add(v);
          if (v instanceof Map)
            return [...v].map(([k, x]) => walk(k, depth + 1) + '=' + walk(x, depth + 1)).join('\n');
          if (v instanceof Set || Array.isArray(v))
            return [...(v as Iterable<unknown>)].map((x) => walk(x, depth + 1)).join('\n');
          if (v instanceof Node || v instanceof Window) return '';
          return Object.entries(v)
            .map(([k, x]) => k + '=' + walk(x, depth + 1))
            .join('\n');
        };
        for (const k of Object.getOwnPropertyNames(window)) {
          if (base.has(k)) continue;
          try {
            own.push(k + '=' + walk((window as unknown as Record<string, unknown>)[k], 0));
          } catch {
            /* a getter that throws */
          }
        }
        out['window properties'] = own.join('\n');
      } catch {
        /* no iframe allowed */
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

/**
 * Runs in every page of the context BEFORE the app's own scripts (an init script). It wraps the places a secret
 * could be written to, and reports every value that passes (one call of `sink` per value) to the test's side, so
 * that a leak that is removed again before the end of the test is still on record: web and session storage,
 * `document.cookie`, history, the clipboard, `postMessage` and BroadcastChannel, Cache Storage `put`,
 * IndexedDB `put`/`add`, the bodies and URLs of `fetch`, XHR and `sendBeacon`, `WebSocket.send`, object URLs,
 * `window.open`, every DOM change (text, new nodes, attribute values) and every response body of `fetch` as it
 * arrives (event streams, octet streams and scripts included: the page reads a copy of the stream, so nothing
 * waits for it to end). Request HEADERS are not reported here (the relay's own `Authorization` header is
 * allowed; the network layer checks the headers).
 *
 * Self-contained on purpose: it is sent to the browser as source text.
 */
function installTrace(): void {
  const w = window as unknown as Record<string, unknown>;
  const sink = w['__e2eTrace'] as ((kind: string, id: string, text: string) => unknown) | undefined;
  if (typeof sink !== 'function') return;
  try {
    delete w['__e2eTrace'];
  } catch {
    /* stays where it is; it is a function and the window scan skips functions */
  }
  let n = 0;
  const report = (kind: string, text: string, id = String(n++)) => {
    try {
      void sink(kind, id, text.slice(0, 2_000_000));
    } catch {
      /* the test is over */
    }
  };
  const dec = (d: BufferSource): string => {
    const u = ArrayBuffer.isView(d)
      ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength)
      : new Uint8Array(d);
    // Both a UTF-8 and a UTF-16 reading: a typed array of 16-bit units is text too.
    return new TextDecoder().decode(u) + '\n' + new TextDecoder('utf-16le').decode(u);
  };
  const seen = new WeakSet<object>();
  const flat = (v: unknown, depth = 0): string => {
    if (typeof v === 'string') return v;
    if (typeof v === 'function' || typeof v === 'symbol' || v === undefined || v === null)
      return '';
    if (typeof v !== 'object') return String(v);
    if (depth > 6 || seen.has(v)) return '';
    seen.add(v);
    try {
      if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return dec(v as BufferSource);
      if (v instanceof Map)
        return [...v].map(([k, x]) => flat(k, depth + 1) + '=' + flat(x, depth + 1)).join('\n');
      if (v instanceof Set || Array.isArray(v))
        return [...(v as Iterable<unknown>)].map((x) => flat(x, depth + 1)).join('\n');
      if (v instanceof Error) return `${v.name}: ${v.message}\n${v.stack ?? ''}`;
      if (v instanceof URLSearchParams || v instanceof URL) return v.toString();
      if (v instanceof FormData)
        return [...v].map(([k, x]) => k + '=' + (typeof x === 'string' ? x : x.name)).join('\n');
      if (v instanceof Node || v instanceof Window) return '';
      return Object.entries(v)
        .map(([k, x]) => k + '=' + flat(x, depth + 1))
        .join('\n');
    } catch {
      return '';
    } finally {
      seen.delete(v);
    }
  };
  const bodyText = async (b: unknown): Promise<string> => {
    if (b instanceof Blob) return b.text().catch(() => '');
    return flat(b);
  };
  // A browser API that this page does not have (an insecure context has no Cache or Clipboard) is skipped.
  const proto = (name: string): object | undefined =>
    (w[name] as { prototype?: object } | undefined)?.prototype;
  const wrap = (target: object | undefined, name: string, make: (orig: never) => unknown) => {
    if (!target) return;
    const orig = (target as Record<string, unknown>)[name];
    if (typeof orig !== 'function') return;
    try {
      Object.defineProperty(target, name, {
        value: make(orig as never),
        configurable: true,
        writable: true,
      });
    } catch {
      /* not configurable in this browser */
    }
  };

  // Storage, cookie, history.
  wrap(
    proto('Storage'),
    'setItem',
    (orig: (k: string, v: string) => void) =>
      function (this: Storage, k: string, v: string) {
        report(
          this === window.localStorage ? 'localStorage.setItem' : 'sessionStorage.setItem',
          `${k}=${v}`,
        );
        return orig.call(this, k, v);
      },
  );
  try {
    const d = Object.getOwnPropertyDescriptor(proto('Document') ?? {}, 'cookie');
    if (d?.set && d.get) {
      const set = d.set;
      Object.defineProperty(proto('Document') as object, 'cookie', {
        ...d,
        set(this: Document, v: string) {
          report('document.cookie', String(v));
          set.call(this, v);
        },
      });
    }
  } catch {
    /* fixed */
  }
  for (const m of ['pushState', 'replaceState'] as const) {
    wrap(
      proto('History'),
      m,
      (orig: (s: unknown, t: string, u?: string | URL | null) => void) =>
        function (this: History, state: unknown, t: string, url?: string | URL | null) {
          report(`history.${m}`, `${String(url ?? '')}\n${flat(state)}`);
          return orig.call(this, state, t, url);
        },
    );
  }

  // Clipboard, messages, windows, object URLs.
  try {
    wrap(
      proto('Clipboard'),
      'writeText',
      (orig: (t: string) => Promise<void>) =>
        function (this: Clipboard, t: string) {
          report('clipboard.writeText', String(t));
          return orig.call(this, t);
        },
    );
    wrap(
      proto('Clipboard'),
      'write',
      (orig: (i: ClipboardItems) => Promise<void>) =>
        function (this: Clipboard, items: ClipboardItems) {
          for (const item of items)
            for (const type of item.types)
              void item
                .getType(type)
                .then((b) => b.text())
                .then(
                  (t) => report(`clipboard.write ${type}`, t),
                  () => {},
                );
          return orig.call(this, items);
        },
    );
  } catch {
    /* no clipboard API */
  }
  wrap(
    window,
    'postMessage',
    (orig: (...a: unknown[]) => void) =>
      function (this: Window, ...a: unknown[]) {
        report('postMessage', flat(a[0]));
        return orig.apply(this, a);
      },
  );
  wrap(
    proto('MessagePort'),
    'postMessage',
    (orig: (...a: unknown[]) => void) =>
      function (this: MessagePort, ...a: unknown[]) {
        report('MessagePort.postMessage', flat(a[0]));
        return orig.apply(this, a);
      },
  );
  wrap(
    proto('BroadcastChannel'),
    'postMessage',
    (orig: (m: unknown) => void) =>
      function (this: BroadcastChannel, m: unknown) {
        report('BroadcastChannel.postMessage', flat(m));
        return orig.call(this, m);
      },
  );
  wrap(
    window,
    'open',
    (orig: (...a: unknown[]) => unknown) =>
      function (this: Window, ...a: unknown[]) {
        report('window.open', String(a[0] ?? ''));
        return orig.apply(this, a);
      },
  );
  wrap(
    URL,
    'createObjectURL',
    (orig: (o: Blob | MediaSource) => string) =>
      function (this: unknown, o: Blob | MediaSource) {
        if (o instanceof Blob)
          void o.text().then(
            (t) => report('URL.createObjectURL', t),
            () => {},
          );
        return orig.call(this, o);
      },
  );

  // Caches and databases.
  wrap(
    proto('Cache'),
    'put',
    (orig: (r: RequestInfo | URL, s: Response) => Promise<void>) =>
      function (this: Cache, r: RequestInfo | URL, res: Response) {
        report('cache.put url', r instanceof Request ? r.url : String(r));
        void res
          .clone()
          .text()
          .then(
            (t) => report('cache.put body', t),
            () => {},
          );
        return orig.call(this, r, res);
      },
  );
  for (const m of ['put', 'add'] as const) {
    wrap(
      proto('IDBObjectStore'),
      m,
      (orig: (v: unknown, k?: IDBValidKey) => IDBRequest) =>
        function (this: IDBObjectStore, v: unknown, k?: IDBValidKey) {
          report(`indexedDB.${m}`, `${flat(k)}\n${flat(v)}`);
          return orig.call(this, v, k);
        },
    );
  }

  // Requests and responses made by the page itself.
  wrap(
    window,
    'fetch',
    (orig: typeof fetch) =>
      async function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
        const id = String(n++);
        const url = input instanceof Request ? input.url : String(input);
        report('fetch request url', url, id + 'u');
        if (init?.body != null)
          void bodyText(init.body).then((t) => report('fetch request body', t, id + 'b'));
        const res = await orig.call(this, input, init);
        try {
          const copy = res.clone();
          const path = new URL(res.url || url, location.href).pathname;
          if (copy.body) {
            const reader = copy.body.getReader();
            const dc = new TextDecoder();
            void (async () => {
              try {
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  report(`fetch response ${path}`, dc.decode(value, { stream: true }), id + 'r');
                }
              } catch {
                /* aborted by the page */
              }
            })();
          }
        } catch {
          /* no body to copy */
        }
        return res;
      },
  );
  wrap(
    proto('XMLHttpRequest'),
    'open',
    (orig: (...a: unknown[]) => void) =>
      function (this: XMLHttpRequest, ...a: unknown[]) {
        report('XHR url', String(a[1] ?? ''));
        return orig.apply(this, a);
      },
  );
  wrap(
    proto('XMLHttpRequest'),
    'send',
    (orig: (b?: Document | XMLHttpRequestBodyInit | null) => void) =>
      function (this: XMLHttpRequest, b?: Document | XMLHttpRequestBodyInit | null) {
        void bodyText(b).then((t) => report('XHR body', t));
        return orig.call(this, b);
      },
  );
  wrap(
    proto('Navigator'),
    'sendBeacon',
    (orig: (u: string | URL, d?: BodyInit | null) => boolean) =>
      function (this: Navigator, u: string | URL, d?: BodyInit | null) {
        report('sendBeacon url', String(u));
        void bodyText(d).then((t) => report('sendBeacon body', t));
        return orig.call(this, u, d);
      },
  );
  wrap(
    proto('WebSocket'),
    'send',
    (orig: (d: string | ArrayBufferLike | Blob | ArrayBufferView) => void) =>
      function (this: WebSocket, d: string | ArrayBufferLike | Blob | ArrayBufferView) {
        void bodyText(d).then((t) => report('WebSocket.send', t));
        return orig.call(this, d);
      },
  );

  // The DOM: every text, new node and attribute value, including what is removed again at once.
  // What a person is typing into a field is not reported here (it is there while they type, by design); the
  // snapshot scan reads every field at the end.
  const nodeText = (node: Node): string => {
    if (!(node instanceof Element)) return (node.textContent ?? '').slice(0, 20_000);
    const c = node.cloneNode(true) as Element;
    for (const f of [c, ...c.querySelectorAll('input, textarea, select')])
      f.removeAttribute('value');
    return c.outerHTML.slice(0, 20_000);
  };
  const watchDom = () => {
    const mo = new MutationObserver((list) => {
      for (const m of list) {
        if (m.type === 'characterData')
          report('DOM text', `${m.oldValue ?? ''}\n${m.target.textContent ?? ''}`);
        else if (
          m.type === 'attributes' &&
          m.target instanceof Element &&
          !(m.attributeName === 'value' && /^(INPUT|TEXTAREA|SELECT)$/.test(m.target.tagName))
        )
          report(
            `DOM attribute ${m.attributeName}`,
            `${m.oldValue ?? ''}\n${m.target.getAttribute(m.attributeName ?? '') ?? ''}`,
          );
        else for (const a of m.addedNodes) report('DOM node', nodeText(a));
      }
    });
    mo.observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      characterDataOldValue: true,
      attributes: true,
      attributeOldValue: true,
    });
  };
  watchDom();
}

/** Turns one console argument into text: strings, objects, Map, Set, errors, typed arrays (browser side). */
function consoleArgText(v: unknown): string {
  const seen = new WeakSet<object>();
  const flat = (x: unknown, depth: number): string => {
    if (typeof x === 'string') return x;
    if (typeof x === 'function') return x.toString().slice(0, 2000);
    if (typeof x === 'symbol') return x.toString();
    if (typeof x !== 'object' || x === null) return String(x);
    if (depth > 6 || seen.has(x)) return '';
    seen.add(x);
    if (x instanceof Error) return `${x.name}: ${x.message}\n${x.stack ?? ''}`;
    if (x instanceof ArrayBuffer || ArrayBuffer.isView(x)) {
      const u = ArrayBuffer.isView(x)
        ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength)
        : new Uint8Array(x);
      return new TextDecoder().decode(u) + '\n' + new TextDecoder('utf-16le').decode(u);
    }
    if (x instanceof Map)
      return [...x].map(([k, y]) => flat(k, depth + 1) + '=' + flat(y, depth + 1)).join('\n');
    if (x instanceof Set || Array.isArray(x))
      return [...(x as Iterable<unknown>)].map((y) => flat(y, depth + 1)).join('\n');
    if (x instanceof Node) return (x as Element).outerHTML ?? x.textContent ?? '';
    return Object.entries(x)
      .map(([k, y]) => k + '=' + flat(y, depth + 1))
      .join('\n');
  };
  return flat(v, 0);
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
  /**
   * Everything the page wrote or sent while the test ran, as `kind` -> text (see `installTrace`). A value that
   * was written and taken away again is here, and `verify` reads it.
   */
  trace: Map<string, string>;
  /**
   * This test makes the model say a token on purpose (it checks that the page masks it): the body of the chat
   * stream is not read for tokens. Everything else still is.
   */
  chatStreamMayEcho(): void;
  /** Where a secret was found, over the whole life of the context (see `verify`). Never the secret. */
  verify(): Promise<string[]>;
}

/**
 * Watches everything a browser context does, from its creation, and checks at the end that no watched secret
 * was visible where it must not be: in the URL of any page or any request (query and fragment included), in
 * a request body, in a request header other than `Authorization` (and there only for the relay's own origin),
 * in the DOM and storage of every open page (see `scanForSecrets`), in console output (Map, Set, errors and
 * typed arrays opened), in page errors, in response bodies (JSON, TOML, text, HTML, scripts, octet streams,
 * and the body of every `fetch` response, event streams included, read as it arrives), or in a WebSocket URL
 * or frame. It also RECORDS, while the test runs, what the page writes or sends (see `installTrace`), so a
 * secret that was written and removed again is still found. A CSP violation anywhere is recorded as well.
 *
 * Limits, on purpose and stated where a reader looks: the chat stream is read for tokens too unless the test
 * calls `chatStreamMayEcho()`; what a person is typing into a field is read only by the end-state snapshot;
 * `EventSource` and script/`<link>` loads are seen only by their network response (not streamed); a
 * `<a download>` that is never attached, `execCommand('copy')`, drag and drop, the printed page, service-worker
 * scripts, encrypted or hashed secrets, and a secret split over several places are NOT seen; and a token
 * shorter than 16 characters after `frl_` is not token-shaped (it is found only if it is a watched value).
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
    trace: new Map(),
    chatStreamMayEcho: () => void (echo = true),
    verify: async () => [],
  };
  let echo = false;
  const headerLeaks: string[] = [];
  const bodies: { url: string; text: string }[] = [];
  const wsUrls: string[] = [];
  const frames: string[] = [];
  const pending: Promise<void>[] = [];
  let total = 0;

  await collectSecurityViolations(context);
  await context.exposeBinding('__e2eTrace', (_src, kind: string, id: string, text: string) => {
    if (total > 16_000_000) return; // a runaway page must not eat the test runner's memory
    total += text.length;
    const key = `${kind}#${id}`;
    w.trace.set(key, (w.trace.get(key) ?? '') + text);
  });
  await context.addInitScript(installTrace);

  context.on('console', (m) => {
    const text = m.text();
    if (text.startsWith(VIOLATION_MARK)) w.cspViolations.push(text.slice(VIOLATION_MARK.length));
    w.console.push({ type: m.type(), text });
    // `console.log(obj)` prints "JSHandle@object" in text(): read the arguments' values as well.
    pending.push(
      (async () => {
        try {
          const vals = await Promise.all(
            m.args().map((a) => a.evaluate(consoleArgText).catch(() => '')),
          );
          const extra = vals.filter((v) => v !== '');
          if (extra.length) w.console.push({ type: m.type(), text: extra.join('\n') });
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
          if (/json|toml|text\/plain|text\/html|javascript|octet-stream|xml|css/.test(type))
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
    // What the pages wrote and sent while the test ran, including what was taken away again.
    await Promise.all(
      context.pages().map((p) => (p.isClosed() ? undefined : p.evaluate(() => 0).catch(() => 0))),
    );
    for (const [key, text] of w.trace) {
      const kind = key.slice(0, key.lastIndexOf('#'));
      if (echo && kind === 'fetch response /v1/chat/completions') continue;
      hit(`while the test ran: ${kind}`, text);
    }
    return [...new Set(found)];
  };
  return w;
}
