// The iPhone remote module is developed outside Apex's own test glob, so it cannot break the
// checks of other sessions working on Apex. Run from apex/: npm exec -- vitest run --config iphone/mac/vitest.config.mts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { include: ['iphone/mac/test/**/*.test.ts'], environment: 'node' }
})
