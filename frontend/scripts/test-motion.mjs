// Runs the 3D Broadcast motion tests (src/hype/broadcast/motion.test.ts) and pit-visit tests (pit.test.ts) in Node: esbuild (already installed with
// Vite) bundles the TypeScript, then the bundle is imported. No test framework needed.
//   npm run test:motion
import {build} from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rhx-motion-')), 'motion.test.mjs');
await build({entryPoints: ['src/hype/broadcast/motion.test.ts'], bundle: true, platform: 'node', format: 'esm', outfile: out, logLevel: 'error'});
const mod = await import(pathToFileURL(out).href);
const failed = await mod.run();
const outPit = path.join(path.dirname(out), 'pit.test.mjs');
await build({entryPoints: ['src/hype/broadcast/pit.test.ts'], bundle: true, platform: 'node', format: 'esm', outfile: outPit, logLevel: 'error'});
const pit = await import(pathToFileURL(outPit).href);
const failedPit = await pit.runPit();
process.exit(failed || failedPit ? 1 : 0);
