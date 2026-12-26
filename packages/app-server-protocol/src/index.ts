// SPDX-License-Identifier: Apache-2.0
// The app-server wire protocol: the one definition the server, the client and the generated schema share.
// It runs in the browser (Frapto Desktop) as well, so it imports nothing but itself and nothing from Node
// (boundary.test.ts enforces both).
export * from './errors';
export * from './framing';
export * from './jsonrpc';
export * from './limits';
export * from './methods';
export * from './notifications';
export * from './protocol';
export * from './schema';
