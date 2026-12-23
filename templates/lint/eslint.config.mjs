// chnet/ci template: ESLint flat config, the common core of the CHnet TypeScript projects.
// Copy it to the project root. Project-specific ignores and extra blocks (for example Node
// scripts in .mjs or .cjs) go below the marked lines; keep the shared rules unchanged.
// Needs: eslint, @eslint/js, globals, @typescript-eslint/parser, @typescript-eslint/eslint-plugin,
// eslint-plugin-prettier, eslint-config-prettier, prettier.
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import prettierPlugin from 'eslint-plugin-prettier';
import prettierConfig from 'eslint-config-prettier';
import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    ignores: [
      'node_modules/**',
      'cdk.out/**',
      '**/*.d.ts',
      '**/*.js',
      '**/*.mjs',
      // project-specific ignores go here
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2020,
        sourceType: 'module',
        project: './tsconfig.json',
      },
      globals: {
        ...globals.node,
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      prettier: prettierPlugin,
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      ...prettierConfig.rules,
      'prettier/prettier': 'error',
      'no-unused-vars': 'off',
      'no-useless-escape': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-non-null-assertion': 'warn',
    },
  },
  // project-specific blocks go here
];
