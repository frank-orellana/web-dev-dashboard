import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import pluginVue from 'eslint-plugin-vue';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Files that Node runs as TypeScript, with no build step: the server, the tests and the scripts around them.
// Node only removes the type annotations, so syntax that needs a transform does not work in them.
const nodeTypeScript = ['server/**/*.ts', 'test/**/*.ts', 'e2e/**/*.ts', '*.config.ts'];

export default defineConfig([
  globalIgnores(['dist/', 'lib/', 'node_modules/', 'playwright-report/', 'test-results/']),

  js.configs.recommended,
  tseslint.configs.recommended,
  // Vue's "essential" rules find errors; they do not set a formatting style.
  pluginVue.configs['flat/essential'],

  {
    files: ['**/*.vue'],
    languageOptions: { parserOptions: { parser: tseslint.parser } },
  },
  { files: ['src/**/*.{ts,vue}'], languageOptions: { globals: globals.browser } },
  {
    files: [...nodeTypeScript, 'scripts/**/*.mjs', 'eslint.config.js'],
    languageOptions: { globals: globals.node },
  },

  {
    rules: {
      // AGENTS.md: use `import type` for imports that are only types.
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'separate-type-imports' }],
      // A variable or argument that starts with an underscore is deliberately unused.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
    },
  },
  {
    files: nodeTypeScript,
    rules: {
      'no-restricted-syntax': [
        'error',
        { selector: 'TSEnumDeclaration', message: 'Node cannot run enum without a build step. Use a union type or a const object.' },
        { selector: 'TSModuleDeclaration[kind="namespace"]', message: 'Node cannot run namespace without a build step. Use a module.' },
        {
          selector: 'TSParameterProperty',
          message: 'Node cannot run constructor parameter properties without a build step. Declare the field and assign it.',
        },
      ],
    },
  },
]);
