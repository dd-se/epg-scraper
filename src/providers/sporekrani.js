// Sporekrani provider — tabii spor 1-8, S Sport Plus and İdman TV.
//
// Source: https://www.sporekrani.com/home/channel/{slug}  (Spor Ekranı, the
// "hangi maç hangi kanalda" aggregator — yayinekrani.com serves the same data)
//
// Each channel page is a Quasar SSR app with the schedule embedded in a
// `window.__INITIAL_STATE__` JSON script tag (discovered via chrome-devtools).
// Two payload shapes occur in the wild and both are parsed:
//
//   state.common.events — the older shape: the channel's rolling ~30-day
//     event list, each { name, date_time: "YYYY-MM-DD HH:MM:SS" (Istanbul
//     wall time), sport_name, league_name, channels: [{ name, icon }, ...] }
//
//   state.common.eventRows — the current shape: rows with the same event
//     fields but `channels: [numericId, ...]`, resolved through
//     state.common.eventChannels[id] = { name, icon, providers }.  The site
//     currently serves only a ~2-day window in this shape despite its "30
//     days" blurb, so requested dates outside it are silently skipped.
//
// An event can air on several channels (e.g. a Champions League match on
// tabii Spor 1 AND CBC Sport), so the parser keeps only events whose channels
// include the page's own channel.  tabii spor 1-8 are match-day simulcast
// feeds — most days most of them carry no events at all, which is correct
// (an empty page means nothing is scheduled, not a scrape failure).
//
// Times are Istanbul wall time with the fixed +03:00 offset.  The source
// publishes **event start times only**; a programme's stop is derived from
// the next event on the page (chained across day boundaries, 24:00 for the
// last event), matching the mynet/beinsports/digiturkburada convention.

import { fetchText, createPoliteFetch } from '../http.js';
import { iconIsLive } from './icons.js';
import {
  wallToIso,
  normalizeChannelKey,
  isRealCalendarDate,
  parseClockMinutes,
  finishResult,
  defaultDates,
  splitDate,
} from './shared.js';

export { normalizeChannelKey };

export const BASE_URL = 'https://www.sporekrani.com';

// Curated channel table: display name -> page slug + XMLTV id.  Ids are the
// generic slug of the site's own display name (ASCII, no separators, `.tr`).
// `name` is the exact spelling the site uses in event.channels[].name so the
// parser can match events to the page's channel; `aliases` carries any other
// spelling the source uses for the same channel.
export const CHANNELS = [
  { name: 'tabii Spor 1', slug: 'tabii-spor-1', id: 'TABIISPOR1.tr' },
  { name: 'tabii Spor 2', slug: 'tabii-spor-2', id: 'TABIISPOR2.tr' },
  { name: 'tabii Spor 3', slug: 'tabii-spor-3', id: 'TABIISPOR3.tr' },
  { name: 'tabii Spor 4', slug: 'tabii-spor-4', id: 'TABIISPOR4.tr' },
  { name: 'tabii Spor 5', slug: 'tabii-spor-5', id: 'TABIISPOR5.tr' },
  { name: 'tabii Spor 6', slug: 'tabii-spor-6', id: 'TABIISPOR6.tr' },
  { name: 'tabii Spor 7', slug: 'tabii-spor-7', id: 'TABIISPOR7.tr' },
  { name: 'tabii Spor 8', slug: 'tabii-spor-8', id: 'TABIISPOR8.tr' },
  { name: 'S Sport Plus', slug: 's-sport-plus', id: 'SSPORTPLUS.tr' },
  // The site spells the brand "Idman TV" (ASCII I); keep the official dotted
  // spelling for the guide and match the source's via an alias.
  { name: 'İdman TV', aliases: ['Idman TV'], slug: 'idman-tv', id: 'IDMANTV.tr' },
];

// Every source spelling of a channel's name, normalized for matching.
export function channelNameKeys(channel) {
  const names = [channel?.name, ...(Array.isArray(channel?.aliases) ? channel.aliases : [])];
  return names
    .filter((name) => typeof name === 'string' && name.trim())
    .map((name) => normalizeChannelKey(name));
}

// name (and alias) -> XMLTV id.  Keys are normalized (uppercased) like the
// other providers' maps; the site's exact spelling lives in
// CHANNELS[].name/aliases.
export const CHANNEL_ID_MAP = Object.fromEntries(
  CHANNELS.flatMap((c) => channelNameKeys(c).map((key) => [key, c.id]))
);

// High-resolution broadcaster logos, keyed by XMLTV id.  Spor Ekranı's own
// channel artwork (`img.sporekrani.com/channels/…`) is small and inconsistent
// (the tabii feeds answer 109×19), so both adapters prefer these assets:
// tabii's logos for tabii Spor 1-8, S Sport Plus's 1024×1024 mark, and İdman
// TV's 1466×585 brand asset.  Tabii only publishes 1500×1500 PNGs (~1.15 MB
// each: its own channel pages reference them and the image CDN 404s every
// other size), so the tabii files here are 384×384 PNGs (~60 KB) derived from
// those official assets and re-hosted on pomf2.lain.la (source image ids
// 43216, 43211-43215, 51611, 60593).  This host is third-party and can
// disappear without notice, like the broadcaster ones, so scrape() probes
// each URL through the polite transport and keeps the source icon on a dead
// asset — a missing logo never fails a guide.
export const CHANNEL_ICON_OVERRIDES = {
  'TABIISPOR1.tr': 'https://pomf2.lain.la/f/h3v7pjs1.png',
  'TABIISPOR2.tr': 'https://pomf2.lain.la/f/yrx0pvd6.png',
  'TABIISPOR3.tr': 'https://pomf2.lain.la/f/088i9x7q.png',
  'TABIISPOR4.tr': 'https://pomf2.lain.la/f/7n0ynp7t.png',
  'TABIISPOR5.tr': 'https://pomf2.lain.la/f/2tyekwfe.png',
  'TABIISPOR6.tr': 'https://pomf2.lain.la/f/wet7eua8.png',
  'TABIISPOR7.tr': 'https://pomf2.lain.la/f/ck80edst.png',
  'TABIISPOR8.tr': 'https://pomf2.lain.la/f/l0jdtqwn.png',
  'SSPORTPLUS.tr':
    'https://static.ssportplus.com/wp-content/uploads/2025/11/S_Sport_Plus_Logo.png',
  'IDMANTV.tr':
    'https://upload.wikimedia.org/wikipedia/commons/2/2b/%C4%B0dman_TV_%282019%29.png',
};

export function mapChannelId(name) {
  return CHANNEL_ID_MAP[normalizeChannelKey(name)];
}

export function channelPageUrl(slug) {
  return `${BASE_URL}/home/channel/${slug}`;
}

// ---- Pure parsers (fixture-testable, no I/O) ----

// Pull the `window.__INITIAL_STATE__` JSON out of the page.  The assignment
// is one JSON object (brace-balanced scan is string-aware so `{`/`}` inside
// string values can't derail it).  Degrades to undefined on missing markup.
export function extractInitialState(html) {
  const source = html == null ? '' : String(html);
  const marker = 'window.__INITIAL_STATE__=';
  const start = source.indexOf(marker);
  if (start === -1) return undefined;
  const jsonStart = start + marker.length;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = jsonStart; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) return undefined;
  try {
    return JSON.parse(source.slice(jsonStart, end + 1));
  } catch {
    return undefined;
  }
}

// Resolve an event's channel records into `{ name, icon }` views.  Legacy
// pages put objects in `channels[]`; current pages put numeric ids that must
// be looked up in `common.eventChannels`.  Malformed entries are skipped.
function eventChannelViews(event, eventChannels) {
  const entries = Array.isArray(event?.channels) ? event.channels : [];
  const views = [];
  for (const entry of entries) {
    if (entry && typeof entry === 'object') {
      views.push({ name: entry.name, icon: entry.icon });
      continue;
    }
    const record = eventChannels?.[String(entry)];
    if (record && typeof record === 'object') {
      views.push({ name: record.name, icon: record.icon });
    }
  }
  return views;
}

// Parse one channel page into the events that air on `channelName`:
// [{ date: "YYYY-MM-DD", startMin, title, category }] plus the page's own
// channel icon.  Events are kept only when the page's own channel appears
// in the event's channels — the same match often airs on other channels
// too.  The first matching channel logo (`img.sporekrani.com/channels/…`)
// found is returned as `channelIcon`.  A missing or malformed page degrades
// to an empty result, never a crash.
export function parseChannelPage(html, channelName, aliases = []) {
  const state = extractInitialState(html);
  const common = state?.common;
  const legacyEvents = Array.isArray(common?.events) ? common.events : [];
  const rows = Array.isArray(common?.eventRows) ? common.eventRows : [];
  const eventChannels =
    common?.eventChannels && typeof common.eventChannels === 'object' ? common.eventChannels : undefined;
  const keys = new Set(channelNameKeys({ name: channelName, aliases }));
  if (keys.size === 0) return { events: [] };
  const out = [];
  let channelIcon;
  for (const event of [...legacyEvents, ...rows]) {
    const own = eventChannelViews(event, eventChannels).find(
      (c) => keys.has(normalizeChannelKey(c.name))
    );
    if (!own) continue;
    if (
      channelIcon == null &&
      typeof own.icon === 'string' &&
      /^https?:\/\//i.test(own.icon) &&
      !own.icon.includes('|')
    ) {
      channelIcon = own.icon;
    }
    const title = typeof event.name === 'string' ? event.name.replace(/\s+/g, ' ').trim() : '';
    const dt = typeof event.date_time === 'string' ? event.date_time.trim() : '';
    const timeMatch = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/.exec(dt);
    if (!title || !timeMatch) continue;
    const startMin = parseClockMinutes(Number(timeMatch[4]), Number(timeMatch[5]), {
      allowEndOfDay: true,
    });
    if (startMin == null) continue;
    // Impossible calendar dates (month 13, Feb 30) would silently roll into
    // a different month via wallToIso — validate like the other parsers.
    if (!isRealCalendarDate(Number(timeMatch[1]), Number(timeMatch[2]), Number(timeMatch[3]))) {
      continue;
    }
    const category =
      typeof event.sport_name === 'string' && event.sport_name.trim()
        ? event.sport_name.replace(/\s+/g, ' ').trim()
        : undefined;
    out.push({
      date: `${timeMatch[1]}-${timeMatch[2]}-${timeMatch[3]}`,
      startMin,
      title,
      category,
    });
  }
  return { events: out, channelIcon };
}

// The page's own channel logo — the first channels[].icon matching the
// page channel (see parseChannelPage).  Pure convenience wrapper so the
// scrape does not have to reach into the parse result's shape.
export function parseChannelIcon(html, channelName, aliases = []) {
  return parseChannelPage(html, channelName, aliases).channelIcon;
}

// ---- scrape ----

// Scrape the requested window.  Each channel page carries the full rolling
// ~30-day list, so one fetch per channel covers every requested date inside
// the window (dates outside it are silently skipped — the source cannot
// serve arbitrary past/future days).  A failed page degrades to a warning.
export async function scrape({
  dates,
  fetchImpl,
  log = () => {},
  politenessDelayMs = 500,
  maxChannels = Infinity,
  fetchOptions: inputFetchOptions = {},
} = {}) {
  const fetchOptions = {
    ...inputFetchOptions,
    fetchImpl: createPoliteFetch(fetchImpl, politenessDelayMs),
  };
  const activeDates =
    dates && dates.length > 0 ? dates : defaultDates();
  const requested = new Set(activeDates);

  const channels = CHANNELS.slice(0, maxChannels);
  const programmes = [];
  const channelIcons = new Map(); // channel id -> logo from the page's own channels[] entry
  let failures = 0;

  for (const channel of channels) {
    const url = channelPageUrl(channel.slug);
    let html;
    try {
      html = await fetchText(url, { fetchImpl, ...fetchOptions });
    } catch (error) {
      failures++;
      log(`warn: ${channel.name} fetch failed: ${error.message}`);
      continue;
    }

    const { events, channelIcon } = parseChannelPage(html, channel.name, channel.aliases);
    if (channelIcon) channelIcons.set(channel.id, channelIcon);
    // Events are already sorted by the site, but sort defensively so stops
    // chain from the chronologically next event across day boundaries.
    events.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);

    let inWindow = 0;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (!requested.has(event.date)) continue;
      inWindow++;
      const next = events[i + 1];
      const { year, month, day } = splitDate(event.date);
      const nextParts = next ? splitDate(next.date) : { year, month, day };
      const start = wallToIso(year, month, day, event.startMin);
      const stop = wallToIso(nextParts.year, nextParts.month, nextParts.day, next ? next.startMin : 24 * 60);
      // Two events with the same start time (simulcast listing duplicated)
      // would make a zero-length programme — skip it instead of emitting
      // garbage.  ISO strings compare correctly at a fixed +03:00 offset.
      if (stop <= start) continue;
      programmes.push({
        channel: channel.id,
        start,
        stop,
        title: event.title,
        category: event.category,
      });
    }
    log(`ok:   ${channel.name}: ${events.length} events in page, ${inWindow} in window`);
  }

  // Prefer the broadcaster's high-resolution logo, but only while it is
  // really served: the Spor Ekranı artwork parsed from each page stays in
  // place when the asset is gone.
  for (const channel of channels) {
    const url = CHANNEL_ICON_OVERRIDES[channel.id];
    if (!url) continue;
    const live = await iconIsLive(url, fetchOptions);
    if (live === true) {
      channelIcons.set(channel.id, url);
    } else if (live === false) {
      log(`warn: ${channel.name} icon override unavailable — keeping the source icon`);
    }
  }

  // Dedupe exact repeats and return in the canonical (channel, start) order.
  return finishResult({
    channels: channels.map((c) => {
      const icon = channelIcons.get(c.id);
      return icon ? { id: c.id, name: c.name, icon } : { id: c.id, name: c.name };
    }),
    programmes,
    days: activeDates.length,
    failures,
    log,
  });
}