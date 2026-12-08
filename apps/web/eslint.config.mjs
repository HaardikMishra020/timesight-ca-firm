import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';
import jsxA11y from 'eslint-plugin-jsx-a11y';

// Next registers the jsx-a11y plugin with a few rules; T19 turns on its full recommended set as errors,
// so labels, keyboard handlers, roles and alt text are checked on every lint and in CI.
export default defineConfig([
  ...nextVitals,
  ...nextTs,
  { files: ['app/**/*.{ts,tsx}'], rules: jsxA11y.flatConfigs.recommended.rules },
  globalIgnores(['.next/**', 'next-env.d.ts']),
]);
