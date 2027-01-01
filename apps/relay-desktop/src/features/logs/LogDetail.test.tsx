// SPDX-License-Identifier: Apache-2.0
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantEntryContext } from '../../app/shell/assistantEntry';
import i18n from '../../i18n';
import en from '../../i18n/en.json';
import { LogDetail } from './LogDetail';
import { log, renderLogs } from './testkit';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

const failed = log('r7', {
  status: 502,
  class: 'upstream_error',
  attempts: [{ seq: 1, target: 'groq/llama', key_name: 'groq', duration_ms: 30 }],
});
const fellBack = log('r8', {
  attempts: [
    { seq: 1, target: 'groq/llama', key_name: 'groq', duration_ms: 30, class: 'rate_limited' },
    { seq: 2, target: 'cf/llama', key_name: 'cf', duration_ms: 90 },
  ],
});

function withAssistant(open: (r: unknown) => void, ui: ReactNode) {
  return <AssistantEntryContext.Provider value={open}>{ui}</AssistantEntryContext.Provider>;
}

describe('LogDetail: ask the assistant about this request', () => {
  it('a failed request offers to explain the failure, scoped to that request', async () => {
    const open = vi.fn();
    renderLogs(withAssistant(open, <LogDetail id="r7" onClose={() => undefined} />), {
      one: failed,
    });
    const b = await screen.findByRole('button', { name: en['assistant.entry.log.failed'] });
    expect(open).not.toHaveBeenCalled();
    await userEvent.click(b);
    expect(open).toHaveBeenCalledWith({
      question: en['assistant.entry.log.questionFailed'],
      scope: { kind: 'log', id: 'r7' },
    });
  });

  it('a request that fell back offers the "why another target" question', async () => {
    const open = vi.fn();
    renderLogs(withAssistant(open, <LogDetail id="r8" onClose={() => undefined} />), {
      one: fellBack,
    });
    await userEvent.click(
      await screen.findByRole('button', { name: en['assistant.entry.log.fallback'] }),
    );
    expect(open).toHaveBeenCalledWith({
      question: en['assistant.entry.log.questionFallback'],
      scope: { kind: 'log', id: 'r8' },
    });
  });

  it('a request that just worked has no such button', async () => {
    renderLogs(withAssistant(vi.fn(), <LogDetail id="r1" onClose={() => undefined} />), {
      one: log('r1'),
    });
    await screen.findByText(en['logs.detail.kind.ok']);
    expect(screen.queryByRole('button', { name: /assistant/i })).toBeNull();
  });

  it('is not drawn without an assistant, and the close button stays the first action', async () => {
    renderLogs(<LogDetail id="r7" onClose={() => undefined} />, { one: failed });
    await screen.findByText('Failed with status 502');
    expect(screen.queryByRole('button', { name: en['assistant.entry.log.failed'] })).toBeNull();
    expect(screen.getByRole('button', { name: 'Back to the list' })).toBeInTheDocument();
  });

  it('is in Japanese too', async () => {
    await i18n.changeLanguage('ja');
    renderLogs(withAssistant(vi.fn(), <LogDetail id="r7" onClose={() => undefined} />), {
      one: failed,
    });
    expect(await screen.findByRole('button', { name: 'この失敗を説明してもらう' })).toBeVisible();
  });
});
