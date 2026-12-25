// SPDX-License-Identifier: Apache-2.0
import { act, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { ConfigStoreProvider } from './configStore';
import { apiError, renderConfig } from './testkit';
import { useConfigEditor } from './useConfigEditor';

type Editor = ReturnType<typeof useConfigEditor>;

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.useFakeTimers({ shouldAdvanceTime: true });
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
async function settled(cur: { ed: Editor }) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(450);
  });
  await waitFor(() => expect(cur.ed.fresh).toBe(true));
}
async function ready(o: Parameters<typeof renderConfig>[1] = {}) {
  const s = setup(o);
  await loaded(s.cur);
  return s;
}

describe('a check never speaks for text it was not made for', () => {
  it('drops the old problems, changes and syntax error the moment the text changes', async () => {
    const { h, cur } = await ready();
    h.server.problems = () => [{ path: 'version', message: 'old problem' }];
    h.server.changes = () => [{ path: 'version', op: 'replace', before: 1, after: 2 }];
    act(() => cur.ed.setText('version = 1\n# a\n'));
    await settled(cur);
    expect(cur.ed.verdict?.problems).toHaveLength(1);
    expect(cur.ed.changes).toHaveLength(1);
    expect(cur.ed.problemLines.length).toBeGreaterThan(0);

    act(() => cur.ed.setText('version = 1\n# b\n'));
    expect(cur.ed.verdict).toBeNull();
    expect(cur.ed.changes).toBeNull();
    expect(cur.ed.problemLines).toEqual([]);

    act(() => cur.ed.setText('version = = 1\n'));
    await settled(cur);
    expect(cur.ed.syntax).not.toBeNull();
    act(() => cur.ed.setText('version = 1\n'));
    expect(cur.ed.syntax).toBeNull();
  });

  it('after keep-mine could not merge, Save stays off until the new file has been checked', async () => {
    const { h, cur } = await ready({ text: 'a = 1\nb = 2\n' });
    h.server.changes = () => [{ path: 'b', op: 'replace', before: 2, after: 3 }];
    act(() => cur.ed.setText('a = 1\nb = 3\n'));
    await settled(cur);
    expect(cur.ed.canSave).toBe(true);
    act(() => h.server.change('a = 1\nb = 4\n'));
    await act(async () => {
      await cur.ed.save();
    });
    await act(async () => {
      await cur.ed.resolveKeepMine();
    });
    // Same text, new ETag: the earlier diff was against the old file.
    expect(cur.ed.text).toBe('a = 1\nb = 3\n');
    expect(cur.ed.etag).toBe('"e2"');
    expect(cur.ed.canSave).toBe(false);
    expect(cur.ed.changes).toBeNull();
    await settled(cur);
    expect(cur.ed.canSave).toBe(true);
  });
});

describe('Read the file again does not silently re-pin', () => {
  async function unknownOutcome() {
    const s = await ready();
    const mine = '# mine\nversion = 1\n';
    act(() => s.cur.ed.setText(mine));
    await settled(s.cur);
    s.h.client.putConfigToml.mockRejectedValueOnce(apiError(504, 'keychain_timeout'));
    await act(async () => {
      await s.cur.ed.save();
    });
    expect(s.cur.ed.unknownOutcome).toBe(true);
    return { ...s, mine };
  }

  it('a file that moved meanwhile opens the conflict, with the draft untouched', async () => {
    const { h, cur, mine } = await unknownOutcome();
    act(() => h.server.change('# theirs\nversion = 1\n'));
    await act(async () => {
      await cur.ed.reload();
    });
    expect(cur.ed.status).toBe('conflict');
    expect(cur.ed.conflict?.theirs).toBe('# theirs\nversion = 1\n');
    expect(cur.ed.text).toBe(mine);
    expect(cur.ed.etag).toBe('"e1"');
    expect(h.server.writes).toEqual([]);
  });

  it('a file that did not move just clears the doubt and keeps the draft', async () => {
    const { cur, mine } = await unknownOutcome();
    await act(async () => {
      await cur.ed.reload();
    });
    expect(cur.ed.unknownOutcome).toBe(false);
    expect(cur.ed.status).toBe('idle');
    expect(cur.ed.text).toBe(mine);
    expect(cur.ed.dirty).toBe(true);
  });

  it('a file that now holds my text means the save did land', async () => {
    const { h, cur, mine } = await unknownOutcome();
    act(() => h.server.change(mine));
    await act(async () => {
      await cur.ed.reload();
    });
    expect(cur.ed.dirty).toBe(false);
    expect(cur.ed.unknownOutcome).toBe(false);
  });
});

describe('JSON keep-mine merges onto the server file', () => {
  const base = 'a = 1\nb = 2\nc = 3\n';
  async function jsonConflict(theirs: string, mineB: number) {
    const s = await ready({ text: base });
    act(() => {
      const r = s.cur.ed.setMode('json');
      expect(r.ok).toBe(true);
    });
    const mine = JSON.stringify({ a: 1, b: mineB, c: 3 }, null, 2);
    act(() => s.cur.ed.setText(mine));
    await settled(s.cur);
    act(() => s.h.server.change(theirs));
    await act(async () => {
      await s.cur.ed.save();
    });
    return { ...s, mine };
  }

  it('their change to another key is kept next to mine', async () => {
    const { h, cur } = await jsonConflict('a = 1\nb = 2\nc = 30\n', 20);
    expect(cur.ed.status).toBe('conflict');
    expect(cur.ed.conflict?.canMerge).toBe(true);
    await act(async () => {
      await cur.ed.resolveKeepMine();
    });
    expect(JSON.parse(cur.ed.text)).toEqual({ a: 1, b: 20, c: 30 });
    expect(cur.ed.etag).toBe('"e2"');
    expect(h.server.writes).toEqual([]);
  });

  it('the same key changed on both sides cannot be merged: my JSON stands and it says so', async () => {
    const { h, cur, mine } = await jsonConflict('a = 1\nb = 5\nc = 3\n', 20);
    expect(cur.ed.conflict?.canMerge).toBe(false);
    await act(async () => {
      await cur.ed.resolveKeepMine();
    });
    expect(cur.ed.text).toBe(mine);
    expect(h.server.writes).toEqual([]);
  });
});

describe('the literals warning does not depend on a header the browser may hide', () => {
  it('is derived from the text when the relay header is unreadable', async () => {
    const { cur } = await ready({
      text: 'version = 1\n[[providers]]\nid = "g"\nkeys = ["sk-abcdefabcdef"]\n',
      hasLiterals: false,
    });
    expect(cur.ed.hasLiterals).toBe(true);
  });
  it('is off for references, and goes away once the literal is saved out', async () => {
    const lit = 'version = 1\n[[providers]]\nid = "g"\nkeys = ["sk-abcdefabcdef"]\n';
    const { cur } = await ready({ text: lit });
    expect(cur.ed.hasLiterals).toBe(true);
    act(() => cur.ed.setText('version = 1\n[[providers]]\nid = "g"\nkeys = ["keychain:g"]\n'));
    await settled(cur);
    await act(async () => {
      await cur.ed.save();
    });
    expect(cur.ed.hasLiterals).toBe(false);
  });
});
