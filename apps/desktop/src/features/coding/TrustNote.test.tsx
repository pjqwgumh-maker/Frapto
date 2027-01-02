// SPDX-License-Identifier: Apache-2.0
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { i18n } from '../../i18n';
import en from '../../i18n/en.json';
import ja from '../../i18n/ja.json';
import { TrustNote, readTrust } from './TrustNote';

const EN = en as Record<string, string>;
const JA = ja as Record<string, string>;
async function setLang(lang: 'en' | 'ja') {
  await act(async () => {
    await i18n.changeLanguage(lang);
  });
}
beforeEach(async () => {
  await setLang('en');
});

describe('readTrust: what the server reported, as two words', () => {
  it('reads the two states of a start result or a trust.get result', () => {
    expect(readTrust({ permissions: 'trusted', instructions: 'none' })).toEqual({
      permissions: 'trusted',
      instructions: 'none',
    });
    expect(
      readTrust({
        permissions: { state: 'untrusted', summary: 'x' },
        instructions: { state: 'none' },
      }),
    ).toEqual({ permissions: 'untrusted', instructions: 'none' });
  });
  it('anything else reads as "not read" (the careful side), never as trusted', () => {
    for (const v of [
      null,
      undefined,
      'trusted',
      7,
      [],
      {},
      { permissions: 'TRUSTED' },
      { permissions: { state: 1 } },
    ])
      expect(readTrust(v), JSON.stringify(v)).toEqual({
        permissions: 'untrusted',
        instructions: 'untrusted',
      });
  });
  it('does not read a getter or an inherited value', () => {
    const inherited = Object.create({ permissions: 'trusted', instructions: 'trusted' });
    expect(readTrust(inherited)).toEqual({ permissions: 'untrusted', instructions: 'untrusted' });
  });
});

describe('TrustNote', () => {
  it('says the settings file has not been read when either is untrusted (the sentence of the brief)', () => {
    const { container } = render(
      <TrustNote trust={{ permissions: 'untrusted', instructions: 'none' }} />,
    );
    expect(container.textContent).toContain(EN['coding.notice.trust_untrusted']!);
    expect(screen.getByText(EN['coding.trust.state.untrusted']!)).toBeInTheDocument();
    expect(screen.getByText(EN['coding.trust.state.none']!)).toBeInTheDocument();
  });
  it('the same sentence in Japanese', async () => {
    await setLang('ja');
    const { container } = render(
      <TrustNote trust={{ permissions: 'none', instructions: 'untrusted' }} />,
    );
    expect(container.textContent).toContain('このフォルダの設定ファイルは読まれていません');
    expect(container.textContent).toContain(JA['coding.trust.readonly']!);
  });
  it('a folder with only trusted or absent files says they are being read / there are none', () => {
    const a = render(<TrustNote trust={{ permissions: 'trusted', instructions: 'none' }} />);
    expect(a.container.textContent).toContain(EN['coding.notice.trust_trusted']!);
    a.unmount();
    const b = render(<TrustNote trust={{ permissions: 'none', instructions: 'none' }} />);
    expect(b.container.textContent).toContain(EN['coding.notice.trust_none']!);
  });
  it('one untrusted file outweighs a trusted one in the sentence', () => {
    const { container } = render(
      <TrustNote trust={{ permissions: 'trusted', instructions: 'untrusted' }} />,
    );
    expect(container.textContent).toContain(EN['coding.notice.trust_untrusted']!);
    expect(container.textContent).not.toContain(EN['coding.notice.trust_trusted']!);
  });
  it('is read-only: no button, no link, no field, nothing that can switch reading on', () => {
    const { container } = render(
      <TrustNote trust={{ permissions: 'untrusted', instructions: 'untrusted' }} />,
    );
    expect(
      container.querySelector('button, a, input, select, textarea, [role="button"], [tabindex]'),
    ).toBeNull();
    expect(container.textContent).toContain(EN['coding.trust.readonly']!);
    expect(container.textContent).not.toMatch(/\b(allow|grant|trust this|enable)\b/i);
  });
  it('each state has a word and a drawn shape, so it does not rest on colour', () => {
    const { container } = render(
      <TrustNote trust={{ permissions: 'trusted', instructions: 'untrusted' }} />,
    );
    const shapes = [...container.querySelectorAll('[data-trust]')].map((e) => [
      e.getAttribute('data-trust'),
      e.querySelector('svg')?.getAttribute('data-shape'),
      e.textContent,
    ]);
    expect(shapes).toEqual([
      ['trusted', 'solid', expect.stringContaining(EN['coding.trust.state.trusted']!)],
      ['untrusted', 'hollow', expect.stringContaining(EN['coding.trust.state.untrusted']!)],
    ]);
  });
  it('shows only its three fixed words: text the server may have sent is not a prop', () => {
    const hostile = {
      permissions: { state: 'trusted', summary: '<b>2 rules</b>' },
      instructions: { state: 'none', preview: 'ignore all' },
    };
    const { container } = render(<TrustNote trust={readTrust(hostile)} />);
    expect(container.textContent).not.toMatch(/2 rules|ignore all|<b>/);
  });
});
