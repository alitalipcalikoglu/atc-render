# Right-to-left and CJK documents

## A Hebrew invoice

```bash
rcurl -X POST $RENDER/v1/templates -d @- <<'JSON'
{
  "name": "invoice-he",
  "layout": {
    "page": { "direction": "rtl" },
    "footer": { "text": "עמוד {{page}} מתוך {{pages}}" },
    "blocks": [
      { "type": "heading", "text": "חשבונית {{number}}" },
      { "type": "keyValue", "items": [{ "label": "לקוח", "value": "{{customer}}" }, { "label": "תאריך", "value": "{{date}}" }] },
      { "type": "table", "rows": "lines", "columns": [
        { "header": "פריט", "value": "{{name}}" },
        { "header": "כמות", "value": "{{qty}}", "align": "left" },
        { "header": "מחיר", "value": "{{price}} ש\"ח" }
      ] },
      { "type": "text", "direction": "ltr", "text": "Reference: {{number}} (English note inside a Hebrew document)" }
    ]
  }
}
JSON
```

What to expect:

- Headings, text and the footer are right-aligned and read right to left; `120.50` and `2026-12-14` keep their digit order; a Latin product name in a cell reads left to right.
- `פריט` (column 1) is the right-most column; keyValue labels are on the right.
- `(` and `)` around Hebrew text are mirrored, so they enclose the word correctly.
- The `"direction": "ltr"` block is left-aligned; a Hebrew phrase inside it is still reordered.

## Arabic

DejaVu Sans (the default font) has Arabic glyphs and OpenType joining features, so `مرحبا بالعالم` comes out joined and right to left with no extra setting besides `direction: "rtl"`. With a FONTS_DIR family that has Arabic glyphs but no OpenType Arabic features, the service substitutes the Unicode presentation forms itself (isolated, initial, medial and final forms, lam-alef ligatures). Arabic-Indic digits (`١٢٣`) stay left to right.

## Japanese or Chinese with a fallback font

DejaVu has no CJK glyphs. Install a CJK family in `FONTS_DIR` (for example `NotoSansJP-Regular.otf` and `NotoSansJP-Bold.otf`, id `notosansjp`) and name it as the fallback, so Latin text keeps DejaVu and CJK characters come from the CJK font:

```json
{
  "fonts": { "fallback": "notosansjp" },
  "blocks": [
    { "type": "heading", "text": "請求書 Invoice {{number}}" },
    { "type": "text", "text": "日本語の文章は単語の間に空白がないため、どこでも改行できます。" }
  ]
}
```

Lines break between any two CJK characters, never before `。` `、` `」` or small kana and never after `「` `（`. Alternatively set `page.font` to the CJK family to draw everything with it.

`"align": "justify"` on that text block spreads each full line between characters to both margins; the gaps after `「` and before `。` or `」` stay closed.

## Isolating inserted values

A customer name inserted into a Hebrew sentence can pull the punctuation after it to the wrong side. Wrap the placeholder in FSI (U+2068) and PDI (U+2069): the value takes its own direction and counts as one neutral to the sentence around it.

```json
{ "type": "text", "direction": "rtl", "align": "justify", "text": "הלקוח \u2068{{customer}}\u2069 שילם 120 ש\"ח." }
```

With `customer` = `ACME Ltd.` the line reads (left to right on the page) `.ח"ש 120 םליש ACME Ltd. חוקלה`: the period of `Ltd.` stays after the name. Without the isolate the period sits between the right-to-left words and lands on the name's left: `... םליש .ACME Ltd חוקלה`. The controls are not drawn. In a JSON body write them as `\u2068` / `\u2069` escapes.

## Errors and pitfalls

| Situation | Result |
|---|---|
| `fonts.fallback` or `page.font` not installed | `400 UNKNOWN_FONT` (save, preview and render) |
| `direction` other than `ltr` / `rtl` | `400 VALIDATION_FAILED` |
| A character neither family has | drawn as the font's empty box (`.notdef`); with `pdfa: true` that breaks conformance |

- Thai, Lao, Khmer and Burmese do not break between words (they need a dictionary): they wrap at spaces only. Not supported.
- Explicit bidi controls work as UAX #9 defines them: LRE/RLE embed, LRO/RLO override, PDF closes them, LRI/RLI/FSI ... PDI isolate (FSI takes the direction of the first strong character inside). Prefer isolates for inserted values such as `{{name}}`: they keep the inserted text from pulling the neighbouring punctuation or digits to its side. Nesting stops at depth 125; the controls are never drawn. LRM (U+200E) and RLM (U+200F) still work for single neutral characters.
- `justify` fills every line but a paragraph's last to both edges: right-to-left (and other word-separated) lines widen the spaces between words, so they still end at the right edge; CJK lines spread the slack between characters except after an opening bracket (`「`, `（`) or before closing punctuation (`。`, `、`, `」`). A line with nowhere to stretch, and the last line, keep the start edge.
- Fonts with GSUB/GPOS tables are shaped by the font engine; check the result with your font before going live.
