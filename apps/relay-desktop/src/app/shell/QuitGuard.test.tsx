// SPDX-License-Identifier: Apache-2.0
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configDraftIsDirty,
  ConfigStoreProvider,
  useConfigDraft,
} from '../../features/config/configStore';
import { EditorStoreProvider, fresh, useEditorState } from '../../features/routes/editorStore';
import i18n from '../../i18n';
import type { DesktopBridge } from './desktopBridge';
import { QuitGuardView, useUnsavedWork } from './QuitGuard';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

function fakeBridge() {
  let quitCb: (() => void) | undefined;
  const bridge: DesktopBridge = {
    reportUnsaved: vi.fn().mockResolvedValue(undefined),
    ackQuit: vi.fn().mockResolvedValue(undefined),
    onQuitRequested: vi.fn((cb: () => void) => {
      quitCb = cb;
      return Promise.resolve(() => {
        quitCb = undefined;
      });
    }),
    quit: vi.fn().mockResolvedValue(undefined),
    reload: vi.fn(),
  };
  return { bridge, fire: () => act(() => quitCb?.()) };
}

describe('QuitGuardView', () => {
  it('reports the unsaved state to Rust whenever it changes', async () => {
    const { bridge } = fakeBridge();
    const { rerender } = render(<QuitGuardView unsaved={false} bridge={bridge} />);
    await waitFor(() => expect(bridge.reportUnsaved).toHaveBeenLastCalledWith(false));
    rerender(<QuitGuardView unsaved bridge={bridge} />);
    await waitFor(() => expect(bridge.reportUnsaved).toHaveBeenLastCalledWith(true));
  });

  it('quit request with unsaved work answers unsaved and asks; keep editing does not quit', async () => {
    const { bridge, fire } = fakeBridge();
    render(<QuitGuardView unsaved bridge={bridge} />);
    await waitFor(() => expect(bridge.onQuitRequested).toHaveBeenCalled());
    fire();
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(bridge.ackQuit).toHaveBeenCalledWith(true);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(bridge.quit).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('confirming discards and quits', async () => {
    const { bridge, fire } = fakeBridge();
    render(<QuitGuardView unsaved bridge={bridge} />);
    await waitFor(() => expect(bridge.onQuitRequested).toHaveBeenCalled());
    fire();
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Discard and quit' }));
    expect(bridge.quit).toHaveBeenCalledTimes(1);
  });

  it('a failed quit keeps the dialog and says so', async () => {
    const { bridge, fire } = fakeBridge();
    bridge.quit = vi.fn().mockRejectedValue(new Error('x'));
    render(<QuitGuardView unsaved bridge={bridge} />);
    await waitFor(() => expect(bridge.onQuitRequested).toHaveBeenCalled());
    fire();
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Discard and quit' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('quit request with nothing unsaved answers clean (Rust quits) without a dialog', async () => {
    const { bridge, fire } = fakeBridge();
    render(<QuitGuardView unsaved={false} bridge={bridge} />);
    await waitFor(() => expect(bridge.onQuitRequested).toHaveBeenCalled());
    fire();
    await waitFor(() => expect(bridge.ackQuit).toHaveBeenCalledWith(false));
    expect(bridge.quit).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('retries a failed unsaved report so Rust does not keep a stale value', async () => {
    vi.useFakeTimers();
    try {
      const { bridge } = fakeBridge();
      bridge.reportUnsaved = vi
        .fn()
        .mockRejectedValueOnce(new Error('x'))
        .mockResolvedValue(undefined);
      render(<QuitGuardView unsaved bridge={bridge} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });
      expect(bridge.reportUnsaved).toHaveBeenCalledTimes(2);
      expect(bridge.reportUnsaved).toHaveBeenLastCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['F5', { key: 'F5' }],
    ['Ctrl+R', { key: 'r', ctrlKey: true }],
    ['Cmd+R', { key: 'R', metaKey: true }],
    ['Ctrl+Shift+R', { key: 'R', ctrlKey: true, shiftKey: true }],
  ])('%s with unsaved work is held back and asks; confirming reloads', async (_n, init) => {
    const { bridge } = fakeBridge();
    render(<QuitGuardView unsaved bridge={bridge} />);
    const ev = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
    act(() => {
      document.dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(bridge.reload).not.toHaveBeenCalled();
    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'Discard and reload' }));
    expect(bridge.reload).toHaveBeenCalledTimes(1);
  });

  it('reload keys pass through when nothing is unsaved', () => {
    const { bridge } = fakeBridge();
    render(<QuitGuardView unsaved={false} bridge={bridge} />);
    const ev = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });
    document.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  });

  it('other keys are never touched', () => {
    const { bridge } = fakeBridge();
    render(<QuitGuardView unsaved bridge={bridge} />);
    const ev = new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true });
    document.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  });
});

describe('useUnsavedWork', () => {
  function Probe({ onValue }: { onValue: (v: boolean) => void }) {
    const unsaved = useUnsavedWork();
    const [, setRoute] = useEditorState();
    const [, setCfg] = useConfigDraft();
    useEffect(() => {
      onValue(unsaved);
    });
    return (
      <>
        <button
          onClick={() => setRoute({ ...fresh('main'), pin: { route: {} as never, etag: 'e' } })}
        >
          route
        </button>
        <button
          onClick={() =>
            setCfg((d) => ({
              ...d,
              base: { text: 'a', etag: 'e' } as never,
              mode: 'toml',
              toml: 'b',
            }))
          }
        >
          config
        </button>
      </>
    );
  }

  it('is false at rest and true while a route draft is held', async () => {
    const seen: boolean[] = [];
    render(
      <EditorStoreProvider>
        <ConfigStoreProvider>
          <Probe onValue={(v) => seen.push(v)} />
        </ConfigStoreProvider>
      </EditorStoreProvider>,
    );
    expect(seen.at(-1)).toBe(false);
    await userEvent.setup().click(screen.getByRole('button', { name: 'route' }));
    expect(seen.at(-1)).toBe(true);
  });

  it('is true while the settings text differs from the saved one', async () => {
    const seen: boolean[] = [];
    render(
      <EditorStoreProvider>
        <ConfigStoreProvider>
          <Probe onValue={(v) => seen.push(v)} />
        </ConfigStoreProvider>
      </EditorStoreProvider>,
    );
    await userEvent.setup().click(screen.getByRole('button', { name: 'config' }));
    expect(seen.at(-1)).toBe(true);
    expect(configDraftIsDirty).toBeTypeOf('function');
  });
});
