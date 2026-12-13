# Templates and versions

```bash
rcurl -X POST $RENDER/v1/templates -d '{ "name": "invoice", "description": "Invoices", "layout": { "blocks": [ { "type": "text", "text": "v1" } ] }, "note": "first draft" }'
# 201 { "template": { "name": "invoice", "latestVersion": 1, ... } }

rcurl -X POST $RENDER/v1/templates/invoice/versions -d '{ "layout": { "blocks": [ { "type": "text", "text": "v2" } ] }, "note": "new wording" }'
# 201 { "version": { "version": 2, "note": "new wording", "layout": { ... } } }

rcurl $RENDER/v1/templates/invoice                 # template + versions (newest first, no layouts)
rcurl $RENDER/v1/templates/invoice/versions/1      # one version with its layout
rcurl -X PATCH $RENDER/v1/templates/invoice -d '{ "description": "Customer invoices" }'
```

Versions are immutable: changing a layout always publishes a new number, and renders without `version` use the latest. Pin a version in callers that must not change (`{ "template": "invoice", "version": 2 }`); unpin to follow the latest. Versions beyond `MAX_VERSIONS` (100) are pruned, oldest first; numbers are never reused.

```bash
rcurl -X DELETE $RENDER/v1/templates/invoice      # 204: the template and every version
```

Deleting does not touch PDFs already stored in media.

## Preview a stored version with sample data

Keep example data with a version (`sampleData`, any object up to `MAX_DATA_BYTES`) so designers and the console can preview it without knowing what a real caller sends:

```bash
rcurl -X POST $RENDER/v1/templates/invoice/versions -d '{
  "layout": { "blocks": [ { "type": "heading", "text": "Fatura {{no}}" }, { "type": "text", "text": "Müşteri: {{customer}}" } ] },
  "note": "with sample", "sampleData": { "no": "F-2026-0001", "customer": "Ayşe Yılmaz" } }'

rcurl $RENDER/v1/templates/invoice/versions/3      # ... "sampleData": { "no": "F-2026-0001", ... }
```

Preview it (role `write`): `{}` renders the latest version with its stored sample; `version` picks another; `data` replaces the sample.

```bash
rcurl -X POST $RENDER/v1/templates/invoice/preview -d '{}' -o preview.pdf
rcurl -X POST $RENDER/v1/templates/invoice/preview -d '{ "version": 2, "data": { "no": "F-9", "customer": "Can" } }' -o preview.pdf
```

The answer is the PDF with `x-render-version` (the version drawn) and `x-render-sample-data: true|false`. Nothing is stored: no job, no media file, no idempotency record; the render log counts it under the template. A version without `sampleData` renders with an empty object (placeholders print nothing).

Pitfalls:

- `sampleData` belongs to one version: publishing a new version without it leaves the new one without sample data.
- Previews have their own limit, `PREVIEW_RATE_LIMIT_MAX` (60 per minute per key), on top of `RATE_LIMIT_MAX`; above it the answer is `429 RATE_LIMITED`. They take a render slot like any render (`429 BUSY`).
- The body must be a JSON object (send `{}` for "latest, stored sample"); unknown fields such as `store` are `400 VALIDATION_FAILED`.
