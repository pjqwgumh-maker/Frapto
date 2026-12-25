// SPDX-License-Identifier: Apache-2.0
//
// A scripted OpenAI-compatible upstream: the provider a real relay forwards
// to (an `openai-compat` provider whose base_url is `baseUrl`). It needs no
// key, answers a model list so the relay's model sync is content, and records
// every request (including the Authorization header the relay sent).

import { json, startScriptedServer } from './scriptedServer';
import type { RecordedRequest, ScriptedReply } from './scripted';

export interface FakeUpstream {
  /** "http://127.0.0.1:<port>/v1": the base_url of a relay provider. */
  baseUrl: string;
  requests: RecordedRequest[];
  /**
   * One reply is consumed per chat call; the last one repeats. A real relay
   * in front of it may spend several replies on ONE client call (it retries
   * and falls back by itself), so a single `{http_error 500}` followed by
   * `{text}` can be eaten by the relay and never reach the CLI. An upstream
   * cannot write the relay's own stream-error chunk, so `partial_error`
   * breaks the stream like `drop` and the relay reports the failure.
   */
  script(replies: ScriptedReply[]): void;
  /** Lets every stream held by `stallAfterChunks` carry on. */
  releaseStalled(): void;
  stop(): Promise<void>;
}

export async function startFakeUpstream(): Promise<FakeUpstream> {
  const server = await startScriptedServer({
    route: (req, res) => {
      if (req.method === 'GET' && req.path === '/v1/models') {
        json(res, 200, { object: 'list', data: [{ id: 'm', object: 'model', owned_by: 'fake' }] });
        return true;
      }
      return false;
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests: server.requests,
    script: server.script,
    releaseStalled: server.releaseStalled,
    stop: server.stop,
  };
}
