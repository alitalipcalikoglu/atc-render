# render examples

Scenario-driven walkthroughs of every feature. Requests to `/v1/*` need `Authorization: Bearer <secret>` from `RENDER_API_KEYS`. Base URL below is `http://localhost:3015`.

| Example | Shows |
|---|---|
| [Layouts and blocks](layouts.md) | Page setup, header/footer with page-number styles (`decimal`/`roman`/`alpha`, `startAt`, format), every block type, nested lists, table rows with `colspan`, placeholders, markup, `if` |
| [Invoice](invoice.md) | A Turkish invoice: company block, key/value details, line-item table, totals, QR payment link |
| [Certificate](certificate.md) | Landscape A4, centred text, a logo from atc-media, conditional honours line |
| [Report with a long table](report.md) | Table across many pages with repeated header and zebra rows, page numbers |
| [Templates and versions](templates.md) | Creating, publishing immutable versions, rendering an older version, deleting, previewing a version with its stored `sampleData` |
| [Rendering and storing](rendering.md) | Direct PDF download, `store: true` into media with a signed URL, previews of unsaved layouts |
| [Right-to-left and CJK](rtl-cjk.md) | `page.direction`, block `direction`, bidi, Arabic shaping, CJK line breaking, `fonts.fallback`; Thai not supported |
| [PDF/A-2b](pdfa.md) | `pdfa: true`: archival output with XMP, sRGB output intent (profile generated in-repo), embedded fonts; limits |
| [Asynchronous renders](async-renders.md) | Queue a large document, poll, download or store in media, re-sign a stored URL, automatic media storage of big PDFs, queue limits, retention |
| [Completion events](completion-events.md) | `render.completed` / `failed` / `cancelled` to a signed webhook or atc-webhook-out, signature check, delivery rules |
| [Errors and limits](limits.md) | Validation paths, 422 with block paths, page/data/image caps, timeouts, 429 |
| [Fonts and languages](fonts.md) | The embedded DejaVu family, Turkish and other scripts, mono text, your own families in `FONTS_DIR` |
| [API keys and roles](keys-and-roles.md) | Read renders, write designs |
| [Operations](operations.md) | Health, readiness, metrics, stats, PM2, Docker |
| [Audit events](audit-events.md) | Which actions are forwarded to the audit service |

Set up once for the examples:

```bash
export RENDER=http://localhost:3015
export KEY=<a readwrite secret from RENDER_API_KEYS>
alias rcurl='curl -s -H "Authorization: Bearer $KEY" -H "Content-Type: application/json"'
```
