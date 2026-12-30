# `atc-render` readiness contract

## Purpose
`atc-render` produces PDFs from versioned JSON layout templates (headings, text with
placeholders and inline bold/italic, key/value lists, tables across pages, images, QR codes,
header/footer with page numbers) and either returns them or stores them as private atc-media
files. Fonts (DejaVu) are vendored in `fonts/`.

## Dependencies
- **atc-media** (`MEDIA_URL` + `MEDIA_API_KEY`, optional): image blocks by file id and
  `store: true`. Its only network peer; signed URLs are fetched through `MEDIA_URL` regardless of
  the host they name, without following redirects. Without it those two features answer
  `400 MEDIA_DISABLED`; everything else works.
- **atc-audit** (`AUDIT_URL` + `AUDIT_API_KEY`, optional): event forwarding, off the request path.
- **Completion events** (optional, each independent): `COMPLETION_WEBHOOK_URL` + `COMPLETION_WEBHOOK_SECRET`
  (a signed POST to one receiver: https only, host on `COMPLETION_WEBHOOK_ALLOWED_HOSTS`, public addresses
  unless `COMPLETION_WEBHOOK_ALLOW_PRIVATE=true`, address pinned) and/or **atc-webhook-out**
  (`WEBHOOK_OUT_URL` + `WEBHOOK_OUT_API_KEY`, `POST /v1/events`). Best effort, off the request path, bounded by
  `COMPLETION_TIMEOUT_MS`; a failure is logged and counted, never changes the job.
- Runtime library: `pdfkit` 0.20.2 (pure JS; brings fontkit, linebreak, png-js, fflate,
  @noble/hashes, @noble/ciphers). It is only ever given Buffers, never paths or URLs.

## Persistence
SQLite at `DB_PATH` (`./data/render.db`; Docker `/data/render.db`): `templates`,
`template_versions` (immutable rows, pruned beyond `MAX_VERSIONS`), `renders` (one row per render
attempt for stats, pruned after `RENDER_LOG_DAYS`), `jobs` (asynchronous renders). Migrations: 7 so far (v1 the
template and render tables, v2 the `jobs` table, v3 the `jobs` rebuild for the cancelled state, v4
`template_versions.sample_data`, v5 `jobs.pdfa`, v6 `jobs.event_status`, v7 the retry and clean-up columns
`attempts`, `interruptions`, `retry_at`, `sweep_at`), by
`user_version`, snapshot before upgrading an existing file, no down migrations.

## Health endpoint
`GET /health`: `{ status: 'ok' }`, no I/O.

## Readiness endpoint
`GET /ready`: `db.ping()` cached 10 s. Media is not probed. A failure answers `503 { status: 'unavailable',
error: 'a dependency is not ready' }` and logs the cause (never returned: the route needs no credentials).

## Graceful shutdown
`SIGTERM`/`SIGINT`: stop the retention timer → HTTP drains (in-flight renders finish, bounded by
`RENDER_TIMEOUT_MS` 15 s, and their media upload by `MEDIA_TIMEOUT_MS` 10 s) → the job runner stops taking jobs and
waits for the running ones and their completion announcements (`COMPLETION_TIMEOUT_MS` 5 s, every target and
retry together) → the worker pool stops → `audit.drain({ timeoutMs: AUDIT_DRAIN_MS })` (keeps delivering the buffered audit events with backoff until the buffer is empty or the budget is spent) → `audit.close()` (one last request per pending batch, no backoff; what still fails is lost and logged once) → database closes. The force-exit budget is derived, not fixed: `Config.forceExitMs` =
`RENDER_TIMEOUT_MS` + `MEDIA_TIMEOUT_MS` + `COMPLETION_TIMEOUT_MS` (only with completion events configured) +
`AUDIT_DRAIN_MS` (5 000) + 5 000 margin = 35 000 ms by default, 40 000 ms with completion events on;
PM2 `kill_timeout` is 45 s (`docker stop -t 45`) and must stay above it (`test/shutdown.test.js` checks both defaults). An
unhandled rejection runs the same steps and exits 1.

## Resource limits
`MAX_PAGES` 50, `MAX_DATA_BYTES` 256 KiB, `MAX_LAYOUT_BYTES` 128 KiB, `MAX_TABLE_ROWS` 5 000,
`MAX_IMAGES` 20, `MAX_IMAGE_BYTES` 2 MiB, `MAX_TOTAL_IMAGE_BYTES` 10 MiB, `MAX_PDF_BYTES` 20 MiB,
`BODY_LIMIT` 4 MiB, `RENDER_CONCURRENCY` 4 (more answer `429 BUSY`, no queue),
`RATE_LIMIT_MAX` 600/min per key, `PREVIEW_RATE_LIMIT_MAX` 60/min per key for template previews, PM2 `max_memory_restart` 300 MB. A render holds its PDF in
memory (≤ `MAX_PDF_BYTES`) and its images (≤ `MAX_TOTAL_IMAGE_BYTES`).

## Timeouts
`RENDER_TIMEOUT_MS` 15 s per render (image fetches abort; drawing checks the deadline between
blocks and every 50 table rows; a single block is not interrupted). `MEDIA_TIMEOUT_MS` 10 s per
media call.

## Retry policy
Synchronous renders: none; a failed media call fails the render (`MEDIA_ERROR` 502 or `RENDER_FAILED` 422) and callers retry.
Jobs: a temporary failure (media unreachable, timed out or answering 408/425/429/5xx; no free render thread within
`RENDER_TIMEOUT_MS`) queues the job again after 10 s, 1, 5, 15 and 30 min, six tries in all. Everything else is final.
A job found running at start was cut off by a crash: it runs again after a pause, and the third time it fails with
`INTERRUPTED`, so one document cannot keep the process in a crash loop. Waiting jobs count toward `RENDER_QUEUE_MAX`.

Leftover files: every upload of a job is tagged with the job id, and before it starts the job row notes when to look
for leftovers (`sweep_at`, five minutes later). Only a successful job without an earlier doubtful upload clears the
note. For the others, files in media that carry the tag and are not the job's result are deleted after the job
finished; a failed removal is tried again every 15 minutes, the job row outlives its retention for that, and after
seven days it is given up with an error in the log. Deleted files go to media's trash like any other.

Completion events retry transient failures (network, 408/425/429/5xx) with backoff inside `COMPLETION_TIMEOUT_MS`;
atc-webhook-out deduplicates by the event id sent as `Idempotency-Key`.

## Idempotency
Rendering is deterministic for a version and data apart from the PDF creation date (one second resolution) and the
file id derived from it; `store: true` creates a new media file every time. `POST /v1/templates`, `POST /v1/templates/:name/versions` and
`POST /v1/renders` and `POST /v1/renders/:id/cancel` honour `Idempotency-Key` (core `Idempotency`, 24 h, per API key and caller): a
repeat replays the first answer instead of adding a version or queueing another job. Without the
header a repeated template create is 409 and publishing a version always adds a number. The
synchronous `POST /v1/render` answers with PDF bytes and is not cached.

## Backup
The SQLite file. Stored PDFs live in media.

## Restore
Stop, replace `DB_PATH`, start. Forward migrations apply automatically.

## Metrics
`render_templates`, `render_renders_24h{outcome}`, `render_failures_24h{code}`,
`render_avg_ms_24h`, `render_pages_24h`, `render_bytes_24h` (database);
`render_in_flight`, `render_busy_total`, `render_worker_events_total{event="killed|crashed|cancelled"}`, `render_job_events_total{event="retried|interrupted|swept|sweep_failed"}`,
`render_process_uptime_seconds` (process-local). Alert on a rising `interrupted` (a document kills the process).

`audit_forward_enabled`, `audit_forward_events_total{result}`, `audit_forward_pending` and
`audit_forward_refused_status` cover audit forwarding (process-local, reset on restart):
alert on a rising `dropped`, a `pending` that does not drain or a non-zero `refused_status`.

## Logging

Request lines name the route (`req.url` is its pattern, with generated ids filled in), never the URL: no query string,
address, search term or token. Error texts lose credentials, path and query of URLs, e-mail addresses and quoted JSON
input (service-core `LogFields`).

Fastify request logs with request id and trace context, `authorization` redacted. Render data is
never logged.

## Tracing
`X-Request-Id` accepted (up to 128 characters) or generated; `traceparent` continued from one of the `TRUSTED_PROXIES`.

## Security model
Bearer keys: `read` renders, `write` manages templates and previews. Layouts are validated against
a closed JSON schema (unknown blocks and fields rejected). Placeholders read own properties only
(no prototype access) and are filled after markup parsing (data cannot change formatting).
pdfkit never receives a file path or URL: images are fetched by the service from `MEDIA_URL` only
(or decoded from base64), size-capped and checked by magic bytes (PNG/JPEG). PDFs are returned as
attachments with `content-security-policy: default-src 'none'; sandbox`. No JavaScript, links or
form fields are written into PDFs. PDF/A-2b output embeds an sRGB ICC profile generated in-repo from the
IEC 61966-2-1 parameters (no third-party profile file).
Actor identity: a key in `ACTOR_KEYS` (the console) must prove the person behind every write with a signature
under `ACTOR_SIGNING_KEY` over service id, person, key id, time and role (service-core `Actor`, checked before
validation and idempotent replay); a leaked console key alone cannot write, nor name anyone.

## Scaling model
**B — single-node stateful.** Templates and the render log live in one SQLite file, so one
process per file (`instances: 1`). Rendering itself is CPU-bound and holds no shared state, so the
bound is `RENDER_CONCURRENCY` per process.

## Known failure modes
- **Many large renders at once**: requests beyond `RENDER_CONCURRENCY` get `429 BUSY`.
- **A pathological single block** (huge text) can exceed `RENDER_TIMEOUT_MS` before the next check;
  the layout and data caps bound it.
- **Media down**: image-by-id and stored renders fail with 502/422; base64 images and direct
  downloads keep working.
