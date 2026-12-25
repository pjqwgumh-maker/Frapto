// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../i18n';
import { AppErrorBoundary, RouteErrorScreen } from './CrashScreen';

const SECRET = 'tok-SECRET-0123456789';
function Boom(): never {
  throw new Error(`state dump ${SECRET}`);
}

let reload: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  await i18n.changeLanguage('en');
  reload = vi.fn();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...window.location, reload },
  });
});
afterEach(() => vi.restoreAllMocks());

describe('AppErrorBoundary', () => {
  it('shows a fixed message and a reload button, never the error text', async () => {
    render(
      <AppErrorBoundary>
        <Boom />
      </AppErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong in this window');
    expect(document.body.textContent).not.toContain(SECRET);
    expect(document.body.textContent).not.toContain('state dump');
    expect(document.body.textContent).not.toMatch(/\bat \w+.*\(/); // no stack frame
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('is translated', async () => {
    await i18n.changeLanguage('ja');
    render(
      <AppErrorBoundary>
        <Boom />
      </AppErrorBoundary>,
    );
    expect(screen.getByRole('button', { name: '再読み込み' })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(SECRET);
  });

  it('renders its children when nothing throws', () => {
    render(<AppErrorBoundary>fine</AppErrorBoundary>);
    expect(screen.getByText('fine')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('RouteErrorScreen', () => {
  it('replaces the router default page with the same fixed message', async () => {
    const router = createMemoryRouter([
      { path: '/', element: <Boom />, errorElement: <RouteErrorScreen /> },
    ]);
    render(<RouterProvider router={router} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong in this window');
    expect(document.body.textContent).not.toContain('Unexpected Application Error');
    expect(document.body.textContent).not.toContain(SECRET);
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalled();
  });
});
