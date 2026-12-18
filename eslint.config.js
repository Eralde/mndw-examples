const eslint = require('@eslint/js');
const globals = require('globals');
const svelte = require('eslint-plugin-svelte');
const tseslint = require('typescript-eslint');

const sharedGlobals = {...globals.node, ...globals.browser, ...globals.vitest};

module.exports = tseslint.config(
  {
    ignores: ['**/dist/**'],
  },
  {
    files: ['**/*.{js,mjs,cjs,ts}'],
    languageOptions: {
      globals: sharedGlobals,
    },
    extends: [eslint.configs.recommended, ...tseslint.configs.recommended],
    rules: {
      'no-bitwise': 'error',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          args: 'all',
          argsIgnorePattern: '^_',
          caughtErrors: 'all',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],
    },
  },
  {
    files: ['eslint.config.js'],
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    files: ['**/*.svelte'],
    languageOptions: {
      globals: sharedGlobals,
      parserOptions: {
        parser: tseslint.parser,
        extraFileExtensions: ['.svelte'],
      },
    },
    extends: [svelte.configs['flat/recommended']],
    rules: {
      'no-undef': 'off',
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
);
