// beIN Sports provider — beIN Sports 1..4 yayın akışı.
//
// Source: https://beinsports.com.tr/yayin-akisi/{channel}/{day}
// (e.g. https://beinsports.com.tr/yayin-akisi/beinsports-2/sali)
//
// Each page is server-rendered Next.js with the full guide embedded in a
// `__NEXT_DATA__` JSON script tag (discovered via chrome-devtools):
//
//   props.pageProps.days             — the 7 weekday tags (pazartesi..pazar)
//   props.pageProps.activeLeagues    — the beIN channels (rewriteId + channelId
//                                        + image logo URL)
//   props.pageProps.data.event_date  — "YYYY-MM-DD" the day page actually serves
//   props.pageProps.data.listTvGuides — [{ channel_id, event_time: "HH:MM:SS",
//                                        name, ... }] for the selected channel
//
// Like Hürriyet, the site publishes exactly one Mon–Sun week: the weekday tag
// selects that week's day, so the provider clamps any requested window to the
// week containing its first date.  Times are Istanbul wall time with the
// fixed +03:00 offset; a programme's stop is the next programme's start (or
// end of day for the last slot), matching the mynet provider's convention.

import { decodeEntities } from '../entities.js';
import { fetchText, fetchResponseWithRetry, createPoliteFetch } from '../http.js';
import {
  weekDays,
  weekdayIndex,
  normalizeChannelKey,
  isRealCalendarDate,
  parseClockMinutes,
  deriveStartOnlyProgrammes,
  finishResult,
  splitDate,
} from './shared.js';

export const BASE_URL = 'https://beinsports.com.tr';

// Day tags in URL order (Mon=0..Sun=6).  Matches slugForDate() from hurriyet.
export const DAY_TAGS = [
  'pazartesi',
  'sali',
  'carsamba',
  'persembe',
  'cuma',
  'cumartesi',
  'pazar',
];

// Curated channel-id map: display name -> XMLTV id (see src/slug.js for the
// format).  Case is preserved, so the beIN brand token stays `beIN`.
export const CHANNEL_ID_MAP = {
  'BEIN SPORTS 1': 'BEINSPORTS1.tr',
  'BEIN SPORTS 2': 'BEINSPORTS2.tr',
  'BEIN SPORTS 3': 'BEINSPORTS3.tr',
  'BEIN SPORTS 4': 'BEINSPORTS4.tr',
};

// Display name -> site URL slug (rewriteId).  The site itself also serves
// "bein-sports-haber", which is not part of this provider's channel list.
export const CHANNEL_REWRITES = {
  'BEIN SPORTS 1': 'beinsports',
  'BEIN SPORTS 2': 'beinsports-2',
  'BEIN SPORTS 3': 'beinsports-3',
  'BEIN SPORTS 4': 'beinsports-4',
};

// Larger, transparent 275x197 badges for the four feeds, from DigiturkBurada's
// public channel pages.  beinsports.com.tr embeds only 83x64 artwork (with a
// dropdown chevron baked into it) in `activeLeagues[].image`, so the adapter
// prefers these — but they are third-party assets, so scrape() probes each URL
// before adopting it and keeps the same-site logo when one is gone.  Channel 3
// is the exception to the file-name pattern: the unsuffixed name is a 70-byte
// 1x1 placeholder, while the real asset carries `-1`.
export const CHANNEL_ICON_OVERRIDES = {
  'BEIN SPORTS 1':
    'https://www.digiturkburada.com.tr/kanal3/kanal-buyuk/bein-sports-hd-1-buyuk.png',
  'BEIN SPORTS 2':
    'https://www.digiturkburada.com.tr/kanal3/kanal-buyuk/bein-sports-hd-2-buyuk.png',
  'BEIN SPORTS 3':
    'https://www.digiturkburada.com.tr/kanal3/kanal-buyuk/bein-sports-hd-3-buyuk-1.png',
  'BEIN SPORTS 4':
    'https://www.digiturkburada.com.tr/kanal3/kanal-buyuk/bein-sports-hd-4-buyuk.png',
};

// A real badge is a few kilobytes; the site's retired-path placeholder is
// 70 bytes of 1x1 PNG, which must never become a channel icon.
const MIN_ICON_BYTES = 200;

export { normalizeChannelKey };

export function mapChannelId(name) {
  return CHANNEL_ID_MAP[normalizeChannelKey(name)];
}

export function channelRewrite(name) {
  return CHANNEL_REWRITES[normalizeChannelKey(name)];
}

export function dayPageUrl(rewriteId, dayTag) {
  return `${BASE_URL}/yayin-akisi/${rewriteId}/${dayTag}`;
}

// ---- Pure parsers (fixture-testable, no I/O) ----

function matchJson(source, pattern) {
  const match = pattern.exec(source);
  return match ? match[1] : undefined;
}

// Pull the pageProps out of the __NEXT_DATA__ script tag.
function pageProps(html) {
  const source = html == null ? '' : String(html);
  const json = matchJson(source, /<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!json) return undefined;
  try {
    const data = JSON.parse(json);
    return data?.props?.pageProps;
  } catch {
    return undefined;
  }
}

// A channel logo is only accepted when it is a single clean http(s) URL.
// This deliberately rejects pipe-joined garbage some guides carry
// ("url1|url2|url3|url4") — such a string must never become a channel <icon>.
function cleanLogoUrl(value) {
  if (typeof value !== 'string') return undefined;
  const url = value.trim();
  if (!/^https?:\/\/[^\s|]+$/.test(url)) return undefined;
  return url;
}

// Probe `url` for a usable image.  Returns true (adopt it), false (answered
// but unusable — warn and keep the source icon), or null when the transport
// cannot be judged: browser mode exposes no response headers.  The probe uses
// the same retrying, timeout-bounded transport (and polite wrapper) as page
// fetches, and never throws: a dead override costs only the better icon, not
// the guide.  The HTTP content type must be an image so an HTML error page
// cannot pass, and a body below MIN_ICON_BYTES rejects the 1x1 placeholder
// served for retired paths.
async function iconIsLive(url, options = {}) {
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
    // is optional, so leave the same-site icon alone instead of calling this a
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

// Parse a yayin-akisi page into the channels it advertises (activeLeagues).
// Degrades to [] on missing/malformed markup.
export function parseChannelList(html) {
  const props = pageProps(html);
  const leagues = Array.isArray(props?.activeLeagues) ? props.activeLeagues : [];
  const channels = [];
  const seen = new Set();
  for (const league of leagues) {
    const rewriteId = typeof league?.rewriteId === 'string' ? league.rewriteId : '';
    const channelId = league?.channelId;
    if (rewriteId && channelId != null && !seen.has(rewriteId)) {
      seen.add(rewriteId);
      const entry = { rewriteId, channelId: Number(channelId) };
      const image = cleanLogoUrl(league?.image);
      if (image) entry.image = image;
      channels.push(entry);
    }
  }
  return channels;
}

// Parse one day page into { date: "YYYY-MM-DD", slots: [{ channelId, startMin,
// title }] }.  Degrades to an empty result instead of crashing.
export function parseDayPage(html) {
  const props = pageProps(html);
  if (!props?.data || !Array.isArray(props.data.listTvGuides)) {
    return { date: undefined, slots: [] };
  }
  const { data } = props;
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(data.event_date || ''));
  const date =
    dateMatch &&
    isRealCalendarDate(Number(dateMatch[1]), Number(dateMatch[2]), Number(dateMatch[3]))
      ? String(data.event_date)
      : undefined;
  const slots = [];
  for (const item of data.listTvGuides) {
    const title = typeof item?.name === 'string' ? decodeEntities(item.name).trim() : '';
    const time = typeof item?.event_time === 'string' ? item.event_time : '';
    const timeMatch = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(time.trim());
    if (!title || !timeMatch) continue;
    const startMin = parseClockMinutes(Number(timeMatch[1]), Number(timeMatch[2]), {
      allowEndOfDay: true,
    });
    if (startMin == null) continue;
    slots.push({ channelId: Number(item.channel_id), startMin, title });
  }
  return { date, slots };
}

// ---- scrape ----

// Scrape the requested window (clamped to the current Mon–Sun week).  A
// failed day page degrades to a warning, never a crash.
export async function scrape({
  dates,
  fetchImpl,
  log = () => {},
  politenessDelayMs = 300,
  fetchOptions: inputFetchOptions = {},
} = {}) {
  const fetchOptions = {
    ...inputFetchOptions,
    fetchImpl: createPoliteFetch(fetchImpl, politenessDelayMs),
  };
  const channelsById = new Map();
  const channels = [];
  const programmes = [];
  let failures = 0;

  const reference = dates && dates.length > 0 ? new Date(`${dates[0]}T12:00:00Z`) : new Date();
  const week = weekDays(reference);
  if (
    dates &&
    dates.length > 0 &&
    (dates[0] !== week[0] || dates[dates.length - 1] !== week[week.length - 1])
  ) {
    log(`note: beinsports publishes one Mon-Sun week; scraping ${week[0]}..${week[6]}`);
  }

  const tagsForWeek = week.map((date) => DAY_TAGS[weekdayIndex(date)]);

  for (const name of Object.keys(CHANNEL_REWRITES)) {
    const id = mapChannelId(name);
    if (!channelsById.has(id)) {
      const entry = { id, name };
      channelsById.set(id, entry);
      channels.push(entry);
    }

    const rewriteId = channelRewrite(name);
    for (let i = 0; i < week.length; i++) {
      const date = week[i];
      const tag = tagsForWeek[i];
      const url = dayPageUrl(rewriteId, tag);
      let html;
      try {
        html = await fetchText(url, { fetchImpl, ...fetchOptions });
      } catch (error) {
        failures++;
        log(`warn: ${name} (${tag}) fetch failed: ${error.message}`);
        continue;
      }

      // Every day page carries the full activeLeagues table including each
      // channel's logo — capture our own channel's icon once (first wins).
      // No extra requests: this parses HTML already fetched for the guide.
      const entry = channelsById.get(id);
      if (entry && entry.icon == null) {
        const advertised = parseChannelList(html).find((c) => c.rewriteId === rewriteId);
        if (advertised?.image) entry.icon = advertised.image;
      }

      const { date: servedDate, slots } = parseDayPage(html);
      if (servedDate && servedDate !== date) {
        // Stamping the requested date onto a page that actually serves another
        // one publishes a whole day of misdated programmes. Other day-page
        // adapters (trt, digiturkburada) drop such pages; do the same here.
        log(`warn: ${name} (${tag}) served ${servedDate}, expected ${date} — skipped`);
        continue;
      }

      const { year, month, day } = splitDate(date);
      programmes.push(
        ...deriveStartOnlyProgrammes(slots, { channel: id, year, month, day })
      );
      log(`ok:   ${name} (${tag}): ${slots.length} programmes`);
    }
  }

  // Prefer the larger DigiturkBurada badge, but only while it is really
  // served: the override is third-party and can disappear without notice, in
  // which case the icon parsed from activeLeagues[] stays in place.
  for (const [name, url] of Object.entries(CHANNEL_ICON_OVERRIDES)) {
    const entry = channelsById.get(mapChannelId(name));
    if (!entry) continue;
    const live = await iconIsLive(url, fetchOptions);
    if (live === true) {
      entry.icon = url;
    } else if (live === false) {
      log(`warn: ${name} icon override unavailable — keeping the source icon`);
    }
  }

  // Dedupe exact repeats and return in the canonical (channel, start) order.
  return finishResult({ channels, programmes, days: week.length, failures, log });
}
