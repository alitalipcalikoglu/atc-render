import { ResponseBody } from '@atc-web/atc-service-core/http';
import { RenderError } from '../domain/errors.js';

/**
 * The only network peer of this service: atc-media, for image blocks by file id and for stored
 * renders. Signed file URLs are fetched through MEDIA_URL (the internal address) whatever host they
 * name, never followed through redirects, and read with a byte cap.
 */
export class MediaClient {
  /**
   * @param {{ upstream: import('../types.js').Upstream, timeoutMs: number, fetch?: typeof fetch }} o
   */
  constructor({ upstream, timeoutMs, fetch: fetchImpl = fetch }) {
    this.upstream = upstream;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
  }

  /**
   * @param {string} method @param {string} path
   * @param {{ body?: BodyInit, headers?: Record<string, string>, auth?: boolean, signal?: AbortSignal, timeout?: AbortSignal }} o  `timeout`: shared by the calls of one operation.
   * @param {(res: Response) => Promise<T>} read  Turns the answer into the result, still under the time limit.
   * @template T
   * @returns {Promise<T>}
   */
  async #call(method, path, { body, headers = {}, auth = true, signal, timeout = AbortSignal.timeout(this.timeoutMs) }, read) {
    try {
      const res = await this.fetch(`${this.upstream.url}${path}`, {
        method, body, redirect: 'error',
        headers: { ...(auth ? { authorization: `Bearer ${this.upstream.apiKey}` } : {}), ...headers },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      return await read(res);
    } catch (err) {
      if (err instanceof RenderError) throw err;
      // A job cancel aborts with its own RenderError (CANCELLED); otherwise the render deadline ran out.
      if (signal?.aborted) throw signal.reason instanceof RenderError ? signal.reason : new RenderError('RENDER_TIMEOUT', 'render timed out while talking to atc-media', undefined, { transient: true });
      throw new RenderError('MEDIA_ERROR', `atc-media unreachable: ${err instanceof Error ? err.message : String(err)}`, undefined, { transient: true });
    }
  }

  /**
   * The error of an answer that is not 2xx: a server error, a timeout or a rate limit may pass, a refusal will not.
   * @param {Response} res @param {string} what
   */
  static async #refused(res, what) {
    return new RenderError('MEDIA_ERROR', await MediaClient.#message(res, what), undefined, { transient: res.status >= 500 || [408, 425, 429].includes(res.status) });
  }

  /** @param {Response} res @param {string} what */
  static async #message(res, what) {
    let message = `atc-media ${what} responded ${res.status}`;
    try { const j = JSON.parse(await ResponseBody.snippet(res)); if (j?.error?.message) message = `atc-media: ${j.error.message}`; } catch { /* not JSON */ }
    return message;
  }

  /** @param {string} id @param {number} ttl @param {{ signal?: AbortSignal, timeout?: AbortSignal }} [o] @returns {Promise<{ url: string, expiresAt: string|null }>} */
  async signed(id, ttl, { signal, timeout } = {}) {
    return this.#call('POST', `/v1/files/${encodeURIComponent(id)}/urls?ttl=${ttl}`, { signal, timeout }, async (res) => {
      if (res.status === 404) throw new RenderError('RENDER_FAILED', await MediaClient.#message(res, 'urls'));
      if (!res.ok) throw await MediaClient.#refused(res, 'urls');
      const original = (await ResponseBody.json(res)).urls.original;
      return { url: String(original.url), expiresAt: original.expiresAt ?? null };
    });
  }

  /**
   * Bytes of a file's original, at most `maxBytes`.
   * @param {string} id @param {number} maxBytes @param {AbortSignal} signal @param {string} block
   * @returns {Promise<Buffer>}
   */
  async image(id, maxBytes, signal, block) {
    let signed;
    try { signed = await this.signed(id, 60, { signal }); } catch (err) {
      if (err instanceof RenderError && err.code === 'RENDER_FAILED') throw new RenderError('RENDER_FAILED', `media file ${id} not found`, { block });
      throw err;
    }
    const u = new URL(signed.url);
    return this.#call('GET', `${u.pathname}${u.search}`, { auth: false, signal }, async (res) => {
      if (!res.ok) {
        const refused = await MediaClient.#refused(res, 'file');
        throw refused.transient ? refused : new RenderError('RENDER_FAILED', refused.message, { block });
      }
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > maxBytes) { await res.body?.cancel(); throw new RenderError('IMAGE_TOO_LARGE', `image is larger than ${maxBytes} bytes`, { block }); }
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      for await (const c of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (res.body ?? []))) {
        size += c.length;
        if (size > maxBytes) throw new RenderError('IMAGE_TOO_LARGE', `image is larger than ${maxBytes} bytes`, { block });
        chunks.push(Buffer.from(c));
      }
      return Buffer.concat(chunks);
    });
  }

  /**
   * Store a PDF as a private file and return a signed URL, both within MEDIA_TIMEOUT_MS. A file that was
   * stored but could not be signed is deleted again.
   * @param {Buffer} pdf @param {string} name @param {number} ttl
   * @param {{ signal?: AbortSignal, tag?: string }} [o]  `signal`: a job cancel; `tag`: marks the file, so that {@link discard} finds it when the outcome of the upload is unknown.
   */
  async store(pdf, name, ttl, { signal, tag } = {}) {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const query = `visibility=private&name=${encodeURIComponent(name)}${tag ? `&tags=${encodeURIComponent(tag)}` : ''}`;
    const fileId = await this.#call('PUT', `/v1/files?${query}`, { body: /** @type {any} */ (pdf), headers: { 'content-type': 'application/pdf', 'content-length': String(pdf.length) }, signal, timeout }, async (res) => {
      if (!res.ok) throw await MediaClient.#refused(res, 'upload');
      return String((await ResponseBody.json(res)).file.id);
    });
    try {
      return { fileId, ...await this.signed(fileId, ttl, { timeout }) };
    } catch (err) {
      await this.#delete(fileId, timeout).catch(() => {}); // a job's file is found again by its tag
      throw err;
    }
  }

  /**
   * Delete every file carrying `tag` except `keep`, within MEDIA_TIMEOUT_MS.
   * @param {string} tag @param {string|null} keep
   * @returns {Promise<number>} How many were deleted.
   */
  async discard(tag, keep) {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const files = await this.#call('GET', `/v1/files?limit=100&tag=${encodeURIComponent(tag)}`, { timeout }, async (res) => {
      if (!res.ok) throw await MediaClient.#refused(res, 'list');
      return /** @type {{ id: string, tags?: string[] }[]} */ ((await ResponseBody.json(res)).items);
    });
    const stray = files.filter((f) => f.id !== keep && f.tags?.includes(tag));
    for (const f of stray) await this.#delete(f.id, timeout);
    return stray.length;
  }

  /** @param {string} id @param {AbortSignal} timeout */
  async #delete(id, timeout) {
    await this.#call('DELETE', `/v1/files/${encodeURIComponent(id)}`, { timeout }, async (res) => {
      if (!res.ok && res.status !== 404) throw await MediaClient.#refused(res, 'delete');
      await res.body?.cancel();
    });
  }
}
