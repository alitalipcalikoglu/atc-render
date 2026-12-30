import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { testEnv } from './helpers.js';

test('Config: defaults, roles, optional media', () => {
  const c = Config.fromEnv(testEnv('http://127.0.0.1:9', { PORT: '' }));
  assert.equal(c.port, 3015);
  assert.deepEqual(c.apiKeys.map((k) => [k.id, k.role]), [['console', 'readwrite'], ['billing', 'read'], ['designer', 'write']]);
  assert.equal(c.limits.maxPages, 50);
  assert.equal(c.limits.concurrency, 4);
  assert.equal(c.media?.url, 'http://127.0.0.1:9');
  assert.equal(Config.fromEnv(testEnv('', { MEDIA_API_KEY: '' })).media, null);
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.limits));
});

test('Config: rejects bad input', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv('http://127.0.0.1:9', o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ RENDER_API_KEYS: '' }, /RENDER_API_KEYS is required/);
  bad({ RENDER_API_KEYS: `a:${'a'.repeat(40)}:owner` }, /must be one of/);
  bad({ PORT: '0', ALLOW_EPHEMERAL_PORT: '' }, /ALLOW_EPHEMERAL_PORT/);
  bad({ ALLOW_INSECURE_URLS: '' }, /ALLOW_INSECURE_URLS/);
  assert.deepEqual(Config.fromEnv(testEnv('http://127.0.0.1:9', { RENDER_API_KEYS: `ops:${'z'.repeat(40)}:admin` })).apiKeys.map((k) => k.role), ['admin'], 'admin is a role');
  bad({ MEDIA_API_KEY: '' }, /must be set together/);
  bad({ MEDIA_URL: 'ftp://x' }, /must use https/);
  bad({ MAX_TOTAL_IMAGE_BYTES: '2048', MAX_IMAGE_BYTES: '4096' }, />= MAX_IMAGE_BYTES/);
  bad({ MAX_IMAGE_PIXELS: '10' }, /MAX_IMAGE_PIXELS/);
  bad({ TLS_CERT_PATH: '/c.pem' }, /must be set together/);
});

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => Config.fromEnv(testEnv('http://127.0.0.1:9', o));
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});
