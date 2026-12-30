import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { ConfigError, EnvReader, parseApiKeys, parseAudit, parseTrustProxyHops } from '@atc-web/atc-service-core/config';

/** @typedef {import('./types.js').ApiKey} ApiKey */
/** @typedef {import('./types.js').KeyRole} KeyRole */

export { ConfigError };

/** Validated service configuration. Build with {@link Config.fromEnv}. */
export class Config {
  static MIN_SECRET_LENGTH = 32;

  /** @param {import('./types.js').ConfigValues} v */
  constructor(v) {
    this.port = v.port;
    this.host = v.host;
    this.logLevel = v.logLevel;
    this.trustProxyHops = v.trustProxyHops;
    this.tls = v.tls;
    this.audit = v.audit;
    this.auditDrainMs = v.auditDrainMs;
    this.bodyLimit = v.bodyLimit;
    this.dbPath = v.dbPath;
    this.dbBackupDir = v.dbBackupDir;
    this.apiKeys = v.apiKeys;
    this.actorKeys = v.actorKeys;
    this.rateLimitMax = v.rateLimitMax;
    this.previewRateLimitMax = v.previewRateLimitMax;
    this.media = v.media;
    this.completionWebhook = v.completionWebhook;
    this.webhookOut = v.webhookOut;
    this.completionTimeoutMs = v.completionTimeoutMs;
    this.limits = Object.freeze({ ...v.limits });
    // Jobs never take every render slot: a synchronous request always finds one free (or a 429 BUSY from other synchronous renders only).
    if (v.limits.jobConcurrency >= v.limits.concurrency) throw new ConfigError('RENDER_JOB_CONCURRENCY must be lower than RENDER_CONCURRENCY, so synchronous renders always keep a slot');
    this.fontsDir = v.fontsDir;
    Object.freeze(this);
  }

  /** Room for the close calls (server, job runner, worker pool, database) after the drains. */
  static SHUTDOWN_MARGIN_MS = 5_000;

  /** Completion events are announced when a webhook or atc-webhook-out is configured. */
  get completionEnabled() { return this.completionWebhook !== null || this.webhookOut !== null; }

  /**
   * Force-exit budget of a graceful shutdown: an in-flight render (`RENDER_TIMEOUT_MS`) followed by its
   * upload to media (`MEDIA_TIMEOUT_MS`) and, for a job with completion events configured, its
   * announcement (`COMPLETION_TIMEOUT_MS`, every target and retry together), then the audit drain
   * budget and a margin for the close calls. PM2's `kill_timeout` in `ecosystem.config.cjs` must exceed it.
   */
  get forceExitMs() { return this.limits.renderTimeoutMs + this.limits.mediaTimeoutMs + (this.completionEnabled ? this.completionTimeoutMs : 0) + this.auditDrainMs + Config.SHUTDOWN_MARGIN_MS; }

  /**
   * @param {NodeJS.ProcessEnv} [env]
   * @returns {Config}
   */
  static fromEnv(env = process.env) {
    const r = new EnvReader(env);
    const certPath = r.optional('TLS_CERT_PATH');
    const keyPath = r.optional('TLS_KEY_PATH');
    if (Boolean(certPath) !== Boolean(keyPath)) throw new ConfigError('TLS_CERT_PATH and TLS_KEY_PATH must be set together');

    const mediaUrl = r.url('MEDIA_URL'); // https only, http with ALLOW_INSECURE_URLS=true (a local install)
    const mediaKey = r.optional('MEDIA_API_KEY');
    if (Boolean(mediaUrl) !== Boolean(mediaKey)) throw new ConfigError('MEDIA_URL and MEDIA_API_KEY must be set together');
    if (mediaKey && mediaKey.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`MEDIA_API_KEY must be at least ${Config.MIN_SECRET_LENGTH} characters`);

    const maxImageBytes = r.integer('MAX_IMAGE_BYTES', 2_097_152, { min: 1_024 });
    const maxTotalImageBytes = r.integer('MAX_TOTAL_IMAGE_BYTES', 10_485_760, { min: 1_024 });
    if (maxTotalImageBytes < maxImageBytes) throw new ConfigError('MAX_TOTAL_IMAGE_BYTES must be >= MAX_IMAGE_BYTES');

    const webhookOutUrl = r.url('WEBHOOK_OUT_URL');
    const webhookOutKey = r.optional('WEBHOOK_OUT_API_KEY');
    if (Boolean(webhookOutUrl) !== Boolean(webhookOutKey)) throw new ConfigError('WEBHOOK_OUT_URL and WEBHOOK_OUT_API_KEY must be set together');
    if (webhookOutKey && webhookOutKey.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`WEBHOOK_OUT_API_KEY must be at least ${Config.MIN_SECRET_LENGTH} characters`);

    const apiKeys = Config.#parseApiKeys(r.required('RENDER_API_KEYS'));
    return new Config({
      port: r.port('PORT', 3015),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: r.optional('LOG_LEVEL') || 'info',
      trustProxyHops: parseTrustProxyHops(r),
      tls: certPath ? { certPath, keyPath } : null,
      audit: parseAudit(r),
      auditDrainMs: r.duration('AUDIT_DRAIN_MS', 5_000, { min: 0, max: 60_000 }),
      bodyLimit: r.integer('BODY_LIMIT', 4_194_304, { min: 16_384 }),
      dbPath: r.optional('DB_PATH') || './data/render.db',
      dbBackupDir: r.optional('DB_BACKUP_DIR') || undefined,
      apiKeys,
      actorKeys: Config.#actorKeys(r, apiKeys),
      rateLimitMax: r.integer('RATE_LIMIT_MAX', 600, { min: 1 }),
      previewRateLimitMax: r.integer('PREVIEW_RATE_LIMIT_MAX', 60, { min: 1 }),
      media: mediaUrl ? { url: mediaUrl, apiKey: mediaKey } : null,
      completionWebhook: Config.#completionWebhook(r),
      webhookOut: webhookOutUrl ? { url: webhookOutUrl, apiKey: webhookOutKey } : null,
      completionTimeoutMs: r.duration('COMPLETION_TIMEOUT_MS', 5_000, { min: 1_000, max: 60_000 }),
      limits: {
        maxPages: r.integer('MAX_PAGES', 50, { min: 1, max: 2_000 }),
        maxDataBytes: r.integer('MAX_DATA_BYTES', 262_144, { min: 1_024 }),
        maxLayoutBytes: r.integer('MAX_LAYOUT_BYTES', 131_072, { min: 1_024 }),
        maxImages: r.integer('MAX_IMAGES', 20, { min: 0, max: 500 }),
        maxImageBytes,
        maxTotalImageBytes,
        maxImagePixels: r.integer('MAX_IMAGE_PIXELS', 25_000_000, { min: 10_000 }),
        maxPdfBytes: r.integer('MAX_PDF_BYTES', 20_971_520, { min: 65_536 }),
        maxTableRows: r.integer('MAX_TABLE_ROWS', 5_000, { min: 1 }),
        renderTimeoutMs: r.integer('RENDER_TIMEOUT_MS', 15_000, { min: 500 }),
        concurrency: r.integer('RENDER_CONCURRENCY', 4, { min: 1, max: 64 }),
        workers: r.integer('RENDER_WORKERS', 2, { min: 0, max: 32 }),
        mediaTimeoutMs: r.integer('MEDIA_TIMEOUT_MS', 10_000, { min: 500 }),
        downloadTtlSec: r.integer('DOWNLOAD_TTL_SEC', 300, { min: 30, max: 86_400 }),
        logRetentionDays: r.integer('RENDER_LOG_DAYS', 30, { min: 1 }),
        maxVersions: r.integer('MAX_VERSIONS', 100, { min: 1 }),
        jobConcurrency: r.integer('RENDER_JOB_CONCURRENCY', 1, { min: 1, max: 64 }),
        queueMax: r.integer('RENDER_QUEUE_MAX', 100, { min: 1, max: 100_000 }),
        jobRetentionHours: r.integer('RENDER_JOB_HOURS', 24, { min: 1, max: 720 }),
        inlineMaxBytes: r.integer('RENDER_INLINE_MAX_BYTES', 8_388_608, { min: 65_536 }),
      },
      fontsDir: r.optional('FONTS_DIR') || null,
    });
  }

  /**
   * `COMPLETION_WEBHOOK_URL` + `COMPLETION_WEBHOOK_SECRET` (both or neither): https only (http with
   * `ALLOW_INSECURE_URLS=true`), no credentials in the URL, its host on `COMPLETION_WEBHOOK_ALLOWED_HOSTS`
   * (default: the URL's own host). Private and loopback addresses only with
   * `COMPLETION_WEBHOOK_ALLOW_PRIVATE=true` (an internal receiver).
   * @param {EnvReader} r
   * @returns {import('./net/completion-events.js').CompletionWebhook|null}
   */
  static #completionWebhook(r) {
    const url = r.url('COMPLETION_WEBHOOK_URL');
    const secret = r.optional('COMPLETION_WEBHOOK_SECRET');
    const allowPrivate = r.boolean('COMPLETION_WEBHOOK_ALLOW_PRIVATE', false);
    const listed = r.list('COMPLETION_WEBHOOK_ALLOWED_HOSTS').map((h) => h.toLowerCase());
    if (!url && !secret) {
      if (listed.length || allowPrivate) throw new ConfigError('COMPLETION_WEBHOOK_ALLOWED_HOSTS and COMPLETION_WEBHOOK_ALLOW_PRIVATE need COMPLETION_WEBHOOK_URL');
      return null;
    }
    if (!url || !secret) throw new ConfigError('COMPLETION_WEBHOOK_URL and COMPLETION_WEBHOOK_SECRET must be set together');
    if (secret.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`COMPLETION_WEBHOOK_SECRET must be at least ${Config.MIN_SECRET_LENGTH} characters`);
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const allowedHosts = listed.length ? listed : [host];
    if (!allowedHosts.some((h) => host === h || host.endsWith(`.${h}`))) throw new ConfigError(`COMPLETION_WEBHOOK_URL host "${host}" is not in COMPLETION_WEBHOOK_ALLOWED_HOSTS`);
    return { url: parsed.href, secret, allowedHosts, allowPrivate, allowHttp: parsed.protocol === 'http:' };
  }

  /**
   * `ACTOR_KEYS`: ids of keys allowed to name the acting person in `X-Actor` (the console).
   * @param {EnvReader} r @param {ApiKey[]} apiKeys
   */
  static #actorKeys(r, apiKeys) {
    const ids = r.optional('ACTOR_KEYS').split(',').map((s) => s.trim()).filter(Boolean);
    for (const id of ids) if (!apiKeys.some((k) => k.id === id)) throw new ConfigError(`ACTOR_KEYS names "${id}", which is not a key id in the API keys`);
    return ids;
  }

  /** @param {string} raw @returns {ApiKey[]} */
  static #parseApiKeys(raw) {
    return parseApiKeys(raw, 'RENDER_API_KEYS', { roles: [...CoreApiKeyAuth.ROLES], minSecretLength: Config.MIN_SECRET_LENGTH })
      .map(({ id, secret, role }) => ({ id, secret, role: /** @type {KeyRole} */ (role) }));
  }
}
