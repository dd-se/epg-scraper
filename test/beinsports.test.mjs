import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  parseDayPage,
  parseChannelList,
  mapChannelId,
  normalizeChannelKey,
  channelRewrite,
  dayPageUrl,
  scrape,
  DAY_TAGS,
} from '../src/providers/beinsports.js';
import { weekDays } from '../src/providers/hurriyet.js';
import { runCli } from '../src/cli.js';

const fixture = (name) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/beinsports/${name}`, import.meta.url)), 'utf8');

const day1Html = fixture('day-beinsports-sali.html'); // beIN Sports 1 (channelId 1)
const day2Html = fixture('day-beinsports-2-sali.html'); // beIN Sports 2 (channelId 2)

const response = (html) => ({ ok: true, status: 200, text: async () => html });
// The override probe requires an image content type and a real (non-1x1)
// body; mirror both so the stub behaves like the live DigiturkBurada host.
const pngResponse = (bytes = 4429) => ({
  ok: true,
  status: 200,
  headers: new Headers({ 'content-type': 'image/png', 'content-length': String(bytes) }),
  text: async () => '\uFFFDPNG' + 'x'.repeat(Math.max(0, bytes - 4)),
});
// The fixtures are one Tuesday page. Re-stamp the served date to the weekday in
// the requested URL so the stub behaves like the real site (which serves the
// date it was asked for) instead of tripping the wrong-day guard on 6 of 7
// pages.
const clampWeek = weekDays(new Date('2026-09-07T12:00:00Z'));
const responseForUrl = (url, html) => {
  const tag = String(url).split('/').pop();
  const date = DAY_TAGS.includes(tag) ? clampWeek[DAY_TAGS.indexOf(tag)] : undefined;
  return response(
    date ? html.replace('"event_date": "2026-09-08"', `"event_date": "${date}"`) : html
  );
};

describe('beinsports parseDayPage (fixtures)', () => {
  it('extracts the served date and programme slots', () => {
    const { date, slots } = parseDayPage(day1Html);
    expect(date).toBe('2026-09-08');
    expect(slots.length).toBe(7);
    expect(slots[0]).toEqual({ channelId: 1, startMin: 10 * 60 + 30, title: 'beIN Süper Lig' });
    expect(slots[1].title).toBe('Trio');
    expect(slots[slots.length - 1].startMin).toBe(20 * 60);
    expect(slots.every((s) => Number.isInteger(s.channelId))).toBe(true);
  });

  it('parses the channel 2 fixture', () => {
    const { slots } = parseDayPage(day2Html);
    expect(slots.length).toBe(4);
    expect(slots.every((s) => s.channelId === 2)).toBe(true);
    expect(slots[0].title).toBe('TFF 1.Lig Haftanın Golleri');
  });

  it('degrades gracefully on malformed markup', () => {
    expect(parseDayPage('<html>nothing</html>')).toEqual({ date: undefined, slots: [] });
    expect(parseDayPage(undefined)).toEqual({ date: undefined, slots: [] });
  });

  it('discovers channels from activeLeagues', () => {
    const channels = parseChannelList(day1Html);
    expect(channels).toEqual([
      {
        rewriteId: 'beinsports',
        channelId: 1,
        image: 'https://media-cf.tr.beinsports.com/App_Themes/2011/gfx/beinlogo/bein_sports1.png',
      },
      {
        rewriteId: 'beinsports-2',
        channelId: 2,
        image: 'https://media-cf.tr.beinsports.com/App_Themes/2011/gfx/beinlogo/bein_sports2.png',
      },
    ]);
  });

  it('rejects pipe-joined and non-URL logo garbage', () => {
    const pipe = 'https://a.example/x.png|https://a.example/x.png';
    const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          activeLeagues: [
            { rewriteId: 'good', channelId: 1, image: 'https://cdn.example.com/logo.png' },
            { rewriteId: 'piped', channelId: 2, image: pipe },
            { rewriteId: 'relative', channelId: 3, image: '/gfx/logo.png' },
            { rewriteId: 'blank', channelId: 4, image: '' },
            { rewriteId: 'missing', channelId: 5 },
          ],
        },
      },
    })}</script>`;
    const channels = parseChannelList(html);
    expect(channels.find((c) => c.rewriteId === 'good').image).toBe(
      'https://cdn.example.com/logo.png'
    );
    // Pipe-joined (the epgshare01 failure mode), relative, blank and
    // missing images degrade to no image — never a corrupt icon.
    for (const id of ['piped', 'relative', 'blank', 'missing']) {
      expect(channels.find((c) => c.rewriteId === id)).not.toHaveProperty('image');
    }
  });
});

describe('beinsports channel id mapping', () => {
  it('maps the four beIN Sports feeds to epgshare01 ids', () => {
    expect(mapChannelId('BEIN SPORTS 1')).toBe('BEINSPORTS1.tr');
    expect(mapChannelId('BeIN Sports 2')).toBe('BEINSPORTS2.tr');
    expect(mapChannelId('BEIN SPORTS 3')).toBe('BEINSPORTS3.tr');
    expect(mapChannelId('BEIN SPORTS 4')).toBe('BEINSPORTS4.tr');
    expect(mapChannelId('BEIN SPORTS 5')).toBeUndefined(); // not served by the site
  });

  it('normalizes keys and builds day page urls', () => {
    expect(normalizeChannelKey('  beIN   sports 1 ')).toBe('BEIN SPORTS 1');
    expect(channelRewrite('BEIN SPORTS 2')).toBe('beinsports-2');
    expect(dayPageUrl('beinsports-2', 'sali')).toBe(
      'https://beinsports.com.tr/yayin-akisi/beinsports-2/sali'
    );
    expect(DAY_TAGS).toHaveLength(7);
  });
});

describe('beinsports scrape (stubbed week)', () => {
  const week = weekDays(new Date('2026-09-07T12:00:00Z')); // Mon..Sun

  it('scrapes every channel for every weekday of the week', async () => {
    const urls = [];
    const result = await scrape({
      dates: week,
      fetchImpl: async (url) => {
        urls.push(url);
        if (String(url).includes('digiturkburada.com.tr')) return pngResponse();
        return responseForUrl(url, url.includes('beinsports-2') ? day2Html : day1Html);
      },
      log: () => {},
      politenessDelayMs: 0,
    });

    expect(result.days).toBe(7);
    expect(result.failures).toBe(0);
    expect(result.channels.map((c) => c.id)).toEqual([
      'BEINSPORTS1.tr',
      'BEINSPORTS2.tr',
      'BEINSPORTS3.tr',
      'BEINSPORTS4.tr',
    ]);
    // Logos: the 275x197 DigiturkBurada overrides win when the probe gets a
    // real image, so all four are set even though the stub day pages advertise
    // only channels 1 and 2.  Channel 3's asset is the `-1`-suffixed file.
    const icons = Object.fromEntries(result.channels.map((c) => [c.id, c.icon]));
    expect(icons['BEINSPORTS1.tr']).toBe(
      'https://www.digiturkburada.com.tr/kanal3/kanal-buyuk/bein-sports-hd-1-buyuk.png'
    );
    expect(icons['BEINSPORTS2.tr']).toBe(
      'https://www.digiturkburada.com.tr/kanal3/kanal-buyuk/bein-sports-hd-2-buyuk.png'
    );
    expect(icons['BEINSPORTS3.tr']).toBe(
      'https://www.digiturkburada.com.tr/kanal3/kanal-buyuk/bein-sports-hd-3-buyuk-1.png'
    );
    expect(icons['BEINSPORTS4.tr']).toBe(
      'https://www.digiturkburada.com.tr/kanal3/kanal-buyuk/bein-sports-hd-4-buyuk.png'
    );
    for (const icon of Object.values(icons)) {
      if (icon == null) continue;
      expect(icon).toMatch(/^https?:\/\/[^\s|]+$/);
      expect(icon).not.toContain('|');
    }
    // 7 days x 7 days-worth of slots: channels 1/3/4 serve 7 slots, channel
    // 2 serves 4 (the stub returns the matching fixture per channel).
    expect(result.programmes).toHaveLength(7 * (7 + 4 + 7 + 7));
    const ids = new Set(result.channels.map((c) => c.id));
    expect(result.programmes.every((p) => ids.has(p.channel))).toBe(true);
    expect(result.programmes.every((p) => p.start.endsWith('+03:00'))).toBe(true);
    expect(urls).toHaveLength(4 * 7 + 4); // 28 day pages + one probe per icon
  });

  it('falls back to the same-site icon when an override is dead or a 1x1 placeholder', async () => {
    const logs = [];
    const result = await scrape({
      dates: week,
      fetchImpl: async (url) => {
        const target = String(url);
        if (target.includes('digiturkburada.com.tr')) {
          if (target.endsWith('bein-sports-hd-2-buyuk.png')) {
            return { ok: false, status: 404, body: { cancel: async () => {} }, text: async () => '' };
          }
          return pngResponse(70); // 1x1 placeholder served for retired paths
        }
        return responseForUrl(target, target.includes('beinsports-2') ? day2Html : day1Html);
      },
      log: (line) => logs.push(line),
      politenessDelayMs: 0,
    });

    const icons = Object.fromEntries(result.channels.map((c) => [c.id, c.icon]));
    // Channel 2's override 404s; the others answer with the 70-byte
    // placeholder.  The icons parsed from activeLeagues[] therefore stay: the
    // stub only advertises channels 1 and 2, so 3 and 4 have none.
    expect(icons['BEINSPORTS1.tr']).toBe(
      'https://media-cf.tr.beinsports.com/App_Themes/2011/gfx/beinlogo/bein_sports1.png'
    );
    expect(icons['BEINSPORTS2.tr']).toBe(
      'https://media-cf.tr.beinsports.com/App_Themes/2011/gfx/beinlogo/bein_sports2.png'
    );
    expect(icons['BEINSPORTS3.tr']).toBeUndefined();
    expect(icons['BEINSPORTS4.tr']).toBeUndefined();
    expect(logs.filter((line) => line.includes('icon override unavailable'))).toHaveLength(4);
  });

  it('rejects a 200 HTML answer and keeps the same-site icon', async () => {
    const logs = [];
    const result = await scrape({
      dates: week,
      fetchImpl: async (url) => {
        const target = String(url);
        if (target.includes('digiturkburada.com.tr')) {
          // A WAF/error page served with 200 and a large body: only the
          // content type distinguishes it from a real badge.
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
            text: async () => '<!doctype html><title>blocked</title>' + 'x'.repeat(5000),
          };
        }
        return responseForUrl(target, target.includes('beinsports-2') ? day2Html : day1Html);
      },
      log: (line) => logs.push(line),
      politenessDelayMs: 0,
    });

    const icons = Object.fromEntries(result.channels.map((c) => [c.id, c.icon]));
    expect(icons['BEINSPORTS1.tr']).toBe(
      'https://media-cf.tr.beinsports.com/App_Themes/2011/gfx/beinlogo/bein_sports1.png'
    );
    expect(icons['BEINSPORTS2.tr']).toBe(
      'https://media-cf.tr.beinsports.com/App_Themes/2011/gfx/beinlogo/bein_sports2.png'
    );
    expect(icons['BEINSPORTS3.tr']).toBeUndefined();
    expect(icons['BEINSPORTS4.tr']).toBeUndefined();
    expect(logs.filter((line) => line.includes('icon override unavailable'))).toHaveLength(4);
  });

  it('keeps the same-site icon without a warning when the transport has no headers', async () => {
    // Browser mode renders the image request into HTML and exposes no response
    // headers, so the override cannot be verified — that is not a dead asset
    // and must not produce a failure warning.
    const logs = [];
    const result = await scrape({
      dates: week,
      fetchImpl: async (url) => {
        const target = String(url);
        if (target.includes('digiturkburada.com.tr')) {
          return { ok: true, status: 200, text: async () => 'x'.repeat(5000) };
        }
        return responseForUrl(target, target.includes('beinsports-2') ? day2Html : day1Html);
      },
      log: (line) => logs.push(line),
      politenessDelayMs: 0,
    });

    const icons = Object.fromEntries(result.channels.map((c) => [c.id, c.icon]));
    expect(icons['BEINSPORTS1.tr']).toBe(
      'https://media-cf.tr.beinsports.com/App_Themes/2011/gfx/beinlogo/bein_sports1.png'
    );
    expect(icons['BEINSPORTS2.tr']).toBe(
      'https://media-cf.tr.beinsports.com/App_Themes/2011/gfx/beinlogo/bein_sports2.png'
    );
    expect(icons['BEINSPORTS3.tr']).toBeUndefined();
    expect(icons['BEINSPORTS4.tr']).toBeUndefined();
    expect(logs.filter((line) => line.includes('icon override unavailable'))).toHaveLength(0);
  });

  it('clamps any requested window to the current Mon-Sun week', async () => {
    const urls = [];
    await scrape({
      dates: ['2026-09-09', '2026-09-10'],
      fetchImpl: async (url) => {
        urls.push(url);
        return responseForUrl(url, day1Html);
      },
      log: () => {},
      politenessDelayMs: 0,
    });
    expect(urls).toHaveLength(4 * 7 + 4); // full week, not 2 days (+ icon probes)
  });

  it('computes stop from the next slot and ends the day at 24:00', async () => {
    const result = await scrape({
      dates: ['2026-09-08'],
      fetchImpl: async (url) => responseForUrl(url, url.includes('beinsports-2') ? day2Html : day1Html),
      log: () => {},
      politenessDelayMs: 0,
    });
    // The window is clamped to the whole Mon-Sun week; look at Tuesday.
    const tue = result.programmes.filter((p) => p.start.startsWith('2026-09-08'));
    const ch1 = tue.filter((p) => p.channel === 'BEINSPORTS1.tr');
    expect(ch1[0].start).toBe('2026-09-08T10:30:00+03:00');
    expect(ch1[0].stop).toBe('2026-09-08T11:30:00+03:00'); // next slot
    expect(ch1[ch1.length - 1].stop).toBe('2026-09-09T00:00:00+03:00'); // end of day
    // Every day of the week is covered.
    const monday = result.programmes.filter((p) => p.start.startsWith('2026-09-07'));
    expect(monday.length).toBeGreaterThan(0);
  });

  it('skips a page whose served date does not match the requested day', async () => {
    const logs = [];
    const result = await scrape({
      dates: week,
      // Every page claims to be 2026-09-01, a date outside the requested week.
      fetchImpl: async () =>
        response(day1Html.replace('"event_date": "2026-09-08"', '"event_date": "2026-09-01"')),
      log: (line) => logs.push(line),
      politenessDelayMs: 0,
    });
    expect(result.programmes).toEqual([]);
    expect(logs.filter((line) => line.includes('served 2026-09-01, expected'))).toHaveLength(28);
    expect(logs.filter((line) => line.includes('— skipped'))).toHaveLength(28);
  });

  it('degrades gracefully when all pages fail', async () => {
    const logs = [];
    const result = await scrape({
      dates: week,
      fetchImpl: async () => {
        throw new Error('HTTP 503');
      },
      log: (line) => logs.push(line),
      politenessDelayMs: 0,
      fetchOptions: { retries: 0 }, // avoid fetchText's bounded retry backoff
    });
    // The channel list is static, so it survives total failure; the
    // programme list is what the CLI guards on.
    expect(result.channels).toHaveLength(4);
    expect(result.programmes).toEqual([]);
    expect(result.failures).toBe(4 * 7);
    expect(logs.filter((l) => l.includes('fetch failed'))).toHaveLength(28);
    // The icon overrides are unreachable too; each falls back to no icon
    // (the pages that would have advertised one all failed).
    expect(logs.filter((l) => l.includes('icon override unavailable'))).toHaveLength(4);
  });
});

describe('beinsports cli integration (stubbed fetch, temp output)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = path.join(
      process.env.TMPDIR || '/tmp',
      `epg-scraper-test-${process.pid}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(tmpDir, { recursive: true });
  });

  it('writes a gzipped xmltv file and reports success', async () => {
    const { default: fs } = await import('node:fs');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) =>
      responseForUrl(String(url), String(url).includes('beinsports-2') ? day2Html : day1Html);
    try {
      const out = path.join(tmpDir, 'bein.xml.gz');
      const exit = await runCli({
        argv: ['--provider', 'beinsports', '--out', out, '--date', '2026-09-08', '--quiet'],
        stdout: { write: () => {} },
        stderr: { write: () => {} },
        cwd: tmpDir,
      });
      expect(exit).toBe(0);
      expect(fs.existsSync(out)).toBe(true);
      expect(fs.statSync(out).size).toBeGreaterThan(1000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('refuses to write an empty guide when scraping fails', async () => {
    const originalFetch = globalThis.fetch;
    // Serve well-formed pages with no guide data so every request succeeds
    // fast (a throwing stub would stall on fetchText's bounded retries).
    globalThis.fetch = async () => response('<html><body>no guide</body></html>');
    try {
      const stderr = [];
      const exit = await runCli({
        argv: ['--provider', 'beinsports', '--out', path.join(tmpDir, 'none.xml.gz'), '--quiet'],
        stdout: { write: () => {} },
        stderr: { write: (s) => stderr.push(s) },
        cwd: tmpDir,
      });
      expect(exit).toBe(1);
      expect(stderr.join('')).toMatch(/nothing scraped/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});