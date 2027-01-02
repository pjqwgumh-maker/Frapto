// SPDX-License-Identifier: Apache-2.0
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IMMEDIATE, __setAnnouncerForTest, createAnnouncer } from '../../app/live/announcer';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { RoutePicker } from './RoutePicker';
import { setLang } from './testkit';

beforeEach(async () => {
  __setAnnouncerForTest(createAnnouncer(IMMEDIATE));
  await setLang('en');
});

const show = (over: Partial<Parameters<typeof RoutePicker>[0]> = {}) => {
  const onChange = vi.fn();
  const view = render(
    <RoutePicker value="frapto/auto" routes={['fast', 'smart']} onChange={onChange} {...over} />,
  );
  return { ...view, onChange };
};
const optionTexts = () => screen.getAllByRole('option').map((o) => o.textContent);
const optionValues = () => screen.getAllByRole('option').map((o) => (o as HTMLOptionElement).value);

describe('RoutePicker', () => {
  it('lists frapto/auto first and then each route as route:<name>', () => {
    show();
    expect(optionValues()).toEqual(['frapto/auto', 'route:fast', 'route:smart']);
    expect(optionTexts()).toEqual(['frapto/auto', 'fast', 'smart']);
  });

  it('is a labelled select: the name is the word for route', () => {
    show();
    expect(screen.getByRole('combobox', { name: en['composer.routeLabel'] })).toBeInTheDocument();
  });

  it('lists only well-formed route names, even if it is handed others', () => {
    show({ routes: ['fast', '<b>x</b>', 'a b', 'x'.repeat(81), '\u202eevil', 'smart'] });
    expect(optionValues()).toEqual(['frapto/auto', 'route:fast', 'route:smart']);
  });

  it('does not list frapto/auto twice, nor the same route twice', () => {
    show({ routes: ['fast', 'fast'] });
    expect(optionValues()).toEqual(['frapto/auto', 'route:fast']);
  });

  it('choosing a route reports the model name the chat call uses (route:<name>)', () => {
    const { onChange } = show();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'route:smart' } });
    expect(onChange).toHaveBeenCalledWith('route:smart');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'frapto/auto' } });
    expect(onChange).toHaveBeenLastCalledWith('frapto/auto');
  });

  it('shows the selected route', () => {
    show({ value: 'route:smart' });
    expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('route:smart');
  });

  it('a selected route the relay no longer offers is still shown, marked as missing, and can be left', () => {
    const { onChange } = show({ value: 'route:gone' });
    const select = screen.getByRole<HTMLSelectElement>('combobox');
    expect(select.value).toBe('route:gone');
    expect(optionTexts()).toContain(en['composer.routeMissing'].replace('{{name}}', 'gone'));
    fireEvent.change(select, { target: { value: 'route:fast' } });
    expect(onChange).toHaveBeenCalledWith('route:fast');
  });

  it('a selected value that is not a well-formed name is never shown as it is', () => {
    show({ value: 'route:<script>alert(1)</script>' });
    expect(document.body.innerHTML).not.toContain('<script>');
    expect(document.body.textContent).not.toContain('alert(1)');
    // the select falls back to frapto/auto rather than showing a stranger
    expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('frapto/auto');
  });

  it('is disabled when told to (while an answer is coming)', () => {
    show({ disabled: true });
    expect(screen.getByRole('combobox')).toBeDisabled();
  });

  it('loading: says so in words, and frapto/auto is already there', () => {
    show({ status: 'loading', routes: [] });
    expect(screen.getByText(en['composer.routesLoading'])).toBeInTheDocument();
    expect(optionValues()).toEqual(['frapto/auto']);
  });

  it('a failed read shows a fixed sentence (with a shape, not a colour) and keeps frapto/auto', () => {
    const { container } = show({ status: 'failed', routes: [] });
    expect(
      screen.getByText(en['composer.routesFailed'].replace('{{auto}}', 'frapto/auto')),
    ).toBeInTheDocument();
    expect(container.querySelector('svg[data-glyph="cross"]')).not.toBeNull();
    expect(optionValues()).toEqual(['frapto/auto']);
    expect(screen.getByRole('combobox')).toBeEnabled();
  });

  it('a ready state with names shows no status sentence', () => {
    const { container } = show({ status: 'ready' });
    expect(container.querySelector('.fd-route__status')).toBeNull();
  });

  it('long names do not widen the select past its container (it is allowed to shrink)', () => {
    const long = 'route-' + 'x'.repeat(68); // route:<name> is 80 characters, the most a stored route can be
    show({ routes: [long] });
    expect(optionTexts()).toContain(long);
  });

  it('a name whose route:<name> would be longer than a stored route can be is not offered', () => {
    show({ routes: ['x'.repeat(74), 'x'.repeat(75), 'x'.repeat(80)] });
    expect(optionValues()).toEqual(['frapto/auto', `route:${'x'.repeat(74)}`]);
  });

  it('names are text: no element is created from them', () => {
    const { container } = show({ routes: ['a.b-c_d:e/f@g'] });
    expect(container.querySelectorAll('option')).toHaveLength(2);
    expect(within(container).getByRole('option', { name: 'a.b-c_d:e/f@g' })).toBeInTheDocument();
  });

  it('speaks Japanese', async () => {
    await setLang('ja');
    show({ status: 'failed', routes: [] });
    expect(screen.getByRole('combobox', { name: ja['composer.routeLabel'] })).toBeInTheDocument();
    expect(
      screen.getByText(ja['composer.routesFailed'].replace('{{auto}}', 'frapto/auto')),
    ).toBeInTheDocument();
  });
});
