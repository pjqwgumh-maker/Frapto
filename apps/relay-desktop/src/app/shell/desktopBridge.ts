// SPDX-License-Identifier: Apache-2.0
// UNVERIFIED: not built or run in the authoring environment. Written against
// the commands in src-tauri/src/lib.rs (`report_unsaved`, `relay_quit`) and the
// `frapto://quit-requested` event Rust emits.

/** What the page needs from the Tauri shell besides the connection details. */
export interface DesktopBridge {
  /** Tells Rust whether unsaved drafts exist, so tray "Quit" can ask first. */
  reportUnsaved(unsaved: boolean): Promise<void>;
  /** Rust asks the page to confirm a quit. Resolves to the unsubscribe function. */
  onQuitRequested(cb: () => void): Promise<() => void>;
  /** Stops an owned relay and exits the app. */
  quit(): Promise<void>;
  reload(): void;
}

export const QUIT_REQUESTED_EVENT = 'frapto://quit-requested';

export function tauriBridge(): DesktopBridge {
  return {
    async reportUnsaved(unsaved) {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('report_unsaved', { unsaved });
    },
    async onQuitRequested(cb) {
      const { listen } = await import('@tauri-apps/api/event');
      return listen(QUIT_REQUESTED_EVENT, () => cb());
    },
    async quit() {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('relay_quit');
    },
    reload() {
      window.location.reload();
    },
  };
}
