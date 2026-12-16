import type { Config } from 'jest'

/**
 * Tests are fully isolated: no network, no shared database. Integration tests use a disposable
 * PostgreSQL cluster created by test/setup/global-setup.ts (or TEST_DATABASE_URL in CI).
 */
const config: Config = {
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  moduleFileExtensions: ['ts', 'js', 'json'],
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }] },
  testMatch: ['**/*.test.ts'],
  globalSetup: '<rootDir>/test/setup/global-setup.ts',
  globalTeardown: '<rootDir>/test/setup/global-teardown.ts',
  setupFiles: ['<rootDir>/test/setup/no-network.ts'],
  testTimeout: 30000,
  clearMocks: true
}

export default config
