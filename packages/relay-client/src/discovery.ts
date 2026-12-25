// SPDX-License-Identifier: Apache-2.0
//
// Finding the relay (spec §4.2), the same order and rules as
// relay/internal/discovery/discovery.go (Discover), with the checks the Go
// client does not make because it never sends the token off this machine:
//   1. FRAPTO_RELAY_URL + FRAPTO_RELAY_TOKEN, both set (Go ignores a lone one; here it is an error)
//   2. <run>/relay.json (the relay writes it 0600, by rename, so a reader never sees half of it)
//   3. GET <base_url>/admin/v1/health must answer 200
//
// Identity: a 200 is not enough. The health body (capped, inside the same deadline) must be the
// relay's own {"status":"ok","version":<string>} with a JSON content type, and for relay.json the
// version must equal its relay_version. This stops the token going to whatever else owns the port of
// a dead relay (a dev server answers 200 everywhere). It is not proof against a deliberate impostor
// (shape and version are public); that needs a relay change (pid / HMAC challenge), see the followups.
//
// For the chat client (Task 5): send the token only after discoverRelay has succeeded, re-run it on a
// 401 (the token rotates at every relay start), and keep the token off any proxy: with
// NODE_USE_ENV_PROXY=1 and HTTP_PROXY set, Node would route even http://127.0.0.1 through the proxy
// unless NO_PROXY covers loopback, so use an explicit proxy-less dispatcher for http targets.
//
// Nothing in an error, a warning or a connection's JSON may contain the token,
// the file's text, or a full path. Error text is fixed per failure; values read
// from the environment or the file are never interpolated except a version
// number that has been checked to be an integer.

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { Secret } from '@frapto/api-client';
import { dirFile, resolveDirs } from './dirs';
import { proxyFreeFetch } from './directFetch';
import {
  RelayUnavailableError,
  type RelayUnavailableDetail,
  type RelayUnavailableReason,
} from './errors';

export interface RelayConnection {
  baseUrl: string;
  token: Secret;
  source: 'env' | 'file';
  mode?: string;
  relayVersion?: string;
  pid?: number;
  warnings: string[];
}

/**
 * `platform`, `home`, `fetch` and `pidAlive` are test seams (@internal): `platform: 'win32'` switches the
 * owner and permission checks off. Nothing user-controlled (a flag, a config key) may be wired to them.
 */
export interface DiscoverOptions {
  env?: Record<string, string | undefined>;
  /** @internal */
  platform?: NodeJS.Platform;
  /** @internal */
  home?: string;
  /** @internal */
  fetch?: typeof fetch;
  /** @internal */
  pidAlive?: (pid: number) => boolean;
  /** Health check budget; default 2000 (as Go). */
  timeoutMs?: number;
}

/** Same cap as apps/relay-desktop's relay-link (MAX_DISCOVERY_BYTES). */
const MAX_DISCOVERY_BYTES = 64 * 1024;
/** The relay's health answer is ~40 bytes; anything past this is not a relay. */
const MAX_HEALTH_BYTES = 4 * 1024;
const DEFAULT_TIMEOUT_MS = 2000;
/** What the relay writes into relay.json: `"http://" + listener.Addr()`, a numeric address. */
const FILE_LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);
/** The environment may also name it (it is the user's own value). */
const ENV_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** A bearer credential: visible ASCII, no space. Anything else could end up splitting a header. */
const TOKEN_SHAPE = /^[\x21-\x7e]{1,4096}$/;
/** A version string worth showing: short, printable. */
const VERSION_SHAPE = /^[\x21-\x7e]{1,64}$/;
/** Failures that mean "nothing is listening there", as opposed to "something answered oddly". */
const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const START = 'Start it with: frapto-relay serve';
const OR_ENV = 'or set FRAPTO_RELAY_URL and FRAPTO_RELAY_TOKEN to use a relay elsewhere.';
type Extra = { detail?: RelayUnavailableDetail };
const fail = (reason: RelayUnavailableReason, message: string, extra: Extra = {}): never => {
  throw new RelayUnavailableError(reason, message, extra);
};
const badFile = (what: string): never =>
  fail(
    'bad_file',
    `The relay discovery file (relay.json) is not usable: ${what}. ` +
      `Restart the relay so that it writes it again. ${START}; ${OR_ENV}`,
  );

/** `process.kill(pid, 0)`: EPERM means the process exists but is someone else's. */
export function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === 'EPERM';
  }
}

function safeHome(): string {
  try {
    return homedir();
  } catch {
    return '';
  }
}

function requireAbsoluteRunDir(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
  home: string,
): string {
  // Resolve with a relative stand-in for an unknown home: the result is
  // absolute only if it does not depend on the home directory.
  const probe = resolveDirs(env, platform, home === '' ? 'home-unknown' : home);
  const isAbs = platform === 'win32' ? win32.isAbsolute : posix.isAbsolute;
  if (!isAbs(probe.run)) {
    return fail(
      'bad_env',
      home === ''
        ? 'The home directory is unknown, so the relay directory cannot be found. Set FRAPTO_HOME to an absolute directory.'
        : 'The Frapto directory is not an absolute path. Set FRAPTO_HOME to an absolute directory (or fix XDG_RUNTIME_DIR / XDG_DATA_HOME).',
    );
  }
  return probe.run;
}

interface Target {
  baseUrl: string;
  token: string;
}

function parseUrl(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/**
 * Where the token may go. `file` (relay.json): http on this machine at the numeric address the
 * relay writes, with a port and no path (stricter than relay-link, which also takes `localhost`).
 * `env`: https anywhere, or http on this machine (127.0.0.1, localhost, [::1]), or http elsewhere
 * only with `allowInsecure`. Credentials, query and fragment are never allowed. The result is the
 * *normalised* origin, so what is checked is what is later used.
 */
function checkTarget(
  raw: string,
  where: 'env' | 'file',
  allowInsecure: boolean,
): { baseUrl: string } {
  const refuse = (): never =>
    where === 'file'
      ? fail(
          'insecure_url',
          'The relay address in relay.json is not on this machine, so the relay token is not sent to it ' +
            `(the file may have been modified). Restart the relay: ${START}; ${OR_ENV}`,
        )
      : fail(
          'insecure_url',
          'FRAPTO_RELAY_URL must be an https URL, or an http URL on this machine (127.0.0.1, localhost or [::1]), ' +
            'without a user name, query or fragment. To send the token over plain http to another host, ' +
            'set FRAPTO_ALLOW_INSECURE_REMOTE=1 (not recommended).',
        );
  const malformed = (): never =>
    where === 'file'
      ? badFile('the relay address is not a URL')
      : fail('bad_env', 'FRAPTO_RELAY_URL is not a valid URL (for example http://127.0.0.1:4141).');

  if (/[\s\\\u0000-\u001f\u007f]/.test(raw)) return malformed();
  const url = parseUrl(raw);
  if (url === undefined) return malformed();
  // "relay.example.com:4141" parses with the scheme "relay.example.com:"; a URL without "://" is a typo, not a policy matter.
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return raw.includes('://') || where === 'file' ? refuse() : malformed();
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return refuse();
  }
  if (url.port !== '' && !(Number(url.port) >= 1 && Number(url.port) <= 65535)) return refuse();
  if (where === 'file') {
    if (url.protocol !== 'http:' || url.pathname !== '/') return refuse();
    if (url.hostname === '0.0.0.0' || url.hostname === '[::]') {
      // `frapto-relay serve --listen 0.0.0.0:...` writes this; it is not an address to connect to.
      return fail(
        'insecure_url',
        'The relay listens on all interfaces, so relay.json holds an address the token is not sent to. ' +
          'Start it on 127.0.0.1 (frapto-relay serve --listen 127.0.0.1:4141), ' +
          'or set FRAPTO_RELAY_URL and FRAPTO_RELAY_TOKEN.',
      );
    }
    if (!FILE_LOOPBACK_HOSTS.has(url.hostname) || url.port === '') return refuse();
  } else if (url.protocol === 'http:' && !ENV_LOOPBACK_HOSTS.has(url.hostname) && !allowInsecure) {
    return refuse();
  }
  return { baseUrl: url.origin + url.pathname.replace(/\/+$/, '') };
}

function fromEnv(env: Record<string, string | undefined>): Target | undefined {
  const url = (env['FRAPTO_RELAY_URL'] ?? '').trim();
  const tok = (env['FRAPTO_RELAY_TOKEN'] ?? '').trim();
  if (url === '' && tok === '') return undefined;
  if (url === '' || tok === '') {
    const missing = url === '' ? 'FRAPTO_RELAY_URL' : 'FRAPTO_RELAY_TOKEN';
    return fail(
      'bad_env',
      `Both FRAPTO_RELAY_URL and FRAPTO_RELAY_TOKEN must be set to use a relay from the environment; ${missing} is missing. ` +
        'Set both, or unset the other to find a local relay.',
    );
  }
  if (!TOKEN_SHAPE.test(tok)) {
    return fail(
      'bad_env',
      'FRAPTO_RELAY_TOKEN is not a valid token (it must be one printable word without spaces).',
    );
  }
  const { baseUrl } = checkTarget(url, 'env', env['FRAPTO_ALLOW_INSECURE_REMOTE'] === '1');
  return { baseUrl, token: tok };
}

const isPosix = (platform: NodeJS.Platform): boolean => platform !== 'win32';

function optionalText(v: unknown): string | undefined {
  // mode / relay_version may be shown to the user later: short, no control characters.
  return typeof v === 'string' &&
    v.length > 0 &&
    v.length <= 64 &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(v)
    ? v
    : undefined;
}

interface FileData {
  target: Target;
  pid: number;
  mode: string | undefined;
  relayVersion: string | undefined;
  warnings: string[];
}

async function readRelayJson(path: string, platform: NodeJS.Platform): Promise<FileData> {
  const posixChecks = isPosix(platform);
  // O_NOFOLLOW: the relay writes a regular file by rename, so a symlink here is
  // not the relay's. O_NONBLOCK: opening a FIFO must not hang the CLI.
  const flags =
    constants.O_RDONLY |
    (posixChecks ? (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) : 0);
  let fh;
  try {
    fh = await open(path, flags);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return fail('not_running', `No running Frapto relay was found. ${START}; ${OR_ENV}`, {
        detail: 'no_file',
      });
    }
    if (code === 'ELOOP' || code === 'EMLINK') {
      return badFile('it is a symbolic link, not a regular file');
    }
    return badFile('it cannot be read');
  }
  const warnings: string[] = [];
  let text: string;
  try {
    // Everything below is about the opened file, not the path (no check-then-use race).
    const st = await fh.stat();
    if (!st.isFile()) return badFile('it is not a regular file');
    if (st.size > MAX_DISCOVERY_BYTES) return badFile('it is too large');
    if (posixChecks) {
      const me = process.getuid?.();
      if (me === undefined || st.uid !== me) {
        return badFile('it is not owned by you, so it is not trusted');
      }
      // Another user who can write it can point base_url at their own listener.
      if ((st.mode & 0o022) !== 0)
        return badFile('it is writable by other users, who could redirect the CLI');
      if ((st.mode & 0o077) !== 0) {
        warnings.push(
          'relay.json is readable by other users, and it holds the relay token. ' +
            'Tighten it with chmod 600 (it is in the Frapto run directory) and restart the relay.',
        );
      }
    }
    const buf = Buffer.alloc(MAX_DISCOVERY_BYTES + 1);
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, null);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    if (n > MAX_DISCOVERY_BYTES) return badFile('it is too large');
    try {
      // ignoreBOM: the BOM stays in the text and JSON.parse refuses it, as Go's json does.
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, n));
    } catch {
      return badFile('it is not valid text');
    }
  } catch (e) {
    if (e instanceof RelayUnavailableError) throw e;
    return badFile('it cannot be read'); // EIO and the like: the raw error is not forwarded
  } finally {
    await fh.close().catch(() => undefined);
  }

  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return badFile('it is not valid JSON'); // JSON.parse's own message quotes the text
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    return badFile('it is not a JSON object');
  }
  const d = doc as Record<string, unknown>;
  const version = d['version'];
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    return badFile('it has no version');
  }
  if (version !== 1) {
    return fail(
      'unsupported_version',
      `relay.json has version ${version}, which this frapto does not support. ` +
        'Update frapto and the relay to the same release.',
    );
  }
  const pid = d['pid'];
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    return badFile('it has no valid pid');
  }
  const baseUrl = d['base_url'];
  if (typeof baseUrl !== 'string' || baseUrl === '') return badFile('it has no relay address');
  const token = d['token'];
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) {
    return badFile('it has no valid token');
  }
  const { baseUrl: base } = checkTarget(baseUrl, 'file', false);
  return {
    target: { baseUrl: base, token },
    pid,
    mode: optionalText(d['mode']),
    relayVersion: optionalText(d['relay_version']),
    warnings,
  };
}

const NOT_HEALTHY =
  'The relay did not answer its health check. Check that it is running, or restart it with: frapto-relay serve';
const NOT_A_RELAY =
  'Something answered at the relay address, but it is not a Frapto relay (the token was not sent to it). ' +
  `Another program may be using that port. ${START}; ${OR_ENV}`;

/** Reads at most `cap` bytes; null when the body is longer. Throws what the stream throws (timeout). */
async function readCapped(res: Response, cap: number): Promise<Uint8Array | null> {
  if (res.body === null) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  }
  return Buffer.concat(chunks);
}

const isTimeout = (e: unknown): boolean => {
  const name = (e as { name?: string } | null)?.name;
  return name === 'TimeoutError' || name === 'AbortError';
};

/**
 * GET /admin/v1/health: no credentials, no redirects, one deadline for headers and body. Only the
 * relay's own answer passes: 200, a JSON content type, {"status":"ok","version":<string>}, and (relay.json)
 * a version equal to the file's relay_version.
 */
async function checkHealth(
  baseUrl: string,
  doFetch: typeof fetch,
  timeoutMs: number,
  expectVersion: string | undefined,
): Promise<void> {
  let body: Uint8Array | null;
  let contentType: string;
  try {
    const res = await doFetch(`${baseUrl}/admin/v1/health`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return fail('unhealthy', NOT_HEALTHY, { detail: 'status' });
    }
    contentType = res.headers.get('content-type') ?? '';
    body = await readCapped(res, MAX_HEALTH_BYTES);
  } catch (e) {
    if (e instanceof RelayUnavailableError) throw e;
    // The transport error's text is not forwarded: it can quote the request.
    if (isTimeout(e)) return fail('unhealthy', NOT_HEALTHY, { detail: 'timeout' });
    const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
    if (typeof code === 'string' && NETWORK_CODES.has(code)) {
      return fail(
        'not_running',
        `No running Frapto relay answered at the address that was found. ${START}; ${OR_ENV}`,
        { detail: 'refused' },
      );
    }
    // Anything else (a refused redirect, a protocol error): something answered, but not as a relay does.
    return fail('unhealthy', NOT_HEALTHY, { detail: 'transport' });
  }
  const notARelay = (detail: 'not_a_relay' | 'version_mismatch' = 'not_a_relay'): never =>
    fail('not_a_relay', NOT_A_RELAY, { detail });
  if (body === null || !/^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i.test(contentType)) {
    return notARelay();
  }
  let doc: unknown;
  try {
    doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    return notARelay();
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return notARelay();
  const h = doc as Record<string, unknown>;
  const version = h['version'];
  if (h['status'] !== 'ok' || typeof version !== 'string' || !VERSION_SHAPE.test(version)) {
    return notARelay();
  }
  if (expectVersion !== undefined && version !== expectVersion)
    return notARelay('version_mismatch');
}

export async function discoverRelay(opts: DiscoverOptions = {}): Promise<RelayConnection> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const doFetch = opts.fetch ?? proxyFreeFetch;
  const pidAlive = opts.pidAlive ?? defaultPidAlive;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const fromEnvironment = fromEnv(env);
  if (fromEnvironment !== undefined) {
    await checkHealth(fromEnvironment.baseUrl, doFetch, timeoutMs, undefined);
    return {
      baseUrl: fromEnvironment.baseUrl,
      token: new Secret(fromEnvironment.token),
      source: 'env',
      warnings: [],
    };
  }

  const run = requireAbsoluteRunDir(env, platform, opts.home ?? safeHome());
  try {
    const file = await readRelayJson(dirFile(run, 'relay.json', platform), platform);
    if (!pidAlive(file.pid)) {
      fail(
        'not_running',
        `The relay that wrote relay.json is no longer running. ${START}; ${OR_ENV}`,
        { detail: 'stale_pid' },
      );
    }
    await checkHealth(file.target.baseUrl, doFetch, timeoutMs, file.relayVersion);
    return {
      baseUrl: file.target.baseUrl,
      token: new Secret(file.target.token),
      source: 'file',
      ...(file.mode !== undefined ? { mode: file.mode } : {}),
      ...(file.relayVersion !== undefined ? { relayVersion: file.relayVersion } : {}),
      pid: file.pid,
      warnings: file.warnings,
    };
  } catch (e) {
    // Say where relay.json was looked for (most "not running" reports are an environment mismatch).
    if (e instanceof RelayUnavailableError && e.searchedDir === undefined) {
      throw new RelayUnavailableError(e.reason, e.message, {
        ...(e.detail !== undefined ? { detail: e.detail } : {}),
        searchedDir: run,
      });
    }
    throw e;
  }
}
