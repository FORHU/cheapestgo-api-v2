/**
 * What the bundler did to the bundle, checked on the bundle itself.
 *
 * No unit test can see this: vitest runs the TypeScript, and the defect is introduced by
 * tsup/esbuild afterwards. On 2026-12-16 it rewrote `require('node:sqlite')` to
 * `require("sqlite")` — the prefix is stripped from every builtin, which is harmless where
 * the bare name is an alias and fatal for `sqlite`, where there is none. Hotel destination
 * lookup answered 500 on both storefronts until someone read the console.
 *
 * Runs as part of `pnpm build`, so a bundle that would fail at runtime fails the build.
 */

import { readFileSync } from 'node:fs';

const bundle = readFileSync(new URL('../dist/server.js', import.meta.url), 'utf8');
const problems = [];

// Builtins with no bare alias: a stripped prefix here is MODULE_NOT_FOUND at the first call.
for (const name of ['sqlite', 'test']) {
    if (new RegExp(`require\\(["']${name}["']\\)`).test(bundle)) {
        problems.push(`require("${name}") — the bundler stripped "node:". Load it through createRequire.`);
    }
}

if (problems.length) {
    console.error('dist/server.js will fail at runtime:\n  ' + problems.join('\n  '));
    process.exit(1);
}
console.log('bundle checks passed');
