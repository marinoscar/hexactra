/** @type {import('jest').Config} */
module.exports = {
  rootDir: '..',
  moduleFileExtensions: ['js', 'json', 'ts'],
  testRegex: '.*\\.spec\\.ts$',
  // isolatedModules: each file is transpiled on its own (fast); `npm run typecheck` type-checks src/ and test/.
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: { isolatedModules: true } }] },
  testEnvironment: 'node',
  // The spike (E64.3, #1506) lives in spike/ with its own tooling: never part of this suite.
  roots: ['<rootDir>/test/'],
  testTimeout: 30000,
};
