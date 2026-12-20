// SPDX-License-Identifier: Apache-2.0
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
];

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/generated/**',
      '**/src-tauri/target/**',
      '**/e2e/__shots__/**',
      '**/test-results/**',
      'relay/**',
      '.superpowers/**',
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error', ...hardcodedText],
    },
  },
  {
    files: ['**/*.test.{ts,tsx}', '**/e2e/**', '**/gallery/**'],
    rules: { 'no-restricted-syntax': 'off' },
  },
);
