// The console's own pages in real, headful Chrome against the real API and a database (E58.24, #1270). Never headless: run under a display,
//
//   xvfb-run -a npm run test:real-browser --workspace=api      (Chrome: HEXACTRA_REAL_CHROME, default /usr/bin/google-chrome)
//
// It needs what the db tier needs (Postgres, migrations) and the built web app (`npm run build`). Not part of `npm test` or the db tier:
// CI runs it in its own job ("Console sign-in save e2e (real Chrome)", .github/workflows/console.yml).
/** @type {import('jest').Config} */
module.exports = {
  rootDir: '../..',
  moduleFileExtensions: ['js', 'json', 'ts'],
  testRegex: 'test/real-browser/.*\\.real-browser\\.ts$',
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: { isolatedModules: true } }] },
  testEnvironment: 'node',
  roots: ['<rootDir>/test/'],
  testTimeout: 180000,
};
