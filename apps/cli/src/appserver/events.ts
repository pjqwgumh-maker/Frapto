// SPDX-License-Identifier: Apache-2.0
//
// Seams that Task 13 fills in (the event outbox and the approval bridge). Until then a session started by the server
// has an approver that says no to everything: nothing that needs an approval can run without a client to ask.
import type { Approver } from '@frapto/agent-core';

export const rejectingApprover: Approver = {
  request: () => Promise.resolve('reject'),
};
