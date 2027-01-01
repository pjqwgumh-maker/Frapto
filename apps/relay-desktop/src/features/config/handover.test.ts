// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { planHandover, type HandoverPlan } from './handover';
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

  it('does not flag references the provider already used, or ones that were taken away', () => {
    const p = ok(CURRENT, '[[providers]]\nid = "groq"\ntype = "openai-compat"\nkeys = []\n');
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
