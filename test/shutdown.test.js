import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { Config } from '../src/config.js';
import { testEnv } from './helpers.js';

const ecosystem = createRequire(import.meta.url)('../ecosystem.config.cjs').apps[0];

test('shutdown: forceExitMs is derived from the longest in-flight operation and the audit drain budget; PM2 and Docker budgets exceed it', () => {
  const c = Config.fromEnv(testEnv('http://127.0.0.1:9'));
  assert.equal(c.forceExitMs, 35_000, 'the default budget the ecosystem comment and READINESS state');
  assert.equal(c.forceExitMs, c.limits.renderTimeoutMs + c.limits.mediaTimeoutMs + c.auditDrainMs + Config.SHUTDOWN_MARGIN_MS);
  assert.equal(Config.fromEnv(testEnv('http://127.0.0.1:9', { RENDER_TIMEOUT_MS: '30000', MEDIA_TIMEOUT_MS: '20000', AUDIT_DRAIN_MS: '30s' })).forceExitMs, 85_000);
  // Completion events add their announcement budget: a job's render, upload and announcement all finish before the audit drain.
  const withEvents = Config.fromEnv(testEnv('http://127.0.0.1:9', { WEBHOOK_OUT_URL: 'http://127.0.0.1:9', WEBHOOK_OUT_API_KEY: 'o'.repeat(40) }));
  assert.equal(withEvents.forceExitMs, 40_000, 'the budget the ecosystem comment and READINESS state with completion events on');
  assert.equal(withEvents.forceExitMs, c.forceExitMs + withEvents.completionTimeoutMs);
  assert.ok(ecosystem.kill_timeout > withEvents.forceExitMs, `kill_timeout ${ecosystem.kill_timeout} must exceed forceExitMs ${withEvents.forceExitMs}`);
  assert.equal(ecosystem.wait_ready, true);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, new RegExp(`stop -t ${Math.ceil(ecosystem.kill_timeout / 1000)}`), 'the Dockerfile names the same stop budget as PM2');
});
