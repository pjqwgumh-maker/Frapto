// SPDX-License-Identifier: Apache-2.0
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { EditorStoreProvider } from './editorStore';
import { RoutesScreen } from './RoutesScreen';
import { mkRoute, renderRoutes, stubLayout } from './testkit';

let restore: () => void;
beforeEach(async () => {
  await i18n.changeLanguage('en');
  restore = stubLayout();
});
afterEach(() => restore());

/** Stands in for the connection gate: it swaps the screen for another one and back. */
function Gate() {
  const [out, setOut] = useState(false);
  return (
    <>
      <button onClick={() => setOut((o) => !o)}>toggle gate</button>
      {out ? <p>The token was refused</p> : <RoutesScreen />}
    </>
  );
}

describe('unsaved edits and the connection gate', () => {
  it('the draft is still there when the screen comes back', async () => {
    const h = renderRoutes(
      <EditorStoreProvider>
        <Gate />
      </EditorStoreProvider>,
      { routes: [mkRoute('main', ['a/1', 'b/2', 'c/3'])] },
    );
    await screen.findByRole('list', { name: /Tried in this order/ });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move a/1 one down' }));
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'toggle gate' }));
    expect(screen.getByText('The token was refused')).toBeInTheDocument();
    // The reconnect throws away everything cached.
    h.qc.clear();
    await user.click(screen.getByRole('button', { name: 'toggle gate' }));
    await screen.findByRole('list', { name: /Tried in this order/ });
    await waitFor(() => expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument());
    const items = screen
      .getAllByRole('listitem')
      .map((li) => li.getAttribute('data-sid'))
      .filter(Boolean)
      .slice(0, 3);
    expect(items).toEqual(['b/2', 'a/1', 'c/3']);
    expect(h.server.writes).toHaveLength(0);
  });
});
