// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ConnectionContext, type ConnectionApi } from '../../app/connection/useConnectionState';
import { EditorStoreProvider } from './editorStore';
import { SimulateSlot } from './SimulateSlot';

const conn = { state: { kind: 'checking' }, client: null } as unknown as ConnectionApi;

describe('SimulateSlot (state only, Task 10)', () => {
  it('draws no control yet and reports an idle state', () => {
    const { container } = render(
      <ConnectionContext.Provider value={conn}>
        <EditorStoreProvider>
          <SimulateSlot name="fast" />
        </EditorStoreProvider>
      </ConnectionContext.Provider>,
    );
    const slot = container.querySelector('[data-slot="simulate"]');
    expect(slot).toHaveAttribute('data-sim-state', 'idle');
    expect(screen.queryByRole('button')).toBeNull();
    expect(slot?.textContent).toBe('');
  });
});
