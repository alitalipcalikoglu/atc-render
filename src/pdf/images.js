import { createInflate } from 'node:zlib';
import { RenderError } from '../domain/errors.js';

/**
 * Loads image blocks before drawing: base64 PNG/JPEG from the layout or an atc-media file by id.
 * Enforces the per-image, per-document count and byte caps, and accepts PNG and JPEG only (what
 * the PDF writer supports), checked by magic bytes.
 */
export class ImageLoader {
  /**
   * @param {{ media: import('../net/media-client.js').MediaClient|null, limits: import('../types.js').Limits }} deps
   */
  constructor({ media, limits }) {
    this.media = media;
    this.limits = limits;
  }

  /**
   * Pixel size from the header (PNG IHDR; the first JPEG SOF segment), or null when it cannot be read.
   * The byte cap alone does not bound decoding: a 2 MiB PNG can be 20 000 x 20 000 pixels.
   * @param {Buffer} b @param {'png'|'jpeg'} kind
   * @returns {{ width: number, height: number }|null}
   */
  static dimensions(b, kind) {
    if (kind === 'png') return b.length >= 24 && b.toString('latin1', 12, 16) === 'IHDR' ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) } : null;
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
      const len = b.readUInt16BE(i + 2);
      const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (sof) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      if (marker === 0xda || marker === 0xd9) return null; // scan data or end before any frame header
      i += 2 + len;
    }
    return null;
  }

  /**
   * Colour facts PDF/A cares about: whether a PNG has an alpha channel or a tRNS chunk (drawn with a soft
   * mask, i.e. transparency) and whether a JPEG is CMYK (four components: a device colour space the sRGB
   * output intent does not cover).
   * @param {Buffer} b @returns {{ alpha: boolean, cmyk: boolean }}
   */
  static colour(b) {
    const kind = ImageLoader.kind(b);
    if (kind === 'png') {
      const type = b.length > 25 ? b[25] : 0;
      let alpha = type === 4 || type === 6;
      for (let i = 8; !alpha && i + 8 <= b.length;) {
        const len = b.readUInt32BE(i);
        const name = b.toString('latin1', i + 4, i + 8);
        if (name === 'tRNS') alpha = true;
        if (name === 'IDAT' || name === 'IEND') break;
        i += 12 + len;
      }
      return { alpha, cmyk: false };
    }
    if (kind === 'jpeg') {
      let i = 2;
      while (i + 9 < b.length && b[i] === 0xff) {
        const marker = b[i + 1];
        if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
        const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (sof) return { alpha: false, cmyk: b[i + 9] === 4 };
        if (marker === 0xda || marker === 0xd9) break;
        i += 2 + b.readUInt16BE(i + 2);
      }
    }
    return { alpha: false, cmyk: false };
  }

  /** Samples per pixel by PNG colour type. */
  static CHANNELS = Object.freeze(/** @type {Record<number, number>} */ ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }));

  /** The seven interlace passes: first column, first row, column step, row step. */
  static ADAM7 = Object.freeze([[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]);

  /**
   * The compressed pixel data of a PNG and the size its header says it unpacks to, or null when the
   * file is malformed. Exactly one header, in front: a second one would replace the size checked here.
   * @param {Buffer} b @returns {{ data: Buffer[], size: number }|null}
   */
  static pngData(b) {
    /** @type {Buffer[]} */ const data = [];
    let size = -1;
    for (let i = 8; i + 12 <= b.length;) {
      const len = b.readUInt32BE(i);
      const name = b.toString('latin1', i + 4, i + 8);
      const at = i + 8;
      if (at + len + 4 > b.length || (name === 'IHDR') !== (i === 8)) return null;
      if (name === 'IHDR') {
        const channels = ImageLoader.CHANNELS[b[at + 9]];
        if (len !== 13 || !channels || b[at + 12] > 1) return null;
        const bits = channels * b[at + 8];
        const pass = (/** @type {number} */ w, /** @type {number} */ h) => (w > 0 && h > 0 ? h * (1 + Math.ceil((w * bits) / 8)) : 0);
        const [w, h] = [b.readUInt32BE(at), b.readUInt32BE(at + 4)];
        size = b[at + 12] === 0 ? pass(w, h) : ImageLoader.ADAM7.reduce((sum, [x, y, dx, dy]) => sum + pass(Math.ceil((w - x) / dx), Math.ceil((h - y) / dy)), 0);
      } else if (name === 'IDAT') data.push(b.subarray(at, at + len));
      else if (name === 'IEND') return data.length ? { data, size } : null;
      i = at + len + 4;
    }
    return null;
  }

  /**
   * Unpack pixel data once without keeping it, and stop at the first byte over `size`: the PDF writer
   * unpacks it whole in memory, and what a small file unpacks to is not bound by its pixel count.
   * @param {{ data: Buffer[], size: number }} png @param {AbortSignal} signal
   * @returns {Promise<'ok'|'over'|'damaged'>}
   */
  static unpacks({ data, size }, signal) {
    return new Promise((resolve, reject) => {
      let seen = 0;
      const inflate = createInflate();
      const stop = () => { inflate.destroy(); reject(signal.reason); };
      const done = (/** @type {'ok'|'over'|'damaged'} */ result) => { signal.removeEventListener('abort', stop); inflate.destroy(); resolve(result); };
      inflate.on('data', (/** @type {Buffer} */ c) => { seen += c.length; if (seen > size) done('over'); });
      inflate.on('end', () => done('ok'));
      inflate.on('error', () => done('damaged'));
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      else inflate.end(Buffer.concat(data));
    });
  }

  /** @param {Buffer} b */
  static kind(b) {
    if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    return null;
  }

  /**
   * @param {{ block: Record<string, any>, path: string }[]} images
   * @param {AbortSignal} signal
   * @returns {Promise<Map<string, Buffer>>} path -> bytes
   */
  async load(images, signal) {
    if (images.length > this.limits.maxImages) throw new RenderError('TOO_MANY_IMAGES', `at most ${this.limits.maxImages} images per document`, { block: images[this.limits.maxImages].path });
    /** @type {Map<string, Buffer>} */
    const out = new Map();
    let total = 0;
    for (const { block, path } of images) {
      /** @type {Buffer} */
      let bytes;
      if (typeof block.data === 'string') {
        bytes = Buffer.from(block.data.replace(/\s+/g, ''), 'base64');
        if (bytes.length > this.limits.maxImageBytes) throw new RenderError('IMAGE_TOO_LARGE', `image is larger than ${this.limits.maxImageBytes} bytes`, { block: path });
      } else {
        if (!this.media) throw new RenderError('MEDIA_DISABLED', 'image blocks with fileId need MEDIA_URL and MEDIA_API_KEY', { block: path });
        bytes = await this.media.image(block.fileId, this.limits.maxImageBytes, signal, path);
      }
      const kind = ImageLoader.kind(bytes);
      if (!kind) throw new RenderError('IMAGE_UNSUPPORTED', 'images must be PNG or JPEG', { block: path });
      const dim = ImageLoader.dimensions(bytes, kind);
      if (!dim) throw new RenderError('IMAGE_UNSUPPORTED', 'image header is unreadable', { block: path });
      if (dim.width * dim.height > this.limits.maxImagePixels) throw new RenderError('IMAGE_TOO_LARGE', `image is ${dim.width}x${dim.height} pixels, over MAX_IMAGE_PIXELS (${this.limits.maxImagePixels})`, { block: path, width: dim.width, height: dim.height });
      if (kind === 'png') {
        const png = ImageLoader.pngData(bytes);
        const state = png ? await ImageLoader.unpacks(png, signal) : 'damaged';
        if (state === 'damaged') throw new RenderError('IMAGE_UNSUPPORTED', 'the PNG is damaged', { block: path });
        if (state === 'over') throw new RenderError('IMAGE_TOO_LARGE', 'the PNG unpacks to more data than its size in pixels needs', { block: path });
      }
      total += bytes.length;
      if (total > this.limits.maxTotalImageBytes) throw new RenderError('IMAGE_TOO_LARGE', `images exceed ${this.limits.maxTotalImageBytes} bytes per document`, { block: path });
      out.set(path, bytes);
    }
    return out;
  }
}
