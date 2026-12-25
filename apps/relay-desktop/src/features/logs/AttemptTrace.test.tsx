// SPDX-License-Identifier: Apache-2.0
import type { Schemas } from '@frapto/api-client';
import { render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { AttemptTrace } from './AttemptTrace';

type Attempt = Schemas['Attempt'];
const a = (seq: number, target: string, over: Partial<Attempt> = {}): Attempt => ({
  seq,
  target,
  key_name: `key-${seq}`,
  duration_ms: 100 * seq,
  ...over,
});

const css = readFileSync(join(import.meta.dirname, 'logs.css'), 'utf8');

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

describe('AttemptTrace', () => {
  it('lists attempts in seq order with class labels, not colors only', () => {
    render(
      <AttemptTrace
        attempts={[
          a(2, 'good/m'),
          a(1, 'bad/m', { class: 'rate_limited' }),
          a(3, 'last/m', { class: 'timeout' }),
        ]}
      />,
    );
    const items = screen.getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-target'))).toEqual([
      'bad/m',
      'good/m',
      'last/m',
    ]);
    expect(items[0]).toHaveTextContent('Rate limited');
    expect(items[2]).toHaveTextContent('Timed out');
    // a failure has a cross shape; a served attempt a solid lamp and the word
    expect(items[0]?.querySelector('[data-shape="cross"]')).not.toBeNull();
    expect(items[1]?.querySelector('[data-shape="solid"]')).not.toBeNull();
    expect(items[1]).toHaveTextContent('Served');
  });

  it('highlights the final successful attempt', () => {
    render(<AttemptTrace attempts={[a(1, 'bad/m', { class: 'auth' }), a(2, 'good/m')]} />);
    const final = screen.getAllByRole('listitem').filter((li) => li.dataset.final === 'true');
    expect(final.map((li) => li.dataset.target)).toEqual(['good/m']);
  });

  it('highlights nothing when every attempt failed, and says how it ended', () => {
    render(
      <AttemptTrace
        attempts={[a(1, 'x/m', { class: 'server' }), a(2, 'y/m', { class: 'rate_limited' })]}
      />,
    );
    expect(document.querySelector('[data-final="true"]')).toBeNull();
    expect(screen.getByText('No target served this request.')).toBeInTheDocument();
  });

  it('a skipped target (key_disabled) is not drawn as a failure', () => {
    render(<AttemptTrace attempts={[a(1, 'x/m', { class: 'key_disabled' }), a(2, 'y/m')]} />);
    const first = screen.getAllByRole('listitem')[0];
    expect(first).toHaveTextContent('Key turned off');
    expect(first?.querySelector('[data-shape="cross"]')).toBeNull();
  });

  it('an unknown class shows as other, with the raw name as plain text', () => {
    render(<AttemptTrace attempts={[a(1, 'x/m', { class: '<img src=x onerror=alert(1)>' })]} />);
    expect(screen.getByText('Other reason')).toBeInTheDocument();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });

  it('a canceled request is not shown as served, whatever its last attempt says', () => {
    render(
      <AttemptTrace attempts={[a(1, 'x/m')]} outcome={{ status: 499, class: 'client_canceled' }} />,
    );
    const li = screen.getAllByRole('listitem')[0];
    expect(li).toHaveTextContent('Client canceled');
    expect(li).not.toHaveTextContent('Served');
    expect(li?.dataset.final).toBeUndefined();
    expect(screen.getByText('No target served this request.')).toBeInTheDocument();
  });

  it('says so when nothing was tried', () => {
    render(<AttemptTrace attempts={[]} />);
    expect(screen.getByText('No target was tried.')).toBeInTheDocument();
  });

  it('long target names wrap', () => {
    const long = `provider-${'x'.repeat(120)}/model-${'y'.repeat(80)}`;
    render(<AttemptTrace attempts={[a(1, long)]} />);
    expect(screen.getByText(long)).toBeInTheDocument();
    expect(css).toMatch(/\.trace__target[^{]*\{[^}]*overflow-wrap:\s*anywhere/);
  });
});
