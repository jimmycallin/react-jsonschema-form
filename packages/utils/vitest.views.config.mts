import { mergeConfig } from 'vitest/config';

import utils from './vitest.config.mts';

// Runs the suite again with every retrieval checked against one made without the views cache, see
// test/checkViewReuse.ts. The cost tests count the work a call does, which the check doubles
export default mergeConfig(utils, {
  test: {
    exclude: ['test/**/*Cost.test.ts'],
    setupFiles: ['./test/checkViewReuse.ts'],
    coverage: { enabled: false },
  },
});
