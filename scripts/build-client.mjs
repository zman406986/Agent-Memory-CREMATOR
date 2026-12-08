#!/usr/bin/env node
// Builds the browser artifact of the composer dock counter.
//
// The artifact is deliberately ONE classic script, not an ES module: the host
// client loader fetches it and evaluates it as a script that calls
// window.__ModuleLoader__.load({id, factory}). TypeScript is not involved, so
// this step copies the source verbatim and parses it as a classic script —
// an accidental `import`/`export` fails here instead of in the browser.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Copy one classic-script source to its built path. The copy is verbatim; the
 * only build step is the classic-script parse. Exported for the drift test
 * (ISSUE-941), which builds into a temp path and compares the bytes.
 */
export function buildClient(sourcePath, targetPath) {
  const source = readFileSync(sourcePath, 'utf8');
  try {
    // Compiles without running. Classic-script syntax only.
    new Function(source);
  } catch (error) {
    throw new Error('build-client: client/client.js is not a classic script: '
      + (error instanceof Error ? error.message : String(error)));
  }
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, source);
  return source;
}

function main() {
  const sourcePath = fileURLToPath(new URL('../client/client.js', import.meta.url));
  const targetPath = fileURLToPath(new URL('../dist/client.js', import.meta.url));
  try {
    buildClient(sourcePath, targetPath);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  console.log('build-client: wrote ' + targetPath);
}

const invoked = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (invoked === import.meta.url) main();