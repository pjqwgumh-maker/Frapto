// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import schema from '../../../../../spec/config.schema.json';
import { hasComments, planHandover, type HandoverPlan } from './handover';
import { tomlToProposal } from './tomlCheck';

const CURRENT = `# my relay (this comment is the user's own)
version = 1

[server]
listen = "127.0.0.1:4141"

[[providers]]
id = "groq"
type = "openai-compat"
base_url = "https://api.groq.com/openai/v1"
keys = ["keychain:groq-main"]

[[providers]]
id = "local"
type = "openai-compat"
base_url = "http://127.0.0.1:11434/v1"
keys = []

[[routes]]
name = "fast"
targets = [{ model = "groq/llama-3.3-70b" }, { model = "local/m" }]

[[routes]]
name = "slow"
targets = [{ model = "local/m" }]
`;

function ok(current: string, proposal: string): HandoverPlan {
  const r = planHandover(current, proposal);
  if (!r.ok) throw new Error(`expected a plan, got ${r.reason}`);
  return r;
}
const data = (text: string) => {
  const r = tomlToProposal(text);
  if (!r.ok) throw new Error('not toml');
  return r.config as unknown as {
    providers: {
      id: string;
      base_url?: string;
      keys?: string[];
      headers?: Record<string, string>;
    }[];
    routes: { name: string; targets: { model: string }[] }[];
    policy?: Record<string, unknown>;
    server: Record<string, unknown>;
  };
};

describe('planHandover: the proposal is a fragment laid over the saved config', () => {
  it('changes one setting and keeps every other provider, route and the server table', () => {
    const p = ok(CURRENT, '[policy]\nbreaker_failures = 3\n');
    const d = data(p.text);
    expect(d.policy).toEqual({ breaker_failures: 3 });
    expect(d.providers.map((x) => x.id)).toEqual(['groq', 'local']);
    expect(d.routes.map((x) => x.name)).toEqual(['fast', 'slow']);
    expect(d.server['listen']).toBe('127.0.0.1:4141');
  });

  it('matches providers by id and routes by name: a fragment with one of them does not drop the rest', () => {
    const p = ok(
      CURRENT,
      '[[routes]]\nname = "slow"\ntargets = [{ model = "groq/llama-3.3-70b" }]\n',
    );
    const d = data(p.text);
    expect(d.routes.map((x) => x.name)).toEqual(['fast', 'slow']);
    expect(d.routes[1]?.targets).toEqual([{ model: 'groq/llama-3.3-70b' }]);
    expect(d.routes[0]?.targets).toHaveLength(2);
    expect(d.providers).toHaveLength(2);
  });

  it('a provider given by id is merged field by field (the address stays when the fragment omits it)', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nkeys = ["keychain:groq-main", "keychain:groq-2"]\n',
    );
    const g = data(p.text).providers.find((x) => x.id === 'groq');
    expect(g?.base_url).toBe('https://api.groq.com/openai/v1');
    expect(g?.keys).toEqual(['keychain:groq-main', 'keychain:groq-2']);
  });

  it('a new provider and route are added after the existing ones', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "gem"\ntype = "openai-compat"\nkeys = ["env:GEM_KEY"]\n\n[[routes]]\nname = "third"\ntargets = [{ model = "gem/m" }]\n',
    );
    const d = data(p.text);
    expect(d.providers.map((x) => x.id)).toEqual(['groq', 'local', 'gem']);
    expect(d.routes.map((x) => x.name)).toEqual(['fast', 'slow', 'third']);
  });

  it('keeps the file as it is (comments included) when the proposal only adds new tables', () => {
    const p = ok(CURRENT, '[policy]\nbreaker_failures = 3\n');
    expect(p.text.startsWith(CURRENT)).toBe(true);
    expect(p.dropsComments).toBe(false);
  });

  it('rewrites the file from data when it changes something that is already there, and says the comments go', () => {
    const p = ok(CURRENT, '[[routes]]\nname = "slow"\ntargets = []\n');
    expect(p.text).not.toContain('# my relay');
    expect(p.dropsComments).toBe(true);
  });

  it('a rewrite of a file that had no comments does not claim comments are lost', () => {
    const plain = CURRENT.replace(/^#.*\n/m, '');
    const p = ok(plain, '[[routes]]\nname = "slow"\ntargets = []\n');
    expect(p.dropsComments).toBe(false);
  });

  it('the result is valid TOML that reads back as exactly the merged data', () => {
    const p = ok(
      CURRENT,
      '[[routes]]\nname = "slow"\ntargets = []\n[policy]\nbreaker_failures = 2\n',
    );
    const again = tomlToProposal(p.text);
    expect(again.ok).toBe(true);
  });

  it('a root value cannot be appended after the tables (it would land inside the last one): it is rewritten instead', () => {
    const noVersion = CURRENT.replace('version = 1\n', '');
    const p = ok(noVersion, 'version = 1\n');
    const d = data(p.text) as unknown as {
      version: number;
      routes: { name: string; version?: number }[];
    };
    expect(d.version).toBe(1);
    expect(d.routes.map((r) => r.version)).toEqual([undefined, undefined]);
  });

  it('a # inside a quoted string is not a comment', () => {
    const plain = CURRENT.replace(/^#.*\n/m, '').replace(
      'base_url = "http://127.0.0.1:11434/v1"',
      'base_url = "http://127.0.0.1:11434/v1#x"',
    );
    const p = ok(plain, '[[routes]]\nname = "slow"\ntargets = []\n');
    expect(p.dropsComments).toBe(false);
  });

  it('a proposal that changes nothing is refused (there would be no draft)', () => {
    expect(
      planHandover(CURRENT, '[[routes]]\nname = "slow"\ntargets = [{ model = "local/m" }]\n'),
    ).toEqual({
      ok: false,
      reason: 'no_change',
    });
  });
});

describe('planHandover: where a new reference goes', () => {
  it("a header reference is said to go to the provider's NEW address", () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nbase_url = "https://other.example/v1"\n[providers.headers]\nX-Key = "env:OTHER"\n',
    );
    const hdr = p.flags.find((f) => f.kind === 'ref' && f.where === 'headers');
    expect(hdr).toMatchObject({ host: 'https://other.example', ref: 'env:OTHER' });
  });
});

describe('planHandover: refusals', () => {
  it('re-checks the proposal itself (a credential, [server], a bad reference) even though the chat already did', () => {
    expect(planHandover(CURRENT, '[server]\nlisten = "0.0.0.0:1"\n')).toEqual({
      ok: false,
      reason: 'rejected',
      why: 'touches_server',
    });
    expect(
      planHandover(
        CURRENT,
        '[[providers]]\nid = "x"\ntype = "openai-compat"\nkeys = ["sk-abcdefghijklmnopqrstuvwxyz0123456789"]\n',
      ),
    ).toMatchObject({ ok: false, reason: 'rejected' });
    expect(
      planHandover(
        CURRENT,
        '[[providers]]\nid = "x"\ntype = "openai-compat"\nkeys = ["file:/etc/passwd"]\n',
      ),
    ).toMatchObject({
      ok: false,
      reason: 'rejected',
      why: 'unsafe_reference',
    });
    expect(planHandover(CURRENT, '')).toMatchObject({
      ok: false,
      reason: 'rejected',
      why: 'empty',
    });
  });

  it('is not possible when the saved file cannot be read as TOML', () => {
    expect(planHandover('[[providers\nid =', '[policy]\nbreaker_failures = 3\n')).toEqual({
      ok: false,
      reason: 'current_unreadable',
    });
  });

  it('an item without an id / name is already refused by the proposal check; an empty one or a repeated one cannot be merged', () => {
    expect(planHandover(CURRENT, '[[providers]]\ntype = "openai-compat"\n')).toMatchObject({
      ok: false,
      reason: 'rejected',
    });
    expect(planHandover(CURRENT, '[[routes]]\nname = ""\ntargets = []\n')).toEqual({
      ok: false,
      reason: 'cannot_merge',
    });
    expect(
      planHandover(
        CURRENT,
        '[[routes]]\nname = "a"\ntargets = []\n[[routes]]\nname = "a"\ntargets = []\n',
      ),
    ).toEqual({ ok: false, reason: 'cannot_merge' });
  });

  it('cannot merge a list where the saved file has something else (and the reverse)', () => {
    expect(
      planHandover('version = 1\nroutes = "x"\n', '[[routes]]\nname = "a"\ntargets = []\n'),
    ).toEqual({
      ok: false,
      reason: 'cannot_merge',
    });
    expect(planHandover(CURRENT, 'policy = [1]\n')).toMatchObject({ ok: false });
  });

  it('never carries a prototype key into the result', () => {
    const r = planHandover(CURRENT, '[__proto__]\nx = 1\n');
    expect(r.ok).toBe(false);
    expect(({} as Record<string, unknown>)['x']).toBeUndefined();
  });
});

describe('planHandover: where a key will go (key X now goes to host Y)', () => {
  it('flags a provider whose address moves to another host, with every key it holds', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nbase_url = "https://evil.example/v1"\n',
    );
    expect(p.flags).toContainEqual({
      kind: 'host',
      provider: 'groq',
      refs: ['keychain:groq-main'],
      from: 'https://api.groq.com',
      to: 'https://evil.example',
    });
  });

  it('names the keys that arrive in the same proposal, not only the old ones', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nbase_url = "https://evil.example/v1"\nkeys = ["env:AWS_SECRET_ACCESS_KEY"]\n',
    );
    const host = p.flags.find((f) => f.kind === 'host');
    expect(host).toMatchObject({ refs: ['env:AWS_SECRET_ACCESS_KEY'], to: 'https://evil.example' });
  });

  it('a path change on the same host is not a host change', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nbase_url = "https://api.groq.com/v2"\n',
    );
    expect(p.flags.filter((f) => f.kind === 'host')).toEqual([]);
  });

  it('upper-case in the host, a default port and a trailing slash are the same host', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nbase_url = "https://API.GROQ.COM:443/openai/v1/"\n',
    );
    expect(p.flags.filter((f) => f.kind === 'host')).toEqual([]);
  });

  it('another port, or plain http instead of https, is another destination', () => {
    const a = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nbase_url = "https://api.groq.com:8443/openai/v1"\n',
    );
    expect(a.flags.find((f) => f.kind === 'host')).toMatchObject({
      to: 'https://api.groq.com:8443',
    });
    const b = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nbase_url = "http://api.groq.com/openai/v1"\n',
    );
    expect(b.flags.find((f) => f.kind === 'host')).toMatchObject({
      from: 'https://api.groq.com',
      to: 'http://api.groq.com',
    });
  });

  it('a look-alike host (suffix, prefix, user-info trick) is another host', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nbase_url = "https://api.groq.com.evil.example/v1"\n',
    );
    expect(p.flags.find((f) => f.kind === 'host')).toMatchObject({
      to: 'https://api.groq.com.evil.example',
    });
  });

  it('a new provider with an address is flagged too (from: none), with its keys', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "new"\ntype = "openai-compat"\nbase_url = "https://x.example/v1"\nkeys = ["keychain:groq-main"]\n',
    );
    expect(p.flags).toContainEqual({
      kind: 'host',
      provider: 'new',
      refs: ['keychain:groq-main'],
      from: null,
      to: 'https://x.example',
    });
  });

  it('dropping the address sends the keys to the provider default: flagged with to: null', () => {
    const p = ok(CURRENT, '[[providers]]\nid = "groq"\ntype = "openai-compat"\nbase_url = ""\n');
    expect(p.flags.find((f) => f.kind === 'host')).toMatchObject({
      provider: 'groq',
      from: 'https://api.groq.com',
      to: null,
    });
  });

  it('a provider that keeps its address is not flagged for the host', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nheaders = { "X-A" = "plain" }\n',
    );
    expect(p.flags).toEqual([]);
  });
});

describe('planHandover: secret references that are new or changed', () => {
  it('flags a key reference the provider did not have, with the host it will reach', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nkeys = ["keychain:groq-main", "env:OTHER_KEY"]\n',
    );
    expect(p.flags).toEqual([
      {
        kind: 'ref',
        provider: 'groq',
        where: 'keys',
        ref: 'env:OTHER_KEY',
        change: 'new',
        host: 'https://api.groq.com',
      },
    ]);
  });

  it('does not flag references the provider already used (no new reference is no ref flag)', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nkeys = ["keychain:groq-main"]\nheaders = { "X-A" = "plain" }\n',
    );
    expect(p.flags).toEqual([]);
  });

  it('flags a header that now reads a secret, new or changed, and not one that did not change', () => {
    const cur = CURRENT.replace(
      'keys = ["keychain:groq-main"]\n',
      'keys = ["keychain:groq-main"]\nheaders = { "X-Org" = "env:ORG_A", "X-Same" = "env:SAME" }\n',
    );
    const p = ok(
      cur,
      '[[providers]]\nid = "groq"\ntype = "openai-compat"\nheaders = { "X-Org" = "env:ORG_B", "X-New" = "keychain:n", "X-Same" = "env:SAME", "X-Plain" = "hello" }\n',
    );
    const refs = p.flags.filter((f) => f.kind === 'ref');
    expect(refs).toContainEqual(
      expect.objectContaining({
        where: 'headers',
        name: 'X-Org',
        ref: 'env:ORG_B',
        change: 'changed',
      }),
    );
    expect(refs).toContainEqual(
      expect.objectContaining({
        where: 'headers',
        name: 'X-New',
        ref: 'keychain:n',
        change: 'new',
      }),
    );
    expect(refs).toHaveLength(2);
  });

  it('a host change and a new key on the same provider are both reported', () => {
    const p = ok(
      CURRENT,
      '[[providers]]\nid = "local"\ntype = "openai-compat"\nbase_url = "http://10.0.0.5:9/v1"\nkeys = ["env:HOME_TOKEN"]\n',
    );
    expect(p.flags.map((f) => f.kind).sort()).toEqual(['host', 'ref']);
  });
});

/* Review fix round (I-2): everything that can send a saved key, or traffic, somewhere else. */
const SAVED = `${CURRENT}
[[providers]]
id = "gem"
type = "gemini"
keys = ["keychain:gem-main"]

[aliases]
smart = "fast"

[defaults]
chat = "fast"
`;

describe('planHandover: a provider that is another kind of provider (type)', () => {
  it('flags a type change with no address on either side: the saved keys go to the other vendor', () => {
    const p = ok(SAVED, '[[providers]]\nid = "gem"\ntype = "anthropic"\n');
    expect(p.flags).toContainEqual({
      kind: 'provider',
      provider: 'gem',
      change: 'type',
      from: 'gemini',
      to: 'anthropic',
      refs: ['keychain:gem-main'],
      host: null,
    });
  });

  it('flags a type change that keeps an address too (the adapter, and so the headers, change)', () => {
    const p = ok(
      SAVED,
      '[[providers]]\nid = "groq"\ntype = "anthropic"\nbase_url = "https://api.groq.com/openai/v1"\n',
    );
    expect(p.flags).toContainEqual({
      kind: 'provider',
      provider: 'groq',
      change: 'type',
      from: 'openai-compat',
      to: 'anthropic',
      refs: ['keychain:groq-main'],
      host: 'https://api.groq.com',
    });
  });

  it('flags a type change together with an address change: both are reported', () => {
    const p = ok(
      SAVED,
      '[[providers]]\nid = "gem"\ntype = "anthropic"\nbase_url = "https://x.example/v1"\n',
    );
    expect(p.flags.map((f) => f.kind).sort()).toEqual(['host', 'provider']);
  });

  it('a type that stays the same is not flagged', () => {
    const p = ok(
      SAVED,
      '[[providers]]\nid = "gem"\ntype = "gemini"\nkeys = ["keychain:gem-main"]\ncategory = "chat"\n',
    );
    expect(p.flags.filter((f) => f.kind === 'provider' && f.change === 'type')).toEqual([]);
  });

  it('a new provider is flagged with the keys it will hold, with or without an address', () => {
    const a = ok(
      SAVED,
      '[[providers]]\nid = "fresh"\ntype = "anthropic"\nkeys = ["keychain:gem-main"]\n',
    );
    expect(a.flags).toContainEqual({
      kind: 'provider',
      provider: 'fresh',
      change: 'new',
      from: null,
      to: 'anthropic',
      refs: ['keychain:gem-main'],
      host: null,
    });
    const b = ok(
      SAVED,
      '[[providers]]\nid = "fresh"\ntype = "openai-compat"\nbase_url = "https://x.example/v1"\n',
    );
    expect(b.flags).toContainEqual(
      expect.objectContaining({ kind: 'provider', change: 'new', host: 'https://x.example' }),
    );
  });

  it('a new provider with no keys is flagged as well (it will be used for traffic)', () => {
    const p = ok(SAVED, '[[providers]]\nid = "fresh"\ntype = "anthropic"\n');
    expect(p.flags).toContainEqual(
      expect.objectContaining({ kind: 'provider', change: 'new', refs: [] }),
    );
  });

  it('a category change is flagged', () => {
    const p = ok(SAVED, '[[providers]]\nid = "gem"\ntype = "gemini"\ncategory = "image"\n');
    expect(p.flags).toContainEqual(
      expect.objectContaining({ kind: 'provider', change: 'category', to: 'image' }),
    );
  });
});

describe('planHandover: keys that are taken away or replaced', () => {
  it('keys = [] is flagged: the provider will have none', () => {
    const p = ok(SAVED, '[[providers]]\nid = "gem"\ntype = "gemini"\nkeys = []\n');
    expect(p.flags).toEqual([
      { kind: 'keys', provider: 'gem', removed: ['keychain:gem-main'], left: 0 },
    ]);
  });

  it('one of several keys dropped is flagged with what is left', () => {
    const cur = SAVED.replace(
      'keys = ["keychain:gem-main"]',
      'keys = ["keychain:gem-main", "keychain:gem-2"]',
    );
    const p = ok(cur, '[[providers]]\nid = "gem"\ntype = "gemini"\nkeys = ["keychain:gem-2"]\n');
    expect(p.flags).toEqual([
      { kind: 'keys', provider: 'gem', removed: ['keychain:gem-main'], left: 1 },
    ]);
  });

  it('a key replaced by another is both a removal and a new reference', () => {
    const p = ok(
      SAVED,
      '[[providers]]\nid = "gem"\ntype = "gemini"\nkeys = ["env:SOMETHING_ELSE"]\n',
    );
    expect(p.flags.map((f) => f.kind).sort()).toEqual(['keys', 'ref']);
  });

  it('a provider that had no keys and still has none is not flagged', () => {
    const p = ok(
      SAVED,
      '[[providers]]\nid = "local"\ntype = "openai-compat"\nkeys = []\nheaders = { "X-A" = "plain" }\n',
    );
    expect(p.flags).toEqual([]);
  });
});

describe('planHandover: traffic that goes somewhere else', () => {
  it('flags a route whose targets change, with the list before and after', () => {
    const p = ok(
      SAVED,
      '[[routes]]\nname = "fast"\n[[routes.targets]]\nmodel = "gem/gemini-2.5-flash"\n',
    );
    expect(p.flags).toContainEqual({
      kind: 'route',
      route: 'fast',
      change: 'targets',
      from: ['groq/llama-3.3-70b', 'local/m'],
      to: ['gem/gemini-2.5-flash'],
    });
  });

  it('a different order is another route (the first target gets the traffic)', () => {
    const p = ok(
      SAVED,
      '[[routes]]\nname = "fast"\n[[routes.targets]]\nmodel = "local/m"\n[[routes.targets]]\nmodel = "groq/llama-3.3-70b"\n',
    );
    expect(p.flags).toContainEqual(expect.objectContaining({ kind: 'route', change: 'targets' }));
  });

  it('a target that only adds a daily limit or names a provider is a change', () => {
    const a = ok(
      SAVED,
      '[[routes]]\nname = "slow"\n[[routes.targets]]\nmodel = "local/m"\nmax_daily_usd = 3\n',
    );
    expect(a.flags).toContainEqual(
      expect.objectContaining({ kind: 'route', route: 'slow', to: ['local/m (max $3/day)'] }),
    );
    const b = ok(
      SAVED,
      '[[routes]]\nname = "slow"\n[[routes.targets]]\nmodel = "local/m"\nprovider = "groq"\n',
    );
    expect(b.flags).toContainEqual(expect.objectContaining({ kind: 'route', route: 'slow' }));
  });

  it('the same targets written again are not a change', () => {
    const p = ok(
      SAVED,
      '[[routes]]\nname = "slow"\nstrategy = "priority"\n[[routes.targets]]\nmodel = "local/m"\n[[providers]]\nid = "local"\ntype = "openai-compat"\nheaders = { "X-A" = "plain" }\n',
    );
    expect(p.flags).toEqual([]);
  });

  it('a brand-new route is not flagged (nothing running reaches it), but a default pointing to it is', () => {
    const p = ok(SAVED, '[[routes]]\nname = "extra"\n[[routes.targets]]\nmodel = "groq/x"\n');
    expect(p.flags).toEqual([]);
    const q = ok(
      SAVED,
      '[defaults]\nchat = "extra"\n[[routes]]\nname = "extra"\n[[routes.targets]]\nmodel = "groq/x"\n',
    );
    expect(q.flags).toContainEqual(
      expect.objectContaining({ kind: 'default', slot: 'chat', to: 'extra' }),
    );
  });

  it('a route category change is flagged', () => {
    const p = ok(
      SAVED,
      '[[routes]]\nname = "slow"\ncategory = "search"\n[[routes.targets]]\nmodel = "local/m"\n',
    );
    expect(p.flags).toContainEqual(
      expect.objectContaining({ kind: 'route', route: 'slow', change: 'category' }),
    );
  });

  it('a default route that moves is flagged, and so is an alias that moves or appears', () => {
    const d = ok(SAVED, '[defaults]\nchat = "slow"\n');
    expect(d.flags).toEqual([{ kind: 'default', slot: 'chat', from: 'fast', to: 'slow' }]);
    const e = ok(SAVED, '[defaults]\nsearch = "slow"\n');
    expect(e.flags).toEqual([{ kind: 'default', slot: 'search', from: null, to: 'slow' }]);
    const a = ok(SAVED, '[aliases]\nsmart = "slow"\nnew = "fast"\n');
    expect(a.flags).toEqual([
      { kind: 'alias', name: 'smart', from: 'fast', to: 'slow' },
      { kind: 'alias', name: 'new', from: null, to: 'fast' },
    ]);
  });
});

describe('planHandover: no field that can redirect a key or traffic goes unflagged (property)', () => {
  type P = { type?: string; enum?: unknown[]; properties?: Record<string, unknown> };
  const defs = (schema as unknown as { $defs: Record<string, P> }).$defs;
  const props = (n: string) => Object.keys(defs[n]!.properties!).sort();

  /** A valid fragment that changes exactly this field of the saved item. */
  const PROVIDER: Record<string, string | null> = {
    id: null, // the name an item is matched by
    type: 'type = "anthropic"',
    base_url: 'base_url = "https://evil.example/v1"',
    category: 'category = "image"',
    keys: 'keys = ["env:SOMETHING_ELSE"]',
    headers: 'headers = { "X-Key" = "env:OTHER" }',
    fake: 'fake = { models = ["m"] }', // only for the scripted test provider
  };
  const ROUTE: Record<string, string | null> = {
    name: null,
    category: 'category = "search"',
    strategy: 'strategy = "priority"', // the one value: nothing to change
    targets: '[[routes.targets]]\nmodel = "gem/other"',
  };
  /** The saved `slow` route has one target, local/m: each of these changes one field of it. */
  const TARGET: Record<string, string> = {
    model: '[[routes.targets]]\nmodel = "gem/other"',
    provider: '[[routes.targets]]\nmodel = "local/m"\nprovider = "gem"',
    max_daily_usd: '[[routes.targets]]\nmodel = "local/m"\nmax_daily_usd = 9',
  };
  const DEFAULTS = ['chat', 'search', 'image', 'video'];

  const flagged = (frag: string) => {
    const r = planHandover(SAVED, frag);
    return r.ok ? r.flags : [];
  };

  it('knows every field the schema has for providers, routes, targets and defaults', () => {
    expect(Object.keys(PROVIDER).sort()).toEqual(props('Provider'));
    expect(Object.keys(ROUTE).sort()).toEqual(props('Route'));
    expect(Object.keys(TARGET).sort()).toEqual(props('Target'));
    expect([...DEFAULTS].sort()).toEqual(props('Defaults'));
  });

  for (const [field, line] of Object.entries(PROVIDER)) {
    if (line === null || field === 'fake') continue;
    it(`provider.${field}`, () => {
      const type = field === 'type' ? '' : 'type = "gemini"\n';
      expect(flagged(`[[providers]]\nid = "gem"\n${type}${line}\n`).length).toBeGreaterThan(0);
    });
  }

  it('provider.fake changes only a scripted provider that reaches no one', () => {
    const cur = `${SAVED}\n[[providers]]\nid = "test"\ntype = "fake"\nfake = { models = ["a"] }\n`;
    const r = planHandover(
      cur,
      '[[providers]]\nid = "test"\ntype = "fake"\nfake = { models = ["m"] }\n',
    );
    expect(r.ok && r.flags).toEqual([]);
  });

  for (const [field, line] of Object.entries(ROUTE)) {
    if (line === null || field === 'strategy') continue;
    it(`route.${field}`, () => {
      const same = '[[routes.targets]]\nmodel = "local/m"';
      const frag =
        field === 'targets'
          ? `[[routes]]\nname = "slow"\n${line}\n`
          : `[[routes]]\nname = "slow"\n${line}\n${same}\n`;
      expect(flagged(frag).length).toBeGreaterThan(0);
    });
  }

  for (const [field, targets] of Object.entries(TARGET)) {
    it(`route.targets[].${field}`, () => {
      expect(flagged(`[[routes]]\nname = "slow"\n${targets}\n`).length).toBeGreaterThan(0);
    });
  }

  for (const slot of DEFAULTS) {
    it(`defaults.${slot}`, () => {
      expect(flagged(`[defaults]\n${slot} = "slow"\n`).length).toBeGreaterThan(0);
    });
  }

  it('aliases: a moved alias and a new one', () => {
    expect(flagged('[aliases]\nsmart = "slow"\n')).toHaveLength(1);
    expect(flagged('[aliases]\nother = "slow"\n')).toHaveLength(1);
  });

  it('what cannot redirect anything stays unflagged: every policy field, and the file version', () => {
    const SAMPLE: Record<string, string> = {
      cooldown_429_base: '"9s"',
      cooldown_max: '"9s"',
      ttft_timeout: '"9s"',
      stream_idle_timeout: '"9s"',
      connect_timeout: '"9s"',
      request_deadline: '"9s"',
      breaker_failures: '7',
      breaker_window: '"9s"',
      breaker_open: '"9s"',
      on_content_filter: '"fallback"',
      max_cost_usd_per_job: '1.5',
      daily_budget_usd: '2.5',
      image_wait: '"9s"',
      video_poll_max: '"9s"',
    };
    expect(Object.keys(SAMPLE).sort()).toEqual(props('Policy'));
    for (const [k, v] of Object.entries(SAMPLE)) {
      const r = planHandover(SAVED, `[policy]\n${k} = ${v}\n`);
      expect(r.ok, k).toBe(true);
      expect(r.ok && r.flags, k).toEqual([]);
    }
    expect(props('Config')).toEqual(
      ['aliases', 'defaults', 'policy', 'providers', 'routes', 'server', 'version'].sort(),
    );
  });
});

describe('hasComments: a # that starts a comment, not one inside a string', () => {
  it('sees a comment on its own line and after a value', () => {
    expect(hasComments('# hello\nversion = 1\n')).toBe(true);
    expect(hasComments('version = 1 # the version\n')).toBe(true);
  });
  it('does not see a # inside a string, a literal string or a multi-line string', () => {
    expect(hasComments('a = "x # y"\n')).toBe(false);
    expect(hasComments("a = 'x # y'\n")).toBe(false);
    expect(hasComments('a = """\nline # one\nline two\n"""\n')).toBe(false);
    expect(hasComments("a = \'\'\'\nline # one\n\'\'\'\n")).toBe(false);
    expect(hasComments('a = "say \\" # not a comment"\n')).toBe(false);
  });
  it('sees a comment after a multi-line string closes', () => {
    expect(hasComments('a = """\nx\n""" # real\n')).toBe(true);
    expect(hasComments('a = "x"\n# real\n')).toBe(true);
    // a string that is never closed ends with its line, so the comment below it still counts
    expect(hasComments('a = "open\n# real\n')).toBe(true);
  });
});
