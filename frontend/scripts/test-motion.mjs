// Runs the 3D Broadcast motion tests (src/hype/broadcast/motion.test.ts) pit-visit tests (pit.test.ts) and the Lusail pit-wall regression (pit.lusail.test.ts) in Node: esbuild (already installed with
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
const outLus = path.join(path.dirname(out), 'pit.lusail.test.mjs');
await build({entryPoints: ['src/hype/broadcast/pit.lusail.test.ts'], bundle: true, platform: 'node', format: 'esm', outfile: outLus, logLevel: 'error'});
const lus = await import(pathToFileURL(outLus).href);
const failedLus = await lus.runLusail();
const outOv = path.join(path.dirname(out), 'overlay.test.mjs');
await build({entryPoints: ['src/hype/broadcast/overlay.test.ts'], bundle: true, platform: 'node', format: 'esm', outfile: outOv, logLevel: 'error'});
const ovm = await import(pathToFileURL(outOv).href);
const failedOv = await ovm.runOverlay();
const outEs = path.join(path.dirname(out), 'engineSound.test.mjs');
await build({entryPoints: ['src/hype/broadcast/engineSound.test.ts'], bundle: true, platform: 'node', format: 'esm', outfile: outEs, logLevel: 'error'});
const esm = await import(pathToFileURL(outEs).href);
const failedEs = esm.runEngineSound();
process.exit(failed || failedPit || failedLus || failedOv || failedEs ? 1 : 0);
