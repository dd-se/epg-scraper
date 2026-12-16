// Optional liveness probing for playlist streams.
//
// This is a deliberately *fast* check, not a health monitor: by default it
// fetches each stream's manifest once (`depth: 1`) and keeps the entry only if
// the response is 2xx **and** the body's first bytes carry `#EXTM3U`.
//
// The body check is the valuable half.  A status-only probe would happily ship
// a `200` that serves an HTML block or login page — precisely the failure mode
// worth catching before a merged playlist reaches a player.
//
// "Alive" is not enough, though: some streams answer 200 with a valid HLS
// manifest and then play a static test card (colour bars) or a looping still.
// The 24 TV placeholder is a 1280x720 master at 4 fps and 70 kbps.  The probe
// therefore also reads the master ladder when there is one and rejects a
// stream whose video variants are all static: a bitrate below
// `MIN_BITS_PER_PIXEL_PER_SECOND` (0.2 bit/pixel/s).  Frame rate alone is not
// used: ATV has real live content at 4 fps with a normal bitrate.
//
// At `depth: 2` it goes one step further: a master playlist is followed to its
// best variant playlist, a media playlist is followed to its **newest** segment
// (the first one in the window is nearest expiry), and the segment is checked:
//
//   - empty bodies, HTML/JSON error pages, images and nested playlists are
//     `not-media` (a 200 that serves a colour-bars PNG is still dead);
//   - MPEG-TS segments are demuxed enough to read the H.264 SPS, so an
//     ultra-low-bitrate still is caught even when the URL is a media playlist
//     with no master metadata.
//
// A 404 is treated as retryable here: the shared CDN can briefly answer 404
// for a just-published manifest or segment and then 200 again seconds later.
// A master ladder also falls back to the next live variant when the best one
// fails, and a newest-segment 404 falls back to up to two older segments.
//
// What a failure does NOT mean, stated honestly: a `403` here is not a header
// problem.  Measured on the reference sources, the same URL returned 403 under a
// plain UA, a full browser UA, a browser UA plus `Referer`, and a VLC UA.  Those
// links are blocked by the operator's CDN or by region and may well play on the
// operator's own machine.  Probing therefore runs from wherever the tool runs:
// run it at home, not on a CI runner, or you will over-drop.  This is why
// probing is opt-in and why every dropped entry is reported.

import { randomUUID } from 'node:crypto';
import { DEFAULT_UA } from '../http.js';

// Manifests are parsed now (master ladder, media segments), not just sniffed
// for `#EXTM3U`, so the read window is large enough for a real ladder.
const PROBE_BODY_BYTES = 64 * 1024;

// Only the head of a media segment is inspected: PAT/PMT and the first SPS sit
// at the start.  The declared Content-Length supplies the full size for the
// bitrate calculation when the segment is larger than this window.
const SEGMENT_HEAD_BYTES = 512 * 1024;

// Bits per pixel per second: real channels sit well above 0.3 (a 1080p25 feed
// at 2 Mbps is ~0.96; a 240p25 feed at 330 kbps is ~3.2), while a 720p test
// card at 70 kbps is ~0.08.  Low frame rate alone is not a test pattern: ATV
// streams real live video at 4 fps with a normal bitrate.
export const MIN_BITS_PER_PIXEL_PER_SECOND = 0.2;

// Deterministic failures: retrying them only wastes the operator's time.
// 404 is deliberately not here: the probe has observed brief CDN 404s on a
// just-published manifest or segment that answered 200 seconds later.
const DETERMINISTIC_STATUS = new Set([410]);
const DETERMINISTIC_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

const VIDEO_CODEC = /avc1|hvc1|hev1|vp0?8|vp0?9|av01|mp4v/i;
const H264_STREAM_TYPE = 0x1b;

/** Map a transport error to `{ retryable, reason }`. */
export function classifyProbeFailure(error) {
  const code = (error && (error.code || (error.cause && error.cause.code))) || '';
  const message = String((error && error.message) || '');
  if (DETERMINISTIC_CODES.has(code)) return { retryable: false, reason: code.toLowerCase() };
  if (/certificate|self.signed|SSL|TLS/i.test(message)) return { retryable: false, reason: 'tls-error' };
  if (code === 'ETIMEDOUT' || /abort|timed? ?out/i.test(message)) return { retryable: true, reason: 'timeout' };
  if (code === 'ECONNRESET' || /socket hang up|reset/i.test(message)) {
    return { retryable: true, reason: 'connection-reset' };
  }
  return { retryable: false, reason: code ? code.toLowerCase() : 'network-error' };
}

function headerValue(response, name) {
  const headers = response && response.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return String(headers[key] == null ? '' : headers[key]);
  }
  return '';
}

async function readResponseText(response, limit) {
  const body = response && response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (total < limit) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
        total += value.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks).subarray(0, limit).toString('utf8');
  }
  if (response && typeof response.text === 'function') return response.text();
  if (response && typeof response.arrayBuffer === 'function') {
    return Buffer.from(await response.arrayBuffer()).subarray(0, limit).toString('utf8');
  }
  return '';
}

async function readResponseBytes(response, limit) {
  const body = response && response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    let complete = false;
    try {
      while (total < limit) {
        const { done, value } = await reader.read();
        if (done) {
          complete = true;
          break;
        }
        chunks.push(Buffer.from(value));
        total += value.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return { bytes: Buffer.concat(chunks).subarray(0, limit), complete };
  }
  if (response && typeof response.arrayBuffer === 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    return { bytes: buffer.subarray(0, limit), complete: buffer.length <= limit };
  }
  if (response && typeof response.text === 'function') {
    // Tests and some stubs only expose text(); latin1 round-trips raw bytes.
    const buffer = Buffer.from(String(await response.text()), 'latin1');
    return { bytes: buffer.subarray(0, limit), complete: true };
  }
  return { bytes: Buffer.alloc(0), complete: true };
}

/**
 * The headers one probe sends: the default UA, the entry's own headers on top,
 * and — only when the entry carries headers — a fresh `X-Session-ID`.
 *
 * The session id is dynamic and owned by the app: it is generated here, never
 * read from the playlist, and never written back.  A literal value in a
 * published playlist would be shared by every viewer and every session.  One id
 * is generated per rung, so a fallback feed never reuses the preferred feed's.
 *
 * Names are lower-cased before merging: `Headers` would otherwise combine
 * `user-agent` and `User-Agent` into one comma-joined, invalid value.
 */
export function probeHeadersFor(entry) {
  const headers = { 'user-agent': DEFAULT_UA };
  const declared = entry && entry.headers && typeof entry.headers === 'object' ? entry.headers : null;
  if (!declared || Object.keys(declared).length === 0) return headers;
  for (const [name, value] of Object.entries(declared)) {
    headers[String(name).toLowerCase()] = String(value);
  }
  headers['x-session-id'] = randomUUID();
  return headers;
}

// The probe's own copy of `probeHeadersFor()`'s result, keyed by entry, so the
// manifest and the first segment of one rung share one session id.
function mergeHeaders(extra) {
  const headers = { 'user-agent': DEFAULT_UA };
  for (const [name, value] of Object.entries(extra || {})) {
    headers[String(name).toLowerCase()] = String(value);
  }
  return headers;
}

/**
 * Scan an HLS attribute list (`BANDWIDTH=...,CODECS="a,b"`) linearly.
 * Values may be quoted (and contain commas) or bare.
 */
function parseHlsAttributes(text) {
  const attrs = {};
  const source = String(text || '');
  const n = source.length;
  let i = 0;
  while (i < n) {
    while (i < n && (source[i] === ',' || source[i] === ' ' || source[i] === '\t')) i += 1;
    if (i >= n) break;
    const eq = source.indexOf('=', i);
    if (eq < 0) break;
    const key = source.slice(i, eq).trim().toUpperCase();
    let value;
    if (source[eq + 1] === '"') {
      const close = source.indexOf('"', eq + 2);
      if (close < 0) break;
      value = source.slice(eq + 2, close);
      i = close + 1;
    } else {
      const end = source.indexOf(',', eq + 1);
      value = source.slice(eq + 1, end < 0 ? n : end).trim();
      i = end < 0 ? n : end;
    }
    if (key) attrs[key] = value;
  }
  return attrs;
}

function parseResolution(value) {
  const match = /^(\d{2,5})x(\d{2,5})$/i.exec(String(value || '').trim());
  if (!match) return { width: 0, height: 0 };
  return { width: Number(match[1]), height: Number(match[2]) };
}

/**
 * Parse a master playlist's `#EXT-X-STREAM-INF` ladder.
 *
 * @param {string} manifest
 * @returns {{uri:string,bandwidth:number,averageBandwidth:number,width:number,height:number,frameRate:number,codecs:string}[]}
 */
export function parseMasterVariants(manifest) {
  const lines = String(manifest || '').split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!/^#EXT-X-STREAM-INF:/i.test(line)) continue;
    const attrs = parseHlsAttributes(line.slice(line.indexOf(':') + 1));
    let uri = '';
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j].trim();
      if (!candidate) continue;
      if (candidate.startsWith('#')) break;
      uri = candidate;
      break;
    }
    const { width, height } = parseResolution(attrs.RESOLUTION);
    const averageBandwidth = Number(attrs['AVERAGE-BANDWIDTH']) || 0;
    const bandwidth = Number(attrs.BANDWIDTH) || averageBandwidth;
    const frameRate = Number(attrs['FRAME-RATE']) || 0;
    variants.push({
      uri,
      bandwidth,
      averageBandwidth,
      width,
      height,
      frameRate,
      codecs: attrs.CODECS || '',
    });
  }
  return variants;
}

/**
 * Classify one video rendition from its declared/measured metrics.
 *
 * Returns `'test-pattern'` for a static/placeholder feed (a still encoded as a
 * video: an implausibly low bitrate for its resolution), otherwise `null`.
 * Frame rate is deliberately ignored: a real 4 fps channel has a normal
 * bitrate, while the colour-bar placeholder is a small fraction of it.
 */
export function staticStreamVerdict({ width, height, bandwidth, bitrate } = {}) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  const bitsPerSecond = Number(bitrate != null ? bitrate : bandwidth) || 0;
  if (w > 0 && h > 0 && bitsPerSecond > 0 && bitsPerSecond / (w * h) < MIN_BITS_PER_PIXEL_PER_SECOND) {
    return 'test-pattern';
  }
  return null;
}

/**
 * Judge a master playlist's ladder: reject when *every* video variant is a
 * static placeholder, and rank the live variants to follow at depth 2.
 */
export function judgeMasterPlaylist(manifest) {
  const variants = parseMasterVariants(manifest);
  if (variants.length === 0) return { variants, reason: null, selected: null, live: [] };

  const video = variants.filter((variant) =>
    variant.width > 0 || variant.height > 0 || variant.frameRate > 0 || VIDEO_CODEC.test(variant.codecs)
  );
  const pool = video.length > 0 ? video : variants;
  const live = pool.filter((variant) => staticStreamVerdict({
    width: variant.width,
    height: variant.height,
    bandwidth: variant.bandwidth,
  }) === null);
  if (live.length === 0) return { variants, reason: 'test-pattern', selected: null, live: [] };

  const ranked = [...live].sort((a, b) =>
    (b.bandwidth - a.bandwidth) || (b.averageBandwidth - a.averageBandwidth)
  );
  return { variants, reason: null, selected: ranked[0] || null, live: ranked };
}

/**
 * Parse a media playlist's segments (URI + EXTINF duration, in playlist order).
 */
export function parseMediaPlaylist(manifest) {
  const lines = String(manifest || '').split(/\r?\n/);
  const segments = [];
  let duration = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXTINF:/i.test(line)) {
      const comma = line.indexOf(',');
      const head = comma < 0 ? line.slice('#EXTINF:'.length) : line.slice('#EXTINF:'.length, comma);
      const value = Number(head.trim());
      duration = Number.isFinite(value) && value > 0 ? value : null;
      continue;
    }
    if (line.startsWith('#')) continue;
    segments.push({ uri: line, duration });
    duration = null;
  }
  return segments;
}

function unescapeRbsp(nal) {
  const out = [];
  for (let i = 0; i < nal.length; i += 1) {
    const byte = nal[i];
    if (byte === 0x03 && out.length >= 2 && out[out.length - 1] === 0 && out[out.length - 2] === 0) {
      continue;
    }
    out.push(byte);
  }
  return Uint8Array.from(out);
}

/**
 * Parse an H.264 SPS NAL unit (without the start code) for resolution and
 * frame rate.  Returns `null` for malformed or unsupported input.
 */
export function parseH264Sps(nal) {
  try {
    if (!nal || nal.length < 4) return null;
    const rbsp = unescapeRbsp(nal);
    const totalBits = rbsp.length * 8;
    let pos = 0;
    const bit = () => {
      if (pos >= totalBits) throw new Error('eof');
      const value = (rbsp[pos >> 3] >> (7 - (pos & 7))) & 1;
      pos += 1;
      return value;
    };
    const bits = (count) => {
      let value = 0;
      for (let i = 0; i < count; i += 1) value = value * 2 + bit();
      return value;
    };
    const ue = () => {
      let leadingZeros = 0;
      while (bit() === 0) {
        leadingZeros += 1;
        if (leadingZeros > 31) throw new Error('ue');
      }
      if (leadingZeros === 0) return 0;
      return 2 ** leadingZeros - 1 + bits(leadingZeros);
    };
    const se = () => {
      const code = ue();
      return code & 1 ? (code + 1) / 2 : -(code / 2);
    };

    const profileIdc = bits(8);
    bits(8); // constraint flags
    bits(8); // level_idc
    ue(); // seq_parameter_set_id
    if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profileIdc)) {
      const chromaFormatIdc = ue();
      if (chromaFormatIdc === 3) bit();
      ue(); // bit_depth_luma_minus8
      ue(); // bit_depth_chroma_minus8
      bit(); // qpprime_y_zero_transform_bypass_flag
      if (bit()) { // seq_scaling_matrix_present_flag
        const listCount = chromaFormatIdc === 3 ? 12 : 8;
        for (let i = 0; i < listCount; i += 1) {
          if (!bit()) continue;
          let lastScale = 8;
          let nextScale = 8;
          for (let j = 0; j < 16; j += 1) {
            if (nextScale !== 0) nextScale = (lastScale + se() + 256) % 256;
            lastScale = nextScale === 0 ? lastScale : nextScale;
          }
        }
      }
    }
    ue(); // log2_max_frame_num_minus4
    const pocType = ue();
    if (pocType === 0) {
      ue(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (pocType === 1) {
      bit(); // delta_pic_order_always_zero_flag
      se(); // offset_for_non_ref_pic
      se(); // offset_for_top_to_bottom_field
      const cycleLength = ue();
      for (let i = 0; i < cycleLength; i += 1) se();
    }
    ue(); // max_num_ref_frames
    bit(); // gaps_in_frame_num_value_allowed_flag
    const widthMbs = ue() + 1;
    const heightMapUnits = ue() + 1;
    const frameOnly = bit();
    if (!frameOnly) bit(); // mb_adaptive_frame_field_flag
    bit(); // direct_8x8_inference_flag
    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    if (bit()) {
      cropLeft = ue();
      cropRight = ue();
      cropTop = ue();
      cropBottom = ue();
    }
    let fps = null;
    if (bit()) { // vui_parameters_present_flag
      if (bit()) { // aspect_ratio_info_present_flag
        const aspectRatioIdc = bits(8);
        if (aspectRatioIdc === 255) {
          bits(16);
          bits(16);
        }
      }
      if (bit()) bit(); // overscan_info_present_flag + overscan_appropriate_flag
      if (bit()) { // video_signal_type_present_flag
        bits(3); // video_format
        bit(); // video_full_range_flag
        if (bit()) { // colour_description_present_flag
          bits(8);
          bits(8);
          bits(8);
        }
      }
      if (bit()) { // chroma_loc_info_present_flag
        ue();
        ue();
      }
      if (bit()) { // timing_info_present_flag
        const numUnitsInTick = bits(32);
        const timeScale = bits(32);
        if (numUnitsInTick > 0 && timeScale > 0) fps = timeScale / (2 * numUnitsInTick);
      }
    }
    const width = widthMbs * 16 - (cropLeft + cropRight) * 2;
    const height = (frameOnly ? 1 : 2) * heightMapUnits * 16 - (cropTop + cropBottom) * 2;
    if (!(width > 0 && height > 0)) return null;
    return {
      width,
      height,
      fps: fps && Number.isFinite(fps) ? Math.round(fps * 1000) / 1000 : null,
    };
  } catch {
    return null;
  }
}

function looksLikeMpegTs(bytes) {
  if (!bytes || bytes.length === 0 || bytes[0] !== 0x47) return false;
  if (bytes.length < 376) return true;
  const limit = Math.min(bytes.length - 3, 188 * 16);
  for (let off = 188; off < limit; off += 188) {
    if (bytes[off] !== 0x47) return false;
  }
  return true;
}

function looksLikeFmp4(bytes) {
  if (!bytes || bytes.length < 12) return false;
  const box = bytes.subarray(4, 8).toString('latin1');
  return box === 'ftyp' || box === 'styp' || box === 'moof' || box === 'moov';
}

function packetPayload(buffer, off) {
  const b1 = buffer[off + 1];
  const pid = ((b1 & 0x1f) << 8) | buffer[off + 2];
  const pusi = (b1 & 0x40) !== 0;
  const afc = (buffer[off + 3] >> 4) & 0x03;
  if ((afc & 1) === 0) return null; // adaptation-only or reserved
  let start = off + 4;
  if (afc === 3) {
    const adaptationLength = buffer[start];
    start += 1 + adaptationLength;
  }
  if (start >= off + 188) return null;
  return { pid, pusi, payload: buffer.subarray(start, off + 188) };
}

function parsePat(payload) {
  if (!payload || payload.length < 12) return null;
  const sec = 1 + payload[0];
  if (payload[sec] !== 0x00) return null;
  const sectionLength = ((payload[sec + 1] & 0x0f) << 8) | payload[sec + 2];
  const end = Math.min(payload.length, sec + 3 + sectionLength - 4);
  for (let q = sec + 8; q + 4 <= end; q += 4) {
    const program = (payload[q] << 8) | payload[q + 1];
    const pid = ((payload[q + 2] & 0x1f) << 8) | payload[q + 3];
    if (program !== 0) return pid;
  }
  return null;
}

function parsePmt(payload) {
  if (!payload || payload.length < 16) return [];
  const sec = 1 + payload[0];
  if (payload[sec] !== 0x02) return [];
  const sectionLength = ((payload[sec + 1] & 0x0f) << 8) | payload[sec + 2];
  const end = Math.min(payload.length, sec + 3 + sectionLength - 4);
  if (sec + 12 > end) return [];
  const programInfoLength = ((payload[sec + 10] & 0x0f) << 8) | payload[sec + 11];
  const streams = [];
  let q = sec + 12 + programInfoLength;
  while (q + 5 <= end) {
    const streamType = payload[q];
    const pid = ((payload[q + 1] & 0x1f) << 8) | payload[q + 2];
    const esInfoLength = ((payload[q + 3] & 0x0f) << 8) | payload[q + 4];
    streams.push({ streamType, pid });
    q += 5 + esInfoLength;
  }
  return streams;
}

function findH264Sps(stream) {
  for (let i = 0; i + 4 < stream.length; i += 1) {
    if (stream[i] !== 0 || stream[i + 1] !== 0 || stream[i + 2] !== 1) continue;
    if ((stream[i + 3] & 0x1f) !== 7) continue;
    let end = i + 4;
    while (end + 2 < stream.length) {
      if (stream[end] === 0 && stream[end + 1] === 0) {
        if (stream[end + 2] === 1) break;
        if (stream[end + 2] === 0 && end + 3 < stream.length && stream[end + 3] === 1) break;
      }
      end += 1;
    }
    return stream.subarray(i + 4, end);
  }
  return null;
}

/**
 * Demux enough of an MPEG-TS head to read the H.264 SPS.  Returns
 * `{ width, height, fps }` or `null` when the TS is malformed or carries no
 * parsable H.264 video.
 */
export function inspectTransportStream(bytes) {
  try {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
    if (buffer.length < 188 || buffer[0] !== 0x47) return null;
    const packets = [];
    for (let off = 0; off + 188 <= buffer.length; off += 188) {
      if (buffer[off] !== 0x47) break;
      const packet = packetPayload(buffer, off);
      if (packet) packets.push(packet);
    }
    if (packets.length === 0) return null;

    let pmtPid = null;
    for (const packet of packets) {
      if (packet.pid !== 0 || !packet.pusi) continue;
      pmtPid = parsePat(packet.payload);
      if (pmtPid != null) break;
    }
    if (pmtPid == null) return null;

    let videoPid = null;
    for (const packet of packets) {
      if (packet.pid !== pmtPid || !packet.pusi) continue;
      const streams = parsePmt(packet.payload);
      const video = streams.find((stream) => stream.streamType === H264_STREAM_TYPE);
      if (video) {
        videoPid = video.pid;
        break;
      }
    }
    if (videoPid == null) return null;

    const chunks = [];
    let total = 0;
    let started = false;
    let sps = null;
    for (const packet of packets) {
      if (packet.pid !== videoPid) continue;
      let payload = packet.payload;
      if (packet.pusi) {
        if (payload.length < 9 || payload[0] !== 0 || payload[1] !== 0 || payload[2] !== 1) continue;
        const headerLength = payload[8];
        const start = 9 + headerLength;
        if (start >= payload.length) {
          started = true;
          continue;
        }
        payload = payload.subarray(start);
        started = true;
      }
      if (!started) continue;
      chunks.push(payload);
      total += payload.length;
      const joined = Buffer.concat(chunks, total);
      sps = findH264Sps(joined);
      if (sps || total >= 256 * 1024) break;
    }
    if (!sps) return null;
    return parseH264Sps(sps);
  } catch {
    return null;
  }
}

function matchesBytes(bytes, signature, offset = 0) {
  if (bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

function looksLikeImage(bytes) {
  if (matchesBytes(bytes, [0x89, 0x50, 0x4e, 0x47])) return true; // PNG
  if (matchesBytes(bytes, [0xff, 0xd8, 0xff])) return true; // JPEG
  if (matchesBytes(bytes, [0x47, 0x49, 0x46, 0x38])) return true; // GIF8
  if (matchesBytes(bytes, [0x42, 0x4d])) return true; // BMP
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF'
    && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return true;
  return false;
}

function looksLikeTextError(bytes) {
  const sample = bytes.subarray(0, 1024).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (!sample) return false;
  return sample.startsWith('<!doctype') || sample.startsWith('<html') || sample.startsWith('<?xml')
    || sample.startsWith('<error') || sample.startsWith('#extm3u')
    || sample.startsWith('{') || sample.startsWith('[');
}

function judgeSegment(bytes, { contentType = '', totalBytes = 0, duration = null } = {}) {
  if (!bytes || bytes.length === 0) return { reason: 'empty-segment' };
  if (/^image\//i.test(contentType) || looksLikeImage(bytes)) return { reason: 'not-media' };
  if (/^(text\/html|application\/json)/i.test(contentType) || looksLikeTextError(bytes)) {
    return { reason: 'not-media' };
  }
  if (looksLikeMpegTs(bytes)) {
    const info = inspectTransportStream(bytes);
    if (info) {
      const bitrate = duration && totalBytes > 0 ? (totalBytes * 8) / duration : 0;
      const reason = staticStreamVerdict({
        frameRate: info.fps,
        width: info.width,
        height: info.height,
        bitrate: bitrate > 0 ? bitrate : undefined,
      });
      if (reason) return { reason };
    }
  }
  return { reason: null };
}

async function probeOnce(url, options, { expectManifest = true, headers = null } = {}) {
  const { fetchImpl, timeoutMs } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const doFetch = fetchImpl || globalThis.fetch.bind(globalThis);
    const response = await doFetch(url, {
      headers: mergeHeaders(headers),
      redirect: 'follow',
      signal: controller.signal,
    });
    const status = response && response.status;
    if (!response || !response.ok) {
      if (status === 403) return { ok: false, status, reason: 'forbidden', retryable: false };
      if (DETERMINISTIC_STATUS.has(status)) return { ok: false, status, reason: `http-${status}`, retryable: false };
      if (status === 404 || status === 408 || status === 429 || (status >= 500 && status < 600)) {
        return { ok: false, status, reason: `http-${status}`, retryable: true };
      }
      return { ok: false, status, reason: `http-${status}`, retryable: false };
    }
    if (expectManifest) {
      const manifest = await readResponseText(response, PROBE_BODY_BYTES);
      const head = manifest.slice(0, PROBE_BODY_BYTES);
      if (!head.includes('#EXTM3U')) {
        // A 2xx that is not a manifest: an HTML block page, a login wall, an
        // image placeholder, or a soft error. Deterministic — never retried.
        return { ok: false, status, reason: 'not-a-manifest', retryable: false };
      }
      return { ok: true, status, head, manifest, contentType: headerValue(response, 'content-type') };
    }
    const { bytes, complete } = await readResponseBytes(response, SEGMENT_HEAD_BYTES);
    const declaredLength = Number(headerValue(response, 'content-length')) || 0;
    const totalBytes = declaredLength > 0 ? declaredLength : (complete ? bytes.length : 0);
    return {
      ok: true,
      status,
      bytes,
      totalBytes,
      contentType: headerValue(response, 'content-type'),
    };
  } catch (error) {
    const { retryable, reason } = classifyProbeFailure(error);
    return { ok: false, status: (error && error.status) || 0, reason, retryable };
  } finally {
    clearTimeout(timer);
  }
}

async function probeWithRetries(url, options, { expectManifest, headers }) {
  const { retries = 1, delayMs = 250 } = options;
  let attempt = await probeOnce(url, options, { expectManifest, headers });
  let tries = 0;
  while (!attempt.ok && attempt.retryable && tries < retries) {
    tries += 1;
    await new Promise((resolve) => setTimeout(resolve, delayMs * tries));
    attempt = await probeOnce(url, options, { expectManifest, headers });
  }
  return { ...attempt, tries: tries + 1 };
}

function resolveUrl(uri, base) {
  try {
    return new URL(uri, base).toString();
  } catch {
    return null;
  }
}

async function evaluateStream(manifestResult, entry, probeOptions, headers, depth) {
  const manifest = String(manifestResult.manifest || '');
  // A master playlist's ladder is checked even at depth 1: a 70 kbps 720p
  // test card is a known-dead stream without fetching a byte of video.
  const master = judgeMasterPlaylist(manifest);
  if (master.reason) {
    return { status: 'dead', reason: master.reason, httpStatus: manifestResult.status };
  }
  if (depth < 2) return { status: 'ok' };

  let mediaUrl = entry.url;
  let mediaManifest = manifest;
  let mediaStatus = manifestResult.status;

  if (master.variants.length > 0) {
    const ranked = master.live && master.live.length > 0
      ? master.live
      : [master.selected || master.variants.find((variant) => variant.uri)].filter(Boolean);
    let followed = null;
    let failure = null;
    for (const chosen of ranked) {
      if (!chosen || !chosen.uri) continue;
      const variantUrl = resolveUrl(chosen.uri, entry.url);
      if (!variantUrl) continue;
      const variant = await probeWithRetries(variantUrl, probeOptions, { expectManifest: true, headers });
      if (!variant.ok) {
        failure = variant;
        continue;
      }
      // Nested master playlist: do not recurse; its own ladder was not vetted.
      if (parseMasterVariants(String(variant.manifest || '')).length > 0) return { status: 'ok' };
      followed = { variantUrl, variant };
      break;
    }
    if (!followed) {
      if (!failure) return { status: 'ok' };
      return { status: 'dead', reason: failure.reason, httpStatus: failure.status };
    }
    mediaUrl = followed.variantUrl;
    mediaManifest = String(followed.variant.manifest || '');
    mediaStatus = followed.variant.status;
  }

  const segments = parseMediaPlaylist(mediaManifest);
  if (segments.length === 0) {
    return { status: 'dead', reason: 'no-segments', httpStatus: mediaStatus };
  }
  // Newest segment (last in the live window): the first is closest to expiry.
  // A newest-segment 404 falls back to up to two older segments before the
  // stream is called dead.  Other failures stay deterministic.
  const candidates = segments.slice(-3).reverse();
  let lastFailure = null;
  for (const candidate of candidates) {
    const segmentUrl = resolveUrl(candidate.uri, mediaUrl);
    if (!segmentUrl) return { status: 'ok' };
    const segment = await probeWithRetries(segmentUrl, probeOptions, { expectManifest: false, headers });
    if (!segment.ok) {
      lastFailure = segment;
      if (segment.status === 404) continue;
      return { status: 'dead', reason: segment.reason, httpStatus: segment.status };
    }
    const verdict = judgeSegment(segment.bytes, {
      contentType: segment.contentType,
      totalBytes: segment.totalBytes,
      duration: candidate.duration,
    });
    if (verdict.reason) {
      return { status: 'dead', reason: verdict.reason, httpStatus: segment.status };
    }
    return { status: 'ok' };
  }
  return { status: 'dead', reason: lastFailure.reason, httpStatus: lastFailure.status };
}

/**
 * Probe every entry's stream URL with bounded concurrency.
 *
 * @param {object[]} entries
 * @param {object} [options]
 * @param {number} [options.concurrency=4] parallel probes (max 8)
 * @param {number} [options.timeoutMs=6000] per-probe hard abort
 * @param {number} [options.depth=1] 1 = manifest + master-ladder check,
 *   2 = also follow a master to its variant and fetch the newest segment
 * @param {number} [options.retries=1] retries for a *retryable* failure
 * @returns {Promise<{ kept: object[], dead: object[], probed: number }>}
 */
export async function probeEntries(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 4));
  const depth = Number(options.depth) === 2 ? 2 : 1;
  const probeOptions = {
    fetchImpl: options.fetchImpl,
    timeoutMs: Number(options.timeoutMs) || 6000,
    retries: Number(options.retries) || 0,
    delayMs: options.retryDelayMs || 250,
  };

  const kept = [];
  const dead = [];
  let cursor = 0;

  // A fixed worker pool: concurrency is never exceeded, and a `fetchImpl` that
  // throws for every URL still returns every entry rather than crashing.
  const worker = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      const entry = list[index];
      // One session per rung: computed here, reused for the entry's manifest,
      // its retries and its variant/segment requests.
      const headers = probeHeadersFor(entry);
      const result = await probeWithRetries(entry.url, probeOptions, { expectManifest: true, headers });

      if (!result.ok) {
        dead.push({ name: entry.name, url: entry.url, reason: result.reason, status: result.status });
        continue;
      }
      const verdict = await evaluateStream(result, entry, probeOptions, headers, depth);
      if (verdict.status === 'dead') {
        dead.push({
          name: entry.name,
          url: entry.url,
          reason: verdict.reason,
          status: verdict.httpStatus,
        });
      } else {
        kept.push(entry);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, list.length)) }, worker));
  // Preserve input order so a run is deterministic.
  const order = new Map(list.map((entry, index) => [entry, index]));
  kept.sort((a, b) => order.get(a) - order.get(b));
  dead.sort((a, b) => order.get(a) - order.get(b));
  return { kept, dead, probed: list.length };
}
