// SPDX-License-Identifier: Apache-2.0
import { toAssistantSafeKey, type Schemas } from '@frapto/api-client';
import {
  estimateChars,
  pickBoundary,
  wrapToolResult,
  type Redactor,
} from '@frapto/agent-core/browser';
import {
  arrayLength,
  createCleaner,
  flag,
  isRec,
  list,
  num,
  own,
  sortedKeys,
  type AssistantData,
  type Cleaner,
  type Rec,
} from './safe';

/** Sections in the order the model reads them. */
export const SECTION_IDS = ['config', 'routes', 'providers', 'keys', 'health', 'logs'] as const;
export type SectionId = (typeof SECTION_IDS)[number];

export const MAX_CONTEXT_BYTES = 24 * 1024;
const CONFIG_BYTES = 8 * 1024;
const CONFIG_BYTES_FOCUSED = 16 * 1024;
/** Neutral on purpose: the model answers in the language of the UI, and the marker is data. */
const TRUNCATED = '(… truncated)';
const BOUNDARY_PLACEHOLDER = '0'.repeat(16);

const MAX_ROUTES = 50;
const MAX_TARGETS = 20;
const MAX_PROVIDERS = 50;
const MAX_KEYS = 100;
const MAX_HEALTH = 50;
const MAX_LOGS = 20;
const MAX_CONFIG_LINES = 800;
const MAX_ALIASES = 700;

export type PackScope =
  | { kind: 'overview' }
  | { kind: 'route'; name: string }
  | { kind: 'log'; id: string }
  | { kind: 'config' };

export interface ContextPack {
  /** What goes to the model: every section wrapped as untrusted data. At most 24 KiB. */
  text: string;
  /** What the wire monitor shows before anything is sent. */
  summary: {
    sections: { id: string; lines: number }[];
    redactions: number;
    approxTokens: number;
    truncated: boolean;
  };
}

const REF = /^(keychain|env|file):/;

function more(n: number): string[] {
  return n > 0 ? [`(+${n} more)`] : [];
}

/** A config value as one short token: strings are cleaned, numbers and booleans are written out. */
function scalar(v: unknown, c: Cleaner): string {
  if (typeof v === 'string') return c.text(v, 120) || '""';
  if (typeof v === 'number') return num(v);
  if (typeof v === 'boolean') return flag(v);
  return '?';
}

/** `name=a,b` for a list of strings (at most 20, then a count). */
function listText(v: unknown, c: Cleaner): string {
  const items = list(v, 20).map((x) => c.text(x, 120));
  const left = arrayLength(v) - items.length;
  return `[${items.join(', ')}${left > 0 ? `, (+${left} more)` : ''}]`;
}

/**
 * The config section is built from the assistant view of the document (a typed, already redacted
 * copy) by name, like every other section. Comments, header values, fake-provider scripts and keys
 * this version does not know are not in that view and are not here; the section says so instead
 * of reaching for the file.
 */
function configLines(d: AssistantData, scope: PackScope, c: Cleaner): string[] {
  const head = [`scope: ${scopeText(scope, c)}`];
  const cfg: unknown = d.config;
  if (!isRec(cfg)) return [...head, 'config: unavailable'];
  const out: string[] = [`version=${scalar(own(cfg, 'version'), c)}`];
  const server = own(cfg, 'server');
  if (isRec(server)) {
    out.push(
      `server listen=${scalar(own(server, 'listen'), c)} log_bodies=${flag(own(server, 'log_bodies'))} allowed_hosts=${listText(own(server, 'allowed_hosts'), c)} allowed_origins=${listText(own(server, 'allowed_origins'), c)}`,
    );
  }
  const defaults = own(cfg, 'defaults');
  if (isRec(defaults)) {
    for (const k of sortedKeys(defaults, 10).keys) {
      out.push(`default ${c.text(k, 20)}=${scalar(own(defaults, k), c)}`);
    }
  }
  const policy = own(cfg, 'policy');
  if (isRec(policy)) {
    const p = sortedKeys(policy, 40);
    for (const k of p.keys) out.push(`policy ${c.text(k, 40)}=${scalar(own(policy, k), c)}`);
    out.push(...more(p.more));
  }
  out.push(
    `providers=${arrayLength(own(cfg, 'providers'))} routes=${arrayLength(own(cfg, 'routes'))} (listed in their own sections)`,
    'not shown: comments, header values, fake-provider scripts, unknown keys',
  );
  const aliases = sortedKeys(own(cfg, 'aliases'), MAX_ALIASES);
  for (const k of aliases.keys) {
    out.push(`alias ${c.text(k, 80)} -> ${scalar(own(own(cfg, 'aliases'), k), c)}`);
  }
  out.push(...more(aliases.more));
  const shown = out.slice(0, MAX_CONFIG_LINES);
  return [...head, ...shown, ...more(out.length - shown.length)];
}

function scopeText(scope: PackScope, c: Cleaner): string {
  switch (scope.kind) {
    case 'route':
      return `route ${c.text(scope.name, 80)}`;
    case 'log':
      return `log ${c.text(scope.id, 80)}`;
    default:
      return scope.kind;
  }
}

function targetText(t: unknown, c: Cleaner): string {
  const provider = c.text(own(t, 'provider'), 80) || '?';
  const model = c.text(own(t, 'model'), 100);
  const cap = own(t, 'max_daily_usd');
  return `${provider}${model ? '/' + model : ''}${typeof cap === 'number' ? ` max_daily_usd=${num(cap)}` : ''}`;
}

function routeLines(d: AssistantData, scope: PackScope, c: Cleaner): string[] {
  const routes = list(d.routes, MAX_ROUTES);
  const out: string[] = [];
  if (routes.length === 0) out.push('(no routes)');
  for (const r of routes) {
    const name = c.text(own(r, 'name'), 100);
    const targets = list(own(r, 'targets'), MAX_TARGETS).map((t) => targetText(t, c));
    const extra = Math.max(0, arrayLength(own(r, 'targets')) - targets.length);
    const focus = scope.kind === 'route' && scope.name === own(r, 'name');
    out.push(
      `route name=${name} category=${c.text(own(r, 'category'), 20) || '?'} strategy=${c.text(own(r, 'strategy'), 20) || '?'} targets=${targets.length + extra}${focus ? ' (asked about)' : ''}`,
    );
    if (focus || routes.length <= 8) targets.forEach((t, i) => out.push(`  ${i + 1}. ${t}`));
    if ((focus || routes.length <= 8) && extra > 0) out.push(`  (+${extra} more)`);
  }
  out.push(...more(arrayLength(d.routes) - routes.length));
  if (scope.kind === 'route' && isRec(d.simulation)) {
    out.push(`dry-run of ${c.text(own(d.simulation, 'route'), 100)} (no upstream was called):`);
    for (const a of list(own(d.simulation, 'attempts'), MAX_TARGETS)) {
      out.push(
        `  planned target=${c.text(own(a, 'target'), 100)} key=${c.text(own(a, 'key_name'), 60)} reason=${c.text(own(a, 'reason'), 60) || '-'}`,
      );
    }
  }
  return out;
}

function baseUrl(v: unknown, c: Cleaner): string {
  if (typeof v !== 'string' || v === '') return '-';
  const cleaned = c.text(v, 400); // masked first: parsing would percent-encode what the redactor looks for
  try {
    const u = new URL(cleaned);
    return `${u.protocol}//${u.host}${u.pathname}`; // no user info, no query, no fragment
  } catch {
    return '[invalid url]';
  }
}

function providerLines(d: AssistantData, c: Cleaner, bump: () => void): string[] {
  const ps = list(d.providers, MAX_PROVIDERS);
  const out = ps.length === 0 ? ['(no providers)'] : [];
  for (const p of ps) {
    const refs = list(own(p, 'keys'), 20).map((k) => {
      if (typeof k === 'string' && REF.test(k)) return c.text(k, 80);
      bump();
      return '[not a reference]';
    });
    const headers = sortedKeys(own(p, 'headers'), 20).keys.map((h) => c.text(h, 40)); // names only
    out.push(
      `provider id=${c.text(own(p, 'id'), 80)} type=${c.text(own(p, 'type'), 30) || '?'} category=${c.text(own(p, 'category'), 20) || '-'} base_url=${baseUrl(own(p, 'base_url'), c)} keys=[${refs.join(', ')}] header_names=[${headers.join(', ')}]`,
    );
  }
  out.push(...more(arrayLength(d.providers) - ps.length));
  return out;
}

function keyLines(d: AssistantData, c: Cleaner): string[] {
  const ks = list(d.keys, MAX_KEYS);
  const out = ks.length === 0 ? ['(no keys)'] : [];
  for (const raw of ks) {
    if (!isRec(raw)) continue;
    const k = toAssistantSafeKey(raw as unknown as Schemas['Key']); // masked and ref are gone from here on
    const uses = list(own(k, 'providers'), 10).map(
      (u) =>
        `${c.text(own(u, 'provider'), 60)}:${c.text(own(u, 'state'), 20) || '?'}${own(u, 'until') ? '@' + c.text(own(u, 'until'), 40) : ''}${own(u, 'last_error_class') ? ' last_error=' + c.text(own(u, 'last_error_class'), 40) : ''}`,
    );
    out.push(
      `key id=${c.text(own(k, 'id'), 60)} name=${c.text(own(k, 'name'), 80)} scheme=${c.text(own(k, 'scheme'), 20) || '?'} backend=${c.text(own(k, 'backend'), 20) || '-'} available=${flag(own(k, 'available'))} disabled=${flag(own(k, 'disabled'))} orphan=${flag(own(k, 'orphan'))} used_by=[${uses.join(', ')}]`,
    );
  }
  out.push(...more(arrayLength(d.keys) - ks.length));
  return out;
}

function healthLines(d: AssistantData, c: Cleaner): string[] {
  const h: unknown = d.health;
  if (!isRec(h)) return ['health: unavailable'];
  const out = [
    `health status=${c.text(own(h, 'status'), 20) || '?'} version=${c.text(own(h, 'version'), 40) || '?'} mode=${c.text(own(h, 'mode'), 30) || '?'} config_in_sync=${flag(own(own(h, 'config'), 'in_sync'))}`,
  ];
  const t = sortedKeys(own(h, 'targets'), MAX_HEALTH);
  for (const k of t.keys)
    out.push(`target ${c.text(k, 100)} breaker=${c.text(own(own(h, 'targets'), k), 20) || '?'}`);
  out.push(...more(t.more));
  const ks = sortedKeys(own(h, 'keys'), MAX_HEALTH);
  for (const k of ks.keys) {
    const e = own(own(h, 'keys'), k);
    out.push(
      `key ${c.text(k, 80)} state=${c.text(own(e, 'state'), 20) || '?'}${own(e, 'until') ? ' until=' + c.text(own(e, 'until'), 40) : ''}`,
    );
  }
  out.push(...more(ks.more));
  for (const p of list(own(h, 'providers'), MAX_HEALTH)) {
    out.push(`provider ${c.text(own(p, 'id'), 80)} status=${c.text(own(p, 'status'), 20) || '?'}`);
  }
  for (const r of list(own(h, 'routes'), MAX_HEALTH)) {
    out.push(`route ${c.text(own(r, 'name'), 100)} targets=${arrayLength(own(r, 'targets'))}`);
  }
  return out;
}

function attemptClasses(row: unknown, c: Cleaner): string {
  return list(own(row, 'attempts'), 10)
    .map((a) => c.text(own(a, 'class'), 30) || '?')
    .join(',');
}

function logRow(r: unknown, c: Cleaner): string {
  return `log id=${c.text(own(r, 'id'), 60)} route=${c.text(own(r, 'route'), 80)} target=${c.text(own(r, 'target'), 100)} status=${num(own(r, 'status'))} class=${c.text(own(r, 'class'), 30) || '-'} latency_ms=${num(own(r, 'latency_ms'))} attempts=[${attemptClasses(r, c)}]`;
}

function logLines(d: AssistantData, scope: PackScope, c: Cleaner): string[] {
  const out: string[] = [];
  if (scope.kind === 'log') {
    const one = isRec(d.log) ? d.log : list(d.logs, 1000).find((r) => own(r, 'id') === scope.id);
    if (one !== undefined) {
      out.push(logRow(one, c));
      for (const a of list(own(one, 'attempts'), 20)) {
        out.push(
          `  attempt seq=${num(own(a, 'seq'))} target=${c.text(own(a, 'target'), 100)} key=${c.text(own(a, 'key_name'), 60)} class=${c.text(own(a, 'class'), 30) || '-'} duration_ms=${num(own(a, 'duration_ms'))}`,
        );
      }
      out.push('other recent requests:');
    } else {
      out.push('(the requested log row is not available)');
    }
  }
  const rows = list(d.logs, 5000).filter(
    (r) => scope.kind !== 'route' || own(r, 'route') === scope.name,
  );
  if (rows.length === 0) out.push('(no recent requests)');
  for (const r of rows.slice(0, MAX_LOGS)) out.push(logRow(r, c));
  return out;
}

/** Wraps `lines` as one untrusted result; sizes use a boundary of the real length. */
function wrapped(id: string, lines: string[], boundary: string): string {
  return wrapToolResult(id, id, lines.join('\n'), false, boundary);
}

const bytes = (s: string): number => new TextEncoder().encode(s).length;

/** The wrapped section with as many lines as fit in `room` bytes (a marker says when some were left out). */
function fit(
  id: string,
  lines: string[],
  room: number,
  rand: ((n: number) => Uint8Array) | undefined,
): { text: string; lines: number; cut: boolean } | null {
  const make = (k: number, b: string): string =>
    wrapped(id, k < lines.length ? [...lines.slice(0, k), TRUNCATED] : lines, b);
  if (bytes(make(lines.length, BOUNDARY_PLACEHOLDER)) <= room) {
    const body = lines.join('\n');
    return { text: wrapped(id, lines, pickBoundary(body, rand)), lines: lines.length, cut: false };
  }
  if (bytes(make(0, BOUNDARY_PLACEHOLDER)) > room) return null;
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (bytes(make(mid, BOUNDARY_PLACEHOLDER)) <= room) lo = mid;
    else hi = mid - 1;
  }
  const kept = [...lines.slice(0, lo), TRUNCATED];
  return { text: wrapped(id, kept, pickBoundary(kept.join('\n'), rand)), lines: lo, cut: true };
}

/**
 * Builds the text the model sees about the relay. Pure: the same data, scope, redactor
 * and random source give the same text. Only fields named here are read (an allowlist);
 * every string from the relay or its upstreams is cleaned (control characters out, secrets
 * masked, one line, cut short), and each section is wrapped as untrusted data with a
 * boundary that is not in its text.
 */
export function buildContext(
  data: AssistantData,
  scope: PackScope,
  redact: Redactor,
  rand?: (n: number) => Uint8Array,
): ContextPack {
  const c = createCleaner(redact);
  let extra = 0;
  const sections: Record<SectionId, string[]> = {
    config: configLines(data, scope, c),
    routes: routeLines(data, scope, c),
    providers: providerLines(data, c, () => extra++),
    keys: keyLines(data, c),
    health: healthLines(data, c),
    logs: logLines(data, scope, c),
  };
  let room = MAX_CONTEXT_BYTES;
  const parts: string[] = [];
  const summary: ContextPack['summary']['sections'] = [];
  let truncated = false;
  for (const id of SECTION_IDS) {
    const cap =
      id === 'config' ? (scope.kind === 'config' ? CONFIG_BYTES_FOCUSED : CONFIG_BYTES) : room;
    const sep = parts.length > 0 ? 2 : 0;
    const r = room - sep > 0 ? fit(id, sections[id], Math.min(cap, room - sep), rand) : null;
    if (r === null) {
      truncated = true;
      summary.push({ id, lines: 0 });
      continue;
    }
    parts.push(r.text);
    room -= bytes(r.text) + sep;
    truncated ||= r.cut;
    summary.push({ id, lines: r.lines });
  }
  const text = parts.join('\n\n');
  return {
    text,
    summary: {
      sections: summary,
      redactions: c.redactions() + extra,
      approxTokens: estimateChars(text),
      truncated,
    },
  };
}

export type { Rec };
