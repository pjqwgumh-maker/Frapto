// SPDX-License-Identifier: Apache-2.0
//
// For the tests of OTHER packages (the CLI's compose tests start the fake MCP server for real): the script of the fake
// server and the helpers that find and end the processes a test started. Reached as `@frapto/agent-core/mcp/testing`;
// nothing in the shipped program imports it (the bundle check would show it), and the main entry does not export it.
export { writeFakeServer } from './fakeServer.js';
export { killAllWith, processesWith, waitFor } from '../shell/testsupport.js';
