# Layouts and blocks

A layout is JSON: optional `page`, `header`, `footer`, and an ordered `blocks` list. The schema is `components.schemas.Layout` in [openapi.yaml](../openapi.yaml); anything not in it is rejected.

```json
{
  "page": { "size": "A4", "orientation": "portrait", "margins": { "top": 56, "right": 56, "bottom": 56, "left": 56 }, "fontSize": 10 },
  "header": { "text": "{{company.name}}", "align": "right" },
  "footer": { "text": "Sayfa {{page}} / {{pages}}", "align": "center" },
  "blocks": [ { "type": "heading", "level": 1, "text": "Fatura {{number}}" } ]
}
```

Sizes `A4`, `Letter`, `A5`; margins in points (18–144, 72 pt = 1 inch). Header and footer are drawn in the top and bottom margins of every page; `{{page}}` and `{{pages}}` are the page number and total.

## Page numbers

`pageNumbers` sets how `{{page}}` and `{{pages}}` print, and adds `{{pageNumber}}`, the `format` string with `{n}` (this page) and `{total}` (the last page's number) filled in:

```json
{
  "pageNumbers": { "style": "roman", "startAt": 1, "format": "Sayfa {n} / {total}", "uppercase": false },
  "footer": { "text": "{{pageNumber}}", "align": "center" },
  "blocks": [ … ]
}
```

| Field | Values | Default |
|---|---|---|
| `style` | `decimal` (1 2 3), `roman` (i ii iii; past 3999 decimal), `alpha` (a … z, aa, ab …) | `decimal` |
| `startAt` | the first page's number, 1–100000 (a chapter printed separately starts at 41) | `1` |
| `format` | text with `{n}` and `{total}`, up to 100 characters | `Page {n} of {total}` |
| `uppercase` | `true` prints `IV`, `AB` | `false` |

With `startAt: 41` on a 3-page document `{{pages}}` (and `{total}`) is `43`, the last number printed, not the page count.

## Blocks

| Block | Fields |
|---|---|
| `heading` | `text`, `level` 1–3, `align`, `color` (`#RRGGBB`) |
| `text` | `text` with `**bold**` and `_italic_`, or `runs: [{ text, bold, italic, mono, color }]`; `align` (also `justify`), `fontSize`, `color` |
| `keyValue` | `items: [{ label, value, if }]`, `labelWidth` (fraction of the width, default 0.35) |
| `table` | `rows` (data path of an array), `columns: [{ header, value, width, align }]`, `zebra`, `fontSize`, `empty` (text when there are no rows), `headerRows` / `footerRows` (static rows with `colspan`, below) |
| `list` | `items` (strings or `{ text, items, ordered, if }`, nested up to 4 levels), `ordered`, `fontSize`, `color` |
| `image` | `fileId` (atc-media) **or** `data` (base64 PNG/JPEG); `width`, `height`, `align` |
| `qr` | `value`, `size` (40–400 pt), `align` |
| `divider` | `color` |
| `spacer` | `height` (pt) |
| `pageBreak` | – |

Every block (and every `keyValue` item) may carry `if`: a data path rendered only when it is truthy (non-empty string or array, non-zero number, `true`); `"if": "!paid"` negates.

## Tables: spanning header and footer rows

`headerRows` are drawn above the column headers and repeated with them on every page; `footerRows` close the table after the last data row (totals). Each row is `{ cells: [{ text, colspan, align, bold }] }`; the `colspan`s of a row must add up to the number of columns, or saving or previewing the layout answers `400 INVALID_LAYOUT` with `details.block` naming the row (`blocks[2].footerRows[0]`). Cell text takes placeholders from the data (not from a row).

```json
{ "type": "table", "rows": "items",
  "columns": [ { "header": "Ürün", "value": "{{name}}" }, { "header": "Adet", "value": "{{qty}}" }, { "header": "Tutar", "value": "{{total}}", "align": "right" } ],
  "headerRows": [ { "cells": [ { "text": "Sipariş {{order}}", "colspan": 2 }, { "text": "TL", "align": "right" } ] } ],
  "footerRows": [ { "cells": [ { "text": "Toplam", "colspan": 2, "bold": true }, { "text": "{{sum}}", "align": "right", "bold": true } ] } ] }
```

Header row cells are bold unless `"bold": false`; footer row cells are regular unless `"bold": true`.

## Lists

```json
{ "type": "list", "ordered": true, "items": [
  "Sözleşmeyi okuyun",
  { "text": "**Belgeleri** hazırlayın", "items": [ "Kimlik", { "text": "Adres", "items": [ "e-Devlet çıktısı" ] } ] },
  { "text": "Kargo seçenekleri", "ordered": false, "items": [ "Standart", "Hızlı" ] },
  { "text": "Kurumsal indirim", "if": "corporate" }
] }
```

Markers per level: ordered `1.` `a.` `i.` `1)`, bulleted `•` `◦` `▪` `–`; each level is indented. A nested `items` list inherits `ordered` unless the item sets its own. Item text takes placeholders and `**bold**` / `_italic_`; an item with a false `if` is skipped and not counted. Items nest at most 4 levels (a fifth is `400 VALIDATION_FAILED`), 200 per level.

## Placeholders

`{{path}}` reads `data` by dot path (`{{customer.address.city}}`, `{{items.0.name}}`). Missing values print nothing. Inside a table column, a path is looked up in the row first and then in the whole data: `{{name}}` is the row's name, `{{currency}}` can come from the top level. Only own properties are read; `{{constructor}}` and the like print nothing.

Markup is applied to the layout text before placeholders are filled, so data containing `**` or `_` is printed literally and never changes formatting. `_italic_` needs word boundaries: `snake_case_word` stays as it is.

## Pitfalls

- A `text` block needs `text` or `runs`; an `image` exactly one of `fileId` and `data`.
- There is no arithmetic or number formatting: send values formatted (`"1.250,00 ₺"`).
- A table row taller than a page is an error (`RENDER_FAILED`, `blocks[n].rows[i]`). A `keyValue` value taller than a page is not: it continues in its column on the next pages.
