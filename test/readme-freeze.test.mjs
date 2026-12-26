import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// README files change only with human approval; an approved change updates its copy under test/readme-approved/.
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const approvedDir = join(root, 'test', 'readme-approved');
const approval = 'README files change only with human approval; an approved change updates its copy under test/readme-approved/.';

function trackedReadmes() {
  const listed = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
  return listed
    .split('\0')
    .filter((path) => /(^|\/)README[^/]*$/.test(path) && !path.startsWith('test/readme-approved/'))
    .sort();
}

function bytesWithLf(file) {
  const latin1 = readFileSync(file).toString('latin1');
  return Buffer.from(latin1.replace(/\r\n/g, '\n'), 'latin1');
}

function problems(path) {
  const copy = join(approvedDir, path);
  if (!existsSync(copy)) return [`${path}: no approved copy under test/readme-approved/`];
  const sameBytes = bytesWithLf(join(root, path)).equals(bytesWithLf(copy));
  return sameBytes ? [] : [`${path}: differs from its approved copy test/readme-approved/${path}`];
}

test('every tracked README file matches its approved copy', () => {
  assert.ok(existsSync(approvedDir), `test/readme-approved/ is missing. ${approval}`);
  const failures = trackedReadmes().flatMap(problems);
  assert.deepEqual(failures, [], `${approval}\n${failures.join('\n')}`);
});
