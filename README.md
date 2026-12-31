# atc-render

PDF rendering from versioned JSON layout templates. A template has immutable numbered versions; each is a layout of headings, text with `{{path}}` placeholders and `**bold**` / `_italic_` runs, key/value lists, tables that break across pages with a repeated header (plus header and footer rows with `colspan`), bulleted and numbered lists nested four levels, images (from atc-media or base64), QR codes, dividers, spacers and page breaks, with `if` on any block and a header/footer showing page numbers. A render returns the PDF as an attachment or stores it as a private atc-media file. HTTP only.

Runtime dependencies: `fastify`, `@fastify/rate-limit`, `@atc-web/atc-service-core` and **`pdfkit`**. Storage is SQLite via `node:sqlite` (Node 22.13+).

**Why pdfkit.** Writing PDF by hand means font subsetting, TrueType/CFF parsing, CMaps for searchable text and image embedding, which is a large, security-relevant amount of code. pdfkit is a pure-JavaScript, widely used PDF writer with no native code and no network or file access unless given paths (this service only ever passes it Buffers). Its dependencies (fontkit, linebreak, png-js, fflate, @noble/hashes, @noble/ciphers) are pure JS too; `npm audit --omit=dev` is clean.

**Why vendored fonts.** The built-in PDF fonts cannot encode Turkish (`ş ğ ı İ`) or most non-ASCII text. The DejaVu family (Sans regular, bold, oblique, bold oblique and Sans Mono, 3 MB) is in [`fonts/`](fonts) with its license ([`fonts/LICENSE-DejaVu.txt`](fonts/LICENSE-DejaVu.txt): Bitstream Vera license with public-domain changes, free to redistribute and embed). Fonts are read from disk, never fetched; every PDF embeds only the glyphs it uses and a Unicode map, so text stays selectable and searchable.

## Run

```bash
cp .env.example .env        # set RENDER_API_KEYS (and MEDIA_URL/MEDIA_API_KEY for media images and stored renders)
npm ci
npm run dev
```

Production with PM2:

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Docker (the image contains `fonts/`):

```bash
docker build -t atc-render .
docker run -p 3015:3015 -v atc-render-data:/data --env-file .env atc-render
```

Tests and type check:

```bash
npm test
npm run typecheck
```

After changing `src/domain/layout-schema.js`, run `node scripts/openapi-layout.mjs` so `openapi.yaml` documents the schema that is enforced (a test fails otherwise).

## Model

- **Template**: a name (`[a-z][a-z0-9-]{0,63}`), a description and versions 1, 2, 3 … Publishing adds a version; versions never change. A version may carry `sampleData` (an object, at most `MAX_DATA_BYTES`), which the template preview renders when called without data. Renders use the latest unless a `version` is given. Versions beyond `MAX_VERSIONS` are pruned, oldest first.
- **Layout**: `page` (A4/Letter/A5, portrait/landscape, margins, base font size), optional `header`/`footer` (`{{page}}`, `{{pages}}`, `{{pageNumber}}`; `pageNumbers` sets the style `decimal`/`roman`/`alpha`, `startAt` and a format such as `Page {n} of {total}`), and `blocks` (headings, text, key/value, tables with spanning header and footer rows, lists nested four levels, images, QR codes, dividers, spacers, page breaks). Validated against a closed JSON schema (`components.schemas.Layout` in [openapi.yaml](openapi.yaml)); a mismatch is `400 VALIDATION_FAILED` whose `details[].path` names the block.
- **Data**: any JSON object. `{{path}}` reads own properties by dot path; inside table columns the row is searched first, then the data. Markup is parsed before placeholders are filled, so data never adds formatting.
- **Jobs**: `POST /v1/renders` queues a render and answers `202` at once. The version is pinned at submit; data is dropped from the job when it finishes. Jobs live in SQLite (a crash re-queues running ones, until the process has died three times while the same job ran: then it fails with `INTERRUPTED`). A job that fails for a passing reason (atc-media down or answering 408/425/429/5xx, no free render thread in time) goes back to the queue and runs again after 10 s, 1 min, 5 min, 15 min and 30 min before it fails; `attempts` and `retryAt` show it. Files are uploaded with the job id as a tag, and a file media kept from a cancelled, timed out or crashed upload is deleted about five minutes later, once the job has finished. The PDF stays in the database until `RENDER_JOB_HOURS` after the job finished, unless `store: true` (or a PDF over `RENDER_INLINE_MAX_BYTES`) put it in atc-media; `GET /v1/renders/:id/url` signs a fresh download URL for such a job. When synchronous renders hold every slot, a job waits instead of failing.
- **Fonts**: DejaVu by default; `page.font` names a family installed in `FONTS_DIR` (see `GET /v1/fonts`), which replaces the regular, bold, italic and bold-italic faces for the whole document; `mono` runs stay DejaVu Sans Mono. An unknown family is `400 UNKNOWN_FONT` on save and preview.
- **Render errors** found while drawing are `422` with `details.block` (`blocks[3].rows`).

## API

All `/v1/*` routes and `/metrics` need `Authorization: Bearer <secret>`.

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Liveness, readiness, identity and capabilities |
| GET | `/metrics` | read | Prometheus text |
| GET / POST | `/v1/templates` | read / write | List; create with version 1 |
| GET / PATCH / DELETE | `/v1/templates/:name` | read / write / write | Template with its versions; description; delete with every version |
| POST | `/v1/templates/:name/versions` | write | Publish the next immutable version |
| GET | `/v1/templates/:name/versions/:version` | read | One version with its layout and `sampleData` |
| POST | `/v1/templates/:name/preview` | write | `{ version?, data? }` → PDF of a stored version with the given data or its stored `sampleData`; never stored; own rate limit `PREVIEW_RATE_LIMIT_MAX` |
| POST | `/v1/render` | read | `{ template, version?, data, filename?, store?, pdfa? }` → `application/pdf` attachment, or `201 { fileId, url, expiresAt, pages, bytes, version }` with `store: true` |
| POST | `/v1/render/preview` | write | `{ layout, data }` → PDF of an unsaved layout |
| POST | `/v1/renders` | read | Same body as `/v1/render` → `202 { job }`: queued, drawn in the background, kept `RENDER_JOB_HOURS` |
| GET | `/v1/renders?status=&limit=&cursor=` | read | The calling key's jobs, newest first |
| GET | `/v1/renders/:id` | read | Job status, `error` (while queued: the last failure), `attempts`, `retryAt`, `result` (`{ download }` or, with `store`, `{ fileId, url, expiresAt }`) |
| POST | `/v1/renders/:id/cancel` | write | Cancel a queued or running job: a running render is stopped at once (its worker thread is terminated and replaced); `409 INVALID_STATE` once it has finished |
| GET | `/v1/renders/:id/pdf` | read | The finished PDF; `409 JOB_NOT_READY` until then |
| GET | `/v1/renders/:id/url` | read | A job whose PDF is in atc-media: `{ fileId, url, expiresAt }` with a freshly signed URL (the one on the job expires after `DOWNLOAD_TTL_SEC`); `409 INVALID_STATE` for a PDF kept here |
| GET | `/v1/fonts` | read | `{ default: "dejavu", items }`: families a layout can name in `page.font` (`dejavu` itself is accepted and keeps the built-in faces) |
| GET | `/v1/stats` | read | Templates; last 24 h renders, failures by code, average ms, pages, bytes, stored, per template |

PDF responses carry `content-disposition: attachment`, `content-security-policy: default-src 'none'; sandbox`, `x-render-pages` and `x-render-ms`. Errors are `{ "error": { "code", "message", "details"? } }`: `VALIDATION_FAILED`, `INVALID_LAYOUT`, `UNKNOWN_FONT`, `MEDIA_DISABLED` (400); `UNAUTHORIZED` (401); `FORBIDDEN` (403); `TEMPLATE_NOT_FOUND`, `VERSION_NOT_FOUND`, `JOB_NOT_FOUND`, `NOT_FOUND` (404); `TEMPLATE_EXISTS`, `JOB_NOT_READY`, `INVALID_STATE`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS`, `CANCELLED` (never an HTTP answer: the render-log and metrics code of a cancelled job's render) (409); `DATA_TOO_LARGE`, `LAYOUT_TOO_LARGE` (413); `RENDER_FAILED`, `TOO_MANY_PAGES`, `TOO_MANY_IMAGES`, `IMAGE_TOO_LARGE`, `IMAGE_UNSUPPORTED`, `RENDER_TIMEOUT`, `PDF_TOO_LARGE` (422); `BUSY`, `QUEUE_FULL`, `RATE_LIMITED` (429); `MEDIA_ERROR` (502). Full contract: [openapi.yaml](openapi.yaml). `RENDER_TIMEOUT_MS` covers the whole render, including the wait for a free drawing thread.

## Conventions

- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. Templates and fonts are complete lists (`nextCursor: null`); render jobs page newest first with an opaque cursor (`400 INVALID_CURSOR` when edited). Jobs have `rnd_<time><random>` ids (the platform's one id format); template names are natural keys.
- Template creation, version publishing, async render submission and cancel honour `Idempotency-Key`: a repeat with the same key (per API key and caller — the console's `X-Actor` counts — for 24 h) replays the first 2xx answer with `Idempotent-Replayed: true`; another body is `409 IDEMPOTENCY_MISMATCH`.

## Examples

Invoice, certificate, a report with a table across pages, and every feature: [examples/README.md](examples/README.md).

## Configuration

All configuration is environment variables; [.env.example](.env.example) documents each.

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | `3015`, `0.0.0.0` | Listen address |
| `RENDER_API_KEYS` | required | `id:secret[:role]`; the platform roles `read` (render), `write` (templates, preview), `readwrite` (default), `admin` (does everything `readwrite` does). A key without the role gets `403 FORBIDDEN` before the body is validated |
| `ACTOR_KEYS` | empty | Key ids (the console) that act for people: every write must name the person in `X-Actor` and prove it in `X-Actor-Signature`, else `400 ACTOR_REQUIRED` or `403 ACTOR_SIGNATURE_INVALID`; records show that person instead of the key id. Both headers are ignored for every other key |
| `ACTOR_SIGNING_KEY` | empty | Secret (≥ 32 characters) shared with the console, which signs `X-Actor` with it. Set together with `ACTOR_KEYS`, both or neither; not an API key, and a different one per service |
| `MEDIA_URL`, `MEDIA_API_KEY` | empty | atc-media for image blocks by id and `store: true` (both or neither); a `readwrite` key: leftover files of jobs are also listed by tag and deleted |
| `MEDIA_TIMEOUT_MS`, `DOWNLOAD_TTL_SEC` | `10000`, `300` | Per media call; signed URL lifetime for stored renders |
| `MAX_PAGES`, `MAX_TABLE_ROWS` | `50`, `5000` | Per document, per table |
| `MAX_DATA_BYTES`, `MAX_LAYOUT_BYTES` | `262144`, `131072` | JSON size of data and of a layout |
| `MAX_IMAGES`, `MAX_IMAGE_BYTES`, `MAX_TOTAL_IMAGE_BYTES`, `MAX_IMAGE_PIXELS` | `20`, `2097152`, `10485760`, `25000000` | Image caps per document; the pixel cap (width x height, read from the PNG/JPEG header) bounds decoding memory, which the byte caps alone do not; a PNG that unpacks to more than its header needs is refused |
| `MAX_PDF_BYTES` | `20971520` | Output cap |
| `RENDER_TIMEOUT_MS`, `RENDER_CONCURRENCY` | `15000`, `4` | Per render; parallel renders (more answer 429) |
| `RENDER_WORKERS` | `2` | Worker threads that draw PDFs (`0` = in the main thread). Drawing never blocks health checks or other requests, and a worker whose render outlives `RENDER_TIMEOUT_MS` (plus a second) is killed and replaced |
| `MAX_VERSIONS`, `RENDER_LOG_DAYS` | `100`, `30` | Versions kept per template; render log retention |
| `RENDER_JOB_CONCURRENCY`, `RENDER_QUEUE_MAX`, `RENDER_JOB_HOURS` | `1`, `100`, `24` | Asynchronous jobs drawn at once (each takes one of the `RENDER_CONCURRENCY` slots, so it must be lower than it: synchronous renders always keep at least one slot); queued plus running jobs before `429 QUEUE_FULL`; how long finished jobs and their PDFs are kept. A finished job without `store: true` keeps its PDF inline in SQLite, so the file can reach `RENDER_QUEUE_MAX` x `MAX_PDF_BYTES` (2 GiB at the defaults) in the worst case; use `store: true` for large or many documents. |
| `RENDER_INLINE_MAX_BYTES` | `8388608` | With media configured, a job PDF larger than this is stored in atc-media even without `store: true` (its `result` then carries `fileId`), so big PDFs never sit inline in SQLite. Without media every job PDF stays inline, bounded by `MAX_PDF_BYTES` |
| `FONTS_DIR` | empty | Directory of extra TrueType/OpenType families (`<Family>.ttf` or `-Regular`, optional `-Bold`, `-Italic`, `-BoldItalic`); a layout picks one with `page.font`. Every file is opened at startup; a broken one fails startup |
| `DB_PATH`, `DB_BACKUP_DIR`, `BODY_LIMIT`, `RATE_LIMIT_MAX` | `./data/render.db`, –, `4194304`, `600` | |
| `PREVIEW_RATE_LIMIT_MAX` | `60` | Template previews (`POST /v1/templates/:name/preview`) per minute per key, on top of `RATE_LIMIT_MAX` |
| `TRUSTED_PROXIES` | empty | Reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, comma separated, no host names. The client is the first unlisted address in `X-Forwarded-For`, from the right; any other peer's forwarding headers are ignored. Behind atc-gateway the address it connects from (`127.0.0.1,::1` on one host), never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start |
| `TLS_CERT_PATH`, `TLS_KEY_PATH`, `LOG_LEVEL` | | As in every service |
| `AUDIT_URL`, `AUDIT_API_KEY` | empty | Forward audit events (both or neither) |
| `AUDIT_DRAIN_MS` | `5000` | Shutdown budget for delivering the audit backlog (`30s` and the other duration forms are accepted). The force-exit budget is `RENDER_TIMEOUT_MS` + `MEDIA_TIMEOUT_MS` + `COMPLETION_TIMEOUT_MS` (only with completion events configured) + `AUDIT_DRAIN_MS` + 5 000 (35 000 ms by default, 40 000 ms with completion events); PM2 `kill_timeout` (45 000) must exceed it, see [docs/READINESS.md](docs/READINESS.md) |
| `COMPLETION_WEBHOOK_URL`, `COMPLETION_WEBHOOK_SECRET` | empty | Signed POST of job completion events to one receiver (both or neither; secret ≥ 32 characters). https only (http with `ALLOW_INSECURE_URLS=true`), no credentials in the URL |
| `COMPLETION_WEBHOOK_ALLOWED_HOSTS`, `COMPLETION_WEBHOOK_ALLOW_PRIVATE` | the URL's host, `false` | Host allowlist (exact or parent domain) the webhook URL must match; private and loopback addresses only with `ALLOW_PRIVATE=true` (an internal receiver), link-local and cloud metadata addresses never. The resolved address is checked and pinned at every delivery |
| `WEBHOOK_OUT_URL`, `WEBHOOK_OUT_API_KEY` | empty | atc-webhook-out to publish job completion events through (`POST /v1/events`, a `publish`-role key; both or neither) |
| `COMPLETION_TIMEOUT_MS` | `5000` | Budget of one completion announcement, every target, retry and address lookup together (1 000–60 000; duration forms accepted) |

## Security notes

- Network peers: `MEDIA_URL`, and when configured the completion webhook (allowlisted host, pinned public address, v2-signed) and `WEBHOOK_OUT_URL`. Signed media URLs are fetched through it whatever host they name, without redirects, with byte caps. pdfkit is never given a path or URL.
- Images must be PNG or JPEG by magic bytes; counts and sizes are capped. Images behind a false `if` are not fetched.
- Placeholders read own properties only; data cannot inject formatting. No JavaScript, links or forms are written into PDFs.
- Layout and data sizes, pages, rows, render time and concurrency are bounded, so one request cannot monopolise the process.

## Code layout

```
src/
  index.js, application.js    entry point, composition root, lifecycle, render-log retention
  config.js, db.js, types.js   configuration, schema, typedefs
  domain/
    layout-schema.js          the closed JSON schema of layouts (also in openapi.yaml)
    template-text.js          placeholders, conditions, inline markup
    render-service.js         templates, versions, render/preview, limits, concurrency, stats
    errors.js                 RenderError codes and statuses
  pdf/
    renderer.js               pdfkit drawing: blocks, tables across pages, header/footer, fonts
    images.js                 image loading and caps
    qr-code.js                QR encoder (ISO/IEC 18004, no dependencies)
  net/media-client.js         atc-media: signed image bytes, stored renders
  store/                      TemplateStore, RenderLog, JobStore
  http/                       RenderApi routes, ApiKeyAuth, Schemas, Views
fonts/                        DejaVu TTFs and their license
scripts/openapi-layout.mjs    copies the layout schema into openapi.yaml
test/                         node:test suites, with a PDF text extractor for content checks
```

## Out of scope by design

- HTML/CSS input, font upload through the API (fonts are installed by the operator in `FONTS_DIR`).
- Thai, Lao, Khmer and Burmese line breaking (they need a dictionary to find word boundaries; text in these scripts breaks at spaces only), Indic shaping beyond what the font engine does, vertical CJK text.
- Arithmetic, number or date formatting inside layouts (send formatted values).
- Fillable forms, digital signatures, encryption; PDF/A levels other than 2b (no 1a/1b, 2a/2u tagging, 3).
- Guaranteed delivery of completion events: they are best effort within `COMPLETION_TIMEOUT_MS` (use atc-webhook-out for subscriber retries); polling `GET /v1/renders/:id` stays the source of truth. Synchronous requests over `RENDER_CONCURRENCY` are still refused with 429; queued jobs wait for a slot instead.

## Right-to-left and CJK text

- **Direction**: `page.direction: "rtl"` makes the whole document right-to-left; `direction` on a `heading`, `text`, `keyValue`, `table` or `list` block overrides it for that block. Right-to-left text is right-aligned by default (`align: "left"` still works; `justify` fills every line but the last to both edges by widening the spaces between words, the last line keeps the right edge), tables draw column 1 on the right, keyValue puts the label column on the right, list markers and indents sit on the right, and the header defaults to the right edge.
- **Bidi**: every paragraph goes through the Unicode bidirectional algorithm (UAX #9: weak and neutral rules, bracket pairs, mirrored brackets), so Hebrew and Arabic read right to left while numbers and embedded Latin words keep their order, in right-to-left and left-to-right paragraphs alike. Explicit controls are honoured (X1-X10): embeddings LRE/RLE, overrides LRO/RLO, PDF, isolates LRI/RLI/FSI with PDI, up to the depth of 125; they are never drawn. Bidi classes come from Unicode properties plus tables for digits and separators. The implementation passes the Unicode conformance files BidiTest.txt and BidiCharacterTest.txt for explicit LTR and RTL paragraphs.
- **Arabic shaping**: a font with OpenType Arabic features (DejaVu has them) shapes the text itself (joining forms, lam-alef). For a FONTS_DIR family without them the service substitutes the Unicode presentation forms (isolated, initial, medial, final, lam-alef ligatures) itself.
- **CJK**: Chinese, Japanese and Korean text breaks between any two characters, except before closing punctuation (`。`, `、`, `」`, small kana, ...) and after opening brackets (`「`, `（`, ...); Latin words in the same paragraph still break at spaces. `justify` on a CJK line spaces out the characters (never after an opening bracket or before closing punctuation); the last line keeps the start edge.
- **Fallback font**: `fonts: { fallback: "<family>" }` at the top of the layout names a family (`dejavu` or a FONTS_DIR id) that draws every character the main family lacks, typically a CJK font behind a Latin one. An unknown family is `400 UNKNOWN_FONT` on save and preview. DejaVu has no CJK glyphs: install a CJK family (for example Noto Sans CJK as `.otf`/`.ttf`) in `FONTS_DIR`.
- Text without right-to-left or CJK characters, in a left-to-right block and without a fallback family, keeps the previous layout byte for byte.

Details and a full example: [examples/rtl-cjk.md](examples/rtl-cjk.md).

## PDF/A-2b

`pdfa: true` on `POST /v1/render`, `/v1/renders`, `/v1/render/preview` and `/v1/templates/:name/preview` writes an archival PDF/A-2b file: a PDF 1.7 header, an XMP metadata packet (`pdfaid:part 2`, `conformance B`, with the title, creator, producer and creation date mirrored from the info dictionary, XML-escaped), an `OutputIntents` entry (`GTS_PDFA1`) carrying an sRGB ICC profile, `/MarkInfo << /Marked false >>`, embedded TrueType fonts only, and no encryption, JavaScript, annotations, links or embedded files. Jobs report `pdfa` in their view.

**The ICC profile** is generated by this service ([`src/pdf/srgb-profile.js`](src/pdf/srgb-profile.js)) from the published IEC 61966-2-1 parameters (primaries, D65 white, the sRGB transfer curve, Bradford adaptation to the D50 connection space); no third-party profile file is bundled, so the bytes are covered by this repository's MIT license. It is an ICC v2.1 display profile (`sRGB IEC61966-2.1`); the colorants match the reference sRGB profile to four decimals.

**Limits** (documented, enforced where possible): CMYK JPEGs are refused (`422 IMAGE_UNSUPPORTED`); a PNG with an alpha channel is drawn with a soft mask and its page gets a transparency group in DeviceRGB (allowed in PDF/A-2); no JavaScript, forms or transparency effects are ever written. Text must be covered by the document's fonts: a character the font lacks is drawn with the font's `.notdef` glyph, which PDF/A forbids, so pick a `FONTS_DIR` family that covers the text. Conformance is checked structurally by the test suite; run an external validator such as veraPDF for certification. Details: [examples/pdfa.md](examples/pdfa.md).

## Completion events

With `COMPLETION_WEBHOOK_URL` + `COMPLETION_WEBHOOK_SECRET` and/or `WEBHOOK_OUT_URL` + `WEBHOOK_OUT_API_KEY`, every asynchronous job that ends announces it: `render.completed` (succeeded), `render.failed` or `render.cancelled`, with `data: { id, status, template, version, pages, bytes, mediaId, error, finishedAt }` (`mediaId` is the atc-media file id when the PDF was stored; never render data or the PDF). The webhook gets a POST signed with `X-Render-Signature: t=<unix>,v2=<hex>` over `t.POST\npath?query\nbody` (core `Signer`, verify with the shared secret and a 300 s tolerance), plus `X-Render-Event` and `X-Render-Delivery` (the event id `atc-render:<job>:<status>`); atc-webhook-out gets `POST /v1/events { type, data }` with that id as `Idempotency-Key`. Delivery is best effort inside `COMPLETION_TIMEOUT_MS`, retried on transient failures; `/metrics` counts `render_completion_events_total{result="sent|failed"}`. Details: [examples/completion-events.md](examples/completion-events.md).

Every job carries `eventStatus`: `pending` (a target is configured and the job has not finished, or the announcement is under way), `sent`, `failed` (refused, out of budget, or cut off by a crash; marked at the next start) or `disabled` (no target configured when it was submitted; jobs from before 1.42 too).

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every completed write and render is forwarded as one event (`success`, or `denied` on 403) with the calling key as actor (or, for a key in `ACTOR_KEYS`, the proven person as actor and the key in `meta.via`): `atc-render.template.create|update|delete`, `atc-render.version.create` (meta: version), `atc-render.document.render` (target: template; meta: version, store, pdfa), `atc-render.document.preview`, `atc-render.template.preview` (target: template; meta: version, sampleData), `atc-render.job.create` (target: job; meta: template, version, store, pdfa), `atc-render.job.cancel` (target: job). Render data never appears in events. Details: [examples/audit-events.md](examples/audit-events.md).

## Scaling model

**B — single-node stateful.** Templates, the render log and the asynchronous job queue are one SQLite file (`instances: 1`); rendering is bounded by `RENDER_CONCURRENCY` per process and drawn in `RENDER_WORKERS` threads. See [docs/READINESS.md](docs/READINESS.md).

## Observability

Request logs with request id and trace context; `/metrics` (templates, renders and failures by code in 24 h, average ms, pages, bytes, in-flight, busy refusals); `/v1/stats`; `/ready`. See [docs/READINESS.md](docs/READINESS.md).

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, for example 401 for a wrong key; 0 = none). A rising `dropped`, a `pending` that does not drain or a non-zero `refused_status` means audit events are being lost or delayed; alert on it.

## Backup / restore

The SQLite file at `DB_PATH` holds templates, versions and the render log; stored PDFs are in atc-media. `sqlite3 data/render.db "VACUUM INTO 'backup.db'"` takes an online copy. Restore by stopping the service, replacing the file and starting again. Migrations are not reversible.

## License

MIT, see [LICENSE](LICENSE). The fonts in `fonts/` are under their own license, see [fonts/LICENSE-DejaVu.txt](fonts/LICENSE-DejaVu.txt).
