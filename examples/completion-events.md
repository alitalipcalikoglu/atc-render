# Completion events

Instead of polling `GET /v1/renders/:id`, let the service announce every asynchronous job that ends: `render.completed` (succeeded), `render.failed` and `render.cancelled`. Two targets, each optional and independent.

## A signed webhook to one receiver

```bash
# .env
COMPLETION_WEBHOOK_URL=https://billing.example.com/hooks/render
COMPLETION_WEBHOOK_SECRET=<openssl rand -hex 32>
# Optional: the host allowlist (default: the URL's own host) and private receivers on your network.
COMPLETION_WEBHOOK_ALLOWED_HOSTS=example.com
COMPLETION_WEBHOOK_ALLOW_PRIVATE=false
```

Queue a job as usual (`POST /v1/renders`). When it ends, the receiver gets:

```http
POST /hooks/render HTTP/1.1
content-type: application/json
user-agent: atc-render
x-render-event: render.completed
x-render-delivery: atc-render:rnd_mv7q2b1k9c4e7a0d3f6b2e81:succeeded
x-render-signature: t=1792137600,v2=5f0c…

{ "id": "atc-render:rnd_mv7q2b1k9c4e7a0d3f6b2e81:succeeded", "type": "render.completed", "createdAt": "2026-10-16T08:00:04.000Z",
  "data": { "id": "rnd_mv7q2b1k9c4e7a0d3f6b2e81", "status": "succeeded", "template": "monthly-report", "version": 4,
            "pages": 37, "bytes": 412883, "mediaId": null, "error": null, "finishedAt": "2026-10-16T08:00:04.000Z" } }
```

- `mediaId` is the atc-media file id when the PDF was stored (`store: true`, or larger than `RENDER_INLINE_MAX_BYTES`); otherwise download it from `/v1/renders/<id>/pdf`, or sign a fresh media URL with `/v1/renders/<id>/url`.
- `render.failed` carries `error: { code }` (`TOO_MANY_PAGES`, `RENDER_TIMEOUT`, …; the message stays on the job). `render.cancelled` has `pages`, `bytes` and `mediaId` null.
- Render data and the PDF are never sent.

### Verify the signature

`v2 = HMAC-SHA256(secret, "<t>.POST\n<path?query>\n<raw body>")`, hex. With the platform's core package:

```js
import { Signer } from '@atc-web/atc-service-core/http';
const ok = Signer.verify([process.env.RENDER_HOOK_SECRET], rawBody, req.headers['x-render-signature'],
  { scope: { method: 'POST', path: req.url }, toleranceSec: 300 });
```

Reject anything that does not verify, and deduplicate by `x-render-delivery` (a retry repeats the same id).

## Through atc-webhook-out

```bash
WEBHOOK_OUT_URL=https://webhook-out.internal:3009
WEBHOOK_OUT_API_KEY=<a publish-role key of atc-webhook-out>
```

Each event is published as `POST /v1/events { "type": "render.completed", "data": { … } }` with the event id as `Idempotency-Key`, so atc-webhook-out stores it once and fans it out to every subscription of `render.*`, with its own signatures, retries and delivery history.

## Delivery

- Best effort: transient failures (network, 408/425/429/5xx) are retried with backoff inside `COMPLETION_TIMEOUT_MS` (default 5 s) for all targets together. The webhook's address lookup counts against the same budget: a DNS resolver that does not answer in time ends the announcement as a timeout and nothing is sent. A failure is logged and counted in `render_completion_events_total{result="failed"}`; the job's status never changes.
- Each job shows the outcome as `eventStatus` (`GET /v1/renders/:id` and the list): `pending` (a target is configured and the job has not finished, or the announcement is under way), `sent` (every target accepted it), `failed` (refused, out of budget, or cut off by a crash; marked at the next start), `disabled` (no target was configured when the job was submitted; also jobs from before 1.42).
- The webhook host must be on the allowlist; its address is resolved and checked at every delivery (public addresses only unless `COMPLETION_WEBHOOK_ALLOW_PRIVATE=true`) and pinned for the connection, so DNS cannot redirect it to an internal service. `http://` only with `ALLOW_INSECURE_URLS=true` (a local install).
- On shutdown the service waits for announcements in flight; `COMPLETION_TIMEOUT_MS` is part of the shutdown budget (`kill_timeout` 45 s).
- `GET /v1/info` lists `completion-events` among the capabilities when a target is configured.

## Pitfalls

- A receiver that answers slowly holds the announcement, not the job: the job is already `succeeded` when the event is sent.
- Events are not replayed after a failure; poll the job (or use atc-webhook-out, which retries per subscriber) when every event matters.
