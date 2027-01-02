// SPDX-License-Identifier: Apache-2.0
// T13 left a question open: the entry's sentence is offered on a topic, and the 4a Gate (its parent) withdraws
// its own topic in an effect that runs AFTER the child's. If both used 'state', the entry's first sentence would
// be wiped before it was spoken. The entry has its own topic, so it is said whatever the Gate does around it.
import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  TOPICS,
  __setAnnouncerForTest,
  createAnnouncer,
  currentAnnouncer,
  useAnnounce,
} from '../../app/live/announcer';
import en from '../../i18n/en.json';
import { setLang } from '../gate/testkit';
import { WorkspaceGate } from './WorkspaceGate';
import { fakeWorkspaceApi } from './testkit.workspaceApi';

beforeEach(async () => {
  await setLang('en');
});

function Connected() {
  useAnnounce('state', 'Connected to Relay');
  return null;
}

describe('the entry beside the 4a Gate', () => {
  it('its own changes do not withdraw the connection sentence that is still waiting to be spoken', async () => {
    const timers: (() => void)[] = [];
    __setAnnouncerForTest(
      createAnnouncer({
        batchMs: 300,
        gapMs: 0,
        clearMs: 0,
        setTimer: (fn) => {
          timers.push(fn);
          return () => undefined;
        },
      }),
    );
    render(
      <>
        <Connected />
        <WorkspaceGate api={fakeWorkspaceApi()} onOpen={() => undefined} />
      </>,
    );
    // the entry goes from "checking" to "no folder yet" while the connection sentence waits for its batch
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    for (const fn of timers.splice(0)) fn();
    const said = currentAnnouncer().spoken();
    expect(said).toContain('Connected to Relay');
    expect(said).toContain(en['coding.gate.empty']);
  });
  it('the entry has a topic of its own, read right after the connection', () => {
    expect([...TOPICS]).toEqual([
      'state',
      'work',
      'turn',
      'compose',
      'approval',
      'mode',
      'undo',
      'list',
    ]);
  });
});
