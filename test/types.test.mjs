// The published types, checked by the compiler under each module resolution a project may be on.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
const file = fileURLToPath(new URL('./types/options.ts', import.meta.url));

// TypeScript 6 calls "node" deprecated and refuses it unless told to carry on.
const MODES = [
    ['node', 'esnext', ['--ignoreDeprecations', '6.0']],
    ['bundler', 'esnext', []],
    ['nodenext', 'nodenext', []],
];

for (const [resolution, module, extra] of MODES) {
    test(`Options takes the core's apiKey under moduleResolution ${resolution}`, () => {
        const run = spawnSync(process.execPath, [
            tsc, '--ignoreConfig', '--noEmit', '--strict', '--skipLibCheck', '--target', 'es2023', '--types', 'node',
            '--moduleResolution', resolution, '--module', module, ...extra, file,
        ], { encoding: 'utf8' });
        assert.equal(run.status, 0, run.stdout + run.stderr);
    });
}
