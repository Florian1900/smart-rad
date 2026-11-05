// @ts-check
import js from '@eslint/js';
import globals from 'globals';

const rules = {
  eqeqeq: ['error', 'always', {null: 'ignore'}],
  'prefer-const': 'error',
  'no-var': 'error',
  'no-implicit-globals': 'error',
  'no-unused-vars': ['error', {argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none'}],
};

export default [
  {ignores: ['node_modules/', 'data/', 'secrets/']},
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {ecmaVersion: 2024, sourceType: 'module', globals: globals.node},
    rules,
  },
  {
    files: ['src/public/**/*.js'],
    languageOptions: {globals: globals.browser},
  },
  {
    // Playwright führt Teile davon im Browser aus (waitForFunction).
    files: ['tests/browser/**/*.mjs'],
    languageOptions: {globals: {...globals.node, ...globals.browser}},
  },
];
