import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/common/config.js';
const base = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://fixture@localhost/test',
  PG_SSL: 'disable',
};
test('admin lifetime defaults to thirty days, remains separate from customer sessions and rejects unsafe configuration', () => {
  const config = loadConfig(base);
  assert.equal(config.adminSessionTtlSeconds, 2592000);
  assert.equal(config.sessionTtlSeconds, 86400);
  assert.equal(
    loadConfig({ ...base, ADMIN_SESSION_TTL_SECONDS: '300' }).adminSessionTtlSeconds,
    300,
  );
  for (const value of ['0', '299', '2592001', '300.5', 'NaN'])
    assert.throws(
      () => loadConfig({ ...base, ADMIN_SESSION_TTL_SECONDS: value }),
      /ADMIN_SESSION_TTL_SECONDS/,
    );
});
