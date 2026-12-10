import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const cli = fileURLToPath(new URL('../cli/main.mjs', import.meta.url));

test('unknown commands fail with a structured usage error, without connecting', () => {
  const result = spawnSync(process.execPath, [cli, 'delete', '7'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: 'Unknown command', code: 'USAGE' });
});
