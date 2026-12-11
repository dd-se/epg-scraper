// Shared icon-override probe for provider adapters that prefer a
// high-resolution broadcaster logo over the source's own artwork.
//
// The override URLs are third-party and can disappear without notice, so a
// provider never adopts one blindly.  The probe lives here rather than in
// `shared.js` (which promises no I/O) and is shared by `beinsports` and the
// two Spor Ekranı adapters.

import { fetchResponseWithRetry } from '../http.js';

// A real badge is a few kilobytes; a retired path can answer with a 70-byte
// 1x1 PNG placeholder, which must never become a channel icon.
export const MIN_ICON_BYTES = 200;

/**
 * Probe `url` for a usable image.
 *
 * Returns true (adopt it), false (answered but unusable — warn and keep the
 * source icon), or null when the transport cannot be judged: browser mode
 * exposes no response headers.  The probe uses the same retrying,
 * timeout-bounded transport (and polite wrapper) as page fetches and never
 * throws: a dead override costs only the better icon, not the guide.  The
 * HTTP content type must be an image so an HTML error page cannot pass, and a
 * body below MIN_ICON_BYTES rejects the 1x1 placeholder served for retired
 * paths.
 *
 * @param {string} url
 * @param {object} [options] transport options (`fetchImpl`, retries, timeouts)
 * @returns {Promise<boolean|null>}
 */
export async function iconIsLive(url, options = {}) {
  // An icon is optional: at most one retry, and a caller's --retries 0 means
  // no retry at all, unlike the page budget.
  const retries = Math.min(1, Number.isInteger(options.retries) ? options.retries : 1);
  try {
    const response = await fetchResponseWithRetry(url, {
      ...options,
      method: 'GET',
      headers: { accept: 'image/png,image/*;q=0.9,*/*;q=0.5' },
      retries,
    });
    // The browser fetcher returns rendered HTML with no headers; an override
    // is optional, so leave the source icon alone instead of calling this a
    // failed probe.
    const headers = response?.headers;
    if (!headers || typeof headers.get !== 'function') return null;
    const type = String(headers.get('content-type') || '').toLowerCase();
    if (!type.startsWith('image/')) return false;
    const body = await response.text();
    return body.length >= MIN_ICON_BYTES;
  } catch {
    return false;
  }
}
