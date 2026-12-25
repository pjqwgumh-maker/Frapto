// SPDX-License-Identifier: Apache-2.0
export { startFakeRelay, type FakeRelay } from './fakeRelay';
export { startFakeUpstream, type FakeUpstream } from './fakeUpstream';
export { relayError } from './scripted';
export type { RecordedRequest, RelayOnly, ScriptedReply, StreamOptions } from './scripted';
export {
  buildRelay,
  freePort,
  startRealRelay,
  upstreamRelayConfig,
  type RunningRelay,
} from './realRelay';
export { makeTempDir, reapStaleTempDirs } from './tempdirs';
