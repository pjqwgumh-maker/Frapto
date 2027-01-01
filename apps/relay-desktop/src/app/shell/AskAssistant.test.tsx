// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { AskAssistant } from './AskAssistant';
import { AssistantEntryContext } from './assistantEntry';

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

describe('AskAssistant', () => {
  it('draws nothing where there is no assistant to open', () => {
    const { container } = render(
      <AskAssistant label="Ask" question="q" scope={{ kind: 'config' }} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('hands the fixed question and scope over on click, and nothing else', async () => {
    const open = vi.fn();
    render(
      <AssistantEntryContext.Provider value={open}>
        <AskAssistant label="Ask" question="Why?" scope={{ kind: 'log', id: 'r1' }} />
      </AssistantEntryContext.Provider>,
    );
    expect(open).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({ question: 'Why?', scope: { kind: 'log', id: 'r1' } });
  });
});
