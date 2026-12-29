import {svelte} from '@sveltejs/vite-plugin-svelte';
import {defineMndwVitestProject} from '@mndw/sdk/testing/vitest-project';
import {mndwSvelteWarningFilter} from '@mndw/sdk/svelte';

export default defineMndwVitestProject({
  environment: 'happy-dom',
  // The scenarios and script tests run on Node's own runner.
  extraExclude: ['test/**'],
  setupFiles: ['./vitest.setup.ts'],
  resolve: {conditions: ['browser']},
  plugins: [svelte({hot: false, compilerOptions: {warningFilter: mndwSvelteWarningFilter}})],
});
