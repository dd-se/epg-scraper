import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.js';
import {
  buildChannelsUrl,
  buildEventsUrl,
  parseApiEnvelope,
  parseChannelDirectory,
  parseDayEvents,
  scrape,
} from '../src/providers/sporekraniapi.js';
import { CHANNELS, CHANNEL_ICON_OVERRIDES } from '../src/providers/sporekrani.js';

const dayFixture = readFileSync(
  fileURLToPath(new URL('./fixtures/sporekraniapi/2026-09-30.json', import.meta.url)),
  'utf8'
);
const response = (body, { ok = true, status = 200 } = {}) => ({
  ok,
  status,
  text: async () => body,
});
const pngResponse = () => ({
  ok: true,
  status: 200,
  headers: new Headers({ 'content-type': 'image/png' }),
  text: async () => '\uFFFDPNG' + 'x'.repeat(500),
});
const deadResponse = () => ({
  ok: false,
  status: 404,
  body: { cancel: async () => {} },
  text: async () => '',
});
const isIconUrl = (url) =>
  Object.values(CHANNEL_ICON_OVERRIDES).some((icon) => String(url) === icon);

describe('sporekraniapi API contract', () => {
  it('builds the authenticated events URL and unwraps the data envelope', () => {
    const url = new URL(
      buildEventsUrl('2026-09-30', { appId: 'test-app', apiKey: 'test-key' })
    );

    expect(url.origin).toBe('https://api.sporekrani.com');
    expect(url.pathname).toBe('/v3/events');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      app_id: 'test-app',
      api_key: 'test-key',
      day: '2026-09-30',
    });
    expect(parseApiEnvelope('{"data":[{"id":485823}]}')).toEqual([{ id: 485823 }]);
  });

  it('builds the authenticated channel-directory URL', () => {
    const url = new URL(buildChannelsUrl({ appId: 'test-app', apiKey: 'test-key' }));

    expect(url.origin).toBe('https://api.sporekrani.com');
    expect(url.pathname).toBe('/v3/channels');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      app_id: 'test-app',
      api_key: 'test-key',
    });
  });

  it('parses the channel directory into normalized name -> logo, dropping junk', () => {
    const icons = parseChannelDirectory(
      JSON.stringify({
        data: [
          { id: 1104, name: 'tabii Spor 1', icon: 'https://img.sporekrani.com/channels/t1.png' },
          { id: 1105, name: 'tabii Spor 2', icon: 'not-a-url' },
          { id: 1106, name: 'tabii Spor 3', icon: 'https://a.png|https://b.png' },
          { id: 1107, name: 'tabii Spor 4' },
          { id: 1108, name: 'tabii Spor 5', icon: null },
          { id: 1109, name: 'tabii  spor   1 ', icon: 'https://img.sporekrani.com/channels/dup.png' },
        ],
      })
    );

    // First usable logo per normalized name wins; junk icons are skipped.
    expect([...icons]).toEqual([['TABII SPOR 1', 'https://img.sporekrani.com/channels/t1.png']]);
    expect(parseChannelDirectory('<html>maintenance</html>')).toEqual(new Map());
    expect(parseChannelDirectory('{"data":{}}')).toEqual(new Map());
  });

  it('degrades malformed and non-array envelopes to an empty event list', () => {
    expect(parseApiEnvelope('<html>maintenance</html>')).toEqual([]);
    expect(parseApiEnvelope('')).toEqual([]);
    expect(parseApiEnvelope(null)).toEqual([]);
    expect(parseApiEnvelope('[]')).toEqual([]);
    expect(parseApiEnvelope('{"data":{"id":1}}')).toEqual([]);
    expect(parseApiEnvelope('{"events":[]}')).toEqual([]);
    expect(parseDayEvents(parseApiEnvelope('{"data":17}'), '2026-09-30')).toEqual({
      slots: [],
      channelIcons: new Map(),
    });
  });

  it('rejects invalid or non-canonical API days before building a request', () => {
    const credentials = { appId: 'test-app', apiKey: 'test-key' };
    for (const day of ['2026-02-30', '2026-13-01', '2026-00-10', 'not-a-date', '2026-9-3', '20260930']) {
      expect(() => buildEventsUrl(day, credentials)).toThrow(/Invalid API day/);
    }
    expect(() => buildEventsUrl('2026-09-30', credentials)).not.toThrow();
  });

  it('resolves the source ASCII spelling of İdman TV to its curated id', () => {
    const events = parseApiEnvelope(
      JSON.stringify({
        data: [
          {
            name: 'Gence - Rilski Sportist',
            date_time: '2026-09-30 18:00:00',
            sport_name: 'Basketbol',
            channels: [{ name: 'Idman TV' }],
          },
        ],
      })
    );

    expect(parseDayEvents(events, '2026-09-30').slots).toEqual([
      {
        channel: 'IDMANTV.tr',
        date: '2026-09-30',
        startMin: 18 * 60,
        title: 'Gence - Rilski Sportist',
        category: 'Basketbol',
      },
    ]);
  });

  it('parses only valid, same-day slots owned by a curated channel', () => {
    const events = parseApiEnvelope(
      JSON.stringify({
        data: [
          {
            id: 1,
            name: 'Panathinaikos - Asvel Villeurbanne',
            date_time: '2026-09-30 21:15:00',
            sport_name: 'Basketbol',
            channels: [
              {
                name: 'S Sport Plus',
                icon: 'https://img.sporekrani.com/channels/valid.png',
              },
            ],
          },
          {
            id: 2,
            name: 'Shared simulcast',
            date_time: '2026-09-30 22:00:00',
            sport_name: 'Futbol',
            channels: [{ name: 'tabii Spor 1' }, { name: 'tabii Spor 2' }],
          },
          {
            id: 3,
            name: 'Impossible clock',
            date_time: '2026-09-30 24:30:00',
            channels: [{ name: 'S Sport Plus' }],
          },
          {
            id: 4,
            name: 'Wrong response day',
            date_time: '2026-10-09 19:30:00',
            channels: [{ name: 'S Sport Plus' }],
          },
        ],
      }),
      '2026-09-30'
    );

    expect(parseDayEvents(events, '2026-09-30')).toEqual({
      slots: [
        {
          channel: 'SSPORTPLUS.tr',
          date: '2026-09-30',
          startMin: 21 * 60 + 15,
          title: 'Panathinaikos - Asvel Villeurbanne',
          category: 'Basketbol',
        },
        {
          channel: 'TABIISPOR1.tr',
          date: '2026-09-30',
          startMin: 22 * 60,
          title: 'Shared simulcast',
          category: 'Futbol',
        },
        {
          channel: 'TABIISPOR2.tr',
          date: '2026-09-30',
          startMin: 22 * 60,
          title: 'Shared simulcast',
          category: 'Futbol',
        },
      ],
      channelIcons: new Map([
        ['SSPORTPLUS.tr', 'https://img.sporekrani.com/channels/valid.png'],
      ]),
    });
  });
});

describe('sporekraniapi scrape', () => {
  const originalAppId = process.env.SPOREKRANI_API_APP_ID;
  const originalApiKey = process.env.SPOREKRANI_API_KEY;

  beforeEach(() => {
    process.env.SPOREKRANI_API_APP_ID = 'test-app';
    process.env.SPOREKRANI_API_KEY = 'test-key';
  });

  afterEach(() => {
    if (originalAppId == null) delete process.env.SPOREKRANI_API_APP_ID;
    else process.env.SPOREKRANI_API_APP_ID = originalAppId;
    if (originalApiKey == null) delete process.env.SPOREKRANI_API_KEY;
    else process.env.SPOREKRANI_API_KEY = originalApiKey;
  });

  it('fetches once per day and stops the final event at that day midnight', async () => {
    const requests = [];
    const result = await scrape({
      dates: ['2026-09-30'],
      fetchImpl: async (url, options) => {
        requests.push({ url: String(url), options });
        return response(dayFixture);
      },
      log: () => {},
      politenessDelayMs: 0,
    });

    // The ten per-channel icon probes are not API calls.
    const apiRequests = requests.filter((request) =>
      request.url.startsWith('https://api.sporekrani.com/')
    );
    const eventRequests = apiRequests.filter((request) => request.url.includes('/v3/events'));
    expect(apiRequests).toHaveLength(2);
    expect(apiRequests[0].url).toContain('/v3/channels');
    expect(eventRequests).toHaveLength(1);
    expect(Object.fromEntries(new URL(eventRequests[0].url).searchParams)).toEqual({
      app_id: 'test-app',
      api_key: 'test-key',
      day: '2026-09-30',
    });
    expect(eventRequests[0].options.headers.accept).toContain('application/json');
    expect(eventRequests[0].options.headers['user-agent']).toContain('Mozilla/5.0');
    expect(result.channels).toHaveLength(10);
    expect(result.channels.find((channel) => channel.id === 'SSPORTPLUS.tr')).toEqual({
      id: 'SSPORTPLUS.tr',
      name: 'S Sport Plus',
      icon: 'https://img.sporekrani.com/channels/s-sport-plus.png',
    });
    expect(result.programmes).toEqual([
      {
        channel: 'SSPORTPLUS.tr',
        start: '2026-09-30T21:05:00+03:00',
        stop: '2026-09-30T21:15:00+03:00',
        title: 'Maccabi Fox - Beşiktaş',
        category: 'Basketbol',
      },
      {
        channel: 'SSPORTPLUS.tr',
        start: '2026-09-30T21:15:00+03:00',
        stop: '2026-10-01T00:00:00+03:00',
        title: 'Panathinaikos - Asvel Villeurbanne',
        category: 'Basketbol',
      },
    ]);
    expect(result.failures).toBe(0);
  });

  it('keeps valid programmes when one date in the window fails', async () => {
    const requestedDays = [];
    const result = await scrape({
      dates: ['2026-09-29', '2026-09-30', '2026-10-01'],
      fetchImpl: async (url) => {
        const request = new URL(url);
        if (request.pathname.endsWith('/channels')) return response('{"data":[]}');
        if (!request.pathname.endsWith('/events')) return pngResponse();
        const day = request.searchParams.get('day');
        requestedDays.push(day);
        if (day === '2026-09-30') return response('Not Found', { ok: false, status: 404 });
        return response(
          JSON.stringify({
            data: [
              {
                name: `Survives ${day}`,
                date_time: `${day} 20:00:00`,
                sport_name: 'Basketbol',
                channels: [{ name: 'S Sport Plus' }],
              },
            ],
          })
        );
      },
      log: () => {},
      politenessDelayMs: 0,
      fetchOptions: { retries: 0 },
    });

    expect(requestedDays).toEqual(['2026-09-29', '2026-09-30', '2026-10-01']);
    expect(result.failures).toBe(1);
    expect(result.programmes).toEqual([
      {
        channel: 'SSPORTPLUS.tr',
        start: '2026-09-29T20:00:00+03:00',
        stop: '2026-09-30T00:00:00+03:00',
        title: 'Survives 2026-09-29',
        category: 'Basketbol',
      },
      {
        channel: 'SSPORTPLUS.tr',
        start: '2026-10-01T20:00:00+03:00',
        stop: '2026-10-02T00:00:00+03:00',
        title: 'Survives 2026-10-01',
        category: 'Basketbol',
      },
    ]);
  });

  it('applies maxChannels by locally filtering the shared day response', async () => {
    const result = await scrape({
      dates: ['2026-09-30'],
      fetchImpl: async () => response(dayFixture),
      log: () => {},
      politenessDelayMs: 0,
      maxChannels: 8,
    });

    // The stub's day payload has no response headers, so the icon probes are
    // unjudgeable and only the event logo (S Sport Plus) survives.
    expect(result.channels).toEqual(
      CHANNELS.slice(0, 8).map((channel) => ({
        id: channel.id,
        name: channel.name,
        ...(channel.id === 'SSPORTPLUS.tr'
          ? { icon: 'https://img.sporekrani.com/channels/s-sport-plus.png' }
          : {}),
      }))
    );
    expect(result.programmes).toEqual([]);
  });

  it('backfills idle channels from the directory and tabii Spor 8 from its pinned logo', async () => {
    const directory = JSON.stringify({
      data: [
        { id: 1104, name: 'tabii Spor 1', icon: 'https://img.sporekrani.com/channels/t1.png' },
        { id: 1105, name: 'tabii Spor 2', icon: 'https://img.sporekrani.com/channels/t2.png' },
        // The directory spells İdman TV with an ASCII I.
        { id: 1115, name: 'Idman TV', icon: 'https://img.sporekrani.com/channels/idman.png' },
      ],
    });
    const result = await scrape({
      dates: ['2026-09-30'],
      fetchImpl: async (url) => {
        const target = String(url);
        if (target.includes('/v3/channels')) return response(directory);
        if (target.includes('/v3/events')) return response(dayFixture);
        // Dead high-resolution assets: the directory/event artwork must stay.
        return deadResponse();
      },
      log: () => {},
      politenessDelayMs: 0,
    });

    // Idle feeds get the directory logo...
    expect(result.channels.find((c) => c.id === 'TABIISPOR1.tr').icon).toBe(
      'https://img.sporekrani.com/channels/t1.png'
    );
    expect(result.channels.find((c) => c.id === 'TABIISPOR2.tr').icon).toBe(
      'https://img.sporekrani.com/channels/t2.png'
    );
    // ...including one the directory spells differently from the curated name.
    expect(result.channels.find((c) => c.id === 'IDMANTV.tr').icon).toBe(
      'https://img.sporekrani.com/channels/idman.png'
    );
    // ...an event logo still wins over the directory (S Sport Plus airs today)...
    expect(result.channels.find((c) => c.id === 'SSPORTPLUS.tr').icon).toBe(
      'https://img.sporekrani.com/channels/s-sport-plus.png'
    );
    // ...and tabii Spor 8, absent from the directory with a dead override,
    // stays logoless instead of resurrecting wrong artwork.
    expect(result.channels.find((c) => c.id === 'TABIISPOR8.tr').icon).toBeUndefined();
  });

  it('prefers the high-resolution broadcaster logos when the probes return real images', async () => {
    const result = await scrape({
      dates: ['2026-09-30'],
      fetchImpl: async (url) => {
        const target = String(url);
        if (target.includes('/v3/channels')) return response('{"data":[]}');
        if (target.includes('/v3/events')) return response(dayFixture);
        return pngResponse();
      },
      log: () => {},
      politenessDelayMs: 0,
    });

    for (const channel of CHANNELS) {
      expect(result.channels.find((c) => c.id === channel.id).icon).toBe(
        CHANNEL_ICON_OVERRIDES[channel.id]
      );
    }
    // Even S Sport Plus, whose event payload carries its own logo, adopts the
    // 1024x1024 brand asset.
    expect(result.channels.find((c) => c.id === 'SSPORTPLUS.tr').icon).toBe(
      'https://static.ssportplus.com/wp-content/uploads/2025/11/S_Sport_Plus_Logo.png'
    );
  });

  it('degrades a failed channel directory to a warning, keeping the schedule', async () => {
    const logs = [];
    const result = await scrape({
      dates: ['2026-09-30'],
      fetchImpl: async (url) =>
        String(url).includes('/v3/channels')
          ? response('Unauthorized', { ok: false, status: 401 })
          : response(dayFixture),
      log: (line) => logs.push(line),
      politenessDelayMs: 0,
      fetchOptions: { retries: 0 },
    });

    expect(result.failures).toBe(0);
    expect(result.programmes).toHaveLength(2);
    expect(result.channels.find((c) => c.id === 'TABIISPOR1.tr').icon).toBeUndefined();
    expect(logs.join('\n')).toContain('channel directory unavailable: HTTP 401');
    expect(logs.join('\n')).not.toContain('test-key');
  });

  it('treats a malformed response body as an empty day, not a failure', async () => {
    const logs = [];
    const result = await scrape({
      dates: ['2026-09-30'],
      fetchImpl: async () => response('<html>maintenance</html>'),
      log: (line) => logs.push(line),
      politenessDelayMs: 0,
    });

    expect(result.failures).toBe(0);
    expect(result.programmes).toEqual([]);
    expect(logs.join('\n')).toContain('2026-09-30: 0 programme starts');
  });

  it('fails before fetching when API credentials are missing', async () => {
    await expect(
      scrape({
        dates: ['2026-09-30'],
        fetchImpl: async () => {
          throw new Error('must not fetch');
        },
        env: {},
      })
    ).rejects.toThrow('SPOREKRANI_API_APP_ID is required');
  });

  it('warns per failed day without exposing credentials', async () => {
    const logs = [];
    const result = await scrape({
      dates: ['2026-09-30'],
      fetchImpl: async () => response('Unauthorized', { ok: false, status: 401 }),
      log: (line) => logs.push(line),
      politenessDelayMs: 0,
      fetchOptions: { retries: 0 },
    });

    expect(result.programmes).toEqual([]);
    expect(result.failures).toBe(1);
    expect(logs.join('\n')).toContain('2026-09-30 request failed: HTTP 401');
    expect(logs.join('\n')).not.toContain('test-key');
    expect(logs.join('\n')).not.toContain('test-app');
  });
});

describe('sporekraniapi CLI integration', () => {
  let tmpDir;
  const originalFetch = globalThis.fetch;
  const originalAppId = process.env.SPOREKRANI_API_APP_ID;
  const originalApiKey = process.env.SPOREKRANI_API_KEY;

  beforeEach(() => {
    tmpDir = path.join(
      process.env.TMPDIR || '/tmp',
      `epg-sporekraniapi-test-${process.pid}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(tmpDir, { recursive: true });
    process.env.SPOREKRANI_API_APP_ID = 'test-app';
    process.env.SPOREKRANI_API_KEY = 'test-key';
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    rmSync(tmpDir, { recursive: true, force: true });
    if (originalAppId == null) delete process.env.SPOREKRANI_API_APP_ID;
    else process.env.SPOREKRANI_API_APP_ID = originalAppId;
    if (originalApiKey == null) delete process.env.SPOREKRANI_API_KEY;
    else process.env.SPOREKRANI_API_KEY = originalApiKey;
  });

  it('writes a gzipped single-provider guide', async () => {
    globalThis.fetch = async () => response(dayFixture);
    const out = path.join(tmpDir, 'sporekraniapi.xml.gz');
    const exit = await runCli({
      argv: [
        '--provider', 'sporekraniapi',
        '--date', '2026-09-30',
        '--out', out,
        '--delay-ms', '0',
        '--quiet',
      ],
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      cwd: tmpDir,
    });

    expect(exit).toBe(0);
    expect(existsSync(out)).toBe(true);
    const xml = gunzipSync(readFileSync(out)).toString('utf8');
    expect(xml).toContain('generator-info-name="epg-scraper (sporekraniapi)"');
    expect(xml).toContain('start="20260930211500 +0300" stop="20261001000000 +0300"');
  });

  it('refuses to write an empty guide when every API response has no relevant events', async () => {
    globalThis.fetch = async () => response('{"data":[]}');
    const stderr = [];
    const out = path.join(tmpDir, 'none.xml.gz');
    const exit = await runCli({
      argv: [
        '--provider', 'sporekraniapi',
        '--date', '2026-09-30',
        '--out', out,
        '--delay-ms', '0',
        '--quiet',
      ],
      stdout: { write: () => {} },
      stderr: { write: (line) => stderr.push(line) },
      cwd: tmpDir,
    });

    expect(exit).toBe(1);
    expect(stderr.join('')).toMatch(/nothing scraped/);
    expect(existsSync(out)).toBe(false);
  });

  it('--keep-channels writes every channel with its icon even when no events exist', async () => {
    // The directory covers everything except tabii Spor 8, which only has its
    // pinned override — mirroring the live source.
    const directory = JSON.stringify({
      data: CHANNELS.filter((channel) => channel.id !== 'TABIISPOR8.tr').map((channel, index) => ({
        id: index + 1,
        name: channel.name,
        icon: `https://img.sporekrani.com/channels/${channel.id.toLowerCase()}.png`,
      })),
    });
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes('/v3/channels')) return response(directory);
      if (target.includes('/v3/events')) return response('{"data":[]}');
      return isIconUrl(target) ? pngResponse() : response('{"data":[]}');
    };
    const out = path.join(tmpDir, 'channels-only.xml.gz');
    const exit = await runCli({
      argv: [
        '--provider', 'sporekraniapi',
        '--date', '2026-11-09',
        '--out', out,
        '--delay-ms', '0',
        '--keep-channels',
        '--quiet',
      ],
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      cwd: tmpDir,
    });

    expect(exit).toBe(0);
    expect(existsSync(out)).toBe(true);
    const xml = gunzipSync(readFileSync(out)).toString('utf8');
    expect(xml).not.toContain('<programme ');
    for (const channel of CHANNELS) {
      const block = new RegExp(`<channel id="${channel.id}">([\\s\\S]*?)</channel>`).exec(xml);
      expect(block, `missing ${channel.id}`).not.toBeNull();
      expect(block[1]).toContain('<icon src="');
    }
  });

  it('documents --keep-channels in --help', async () => {
    const stdout = [];
    const exit = await runCli({
      argv: ['--help'],
      stdout: { write: (line) => stdout.push(line) },
      stderr: { write: () => {} },
      cwd: tmpDir,
    });

    expect(exit).toBe(0);
    expect(stdout.join('')).toContain('--keep-channels');
  });

  it('rejects --browser before scraping because the source is a JSON API', async () => {
    globalThis.fetch = async () => {
      throw new Error('must not fetch');
    };
    const stderr = [];
    const out = path.join(tmpDir, 'browser.xml.gz');
    const exit = await runCli({
      argv: [
        '--provider', 'sporekraniapi',
        '--date', '2026-09-30',
        '--browser',
        '--out', out,
        '--quiet',
      ],
      stdout: { write: () => {} },
      stderr: { write: (line) => stderr.push(line) },
      cwd: tmpDir,
    });

    expect(exit).toBe(1);
    expect(stderr.join('')).toMatch(/HTTP-only and cannot use browser transport/);
    expect(existsSync(out)).toBe(false);
  });

  it('keeps credentials out of CLI output when every request fails', async () => {
    globalThis.fetch = async () => response('Unauthorized', { ok: false, status: 401 });
    const stdout = [];
    const stderr = [];
    const out = path.join(tmpDir, 'unauthorized.xml.gz');
    const exit = await runCli({
      argv: [
        '--provider', 'sporekraniapi',
        '--date', '2026-09-30',
        '--out', out,
        '--delay-ms', '0',
        '--retries', '0',
      ],
      stdout: { write: (line) => stdout.push(line) },
      stderr: { write: (line) => stderr.push(line) },
      cwd: tmpDir,
    });

    expect(exit).toBe(1);
    expect(existsSync(out)).toBe(false);
    const output = stdout.join('') + stderr.join('');
    expect(output).toContain('HTTP 401');
    expect(output).not.toContain('test-app');
    expect(output).not.toContain('test-key');
  });

  it('keeps both adapters available to the two-provider comparison mode', async () => {
    globalThis.fetch = async (url) => {
      if (String(url).startsWith('https://api.sporekrani.com/v3/events')) {
        return response(dayFixture);
      }
      const state = { common: { events: JSON.parse(dayFixture).data } };
      return response(`<script>window.__INITIAL_STATE__=${JSON.stringify(state)}</script>`);
    };
    const stdout = [];
    const exit = await runCli({
      argv: [
        '--provider', 'sporekrani,sporekraniapi',
        '--compare',
        '--date', '2026-09-30',
        '--out', path.join(tmpDir, 'benchmark'),
        '--delay-ms', '0',
      ],
      stdout: { write: (line) => stdout.push(line) },
      stderr: { write: () => {} },
      cwd: tmpDir,
    });

    expect(exit).toBe(0);
    expect(stdout.join('')).toContain('compare providers: sporekrani vs sporekraniapi');
    expect(existsSync(path.join(tmpDir, 'benchmark.sporekrani.xml.gz'))).toBe(true);
    expect(existsSync(path.join(tmpDir, 'benchmark.sporekraniapi.xml.gz'))).toBe(true);
  });
});
