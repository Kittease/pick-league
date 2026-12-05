/**
 * `bun test --isolate --preload` runs this once per test file, as `Bun.main`: component tests
 * (`*.test.tsx`) get a DOM before anything loads, the others stay in plain Bun.
 */
if (Bun.main.endsWith('.test.tsx')) await import('./dom-env');
