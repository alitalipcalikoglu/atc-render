# Asynchronous renders

A synchronous `POST /v1/render` holds the HTTP request until the PDF is drawn and answers `429 BUSY` when every `RENDER_CONCURRENCY` slot is taken. For large reports, batch runs or callers with short timeouts, queue the render instead.

## Queue a job

Same body as `/v1/render`, role `read`:

```bash
curl -X POST "$RENDER/v1/renders" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{ "template": "monthly-report", "data": { "month": "2026-09", "rows": [ … ] }, "filename": "report-2026-09" }'
```

`202` with a `location: /v1/renders/<id>` header:

```json
{ "job": { "id": "rnd_mv7q2b1k9c4e7a0d3f6b2e81", "status": "queued", "template": "monthly-report", "version": 4, "filename": "report-2026-09.pdf", "store": false,
  "createdBy": "billing", "createdAt": "2026-10-16T08:00:00.000Z", "startedAt": null, "finishedAt": null, "pages": null, "bytes": null, "attempts": 0, "retryAt": null, "error": null, "eventStatus": "disabled", "result": null } }
```

The template version is pinned now: publishing version 5 while the job waits does not change it. Template, data size and `store` without media are checked at submit and answer the same errors as `/v1/render`.

## Poll

```bash
curl "$RENDER/v1/renders/rnd_mv7q2b1k9c4e7a0d3f6b2e81" -H "Authorization: Bearer $KEY"
```

`status` moves `queued` → `running` → `succeeded` or `failed`. Poll every one or two seconds; a job never takes longer than `RENDER_TIMEOUT_MS` once it runs.

Succeeded:

```json
{ "job": { "id": "rnd_mv7q2b1k9c4e7a0d3f6b2e81", "status": "succeeded", "pages": 37, "bytes": 412883, "result": { "download": "/v1/renders/rnd_mv7q2b1k9c4e7a0d3f6b2e81/pdf" }, "…": "…" } }
```

Failed (the same codes as synchronous renders, e.g. `TOO_MANY_PAGES` with the block path in the message):

```json
{ "job": { "id": "rnd_mv7q2b1k9c4e7a0d3f6b2e81", "status": "failed", "error": { "code": "TOO_MANY_PAGES", "message": "the document would exceed MAX_PAGES (50)" }, "result": null, "…": "…" } }
```

### Temporary failures

When atc-media is down or no render thread gets free in time, the job is not lost. It goes back to the queue and runs again after 10 s, 1 min, 5 min, 15 min and 30 min; only then does it fail:

```json
{ "job": { "id": "rnd_mv7q2b1k9c4e7a0d3f6b2e81", "status": "queued", "attempts": 2, "retryAt": "2026-10-16T08:01:12.000Z", "error": { "code": "MEDIA_ERROR", "message": "atc-media unreachable: fetch failed" }, "…": "…" } }
```

`error` is the last failure while the job waits and is `null` again once it succeeds. Keep polling on `status`, not on `error`. A refusal (`4xx` from media, a layout error) is final at once.

## Download

```bash
curl -OJ "$RENDER/v1/renders/rnd_mv7q2b1k9c4e7a0d3f6b2e81/pdf" -H "Authorization: Bearer $KEY"
```

Before the job succeeds this answers `409 JOB_NOT_READY` with `details.status`.

## Store in media instead

With `"store": true` the finished PDF goes to atc-media as a private file and the job keeps only its id:

```json
"result": { "fileId": "8a4e…", "url": "https://media.example.com/files/8a4e…/original?exp=…&sig=…", "expiresAt": "2026-10-16T08:05:12.000Z" }
```

The URL expires after `DOWNLOAD_TTL_SEC`. Ask for a fresh one later (same key, role `read`):

```bash
curl "$RENDER/v1/renders/rnd_mv7q2b1k9c4e7a0d3f6b2e81/url" -H "Authorization: Bearer $KEY"
```

```json
{ "fileId": "8a4e…", "url": "https://media.example.com/files/8a4e…/original?exp=…&sig=…", "expiresAt": "2026-10-16T09:41:03.000Z" }
```

The new URL is kept on the job too. A job whose PDF is kept here answers `409 INVALID_STATE` (download it from `/pdf`); a job that has not succeeded answers `409 JOB_NOT_READY`; media down is `502 MEDIA_ERROR`.

### Big PDFs go to media automatically

With media configured, a job PDF larger than `RENDER_INLINE_MAX_BYTES` (8 MiB by default) is stored in atc-media even without `"store": true`: the job's `result` then carries `fileId` and `url` like a stored job, and `/pdf` answers `409 JOB_NOT_READY` with `details.fileId`. This keeps large documents out of the SQLite file. Without media, every PDF stays inline (at most `MAX_PDF_BYTES`).

## List

```bash
curl "$RENDER/v1/renders?status=failed&limit=20" -H "Authorization: Bearer $KEY"
```

The answer is `{ items, nextCursor }`; pass `nextCursor` back as `&cursor=` for older jobs. The cursor is opaque; an edited one is `400 INVALID_CURSOR`.

Only the submitting key sees its jobs; another key gets `404 JOB_NOT_FOUND`.

## Cancel

```bash
curl -X POST "$RENDER/v1/renders/rnd_mv7q2b1k9c4e7a0d3f6b2e81/cancel" -H "Authorization: Bearer $KEY"
```

A `queued` or `running` job is cancelled (`{ job }` with `status: "cancelled"`, role `write`). A running render stops at once: the worker thread drawing it is terminated and a fresh one takes its place, and an upload to media in progress is aborted. If media had already stored the file, it is deleted about five minutes later: uploads carry the job id as a tag (`GET /v1/files?tag=<job id>` in atc-media). The render's late outcome never overwrites the cancel, and `/v1/stats` counts it under `errors.CANCELLED`. A finished job answers `409 INVALID_STATE`. Cancelled jobs stay in the list until retention removes them.

## Limits and retention

- `RENDER_JOB_CONCURRENCY` (default 1) jobs are drawn at once; each takes one of the `RENDER_CONCURRENCY` slots and the setting must be lower than `RENDER_CONCURRENCY` (startup refuses otherwise), so synchronous renders always keep at least one slot. When synchronous renders hold every slot, a job waits and retries; it does not fail.
- `RENDER_QUEUE_MAX` (default 100) queued plus running jobs; above that `POST /v1/renders` answers `429 QUEUE_FULL`.
- Finished jobs, including their PDFs, are deleted `RENDER_JOB_HOURS` (default 24) after they finish, by the hourly retention pass. Download or store before then.
- Jobs are in SQLite: a crash re-queues jobs that were running (after 10 s, then 1 min). A job that was running all three times the process died fails with `INTERRUPTED`.
- Jobs waiting for a new try count toward `RENDER_QUEUE_MAX`.
- Run one instance per database; two instances on one file would both draw the queue.
- `GET /v1/stats` has `jobs: { queued, running, succeeded, failed, concurrency, queueMax }`; `/metrics` has `render_jobs{status}`.
