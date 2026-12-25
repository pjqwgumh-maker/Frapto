// SPDX-License-Identifier: Apache-2.0
//
// Finding the relay (spec §4.2), the same order and rules as
// relay/internal/discovery/discovery.go (Discover), with the checks the Go
// client does not make because it never sends the token off this machine:
//   1. FRAPTO_RELAY_URL + FRAPTO_RELAY_TOKEN, both set (Go ignores a lone one; here it is an error)
//   2. <run>/relay.json (the relay writes it 0600, by rename, so a reader never sees half of it)
//   3. GET <base_url>/admin/v1/health must answer 200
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
import { RelayUnavailableError, type RelayUnavailableReason } from './errors';

export interface RelayConnection {
  baseUrl: string;
  token: Secret;
  source: 'env' | 'file';
  mode?: string;
  relayVersion?: string;
  pid?: number;
  warnings: string[];
}

export interface DiscoverOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  home?: string;
  fetch?: typeof fetch;
  pidAlive?: (pid: number) => boolean;
  /** Health check budget; default 2000 (as Go). */
  timeoutMs?: number;
  /** The uid relay.json must belong to (POSIX); default `process.getuid()`. A seam for tests. */
  uid?: number;
}

/** Same cap as apps/relay-desktop's relay-link (MAX_DISCOVERY_BYTES). */
export const MAX_DISCOVERY_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 2000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
/** A bearer credential: visible ASCII, no space. Anything else could end up splitting a header. */
const TOKEN_SHAPE = /^[\x21-\x7e]{1,4096}$/;

const START = 'Start it with: frapto-relay serve';
const OR_ENV = 'or set FRAPTO_RELAY_URL and FRAPTO_RELAY_TOKEN to use a relay elsewhere.';
const fail = (reason: RelayUnavailableReason, message: string): never => {
  throw new RelayUnavailableError(reason, message);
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

type Parsed = URL | undefined;
function parseUrl(raw: string): Parsed {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/**
 * Where the token may go. `loopbackOnly` (relay.json): http on this machine, nothing else
 * (the same set as relay-link's validate_loopback). Otherwise (environment): https anywhere, or
 * http on this machine, or http elsewhere only with `allowInsecure`. Credentials, query and
 * fragment are never allowed. The result is the *normalised* origin, so what is checked is
 * what is later used.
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
          'The relay address in relay.json is not on this machine, so the relay token is not sent to it. ' +
            `Restart the relay: ${START}; ${OR_ENV}`,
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
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (where === 'file') {
    if (url.protocol !== 'http:' || !loopback || url.pathname !== '/') return refuse();
  } else if (url.protocol === 'http:' && !loopback && !allowInsecure) {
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

async function readRelayJson(
  path: string,
  platform: NodeJS.Platform,
  uid: number | undefined,
): Promise<FileData> {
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
      return fail('not_running', `No running Frapto relay was found. ${START}; ${OR_ENV}`);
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
      const me = uid ?? process.getuid?.();
      if (me !== undefined && st.uid !== me) {
        return badFile('it is not owned by you, so it is not trusted');
      }
      if ((st.mode & 0o077) !== 0) {
        warnings.push(
          'relay.json can be read by other users. Run: chmod 600 on relay.json in the Frapto run directory ' +
            'and restart the relay, because it holds the relay token.',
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
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, n));
    } catch {
      return badFile('it is not valid text');
    }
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

/** GET /admin/v1/health, no credentials, no redirects, one deadline. */
async function checkHealth(
  baseUrl: string,
  doFetch: typeof fetch,
  timeoutMs: number,
): Promise<void> {
  let res: Response;
  try {
    res = await doFetch(`${baseUrl}/admin/v1/health`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    // The transport error is not forwarded: it can quote the request.
    const err = e as { name?: string; cause?: { message?: unknown } };
    const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
    const redirected =
      typeof err.cause?.message === 'string' && /redirect/i.test(err.cause.message);
    if (timedOut || redirected) return fail('unhealthy', NOT_HEALTHY);
    return fail(
      'not_running',
      `No running Frapto relay answered at the address that was found. ${START}; ${OR_ENV}`,
    );
  }
  await res.body?.cancel().catch(() => undefined);
  if (res.status !== 200) fail('unhealthy', NOT_HEALTHY);
}

export async function discoverRelay(opts: DiscoverOptions = {}): Promise<RelayConnection> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const doFetch = opts.fetch ?? globalThis.fetch;
  const pidAlive = opts.pidAlive ?? defaultPidAlive;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const fromEnvironment = fromEnv(env);
  if (fromEnvironment !== undefined) {
    await checkHealth(fromEnvironment.baseUrl, doFetch, timeoutMs);
    return {
      baseUrl: fromEnvironment.baseUrl,
      token: new Secret(fromEnvironment.token),
      source: 'env',
      warnings: [],
    };
  }

  const run = requireAbsoluteRunDir(env, platform, opts.home ?? safeHome());
  const file = await readRelayJson(dirFile(run, 'relay.json', platform), platform, opts.uid);
  if (!pidAlive(file.pid)) {
    fail(
      'not_running',
      `The relay that wrote relay.json is no longer running. ${START}; ${OR_ENV}`,
    );
  }
  await checkHealth(file.target.baseUrl, doFetch, timeoutMs);
  return {
    baseUrl: file.target.baseUrl,
    token: new Secret(file.target.token),
    source: 'file',
    ...(file.mode !== undefined ? { mode: file.mode } : {}),
    ...(file.relayVersion !== undefined ? { relayVersion: file.relayVersion } : {}),
    pid: file.pid,
    warnings: file.warnings,
  };
}
