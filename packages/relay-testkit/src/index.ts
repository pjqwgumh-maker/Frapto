// SPDX-License-Identifier: Apache-2.0
export { startFakeRelay, type FakeRelay } from './fakeRelay';
export { startFakeUpstream, type FakeUpstream } from './fakeUpstream';
export type { RecordedRequest, ScriptedReply } from './scripted';
export {
  buildRelay,
  freePort,
  startRealRelay,
  upstreamRelayConfig,
  type RunningRelay,
} from './realRelay';
export { makeTempDir, reapStaleTempDirs } from './tempdirs';
