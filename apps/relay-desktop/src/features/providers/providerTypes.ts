// SPDX-License-Identifier: Apache-2.0
import type { Problem, Schemas } from '@frapto/api-client';

export type ProviderRequest = Schemas['ProviderRequest'];
export type ProviderType = ProviderRequest['type'];
export type Category = 'chat' | 'search' | 'image' | 'video';

/** A reference to a secret, never the secret: a plain value cannot be given this type. */
export type KeyRef = `keychain:${string}` | `env:${string}` | `file:${string}`;

export interface ProviderTypeDef {
  type: ProviderType;
  category: Category;
  labelKey: string;
  baseUrl: 'required' | 'optional' | 'none';
  keys: 'one' | 'many';
  helpKey: string;
  devOnly?: boolean;
}

const def = (
  type: ProviderType,
  category: Category,
  baseUrl: ProviderTypeDef['baseUrl'],
  keys: ProviderTypeDef['keys'] = 'many',
  extra: { devOnly?: boolean } = {},
): ProviderTypeDef => ({
  type,
  category,
  labelKey: `providers.type.${type.replace('-', '_')}`,
  baseUrl,
  keys,
  helpKey: `providers.help.${type.replace('-', '_')}`,
  ...extra,
});

export const PROVIDER_TYPES: ProviderTypeDef[] = [
  def('openai-compat', 'chat', 'required'),
  def('anthropic', 'chat', 'optional'),
  def('gemini', 'chat', 'optional'),
  def('tavily', 'search', 'none', 'one'),
  def('brave', 'search', 'none', 'one'),
  def('serper', 'search', 'none', 'one'),
  def('openai-image', 'image', 'optional'),
  def('bfl', 'image', 'optional'),
  def('stability', 'image', 'optional'),
  def('imagen', 'image', 'optional'),
  def('luma', 'video', 'optional'),
  def('veo', 'video', 'optional'),
  def('fake', 'chat', 'none', 'many', { devOnly: true }),
];

/**
 * Chat providers (and the test double) are edited here. Search, image and video
 * providers are shown read-only and edited in the settings editor.
 */
export function isEditableType(type: string): boolean {
  const d = PROVIDER_TYPES.find((x) => x.type === type);
  return d !== undefined && d.category === 'chat';
}

export function typeDef(type: string): ProviderTypeDef | undefined {
  return PROVIDER_TYPES.find((d) => d.type === type);
}

const e2e = () => import.meta.env['VITE_FRAPTO_E2E'] === '1';

/** The types the form offers when adding: editable ones, `fake` only in the E2E build. */
export function visibleTypes(): ProviderTypeDef[] {
  return PROVIDER_TYPES.filter((d) => isEditableType(d.type) && (!d.devOnly || e2e()));
}

export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REF_RE = /^(keychain|env|file):\S/;

export function isKeyRef(s: string): s is KeyRef {
  return REF_RE.test(s);
}

export interface ProviderFormValues {
  id: string;
  type: ProviderType;
  baseUrl: string;
  keys: KeyRef[];
  /** Carried through an edit untouched: the form has no field for them. */
  headers?: Record<string, string> | undefined;
  fake?: Schemas['FakeSpec'] | undefined;
}

export function toRequest(form: ProviderFormValues): ProviderRequest {
  for (const k of form.keys) {
    // never put the offending text in the error: it may be a pasted secret
    if (!isKeyRef(k)) throw new Error('invalid_key_reference');
  }
  const base = form.baseUrl.trim();
  const req: ProviderRequest = { id: form.id, type: form.type };
  if (base !== '') req.base_url = base;
  req.keys = [...form.keys];
  if (form.headers && Object.keys(form.headers).length > 0) req.headers = form.headers;
  if (form.fake) req.fake = form.fake;
  return req;
}

const FIELD_OF: Record<string, string> = {
  id: 'id',
  type: 'type',
  base_url: 'baseUrl',
  keys: 'keys',
  headers: 'headers',
  fake: 'fake',
};

/** The fields this form draws an error for. Anything else has to reach the user another way. */
const SHOWN = new Set(['id', 'baseUrl', 'keys']);

/** The first path segment that names a provider member ("providers[0].headers.x" is `headers`). */
function fieldOf(path: string | undefined): string | undefined {
  if (!path) return undefined;
  for (const seg of path.split('.')) {
    const f = FIELD_OF[seg.replace(/\[\d+\]$/, '')];
    if (f) return f;
  }
  return undefined;
}

/** Server problem paths ("keys[0]", "providers.groq.base_url") to form fields; first message wins. */
export function problemsToFields(ps: Problem[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of ps) {
    const field = fieldOf(p.path);
    if (field && out[field] === undefined) out[field] = p.message;
  }
  return out;
}

/** Problems no field of the form shows: they go in a banner instead of vanishing. */
export function unmappedProblems(ps: Problem[]): Problem[] {
  return ps.filter((p) => {
    const f = fieldOf(p.path);
    return f === undefined || !SHOWN.has(f);
  });
}

/** What the server puts in place of a credential-bearing value it will not show (and will not accept back). */
export const REDACTED_PREFIX = '(redacted:';
export function isRedacted(s: string | undefined): boolean {
  return s !== undefined && s.startsWith(REDACTED_PREFIX);
}

const USERINFO_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*@/;
const CRED_NAME_RE =
  /(^|[-_])(key|apikey|token|secret|cookie|auth|authorization|password|passwd|credential|credentials|bearer|signature|sid)($|[-_])/i;

/** The same two rules the server applies to a new base_url; the text itself is never reported. */
export function baseUrlProblem(raw: string): 'userinfo' | 'query' | null {
  const u = raw.trim();
  if (USERINFO_RE.test(u)) return 'userinfo';
  try {
    for (const name of new URL(u).searchParams.keys()) if (CRED_NAME_RE.test(name)) return 'query';
  } catch {
    // not a URL: the server's own check has the last word
  }
  return null;
}
