import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseM3U, parseAttributes, DEFAULT_MAX_ENTRIES } from '../src/m3u/parser.js';
import {
  normalizeName,
  stripResolution,
  stripQualityTokens,
  idKey,
  channelKeys,
  baseDisplayName,
  groupEntries,
  normalizeStreamUrl,
  collapseIdenticalFeeds,
  canonicalGroupTitle,
  unifyGroupTitles,
  applyNamingStyle,
  expandYedek,
  applyMaxCopies,
  toPortableId,
  CONSUMER_ID_PATTERN,
  DEFAULT_QUALITY_TOKENS,
} from '../src/m3u/identity.js';
import { globToMatcher, selectionForms, selectEntries, applyGroupOverrides, applyIdentityOverrides } from '../src/m3u/selection.js';
import { generateM3U, writeM3U, validateM3uResult, sanitizeRawLine } from '../src/m3u/writer.js';
import { collectEntries, buildM3uReport } from '../src/m3u/collect.js';
import { loadM3uConfig, ConfigError, expandEnvVars } from '../src/m3u/config.js';
import {
  probeEntries,
  probeHeadersFor,
  classifyProbeFailure,
  parseMasterVariants,
  judgeMasterPlaylist,
  parseMediaPlaylist,
  parseH264Sps,
  staticStreamVerdict,
  inspectTransportStream,
} from '../src/m3u/liveness.js';
import { CURATED_FEEDS, CURATED_HEADERS, CURATED_UA_FALLBACK, curatedEntries, routerUrlFor, ROUTER_BASE } from '../src/m3u/curated.js';
import { CHANNEL_CATALOG, catalogGroupOverrides, catalogIdentityOverrides, catalogWantPatterns, EPG_NAME_CONTRACT, CATALOG_EPG_GAPS } from '../src/m3u/channels.js';
import { runCli } from '../src/cli.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures', 'm3u');
const readFixture = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');

const SOURCES = [
  { id: 'dearbulut-tr', name: 'Dearbulut TR', url: path.join(FIXTURES, 'dearbulut-tr.m3u') },
  { id: 'hayati-tr', name: 'Hayati TR', url: path.join(FIXTURES, 'hayati-tr.m3u') },
];

const entry = (over = {}) => ({
  name: 'ATV',
  tvgId: '',
  tvgName: '',
  tvgLogo: '',
  group: '',
  attributes: {},
  url: 'http://a.example/1.m3u8',
  vlcOptions: [],
  sourceId: 's',
  line: 1,
  ...over,
});

// ---------------------------------------------------------------------------
describe('isolation guard', () => {
  // The whole point of the feature is that it stays out of the EPG pipeline.
  // This is the test that keeps that true as the code evolves.
  const FORBIDDEN = ['model.js', 'xmltv.js', 'merge.js', 'compare.js', 'providers/', 'cli.js'];

  it('no src/m3u module imports the EPG pipeline', () => {
    const dir = path.join(HERE, '..', 'src', 'm3u');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
    expect(files.length).toBeGreaterThan(0);

    const offenders = [];
    for (const file of files) {
      const source = fs.readFileSync(path.join(dir, file), 'utf8');
      const imports = [...source.matchAll(/(?:^|\n)\s*(?:import|export)[^'"\n]*from\s+['"]([^'"]+)['"]/g)];
      for (const [, specifier] of imports) {
        if (FORBIDDEN.some((bad) => specifier.includes(bad))) {
          offenders.push(`${file} -> ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('imports nothing outside src/m3u, src/http.js and src/slug.js', () => {
    const dir = path.join(HERE, '..', 'src', 'm3u');
    const allowed = /^\.\.\/http\.js$|^\.\.\/slug\.js$|^\.\/|^node:/;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
      const source = fs.readFileSync(path.join(dir, file), 'utf8');
      const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
      for (const specifier of specifiers) {
        expect(specifier, `${file} imports ${specifier}`).toMatch(allowed);
      }
    }
  });
});

// ---------------------------------------------------------------------------
describe('parseM3U — real fixtures', () => {
  it('parses both reference sources exactly', () => {
    const a = parseM3U(readFixture('dearbulut-tr.m3u'), { sourceId: 'dearbulut-tr' });
    const b = parseM3U(readFixture('hayati-tr.m3u'), { sourceId: 'hayati-tr' });
    expect(a.entries).toHaveLength(198);
    expect(b.entries).toHaveLength(453);
    expect(a.stats.malformed).toBe(0);
    expect(a.stats.missingUrl).toBe(0);
    expect(a.entries[0].sourceId).toBe('dearbulut-tr');
  });

  it('keeps a comma inside a tvg-id value intact', () => {
    const { entries } = parseM3U(readFixture('hayati-tr.m3u'));
    const withComma = entries.filter((e) => e.tvgId.includes(','));
    expect(withComma.length).toBeGreaterThan(0);
    expect(withComma.map((e) => e.tvgId)).toContain('TV8,5 HD.tr');
    // The name after the LAST comma is still the display name.
    expect(withComma[0].name).toBe('TV 8.5');
  });

  it('discards trailing prose on the #EXTM3U header', () => {
    const { entries } = parseM3U(readFixture('hayati-tr.m3u'));
    expect(JSON.stringify(entries[0])).not.toContain('ko-fi.com');
  });

  it('reads the decorated display name and tvg-name separately', () => {
    const { entries } = parseM3U(readFixture('dearbulut-tr.m3u'));
    const first = entries[0];
    expect(first.name).toBe('24 TV (720p)');
    expect(first.tvgName).toBe('24 TV');
    expect(first.tvgId).toBe('24TV.tr');
  });
});
// ---------------------------------------------------------------------------
describe('parseM3U — hostile input (24 cases, 0 crashes)', () => {
  const cases = [
    ['BOM + CRLF', '﻿#EXTM3U\r\n#EXTINF:-1 tvg-id="A.tr",A\r\nhttp://a/1.m3u8\r\n', 1],
    ['missing trailing newline', '#EXTM3U\n#EXTINF:-1 tvg-id="A.tr",A\nhttp://a/1.m3u8', 1],
    ['comma-less #EXTINF kept, empty name', '#EXTM3U\n#EXTINF:-1 tvg-id="A.tr"\nhttp://a/1.m3u8', 1],
    ['empty display name', '#EXTM3U\n#EXTINF:-1 tvg-id="A.tr",\nhttp://a/1.m3u8', 1],
    ['#EXTINF with no URL is dropped', '#EXTM3U\n#EXTINF:-1 tvg-id="A.tr",A\n', 0],
    ['trailing #EXTINF with no URL dropped', '#EXTM3U\n#EXTINF:-1,A\nhttp://a/1\n#EXTINF:-1,B', 1],
    ['two URL lines: first kept', '#EXTM3U\n#EXTINF:-1,A\nhttp://a/1\nhttp://a/2\n', 1],
    ['#EXTVLCOPT attaches', '#EXTM3U\n#EXTINF:-1,A\n#EXTVLCOPT:http-user-agent=VLC\nhttp://a/1', 1],
    ['#EXTGRP overrides group', '#EXTM3U\n#EXTINF:-1 tvg-name="N",A\n#EXTGRP:Real Group\nhttp://a/1', 1],
    ['comma inside tvg-id', '#EXTM3U\n#EXTINF:-1 tvg-id="TV8,5 HD.tr",TV 8.5\nhttp://a/1', 1],
    ['unterminated quote', '#EXTM3U\n#EXTINF:-1 tvg-id="A.tr,A\nhttp://a/1', 1],
    ['scheme-less URL kept at parse', '#EXTM3U\n#EXTINF:-1,A\nnot-a-url', 1],
    ['ext sentinel kept at parse', '#EXTM3U\n#EXTINF:-1 tvg-id="ext",X\nhttp://a/1', 1],
    ['junk after header', '#EXTM3U junk prose !\n#EXTINF:-1 tvg-id="A.tr",A\nhttp://a/1', 1],
    ['negative duration', '#EXTM3U\n#EXTINF:-99999 tvg-id="A.tr",A\nhttp://a/1', 1],
    ['20-digit duration', '#EXTM3U\n#EXTINF:-12345678901234567890 tvg-id="A.tr",A\nhttp://a/1', 1],
    ['empty body', '', 0],
    ['garbage only', 'this is not a playlist\njust text\n', 0],
    ['NUL byte preserved', '#EXTM3U\n#EXTINF:-1,A\u0000B\nhttp://a/1', 1],
    ['tabs/spaces padding', '#EXTM3U\n   #EXTINF:-1 tvg-id="A.tr"  ,  ATV  \n  http://a/1  ', 1],
    ['duplicate tvg-id kept twice', '#EXTM3U\n#EXTINF:-1 tvg-id="A.tr",A\nhttp://a/1\n#EXTINF:-1 tvg-id="A.tr",A\nhttp://a/2', 2],
    ['unknown directive ignored', '#EXTM3U\n#EXTINF:-1,A\n#SOMETHING:x\nhttp://a/1', 1],
    ['quote inside a display name', '#EXTM3U\n#EXTINF:-1 tvg-id="A.tr",Bad "Q" Name\nhttp://a/1', 1],
    ['non-string body degrades to empty', null, 0],
  ];

  it.each(cases)('%s', (_name, text, expected) => {
    const { entries, stats } = parseM3U(text);
    expect(entries).toHaveLength(expected);
    expect(stats.missingUrl).toBeGreaterThanOrEqual(0);
  });

  it('counts the unterminated quote in stats.malformed', () => {
    expect(parseM3U('#EXTM3U\n#EXTINF:-1 tvg-id="A.tr,A\nhttp://a/1').stats.malformed).toBeGreaterThan(0);
  });

  it('ignores a stray second URL line rather than inventing a channel', () => {
    // After the first URL the entry is complete, so a following URL line has
    // no pending #EXTINF to attach to. It is ignored, not counted as an extra
    // URL on the same entry and never emitted as a second channel.
    const { entries } = parseM3U('#EXTM3U\n#EXTINF:-1,A\nhttp://a/1\nhttp://a/2');
    expect(entries).toHaveLength(1);
    expect(entries[0].url).toBe('http://a/1');
  });

  it('preserves a NUL byte in a display name', () => {
    const { entries } = parseM3U('#EXTM3U\n#EXTINF:-1,A\u0000B\nhttp://a/1');
    expect(entries[0].name).toContain('\u0000');
  });

  it('keeps tvg-id="ext" at parse (dropped at identity, not at parse)', () => {
    const { entries } = parseM3U('#EXTM3U\n#EXTINF:-1 tvg-id="ext",X\nhttp://a/1');
    expect(entries[0].tvgId).toBe('ext');
    expect(idKey(entries[0])).toBe('');
  });
});

// ---------------------------------------------------------------------------
describe('parseAttributes — linear scanner (ReDoS regression)', () => {
  // The obvious /([A-Za-z0-9_-]+)="([^"]*)"/g is quadratic on quote-free
  // input: a single 100 KB junk line measured at 11.9 s, a trivial remote DoS
  // for a playlist fetched from a third party. These bounds keep it linear.
  it('parses a 100 KB quote-free junk line in well under 50 ms', () => {
    const started = process.hrtime.bigint();
    parseAttributes('x'.repeat(100_000));
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(50);
  });

  it('parses a 100 KB junk #EXTINF line in well under 50 ms', () => {
    const started = process.hrtime.bigint();
    parseM3U(`#EXTINF:-1 ${'x'.repeat(100_000)},NAME\nhttp://a/1.m3u8`);
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(50);
  });

  it('parses 100 000 entries in well under 2 s', () => {
    let text = '#EXTM3U\n';
    for (let i = 0; i < 100_000; i += 1) {
      text += `#EXTINF:-1 tvg-id="C${i}.tr",Ch ${i}\nhttp://a/${i}.m3u8\n`;
    }
    const started = process.hrtime.bigint();
    const { entries } = parseM3U(text, { maxEntries: 100_000 });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    expect(entries).toHaveLength(100_000);
    expect(ms).toBeLessThan(2000);
  });

  it('produces the same attributes as a correct regex on real markup', () => {
    const { attrs } = parseAttributes('tvg-id="TV8,5 HD.tr" tvg-name="TV 8.5" group-title="SPOR"');
    expect(attrs).toEqual({ 'tvg-id': 'TV8,5 HD.tr', 'tvg-name': 'TV 8.5', 'group-title': 'SPOR' });
  });

  it('stops at an unterminated quote instead of absorbing the line', () => {
    // No closing quote anywhere after the opening one.
    const { attrs, unterminated } = parseAttributes('tvg-id="A.tr tvg-name=B');
    expect(unterminated).toBe(true);
    expect(attrs['tvg-id']).toBeUndefined();
  });

  it('enforces the entry cap', () => {
    let text = '#EXTM3U\n';
    for (let i = 0; i < 50; i += 1) text += `#EXTINF:-1,A${i}\nhttp://a/${i}\n`;
    const { entries, stats } = parseM3U(text, { maxEntries: 10 });
    expect(entries).toHaveLength(10);
    expect(stats.truncated).toBe(true);
    expect(DEFAULT_MAX_ENTRIES).toBe(20000);
  });

  it('truncates at maxBytes rather than throwing', () => {
    const { entries, stats } = parseM3U(readFixture('dearbulut-tr.m3u'), { maxBytes: 5000 });
    expect(stats.truncated).toBe(true);
    expect(entries.length).toBeLessThan(198);
  });
});
// ---------------------------------------------------------------------------
describe('identity — normalization and keys', () => {
  it('normalizes names case- and accent-insensitively', () => {
    // Turkish diacritics fold to ASCII rather than vanishing, so
    // `Kanal Çocuk` and `KANAL COCUK` share one key and `Kanal Çocuk` is
    // never confused with `Kanal C`.
    expect(normalizeName('kanal çocuk')).toBe('KANAL COCUK');
    expect(normalizeName('İSTANBUL')).toBe('ISTANBUL');
    expect(normalizeName('TRT Çocuk')).toBe('TRT COCUK');
    expect(normalizeName('ŞÜ İÖĞÜ')).toBe('SU IOGU');
    // The measured sources really do spell one channel both ways:
    // `BİR TV` and `BIR TV`, `ÇİFTÇİ TV` and `Ciftci TV`. Without the fold they
    // are two channels and the merged playlist ships the same channel twice.
    expect(normalizeName('BİR TV')).toBe(normalizeName('BIR TV'));
    expect(normalizeName('ÇİFTÇİ TV')).toBe('CIFTCI TV');
  });

  it('strips the (NNNp) resolution from the RAW name', () => {
    // Normalizing first would fold the parens into spaces and the pattern
    // could never match, leaving `ATV (360p)` keyed as `ATV 360P`.
    expect(stripResolution('ATV (360p)')).toBe('ATV');
    expect(stripResolution('24 TV (720p)')).toBe('24 TV');
    expect(stripResolution('TRT 1 (1440p)')).toBe('TRT 1');
  });

  it('folds only whole quality tokens', () => {
    expect(stripQualityTokens('ATV FHD', DEFAULT_QUALITY_TOKENS)).toBe('ATV');
    expect(stripQualityTokens('KANAL D HD', DEFAULT_QUALITY_TOKENS)).toBe('KANAL D');
    expect(stripQualityTokens('ATV Alanya', DEFAULT_QUALITY_TOKENS)).toBe('ATV ALANYA');
  });

  it('never folds 4K — TRT 4K is a distinct simulcast', () => {
    expect(DEFAULT_QUALITY_TOKENS).not.toContain('4K');
    expect(stripQualityTokens('TRT 4K', DEFAULT_QUALITY_TOKENS)).toBe('TRT 4K');
  });

  it('discards the ext sentinel and empty tvg-ids', () => {
    expect(idKey(entry({ tvgId: 'ext' }))).toBe('');
    expect(idKey(entry({ tvgId: 'EXT' }))).toBe('');
    expect(idKey(entry({ tvgId: '' }))).toBe('');
    expect(idKey(entry({ tvgId: 'KanalD.tr' }))).toBe('KANALD');
  });

  it('prefers tvg-name for the base display name, never the decorated name', () => {
    expect(baseDisplayName(entry({ name: 'ATV (360p)', tvgName: 'ATV' }))).toBe('ATV');
    expect(baseDisplayName(entry({ name: '24 TV (720p)', tvgName: '24 TV' }))).toBe('24 TV');
    // No tvg-name: fall back to the paren-stripped display name.
    expect(baseDisplayName(entry({ name: 'ATV (360p)', tvgName: '' }))).toBe('ATV');
    // A channel whose only name carries the quality keeps it.
    expect(baseDisplayName(entry({ name: 'ATV FHD', tvgName: '' }))).toBe('ATV FHD');
  });

  it('derives four key sources per entry', () => {
    const keys = channelKeys(entry({ name: 'ATV (360p)', tvgName: 'ATV', tvgId: 'ATV.tr' }));
    expect(keys).toContain('ATV');
    expect(new Set(keys).size).toBe(keys.length);
  });
});

// ---------------------------------------------------------------------------
describe('identity — grouping (invariant E1)', () => {
  const groupOf = (entries, options) => groupEntries(entries, options).find((g) =>
    g.entries.includes(entries[0]));

  it('groups ATV (360p) / ATV / ATV FHD into one channel', () => {
    const entries = [
      entry({ name: 'ATV (360p)', tvgName: 'ATV', tvgId: 'ATV.tr', url: 'http://a/1.m3u8' }),
      entry({ name: 'ATV', tvgId: '', url: 'http://a/2.m3u8' }),
      entry({ name: 'ATV FHD', tvgId: '', url: 'http://a/3.m3u8' }),
    ];
    expect(groupEntries(entries)).toHaveLength(1);
  });

  it('keeps editions in their own channels', () => {
    const entries = [
      entry({ name: 'ATV', tvgName: 'ATV', tvgId: 'ATV.tr' }),
      entry({ name: 'ATV Alanya', tvgName: 'ATV Alanya', tvgId: 'ATVAlanya.tr' }),
      entry({ name: 'ATV Avrupa', tvgName: 'ATV Avrupa', tvgId: 'ATVAvrupa.tr' }),
      entry({ name: 'ALANYA ATV', tvgName: '', tvgId: '' }),
    ];
    const groups = groupEntries(entries);
    expect(groups).toHaveLength(4);
    // The base channel must never absorb an edition.
    const atv = groups.find((g) => g.entries.some((e) => e.tvgId === 'ATV.tr'));
    expect(atv.entries).toHaveLength(1);
  });

  it('never folds TRT 4K into TRT 1', () => {
    const groups = groupEntries([
      entry({ name: 'TRT 1', tvgName: 'TRT 1', tvgId: 'TRT1.tr' }),
      entry({ name: 'TRT 4K', tvgName: 'TRT 4K', tvgId: 'TRT 4K.tr' }),
    ]);
    expect(groups).toHaveLength(2);
  });

  it('merges KANAL D / KANAL D HD / KANAL D FHD on the shared tvg-id', () => {
    const groups = groupEntries([
      entry({ name: 'KANAL D', tvgId: 'KanalD.tr', url: 'http://a/1' }),
      entry({ name: 'KANAL D HD', tvgId: 'KanalD.tr', url: 'http://a/2' }),
      entry({ name: 'KANAL D FHD', tvgId: 'KanalD.tr', url: 'http://a/3' }),
    ]);
    expect(groups).toHaveLength(1);
  });

  it('collapses 7 copies of KANAL 7 into one group', () => {
    const entries = Array.from({ length: 7 }, (_, i) =>
      entry({ name: 'KANAL 7', tvgId: 'Kanal7.tr', url: `http://a/${i}` }));
    expect(groupEntries(entries)).toHaveLength(1);
  });

  it('is transitive and order-independent', () => {
    const build = () => [
      entry({ name: 'ATV', tvgName: 'ATV', url: 'http://a/1' }),
      entry({ name: 'ATV FHD', url: 'http://a/2' }),
      entry({ name: 'ATV (360p)', tvgId: 'ATV.tr', url: 'http://a/3' }),
    ];
    const forward = groupEntries(build()).map((g) => g.entries.length).sort();
    const backward = groupEntries(build().reverse()).map((g) => g.entries.length).sort();
    expect(forward).toEqual(backward);
    expect(forward).toEqual([3]);
  });

  // Baseline note: these figures are 321 groups / 132 multi-entry rather than
  // the 331 / 134 recorded before Turkish diacritics were folded to ASCII.
  // The fold merges channels that the two sources spell differently
  // (`BİR TV` / `BIR TV`), which is the correct behaviour: the old count kept
  // one channel in two spellings as two separate channels.
  it('measured baseline: 651 entries -> 321 groups', () => {
    const all = [
      ...parseM3U(readFixture('dearbulut-tr.m3u')).entries,
      ...parseM3U(readFixture('hayati-tr.m3u')).entries,
    ];
    const groups = groupEntries(all);
    expect(all).toHaveLength(651);
    expect(groups).toHaveLength(321);
    // Unchanged at 134: the fold merged 10 *single-entry* groups into existing
    // ones, so the count of multi-entry groups is the same as before.
    expect(groups.filter((g) => g.entries.length > 1)).toHaveLength(134);
  });

  it('folds a channel the sources spell with and without Turkish diacritics', () => {
    const groups = groupEntries([
      entry({ name: 'BİR TV', tvgId: 'BirTV.tr', url: 'http://a/1' }),
      entry({ name: 'BIR TV', tvgId: '', url: 'http://b/2' }),
    ]);
    expect(groups).toHaveLength(1);
  });

  it('measured alternative: quality stripping off -> 359 groups', () => {
    const all = [
      ...parseM3U(readFixture('dearbulut-tr.m3u')).entries,
      ...parseM3U(readFixture('hayati-tr.m3u')).entries,
    ];
    const groups = groupEntries(all, { stripQuality: [] });
    expect(groups).toHaveLength(359);
  });

  it('keeps TRT 1 and TRT 4K as separate measured groups', () => {
    const all = [
      ...parseM3U(readFixture('dearbulut-tr.m3u')).entries,
      ...parseM3U(readFixture('hayati-tr.m3u')).entries,
    ];
    const groups = groupEntries(all);
    const trt1 = groups.find((g) => g.keys.includes('TRT 1'));
    const trt4k = groups.find((g) => g.keys.includes('TRT 4K'));
    expect(trt1.entries).toHaveLength(5);
    expect(trt4k.entries).toHaveLength(2);
    expect(trt1).not.toBe(trt4k);
  });

  it('resolves the ATV group base name to ATV, never ATV (360p)', () => {
    const all = [
      ...parseM3U(readFixture('dearbulut-tr.m3u')).entries,
      ...parseM3U(readFixture('hayati-tr.m3u')).entries,
    ];
    const { groups } = collapseIdenticalFeeds(groupEntries(all));
    const { channels } = applyNamingStyle(groups, 'numbered');
    expect(channels.filter((c) => c.baseName === 'ATV')).toHaveLength(2);
    expect(channels.some((c) => c.baseName === 'ATV (360p)')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe('identity — stream URL normalization and collapse', () => {
  it('unifies http/https and drops the m3u8 suffix, default ports and trailing slash', () => {
    const canonical = 'http://host.example/live/atv';
    expect(normalizeStreamUrl('http://Host.Example/live/atv.m3u8')).toBe(canonical);
    expect(normalizeStreamUrl('https://host.example/live/atv.m3u')).toBe(canonical);
    expect(normalizeStreamUrl('https://host.example:443/live/atv/')).toBe(canonical);
    expect(normalizeStreamUrl('http://host.example:80/live/atv.m3u8')).toBe(canonical);
  });

  it('ignores the query by default and keeps it on request', () => {
    const base = 'https://d.example/kanald/kanald';
    expect(normalizeStreamUrl(`${base}.m3u8?app=kanald_web&ce=3`)).toBe('http://d.example/kanald/kanald');
    expect(normalizeStreamUrl(`${base}.m3u8?app=kanald_web`, { keepQuery: true }))
      .toBe('http://d.example/kanald/kanald?app=kanald_web');
  });

  it('keeps the scheme distinct with unifyScheme off', () => {
    expect(normalizeStreamUrl('https://h.example/a.m3u8', { unifyScheme: false }))
      .not.toBe(normalizeStreamUrl('http://h.example/a.m3u8', { unifyScheme: false }));
  });

  it('collapses the http/https twin of one feed (the measured ATV case)', () => {
    const groups = groupEntries([
      entry({ name: 'ATV (360p)', tvgName: 'ATV', url: 'http://x.example/atv/atv_360p.m3u8' }),
      entry({ name: 'ATV FHD', url: 'https://x.example/atv/atv_360p.m3u8' }),
    ]);
    const { groups: collapsed, collapsedDuplicates } = collapseIdenticalFeeds(groups);
    expect(collapsedDuplicates).toBe(1);
    expect(collapsed[0].entries).toHaveLength(1);
  });

  it('collapses a cache-buster query into one Kanal D feed', () => {
    const groups = groupEntries([
      entry({ name: 'Kanal D', tvgId: 'KanalD.tr', url: 'https://d.example/kanald.m3u8?app=kanald_web&ce=3' }),
      entry({ name: 'Kanal D', tvgId: 'KanalD.tr', url: 'https://d.example/kanald.m3u8?app=kanald_web' }),
    ]);
    const { groups: collapsed, collapsedDuplicates } = collapseIdenticalFeeds(groups);
    expect(collapsedDuplicates).toBe(1);
    expect(collapsed[0].entries).toHaveLength(1);
  });

  it('never merges different groups that share a host+path', () => {
    // `?kanal=` really does select the channel on this host, and the two
    // entries are in different identity groups.
    const entries = [
      entry({ name: 'Damar TV', tvgId: 'Damar.tr', url: 'https://tvsms.club/tv.php?file=.m3u8&kanal=damar' }),
      entry({ name: 'Viva TV', tvgId: 'Viva.tr', url: 'https://tvsms.club/tv.php?file=.m3u8&kanal=vivatv' }),
    ];
    const groups = groupEntries(entries);
    expect(groups).toHaveLength(2);
    const { groups: collapsed } = collapseIdenticalFeeds(groups);
    expect(collapsed.flatMap((g) => g.entries)).toHaveLength(2);
  });

  it('does not mutate the caller entries', () => {
    const original = entry({ name: 'ATV FHD', url: 'https://x.example/a.m3u8' });
    const snapshot = JSON.stringify(original);
    collapseIdenticalFeeds(groupEntries([original, entry({ name: 'ATV', url: 'http://x.example/a.m3u8' })]));
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it('collapses byte-identical URLs inside one source (66 such cases measured)', () => {
    const groups = groupEntries([
      entry({ name: 'ATV', tvgId: 'ATV.tr', url: 'http://x.example/a.m3u8', sourceId: 'A' }),
      entry({ name: 'ATV', tvgId: 'ATV.tr', url: 'http://x.example/a.m3u8', sourceId: 'B' }),
    ]);
    const { collapsedDuplicates, groups: collapsed } = collapseIdenticalFeeds(groups);
    expect(collapsedDuplicates).toBe(1);
    expect(collapsed[0].entries).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe('naming styles', () => {
  const atv = () => groupEntries([
    entry({ name: 'ATV (360p)', tvgName: 'ATV', tvgId: 'ATV.tr', url: 'http://a/1.m3u8', sourceId: 'dearbulut-tr' }),
    entry({ name: 'ATV', tvgId: '', url: 'http://b/2.m3u8', sourceId: 'hayati-tr' }),
    entry({ name: 'ATV', tvgId: '', url: 'http://c/3.m3u8', sourceId: 'hayati-tr', line: 99 }),
  ]);

  it('numbered renders ATV, ATV B2, ATV B3', () => {
    const { channels } = applyNamingStyle(atv(), 'numbered');
    expect(channels.map((c) => c.name)).toEqual(['ATV', 'ATV B2', 'ATV B3']);
  });

  it('backup (default) renders ATV, ATV Backup, ATV Backup 2', () => {
    const { channels } = applyNamingStyle(atv(), 'backup');
    expect(channels.map((c) => c.name)).toEqual(['ATV', 'ATV Backup', 'ATV Backup 2']);
  });

  it('source renders one name per kept source id', () => {
    const { channels } = applyNamingStyle(atv(), 'source');
    // Both surviving copies came from hayati-tr, so the collision guard has to
    // disambiguate the second one — uniqueness wins over the pretty name.
    expect(channels.map((c) => c.name)).toEqual(['ATV', 'ATV (hayati-tr)', 'ATV (hayati-tr) 2']);
    expect(new Set(channels.map((c) => c.name)).size).toBe(channels.length);
  });

  it('keep-first keeps one and reports the dropped copies', () => {
    const { channels, droppedCopies } = applyNamingStyle(atv(), 'keep-first');
    expect(channels.map((c) => c.name)).toEqual(['ATV']);
    expect(droppedCopies).toBe(2);
  });

  it('fail reports conflicts without renaming', () => {
    const { channels, conflicts } = applyNamingStyle(atv(), 'fail');
    expect(channels).toHaveLength(0);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toContain('ATV');
  });

  it('parenthesized renders ATV, ATV (1), ATV (2)', () => {
    const { channels } = applyNamingStyle(atv(), 'parenthesized');
    expect(channels.map((c) => c.name)).toEqual(['ATV', 'ATV (1)', 'ATV (2)']);
  });

  it('disambiguates colliding tvg-ids that carry no country suffix', () => {
    // `style: none` takes the id straight from the source, and most sources do
    // not end it in `.xx` (169 of the reference ids are like `famelack-x1Y2`).
    // The uniqueness guard has no `.[a-z]{2}` to anchor an ordinal on there, so
    // it used to re-derive the same id forever — a hang, not a wrong name.
    // Two *distinct* channels are needed: within one channel the shared id is
    // the contract (see the `none` test below).
    const groups = [
      { id: 'a', keys: ['a'], entries: [entry({ name: 'ATV', tvgName: 'ATV', tvgId: 'ATV', url: 'http://a/1.m3u8' })] },
      { id: 'b', keys: ['b'], entries: [entry({ name: 'ATV HD', tvgName: 'ATV HD', tvgId: 'ATV', url: 'http://a/2.m3u8' })] },
    ];
    const ids = applyNamingStyle(groups, 'none').channels.map((c) => c.id);
    expect(ids).toEqual(['ATV', 'ATV.2']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('numbers repeated collisions past the second id', () => {
    const groups = [
      { id: 'a', keys: ['a'], entries: [entry({ name: 'ATV', tvgName: 'ATV', tvgId: 'ATV', url: 'http://a/1.m3u8' })] },
      { id: 'b', keys: ['b'], entries: [entry({ name: 'B', tvgName: 'B', tvgId: 'ATV', url: 'http://a/2.m3u8' })] },
      { id: 'c', keys: ['c'], entries: [entry({ name: 'C', tvgName: 'C', tvgId: 'ATV', url: 'http://a/3.m3u8' })] },
    ];
    expect(applyNamingStyle(groups, 'none').channels.map((c) => c.id)).toEqual(['ATV', 'ATV.2', 'ATV.3']);
  });

  it('still anchors an ordinal before a real .xx suffix', () => {
    const groups = [
      { id: 'a', keys: ['a'], entries: [entry({ name: 'ATV', tvgName: 'ATV', tvgId: 'ATV.tr', url: 'http://a/1.m3u8' })] },
      { id: 'b', keys: ['b'], entries: [entry({ name: 'B', tvgName: 'B', tvgId: 'ATV.tr', url: 'http://a/2.m3u8' })] },
    ];
    expect(applyNamingStyle(groups, 'none').channels.map((c) => c.id)).toEqual(['ATV.tr', 'ATV.2.tr']);
  });

  it('none gives every feed the SAME name, tvg-name and tvg-id', () => {
    // The name-keyed contract: a consumer needs the display name to match
    // its EPG guide, and the shared id is what encodes "these are failover
    // candidates for one channel" in place of a name marker.
    const { channels } = applyNamingStyle(atv(), 'none');
    expect(channels.map((c) => c.name)).toEqual(['ATV', 'ATV', 'ATV']);
    expect(new Set(channels.map((c) => c.tvgName))).toEqual(new Set(['ATV']));
    expect(new Set(channels.map((c) => c.tvgId)).size).toBe(1);
    expect(new Set(channels.map((c) => c.id)).size).toBe(1);
  });

  it('none keeps a declared id verbatim instead of re-deriving it', () => {
    // Two feeds of ONE channel: they group because the resolution-stripped
    // names agree, and the second publishes no tvg-id at all.
    const groups = groupEntries([
      entry({ name: '24 TV', tvgId: '24tv.tr', tvgName: '24 TV', url: 'http://a/1.m3u8' }),
      entry({ name: '24 TV', tvgId: '', url: 'http://b/2.m3u8' }),
    ]);
    const { channels } = applyNamingStyle(groups, 'none');
    // The declared id is the permanent identity a consumer has already stored;
    // deriving `24.tv.tr` from the name would change it underneath them.
    expect(channels.map((c) => c.tvgId)).toEqual(['24tv.tr', '24tv.tr']);
  });

  it('numbered gives later copies their own id but keeps the declared one first', () => {
    const groups = groupEntries([
      entry({ name: '24 TV', tvgId: '24tv.tr', tvgName: '24 TV', url: 'http://a/1.m3u8' }),
      entry({ name: '24 TV', tvgId: '', url: 'http://b/2.m3u8' }),
    ]);
    const { channels } = applyNamingStyle(groups, 'numbered');
    expect(channels[0].id).toBe('24tv.tr');
    expect(channels[1].id).not.toBe('24tv.tr');
  });

  it('rejects an unknown style', () => {
    expect(() => applyNamingStyle(atv(), 'nope')).toThrow(/unknown naming style/);
  });

  it('guarantees unique names and ids even when a name collides', () => {
    const groups = groupEntries([
      entry({ name: 'ATV', tvgId: 'ATV.tr', url: 'http://a/1' }),
      entry({ name: 'ATV', tvgId: 'other.tr', url: 'http://b/2' }),
    ]);
    const { channels } = applyNamingStyle(groups, 'numbered');
    expect(new Set(channels.map((c) => c.name)).size).toBe(channels.length);
    expect(new Set(channels.map((c) => c.id.toLowerCase())).size).toBe(channels.length);
  });

  it('is byte-identical across repeated runs', () => {
    const once = applyNamingStyle(atv(), 'backup').channels.map((c) => `${c.name}|${c.url}`).join('\n');
    const twice = applyNamingStyle(atv(), 'backup').channels.map((c) => `${c.name}|${c.url}`).join('\n');
    expect(once).toBe(twice);
  });
});

// ---------------------------------------------------------------------------
describe('group-title casing', () => {
  it('folds source labels to Title Case (HABER -> Haber)', () => {
    expect(canonicalGroupTitle('HABER')).toBe('Haber');
    expect(canonicalGroupTitle('ULUSAL')).toBe('Ulusal');
    expect(canonicalGroupTitle('SiNEMA')).toBe('Sinema');
    expect(canonicalGroupTitle('MUZIK')).toBe('Muzik');
    expect(canonicalGroupTitle('General')).toBe('General');
  });

  it('renames the sports shelf to Sport (SPOR/Spor/Sports -> Sport)', () => {
    expect(canonicalGroupTitle('SPOR')).toBe('Sport');
    expect(canonicalGroupTitle('Spor')).toBe('Sport');
    expect(canonicalGroupTitle('Sports')).toBe('Sport');
    expect(canonicalGroupTitle('SPORTS')).toBe('Sport');
  });

  it('keeps Turkish letters through the fold (ÇOCUK -> Çocuk, DİZİ -> Dizi)', () => {
    expect(canonicalGroupTitle('ÇOCUK')).toBe('Çocuk');
    expect(canonicalGroupTitle('DİZİ')).toBe('Dizi');
    expect(canonicalGroupTitle('BELGESEL')).toBe('Belgesel');
  });

  it('keeps placeholders and blanks stable', () => {
    expect(canonicalGroupTitle('Undefined')).toBe('Undefined');
    expect(canonicalGroupTitle('UNDEFINED')).toBe('Undefined');
    expect(canonicalGroupTitle('')).toBe('');
  });
});

// ---------------------------------------------------------------------------
describe('group-title unification', () => {
  it('picks the label carried by the most copies', () => {
    const groups = groupEntries([
      entry({ name: 'BEYAZ TV', tvgId: 'BeyazTV.tr', group: 'ULUSAL', url: 'http://a/1', sourceOrder: 1 }),
      entry({ name: 'BEYAZ TV', tvgId: 'BeyazTV.tr', group: 'ULUSAL', url: 'http://a/2', sourceOrder: 1 }),
      entry({ name: 'BEYAZ TV', tvgId: 'BeyazTV.tr', group: 'ULUSAL', url: 'http://a/3', sourceOrder: 1 }),
      entry({ name: 'Beyaz TV', tvgId: 'BeyazTV.tr', group: 'Undefined', url: 'http://b/1', sourceOrder: 0 }),
    ]);
    const [unified] = unifyGroupTitles(groups);
    expect(unified.entries.map((e) => e.group)).toEqual(['Ulusal', 'Ulusal', 'Ulusal', 'Ulusal']);
  });

  it('counts ULUSAL and Ulusal as one label before voting', () => {
    const groups = groupEntries([
      entry({ name: 'TRT Turk', tvgId: 'TRTTurk.tr', group: 'ULUSAL', url: 'http://a/1', sourceOrder: 0 }),
      entry({ name: 'TRT Turk', tvgId: 'TRTTurk.tr', group: 'Ulusal', url: 'http://a/2', sourceOrder: 0 }),
      entry({ name: 'TRT Turk', tvgId: 'TRTTurk.tr', group: 'General', url: 'http://b/1', sourceOrder: 1 }),
    ]);
    const [unified] = unifyGroupTitles(groups);
    expect(unified.entries.map((e) => e.group)).toEqual(['Ulusal', 'Ulusal', 'Ulusal']);
  });

  it('breaks a tie with the base (highest-ranked) copy', () => {
    const groups = groupEntries([
      entry({ name: '24 TV', tvgId: '24TV.tr', group: 'News', url: 'http://a/1', sourceOrder: 0 }),
      entry({ name: '24 TV', tvgId: '24TV.tr', group: 'HABER', url: 'http://b/1', sourceOrder: 1 }),
    ]);
    const [unified] = unifyGroupTitles(groups);
    expect(unified.entries.map((e) => e.group)).toEqual(['News', 'News']);
  });

  it('lets a real label beat a larger number of Undefined copies', () => {
    const groups = groupEntries([
      entry({ name: 'TRT Turk', tvgId: 'TRTTurk.tr', group: 'Undefined', url: 'http://a/1', sourceOrder: 0 }),
      entry({ name: 'TRT Turk', tvgId: 'TRTTurk.tr', group: 'Undefined', url: 'http://a/2', sourceOrder: 0 }),
      entry({ name: 'TRT Turk', tvgId: 'TRTTurk.tr', group: 'Undefined', url: 'http://a/3', sourceOrder: 0 }),
      entry({ name: 'TRT Turk', tvgId: 'TRTTurk.tr', group: 'ULUSAL', url: 'http://b/1', sourceOrder: 1 }),
    ]);
    const [unified] = unifyGroupTitles(groups);
    expect(unified.entries.map((e) => e.group)).toEqual(['Ulusal', 'Ulusal', 'Ulusal', 'Ulusal']);
  });

  it('keeps a placeholder when every copy is a placeholder', () => {
    const groups = groupEntries([
      entry({ name: 'TRT 2', tvgId: 'TRT2.tr', group: 'Undefined', url: 'http://a/1' }),
      entry({ name: 'TRT 2', tvgId: 'TRT2.tr', group: '', url: 'http://b/1' }),
    ]);
    const [unified] = unifyGroupTitles(groups);
    // Tie among placeholders -> the base copy's label.
    expect(unified.entries.map((e) => e.group)).toEqual(['Undefined', 'Undefined']);
  });

  it('leaves a single-copy group as the very same object', () => {
    const groups = groupEntries([entry({ name: 'ATV', tvgId: 'ATV.tr', group: 'General', url: 'http://a/1' })]);
    const [unified] = unifyGroupTitles(groups);
    expect(unified).toBe(groups[0]);
  });
});

// ---------------------------------------------------------------------------
describe('selection — anchored globs', () => {
  it('matches literally, case-insensitively, anchored', () => {
    expect(globToMatcher('ATV').test('ATV')).toBe(true);
    expect(globToMatcher('atv').test('ATV')).toBe(true);
    expect(globToMatcher('ATV').test('ATV ALANYA')).toBe(false);
    expect(globToMatcher('ATV*').test('ATV ALANYA')).toBe(true);
    expect(globToMatcher('AT?').test('ATV')).toBe(true);
    expect(globToMatcher('ATV').test('KANAL ATV')).toBe(false);
  });

  it('escapes regex metacharacters so no pattern can be a regex', () => {
    // A ReDoS-shaped pattern must be matched literally, not compiled.
    expect(globToMatcher('(a+)+$').test('(a+)+$')).toBe(true);
    expect(globToMatcher('ATV+').test('ATV+')).toBe(true);
    expect(globToMatcher('ATV+').test('ATVAA')).toBe(false);
  });

  it('trims surrounding whitespace so the documented "* Alanya *" works', () => {
    expect(globToMatcher('* Alanya *').test('ATV ALANYA')).toBe(true);
  });

  it('matches many wildcards in linear time (no catastrophic backtracking)', () => {
    // The old RegExp translation produced ^.*A.*A...Z$, which backtracked for
    // seconds on a non-matching name. A 12-star pattern must stay instant.
    const matcher = globToMatcher('*a'.repeat(12) + 'z');
    const started = Date.now();
    expect(matcher.test('A'.repeat(200))).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('folds Turkish diacritics in the pattern like it folds the channel form', () => {
    // The catalog requests the real spelling `TRT Çocuk`; every source publishes
    // the ASCII `TRT Cocuk`.  Folding only the channel form leaves the pattern
    // unreachable, so the channel (and its declared id/group) is dropped.
    expect(globToMatcher('TRT Çocuk').test(normalizeName('TRT Cocuk'))).toBe(true);
    expect(globToMatcher('TRT Çocuk').test('TRT COCUK')).toBe(true);
    // Still anchored: the neighbouring TRT kids channel is not swept in.
    expect(globToMatcher('TRT Çocuk').test('TRT DIYANET COCUK')).toBe(false);
  });

  it('selects a diacritic pattern against a diacritic-free source', () => {
    const entries = [
      entry({ name: 'TRT Cocuk (1440p)', tvgName: 'TRT Cocuk', tvgId: 'TRTCocuk.tr', group: 'Kids' }),
      entry({ name: 'TRT Diyanet Cocuk', tvgName: 'TRT Diyanet Cocuk', tvgId: 'TRTDiyanetCocuk.tr', group: 'Kids' }),
    ];
    const { kept, unmatchedPatterns } = selectEntries(entries, { want: ['TRT Çocuk'] });
    expect(unmatchedPatterns).toEqual([]);
    expect(kept).toHaveLength(1);
    expect(kept[0].tvgName).toBe('TRT Cocuk');
  });

  it('matches against the paren-stripped form, never the decorated name', () => {
    const forms = selectionForms(entry({ name: 'ATV (360p)', tvgName: '', tvgId: '' }));
    expect(forms).toContain('ATV');
    expect(forms).not.toContain('ATV 360P');
  });

  it('empty want keeps everything', () => {
    const entries = [entry({ name: 'A' }), entry({ name: 'B' })];
    expect(selectEntries(entries, {}).kept).toHaveLength(2);
  });

  it('exclude beats want', () => {
    const entries = [entry({ name: 'ATV', tvgId: 'ATV.tr' }), entry({ name: 'ATV Alanya', tvgId: 'ATVAlanya.tr' })];
    const { kept } = selectEntries(entries, { want: ['ATV*'], exclude: ['* Alanya *'] });
    expect(kept).toHaveLength(1);
    expect(kept[0].tvgId).toBe('ATV.tr');
  });

  it('reaches entries by group title', () => {
    const entries = [entry({ name: 'X', tvgId: 'X.tr', group: 'Undefined' })];
    expect(selectEntries(entries, { want: ['*Undefined*'] }).kept).toHaveLength(1);
  });

  it('reports a typo as an unmatched pattern', () => {
    const { unmatchedPatterns } = selectEntries([entry({ name: 'ATV', tvgId: 'ATV.tr' })], {
      want: ['ATV', 'NOSUCHCHANNEL'],
    });
    expect(unmatchedPatterns).toEqual(['NOSUCHCHANNEL']);
  });

  it('measured: "ATV" never selects an edition or TRT 4K', () => {
    const all = [
      ...parseM3U(readFixture('dearbulut-tr.m3u')).entries,
      ...parseM3U(readFixture('hayati-tr.m3u')).entries,
    ];
    const names = (patterns) =>
      selectEntries(all, { want: patterns }).kept.map((e) => e.name.toUpperCase());

    const atv = names(['ATV']);
    expect(atv.length).toBeGreaterThan(0);
    expect(atv.some((n) => /ALANYA|AVRUPA|FHD|4K/.test(n))).toBe(false);

    expect(names(['ATV Alanya']).every((n) => !/AVRUPA/.test(n))).toBe(true);
    expect(names(['TRT 1']).some((n) => /4K/.test(n))).toBe(false);
  });

  it('regression: "ATV" matches source A\'s decorated "ATV (360p)"', () => {
    const all = parseM3U(readFixture('dearbulut-tr.m3u')).entries;
    const kept = selectEntries(all, { want: ['ATV'] }).kept;
    // 162 of source A's 198 names carry a resolution; an anchored match against
    // the raw name would silently miss them.
    expect(kept.some((e) => e.name === 'ATV (360p)')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe('Yedek* expansion', () => {
  const withYedek = entry({
    name: 'TV 8',
    tvgId: 'TV8 HD.tr',
    url: 'http://primary/1.m3u8',
    attributes: {
      yedek: 'http://b1/1.m3u8',
      yedek2: 'http://b2/2.m3u8',
      yedek3: '',
      yedek4: 'http://primary/1.m3u8',
      yedek9: 'http://b9/9.m3u8',
      'tvg-id': 'TV8 HD.tr',
    },
  });

  it('expands non-empty, distinct backups by default', () => {
    const { entries, yedekFound } = expandYedek([withYedek]);
    // yedek3 is empty and yedek4 repeats the primary URL, so only yedek,
    // yedek2 and yedek9 become copies: primary + 3.
    expect(entries).toHaveLength(4);
    expect(yedekFound).toBe(3);
  });

  it('recognises the lower-case yedek9 the source really ships', () => {
    const { entries } = expandYedek([withYedek]);
    expect(entries.map((e) => e.url)).toContain('http://b9/9.m3u8');
  });

  it('skips an empty value and a URL identical to the primary', () => {
    const { entries } = expandYedek([withYedek]);
    const urls = entries.map((e) => e.url);
    expect(urls).toHaveLength(4);
    expect(new Set(urls).size).toBe(4);
    expect(urls).not.toContain('');
  });

  it('is a no-op when disabled', () => {
    const { entries, yedekFound } = expandYedek([withYedek], { enabled: false });
    expect(entries).toHaveLength(1);
    expect(yedekFound).toBe(0);
  });

  it('preserves ordinal order', () => {
    const { entries } = expandYedek([withYedek]);
    expect(entries.map((e) => e.url)).toEqual([
      'http://primary/1.m3u8',
      'http://b1/1.m3u8',
      'http://b2/2.m3u8',
      'http://b9/9.m3u8',
    ]);
  });

  it('a backup inherits neither the parent headers, EXTVLCOPT lines nor its router URL', () => {
    // Without the explicit clears, `{ ...entry }` would hand the backup the
    // preferred feed's homeproxy URL and gate headers.
    const parent = entry({
      name: 'ATV',
      url: 'http://primary/1.m3u8',
      headers: { 'X-LHD-Agent': '{"platform":"android"}' },
      vlcOptions: ['http-header=X-LHD-Agent: {"platform":"android"}'],
      routerUrl: 'http://10.0.0.3:8081/https/primary/1.m3u8?__h_X-LHD-Agent=%7B%7D',
      attributes: { yedek: 'http://b1/1.m3u8' },
    });
    const { entries } = expandYedek([parent]);
    const backup = entries.find((e) => e.url === 'http://b1/1.m3u8');
    expect(backup.headers).toEqual({});
    expect(backup.vlcOptions).toEqual([]);
    expect(backup.routerUrl).toBe('');
  });

  it('trims the long copy tail and counts the drop', () => {
    const entries = Array.from({ length: 13 }, (_, i) =>
      entry({ name: 'A Spor', tvgId: 'ASpor.tr', url: `http://a/${i}` }));
    const { groups, maxCopiesDropped } = applyMaxCopies(groupEntries(entries), { maxCopies: 6 });
    expect(groups[0].entries).toHaveLength(6);
    expect(maxCopiesDropped).toBe(7);
  });

  it('ranks copies before capping even when identical-URL dedupe is off', () => {
    const groups = [{
      key: 'ATV',
      entries: [
        entry({ name: 'ATV', url: 'http://low/', weight: 1, sourceOrder: 0 }),
        entry({ name: 'ATV', url: 'http://high/', weight: 99, sourceOrder: 1 }),
      ],
    }];
    const collapsed = collapseIdenticalFeeds(groups, { dedupeIdenticalUrls: false });
    const capped = applyMaxCopies(collapsed.groups, { maxCopies: 1 });
    expect(capped.groups[0].entries).toHaveLength(1);
    expect(capped.groups[0].entries[0].url).toBe('http://high/');
  });

  it('maxCopies 0 means unlimited', () => {
    const entries = Array.from({ length: 13 }, (_, i) => entry({ name: 'X', tvgId: 'X.tr', url: `http://a/${i}` }));
    const { groups, maxCopiesDropped } = applyMaxCopies(groupEntries(entries), { maxCopies: 0 });
    expect(groups[0].entries).toHaveLength(13);
    expect(maxCopiesDropped).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe('writer — format and sanitization', () => {
  const one = (over = {}) => ({ name: 'ATV', tvgId: 'ATV.tr', tvgName: 'ATV', tvgLogo: '', groupTitle: 'General', url: 'http://a/1.m3u8', vlcOptions: [], ...over });

  it('emits the header, one #EXTINF and one URL per entry', () => {
    const out = generateM3U({ entries: [one(), one({ name: 'ATV B2', url: 'http://b/2.m3u8', tvgId: 'ATV2.tr' })] });
    const lines = out.split('\n');
    expect(lines[0]).toBe('#EXTM3U');
    expect(lines.filter((l) => l.startsWith('#EXTINF'))).toHaveLength(2);
    expect(out.endsWith('\n')).toBe(true);
    expect(out).not.toContain('\r');
    expect(out.charCodeAt(0)).not.toBe(0xfeff);
  });

  it('flattens CR/LF inside a stream URL so it cannot forge an entry', () => {
    const forged = one({
      url: 'http://a/1.m3u8\r#EXTINF:-1 tvg-id="EVIL.tr",Injected',
    });
    // WHATWG new URL() silently strips embedded CR/LF, so strict validation
    // alone cannot catch this — the writer must sanitize what it emits.
    expect(() => validateM3uResult({ entries: [forged] })).not.toThrow();
    const out = generateM3U({ entries: [forged] });
    expect(out).not.toContain('\r');
    expect(out.split('\n').filter((line) => line.startsWith('#EXTINF'))).toHaveLength(1);
  });

  it('emits custom attributes named by keepAttributes', () => {
    const custom = one({ attributes: { 'nexus-score': '100' } });
    const out = generateM3U({ entries: [custom] }, { keepAttributes: ['tvg-id', 'nexus-score'] });
    expect(out).toContain('nexus-score="100"');
    // Private attributes stay private by default.
    expect(generateM3U({ entries: [custom] })).not.toContain('nexus-score');
  });

  it('orders attributes tvg-id, tvg-name, tvg-logo, group-title', () => {
    const out = generateM3U({ entries: [one({ tvgLogo: 'http://l.png' })] });
    const line = out.split('\n')[1];
    expect(line.indexOf('tvg-id')).toBeLessThan(line.indexOf('tvg-name'));
    expect(line.indexOf('tvg-name')).toBeLessThan(line.indexOf('tvg-logo'));
    expect(line.indexOf('tvg-logo')).toBeLessThan(line.indexOf('group-title'));
  });

  it('omits empty attributes rather than emitting tvg-logo=""', () => {
    const out = generateM3U({ entries: [one({ tvgLogo: '', groupTitle: '' })] });
    expect(out).not.toContain('tvg-logo=""');
    expect(out).not.toContain('group-title=""');
  });

  it('strips a comma from a display name (it would re-read as the separator)', () => {
    const out = generateM3U({ entries: [one({ name: 'Show, The Movie' })] });
    expect(out.split('\n')[1]).toContain(',Show The Movie');
    // Round-trip: the name must not become "The Movie".
    const { entries } = parseM3U(out);
    expect(entries[0].name).toBe('Show The Movie');
  });

  it('replaces a quote and flattens a newline so an entry cannot be forged', () => {
    const out = generateM3U({
      entries: [
        one({ name: 'A\n#EXTINF:-1 tvg-id="EVIL.tr",Injected' }),
        one({ name: 'B', tvgId: 'B.tr', url: 'http://b/2.m3u8' }),
      ],
    });
    expect(parseM3U(out).entries).toHaveLength(2);
    expect(parseM3U(out).entries.some((e) => e.tvgId === 'EVIL.tr')).toBe(false);
  });

  it('preserves a comma inside an attribute value', () => {
    const out = generateM3U({ entries: [one({ tvgId: 'TV8,5 HD.tr' })] });
    expect(out).toContain('tvg-id="TV8,5 HD.tr"');
    expect(parseM3U(out).entries[0].tvgId).toBe('TV8,5 HD.tr');
  });

  it('drops private attributes such as nexus-score and Yedek*', () => {
    const out = generateM3U({ entries: [one({ attributes: { 'nexus-score': '100', yedek: 'http://x/1' } })] });
    expect(out).not.toContain('nexus-score');
    expect(out).not.toContain('Yedek');
  });

  it('refuses a duplicate display name', () => {
    expect(() => generateM3U({ entries: [one(), one({ url: 'http://b/2.m3u8' })] }))
      .toThrow(/duplicate display name/);
  });

  it('refuses the ext sentinel as an id', () => {
    expect(() => generateM3U({ entries: [one({ tvgId: 'ext' })] })).toThrow(/ext/);
  });

  it('refuses a non-http(s) and a scheme-less URL', () => {
    expect(() => generateM3U({ entries: [one({ url: 'ftp://a/1' })] })).toThrow(/non-http/);
    expect(() => generateM3U({ entries: [one({ url: 'not-a-url' })] })).toThrow(/unparseable/);
  });

  it('refuses an empty name and an empty URL', () => {
    expect(() => generateM3U({ entries: [one({ name: '' })] })).toThrow(/empty display name/);
    expect(() => generateM3U({ entries: [one({ url: '' })] })).toThrow(/no stream URL/);
  });

  it('rejects a non-array entries field', () => {
    expect(() => validateM3uResult({})).toThrow(/must be an array/);
  });

  it('round-trips write -> parse losslessly', () => {
    const original = [
      one({ name: 'ATV', tvgId: 'ATV.tr', tvgName: 'ATV', tvgLogo: 'http://l.png', groupTitle: 'General' }),
      one({ name: 'KANAL D B2', tvgId: 'TV8,5 HD.tr', tvgName: 'KANAL D', groupTitle: 'ULUSAL', url: 'http://d/2.m3u8' }),
    ];
    const { entries } = parseM3U(generateM3U({ entries: original }));
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.name)).toEqual(['ATV', 'KANAL D B2']);
    expect(entries.map((e) => e.url)).toEqual(['http://a/1.m3u8', 'http://d/2.m3u8']);
    expect(entries[1].tvgId).toBe('TV8,5 HD.tr');
  });

  it('preserves Turkish characters through the round-trip', () => {
    const out = generateM3U({ entries: [one({ name: 'TRT Çocuk ŞÜİ' })] });
    expect(parseM3U(out).entries[0].name).toBe('TRT Çocuk ŞÜİ');
  });

  it('writes gzip and plain output with identical content', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u-writer-'));
    try {
      const result = {
        entries: [one(), one({ name: 'B', tvgId: 'B.tr', url: 'http://b/2.m3u8' })],
      };
      const plainPath = path.join(dir, 'p.m3u');
      const gzipPath = path.join(dir, 'p.m3u.gz');
      await writeM3U(result, { outputPath: plainPath });
      await writeM3U(result, { outputPath: gzipPath, gzip: true });
      const { gunzipSync } = await import('node:zlib');
      expect(fs.existsSync(plainPath)).toBe(true);
      expect(fs.existsSync(gzipPath)).toBe(true);
      expect(gunzipSync(fs.readFileSync(gzipPath)).toString('utf8'))
        .toBe(fs.readFileSync(plainPath, 'utf8'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires an outputPath', async () => {
    await expect(writeM3U({ entries: [] }, {})).rejects.toThrow(/outputPath/);
  });
});

// ---------------------------------------------------------------------------
describe('collection across sources', () => {
  const stubFor = (map) => async (url) => {
    const body = map[url];
    if (body === undefined) {
      return { ok: false, status: 404, text: async () => '' };
    }
    if (body instanceof Error) throw body;
    return { ok: true, status: 200, text: async () => body };
  };

  const A = '#EXTM3U\n#EXTINF:-1 tvg-id="ATV.tr" tvg-name="ATV",ATV\nhttp://a/1.m3u8\n';
  const B = '#EXTM3U\n#EXTINF:-1 tvg-id="ATV.tr" tvg-name="ATV",ATV\nhttp://b/2.m3u8\n';

  it('merges both sources and renames the duplicate', async () => {
    const result = await collectEntries({
      sources: [{ id: 'a', url: 'https://x/a.m3u' }, { id: 'b', url: 'https://x/b.m3u' }],
      fetchImpl: stubFor({ 'https://x/a.m3u': A, 'https://x/b.m3u': B }),
      curated: false,
    });
    // `curated: false` because the curated ATV rungs would join this channel;
    // this test is about the two fetched copies alone.
    expect(result.entries.map((e) => e.name)).toEqual(['ATV', 'ATV Backup']);
    expect(result.failures).toHaveLength(0);
  });

  it('preserves source attributes for the writer keepAttributes option', async () => {
    const custom = '#EXTM3U\n#EXTINF:-1 tvg-id="ATV.tr" nexus-score="100",ATV\nhttp://a/1.m3u8\n';
    const result = await collectEntries({
      sources: [{ id: 'a', url: 'https://x/a.m3u' }],
      fetchImpl: stubFor({ 'https://x/a.m3u': custom }),
      want: ['ATV'],
      style: 'none',
      curated: false,
    });
    expect(result.entries).toHaveLength(1);
    const out = generateM3U(
      { entries: result.entries },
      { keepAttributes: ['tvg-id', 'nexus-score'], allowSharedIdentity: true }
    );
    expect(out).toContain('nexus-score="100"');
  });

  it('degrades to a warning when one source fails', async () => {
    const logs = [];
    const result = await collectEntries({
      sources: [{ id: 'a', url: 'https://x/a.m3u' }, { id: 'dead', url: 'https://x/z.m3u' }],
      fetchImpl: stubFor({ 'https://x/a.m3u': A }),
      log: (l) => logs.push(l),
    });
    expect(result.failures).toHaveLength(1);
    expect(result.entries.length).toBeGreaterThan(0);
    expect(logs.some((l) => l.startsWith('warn: source dead failed'))).toBe(true);
  });

  it('reports every source failing as an empty result with failures', async () => {
    const result = await collectEntries({
      sources: [{ id: 'dead', url: 'https://x/z.m3u' }],
      fetchImpl: stubFor({}),
    });
    expect(result.entries).toHaveLength(0);
    expect(result.failures).toHaveLength(1);
  });

  it('never leaks a token from a source URL into a log line', async () => {
    const logs = [];
    await collectEntries({
      sources: [{ id: 'a', url: 'https://x/a.m3u?token=SECRETVALUE&app=demo' }],
      fetchImpl: stubFor({ 'https://x/a.m3u?token=SECRETVALUE&app=demo': A }),
      log: (l) => logs.push(l),
    });
    expect(logs.join('\n')).not.toContain('SECRETVALUE');
    expect(logs.join('\n')).toContain('REDACTED');
  });

  it('never leaks a token from a stream URL into the report', async () => {
    const result = await collectEntries({
      sources: [{ id: 'a', url: 'https://x/a.m3u' }],
      fetchImpl: stubFor({
        'https://x/a.m3u': '#EXTM3U\n#EXTINF:-1 tvg-id="K.tr",K\nhttp://s/1.m3u8?token=SECRET\n',
      }),
    });
    const report = JSON.stringify(buildM3uReport(result));
    expect(report).not.toContain('SECRET');
    expect(report).toContain('REDACTED');
  });

  it('reads a file:// source without any network', async () => {
    const result = await collectEntries({
      sources: [{ id: 'local', url: `file://${path.join(FIXTURES, 'dearbulut-tr.m3u')}` }],
      fetchImpl: () => { throw new Error('network must not be used'); },
    });
    expect(result.failures).toHaveLength(0);
    expect(result.stats.parsed).toBe(198);
  });

  it('is deterministic across repeated runs', async () => {
    const run = () => collectEntries({
      sources: SOURCES,
      want: ['ATV', 'Kanal D'],
    }).then((r) => r.entries.map((e) => `${e.name}|${e.url}`).join('\n'));
    expect(await run()).toBe(await run());
  });

  it('measured default-config baseline over both fixtures', async () => {
    // `curated: false`: this pins the measurement over the reference sources,
    // and a synthetic feed would change every count below.
    const result = await collectEntries({ sources: SOURCES, curated: false });
    expect(result.stats.parsed).toBe(651);
    expect(result.stats.groups).toBe(321);
    // 776 entries after Yedek expansion; 273 collapse inside a channel; 36
    // exceed maxCopies 6; 19 are byte-identical feeds published under two
    // different channel names. 776 - 273 - 36 - 19 = 448 written.
    expect(result.stats.yedekFound).toBe(125);
    expect(result.stats.collapsedDuplicates).toBe(273);
    expect(result.stats.maxCopiesDropped).toBe(36);
    expect(result.stats.duplicateUrlDropped).toBe(19);
    expect(result.entries).toHaveLength(448);
  });

  it('never emits a duplicate display name, id or URL', async () => {
    const result = await collectEntries({ sources: SOURCES });
    expect(new Set(result.entries.map((e) => e.name.toLowerCase())).size).toBe(result.entries.length);
    expect(new Set(result.entries.map((e) => e.tvgId.toLowerCase())).size).toBe(result.entries.length);
    expect(new Set(result.entries.map((e) => e.url)).size).toBe(result.entries.length);
    expect(result.entries.some((e) => e.tvgId.toLowerCase() === 'ext')).toBe(false);
    // And the strict writer agrees.
    expect(() => generateM3U(result)).not.toThrow();
  });

  it('the whole default run round-trips through the writer and parser', async () => {
    const result = await collectEntries({ sources: SOURCES });
    const out = generateM3U(result);
    const { entries, stats } = parseM3U(out);
    expect(entries).toHaveLength(result.entries.length);
    expect(stats.malformed).toBe(0);
    expect(stats.missingUrl).toBe(0);
    expect(stats.extraUrlLines).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe('catalog patterns are reachable', () => {
  // A pattern the matcher can never satisfy silently drops the channel: no error,
  // just a shorter playlist and a "matched no channel" warning. Two real cases
  // shipped that way — `TRT Çocuk` (folded forms) and `Minik Go` (wrong spelling).
  const entries = [
    entry({ name: 'TRT Cocuk (1440p)', tvgName: 'TRT Cocuk', tvgId: 'TRTCocuk.tr', group: 'Kids' }),
    entry({ name: 'Minika Go (720p)', tvgName: 'Minika Go', tvgId: 'MinikaGo.tr', group: 'Kids' }),
    entry({ name: 'MINIKA GO HD', tvgName: 'MINIKA GO HD', tvgId: '', group: 'COCUK' }),
    entry({ name: 'Minika Cocuk (720p)', tvgName: 'Minika Cocuk', tvgId: 'MinikaCocuk.tr', group: 'Kids' }),
    entry({ name: 'ATV', tvgName: 'ATV', tvgId: 'ATV.tr', group: 'Ulusal' }),
  ];

  it('every catalog pattern matches a spelling the sources actually publish', () => {
    const { unmatchedPatterns } = selectEntries(entries, { want: catalogWantPatterns(CHANNEL_CATALOG) });
    const diacritic = ['TRT Çocuk', 'Minika Go*'];
    const missing = unmatchedPatterns.filter((p) => diacritic.includes(p));
    expect(missing).toEqual([]);
  });

  it('reaches both Minika Go spellings without sweeping in Minika Cocuk', () => {
    const { kept } = selectEntries(entries, { want: ['Minika Go*'] });
    expect(kept.map((e) => e.name).sort()).toEqual(['MINIKA GO HD', 'Minika Go (720p)']);
  });

  it('applies the declared id and group to the Minika Go rows', () => {
    const kept = selectEntries(entries, { want: ['Minika Go*'] }).kept;
    const withId = applyIdentityOverrides(kept, catalogIdentityOverrides(CHANNEL_CATALOG));
    expect(new Set(withId.map((e) => e.tvgId))).toEqual(new Set(['minika.go.tr']));
    const withGroup = applyGroupOverrides(withId, catalogGroupOverrides(CHANNEL_CATALOG));
    expect(new Set(withGroup.map((e) => e.group))).toEqual(new Set(['Çocuk']));
  });

  it('declares an id the strict consumer parser accepts', () => {
    for (const rule of catalogIdentityOverrides(CHANNEL_CATALOG)) {
      expect(rule.id, rule.pattern).toMatch(CONSUMER_ID_PATTERN);
    }
  });
});

describe('catalog group declarations', () => {
  const atv = (group) => entry({ name: 'ATV', tvgId: 'ATV.tr', group });

  it('yields one rule per catalog entry that declares a group', () => {
    const declared = CHANNEL_CATALOG.filter((c) => typeof c.group === 'string' && c.group.trim());
    const rules = catalogGroupOverrides(CHANNEL_CATALOG);
    expect(rules).toHaveLength(declared.length);
    expect(rules).toContainEqual({ pattern: 'ATV', group: 'Ulusal' });
    expect(rules).toContainEqual({ pattern: 'TRT Spor', group: 'Sport' });
  });

  it('declares Turkish labels, never a source placeholder', () => {
    const groups = new Set(catalogGroupOverrides(CHANNEL_CATALOG).map((r) => r.group));
    expect(groups.size).toBeGreaterThan(1);
    for (const g of groups) {
      expect(g.trim()).not.toBe('');
      expect(g).not.toMatch(/^undefined$/i);
      expect(g).toBe(canonicalGroupTitle(g));
    }
  });

  it('overrides the published group and leaves uncurated channels alone', () => {
    const out = applyGroupOverrides(
      [atv('HABER'), entry({ name: 'Power TV', tvgId: 'PowerTV.tr', group: 'Ulusal' })],
      catalogGroupOverrides(CHANNEL_CATALOG)
    );
    expect(out[0].group).toBe('Ulusal');  // catalog beats what the source published
    expect(out[1].group).toBe('Ulusal');  // not curated -> the source label survives, canonicalized
  });

  it('canonicalizes an uncurated label even with no overrides', () => {
    const out = applyGroupOverrides(
      [entry({ name: 'Power TV', tvgId: 'PowerTV.tr', group: 'HABER' })],
      []
    );
    expect(out[0].group).toBe('Haber');
  });

  it('only relabels — it never selects an uncurated channel', () => {
    const kept = [entry({ name: 'Halk TV', tvgId: 'HalkTV.tr', group: 'Undefined' })];
    const out = applyGroupOverrides(kept, catalogGroupOverrides(CHANNEL_CATALOG));
    expect(out).toHaveLength(1);
    expect(out[0].name).toBe('Halk TV');
    expect(out[0].group).toBe('Undefined');
  });
});

describe('portable tvg-id', () => {
  it('every declared catalog id satisfies the strict consumer pattern', () => {
    // A strict parser drops the whole entry when the id fails, so this is a
    // correctness gate, not a style preference.
    for (const rule of catalogIdentityOverrides(CHANNEL_CATALOG)) {
      expect(CONSUMER_ID_PATTERN.test(rule.id)).toBe(true);
    }
  });

  it('reduces names to lowercase ASCII with no spaces', () => {
    // Dots, not hyphens: the app's pattern allows both, and a dot keeps the
    // result consistent with the `.tr` country suffix already in use.
    expect(toPortableId('24 TV HD')).toBe('24.tv.hd');
    expect(toPortableId('CNN TÜRK')).toBe('cnn.turk');
    expect(toPortableId('BEYAZ TV')).toBe('beyaz.tv');
    expect(toPortableId('  ...ATV ')).toBe('atv');
    for (const raw of ['24 TV HD', 'CNN TÜRK', 'BEYAZ TV', 'TRT Çocuk', 'A Spor']) {
      expect(toPortableId(raw)).toMatch(CONSUMER_ID_PATTERN);
    }
  });
});

describe('catalog identity declarations', () => {
  it('pins id and name, skipping entries that declare neither', () => {
    const out = applyIdentityOverrides(
      [
        entry({ name: 'TV 8', tvgId: 'TV8 HD.tr', tvgName: 'TV 8', group: 'ULUSAL' }),
        entry({ name: 'Halk TV', tvgId: 'HalkTV.tr', tvgName: 'Halk TV', group: 'Ulusal' }),
      ],
      catalogIdentityOverrides(CHANNEL_CATALOG)
    );
    // Declared: the guide's spelling wins, and the id is the permanent slug.
    expect(out[0].name).toBe('TV8');
    expect(out[0].tvgName).toBe('TV8');
    expect(out[0].tvgId).toBe('tv8.tr');
    // Not curated: the source's own values survive untouched.
    expect(out[1].name).toBe('Halk TV');
    expect(out[1].tvgId).toBe('HalkTV.tr');
  });

  it('applies the declared id for a diacritic catalog pattern', () => {
    // `TRT Çocuk` is requested with its real spelling; the source publishes
    // `TRT Cocuk`.  The identity override must reach it or the permanent id is
    // silently ignored and the source's own slug leaks through instead.
    const out = applyIdentityOverrides(
      [entry({ name: 'TRT Cocuk (1440p)', tvgName: 'TRT Cocuk', tvgId: 'TRTCocuk.tr', group: 'Kids' })],
      catalogIdentityOverrides(CHANNEL_CATALOG)
    );
    expect(out[0].tvgId).toBe('trtcocuk.tr');
    expect(out[0].id).toBe('trtcocuk.tr');
  });

  it('keeps the renamed rows on their ORIGINAL id slug', () => {
    // The name is a label; the id is the stored identity and must not change.
    const rules = catalogIdentityOverrides(CHANNEL_CATALOG);
    const now = rules.find((r) => r.name === 'NOW');
    const show = rules.find((r) => r.name === 'SHOW TV');
    const tv8 = rules.find((r) => r.name === 'TV8');
    expect([now.id, show.id, tv8.id]).toEqual(['nowtv.tr', 'showtv.tr', 'tv8.tr']);
  });
});

describe('catalog EPG gaps', () => {
  it('records every gap with a reason', () => {
    for (const gap of CATALOG_EPG_GAPS) {
      expect(typeof gap.name).toBe('string');
      expect(gap.name.trim()).toBeTruthy();
      expect(typeof gap.reason).toBe('string');
      expect(gap.reason.trim().length).toBeGreaterThan(10);
    }
  });

  it('does not list a channel the guide actually serves', () => {
    // Mynet's guide carries TRT Haber as TRT.HABER.tr, whose display name
    // folds onto the playlist's `TRT Haber`, so it must not be a recorded gap.
    const gaps = new Set(CATALOG_EPG_GAPS.map((gap) => gap.name.toLowerCase()));
    expect(gaps.has('trt haber')).toBe(false);
    expect(CHANNEL_CATALOG.some((item) => item.pattern === 'TRT Haber')).toBe(true);
  });
});

describe('writer with a shared channel identity', () => {
  const feed = (url) => ({ name: 'ATV', tvgName: 'ATV', tvgId: 'atv.tr', url });

  it('accepts repeated ids and names when the style asks for it', () => {
    const text = generateM3U({ entries: [feed('http://a/1.m3u8'), feed('http://b/2.m3u8')] },
      { allowSharedIdentity: true });
    expect(text.match(/tvg-id="atv\.tr"/g)).toHaveLength(2);
  });

  it('still rejects a duplicate id without it', () => {
    // Distinct display names, so the duplicate-ID check is what fires.
    expect(() => generateM3U({
      entries: [
        { name: 'ATV', tvgName: 'ATV', tvgId: 'atv.tr', url: 'http://a/1.m3u8' },
        { name: 'ATV B2', tvgName: 'ATV', tvgId: 'atv.tr', url: 'http://b/2.m3u8' },
      ],
    })).toThrow(/duplicate tvg-id/);
  });

  it('still rejects a duplicate stream url even when identity is shared', () => {
    expect(() => generateM3U({ entries: [feed('http://a/1.m3u8'), feed('http://a/1.m3u8')] },
      { allowSharedIdentity: true })).toThrow(/duplicate stream URL/);
  });
});

describe('config loading', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u-config-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const writeConfig = (obj) => {
    const p = path.join(dir, 'c.json');
    fs.writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj));
    return p;
  };
  const minimal = { sources: [{ id: 'a', url: 'https://x/a.m3u' }] };

  it('loads a minimal config with the data-driven catalog as the want baseline', () => {
    const plan = loadM3uConfig(writeConfig(minimal), { cwd: dir, env: {} });
    expect(plan.sources).toHaveLength(1);
    expect(plan.style).toBe('backup');
    expect(plan.useYedek).toBe(true);
    expect(plan.live.depth).toBe(1); // fast check: manifest + master ladder
    expect(plan.output.path).toBe('playlist.m3u');
    expect(plan.output.gzip).toBe(false);
    expect(plan.want).toEqual(catalogWantPatterns(CHANNEL_CATALOG));
    expect(plan.want).toContain('ATV');
  });

  it('carries the catalog group declarations, and drops them with the catalog', () => {
    const on = loadM3uConfig(writeConfig(minimal), { cwd: dir, env: {} });
    expect(on.groupOverrides.length).toBeGreaterThan(0);
    expect(on.groupOverrides).toContainEqual({ pattern: 'ATV', group: 'Ulusal' });
    const off = loadM3uConfig(writeConfig({ ...minimal, catalog: false }), { cwd: dir, env: {} });
    expect(off.groupOverrides).toEqual([]);
  });

  it('defaults unifyGroups to true and can be turned off', () => {
    const on = loadM3uConfig(writeConfig(minimal), { cwd: dir, env: {} });
    expect(on.unifyGroups).toBe(true);
    const off = loadM3uConfig(writeConfig({ ...minimal, unifyGroups: false }), { cwd: dir, env: {} });
    expect(off.unifyGroups).toBe(false);
  });

  it('appends config want on top of the catalog, and can disable the catalog', () => {
    const withWant = loadM3uConfig(writeConfig({ ...minimal, want: ['EXTRA'] }), { cwd: dir, env: {} });
    expect(withWant.want).toContain('EXTRA');
    expect(withWant.want).toContain('ATV');

    const noCatalog = loadM3uConfig(writeConfig({ ...minimal, catalog: false, want: ['ONLY'] }), { cwd: dir, env: {} });
    expect(noCatalog.want).toEqual(['ONLY']);
  });

  it('rejects an unknown key with a precise message', () => {
    expect(() => loadM3uConfig(writeConfig({ ...minimal, nope: 1 }), { cwd: dir, env: {} }))
      .toThrow(/config: unknown key "nope"/);
  });

  it('rejects a wrong type and a non-array list', () => {
    expect(() => loadM3uConfig(writeConfig({ ...minimal, want: 'ATV' }), { cwd: dir, env: {} }))
      .toThrow(/want must be an array/);
    expect(() => loadM3uConfig(writeConfig({ ...minimal, style: 'nope' }), { cwd: dir, env: {} }))
      .toThrow(/style must be one of/);
    expect(() => loadM3uConfig(writeConfig({ ...minimal, useYedek: 'yes' }), { cwd: dir, env: {} }))
      .toThrow(/useYedek must be a boolean/);
  });

  it('rejects a missing file, a bad source object and an unknown source key', () => {
    expect(() => loadM3uConfig(path.join(dir, 'nope.json'), { cwd: dir, env: {} }))
      .toThrow(/config file not found/);
    expect(() => loadM3uConfig(writeConfig({ sources: [] }), { cwd: dir, env: {} }))
      .toThrow(/non-empty array/);
    expect(() => loadM3uConfig(writeConfig({ sources: [{ url: 'https://x/a.m3u', zz: 1 }] }), { cwd: dir, env: {} }))
      .toThrow(/unknown key "zz"/);
  });

  it('rejects malformed JSON and a non-object document', () => {
    expect(() => loadM3uConfig(writeConfig('{not json'), { cwd: dir, env: {} })).toThrow(/not valid JSON/);
    expect(() => loadM3uConfig(writeConfig('[]'), { cwd: dir, env: {} })).toThrow(/must contain a JSON object/);
  });

  it('expands ${TOKEN} from the environment and never logs the value', () => {
    const plan = loadM3uConfig(
      writeConfig({ sources: [{ id: 'a', url: 'https://x/${M3U_HOST}/a.m3u?api_key=${M3U_KEY}' }] }),
      { cwd: dir, env: { M3U_HOST: 'cdn.example', M3U_KEY: 'SUPERSECRET' } }
    );
    expect(plan.sources[0].url).toContain('cdn.example');
    expect(plan.sources[0].url).toContain('SUPERSECRET');
    // The error surface names the variable but never its value.
    let message = '';
    try {
      loadM3uConfig(writeConfig({ sources: [{ id: 'a', url: 'https://x/${MISSING_VAR}/a.m3u' }] }), { cwd: dir, env: {} });
    } catch (error) { message = error.message; }
    expect(message).toContain('MISSING_VAR');
    expect(message).not.toMatch(/=\s*\S/);
  });

  it('supports a ${VAR:-fallback} default', () => {
    expect(expandEnvVars('https://x/${NOPE:-default}.m3u', {})).toBe('https://x/default.m3u');
  });

  it('does not expand inherited object properties', () => {
    expect(() => expandEnvVars('https://x/${__proto__}/a.m3u', {})).toThrow(ConfigError);
  });

  it('throws ConfigError so the CLI can distinguish it', () => {
    expect(() => loadM3uConfig(writeConfig({ sources: [] }), { cwd: dir, env: {} })).toThrow(ConfigError);
  });

  it('the committed config enables live probing at depth 2 with retries', () => {
    const plan = loadM3uConfig(path.join(HERE, '..', 'm3u.config.json'), { cwd: path.join(HERE, '..'), env: {} });
    expect(plan.live.enabled).toBe(true);
    expect(plan.live.depth).toBe(2);
    expect(plan.live.retries).toBe(3);
    expect(plan.live.keepFailed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe('liveness probing (opt-in, fast check)', () => {
  const ok = (body = '#EXTM3U\n#EXTINF:-1,A\nhttp://s/1.ts') => async () => ({
    ok: true, status: 200, text: async () => body,
  });
  const status = (code) => async () => ({ ok: false, status: code, text: async () => '' });
  const thrower = (err) => async () => { throw err; };
  const entryAt = (url) => ({ name: 'A', url });

  // Minimal 188-byte-aligned MPEG-TS head: PAT, PMT and one H.264 PES carrying
  // an SPS.  Enough to exercise the probe's PAT/PMT and SPS reader offline.
  const buildSps = ({ width, height, fps }) => {
    const bits = [];
    const push = (value, count) => { for (let i = count - 1; i >= 0; i -= 1) bits.push((value >> i) & 1); };
    const ue = (value) => {
      const code = value + 1;
      const len = 32 - Math.clz32(code);
      for (let i = 0; i < len - 1; i += 1) bits.push(0);
      push(code, len);
    };
    push(66, 8); push(0, 8); push(30, 8); // baseline profile, level 3.0
    ue(0); // sps id
    ue(0); // log2_max_frame_num_minus4
    ue(0); // poc type
    ue(0); // log2_max_pic_order_cnt_lsb_minus4
    ue(1); // max_num_ref_frames
    push(0, 1); // gaps_in_frame_num_value_allowed_flag
    ue(Math.round(width / 16) - 1);
    ue(Math.round(height / 16) - 1);
    push(1, 1); // frame_mbs_only_flag
    push(1, 1); // direct_8x8_inference_flag
    push(0, 1); // frame_cropping_flag
    push(1, 1); // vui_parameters_present_flag
    push(0, 1); // aspect_ratio_info_present_flag
    push(0, 1); // overscan_info_present_flag
    push(0, 1); // video_signal_type_present_flag
    push(0, 1); // chroma_loc_info_present_flag
    push(1, 1); // timing_info_present_flag
    push(1000, 32); // num_units_in_tick
    push(Math.round(fps * 2000), 32); // time_scale = fps * 2 * 1000
    push(1, 1); // fixed_frame_rate_flag
    const bytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j += 1) byte = (byte << 1) | (bits[i + j] || 0);
      bytes.push(byte);
    }
    return Buffer.from(bytes);
  };
  const tsPacket = (pid, payload, { pusi = false } = {}) => {
    const packet = Buffer.alloc(188, 0xff);
    packet[0] = 0x47;
    packet[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
    packet[2] = pid & 0xff;
    packet[3] = 0x10; // payload only
    Buffer.from(payload).copy(packet, 4);
    return packet;
  };
  const buildTsSegment = ({ width = 1280, height = 720, fps = 25 } = {}) => {
    const pat = Buffer.from([
      0x00, 0x00, 0xb0, 0x0d,
      0x00, 0x01, 0xc1, 0x00, 0x00,
      0x00, 0x01, 0xe1, 0x00,
      0, 0, 0, 0,
    ]);
    const pmt = Buffer.from([
      0x00, 0x02, 0xb0, 0x12,
      0x00, 0x01, 0xc1, 0x00, 0x00,
      0xe1, 0x00, 0xf0, 0x00,
      0x1b, 0xe1, 0x00, 0xf0, 0x00,
      0, 0, 0, 0,
    ]);
    const pes = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x80, 0x00]),
      Buffer.from([0x00, 0x00, 0x01, 0x67]),
      buildSps({ width, height, fps }),
    ]);
    return Buffer.concat([
      tsPacket(0, pat, { pusi: true }),
      tsPacket(0x100, pmt, { pusi: true }),
      tsPacket(0x100, pes, { pusi: true }),
    ]);
  };
  const segmentResponse = (bytes) => ({
    ok: true,
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? String(bytes.length) : null) },
    arrayBuffer: async () => bytes,
  });

  it('passes only on 2xx WITH #EXTM3U in the first bytes', async () => {
    const { kept, dead } = await probeEntries([entryAt('http://a/1')], { fetchImpl: ok() });
    expect(kept).toHaveLength(1);
    expect(dead).toHaveLength(0);
  });

  it('depth 2 checks first-segment reachability, not manifest-ness', async () => {
    const manifest = '#EXTM3U\n#EXTINF:-1,TRT 1\nhttp://cdn/seg1.ts\n';
    const fetchImpl = async (url) => ({
      ok: true,
      status: 200,
      text: async () => (String(url).includes('list.m3u') ? manifest : '\x47\x40 binary TS payload'),
    });
    const { kept, dead } = await probeEntries(
      [entryAt('http://cdn/list.m3u')],
      { fetchImpl, depth: 2, concurrency: 1 }
    );
    expect(dead).toHaveLength(0);
    expect(kept).toHaveLength(1);
  });

  it('fails a 200 that serves an HTML block page', async () => {
    const html = async () => ({ ok: true, status: 200, text: async () => '<!DOCTYPE html><html>Blocked</html>' });
    const { kept, dead } = await probeEntries([entryAt('http://a/1')], { fetchImpl: html });
    expect(kept).toHaveLength(0);
    expect(dead[0].reason).toBe('not-a-manifest');
  });

  it('never retries 403 or 410, but retries 404 up to the budget', async () => {
    let calls = 0;
    const counting = (code) => async () => { calls += 1; return { ok: false, status: code, text: async () => '' }; };
    const forbidden = await probeEntries([entryAt('http://a/1')], { fetchImpl: counting(403), retries: 3, retryDelayMs: 1 });
    expect(forbidden.dead[0].reason).toBe('forbidden');
    expect(calls).toBe(1);
    const gone = await probeEntries([entryAt('http://a/1')], { fetchImpl: counting(410), retries: 3, retryDelayMs: 1 });
    expect(gone.dead[0].reason).toBe('http-410');
    expect(calls).toBe(2);
    const missing = await probeEntries([entryAt('http://a/1')], { fetchImpl: counting(404), retries: 3, retryDelayMs: 1 });
    expect(missing.dead[0].reason).toBe('http-404');
    expect(calls).toBe(6); // 1 attempt + 3 retries
  });

  it('recovers when a manifest briefly answers 404 then 200', async () => {
    let calls = 0;
    const flapping = async () => {
      calls += 1;
      if (calls < 3) return { ok: false, status: 404, text: async () => '' };
      return { ok: true, status: 200, text: async () => '#EXTM3U\n#EXTINF:-1,A\nhttp://s/1.ts' };
    };
    const { kept, dead } = await probeEntries([entryAt('http://a/1')], {
      fetchImpl: flapping, retries: 3, retryDelayMs: 1,
    });
    expect(kept).toHaveLength(1);
    expect(dead).toHaveLength(0);
    expect(calls).toBe(3);
  });

  it('classifies connection and TLS errors as deterministic', () => {
    expect(classifyProbeFailure({ code: 'ECONNREFUSED' }).retryable).toBe(false);
    expect(classifyProbeFailure({ code: 'CERT_HAS_EXPIRED' }).retryable).toBe(false);
    expect(classifyProbeFailure({ code: 'ETIMEDOUT' }).retryable).toBe(true);
    expect(classifyProbeFailure({ code: 'ECONNRESET' }).retryable).toBe(true);
  });

  it('retries only retryable failures, and counts the attempts', async () => {
    let calls = 0;
    const flaky = async () => { calls += 1; return { ok: false, status: 503, text: async () => '' }; };
    const { dead } = await probeEntries([entryAt('http://a/1')], { fetchImpl: flaky, retries: 1, retryDelayMs: 1 });
    expect(dead).toHaveLength(1);
    expect(calls).toBe(2); // first attempt + one retry
  });

  it('returns every entry as failed when fetchImpl always throws', async () => {
    const boom = thrower(new Error('network down'));
    const entries = [entryAt('http://a/1'), entryAt('http://a/2'), entryAt('http://a/3')];
    const { kept, dead } = await probeEntries(entries, { fetchImpl: boom });
    expect(kept).toHaveLength(0);
    expect(dead).toHaveLength(3);
  });

  it('never exceeds the concurrency cap', async () => {
    let inFlight = 0;
    let peak = 0;
    const slow = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return { ok: true, status: 200, text: async () => '#EXTM3U' };
    };
    const entries = Array.from({ length: 20 }, (_, i) => entryAt(`http://a/${i}`));
    await probeEntries(entries, { fetchImpl: slow, concurrency: 4 });
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('preserves input order in kept and dead', async () => {
    const entries = Array.from({ length: 6 }, (_, i) => ({ name: `C${i}`, url: `http://a/${i}` }));
    const mixed = async (url) =>
      url.endsWith('/1') || url.endsWith('/4')
        ? { ok: false, status: 404, text: async () => '' }
        : { ok: true, status: 200, text: async () => '#EXTM3U' };
    const { kept, dead } = await probeEntries(entries, { fetchImpl: mixed });
    expect(kept.map((e) => e.name)).toEqual(['C0', 'C2', 'C3', 'C5']);
    expect(dead.map((e) => e.name)).toEqual(['C1', 'C4']);
  });

  it('rejects the 24 TV 4 fps / 70 kbps master as a test pattern at depth 1', async () => {
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=60000,BANDWIDTH=70000,RESOLUTION=1280x720,FRAME-RATE=4.000,CODECS="avc1.64001f,mp4a.40.2",CLOSED-CAPTIONS=NONE\ntracks-v1a1/mono.ts.m3u8?filter.tracks=a1v1v2v3v4\n';
    const { kept, dead } = await probeEntries(
      [entryAt('https://uae.iptv2022.com/sh/TV24/index.m3u8?filter.tracks=a1v1v2v3v4')],
      { fetchImpl: ok(master) }
    );
    expect(kept).toHaveLength(0);
    expect(dead).toHaveLength(1);
    expect(dead[0].reason).toBe('test-pattern');
  });

  it('keeps a normal 25 fps master playlist at depth 1', async () => {
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=1730000,BANDWIDTH=2150000,RESOLUTION=1280x720,FRAME-RATE=25.000,CODECS="avc1.4d401f,mp4a.40.2",CLOSED-CAPTIONS=NONE\ntracks-v4a1/mono.ts.m3u8\n';
    const { kept, dead } = await probeEntries([entryAt('http://a/master.m3u8')], { fetchImpl: ok(master) });
    expect(kept).toHaveLength(1);
    expect(dead).toHaveLength(0);
  });

  it('parses the master ladder and classifies static variants', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080,FRAME-RATE=25.000,CODECS="avc1.640029,mp4a.40.2"',
      'high.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=70000,RESOLUTION=1280x720,FRAME-RATE=4.000,CODECS="avc1.64001f,mp4a.40.2"',
      'low.m3u8',
    ].join('\n');
    const variants = parseMasterVariants(master);
    expect(variants).toHaveLength(2);
    expect(variants[0]).toMatchObject({ uri: 'high.m3u8', width: 1920, height: 1080, frameRate: 25, bandwidth: 2500000 });
    expect(judgeMasterPlaylist(master).reason).toBeNull();
    expect(judgeMasterPlaylist(master).selected.uri).toBe('high.m3u8');
    expect(staticStreamVerdict({ frameRate: 4, width: 1280, height: 720, bandwidth: 70000 })).toBe('test-pattern');
    expect(staticStreamVerdict({ frameRate: 25, width: 1280, height: 720, bandwidth: 2150000 })).toBeNull();
    // A real 4 fps channel (ATV) has a normal bitrate and must not be called a test card.
    expect(staticStreamVerdict({ frameRate: 4, width: 1280, height: 720, bandwidth: 1600000 })).toBeNull();
    expect(staticStreamVerdict({ frameRate: 4, width: 1920, height: 1080, bandwidth: 2500000 })).toBeNull();
  });

  it('depth 2 follows a master to its best variant and newest segment', async () => {
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080,FRAME-RATE=25.000\nv/high.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360,FRAME-RATE=25.000\nv/low.m3u8\n';
    const media = '#EXTM3U\n#EXTINF:6.0,\nseg-old.ts\n#EXTINF:6.0,\nseg-new.ts\n';
    expect(parseMediaPlaylist(media).map((s) => s.uri)).toEqual(['seg-old.ts', 'seg-new.ts']);
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(String(url));
      if (String(url).endsWith('master.m3u8')) return { ok: true, status: 200, text: async () => master };
      if (String(url).endsWith('/v/high.m3u8')) return { ok: true, status: 200, text: async () => media };
      if (String(url).endsWith('seg-new.ts')) return { ok: true, status: 200, text: async () => '\x47\x40 binary TS payload' };
      return { ok: false, status: 404, text: async () => '' };
    };
    const { kept, dead } = await probeEntries([entryAt('http://a/master.m3u8')], { fetchImpl, depth: 2 });
    expect(kept).toHaveLength(1);
    expect(dead).toHaveLength(0);
    expect(seen).toContain('http://a/v/high.m3u8');
    expect(seen).toContain('http://a/v/seg-new.ts');
    expect(seen).not.toContain('http://a/v/seg-old.ts');
  });

  it('at depth 2 a dead variant playlist is a failure', async () => {
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2150000,RESOLUTION=1280x720,FRAME-RATE=25.000\nvariant.m3u8\n';
    const fetchImpl = async (url) => String(url).endsWith('variant.m3u8')
      ? { ok: false, status: 404, text: async () => '' }
      : { ok: true, status: 200, text: async () => master };
    const { kept, dead } = await probeEntries([entryAt('http://a/master.m3u8')], { fetchImpl, depth: 2 });
    expect(kept).toHaveLength(0);
    expect(dead[0].reason).toBe('http-404');
  });

  it('at depth 2 falls back to the next live master variant when the best variant fails', async () => {
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1920x1080,FRAME-RATE=25.000\nv/high.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,FRAME-RATE=25.000\nv/mid.m3u8\n';
    const media = '#EXTM3U\n#EXTINF:6.0,\nseg.ts\n';
    const seen = [];
    const segment = buildTsSegment({ width: 1280, height: 720, fps: 25 });
    const liveSegment = {
      ok: true, status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? '500000' : null) },
      arrayBuffer: async () => segment,
    };
    const fetchImpl = async (url) => {
      const target = String(url);
      seen.push(target);
      if (target.endsWith('master.m3u8')) return { ok: true, status: 200, text: async () => master };
      if (target.endsWith('/v/high.m3u8')) return { ok: false, status: 404, text: async () => '' };
      if (target.endsWith('/v/mid.m3u8')) return { ok: true, status: 200, text: async () => media };
      if (target.endsWith('/v/seg.ts')) return liveSegment;
      return { ok: false, status: 404, text: async () => '' };
    };
    const { kept, dead } = await probeEntries([entryAt('http://a/master.m3u8')], { fetchImpl, depth: 2 });
    expect(kept).toHaveLength(1);
    expect(dead).toHaveLength(0);
    expect(seen).toContain('http://a/v/high.m3u8');
    expect(seen).toContain('http://a/v/mid.m3u8');
  });

  it('at depth 2 a media playlist with no segments is dead', async () => {
    const empty = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n';
    const { kept, dead } = await probeEntries([entryAt('http://a/empty.m3u8')], { fetchImpl: ok(empty), depth: 2 });
    expect(kept).toHaveLength(0);
    expect(dead[0].reason).toBe('no-segments');
  });

  it('rejects a segment that is an image or an HTML error page', async () => {
    const media = '#EXTM3U\n#EXTINF:6.0,\nseg\n';
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const imageStub = async (url) => (String(url).endsWith('/seg')
      ? { ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => png }
      : { ok: true, status: 200, text: async () => media });
    const image = await probeEntries([entryAt('http://a/list.m3u8')], { fetchImpl: imageStub, depth: 2 });
    expect(image.kept).toHaveLength(0);
    expect(image.dead[0].reason).toBe('not-media');

    const htmlStub = async (url) => (String(url).endsWith('/seg')
      ? { ok: true, status: 200, text: async () => '<html>error</html>' }
      : { ok: true, status: 200, text: async () => media });
    const html = await probeEntries([entryAt('http://a/list.m3u8')], { fetchImpl: htmlStub, depth: 2 });
    expect(html.kept).toHaveLength(0);
    expect(html.dead[0].reason).toBe('not-media');
  });

  it('parseH264Sps reads resolution and frame rate', () => {
    expect(parseH264Sps(buildSps({ width: 1280, height: 720, fps: 25 }))).toEqual({ width: 1280, height: 720, fps: 25 });
    expect(parseH264Sps(buildSps({ width: 1280, height: 720, fps: 4 }))).toEqual({ width: 1280, height: 720, fps: 4 });
    expect(parseH264Sps(Buffer.from([0, 1, 2]))).toBeNull();
  });

  it('at depth 2 a low-bitrate test-card MPEG-TS segment fails as test-pattern', async () => {
    const segment = buildTsSegment({ width: 1280, height: 720, fps: 4 });
    expect(inspectTransportStream(segment)).toEqual({ width: 1280, height: 720, fps: 4 });
    const media = '#EXTM3U\n#EXTINF:3.0,\nseg.ts\n';
    const fetchImpl = async (url) => (String(url).endsWith('/seg.ts')
      ? segmentResponse(segment)
      : { ok: true, status: 200, text: async () => media });
    const { kept, dead } = await probeEntries([entryAt('http://a/list.m3u8')], { fetchImpl, depth: 2 });
    expect(kept).toHaveLength(0);
    expect(dead[0].reason).toBe('test-pattern');
  });

  it('at depth 2 a real 4 fps high-bitrate MPEG-TS segment is kept', async () => {
    const segment = buildTsSegment({ width: 1280, height: 720, fps: 4 });
    expect(inspectTransportStream(segment)).toEqual({ width: 1280, height: 720, fps: 4 });
    const media = '#EXTM3U\n#EXTINF:3.0,\nseg.ts\n';
    const fetchImpl = async (url) => (String(url).endsWith('/seg.ts')
      ? {
        ok: true, status: 200,
        headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? '500000' : null) },
        arrayBuffer: async () => segment,
      }
      : { ok: true, status: 200, text: async () => media });
    const { kept, dead } = await probeEntries([entryAt('http://a/list.m3u8')], { fetchImpl, depth: 2 });
    expect(kept).toHaveLength(1);
    expect(dead).toHaveLength(0);
  });

  it('at depth 2 a normal 25 fps MPEG-TS segment is kept', async () => {
    const segment = buildTsSegment({ width: 1280, height: 720, fps: 25 });
    const media = '#EXTM3U\n#EXTINF:0.001,\nseg.ts\n';
    const fetchImpl = async (url) => (String(url).endsWith('/seg.ts')
      ? segmentResponse(segment)
      : { ok: true, status: 200, text: async () => media });
    const { kept, dead } = await probeEntries([entryAt('http://a/list.m3u8')], { fetchImpl, depth: 2 });
    expect(kept).toHaveLength(1);
    expect(dead).toHaveLength(0);
  });

  it('at depth 2 a dead segment is a failure', async () => {
    const media = '#EXTM3U\n#EXTINF:10,\n/seg1.ts\n';
    const seen = [];
    const stub = async (url) => {
      seen.push(url);
      return url.endsWith('/seg1.ts')
        ? { ok: false, status: 404, text: async () => '' }
        : { ok: true, status: 200, text: async () => media };
    };
    const { kept, dead } = await probeEntries([entryAt('http://a/media.m3u')], { fetchImpl: stub, depth: 2 });
    expect(kept).toHaveLength(0);
    expect(dead).toHaveLength(1);
  });

  it('at depth 2 a newest-segment 404 recovers on retry without touching older segments', async () => {
    const media = '#EXTM3U\n#EXTINF:6.0,\nseg-old.ts\n#EXTINF:6.0,\nseg-new.ts\n';
    const segment = buildTsSegment({ width: 1280, height: 720, fps: 25 });
    const liveSegment = {
      ok: true, status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? '500000' : null) },
      arrayBuffer: async () => segment,
    };
    let newCalls = 0;
    const seen = [];
    const fetchImpl = async (url) => {
      const target = String(url);
      seen.push(target);
      if (target.endsWith('/media.m3u')) return { ok: true, status: 200, text: async () => media };
      if (target.endsWith('/seg-new.ts')) {
        newCalls += 1;
        return newCalls === 1 ? { ok: false, status: 404, text: async () => '' } : liveSegment;
      }
      return { ok: false, status: 404, text: async () => '' };
    };
    const { kept, dead } = await probeEntries([entryAt('http://a/media.m3u')], {
      fetchImpl, depth: 2, retries: 2, retryDelayMs: 1,
    });
    expect(kept).toHaveLength(1);
    expect(dead).toHaveLength(0);
    expect(seen).not.toContain('http://a/seg-old.ts');
  });

  it('at depth 2 a newest-segment 404 falls back to the second-newest segment', async () => {
    const media = '#EXTM3U\n#EXTINF:6.0,\nseg-old.ts\n#EXTINF:6.0,\nseg-new.ts\n';
    const seen = [];
    const segment = buildTsSegment({ width: 1280, height: 720, fps: 25 });
    const liveSegment = {
      ok: true, status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? '500000' : null) },
      arrayBuffer: async () => segment,
    };
    const fetchImpl = async (url) => {
      const target = String(url);
      seen.push(target);
      if (target.endsWith('/media.m3u')) return { ok: true, status: 200, text: async () => media };
      if (target.endsWith('/seg-new.ts')) return { ok: false, status: 404, text: async () => '' };
      if (target.endsWith('/seg-old.ts')) return liveSegment;
      return { ok: false, status: 404, text: async () => '' };
    };
    const { kept, dead } = await probeEntries([entryAt('http://a/media.m3u')], { fetchImpl, depth: 2 });
    expect(kept).toHaveLength(1);
    expect(dead).toHaveLength(0);
    expect(seen).toContain('http://a/seg-new.ts');
    expect(seen).toContain('http://a/seg-old.ts');
  });

  it('at depth 2 a newest-segment 404 still fails as test-pattern when the fallback segment is static', async () => {
    const media = '#EXTM3U\n#EXTINF:6.0,\nseg-old.ts\n#EXTINF:6.0,\nseg-new.ts\n';
    const segment = buildTsSegment({ width: 1280, height: 720, fps: 4 });
    const fetchImpl = async (url) => {
      const target = String(url);
      if (target.endsWith('/media.m3u')) return { ok: true, status: 200, text: async () => media };
      if (target.endsWith('/seg-new.ts')) return { ok: false, status: 404, text: async () => '' };
      if (target.endsWith('/seg-old.ts')) return segmentResponse(segment);
      return { ok: false, status: 404, text: async () => '' };
    };
    const { kept, dead } = await probeEntries([entryAt('http://a/media.m3u')], { fetchImpl, depth: 2 });
    expect(kept).toHaveLength(0);
    expect(dead[0].reason).toBe('test-pattern');
  });

  it('at depth 2 a 404 on both newest segments still fails, and 403 does not fall back', async () => {
    const media = '#EXTM3U\n#EXTINF:6.0,\nseg-old.ts\n#EXTINF:6.0,\nseg-new.ts\n';
    let oldCalls = 0;
    const bothMissing = async (url) => {
      const target = String(url);
      if (target.endsWith('/media.m3u')) return { ok: true, status: 200, text: async () => media };
      if (target.endsWith('/seg-old.ts')) oldCalls += 1;
      return { ok: false, status: 404, text: async () => '' };
    };
    const missing = await probeEntries([entryAt('http://a/media.m3u')], { fetchImpl: bothMissing, depth: 2 });
    expect(missing.kept).toHaveLength(0);
    expect(missing.dead[0].reason).toBe('http-404');
    expect(oldCalls).toBe(1);

    let forbiddenOldCalls = 0;
    const forbidden = async (url) => {
      const target = String(url);
      if (target.endsWith('/media.m3u')) return { ok: true, status: 200, text: async () => media };
      if (target.endsWith('/seg-old.ts')) forbiddenOldCalls += 1;
      if (target.endsWith('/seg-new.ts')) return { ok: false, status: 403, text: async () => '' };
      return { ok: false, status: 404, text: async () => '' };
    };
    const blocked = await probeEntries([entryAt('http://a/media.m3u')], { fetchImpl: forbidden, depth: 2 });
    expect(blocked.kept).toHaveLength(0);
    expect(blocked.dead[0].reason).toBe('forbidden');
    expect(forbiddenOldCalls).toBe(0);
  });

  it('handles an empty entry list without throwing', async () => {
    const { kept, dead, probed } = await probeEntries([], { fetchImpl: ok() });
    expect(kept).toHaveLength(0);
    expect(dead).toHaveLength(0);
    expect(probed).toBe(0);
  });

  it('does not probe anything unless asked', async () => {
    // The default plan has live.enabled === false, so collection never probes.
    const plan = loadM3uConfig(
      (() => { const p = path.join(os.tmpdir(), `m3u-off-${process.pid}.json`); fs.writeFileSync(p, JSON.stringify({ sources: [{ id: 'a', url: 'https://x/a.m3u' }] })); return p; })(),
      { cwd: process.cwd(), env: {} }
    );
    expect(plan.live.enabled).toBe(false);
    fs.rmSync(path.join(os.tmpdir(), `m3u-off-${process.pid}.json`), { force: true });
  });
});

// ---------------------------------------------------------------------------
describe('curated feeds — per-entry headers', () => {
  const agent = CURATED_HEADERS['X-LHD-Agent'];
  const ua = CURATED_HEADERS['User-Agent'];
  const atvRungs = CURATED_FEEDS.find((feed) => feed.id === 'atv.tr').rungs.map((rung) => rung.url);
  const SOURCE_URL = 'http://source.example/atv.m3u8';
  const sourceText = `#EXTM3U\n#EXTINF:-1 tvg-id="atv.tr" tvg-name="ATV",ATV\n${SOURCE_URL}\n`;
  const sourceStub = async () => ({ ok: true, status: 200, text: async () => sourceText });

  it('every rung points at uae.iptv2022.com and keeps the filter query', () => {
    for (const feed of CURATED_FEEDS) {
      expect(feed.rungs.length).toBeGreaterThan(0);
      for (const rung of feed.rungs) {
        expect(rung.url.startsWith('https://uae.iptv2022.com/sh/'), rung.url).toBe(true);
        expect(rung.url.endsWith('?filter.tracks=a1v1v2v3v4'), rung.url).toBe(true);
        expect(rung.url).not.toContain('helga');
        // The player is capped at 1080p: no rung may ask for more.
        const height = Number((String(rung.quality).match(/^(\d{3,4})p/) || [])[1]);
        expect(height, rung.url).toBeGreaterThan(0);
        expect(height, rung.url).toBeLessThanOrEqual(1080);
      }
    }
  });

  it('builds the exact homeproxy URL for 24 TV (one decode at the router)', () => {
    const rung = CURATED_FEEDS.find((f) => f.id === '24tv.tr').rungs[0];
    const url = routerUrlFor(rung.url);
    const expected = 'http://10.0.0.3:8081/https/uae.iptv2022.com/sh/TV24/index.m3u8?filter.tracks=a1v1v2v3v4&__h_X-LHD-Agent=%7B%22platform%22%3A%22android%22%2C%22app%22%3A%22stream.tv.online%22%2C%22version_name%22%3A%221.4.0%22%2C%22version_code%22%3A%2237%22%2C%22sdk%22%3A%2233%22%2C%22name%22%3A%22Pixel%22%2C%22device_id%22%3A%22a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d%22%2C%22is_huawei%22%3A%220%22%7D&__h_User-Agent=Mozilla%2F5.0%20%28Linux%3B%20Android%2013%3B%20Pixel%20Build%2FTP1A.220624.014%3B%20wv%29%20AppleWebKit%2F537.36%20%28KHTML%2C%20like%20Gecko%29%20Version%2F4.0%20Chrome%2F110.0.0.0%20Mobile%20Safari%2F537.36';
    expect(url).toBe(expected);
    // Round trip: one decode gives the exact current header values.
    const q = new URL(url).searchParams;
    expect(q.get('filter.tracks')).toBe('a1v1v2v3v4');
    expect(q.get('__h_X-LHD-Agent')).toBe(agent);
    expect(JSON.parse(q.get('__h_X-LHD-Agent'))).toEqual(JSON.parse(agent));
    expect(q.get('__h_User-Agent')).toBe(decodeURIComponent(ua));
    expect(url).not.toContain('%2520');
    // Idempotent, and every curated rung builds a router URL.
    expect(routerUrlFor(url)).toBe(url);
    for (const entry of curatedEntries()) expect(entry.routerUrl.startsWith(`${ROUTER_BASE}/https/uae.iptv2022.com/`)).toBe(true);
  });

  it('routerUrlFor: __h_ guard keys on parsed query keys, not substrings', () => {
    // A `__h_` substring in the path or in a query value is ordinary upstream
    // data; the old text.includes('__h_') guard returned those unchanged.
    expect(routerUrlFor('https://example.com/sh/__h_x/index.m3u8?filter.tracks=a1'))
      .toContain(`${ROUTER_BASE}/https/example.com/sh/__h_x/index.m3u8?filter.tracks=a1&__h_X-LHD-Agent=`);
    expect(routerUrlFor('https://example.com/a.m3u8?x=__h_foo'))
      .toContain(`${ROUTER_BASE}/https/example.com/a.m3u8?x=__h_foo&__h_X-LHD-Agent=`);
    // An actual __h_ query *key* is idempotent, as before.
    expect(routerUrlFor('https://example.com/a.m3u8?__h_Foo=bar'))
      .toBe('https://example.com/a.m3u8?__h_Foo=bar');
    // No-query URL gets a bare `?`; fragment dropped; non-default port kept;
    // unparseable returned unchanged.
    expect(routerUrlFor('https://example.com/a.m3u8'))
      .toContain(`${ROUTER_BASE}/https/example.com/a.m3u8?__h_X-LHD-Agent=`);
    expect(routerUrlFor('https://example.com:8443/a.m3u8?x=1#frag'))
      .toContain(`${ROUTER_BASE}/https/example.com:8443/a.m3u8?x=1&__h_`);
    expect(routerUrlFor('https://example.com/a.m3u8?x=1#frag')).not.toContain('#frag');
    expect(routerUrlFor('not-a-url')).toBe('not-a-url');
    expect(routerUrlFor('')).toBe('');
    // A header value whose `%` makes decodeURIComponent throw is caught and
    // kept raw, then encoded once (`%` -> `%25`).
    const bad = routerUrlFor('https://example.com/a.m3u8', { 'X-LHD-Agent': 'a%ZZb', 'User-Agent': 'a%20b' });
    expect(bad).toContain('__h_X-LHD-Agent=a%25ZZb');
    expect(bad).toContain('__h_User-Agent=a%20b');
  });

  it('router form: no EXTVLCOPT lines for curated entries, fetched entries keep theirs', () => {
    const text = generateM3U({ entries: curatedEntries() }, { allowSharedIdentity: true, routerCurated: true });
    expect(text).not.toContain('#EXTVLCOPT');
    expect(text).toContain('__h_X-LHD-Agent=');
    const fetched = generateM3U({ entries: [{ name: 'X', tvgId: 'x.tr', url: 'http://a.example/1.m3u8', vlcOptions: ['http-user-agent=VLC'] }] }, { routerCurated: true });
    expect(fetched).toContain('#EXTVLCOPT:http-user-agent=VLC');
    expect(fetched).toContain('http://a.example/1.m3u8');
  });

  it('writes the X-LHD-Agent JSON byte-identically, quotes and all', () => {
    const text = generateM3U({ entries: curatedEntries() }, { allowSharedIdentity: true });
    expect(text).toContain(`#EXTVLCOPT:http-header=X-LHD-Agent: ${agent}`);
    expect(text).toContain(`#EXTVLCOPT:http-header=User-Agent: ${ua}`);
    // Compact JSON, every value a string.
    expect(agent).not.toContain(': ');
    for (const value of Object.values(JSON.parse(agent))) expect(typeof value).toBe('string');
  });

  it('round-trips a header line through the parser unchanged', () => {
    const text = generateM3U({ entries: curatedEntries() }, { allowSharedIdentity: true });
    const { entries, stats } = parseM3U(text);
    const prefix = 'http-header=X-LHD-Agent: ';
    const option = entries[0].vlcOptions.find((line) => line.startsWith(prefix));
    expect(option).toBe(`${prefix}${agent}`);
    expect(JSON.parse(option.slice(prefix.length))).toEqual(JSON.parse(agent));
    expect(stats.malformed).toBe(0);
  });

  it('keeps quotes but strips CR/LF in a raw option line', () => {
    expect(sanitizeRawLine('http-header=A:{"k":"v"}\r\nX: y')).toBe('http-header=A:{"k":"v"} X: y');
    expect(sanitizeRawLine('x'.repeat(10_000))).toHaveLength(4096);
  });

  it('emits no transport-owned or API-only header, and no literal session id', () => {
    const text = generateM3U({ entries: curatedEntries() }, { allowSharedIdentity: true });
    for (const forbidden of [
      'Host:', 'Connection:', 'Accept-Encoding', 'X-Token', 'Content-Type',
      'X-Session-ID', '{{X_SESSION_ID}}', CURATED_UA_FALLBACK,
    ]) {
      expect(text, forbidden).not.toContain(forbidden);
    }
    // `Accept: */*` is set by the HTTP stack, never by the playlist.
    expect(text).not.toMatch(/^#EXTVLCOPT:(?:http-header=)?Accept:/m);
  });

  it('keeps every rung of a channel contiguous, best-first, sharing one identity', async () => {
    const result = await collectEntries({
      sources: [{ id: 'a', url: 'https://x/a.m3u' }],
      fetchImpl: sourceStub,
      want: ['ATV'],
      style: 'none',
    });
    const atv = result.entries.filter((e) => e.tvgId === 'atv.tr');
    expect(atv.map((e) => e.url)).toEqual([...atvRungs, SOURCE_URL]);
    expect(new Set(atv.map((e) => e.name))).toEqual(new Set(['ATV']));
    expect(new Set(atv.map((e) => e.tvgName))).toEqual(new Set(['ATV']));
    const at = result.entries.findIndex((e) => e.url === atvRungs[0]);
    expect(result.entries.slice(at, at + atv.length).every((e) => e.tvgId === 'atv.tr')).toBe(true);
  });

  it('keeps the preferred rung first through grouping, dedupe and maxCopies', async () => {
    const result = await collectEntries({
      sources: [{ id: 'a', url: 'https://x/a.m3u' }],
      fetchImpl: sourceStub,
      want: ['ATV'],
      style: 'none',
      maxCopies: 2,
    });
    // The capped third copy is the fetched one, never one of the curated rungs.
    expect(result.entries.filter((e) => e.tvgId === 'atv.tr').map((e) => e.url)).toEqual(atvRungs);
    expect(result.stats.curatedRungs).toBe(curatedEntries().length);
  });

  it('gives a curated rung the icon its channel\'s other copies publish', async () => {
    const withLogo = `#EXTM3U\n#EXTINF:-1 tvg-id="atv.tr" tvg-name="ATV" tvg-logo="http://logo/atv.png",ATV\n${SOURCE_URL}\n`;
    const result = await collectEntries({
      sources: [{ id: 'a', url: 'https://x/a.m3u' }],
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => withLogo }),
      want: ['ATV'],
      style: 'none',
    });
    // Both curated rungs publish no logo of their own; the channel's icon must
    // still lead the entry list instead of only riding along on the backup.
    const atv = result.entries.filter((e) => e.tvgId === 'atv.tr');
    expect(atv).toHaveLength(3);
    for (const entry of atv) expect(entry.logo).toBe('http://logo/atv.png');
  });

  it('the catalog selects the curated TV8 with no extra want pattern', async () => {
    const result = await collectEntries({
      sources: [{ id: 'a', url: 'https://x/a.m3u' }],
      fetchImpl: sourceStub,
      want: catalogWantPatterns(CHANNEL_CATALOG),
    });
    const tv8 = result.entries.filter((e) => e.tvgId === 'tv8.tr');
    expect(tv8).toHaveLength(1);
    expect(tv8[0].url).toBe('https://uae.iptv2022.com/sh/TV_8/index.m3u8?filter.tracks=a1v1v2v3v4');
    expect(tv8[0].name).toBe('TV8');
  });

  it('sends the entry headers to the probe with a fresh session id per rung', async () => {
    const seen = [];
    const fetchImpl = async (url, options) => {
      seen.push({ url: String(url), headers: options.headers });
      if (String(url).endsWith('1.ts')) {
        return { ok: true, status: 200, text: async () => '\x47\x40 binary TS payload' };
      }
      return { ok: true, status: 200, text: async () => '#EXTM3U\n#EXTINF:-1,A\nhttp://s/1.ts' };
    };
    const entries = curatedEntries().filter((e) => e.tvgId === 'atv.tr');
    const { kept } = await probeEntries(entries, { fetchImpl, depth: 2 });
    expect(kept).toHaveLength(2);

    const manifests = seen.filter((call) => call.url !== 'http://s/1.ts');
    expect(manifests).toHaveLength(2);
    for (const call of manifests) {
      expect(call.headers['x-lhd-agent']).toBe(agent);
      expect(call.headers['user-agent']).toBe(ua);
      expect(call.headers['x-session-id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    }
    expect(manifests[0].headers['x-session-id']).not.toBe(manifests[1].headers['x-session-id']);

    // A depth-2 segment request inherits its rung's headers.
    const segments = seen.filter((call) => call.url === 'http://s/1.ts');
    expect(segments).toHaveLength(2);
    for (const call of segments) expect(call.headers['x-lhd-agent']).toBe(agent);
  });

  it('leaves a fetched entry on the default UA with no session id', async () => {
    let headers;
    const fetchImpl = async (url, options) => {
      headers = options.headers;
      return { ok: true, status: 200, text: async () => '#EXTM3U' };
    };
    await probeEntries([{ name: 'A', url: 'http://a/1' }], { fetchImpl });
    expect(headers['x-session-id']).toBeUndefined();
    expect(headers['user-agent']).toBeTruthy();
    expect(probeHeadersFor({ headers: {} })['x-session-id']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
describe('CLI --m3u mode', () => {
  let dir;
  let out;
  let err;
  const run = (argv, extra = {}) =>
    runCli({
      argv,
      stdout: { write: (l) => out.push(l) },
      stderr: { write: (l) => err.push(l) },
      cwd: dir,
      providerLoader: () => [],
      ...extra,
    });

  const writeConfig = (obj) => {
    const p = path.join(dir, 'm3u.json');
    fs.writeFileSync(p, JSON.stringify(obj));
    return p;
  };
  const localSources = () => ({
    sources: [
      { id: 'dearbulut-tr', url: path.join(FIXTURES, 'dearbulut-tr.m3u') },
      { id: 'hayati-tr', url: path.join(FIXTURES, 'hayati-tr.m3u') },
    ],
    want: ['ATV'],
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm3u-cli-'));
    out = [];
    err = [];
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('writes playlist.m3u and exits 0', async () => {
    const config = writeConfig(localSources());
    const code = await run(['--m3u', config]);
    expect(code).toBe(0);
    expect(err).toEqual([]);
    const written = path.join(dir, 'playlist.m3u');
    expect(fs.existsSync(written)).toBe(true);
    const text = fs.readFileSync(written, 'utf8');
    expect(text.startsWith('#EXTM3U\n')).toBe(true);
    expect(text).toContain(',ATV\n');
  });

  it('writes both files: homeproxy playlist.m3u and direct playlist_v2.m3u', async () => {
    const config = writeConfig(localSources());
    const code = await run(['--m3u', config]);
    expect(code).toBe(0);
    const v1Path = path.join(dir, 'playlist.m3u');
    const v2Path = path.join(dir, 'playlist_v2.m3u');
    expect(fs.existsSync(v1Path)).toBe(true);
    expect(fs.existsSync(v2Path)).toBe(true);
    const v1 = fs.readFileSync(v1Path, 'utf8');
    const v2 = fs.readFileSync(v2Path, 'utf8');
    // Homeproxy file: curated ATV rung goes through the router, no header lines for it.
    expect(v1).toContain(`${ROUTER_BASE}/https/uae.iptv2022.com/sh/ATV_tr/index.m3u8?filter.tracks=a1v1v2v3v4&__h_X-LHD-Agent=`);
    expect(v1).toContain('__h_User-Agent=');
    expect(v1).not.toContain('#EXTVLCOPT:http-header=X-LHD-Agent');
    // Direct file: upstream URL plus EXTVLCOPT headers, no router address.
    expect(v2).toContain('https://uae.iptv2022.com/sh/ATV_tr/index.m3u8?filter.tracks=a1v1v2v3v4');
    expect(v2).toContain('#EXTVLCOPT:http-header=X-LHD-Agent:');
    expect(v2).not.toContain('__h_X-LHD-Agent');
    expect(v2).not.toContain('10.0.0.3');
    // Same entries in both files.
    const count = (t) => (t.match(/^#EXTINF:/gm) || []).length;
    expect(count(v1)).toBe(count(v2));
    expect(count(v1)).toBeGreaterThan(0);
  });

  it('derives the _v2 sibling for uppercase and extensionless output names', async () => {
    const config = writeConfig(localSources());
    expect(await run(['--m3u', config, '--m3u-out', path.join(dir, 'UPPER.M3U')])).toBe(0);
    expect(fs.existsSync(path.join(dir, 'UPPER_v2.m3u'))).toBe(true);
    expect(await run(['--m3u', config, '--m3u-out', path.join(dir, 'noext')])).toBe(0);
    expect(fs.existsSync(path.join(dir, 'noext_v2.m3u'))).toBe(true);
  });

  it('never writes a router URL or a header value into the report', async () => {
    const reportPath = path.join(dir, 'report.json');
    expect(await run(['--m3u', writeConfig(localSources()), '--m3u-report', reportPath])).toBe(0);
    const report = fs.readFileSync(reportPath, 'utf8');
    expect(report).not.toContain('__h_');
    expect(report).not.toContain(ROUTER_BASE);
    expect(report).not.toContain('device_id');
    expect(report).not.toContain('stream.tv.online');
  });

  it('honours --m3u-out and --m3u-style', async () => {
    const config = writeConfig(localSources());
    const target = path.join(dir, 'custom.m3u');
    const code = await run(['--m3u', config, '--m3u-out', target, '--m3u-style', 'numbered']);
    expect(code).toBe(0);
    const text = fs.readFileSync(target, 'utf8');
    expect(text).toContain('ATV B2');
    expect(fs.existsSync(path.join(dir, 'custom_v2.m3u'))).toBe(true);
  });

  it('a failed v2 write is partial success: v1 kept, exit 1, both names in the error', async () => {
    // Make the _v2 path a directory so its write fails after v1 succeeded.
    fs.mkdirSync(path.join(dir, 'playlist_v2.m3u'));
    const code = await run(['--m3u', writeConfig(localSources())]);
    expect(code).toBe(1);
    expect(fs.existsSync(path.join(dir, 'playlist.m3u'))).toBe(true);
    const errText = err.join('\n');
    expect(errText).toContain('playlist.m3u');
    expect(errText).toContain('playlist_v2.m3u');
    expect(errText).toContain('failed to write');
  });

  it('writes the .gz the log announces when output.gzip is on', async () => {
    // writeM3U() takes the path verbatim, so the CLI must resolve the suffix:
    // otherwise gzipped bytes landed in `playlist.m3u` while the log claimed a
    // `playlist.m3u.gz` that was never created.
    const config = writeConfig({ ...localSources(), output: { path: 'playlist.m3u', gzip: true } });
    const code = await run(['--m3u', config]);
    expect(code).toBe(0);
    expect(fs.existsSync(path.join(dir, 'playlist.m3u.gz'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'playlist.m3u'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'playlist_v2.m3u.gz'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'playlist_v2.m3u'))).toBe(false);
    const line = out.find((l) => l.includes('wrote'));
    expect(line).toContain('playlist.m3u.gz');
    // The announced name is the file that exists.
    const announced = line.slice(line.indexOf('->') + 2, line.lastIndexOf('(')).trim();
    expect(announced).toBeTruthy();
    expect(fs.existsSync(announced)).toBe(true);
    const { gunzipSync } = await import('node:zlib');
    expect(gunzipSync(fs.readFileSync(announced)).toString('utf8')).toContain(',ATV\n');
  });

  it('does not double the suffix when the path already ends in .gz', async () => {
    const config = writeConfig({ ...localSources(), output: { path: 'playlist.m3u.gz', gzip: true } });
    expect(await run(['--m3u', config])).toBe(0);
    expect(fs.existsSync(path.join(dir, 'playlist.m3u.gz'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'playlist.m3u.gz.gz'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'playlist_v2.m3u.gz'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'playlist_v2.m3u.gz.gz'))).toBe(false);
  });

  it('drops a stale .gz suffix when gzip is off', async () => {
    const config = writeConfig({ ...localSources(), output: { path: 'playlist.m3u.gz', gzip: false } });
    expect(await run(['--m3u', config])).toBe(0);
    expect(fs.existsSync(path.join(dir, 'playlist.m3u'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'playlist.m3u.gz'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'playlist_v2.m3u'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'playlist_v2.m3u.gz'))).toBe(false);
  });

  it('exits 1 for a missing config file', async () => {
    const code = await run(['--m3u', path.join(dir, 'nope.json')]);
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('config file not found');
  });

  it('exits 1 for an invalid config', async () => {
    const code = await run(['--m3u', writeConfig({ sources: [] })]);
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('non-empty array');
  });

  it('exits 1 for an unknown --m3u-style', async () => {
    const code = await run(['--m3u', writeConfig(localSources()), '--m3u-style', 'nope']);
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('--m3u-style expects');
  });

  it('exits 1 when a pattern value is out of range', async () => {
    const config = writeConfig(localSources());
    expect(await run(['--m3u', config, '--m3u-max-copies', 'abc'])).toBe(1);
    expect(await run(['--m3u', config, '--m3u-live-depth', '9'])).toBe(1);
    expect(err.join('\n')).toContain('expects an integer between');
  });

  it('exits 1 when nothing matches', async () => {
    // catalog:false so the curated channels are not also selected.
    const code = await run([
      '--m3u',
      writeConfig({ ...localSources(), catalog: false, want: ['NOSUCHCHANNELXYZ'] }),
    ]);
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('no channel matched');
    expect(fs.existsSync(path.join(dir, 'playlist.m3u'))).toBe(false);
  });

  it('--m3u-dry-run writes nothing and exits 0', async () => {
    const code = await run(['--m3u', writeConfig(localSources()), '--m3u-dry-run']);
    expect(code).toBe(0);
    expect(fs.existsSync(path.join(dir, 'playlist.m3u'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'playlist_v2.m3u'))).toBe(false);
    expect(out.join('\n')).toContain('nothing fetched, nothing written');
    expect(out.join('\n')).toContain('output: ');
    expect(out.join('\n')).toContain('playlist_v2.m3u');
  });

  it('--m3u-list prints the plan and exits 0 without writing', async () => {
    const code = await run(['--m3u', writeConfig(localSources()), '--m3u-list']);
    expect(code).toBe(0);
    expect(fs.existsSync(path.join(dir, 'playlist.m3u'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'playlist_v2.m3u'))).toBe(false);
    expect(out.join('\n')).toContain('want:');
    expect(out.join('\n')).toContain('playlist_v2.m3u');
  });

  it('writes the JSON report only when asked', async () => {
    const config = writeConfig(localSources());
    expect(await run(['--m3u', config])).toBe(0);
    expect(fs.existsSync(path.join(dir, 'report.json'))).toBe(false);

    const reportPath = path.join(dir, 'report.json');
    expect(await run(['--m3u', config, '--m3u-report', reportPath])).toBe(0);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    expect(report.entries.length).toBeGreaterThan(0);
    expect(report.stats.written).toBe(report.entries.length);
  });

  it('rejects every mutually exclusive EPG flag with one reason', async () => {
    const config = writeConfig(localSources());
    const combos = [
      ['--m3u', config, '--merge'],
      ['--m3u', config, '--compare'],
      ['--m3u', config, '--from', 'a.xml.gz'],
      ['--m3u', config, '--browser'],
      ['--m3u', config, '--stealth'],
      ['--m3u', config, '--alias-map', 'a.json'],
      ['--m3u', config, '--date', '2026-09-07'],
      ['--m3u', config, '--provider', 'hurriyet'],
      ['--m3u', config, '--provider', 'a,b'],
      ['--m3u', config, '--provider', ''],
      ['--m3u', config, '--max-channels', '5'],
    ];
    for (const argv of combos) {
      out = []; err = [];
      const code = await run(argv);
      expect(code, argv.join(' ')).toBe(1);
      expect(err.join('\n')).toContain('--m3u cannot be combined with');
    }
  });

  it('reports a bad output path as an error line, not a raw stack trace', async () => {
    const config = writeConfig({
      ...localSources(),
      output: { path: path.join(dir, 'NO_SUCH_DIR', 'playlist.m3u') },
    });
    out = []; err = [];
    const code = await run(['--m3u', config]);
    expect(code).toBe(1);
    expect(err.join('\n')).toMatch(/^error:/m);
    expect(err.join('\n')).not.toContain('node:internal');
  });

  it('never launches a browser for this mode', async () => {
    const code = await run(['--m3u', writeConfig(localSources())]);
    expect(code).toBe(0);
    expect(out.join('\n')).not.toContain('Playwright');
  });

  it('style fail exits 1 when duplicates exist', async () => {
    const code = await run(['--m3u', writeConfig(localSources()), '--m3u-style', 'fail']);
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('duplicate channels');
  });

  it('uses the catalog by default, so a config with no want still selects', async () => {
    const config = writeConfig({
      sources: [{ id: 'dearbulut-tr', url: path.join(FIXTURES, 'dearbulut-tr.m3u') }],
    });
    expect(await run(['--m3u', config])).toBe(0);
    const text = fs.readFileSync(path.join(dir, 'playlist.m3u'), 'utf8');
    // ATV is in the catalog, so it is selected without any --m3u-want.
    expect(text).toContain(',ATV');
  });

  it('--m3u-want appends to the catalog rather than replacing it', async () => {
    const config = writeConfig({
      sources: [{ id: 'dearbulut-tr', url: path.join(FIXTURES, 'dearbulut-tr.m3u') }],
    });
    expect(await run(['--m3u', config, '--m3u-want', 'ATV Alanya'])).toBe(0);
    const text = fs.readFileSync(path.join(dir, 'playlist.m3u'), 'utf8');
    expect(text).toContain('ATV Alanya');
    expect(text).toContain(',ATV\n'); // still selected from the catalog
  });

  it('--help documents the m3u mode', async () => {
    expect(await run(['--help'])).toBe(0);
    const help = out.join('\n');
    expect(help).toContain('--m3u <config.json>');
    expect(help).toContain('--m3u-style');
    expect(help).toContain('--m3u-live');
  });
});
