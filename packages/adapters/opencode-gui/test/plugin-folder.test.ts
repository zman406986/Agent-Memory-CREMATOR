import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSuite, test } from '../../../../test/support/cases.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  exports: Record<string, string>;
  files: string[];
};

test('the folder OpenCode resolves for ./gui-experimental loads without a build', () => {
  assert.equal(pkg.exports['./gui-experimental'], './gui/plugin.toml');
  const manifestPath = join(root, pkg.exports['./gui-experimental'] ?? '');
  const manifest = readFileSync(manifestPath, 'utf8');
  const entry = /^entry = "([^"]+)"$/m.exec(manifest)?.[1];
  assert.ok(entry !== undefined && entry.endsWith('.js'), 'plugin.toml names a .js entry');
  const folder = dirname(manifestPath);
  assert.ok(existsSync(join(folder, entry ?? '')), 'the entry file is beside the manifest');
  for (const file of pkg.files.filter((name) => name.endsWith('.js'))) {
    const source = readFileSync(join(root, file), 'utf8');
    for (const [, spec] of source.matchAll(/require\("(\.[^"]+)"\)/g)) {
      assert.ok(existsSync(resolve(dirname(join(root, file)), spec ?? '')), `${file} requires ${spec}`);
    }
  }
});

runSuite('packages/adapters/opencode-gui/test/plugin-folder.test.ts');
