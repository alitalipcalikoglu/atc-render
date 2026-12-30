/**
 * Shared JSDoc typedefs for the render service. No runtime exports.
 */

/** @typedef {'read'|'write'|'readwrite'|'admin'} KeyRole */
/** @typedef {{ id: string, secret: string, role: KeyRole }} ApiKey */
/** @typedef {{ url: string, apiKey: string }} Upstream */

/**
 * @typedef {object} Limits
 * @property {number} maxPages
 * @property {number} maxDataBytes        JSON-encoded size of `data`.
 * @property {number} maxLayoutBytes      JSON-encoded size of a layout.
 * @property {number} maxImages           Image blocks actually drawn per document.
 * @property {number} maxImageBytes       Per image.
 * @property {number} maxTotalImageBytes  Per document.
 * @property {number} maxImagePixels      Per image, width x height from the header.
 * @property {number} maxPdfBytes
 * @property {number} maxTableRows        Rows per table block.
 * @property {number} renderTimeoutMs
 * @property {number} concurrency         Renders at the same time; more answer 429.
 * @property {number} workers             Worker threads that draw PDFs; 0 = draw in the main thread.
 * @property {number} mediaTimeoutMs
 * @property {number} downloadTtlSec
 * @property {number} logRetentionDays
 * @property {number} maxVersions         Versions kept per template; older ones are pruned.
 * @property {number} jobConcurrency      Asynchronous jobs drawn at the same time (each takes a render slot).
 * @property {number} queueMax            Queued plus running jobs; more answer 429 QUEUE_FULL.
 * @property {number} jobRetentionHours   Finished jobs (and their PDFs) are kept this long.
 * @property {number} inlineMaxBytes      A job PDF above this is stored in media even without `store: true` (when media is configured).
 */

/**
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies  Reverse proxies whose forwarding headers count (`TRUSTED_PROXIES`); [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {Upstream|null} audit
 * @property {number} bodyLimit
 * @property {string} dbPath
 * @property {string} [dbBackupDir]
 * @property {ApiKey[]} apiKeys
 * @property {{ keys: string[], signingKey: string|null }} actors  Keys that act for people (`ACTOR_KEYS`) and the secret their `X-Actor` is signed with (`ACTOR_SIGNING_KEY`).
 * @property {number} rateLimitMax
 * @property {number} previewRateLimitMax  Template previews per minute per key (on top of RATE_LIMIT_MAX).
 * @property {Upstream|null} media   Image blocks by file id and stored renders; null = both off.
 * @property {import('./net/completion-events.js').CompletionWebhook|null} completionWebhook  Signed POST of job completion events; null = off.
 * @property {Upstream|null} webhookOut  atc-webhook-out to publish job completion events through; null = off.
 * @property {number} completionTimeoutMs  Budget of one completion announcement, every target and retry together.
 * @property {Limits} limits
 * @property {string|null} fontsDir       Extra TrueType families (FONTS_DIR); null = DejaVu only.
 */

/**
 * @typedef {object} TemplateRow
 * @property {string} name
 * @property {string} description
 * @property {number} latest_version
 * @property {string} created_by
 * @property {number} created_at
 * @property {number} updated_at
 */

/**
 * @typedef {object} VersionRow
 * @property {string} name
 * @property {number} version
 * @property {string} layout   JSON.
 * @property {string|null} [sample_data]  JSON object for template previews; null = none.
 * @property {string} note
 * @property {string} created_by
 * @property {number} created_at
 */

/**
 * A validated layout. Blocks are described by the JSON schema in `domain/layout-schema.js`.
 * @typedef {object} Layout
 * @property {{ size?: 'A4'|'Letter'|'A5', orientation?: 'portrait'|'landscape', margins?: { top?: number, right?: number, bottom?: number, left?: number }, fontSize?: number, font?: string, direction?: 'ltr'|'rtl' }} [page]
 * @property {{ fallback?: string }} [fonts]
 * @property {{ text: string, align?: 'left'|'center'|'right' }} [header]
 * @property {{ text: string, align?: 'left'|'center'|'right' }} [footer]
 * @property {{ style?: 'decimal'|'roman'|'alpha', startAt?: number, format?: string, uppercase?: boolean }} [pageNumbers]
 * @property {Record<string, any>[]} blocks
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */

export {};
