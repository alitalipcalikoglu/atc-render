/**
 * JSON Schema of a layout. Used as the request-body schema wherever a layout is accepted, so an
 * invalid layout is a 400 whose `details[].path` names the offending block (e.g. `/layout/blocks/3/level`).
 */
export class LayoutSchema {
  static PATH = '^!?[A-Za-z_$][A-Za-z0-9_$]*(\\.[A-Za-z0-9_$]+){0,15}$';
  static text = { type: 'string', maxLength: 10_000 };
  static align = { type: 'string', enum: ['left', 'center', 'right'] };
  static color = { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' };
  static cond = { type: 'string', pattern: LayoutSchema.PATH, description: 'Render the block only when this data path is truthy; prefix ! to negate.' };

  /** @param {string} type @param {string[]} required @param {Record<string, object>} props */
  static block(type, required, props) {
    return { type: 'object', additionalProperties: false, required: ['type', ...required], properties: { type: { const: type }, if: LayoutSchema.cond, ...props } };
  }

  static run = {
    type: 'object', additionalProperties: false, required: ['text'],
    properties: { text: LayoutSchema.text, bold: { type: 'boolean' }, italic: { type: 'boolean' }, mono: { type: 'boolean' }, color: LayoutSchema.color },
  };

  /** A static cell of a table's extra header or footer row; `colspan` columns wide. */
  static cell = {
    type: 'object', additionalProperties: false, required: ['text'],
    properties: { text: LayoutSchema.text, colspan: { type: 'integer', minimum: 1, maximum: 20 }, align: LayoutSchema.align, bold: { type: 'boolean' } },
  };

  static extraRows = { type: 'array', minItems: 1, maxItems: 10, items: { type: 'object', additionalProperties: false, required: ['cells'], properties: { cells: { type: 'array', minItems: 1, maxItems: 20, items: LayoutSchema.cell } } } };

  static LIST_DEPTH = 4;

  /**
   * List items nest to {@link LayoutSchema.LIST_DEPTH} levels: an item is a string or `{ text, items?, ordered?, if? }`,
   * and items of the deepest level cannot have children.
   * @param {number} depth 1-based level of the items this schema describes.
   * @returns {object}
   */
  static listItems(depth) {
    const props = { text: LayoutSchema.text, if: LayoutSchema.cond, ordered: { type: 'boolean' }, ...(depth < LayoutSchema.LIST_DEPTH ? { items: LayoutSchema.listItems(depth + 1) } : {}) };
    return { type: 'array', minItems: 1, maxItems: 200, items: { oneOf: [LayoutSchema.text, { type: 'object', additionalProperties: false, required: ['text'], properties: props }] } };
  }

  static fontId = { type: 'string', pattern: '^[a-z0-9][a-z0-9_]{0,47}$', description: 'A FONTS_DIR family id (GET /v1/fonts); default DejaVu Sans.' };

  static direction = { type: 'string', enum: ['ltr', 'rtl'], description: 'Base text direction; default the page direction (ltr).' };

  static blocks = [
    LayoutSchema.block('heading', ['text'], { level: { type: 'integer', enum: [1, 2, 3] }, text: LayoutSchema.text, align: LayoutSchema.align, color: LayoutSchema.color, direction: LayoutSchema.direction }),
    LayoutSchema.block('text', [], {
      text: LayoutSchema.text,
      runs: { type: 'array', minItems: 1, maxItems: 200, items: LayoutSchema.run },
      align: { type: 'string', enum: ['left', 'center', 'right', 'justify'] },
      fontSize: { type: 'number', minimum: 6, maximum: 36 },
      color: LayoutSchema.color,
      direction: LayoutSchema.direction,
    }),
    LayoutSchema.block('keyValue', ['items'], {
      items: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', additionalProperties: false, required: ['label', 'value'], properties: { label: LayoutSchema.text, value: LayoutSchema.text, if: LayoutSchema.cond } } },
      labelWidth: { type: 'number', minimum: 0.1, maximum: 0.7 },
      direction: LayoutSchema.direction,
    }),
    LayoutSchema.block('table', ['rows', 'columns'], {
      rows: { type: 'string', pattern: '^[A-Za-z_$][A-Za-z0-9_$]*(\\.[A-Za-z0-9_$]+){0,15}$', description: 'Data path of an array; each element is one row.' },
      columns: {
        type: 'array', minItems: 1, maxItems: 20,
        items: { type: 'object', additionalProperties: false, required: ['header', 'value'], properties: { header: LayoutSchema.text, value: LayoutSchema.text, width: { type: 'number', minimum: 0.1, maximum: 100 }, align: LayoutSchema.align } },
      },
      zebra: { type: 'boolean' },
      fontSize: { type: 'number', minimum: 6, maximum: 18 },
      empty: LayoutSchema.text,
      headerRows: { ...LayoutSchema.extraRows, description: 'Static rows above the column headers, repeated on every page; cells span columns with colspan (the spans of a row add up to the column count).' },
      footerRows: { ...LayoutSchema.extraRows, description: 'Static rows after the data rows (totals); cells span columns with colspan.' },
      direction: LayoutSchema.direction,
    }),
    LayoutSchema.block('image', [], {
      fileId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_.:-]+$' },
      data: { type: 'string', minLength: 8, maxLength: 4_000_000, pattern: '^[A-Za-z0-9+/=\\s]+$' },
      width: { type: 'number', minimum: 8, maximum: 2_000 },
      height: { type: 'number', minimum: 8, maximum: 2_000 },
      align: LayoutSchema.align,
    }),
    LayoutSchema.block('qr', ['value'], { value: { type: 'string', minLength: 1, maxLength: 2_000 }, size: { type: 'number', minimum: 40, maximum: 400 }, align: LayoutSchema.align }),
    LayoutSchema.block('divider', [], { color: LayoutSchema.color }),
    LayoutSchema.block('spacer', ['height'], { height: { type: 'number', minimum: 1, maximum: 800 } }),
    LayoutSchema.block('pageBreak', [], {}),
    LayoutSchema.block('list', ['items'], {
      ordered: { type: 'boolean', description: 'Numbered (1. a. i. 1)) instead of bullets; a nested item list may override it.' },
      items: LayoutSchema.listItems(1),
      fontSize: { type: 'number', minimum: 6, maximum: 36 },
      color: LayoutSchema.color,
      direction: LayoutSchema.direction,
    }),
  ];

  static margin = { type: 'number', minimum: 18, maximum: 144 };
  static band = { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', maxLength: 500 }, align: LayoutSchema.align } };

  static {
    const [, text, , , image] = LayoutSchema.blocks;
    Object.assign(text, { anyOf: [{ required: ['text'] }, { required: ['runs'] }] });
    Object.assign(image, { oneOf: [{ required: ['fileId'] }, { required: ['data'] }] });
  }

  static layout = {
    type: 'object', additionalProperties: false, required: ['blocks'],
    properties: {
      page: {
        type: 'object', additionalProperties: false,
        properties: {
          size: { type: 'string', enum: ['A4', 'Letter', 'A5'] },
          orientation: { type: 'string', enum: ['portrait', 'landscape'] },
          margins: { type: 'object', additionalProperties: false, properties: { top: LayoutSchema.margin, right: LayoutSchema.margin, bottom: LayoutSchema.margin, left: LayoutSchema.margin } },
          fontSize: { type: 'number', minimum: 6, maximum: 18 },
          font: LayoutSchema.fontId,
          direction: { ...LayoutSchema.direction, description: 'Base text direction of the document (blocks may override it); rtl right-aligns text, puts table column 1 and list markers on the right and applies the Unicode bidi algorithm.' },
        },
      },
      fonts: {
        type: 'object', additionalProperties: false,
        properties: { fallback: { ...LayoutSchema.fontId, description: 'Family that draws characters the main font lacks (a CJK family, for example): `dejavu` or a FONTS_DIR id.' } },
      },
      header: LayoutSchema.band,
      footer: LayoutSchema.band,
      pageNumbers: {
        type: 'object', additionalProperties: false,
        description: 'How {{page}} and {{pages}} print in the header and footer, and {{pageNumber}}: the format with {n} and {total} filled in.',
        properties: {
          style: { type: 'string', enum: ['decimal', 'roman', 'alpha'] },
          startAt: { type: 'integer', minimum: 1, maximum: 100_000 },
          format: { type: 'string', minLength: 1, maxLength: 100 },
          uppercase: { type: 'boolean', description: 'Roman and alpha numbers in capitals (IV, D) instead of i, iv, d.' },
        },
      },
      blocks: { type: 'array', minItems: 1, maxItems: 1_000, items: { oneOf: LayoutSchema.blocks } },
    },
  };
}
