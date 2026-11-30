// The console's tests that need the real fabric and a real, headful Chromium (E57.17, #1151). They are never part of
// `npm test`: `tests/e2e/files-upload-matrix.e2e.mjs` starts the control plane, a node and its Chromium, then runs this
// config with the stack's address in the environment (HEXACTRA_E2E_*), and reports each test as a row of its matrix.
/** @type {import('jest').Config} */
module.exports = {
  rootDir: '../..',
  moduleFileExtensions: ['js', 'json', 'ts'],
  testRegex: 'test/real-chrome/.*\\.real-chrome\\.ts$',
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: { isolatedModules: true } }] },
  testEnvironment: 'node',
  roots: ['<rootDir>/test/real-chrome/'],
  testTimeout: 180000,
};
