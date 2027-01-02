// SPDX-License-Identifier: Apache-2.0
import { builtinModules } from 'node:module';
import tseslint from 'typescript-eslint';

// i18n floor: user-visible text must go through t(). JSX text and the common
// text-bearing attributes may not be string literals. Test files are exempt.
const hardcodedText = [
  {
    selector: 'JSXElement > JSXText[value=/\\S/]',
    message: 'Hardcoded UI text. Use t() with a features/<screen>.<key> key.',
  },
  {
    selector:
      'JSXAttribute[name.name=/^(aria-label|title|placeholder|alt|aria-description)$/] > Literal',
    message: 'Hardcoded UI text in an attribute. Use t().',
  },
  {
    selector:
      'JSXAttribute[name.name=/^(aria-label|title|placeholder|alt|aria-description)$/] > JSXExpressionContainer > :matches(Literal[value=/\\S/], TemplateLiteral)',
    message: 'Hardcoded UI text in an attribute expression. Use t().',
  },
  {
    selector:
      'JSXElement > JSXExpressionContainer > :matches(Literal[value=/\\S/], TemplateLiteral)',
    message: 'Hardcoded UI text in a JSX child expression. Use t().',
  },
];

// The assistant reads the relay and talks to a model; it must never write. It gets only the
// `AssistantPort` of port.ts (reads + chat), never the whole client, and no writer's name may
// appear in its code. Tests are exempt (they name the writers to check they are absent).
const WRITERS =
  'putConfig|putConfigToml|validateConfig|diffConfig|createProvider|putProvider|deleteProvider|testProvider|createKey|deleteKey|testKey|enableKey|disableKey|createRoute|putRoute|deleteRoute';
const writerMessage =
  'The assistant never writes to the relay: a writer method is not allowed here (use AssistantPort).';
const assistantNoWrite = [
  ...hardcodedText,
  { selector: `Identifier[name=/^(${WRITERS})$/]`, message: writerMessage },
  { selector: `Literal[value=/^(${WRITERS})$/]`, message: writerMessage },
  { selector: `TemplateElement[value.cooked=/^(${WRITERS})$/]`, message: writerMessage },
];

// The Desktop WebView runs in a browser engine: no Node module and no Node-only entry of the shared
// packages may reach it. Their `/browser` entries are the only way in. Tests, vite config and e2e
// support run in Node and are exempt (they sit outside src/ or are *.test.*).
const webviewNoNode = {
  paths: [
    {
      name: '@frapto/relay-client',
      message:
        'The Node entry of @frapto/relay-client cannot run in the WebView. Import @frapto/relay-client/browser.',
    },
    {
      name: '@frapto/agent-core',
      message:
        'The Node entry of @frapto/agent-core cannot run in the WebView. Import @frapto/agent-core/browser.',
    },
  ],
  patterns: [
    { group: ['node:*'], message: 'The WebView has no Node modules (node:*).' },
    {
      group: ['@frapto/agent-core/shell', '@frapto/agent-core/shell/*'],
      message:
        'agent-core shell internals (process marks, sweeping) are Node code, not for the WebView.',
    },
    {
      group: ['@frapto/app-server-client/*'],
      message:
        'Only the main entry of @frapto/app-server-client is browser-safe; its sub-paths (/node) are not.',
    },
  ],
};
// The same Node modules without the prefix (`fs`, `http`, `crypto`, `child_process`, `buffer`, `fs/promises`...).
const bareBuiltins = builtinModules
  .filter((m) => !m.startsWith('_'))
  .map((name) => ({ name, message: `The WebView has no Node modules ("${name}").` }));
webviewNoNode.paths.push(...bareBuiltins);
// Node globals do not exist in a WebView either: using one is a crash, or a polyfill by accident.
const nodeGlobals = ['process', 'Buffer', 'require', '__dirname', '__filename', 'global'];
const webviewNoNodeGlobals = nodeGlobals.map((name) => ({
  name,
  message: `"${name}" is a Node global; the WebView has none.`,
}));
const webviewNoNodeProperties = ['process', 'Buffer', 'require'].map((property) => ({
  object: 'globalThis',
  property,
  message: `globalThis.${property} is a Node global; the WebView has none.`,
}));

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/dist-e2e/**',
      '**/generated/**',
      '**/src-tauri/target/**',
      '**/src-tauri/resources/**',
      '**/e2e/__shots__/**',
      '**/test-results/**',
      '**/playwright-report/**',
      'relay/**',
      '.superpowers/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,mjs,js}'],
    rules: {
      'no-restricted-syntax': ['error', ...hardcodedText],
    },
  },
  {
    files: ['apps/relay-desktop/src/features/assistant/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}', '**/testkit.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...assistantNoWrite],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@frapto/api-client',
              importNames: ['AdminClient', 'createAdminClient'],
              message: 'Use AssistantPort from features/assistant/port.ts, not the whole client.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/relay-desktop/src/features/assistant/port.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    files: ['apps/desktop/src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', webviewNoNode],
      'no-restricted-globals': ['error', ...webviewNoNodeGlobals],
      'no-restricted-properties': ['error', ...webviewNoNodeProperties],
    },
  },
  {
    files: ['**/*.test.{ts,tsx}', '**/e2e/**', '**/gallery/**'],
    rules: { 'no-restricted-syntax': 'off' },
  },
);
