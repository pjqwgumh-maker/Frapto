// SPDX-License-Identifier: Apache-2.0
// A preload (`node --import <this>` or NODE_OPTIONS) that counts WebAssembly compilations and instantiations made by
// user-land code (not by Node itself: its HTTP client, undici, compiles a wasm parser) and writes the count to the file
// named by WASM_SPY_OUT when the process ends. Ink's layout engine (yoga) is a wasm module started from the bundle, so
// a count of 0 for `frapto -p` proves that Ink was not initialised; the TUI under a terminal must give more than 0.
import { writeFileSync } from 'node:fs';

let calls = 0;
const here = import.meta.url;

/** True when the code that called the spy's wrapper is not Node's own. */
function fromUserland() {
  const frames = new Error().stack.split('\n').slice(1);
  const caller = frames.find((f) => !f.includes(here) && !f.includes('fromUserland'));
  return caller !== undefined && !caller.includes('node:internal');
}

for (const name of ['instantiate', 'compile', 'instantiateStreaming', 'compileStreaming']) {
  const original = WebAssembly[name];
  if (typeof original !== 'function') continue;
  WebAssembly[name] = function (...args) {
    if (fromUserland()) calls++;
    return original.apply(this, args);
  };
}
const OriginalModule = WebAssembly.Module;
WebAssembly.Module = new Proxy(OriginalModule, {
  construct(target, args, newTarget) {
    if (fromUserland()) calls++;
    return Reflect.construct(target, args, newTarget);
  },
});
process.on('exit', () => {
  const out = process.env.WASM_SPY_OUT;
  if (out) writeFileSync(out, String(calls));
});
