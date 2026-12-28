import next from 'eslint-config-next/core-web-vitals';
import tseslint from 'typescript-eslint';

export default [
  ...next,
  ...tseslint.configs.recommended.map((config) => ({ files: ['**/*.ts', '**/*.tsx'], ...config })),
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['warn', { caughtErrors: 'none' }],
      '@typescript-eslint/no-explicit-any': 'warn',
      // New checks since the move to eslint-config-next 16, which older code does not pass yet
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/static-components': 'warn',
      '@next/next/no-html-link-for-pages': 'warn',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
    },
  },
];
