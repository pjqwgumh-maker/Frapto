// SPDX-License-Identifier: Apache-2.0
import { NetworkError } from '@frapto/api-client';
import { act, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { ConfigStoreProvider } from './configStore';
import { apiError, BASE_TOML, renderConfig } from './testkit';
import { useConfigEditor } from './useConfigEditor';

type Editor = ReturnType<typeof useConfigEditor>;

beforeEach(async () => {
  await i18n.changeLanguage('en');
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(o: Parameters<typeof renderConfig>[1] = {}) {
  const cur: { ed: Editor } = { ed: undefined as unknown as Editor };
  function Probe() {
    cur.ed = useConfigEditor();
    return null;
  }
  const h = renderConfig(
    <ConfigStoreProvider>
      <Probe />
    </ConfigStoreProvider>,
    o,
  );
  return { h, cur };
}

async function loaded(cur: { ed: Editor }) {
  await waitFor(() => expect(cur.ed.ready).toBe(true));
}
/** Let the 400 ms of silence pass and the checks answer. */
async function settled(cur: { ed: Editor }) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(450);
  });
  await waitFor(() => expect(cur.ed.fresh).toBe(true));
}

describe('useConfigEditor: loading', () => {
  it('reads the raw TOML and its ETag, and starts clean', async () => {
    const { cur } = setup();
    await loaded(cur);
    expect(cur.ed.text).toBe(BASE_TOML);
    expect(cur.ed.etag).toBe('"e1"');
    expect(cur.ed.dirty).toBe(false);
    expect(cur.ed.mode).toBe('toml');
  });

  it('shows the relay warning about literals as a flag', async () => {
    const { cur } = setup({ hasLiterals: true });
    await loaded(cur);
    expect(cur.ed.hasLiterals).toBe(true);
  });

  it('follows a change on the server while there is nothing unsaved', async () => {
    const { h, cur } = setup();
    await loaded(cur);
    act(() => h.server.change('version = 1\n# edited by hand\n'));
    await act(async () => {
      await h.qc.invalidateQueries();
    });
    await waitFor(() => expect(cur.ed.text).toBe('version = 1\n# edited by hand\n'));
    expect(cur.ed.etag).toBe('"e2"');
  });

  it('keeps the unsaved text when the server changes, and says so', async () => {
    const { h, cur } = setup();
    await loaded(cur);
    act(() => cur.ed.setText(`${BASE_TOML}# mine\n`));
    act(() => h.server.change('version = 1\n'));
    await act(async () => {
      await h.qc.invalidateQueries();
    });
    await waitFor(() => expect(cur.ed.serverMoved).toBe(true));
    expect(cur.ed.text).toBe(`${BASE_TOML}# mine\n`);
    expect(cur.ed.etag).toBe('"e1"');
  });
});

describe('useConfigEditor: checking', () => {
  it('validates after 400ms of silence and discards stale responses', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { h, cur } = setup();
    await loaded(cur);
    await settled(cur);
    h.client.validateConfig.mockClear();
    h.client.diffConfig.mockClear();

    // A slow answer for the first text must not replace the answer for the second.
    let release!: () => void;
    h.client.validateConfig.mockImplementationOnce(
      (_p: unknown, o?: { signal?: AbortSignal }) =>
        new Promise((res, rej) => {
          release = () =>
            res({
              valid: false,
              problems: [{ message: 'from the first text' }],
              warnings: [],
              base_etag: '"e1"',
            });
          o?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
        }),
    );
    act(() => cur.ed.setText('version = 1\n# one\n'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(399);
    });
    expect(h.client.validateConfig).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2);
    });
    expect(h.client.validateConfig).toHaveBeenCalledTimes(1);
    act(() => cur.ed.setText('version = 1\n# two\n'));
    await settled(cur);
    act(() => release());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(cur.ed.verdict?.problems).toEqual([]);
    expect(cur.ed.verdict?.valid).toBe(true);
    expect(h.client.validateConfig).toHaveBeenCalledTimes(2);
  });

  it('sends the proposal as JSON, never the raw text', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { h, cur } = setup();
    await loaded(cur);
    await settled(cur);
    expect(h.client.validateConfig).toHaveBeenLastCalledWith(
      { config: { version: 1, routes: [{ name: 'main', targets: [] }] } },
      expect.anything(),
    );
  });

  it('reports a syntax error without asking the server', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { h, cur } = setup();
    await loaded(cur);
    await settled(cur);
    h.client.validateConfig.mockClear();
    act(() => cur.ed.setText('version = 1\nname = nope\n'));
    await settled(cur);
    expect(cur.ed.syntax).toMatchObject({ line: 2 });
    expect(h.client.validateConfig).not.toHaveBeenCalled();
    expect(cur.ed.canSave).toBe(false);
  });

  it('save is disabled while invalid, and while the check is not current', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { h, cur } = setup();
    h.server.problems = () => [{ path: 'routes[0].name', message: 'name is required' }];
    await loaded(cur);
    act(() => cur.ed.setText(`${BASE_TOML}# x\n`));
    expect(cur.ed.canSave).toBe(false);
    await settled(cur);
    expect(cur.ed.verdict?.valid).toBe(false);
    expect(cur.ed.canSave).toBe(false);
    h.server.problems = () => [];
    act(() => cur.ed.setText(`${BASE_TOML}# y\n`));
    expect(cur.ed.canSave).toBe(false);
    await settled(cur);
    expect(cur.ed.canSave).toBe(true);
  });

  it('keeps the changes the server reported, as sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { h, cur } = setup();
    h.server.changes = () => [{ path: 'routes[0].name', op: 'replace', before: 'a', after: 'b' }];
    await loaded(cur);
    await settled(cur);
    expect(cur.ed.changes).toEqual([
      { path: 'routes[0].name', op: 'replace', before: 'a', after: 'b' },
    ]);
  });

  it('never sends a redaction marker back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { h, cur } = setup();
    await loaded(cur);
    await settled(cur);
    h.client.validateConfig.mockClear();
    act(() => cur.ed.setText('version = 1\nkeys = ["(redacted: not a secret reference)"]\n'));
    await settled(cur);
    expect(cur.ed.hasMarker).toBe(true);
    expect(cur.ed.canSave).toBe(false);
    expect(h.client.validateConfig).not.toHaveBeenCalled();
  });
});

describe('useConfigEditor: saving', () => {
  async function dirtyAndChecked(o: Parameters<typeof setup>[0] = {}) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = setup(o);
    await loaded(s.cur);
    return s;
  }

  it('save sends the raw TOML text unchanged with If-Match', async () => {
    const { h, cur } = await dirtyAndChecked();
    const text = '# keep this comment\nversion = 1   # and this one\n';
    act(() => cur.ed.setText(text));
    await settled(cur);
    let r: string | undefined;
    await act(async () => {
      r = await cur.ed.save();
    });
    expect(r).toBe('saved');
    expect(h.client.putConfigToml).toHaveBeenCalledWith('"e1"', text);
    expect(h.server.writes[0]).toMatchObject({ kind: 'toml', body: text, ifMatch: '"e1"' });
    expect(cur.ed.etag).toBe('"e2"');
    expect(cur.ed.dirty).toBe(false);
  });

  it('JSON mode saves via putConfig and says it loses comments', async () => {
    const { h, cur } = await dirtyAndChecked();
    await act(async () => {
      expect(cur.ed.setMode('json')).toEqual({ ok: true });
    });
    expect(cur.ed.mode).toBe('json');
    expect(cur.ed.losesComments).toBe(true);
    act(() => cur.ed.setText('{\n  "version": 1,\n  "defaults": { "chat": "main" }\n}\n'));
    await settled(cur);
    await act(async () => {
      await cur.ed.save();
    });
    expect(h.client.putConfig).toHaveBeenCalledWith('"e1"', {
      version: 1,
      defaults: { chat: 'main' },
    });
    expect(h.client.putConfigToml).not.toHaveBeenCalled();
    await waitFor(() => expect(cur.ed.dirty).toBe(false));
  });

  it('after a JSON save the re-encoded file (with zero values the JSON lacked) is the new baseline', async () => {
    const { h, cur } = await dirtyAndChecked();
    h.server.reencode = (c) => ({ ...c, extra_zero: 0 });
    await act(async () => {
      cur.ed.setMode('json');
    });
    act(() => cur.ed.setText('{\n  "version": 1,\n  "defaults": { "chat": "main" }\n}\n'));
    await settled(cur);
    await act(async () => {
      await cur.ed.save();
    });
    await waitFor(() => expect(cur.ed.etag).toBe('"e2"'));
    await waitFor(() => expect(cur.ed.dirty).toBe(false));
    expect(JSON.parse(cur.ed.text)).toEqual({
      version: 1,
      defaults: { chat: 'main' },
      extra_zero: 0,
    });
  });

  it('after a JSON save, edits made while it was being re-read are kept and compared', async () => {
    const { h, cur } = await dirtyAndChecked();
    h.server.reencode = (c) => ({ ...c, extra_zero: 0 });
    await act(async () => {
      cur.ed.setMode('json');
    });
    act(() => cur.ed.setText('{"version": 1}'));
    await settled(cur);
    await act(async () => {
      await cur.ed.save();
    });
    await waitFor(() => expect(cur.ed.dirty).toBe(false));
    act(() => cur.ed.setText('{"version": 1, "extra_zero": 0, "defaults": {"chat": "x"}}'));
    expect(cur.ed.dirty).toBe(true);
  });

  it('TOML mode does not lose comments', async () => {
    const { cur } = await dirtyAndChecked();
    expect(cur.ed.losesComments).toBe(false);
  });

  it('switching to JSON keeps the content; JSON edits are dropped when going back', async () => {
    const { cur } = await dirtyAndChecked();
    act(() => cur.ed.setText(`${BASE_TOML}# note\n`));
    act(() => {
      cur.ed.setMode('json');
    });
    expect(JSON.parse(cur.ed.text)).toEqual({
      version: 1,
      routes: [{ name: 'main', targets: [] }],
    });
    expect(cur.ed.jsonEdited).toBe(false);
    act(() => cur.ed.setText('{"version": 1}'));
    expect(cur.ed.jsonEdited).toBe(true);
    act(() => {
      cur.ed.setMode('toml');
    });
    // The TOML text with its comment is still there.
    expect(cur.ed.text).toBe(`${BASE_TOML}# note\n`);
  });

  it('does not switch to JSON while the TOML does not parse', async () => {
    const { cur } = await dirtyAndChecked();
    act(() => cur.ed.setText('version = \n'));
    let r: ReturnType<Editor['setMode']> | undefined;
    act(() => {
      r = cur.ed.setMode('json');
    });
    expect(r).toMatchObject({ ok: false });
    expect(cur.ed.mode).toBe('toml');
  });

  it('412 opens the conflict with both texts and overwrites nothing', async () => {
    const { h, cur } = await dirtyAndChecked();
    const mine = `${BASE_TOML}# mine\n`;
    act(() => cur.ed.setText(mine));
    await settled(cur);
    act(() => h.server.change('version = 1\n# theirs\n'));
    let r: string | undefined;
    await act(async () => {
      r = await cur.ed.save();
    });
    expect(r).toBe('conflict');
    expect(cur.ed.status).toBe('conflict');
    expect(cur.ed.conflict).toMatchObject({ mine, theirs: 'version = 1\n# theirs\n' });
    expect(h.server.writes).toEqual([]);
    expect(cur.ed.text).toBe(mine);
    expect(h.server.text).toBe('version = 1\n# theirs\n');
  });

  it('keep mine lays my edit onto the newest file and does not save by itself', async () => {
    const { h, cur } = await dirtyAndChecked({ text: 'a = 1\nb = 2\nc = 3\nd = 4\ne = 5\n' });
    act(() => cur.ed.setText('a = 1\nB = 2\nc = 3\nd = 4\ne = 5\n'));
    await settled(cur);
    act(() => h.server.change('a = 1\nb = 2\nc = 3\nd = 4\nE = 5\n'));
    await act(async () => {
      await cur.ed.save();
    });
    expect(cur.ed.status).toBe('conflict');
    expect(cur.ed.conflict?.canMerge).toBe(true);
    await act(async () => {
      await cur.ed.resolveKeepMine();
    });
    expect(cur.ed.status).toBe('idle');
    expect(cur.ed.text).toBe('a = 1\nB = 2\nc = 3\nd = 4\nE = 5\n');
    expect(cur.ed.etag).toBe('"e2"');
    expect(h.server.writes).toEqual([]);
    expect(cur.ed.dirty).toBe(true);
  });

  it('keep mine over the same lines keeps my text and says it could not merge', async () => {
    const { h, cur } = await dirtyAndChecked({ text: 'a = 1\nb = 2\n' });
    act(() => cur.ed.setText('a = 1\nb = 3\n'));
    await settled(cur);
    act(() => h.server.change('a = 1\nb = 4\n'));
    await act(async () => {
      await cur.ed.save();
    });
    expect(cur.ed.conflict?.canMerge).toBe(false);
    await act(async () => {
      await cur.ed.resolveKeepMine();
    });
    expect(cur.ed.text).toBe('a = 1\nb = 3\n');
    expect(cur.ed.etag).toBe('"e2"');
    expect(h.server.writes).toEqual([]);
  });

  it('use the server version drops my text', async () => {
    const { h, cur } = await dirtyAndChecked();
    act(() => cur.ed.setText(`${BASE_TOML}# mine\n`));
    await settled(cur);
    act(() => h.server.change('version = 1\n'));
    await act(async () => {
      await cur.ed.save();
    });
    act(() => cur.ed.resolveTakeTheirs());
    expect(cur.ed.text).toBe('version = 1\n');
    expect(cur.ed.dirty).toBe(false);
    expect(cur.ed.status).toBe('idle');
  });

  it('409 config_has_unknown_keys on a JSON save is reported as such', async () => {
    const { h, cur } = await dirtyAndChecked();
    act(() => {
      cur.ed.setMode('json');
    });
    act(() => cur.ed.setText('{"version": 1, "x": 1}'));
    await settled(cur);
    h.server.failNext = apiError(409, 'config_has_unknown_keys');
    let r: string | undefined;
    await act(async () => {
      r = await cur.ed.save();
    });
    expect(r).toBe('error');
    expect(cur.ed.error?.type).toBe('config_has_unknown_keys');
    expect(cur.ed.text).toBe('{"version": 1, "x": 1}');
  });

  it('422 problems come back as the server worded them, with their lines', async () => {
    const { h, cur } = await dirtyAndChecked();
    act(() => cur.ed.setText(BASE_TOML));
    act(() => cur.ed.setText(`${BASE_TOML}# x\n`));
    await settled(cur);
    h.server.failNext = apiError(422, 'invalid_config', {
      problems: [{ path: 'routes[0].name', message: 'route name is already used' }],
    });
    let r: string | undefined;
    await act(async () => {
      r = await cur.ed.save();
    });
    expect(r).toBe('invalid');
    expect(cur.ed.refused).toEqual([
      { path: 'routes[0].name', message: 'route name is already used' },
    ]);
    expect(cur.ed.problemLines).toEqual([{ line: 5, severity: 'error' }]);
  });

  it('does not echo the typed text in error messages', async () => {
    const { h, cur } = await dirtyAndChecked();
    const secret = 'sk-live-SECRET-0123456789abcdef';
    act(() => cur.ed.setText(`version = 1\n[[providers]]\nid = "x"\nkeys = ["${secret}"]\n`));
    await settled(cur);
    h.server.failNext = apiError(422, 'invalid_config', {
      problems: [{ path: 'providers[0].keys[0]', message: 'keys must be references' }],
    });
    await act(async () => {
      await cur.ed.save();
    });
    const shown = JSON.stringify({
      syntax: cur.ed.syntax,
      refused: cur.ed.refused,
      error: cur.ed.error?.message,
      verdict: cur.ed.verdict,
    });
    expect(shown).not.toContain('SECRET');
    // A broken line of the same kind.
    act(() => cur.ed.setText(`keys = [${secret}]\n`));
    await settled(cur);
    expect(JSON.stringify(cur.ed.syntax)).not.toContain('SECRET');
  });

  it('an unanswered save is looked up: it landed, so it is saved', async () => {
    const { h, cur } = await dirtyAndChecked();
    const text = `${BASE_TOML}# x\n`;
    act(() => cur.ed.setText(text));
    await settled(cur);
    h.client.putConfigToml.mockImplementationOnce(async (ifMatch: string, t: string) => {
      h.server.writes.push({ kind: 'toml', body: t, ifMatch });
      h.server.change(t);
      throw new NetworkError('lost');
    });
    let r: string | undefined;
    await act(async () => {
      r = await cur.ed.save();
    });
    expect(r).toBe('saved');
    expect(cur.ed.dirty).toBe(false);
    expect(cur.ed.unknownOutcome).toBe(false);
  });

  it('an unanswered save that did not land says the outcome is unknown and keeps the text', async () => {
    const { h, cur } = await dirtyAndChecked();
    const text = `${BASE_TOML}# x\n`;
    act(() => cur.ed.setText(text));
    await settled(cur);
    h.client.putConfigToml.mockRejectedValueOnce(apiError(504, 'keychain_timeout'));
    let r: string | undefined;
    await act(async () => {
      r = await cur.ed.save();
    });
    expect(r).toBe('error');
    expect(cur.ed.unknownOutcome).toBe(true);
    expect(cur.ed.text).toBe(text);
  });

  it('revert drops the edits', async () => {
    const { cur } = await dirtyAndChecked();
    act(() => cur.ed.setText('version = 2\n'));
    expect(cur.ed.dirty).toBe(true);
    act(() => cur.ed.revert());
    expect(cur.ed.text).toBe(BASE_TOML);
    expect(cur.ed.dirty).toBe(false);
  });

  it('does not store the editor text anywhere but memory', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const { h, cur } = await dirtyAndChecked();
    act(() => cur.ed.setText('version = 1\n# SECRET-MARKER\n'));
    await settled(cur);
    expect(setItem).not.toHaveBeenCalled();
    expect(
      JSON.stringify(
        h.qc
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain('SECRET-MARKER');
    setItem.mockRestore();
  });
});
