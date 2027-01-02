// SPDX-License-Identifier: Apache-2.0
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import ledgerCss from './ledger.css?raw';
import { Cord } from './Cord';
import { Entry } from './Entry';
import { declarations, parseCss } from './testkit';

const rules = parseCss(ledgerCss);

function both() {
  return render(
    <>
      <Entry role="user" speaker="You" time="10:42">
        <p>Summarise the diff.</p>
      </Entry>
      <Entry
        role="answer"
        speaker="Answer"
        time="10:43"
        cord={<Cord state="complete" label="Complete" />}
        foot={<p data-testid="foot">route line</p>}
      >
        <p>Three changes.</p>
      </Entry>
    </>,
  );
}

describe('Entry', () => {
  it('Entry puts the answer text in operator ink and the user text in bakelite', () => {
    const colour = (selector: string) =>
      declarations(rules, selector).find((d) => d.prop === 'color')?.value;
    expect(colour(".fd-entry[data-role='answer'] > .fd-entry__col > .fd-entry__body")).toBe(
      'var(--operator)',
    );
    expect(colour(".fd-entry[data-role='user'] > .fd-entry__col > .fd-entry__body")).toBe(
      'var(--bakelite)',
    );
    const { container } = both();
    const [user, answer] = [...container.querySelectorAll<HTMLElement>('.fd-entry')];
    expect(user!.dataset['role']).toBe('user');
    expect(answer!.dataset['role']).toBe('answer');
    expect(within(answer!).getByText('Three changes.').closest('.fd-entry__body')).not.toBeNull();
  });

  it('Operator ink is used for nothing but the body of an answer', () => {
    const users = parseCss(ledgerCss).filter((r) =>
      r.decls.some((d) => d.value.includes('--operator')),
    );
    expect(users.map((r) => r.selector)).toEqual([
      ".fd-entry[data-role='answer'] > .fd-entry__col > .fd-entry__body",
    ]);
    // ... and so the stamp and the notes under an answer, which are the app's words, sit outside that body.
    both();
    const answer = screen.getByRole('article', { name: 'Answer' });
    const foot = within(answer).getByTestId('foot');
    expect(answer.querySelector('.fd-entry__body')!.contains(foot)).toBe(false);
    expect(answer.querySelector('.fd-entry__col')!.contains(foot)).toBe(true);
  });

  it('Entry gives user and answer the same left edge class', () => {
    const { container } = both();
    const [user, answer] = [...container.querySelectorAll<HTMLElement>('.fd-entry')];
    // The same frame for both: the classes of the entry, its margin, its column and its body.
    const frame = (e: HTMLElement) =>
      ['', '.fd-entry__margin', '.fd-entry__col', '.fd-entry__body'].map((s) =>
        s ? e.querySelector(s)?.className : e.className,
      );
    expect(frame(user!)).toEqual(frame(answer!));
    expect(frame(user!).every((c) => typeof c === 'string' && c.length > 0)).toBe(true);
    // And nothing inline that could push one of them aside.
    for (const e of [user!, answer!, ...container.querySelectorAll('.fd-entry *')]) {
      expect(e.getAttribute('style')).toBeNull();
    }
  });

  it('nothing in the stylesheet treats the two roles differently except the ink colour', () => {
    const byRole = rules.filter((r) => r.selector.includes('data-role'));
    expect(byRole.length).toBeGreaterThanOrEqual(2);
    for (const r of byRole) {
      expect(
        r.decls.map((d) => d.prop),
        r.selector,
      ).toEqual(['color']);
    }
  });

  it('is an article named by its speaker, with the time and the cord in the margin', () => {
    both();
    const answer = screen.getByRole('article', { name: 'Answer' });
    const margin = answer.querySelector('.fd-entry__margin')!;
    expect(within(margin as HTMLElement).getByText('10:43')).toBeInTheDocument();
    expect(within(margin as HTMLElement).getByText('Complete')).toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'You' })).toBeInTheDocument();
  });

  it('a user entry has no cord unless one is given', () => {
    const { container } = render(
      <Entry role="user" speaker="You" time="10:42">
        <p>hi</p>
      </Entry>,
    );
    expect(container.querySelector('.fd-cord')).toBeNull();
  });

  it('two entries get two different accessible names even with the same speaker word', () => {
    const { container } = render(
      <>
        <Entry role="user" speaker="You" time="10:42">
          <p>a</p>
        </Entry>
        <Entry role="user" speaker="You" time="10:44">
          <p>b</p>
        </Entry>
      </>,
    );
    const ids = [...container.querySelectorAll('.fd-entry__speaker')].map((e) => e.id);
    expect(new Set(ids).size).toBe(2);
    for (const a of container.querySelectorAll('.fd-entry')) {
      expect(a.getAttribute('aria-labelledby')).toBe(a.querySelector('.fd-entry__speaker')!.id);
    }
  });
});
