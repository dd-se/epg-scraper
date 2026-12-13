// Curated feeds for the `--m3u` builder.
//
// The catalog in `channels.js` answers "which channels do I want" by *matching*
// whatever the sources publish.  This file answers the other question: "which
// stream do I actually prefer", for the six channels where the operator has a
// first-hand feed.  A feed is authored here with its **rungs** in preference
// order — rung 1 is the preferred stream, the rest are fallbacks — and every
// rung is injected into the collection as a synthetic entry before selection,
// so `want` / `exclude` treat it exactly like a fetched row.
//
// Two rules the data enforces:
//
//  1. **One identity per channel.**  Every rung carries the same `tvg-id` and
//     `tvg-name` as its channel, so the grouping pass folds them into one
//     channel and the `none` naming style can emit them as failover candidates
//     of that channel — contiguous and best-first.  A rung URL is never
//     rewritten into another rung's URL: each one is a real, separate stream.
//  2. **Headers belong to a rung, never to the channel.**  The `headers` map on
//     an entry is what the liveness probe sends and what the writer emits as
//     `#EXTVLCOPT` lines.  A rung that came from `Yedek*` expansion gets none
//     (see `expandYedek()`), because inheriting a parent's gate headers would
//     make a backup look like the preferred feed.
//
// The playlist itself can only carry *static* headers.  `X-Session-ID` is a
// per-playback secret owned by the app: a literal value in a published playlist
// would be shared by every viewer, so the playlist omits it and the probe sends
// a fresh UUID v4 per rung (`liveness.js`).  Header values here are percent-
// encoded already where the wire format requires it (the `User-Agent`), so they
// reach the player verbatim.

// High enough to outrank any fetched copy (config weights are small integers),
// so a curated rung is always the preferred feed of its channel.
export const CURATED_WEIGHT = 1_000_000;

// Stable emission order: the gate header first, then the UA.  Object key order
// is not a contract, so the writer and the probe both read this list.
export const CURATED_HEADER_ORDER = ['X-LHD-Agent', 'User-Agent'];

// Compact JSON (no spaces) with every value a string — the app's gate header.
export const LHD_AGENT = '{"platform":"android","app":"stream.tv.online","version_name":"1.4.0","version_code":"37","sdk":"33","name":"Pixel","device_id":"a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d","is_huawei":"0"}';

// The Android WebView UA, percent-encoded the way the app sends it.
export const ANDROID_UA = 'Mozilla/5.0%20(Linux;%20Android%2013;%20Pixel%20Build/TP1A.220624.014;%20wv)%20AppleWebKit/537.36%20(KHTML,%20like%20Gecko)%20Version/4.0%20Chrome/110.0.0.0%20Mobile%20Safari/537.36';

// Exported for the app's own fallback path.  It is never emitted on a playback
// entry: both playlist lines use `ANDROID_UA`.
export const CURATED_UA_FALLBACK = 'Dalvik/2.1.0%20(Linux;%20U;%20Android%2013;%20Pixel%20Build/TP1A.220624.014)';

/** The static headers a curated entry carries (and the probe sends). */
export const CURATED_HEADERS = Object.freeze({
  'X-LHD-Agent': LHD_AGENT,
  'User-Agent': ANDROID_UA,
});

// Only `uae.iptv2022.com` is curated: the `helga` host serves the same paths
// without the playable tracks, so it must never appear here.  Every URL keeps
// `?filter.tracks=a1v1v2v3v4` verbatim.
export const CURATED_FEEDS = [
  {
    id: 'trt1.tr',
    name: 'TRT 1',
    group: 'Ulusal',
    rungs: [
      { url: 'https://uae.iptv2022.com/sh/trt_1/tracks-v5a1/mono.ts.m3u8?filter.tracks=a1v1v2v3v4', quality: '1080p25' },
      { url: 'https://uae.iptv2022.com/sh/trt_1/index.m3u8?filter.tracks=a1v1v2v3v4', quality: '720p25' },
    ],
  },
  {
    id: 'tv8.tr',
    name: 'TV8',
    group: 'Ulusal',
    rungs: [
      { url: 'https://uae.iptv2022.com/sh/TV_8/index.m3u8?filter.tracks=a1v1v2v3v4', quality: '1080p25' },
    ],
  },
  {
    id: 'aspor.tr',
    name: 'A Spor',
    group: 'Sport',
    rungs: [
      { url: 'https://uae.iptv2022.com/sh/A_spor/index.m3u8?filter.tracks=a1v1v2v3v4', quality: '1080p25' },
      { url: 'https://uae.iptv2022.com/sh/A_spor/tracks-v1a1/mono.ts.m3u8?filter.tracks=a1v1v2v3v4', quality: '1080p25' },
    ],
  },
  {
    id: 'atv.tr',
    name: 'ATV',
    group: 'Ulusal',
    rungs: [
      {
        url: 'https://uae.iptv2022.com/sh/ATV_tr/tracks-v5a1/mono.ts.m3u8?filter.tracks=a1v1v2v3v4',
        quality: '1080p@4',
        note: 'frame rate is 4 fps and the stream logs PPS errors; kept because it is the only 1080p rung',
      },
      { url: 'https://uae.iptv2022.com/sh/ATV_tr/index.m3u8?filter.tracks=a1v1v2v3v4', quality: '720p@4' },
    ],
  },
  {
    id: '24tv.tr',
    name: '24 TV',
    group: 'Haber',
    rungs: [
      { url: 'https://uae.iptv2022.com/sh/TV24/index.m3u8?filter.tracks=a1v1v2v3v4', quality: '720p25' },
    ],
  },
  {
    id: 'kanald.tr',
    name: 'Kanal D',
    group: 'Ulusal',
    rungs: [
      { url: 'https://uae.iptv2022.com/sh/kanal_d/tracks-v5a1/mono.ts.m3u8?filter.tracks=a1v1v2v3v4', quality: '1080p25' },
      { url: 'https://uae.iptv2022.com/sh/kanal_d/index.m3u8?filter.tracks=a1v1v2v3v4', quality: '720p25' },
    ],
  },
];

/**
 * The header map rendered as `#EXTVLCOPT` option bodies, in the stable order.
 *
 * A line reads `http-header=<Name>: <value>`.  The value is emitted verbatim:
 * the JSON gate header contains `"`, and an attribute-style escape would turn
 * every quote into `'` and break the app's parser.  The writer strips CR/LF and
 * caps the length instead (`sanitizeRawLine()`).
 *
 * @param {Record<string,string>} [headers]
 * @returns {string[]}
 */
export function curatedHeaderLines(headers = CURATED_HEADERS) {
  return CURATED_HEADER_ORDER
    .filter((name) => headers && typeof headers[name] === 'string' && headers[name] !== '')
    .map((name) => `http-header=${name}: ${headers[name]}`);
}

/**
 * The curated feeds as synthetic playlist entries.
 *
 * The shape matches what `parseM3U()` produces (plus `weight`/`sourceOrder`), so
 * the rest of the pipeline cannot tell a curated rung from a fetched one.  A
 * fresh `headers` object and `vlcOptions` array per entry keep one rung's data
 * from being mutated through another.
 *
 * @param {{id:string,name:string,group:string,rungs:{url:string,quality?:string,note?:string}[]}[]} [feeds]
 * @returns {object[]}
 */
export function curatedEntries(feeds = CURATED_FEEDS) {
  const entries = [];
  let line = 0;
  for (const feed of Array.isArray(feeds) ? feeds : []) {
    const headers = { ...CURATED_HEADERS };
    const vlcOptions = curatedHeaderLines(headers);
    for (const rung of Array.isArray(feed && feed.rungs) ? feed.rungs : []) {
      line += 1;
      entries.push({
        name: feed.name,
        tvgId: feed.id,
        tvgName: feed.name,
        tvgLogo: '',
        group: feed.group,
        attributes: {},
        url: rung.url,
        vlcOptions: [...vlcOptions],
        headers: { ...headers },
        quality: rung.quality || '',
        sourceId: 'curated',
        // A single order counter keeps the rungs of a channel in authored order
        // after ranking; the weight already outranks every fetched copy.
        line,
        weight: CURATED_WEIGHT,
        sourceOrder: -1,
      });
    }
  }
  return entries;
}
