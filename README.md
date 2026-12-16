# epg-scraper

Universal EPG (electronic programme guide) scraper. Provider adapters scrape
different TV-guide sources; the pipeline normalizes them into one internal
model and writes **XMLTV** files with this project's own channel-id format
(`TRTCOCUK.tr` for the Turkish providers, the source-tagged Swedish spelling
for `tvnu`), optionally gzipped.

```
source site ──> provider adapter ──> internal model ──> XMLTV writer ──> epg_<provider>_<COUNTRY>.xml.gz
                (src/providers/)     (src/model.js)      (src/xmltv.js)   (TR unless the provider declares otherwise — tvnu writes _SE)
```

Plain-HTTP scraping and XMLTV processing use Node built-ins only (Node ≥ 24).
Browser mode is optional, but Playwright is currently a regular dependency
in `package.json` and is installed by `npm install`. Vitest and saxes are dev
dependencies; Chromium installation is a separate browser-mode setup step.

## Usage

```bash
npm install                  # package dependencies, including Playwright and test tools
npm run scrape               # hurriyet provider, epg_hurriyet_TR.xml.gz
npm run scrape:gz            # same (gzip is the default)
npm run inventory           # print provider, CI, and merge inventory
node bin/epg-scraper.js --list-providers
node bin/epg-scraper.js --provider hurriyet --no-gzip --out out/guide.xml
node bin/epg-scraper.js --provider hurriyet --date 2026-09-14   # anchor week
npm test
```

Options: `--provider`, `--out`, `--gzip/--no-gzip`, `--date YYYY-MM-DD`,
`--days-back N`, `--days-forward N` (both 0–60), `--delay-ms N`,
`--max-channels N`, `--retries N`,
`--timeout-ms N`, `--retry-delay-ms N`, `--browser`, `--stealth`, `--compare`,
`--merge`, `--from <files>`, `--alias-map <path>`, `--dotenv <path>`,
`--keep-channels`, `--quiet`, `--list-providers`.

By default every mode refuses to write a guide that has channels but no
programmes — that "silently successful empty run" shape usually means a source
broke.  Pass `--keep-channels` to opt out and still write the channel list
(and each channel's `<icon>`), which an IPTV app that matches logos by channel
id wants even on a day when every curated feed is off the air (e.g.
`sporekraniapi`'s tabii spor simulcasts).

Providers that need secrets read them from the environment. For local live
runs the CLI also loads `./.env` (or the file named by `--dotenv`); real
environment variables always win, so CI secrets are never overridden. The
flag is `--dotenv` because Node itself intercepts `--env-file` anywhere in
argv — for that file, use Node's own flag before the script:
`node --env-file=.env.local bin/epg-scraper.js …`.

```bash
cp .env.example .env      # then fill in SPOREKRANI_API_APP_ID / _API_KEY
node bin/epg-scraper.js --provider sporekraniapi --date 2026-09-30
```

`--delay-ms` overrides the per-request politeness delay (ms between page
fetches; defaults: hurriyet 250, mynet 500, tvplus 500, beinsports 300,
digiturkburada 400, sporekrani 500, sporekraniapi 300, tivibu 400, tvnu 400 —
mynet fetches ~90 channel pages per day and tvnu one page per channel **and
day**, so keep this polite).

The default output name carries the provider's own country: `_TR` for the
Turkish providers (the default) and `_SE` for `tvnu`, e.g.
`epg_tvnu_SE.xml.gz`.  A provider may also declare the language of its guide
(`tvnu` writes `lang="sv"` instead of `lang="tr"`) and the time zone that
decides what "today" means for the default window (`tvnu` anchors on
Stockholm and `idmantv` on Baku, so a late-evening run in another zone
still means today in the guide's country).

Transport failsafes are tunable: `--retries N` sets the retry attempts per
request after the first (defaults: 2 for plain-HTTP page GETs, 1 for the
JSON/form API POSTs), `--timeout-ms N` the per-request hard timeout
(default 20000, including response-body consumption), and
`--retry-delay-ms N` the base backoff between attempts (default 400,
scaled linearly per attempt). Transient failures (HTTP 5xx/429, network
errors, timeouts, body-read failures) are retried. Deterministic statuses
fail on the first attempt: 404/410 and 403 on GET requests. Session API POST
403 remains retryable; TV+ rebuilds its session once after exhaustion, while
Tivibu records the failed channel-day. Raise `--retries` for unreliable
links, or lower `--timeout-ms` to fail fast on dead hosts. Request
descriptions and non-2xx error messages pass URLs through `redactUrl()`, which
masks sensitive query values (`app_id`, `api_key`, `token`, …) and userinfo, so
a credential-bearing URL cannot leak into output or CI logs.

The Turkish/Azerbaijani sports guide uses `tvplus`, `beinsports`,
`digiturkburada`, `sporekraniapi`, `dsmart`, and `tivibu` (36 sports channels together,
with `--sports-only` — TV+ also curates the general-interest lineup, and only its sports
subset belongs in this feed). `idmantv` remains available for manual runs, but İdman TV
is carried by `sporekraniapi`, so it is no longer part of the daily CI matrix.
Separately, `tvnu` covers nine Swedish TV4 sports feeds. See the dedicated
sections below and `UNSUCCESSFUL.md` for channels still lacking a usable source;
per-provider implementation notes (transport, coverage window, curated ids,
gotchas) live in `docs/providers.md`.

## Browser mode

Some TV-guide sites render their schedule grids with client-side JavaScript
(React, Vue, infinite scroll, etc.) and cannot be scraped with plain HTTP
fetches.  The `--browser` flag (or `requiresBrowser: true` on the provider)
launches a headless Chromium via [Playwright](https://playwright.dev/) to
render pages before parsing.

### Setup

```bash
# Install the npm package + Chromium browser binary
npm install playwright
npm run install:playwright      # shortcut: npx playwright install chromium

# Verify everything is in place
npm run check:browser           # exits 0 if ready, 1 if not
```

The Chromium binary is downloaded once into Playwright's cache directory
(~/.cache/ms-playwright by default).  On CI or Docker you may need
system libraries (`libnss3`, `libatk-bridge2.0-0`, `libasound2`, etc.) —
see [Playwright system requirements](https://playwright.dev/docs/intro#system-requirements).

### Usage

```bash
# Force browser mode for any provider
node bin/epg-scraper.js --provider my-provider --browser

# Providers with requiresBrowser: true auto-launch the browser
node bin/epg-scraper.js --provider my-provider
```

How it works:
1. `src/browser.js` lazy-loads Playwright and launches a shared Chromium
   browser with a single context.
2. Each page is opened in a new tab, navigated to the URL, and rendered
   with `waitUntil: 'networkidle'`.  Images, stylesheets, fonts, and media
   are blocked to keep scraping fast.
3. The rendered HTML is returned as a Response-like object compatible with
   `fetchText()` — provider code needs no changes.
4. The browser is torn down in a `finally` block when scraping completes.

### Stealth

Some sites serve different (or empty) content to headless browsers, or block
them outright.  `--stealth` makes the headless session harder to fingerprint
as automated (use it with `--browser`, `--compare`, or `--merge`):

```bash
node bin/epg-scraper.js --provider my-provider --browser --stealth
node bin/epg-scraper.js --provider hurriyet,mynet --compare --stealth
```

What it does:
- **Automation flag:** `--disable-blink-features=AutomationControlled` plus an
  init script that masks `navigator.webdriver`.
- **Extensions/plugins:** fakes `window.chrome`, `navigator.plugins` and
  `navigator.mimeTypes` (Chrome PDF viewer, Native Client) so plugin probes
  don't come back empty.
- **Client hints:** sends a matching `Sec-CH-UA*` header family derived from
  the configured User-Agent.
- **Locale/timezone:** `tr-TR` locale, `Europe/Istanbul` timezone, matching
  `navigator.languages` / `hardwareConcurrency` / `deviceMemory`.
- **Human interaction:** after each page loads, scrolls down in steps (to
  trigger lazy-loaded / infinite-scroll content), wanders the mouse a little,
  then settles back at the top before the DOM is snapshotted.  Adds ~1-2s
  per page.

Stealth is opt-in — plain browser mode keeps the current fast behavior.

## Compare mode (HTTP vs browser)

Useful when a provider *can* be scraped with plain HTTP but you want to see
whether a headless browser would change the result — JS-only channels,
lazy-loaded rows, differently-rendered titles, and so on.  `--compare` runs
the provider **twice** (plain HTTP, then headless Chromium) and reports what
differs:

```bash
node bin/epg-scraper.js --provider hurriyet --compare
```

- Both runs scrape the same date window with the same options (e.g.
  `--max-channels`), sequentially, tagged `http:` / `browser:` in the log.
- The summary shows channel/programme counts per side, how many slots matched
exactly, and samples of the differences: the same time slot with a different
title/category (`[changed]`), or programmes/channels present on only one side
(`[only http]` / `[only browser]`).  Differences do **not** fail the run —
the mode is diagnostic.
- Two guides are written so you can diff them:
  `epg_<provider>_<COUNTRY>.http.xml[.gz]` and `epg_<provider>_<COUNTRY>.browser.xml[.gz]`
  (`<COUNTRY>` is the provider's own — `TR` unless it declares otherwise,
  e.g. tvnu writes `epg_tvnu_SE.http.xml.gz`)
  (or derived from `--out`, e.g. `--out guide.xml` → `guide.http.xml` +
  `guide.browser.xml`).
- Requires Playwright + Chromium (see Browser mode setup); `--compare`
  ignores `--browser` and always runs both modes.  Exits 1 if the browser
  cannot be launched or both sides produce nothing.

### Provider vs provider

With **two** providers, `--compare` diffs the two guides instead — e.g. does
hurriyet's ATV schedule match mynet's ATV schedule?

```bash
node bin/epg-scraper.js --provider hurriyet,mynet --compare
```

- Each provider runs in its natural mode (`requiresBrowser` / `--browser`),
  sharing a single headless Chromium when any of them needs it.
- The report shows overall counts, then a **per-channel breakdown**: for
  every channel id, whether it exists on both sides and how many slots
  matched / changed / are missing on each side.  Channels present on only
  one side are listed too.
- Sample differences (`[changed]`, `[only <provider>]`) show the first few
  mismatches, capped at 10 per run.
- Both guides are written for manual diffing: `epg_compare.<provider>.xml[.gz]`
  (or derived from `--out`, e.g. `--out cmp.xml` → `cmp.hurriyet.xml` +
  `cmp.mynet.xml`).

## Merge mode (multiple providers)

Different sources cover different channels and date windows (e.g. hurriyet
publishes a full Mon–Sun week, mynet only today + 2 days).  `--merge` scrapes
**every listed provider** and combines the results into **one** complete
XMLTV file:

```bash
node bin/epg-scraper.js --provider hurriyet,mynet --merge
```

- `--provider` accepts a comma-separated list; `--merge` unions the results.
  Multiple providers without `--merge` is an error.
- **Channels** are unioned by XMLTV channel id (the first provider's
  name wins; a missing icon/url is backfilled from later providers so merged
  guides keep TV logos even when the primary source lacks them).  **Programmes** are unioned and exact duplicates
  `(channel, start, stop, title)` removed.
- Conflicting slots (same channel + time range, different title) keep the
  **first** provider's version — the order in `--provider a,b,c` sets the
  precedence, so list the most authoritative source first and let later
  providers fill the gaps.
- `--exclusive-channels` turns that union into a handover: the first provider
  that lists a channel **owns** it, and later providers contribute nothing for
  it (reported as `shadowed` programmes). Use it when one feed is
  authoritative for a channel the others merely copy — TRT's own schedule vs
  Hürriyet's copy of TRT 1 — otherwise both feeds' differing slot boundaries
  survive and split the day. Channels are still unioned, so a logo-less owner
  is backfilled from a later provider.

```bash
# TRT's schedule owns every TRT channel; Hürriyet fills the rest
node bin/epg-scraper.js --provider trt,hurriyet --merge --exclusive-channels \
  --out epg_hurriyet_trt_merged_TR.xml.gz
```
- Each provider runs with its own `requiresBrowser` / `--browser` handling,
  sharing a single headless Chromium when any of them needs it.
- One file is written: `epg_merged_<COUNTRY>.xml[.gz]` (or `--out path`),
  where `<COUNTRY>` follows the first (lead) provider — `TR` unless it
  declares otherwise, e.g. a tvnu-led merge writes `epg_merged_SE.xml.gz`.
  Offline `--merge --from` has no providers, so it keeps `epg_merged_TR`.
  `--compare` and `--merge` cannot be combined; `--compare` supports at most
  two providers.

```bash
# Scrape everything both sources have, hurriyet winning conflicts
node bin/epg-scraper.js --provider hurriyet,mynet --merge --out out/guide.xml.gz
```

### Offline merge (reuse scraped guides, zero live hits)

`--merge --from` merges **already-scraped XMLTV files** instead of scraping —
no server is contacted at all. File order sets the precedence (first file
wins conflicts), mirroring `--provider` order for live scrapes:

```bash
node bin/epg-scraper.js --merge --from guides/epg_a_TR.xml.gz,guides/epg_b_TR.xml.gz --out out/guide.xml.gz
```

- Accepts plain `.xml` and gzipped `.xml.gz` (detected by extension).
- `--provider` is ignored when `--from` is given; `--alias-map` still
  applies, so aliased channel ids collapse across files.
- The first valid input language is preserved, so an offline merge of
  Swedish guides keeps `lang="sv"`. Country is not encoded in XMLTV, so the
  default output filename still uses `_TR`; pass `--out ..._SE.xml.gz` when
  the desired asset name is Swedish.
- This is how CI avoids scraping twice: per-provider jobs upload their
  guides, the merge jobs download them and merge offline. Two merged assets are
  published: `epg_sports_merged_TR.xml.gz` (the sports union) and
  `epg_hurriyet_trt_merged_TR.xml.gz` (TRT first with `--exclusive-channels`,
  so the TRT channels come from TRT and Hürriyet fills the rest).

### Rebuilding a published merged feed

Both merged assets are plain `--merge --from` runs, with the input guides in
precedence order. Two npm shortcuts spell them out:

```bash
npm run merge:sports          # -> epg_sports_merged_TR.xml.gz
npm run merge:hurriyet-trt    # -> epg_hurriyet_trt_merged_TR.xml.gz

node bin/epg-scraper.js --merge --from epg_trt_TR.xml.gz,epg_hurriyet_TR.xml.gz \
  --exclusive-channels --out epg_hurriyet_trt_merged_TR.xml.gz
```

`--from` is strict: every listed file must exist. That is the right behaviour
locally, but CI wants the opposite — a provider that failed today should not
cost the whole merged asset — so each merge job checks which artifacts actually
downloaded, warns about the missing ones, and merges the survivors. The file
lists are projected from `COMMAND_PROFILES` in `src/provider-catalog.js` by
`npm run inventory --github-output`, and the release notes resolve each merged
asset back to the same profile.

Both merged guides are published as release assets
(`guide/epg_*.xml.gz`), after passing the same size / gzip-integrity / `<tv>`
validation as the per-provider guides, so a corrupt merge can never overwrite
the last good asset. Their release-note sections are generated from the same
profiles, so each merged asset is described with its real inputs rather than a
provider name guessed from its filename.

## Channel-id aliases

Every provider curates the same id for a channel they share, so this tool's own
guides never need an alias map — `test/channel-id.test.mjs` fails if two
providers disagree about one channel.  The flag stays for the case the flag is
actually for: reconciling **someone else's** guide with ours, where ids you do
not control may not match:

```json
// aliases.json — e.g. mapping a third-party guide's ids onto ours
{
  "FBTV.tr": "FENERBAHCETV.tr",
  "TV8HD.tr": "TV8.tr"
}
```

```bash
node bin/epg-scraper.js --provider hurriyet,mynet --compare --alias-map aliases.json
node bin/epg-scraper.js --provider hurriyet,mynet --merge   --alias-map aliases.json
```

- The map is a flat JSON object `{ aliasId: canonicalId }` — the key is
  replaced, the value is kept.  Aliases are applied when comparing or merging
  providers (they have no effect on single-provider runs).
- Keys are matched **case-insensitively**, because the id you are aliasing is
  not one we spell: `fbTV.tr` in the map still catches our `FBTV.tr`, and the
  canonical value is emitted exactly as written here.
- `--compare`: the aliased ids collapse onto the canonical channel in the
  per-channel breakdown, so the schedules are actually diffed against each
  other.
- `--merge`: the channel appears once under its canonical id and every
  programme's channel reference is rewritten to match, keeping the guide
  internally consistent.
- Paths are resolved relative to the working directory; a missing or invalid
  file is a hard error (exit 1).

## Dev tools

A unified lifecycle manager (`scripts/dev-tools.js`) manages detached
background services for the scraper harness and browser experiments.
Both services are launched with own process groups so they survive the
calling tool call — the same pattern as the sports-tv dev-tools.

**Services:**
- `browser` — shared headless Chromium (CDP on `127.0.0.1:9222`)
- `server` — static file server for EPG output and test fixtures
  (port `8080`)

```bash
npm run dev:up          # start both services detached
npm run dev:down        # stop both services
npm run dev:status      # health-check both (exit 0 when all up)

npm run dev:start       # start server only (detached)
npm run dev:check       # check server only
npm run dev:stop        # stop server only
npm run dev:logs        # tail server log

npm run chrome:headless # start browser only (detached)
npm run chrome:check    # check browser only
npm run chrome:stop     # stop browser only
npm run chrome:logs     # tail browser log

npm run dev             # foreground server (non-detached)
```

### How it works

`scripts/dev-tools.js` reads a service registry table and for each service:
1. Checks for an existing running instance via pidfile
2. Spawns the process detached (`detached: true` + `child.unref()`)
3. Writes the pidfile and polls endpoints until ready (or timeout)

Stopping sends `SIGTERM` to the recorded process and its process group.
Logs are written to `~/.cache/epg-scraper/<service>.log`.

The static file server (`scripts/scraper-server.js`) serves the project
root — useful for previewing output XML files, test fixtures, and docs
in a browser.

### Browser service

The browser service launches Playwright's Chromium with
`--remote-debugging-port=9222` so other tools can connect via CDP.
The binary is resolved from Playwright's cache
(`~/.cache/ms-playwright/`); if missing, the `install` command guides
you to install it.

```bash
node scripts/dev-tools.js install browser   # verify/download Chromium
node scripts/dev-tools.js start browser      # launch detached
node scripts/dev-tools.js status browser     # check CDP endpoint
```Environment variables:
- `DEV_STATE_DIR` — pidfile/log directory (default `~/.cache/epg-scraper`)
- `CHROME_DEBUG_HOST` / `CHROME_DEBUG_PORT` — CDP bind (default `127.0.0.1:9222`)
- `CHROME_CACHE_DIR` — browser binary cache (default `~/.cache/ms-playwright`)
- `SERVER_HOST` / `SERVER_PORT` / `SERVER_ROOT` — static server bind address, port and document root (default `127.0.0.1`, `8080`, project root)

## Playlist mode (`--m3u`)

Build one merged IPTV playlist out of several M3U sources. This is a
**separate capability** from EPG scraping: it shares no guide model, no XMLTV
writer and no provider code with it, and it is reached with a separate
`--m3u` flag.

```bash
# See what a config resolves to — fetches nothing, writes nothing
node bin/epg-scraper.js --m3u m3u.config.json --m3u-list

# Build the playlist
node bin/epg-scraper.js --m3u m3u.config.json
```

Config (`m3u.config.json`):

```json
{
  "sources": [
    { "id": "dearbulut-tr", "url": "https://dearbulut.github.io/iptv/playlists/country/tr.m3u" },
    { "id": "hayati-tr",   "url": "https://raw.githubusercontent.com/hayatiptv/iptv/refs/heads/master/BDNLTR.m3u" }
  ],
  "exclude": ["* Alanya *", "* Avrupa *"],
  "style": "backup",
  "output": { "path": "playlist.m3u", "gzip": false }
}
```

`url` may be `http(s)://`, a `file://` URL, or a relative path — the last two
make offline runs against fixtures work. `${ENV_VAR}` in a source URL is
expanded from the environment (the `.env` the CLI already loads counts), and
the value is never printed.

### Config reference (`m3u.config.json`)

Unknown keys are **rejected** — a typo fails the run instead of silently doing
nothing. The committed [`m3u.config.json`](m3u.config.json) is the file the
`m3u-scraper` workflow builds from. Each CLI flag overrides the matching key
(see [Flags](#flags)).

**Top level**

| Key | Type · default | Meaning | CLI override |
| --- | --- | --- | --- |
| `sources` | array · required (1–50) | Playlist sources to fetch — see below. | `--m3u-sources a,b` |
| `catalog` | boolean · `true` | Include the curated [`src/m3u/channels.js`](src/m3u/channels.js) selection; `false` selects purely from `want`. | — |
| `want` | string[] · `[]` | Channel globs added on top of the catalog. | `--m3u-want` |
| `exclude` | string[] · `[]` | Channel globs to drop (beats `want`). | `--m3u-exclude` |
| `style` | string · `"backup"` | Copy-naming: `numbered`, `parenthesized`, `none`, `backup`, `source`, `keep-first`, `fail`. | `--m3u-style` |
| `stripQuality` | string[] · `["HD","FHD","UHD","SD"]` | Quality tokens folded when matching (`[]` disables; `4K` never folds). | `--m3u-strip-quality` |
| `useYedek` | boolean · `true` | Expand `Yedek*` backup attributes into real copies. | `--m3u-no-yedek` |
| `dedupeIdenticalUrls` | boolean · `true` | Collapse entries whose normalized URL is the same feed. | — |
| `unifyGroups` | boolean · `true` | Give every copy of a channel one `group-title`: `Undefined`/empty is a placeholder and loses to any real label, then the most-copied label wins (ties keep the base copy's). A group declared in `src/m3u/channels.js` outranks all of this. | — |
| `unifyScheme` | boolean · `true` | Treat `http`/`https` as one when comparing URLs. | `--m3u-keep-scheme` |
| `keepQuery` | boolean · `false` | Keep the query string when comparing URLs. | `--m3u-keep-query` |
| `inferTvgId` | boolean · `true` | Infer a missing `tvg-id` from the channel name. | `--m3u-no-infer-tvg-id` |
| `idSuffix` | string · `"tr"` | Country suffix for generated channel ids (`ATV.tr`). | — |
| `keepAttributes` | string[] · `["tvg-id","tvg-name","tvg-logo","group-title"]` | `#EXTINF` attributes copied to the output. | — |
| `maxCopies` | integer 0–1000 · `6` | Cap copies kept per channel (`0` = unlimited). | `--m3u-max-copies` |
| `maxBytes` | integer · `16777216` (16 MiB) | Refuse a source larger than this (1024 … 256 MiB). | `--m3u-max-bytes` |
| `live` | object · see below | Stream probing (opt-in). | `--m3u-live*` |
| `output` | object · see below | Where the playlist is written. | `--m3u-out` |

**`sources[]`** — each item is `{ id, name?, url, weight? }`.

| Field | Type · default | Meaning |
| --- | --- | --- |
| `id` | string · `source-N` | Source tag used in logs, the report, and `style: "source"` names. |
| `name` | string · falls back to `id` | Human label. |
| `url` | string · required | `http(s)://`, `file://`, or a relative path; `${ENV_VAR}` is expanded from the environment (and never printed). |
| `weight` | number · `0` | Higher wins when a channel has several feeds — which source's copy keeps the base name. |

**`live`** (probe each stream once, then drop or report the dead ones — **enabled** in the committed config)

| Field | Type · default | Meaning | CLI override |
| --- | --- | --- | --- |
| `enabled` | boolean · `false` | Probe and drop dead streams. | `--m3u-live` |
| `keepFailed` | boolean · `false` | Probe but keep failures (report only). | `--m3u-live-keep` |
| `depth` | integer 1–2 · `1` | `1` = manifest + master-ladder check; `2` also follows a master to its variant and fetches the newest segment. | `--m3u-live-depth` |
| `timeoutMs` | integer 100–120000 · `6000` | Per-probe timeout. | `--m3u-live-timeout-ms` |
| `concurrency` | integer 1–8 · `4` | Parallel probes. | `--m3u-live-concurrency` |
| `retries` | integer 0–5 · `1` | Retries for a retryable probe failure. | `--m3u-live-retry` |

**`output`**

| Field | Type · default | Meaning | CLI override |
| --- | --- | --- | --- |
| `path` | string · `playlist.m3u` | Output file. Every run also writes the direct-form `_v2` sibling. | `--m3u-out` |
| `gzip` | boolean · `false` | Write `path + ".gz"` (`node:zlib` level 9). | — |

`--m3u-report`, `--m3u-dry-run`, `--m3u-list` and `--m3u-live-*` are CLI-only;
they have no config key. Run `--m3u <config> --m3u-list` to print the resolved
sources, `want` list and output path without fetching anything.

### Which channels you get

The channel selection is **data-driven**: the curated catalog in
[`src/m3u/channels.js`](src/m3u/channels.js) is the baseline, so a config with
no `want` at all already selects the common Turkish channels. Edit that file to
change the selection, or add to it per config/CLI:

```bash
node bin/epg-scraper.js --m3u m3u.config.json --m3u-want "ATV*,Show Turk"
```

Patterns are **anchored globs** (`*`, `?`, case-insensitive), matched against
four normalized forms of a channel — its `tvg-id`, `tvg-name`, resolution-
stripped display name and `group-title` — never the raw decorated name. The
pattern is folded the same way the forms are (Turkish diacritics to ASCII), so
the catalog's real spelling `TRT Çocuk` matches a source's ASCII `TRT Cocuk`:

```bash
--m3u-want "ATV"          # exactly ATV — never ATV Alanya / ATV Avrupa
--m3u-want "ATV*"         # ATV and its editions, as separate channels
--m3u-want "*Undefined*"  # anything in the "Undefined" group
```

### Declaring the group, id and name in the catalog

Each catalog entry may declare the group the channel belongs to, the `tvg-id`
that identifies it, and the display label — written in the playlist's own
language (Turkish):

```js
{ pattern: 'ATV', id: 'atv.tr', group: 'Ulusal', note: 'national general-interest' },
{ pattern: 'TRT Spor', id: 'trtspor.tr', group: 'Sport', note: 'sports' },
{ pattern: 'TV 8', id: 'tv8.tr', name: 'TV8', group: 'Ulusal', note: 'guide spells it TV8' },
```

- **`group`** replaces whatever the sources published and outranks the
  unify-by-count rule below. The two source vocabularies disagree — one files
  `Beyaz TV` under `Undefined`, the other under `Ulusal` — so you decide it is
  `Ulusal`.
- **`id`** is **permanent**: it is what a consumer stores for a viewer's
  selection, so it is authored here rather than re-derived from the display name
  each run. Changing one orphans every saved selection.
- **`name`** pins the label to the spelling your EPG guide uses (see below).

Drop any field and that channel falls back to the sources' own value; setting
`"catalog": false` drops all three along with the curated selection.

#### Name and id contract

The published playlists (`playlist.m3u`, and the direct form
`playlist_v2.m3u`) are consumed by a name-keyed player that matches a
channel to its XMLTV guide **by folded display name** (lowercase,
Turkish-insensitively, word breaks kept), and whose parser refuses a `tvg-id`
it does not recognise. Three rules follow, and the config satisfies them via
`"style": "none"` plus the declared ids:

1. **One `tvg-id` per channel, on every one of its feeds.** Feeds are
   alternates of the same channel, so the id is what tells the app they are
   failover candidates — and it means the name needs no `B2`/`(1)` marker.
   `none` therefore emits an identical `tvg-id`, `tvg-name`, `group-title` and
   display text on all of a channel's entries, and keeps each channel's feeds
   contiguous and best-feed-first.
2. **The id must match `^[a-z0-9][a-z0-9._:-]{0,127}$`.** Such a player
   *refuses* anything else and drops the whole entry. Every declared catalog id
   is asserted against this pattern in the test suite.
3. **The name must be the guide's own spelling.** Three renames are declared in
   `channels.js` (`EPG_NAME_CONTRACT`): `NOW TV`→`NOW`, `TV 8`→`TV8`,
   `SHOW TV HD`→`SHOW TV`. Each keeps its **original** id slug
   (`nowtv.tr`, `tv8.tr`, `showtv.tr`) — the id is the identity, the name is
   only a label. Where the source spelling is merely a variant of the canonical
   channel, the id follows the canonical name instead, so id and guide agree.

**Every catalog channel has a guide counterpart** — `test/channel-id.test.mjs`
folds both namespaces the way a player does and fails on a `tvg-id` no guide
answers to. Eleven channels ship with **no programme data**: `TRT 4K`, `Show
Türk`, `Show Max`, `TV8 Haber`, `Minika Go`, `Baby TV`, `Nickelodeon`, `Flash
TV`, `Investigation`, `Discovery Channel` and `History` are in no published
guide's channel list (verified against live runs of the broad Turkish guides,
not merely spelled differently). This is **accepted, not fixed** — a viewer
picking one gets a channel with no NOW/NEXT. Each is recorded in
`CATALOG_EPG_GAPS` (`channels.js`) with a reason, keyed by catalog `id`, so
the gap is a decision on record rather than a silent omission; give one of them
a real guide id and its entry goes with it.

`TRT Haber` used to sit beside it. Both the `trt` and `mynet` guides list the
channel (`TRTHABER.tr`), and its `<display-name>` folds onto the playlist's
`TRT Haber`, so the name-keyed match resolves and the channel has NOW/NEXT like
any other.

`exclude` always beats `want`, and a pattern that matches nothing is reported
so a typo cannot silently shorten the playlist.

### Curated feeds and per-entry headers

Six channels ship with a **curated feed** in
[`src/m3u/curated.js`](src/m3u/curated.js): TRT 1, TV8, A Spor, ATV, 24 TV and
Kanal D. Each feed is a list of **rungs** — the preferred stream first, its
fallbacks after it. A rung is a synthetic playlist entry, so `want` / `exclude`
select it like a fetched row, but it outranks every fetched copy of its channel:
with `"style": "none"`, which the published config sets, all rungs of a channel
share one `tvg-id`/`tvg-name`, land in one group and stay contiguous, best rung
first. A rung publishes no icon of its own, so the channel's icon is taken from
whichever copy has one and stamped on them all.

Every curated entry carries two static request headers. One `--m3u` run
writes two files: `playlist.m3u` sends curated entries through the homeproxy,
and `playlist_v2.m3u` is the direct form below.

```
#EXTVLCOPT:http-header=X-LHD-Agent: {"platform":"android","app":"stream.tv.online",…}
#EXTVLCOPT:http-header=User-Agent: Mozilla/5.0%20(Linux;%20Android%2013;…)
```

In `playlist.m3u` the same two values sit in the URL instead, encoded once:

```
http://10.0.0.3:8081/https/uae.iptv2022.com/sh/TV24/index.m3u8?filter.tracks=a1v1v2v3v4&__h_X-LHD-Agent=%7B...%7D&__h_User-Agent=Mozilla%2F5.0%20...
```

The router decodes each value once, sends it as a header upstream, and passes
the original query through untouched. Child and segment requests inherit both
headers. This file works only on the home network; change the router address
in `src/m3u/curated.js` (`ROUTER_BASE`).

The `X-LHD-Agent` value is compact JSON and arrives byte-identically, quotes
intact: a `#EXTVLCOPT` line is not an attribute, so the writer only strips
CR/LF and caps the length instead of escaping quotes.

The playlist deliberately carries **no** `Host`, `Connection`,
`Accept-Encoding`, `Accept`, `X-Token`, `Content-Type` or `X-Session-ID` line.
The first four belong to the HTTP stack; the remaining three are API-only and
the app adds them itself. A literal
`X-Session-ID` would be shared by every viewer, so the liveness probe generates
a fresh UUID v4 per rung and the playlist never contains one. The mode in use is
**headers on the playlist entries**: an app that injects its own headers (or
points entries at a relay) can drop the `#EXTVLCOPT` lines without changing the
URLs.

### What the mode does to duplicates

The same channel often appears in both sources, and the two spellings are not
identical (`ATV (360p)` vs `ATV FHD`, or `BİR TV` vs `BIR TV`). The builder
groups channels by the **union** of those attributes — Turkish diacritics are
folded to ASCII, and a trailing resolution or a quality token (`HD`, `FHD`,
`UHD`, `SD`) is folded — then:

* **identical feeds collapse** (the same URL modulo `http`/`https`, a
  `.m3u8` suffix, default ports and a cache-busting query). They are never
  renamed, so you never get a phantom third copy;
* **genuinely different feeds are renamed** by `--m3u-style`:
  `numbered` (`ATV`, `ATV B2`), `parenthesized` (`ATV`, `ATV (1)`),
  `backup` (default: `ATV`, `ATV Backup`), `source`, `keep-first` (drop the
  rest) or `fail` (exit 1 on a conflict);
* **`none` is the exception**: it gives every feed of a channel the *same*
  name **and** the *same* `tvg-id`, because some consumers key on the display
  name (see [Name and id contract](#name-and-id-contract) below).
* editions stay separate channels by construction — `ATV Alanya`, `Kanal D
  Drama` and `TRT 4K` never fold into their base channel.

A channel's display name is cleaned, not copied: the emitted channel is `ATV`,
never `ATV (360p)`.

The sources also file the same channel under different `group-title`s (`Beyaz TV`
is `Undefined` in one source and `Ulusal` in the other), so the builder unifies
each channel's group and every copy adopts it, so a channel never lands in two
player folders:

* `Undefined` — or an empty `group-title` — is a **placeholder** ("uncategorized",
  not a category), so it loses to any real label, however few copies publish it;
* among real labels, the one carried by the **most copies** wins (a tie keeps
  the base copy's, so the result is deterministic);
* only when every copy is a placeholder does one of them have to win.

Every label is emitted in Title Case (`HABER` → `Haber`), so casing
disagreements between sources (`ULUSAL` vs `Ulusal`) vote as one label and the
output stays uniform.

Set `"unifyGroups": false` to keep each source's own label.

Declared backup attributes (`Yedek="…"`, `Yedek2="…"`) are expanded into real
copies by default; `--m3u-no-yedek` turns that off, and `--m3u-max-copies N`
(default 6) trims the resulting long tail.

### Liveness checking (opt-in)

```json
"live": { "enabled": true, "retries": 3 }
```

With `live.enabled`, each stream is fetched once (`depth: 1`) and kept only if
the response is 2xx **and** the body starts with `#EXTM3U` — so a `200` serving
an HTML block page counts as dead. A master playlist is also parsed: if every
video variant is a static placeholder — a bitrate under 0.2 bit/pixel/s — the
entry is dropped as `test-pattern`. This catches the 24 TV placeholder
(1280x720 at 4 fps, 70 kbps) without a second request. Frame rate alone is not
used: ATV has real live content at 4 fps with a normal bitrate.

A **retryable** failure (a timeout, connection reset, `404`, `408`, `429` or
`5xx`) is retried up to `live.retries` times with linear backoff (`retryDelayMs
× attempt`; the workflow sets `--retry-delay-ms 1000`, so 1s/2s/3s). `404` is
retried because the shared CDN can briefly answer 404 for a just-published
manifest or segment and then 200 again seconds later. Deterministic failures
(`403`, `410`, TLS/DNS) are never retried. Dead entries are dropped and listed
in the report's `deadEntries`; set `live.keepFailed` (or `--m3u-live-keep`) to
report them without dropping.

With `depth: 2`, a master playlist is followed to its best live variant, with
a fallback to the next live variant if one fails, and a media playlist to its
**newest** segment (the first is closest to expiry). The segment must be real
media: an empty body, HTML/JSON error page, image or nested playlist fails as
`not-media`/`empty-segment`; an MPEG-TS segment's H.264 SPS and bitrate are read
so an ultra-low-bitrate test card fails as `test-pattern` too. A media playlist
with no segments fails as `no-segments`. A newest-segment `404` falls back to up
to two older segments, because one CDN edge can briefly 404 a just-published
segment while the previous ones are still cached. This catches dead feeds that
still answer 200, at the cost of two extra requests per entry.

The committed `m3u.config.json` enables this (`depth: 2`, `retries: 3`), so the
`m3u-scraper` workflow ships only streams that answered and passed the segment
check. Caveat: probing runs
from wherever the tool executes, and a `403` is usually a region-locked or
CDN-blocked link rather than a dead one — a datacenter runner will therefore
over-drop. If the playlist suddenly shrinks, run `--m3u-live-keep` (or a local
run from home) and read `deadEntries` before trusting the drop.

### Flags

| Flag | Meaning |
| --- | --- |
| `--m3u <config.json>` | enter playlist mode (required) |
| `--m3u-out <path>` | output playlist base (default `playlist.m3u`, gzip off); the direct form goes to the `_v2` sibling |
| `--m3u-sources <a,b>` | override the config's source list |
| `--m3u-want` / `--m3u-exclude <pats>` | append to the selection |
| `--m3u-style <style>` | `numbered` \| `parenthesized` \| `none` \| `backup` \| `source` \| `keep-first` \| `fail` |
| `--m3u-strip-quality <list>` | quality tokens to fold (default `HD,FHD,UHD,SD`; empty disables) |
| `--m3u-keep-scheme` / `--m3u-keep-query` | stricter URL comparison |
| `--m3u-no-infer-tvg-id` | do not infer a missing `tvg-id` |
| `--m3u-no-yedek` | do not expand `Yedek*` attributes |
| `--m3u-max-copies N` | cap copies per channel (default 6, `0` = unlimited) |
| `--m3u-max-bytes N` | refuse a source larger than N bytes (default 16 MiB) |
| `--m3u-report <path>` | write the JSON run report (URLs are redacted) |
| `--m3u-dry-run` / `--m3u-list` | resolve and print the plan; fetch/write nothing |
| `--m3u-live` / `--m3u-live-keep` | probe and drop / probe and report |
| `--m3u-live-depth`, `--m3u-live-timeout-ms`, `--m3u-live-concurrency`, `--m3u-live-retry` | probe tuning |

`--m3u` is rejected together with the guide flags (`--provider`, `--merge`,
`--compare`, `--from`, `--browser`, `--stealth`, `--alias-map`, `--date`,
`--max-channels`); it never launches a browser.

## Adding a provider

1. Create `src/providers/<id>.js` exporting:
   - `BASE_URL` and a curated `CHANNEL_ID_MAP`,
   - pure fixture-testable parsers,
   - `async scrape({ dates, fetchImpl, log, ... })` returning through
     `finishResult()`.
2. Add one entry to `src/provider-catalog.js` with its display name,
   country/language/time zone, browser capability, CI arguments, and
   sports-profile membership. `src/providers/index.js` derives
   registrations from that catalog.
3. Add fixtures, provider tests, and any intentional provider-inventory
   assertions.

Conventions every provider must follow:

- **Never eval scraped content.** Parse with regexes over known markup; a
  malformed or missing page must degrade to an empty/warned result, not a crash.
- **Fixed offset instants.** Programme `start`/`stop` are ISO 8601 strings with
  one fixed UTC offset (Turkey: `+03:00` year-round). Wall-clock slot times from
  the page are converted with that offset.  The one exception is a provider
  whose country observes DST (`tvnu` — Sweden): it stamps each timestamp with
  the Stockholm offset in force at that instant (`+01:00` winter, `+02:00`
  summer), because a pinned offset would shift every summer programme by an
  hour; the instants stay absolute either way.
- **Curated channel-id map.** Turkish XMLTV channel ids are this project's
  own format: the name in **uppercase ASCII** with every Turkish diacritic
  folded to its Latin letter (`CNN TÜRK` → `CNNTURK.tr`, `TRT Çocuk` →
  `TRTCOCUK.tr`), no separators at all (`beIN Sports 1` → `BEINSPORTS1.tr`,
  `S Sport` → `SSPORT1.tr`), plus the `.tr` suffix — only the suffix may
  contain a dot. `foldChannelId()` in `src/slug.js` implements the rule and
  the writer refuses any id that is not already in final form. An `HD`/`TRHD`
  qualifier is **not** part of a channel's identity, so it never reaches the id
  (`Eurosport 1` → `EUROSPORT1.tr`, not `EUROSPORT1HD.tr`; `TRT Avaz` →
  `TRTAVAZ.tr`, even though the channel publishes HD-only upstream). The same
  rule drops it from the emitted `<display-name>` (`A NEWS HD` → `A NEWS`).
  Providers pin the ids a slug
  cannot otherwise recover: renamed/split feeds that collapse onto one id
  (`TV2` → `TEVE2.tr`, `TRT 3 / TRT SPOR` → `TRTSPOR.tr`) and the FOX rebrand,
  where mynet still lists the old name and hurriyet the new one
  (`FOX`/`NOW` → `NOWTV.tr`, the id both the guide and the playlist publish).
  Unknown channels fall back to the generic slug of their display name,
  folded at the same seam. Swedish (`tvnu`) ids are the exception: they keep
  their source-tagged upstream spelling (`[SVT1HD].SVT1.HD.se`) verbatim.
  Because a Turkish id is upper-cased while a Swedish one is written verbatim
  (and a third-party guide may spell a channel any way it likes), casing never
  identifies a channel: the alias map, `--compare` and `--merge` match ids
  through the **match key** (`channelIdMatchKey()` in `src/slug.js`) and a guide
  keeps the spelling it first received. Ids that differ only in case are one channel,
  not two — so a comparison never turns on how a source capitalised a name.
- **Politeness.** Sequential day-page fetches with a small delay; browser-like
  User-Agent; bounded retries; no other endpoints, no telemetry.

### Provider contract

```js
{
  id: string,              // unique, used on CLI (--provider <id>)
  name: string,            // human label
  baseUrl: string,         // informational
  requiresBrowser?: boolean, // if true, CLI auto-launches headless Chromium
  browserCompatible?: false, // POST/session/JSON-API sources opt out of browser rendering
  country?: string,        // output filename suffix (default: 'TR' — tvnu: 'SE')
  language?: string,       // `lang` attribute on titles/names (default: 'tr' — tvnu: 'sv')
  timeZone?: string,       // default-window "today" anchor (Istanbul default; tvnu Stockholm; idmantv Baku)
  scrape({                 // async
    dates,                 // YYYY-MM-DD[] — the week window
    fetchImpl,             // injected: HTTP fetch or browser fetcher
    log,                   // (line) => void — progress output
    politenessDelayMs,     // ms between page fetches
    fetchOptions,          // transport options for fetchText / fetchResponseWithRetry
    maxChannels,           // optional channel cap where supported (including tvnu)
    env,                   // optional: credential environment (sporekraniapi — default process.env)
  }) => Promise<{ channels, programmes, days, failures, language }>
}
```

When `requiresBrowser` is true (or `--browser` is passed), `fetchImpl` is
a Playwright-backed function that opens each URL in a headless Chromium tab,
waits for network idle, and returns the rendered HTML.  Provider code
that calls `fetchImpl(url)` works unchanged — the browser layer is
transparent. Registrations with `browserCompatible: false` are rejected before
any scrape when `--browser` or a one-provider browser comparison would assign
browser transport to them.

## Provider: hurriyet

- Source: `https://www.hurriyet.com.tr/tv-rehberi/tum-programlar/{pazartesi..pazar}/`
  — one page per weekday, each carrying the **whole week's Mon–Sun grid** for
  that day-of-week. Whatever date window is requested is clamped to one
  Monday..Sunday week; the seven day slugs map to that week's wall dates.
- Page anatomy: sticky channel rail (`flow-module-channel` entries with logo
  `alt` names) + one `flow-module-row` per channel of `flow-module-col`
  programme slots (title in `column-title`, genre in `data-type`, times in
  `column-time` as `HH:MM - HH:MM`). Rail↔rows pairing is **positional**.
  Channel logos come from the rail `<img src>` with the deploy-version
  `?v=…` query stripped so guide diffs stay stable.
- Programme slots after midnight are normalized to the next calendar date
  before the shared wall-time converter stamps the stop instant.
- Genres: the page's `data-type` values map to Turkish category labels
  (`dizi` → `Dizi`, `film` → `Film`, …). The source has no descriptions, so
  `<desc>` is not emitted.

## Provider: trt

- Source: `https://www.trthaber.com/yayin-akisi/{channel}/{DD-MM-YYYY}` — one
  static server-rendered page per channel **and** date, plus an index that
  carries the 11 channel logos. No JS, no API, no login.
- Channels: TRT 1, TRT 2, TRT Haber, TRT Spor, TRT Spor Yıldız, TRT Belgesel,
  TRT Çocuk, TRT Müzik, TRT Türk, TRT Avaz, TRT Kurdî — ids curated
  (`TRTCOCUK.tr`, `TRTAVAZ.tr`, `TRTSPORYILDIZ.tr`, …) — no id carries a
  quality qualifier, even for the HD-only TRT Avaz.
- **Per-date, not week-shaped**: any date serves (past and future), so the
  requested window is honoured as given and `--days-back` works — unlike
  hurriyet, there is no Mon–Sun clamp. The index publishes today..+6, the same
  span as the default CLI window.
- Every page states the date it serves in its `<title>`, so the adapter
  verifies the response against the request and skips a page that answers with
  another day instead of misdating it. Pages that are not published yet (the
  site publishes channels at different times, so a channel's tomorrow can 404
  in the morning) degrade to a warning.
- Slots carry a start time only; stops chain from the next slot (24:00 for the
  last one), as in mynet/beinsports/idmantv.

## Provider: tvplus

- Source: `https://tvplus.com.tr/canli-tv/yayin-akisi/{channel}--{id}`
  (Turkcell's OTT platform).  The web app is a Next.js SPA, but the schedule
  it shows comes from a plain-HTTP JSON API (discovered via chrome-devtools):
  1. `POST /get-platform-info` → the (rotating) EPG API base URL
  2. `POST {base}/EPG/JSON/Authenticate` → session cookie
  3. `POST {base}/EPG/JSON/PlayBillList` with `channelid` + `begintime`/
     `endtime` → the day's programmes with explicit `starttime`/`endtime`
     (already stamped `UTC+03:00`)
- Coverage: **any requested date range** (the API serves past and future
  days).  **76 channels are curated**: the platform's `ChannelList` publishes
  172 channels (155 with programme data, 17 are its movie-collection VOD rails)
  and the table keeps every channel TV+ serves that hürriyet or mynet also
  curates — so the provider stands alone for that lineup — plus Viasat History,
  which closes the catalog's `HISTORY.tr` gap.  Each id is the one the other
  providers publish, never a new spelling.
- **Plain HTTP only** — this provider POSTs JSON, so it cannot run under
  `--browser` (the Playwright fetcher renders pages and cannot POST).  Do not
  pass `--browser` with `--provider tvplus`.
- Categories: the API's `genres` value (already a Turkish label like
  "Spor", "Dizi") is emitted as `<category lang="tr">` when present.
- The `--max-channels N` flag caps how many of the curated channels are scraped
  (they are scraped in table order, not in the order shown above).
- The sports feeds are declared separately as `SPORTS_CHANNEL_IDS`, which the
  sports merge asks for.  Merge sports guides with `--sports-only` (`npm run
  merge:sports`) or TV+'s national/news/kids channels would ride along.

```bash
# All curated channels, today
node bin/epg-scraper.js --provider tvplus --date 2026-09-09 --days-forward 0

# A whole week
node bin/epg-scraper.js --provider tvplus --date 2026-09-09
```

## Provider: digiturkburada

- Source: `https://www.digiturkburada.com.tr/{page}.html` — a static
  third-party mirror of the Digiturk guide (Digiturk's own site blocks
  datacenter IPs at the network level, and beinsports.com.tr only publishes
  beIN Sports 1-4).  Covers **beIN Sports 1-5, beIN Sports Max 1,
  beIN Sports Max 2, GS TV** — including the feeds no other free source
  has (5, Max 1-2, GS TV).
- Page anatomy: one day's schedule as a `<table>` of
  `NAME` / `HH:MM` cells (Turkish HTML entities decoded).  Multi-day works
  via the page's own "Sonraki Gün" form: `POST` the same page with
  `yayin=DD.MM.YYYY`; the served date is echoed in an `<h2>` heading and is
  verified against the requested date before use.
- Programme stop times are derived from the next programme's start
  (24:00 for the last slot); timestamps use the fixed `+03:00` offset.
- **Plain HTTP only** — this provider POSTs form data, so it cannot run
  under `--browser`.

```bash
# beIN Sports 1-5 + Max 1-2 + GS TV for today and tomorrow
node bin/epg-scraper.js --provider digiturkburada --date 2026-09-08 --days-forward 1
```

## Providers: sporekraniapi and sporekrani

These adapters cover the feeds no other free source carries: **tabii spor 1-8**
(match-day simulcast channels), **S Sport Plus** (D-Smart-only premium feed)
and **İdman TV** (Azerbaijan's sports channel, spelled `Idman TV` by the
source).

### Active provider: `sporekraniapi`

- Source: Spor Ekranı's plain-HTTPS v3 content API,
  `GET https://api.sporekrani.com/v3/events?day=YYYY-MM-DD` with the
  `app_id` and `api_key` query parameters. The JSON response uses a
  `{"data":[...]}` envelope.
- Credentials are never stored in the repository. Set
  `SPOREKRANI_API_APP_ID` and `SPOREKRANI_API_KEY` in the environment, or put
  them in the gitignored `./.env` for local live runs (see
  [Usage](#usage)). The scheduled workflow reads the same names from GitHub
  Secrets, and only for the `sporekraniapi` matrix job. `scrape()` also
  accepts an optional `env` (default `process.env`) so tests can inject
  credentials; per-day warnings report a failed request as `HTTP <status>`
  only, and the transport redacts sensitive query values from error messages.
- One request covers all ten curated channels for one requested day. Events
  are retained for every exact curated owner in `channels[]`, so a listed
  simulcast is emitted on each participating tabii feed.
- The source publishes **start times only**. Stops are derived from the next
  start for that channel inside the same API response; the final start ends at
  that day's midnight. The adapter deliberately never chains across days.
- `sport_name` is emitted as the category. Channel logos come from each exact
  owning channel's `icon`; pipe-joined logo garbage is rejected.
- This is a JSON API, not a renderable HTML page, so it is not browser-compatible.

```bash
# Local live run: credentials come from ./.env (gitignored) — copy the tracked
# template once and fill in the two values
cp .env.example .env

# All 10 channels for a seven-day window
node bin/epg-scraper.js --provider sporekraniapi --date 2026-09-30

# CI equivalent: the same names arrive from GitHub Secrets
export SPOREKRANI_API_APP_ID='<app id>'
export SPOREKRANI_API_KEY='<api key>'
```

### Retained benchmark baseline: `sporekrani`

The original `sporekrani` adapter remains registered for reproducible
provider-to-provider comparisons. It reads the `window.__INITIAL_STATE__` event
list from `https://www.sporekrani.com/home/channel/{slug}`. The payload has two
shapes — the older `common.events[]` with inline channel objects, and the
current `common.eventRows[]` with numeric ids resolved through
`common.eventChannels` — and the parser handles both. The current shape serves
only about two days, not the advertised ~30. It uses ten page requests for a
full guide and chains each start to the next listed event across day
boundaries. It does not curate the D-Smart Spor Smart feeds; those are sourced
by `dsmart` below.

That rolling-list policy is no longer used by daily CI: sparse event lists can
leave a programme open for days when the channel has no known broadcast. Run a
live comparison with:

```bash
node bin/epg-scraper.js \
  --provider sporekrani,sporekraniapi \
  --compare --date 2026-09-30 --out /tmp/sporekrani-benchmark
```

Verified live on 2026-09-24 (on the nine-channel lineup of the time): both
adapters returned 9 channels, the same two S Sport Plus starts, and zero
request failures; the first slot matched exactly.
For `Panathinaikos - Asvel Villeurbanne`, the SSR baseline ended at
`2026-10-09T19:30:00+03:00` (the next event nine days later), while the API
adapter ended at `2026-10-01T00:00:00+03:00`. The API adapter is therefore the
active CI and sports-merge source. A 7-day run the same day (credentials from
a local `.env`) returned 52 programmes across the nine channels it then
carried, with zero failed requests and every stop inside its own day.

## Provider: dsmart

- Source: D-Smart Go's public Erstream EPG API,
  `GET https://global-epg-prod.erstream.com/Epg/GetChannelEpgWithRange`. The
  channel page itself is a React shell with no embedded schedule.
- Channels: only **Spor Smart** (`SPORSMART.tr`, `cmsId=246003`) and
  **Spor Smart 2** (`SPORSMART2.tr`, `cmsId=246171`) are curated and scraped.
  `CATALOG_CHANNELS` in `src/providers/dsmart.js` documents the other 73 feeds
  the API carries (probe 2026-11-21) without adding them to the guide.
- The API key is fetched at runtime: each run reads `site-config` from D-Smart's
  CDN with the public bearer token baked into the site's own `main.js`, so a
  key rotation needs no code change. `DSMART_EPG_KEY` overrides the key and
  `DSMART_SITE_CONFIG_TOKEN` the bearer token; a failed config fetch is warned
  and counted as a failed request before falling back to the pinned public key.
  Neither value is a user secret — both ship to every browser.
- Each response is a bare array of programme objects; `statusCode: 300` filler
  rows are dropped, and `date` + `startHour`/`endHour` are stamped `+03:00`
  (`timezone=03` aligns the wall times with Turkey's UTC+3). The EPG feed has
  no genre field. Channel logos are fetched at runtime from D-Smart's CMS
  (`GET /v1/item/{cmsId}`, using the public `apiKey` / `serviceBaseUrl` from the
  same `site-config` response) and emitted as `<icon src>` — no logo URL is
  hardcoded; a failed lookup just drops the icon. JSON API, so it is not
  browser-compatible.
- CI passes `--keep-channels`: the two feeds are often off air, and the
  published sports guide still needs their channel ids.

```bash
node bin/epg-scraper.js --provider dsmart --keep-channels
```

## Provider: tivibu

- Source: `https://www.tivibu.com.tr/kanallar/{slug}` (Tivibu GO, Türk
  Telekom) — covers **Tivibu Spor and Tivibu Spor 1-4** (the old `tivibu.com.tr/yayin-akisi`
  path is dead; the new site moved to `/kanallar/<slug>`).
- Transport: the day-grid's date switcher is client-side, but behind it is a
  plain-HTTP JSON API (discovered via chrome-devtools): one GET of the
  channel page captures the ASP.NET antiforgery cookie, the hidden-input
  request token, the channel's code (`ch…` in the `/rv?i=2|ch…` links), and
  the channel logo (`img.channellogo`);
  a `POST /Channel/GetPrevueList` per channel-day then returns
  `mobilPrevueViewModel[]` with `{ prevueName, genre, beginTime, endTime,
  description }` — **explicit start/stop on every slot**, so no stop
  derivation is needed, and any past/future date works.
- Each programme belongs to the day it starts on: the response for a day
  also carries the previous day's cross-midnight tail (e.g. 23:30 → 01:15),
  which is dropped so programmes are never duplicated across day requests.
- The `genre` (e.g. "Spor Programı") is emitted as the category and
  `description` as `<desc>`.
- Tivibu Spor 2-4 often carry only a repeating "Tivibu Spor Tanıtım" promo
  loop (idle feeds) — those slots are emitted as-is.
- **Plain HTTP only** — this provider POSTs form data + antiforgery cookies,
  so it cannot run under `--browser`.

```bash
# All 5 channels, today
node bin/epg-scraper.js --provider tivibu --date 2026-09-08
```

## Provider: idmantv

- Source: `https://idmantv.az/az/program` — the official weekly programme of
  **İdman TV** (İdman Televiziyası, Azerbaijan's first sports channel).  The
  old `idmantv.com.tr` domain is dead; the real site is `idmantv.az`.
- Page anatomy: static server-rendered HTML (Webflow) — no JS, no API, no
  login.  Each `div.day-card` holds one day of the current Mon–Sun week:
  `<h3 class="day-title">Bazar ertəsi / 07.09.2026</h3>` followed by
  `.prog-row` entries of `<span class="prog-time">HH:MM</span>` +
  `<span class="prog-name">Title</span>` (Azerbaijani titles).
- Like beinsports, the site publishes exactly one Mon–Sun week, so any
  requested window is served from it and dates outside are skipped with a
  warning.  **One fetch** covers all seven days.  Programme stop times are
  derived from the next programme's start (24:00 for the last slot).
- The page occasionally appends a stray cross-channel note to the last
  Sunday slots (e.g. "… (canlı) Mədəniyyət TV") — emitted verbatim, as
  published.
- Offset caveat: the site's HH:MM are Baku wall times (UTC+4 year-round
  in 2026 — Azerbaijan abolished DST in 2016). The provider stamps them with
  the fixed `+04:00` offset, so emitted instants match the source times.
  A merged guide legitimately carries both `+03:00` (Turkish channels) and
  `+04:00` (İdman TV) stamps; consumers must compare instants, not strings —
  which the scraper's writer and reader already do.
- Not in the daily CI matrix: İdman TV is carried by `sporekraniapi`, so this
  provider stays available for manual runs but the published sports feed no
  longer depends on it.

```bash
# Any day inside the published week (fixture dates: 2026-09-07 .. 2026-09-13)
node bin/epg-scraper.js --provider idmantv --date 2026-09-12
```

## Provider: beinsports

- Source: `https://beinsports.com.tr/yayin-akisi/{channel}/{day}` where
  `{channel}` ∈ `beinsports`, `beinsports-2`, `beinsports-3`, `beinsports-4`
  and `{day}` is a weekday slug (`pazartesi`..`pazar`).
- Page anatomy: server-rendered Next.js with the whole guide embedded in a
  `__NEXT_DATA__` JSON script tag — `props.pageProps.activeLeagues` lists the
  channels and `props.pageProps.data.listTvGuides` holds
  `{ channel_id, event_time: "HH:MM:SS", name }` entries for the selected
  channel.
- Coverage: beIN Sports 1-4 (the site does not publish beIN Sports 5 or the
  Max feeds — those live behind Digiturk's login; see `UNSUCCESSFUL.md`).
- Like Hürriyet, the site publishes exactly one Mon–Sun week, so any
  requested window is clamped to the week containing its first date.
  Programme stop times are derived from the next programme's start
  (24:00 for the last slot).
- Icons: beIN Sports 1-4 use the larger 275×197 transparent DigiturkBurada
  badges (`CHANNEL_ICON_OVERRIDES`) over the source's 83×64 logos. Each
  override is probed once per scrape; a dead URL or the site's 1×1
  placeholder falls back to the same-site `activeLeagues[].image` icon.

```bash
# All four beIN Sports feeds, current week
node bin/epg-scraper.js --provider beinsports --date 2026-09-08
```

## Provider: mynet

- Source: `https://www.mynet.com/tv-rehberi`
  — the main page lists 87+ channels as cards.  Each channel has three
  day pages with flat `<ul>` schedules:
  - `/tv-rehberi/{slug}-yayin-akisi-bugun` — today
  - `/tv-rehberi/{slug}-yayin-akisi-yarin` — tomorrow
  - `/tv-rehberi/{slug}-yayin-akisi-sonraki-gun` — day after tomorrow
- Coverage: exactly **3 days** (today + 2 forward).  Dates outside this
  window are silently skipped.
- Page anatomy: each day page has `<li>` items with
  `<strong class="program-time">HH:MM</strong>` and
  `<p class="program-name">Name</p>`.  Programme stop times are derived
  from the next programme's start (or 24:00 for the last slot).
- Channel discovery: the main page is fetched once to extract all channel
  slugs, display names, and logos (card `<img data-original>`, falling back
  to `src`; `data:` placeholders ignored).  The `--max-channels N` flag limits how many
  channels are scraped (useful for testing or faster runs).
- The provider supports `maxChannels` in `scrape()` options.

```bash
# Scrape all 87 channels for today only
node bin/epg-scraper.js --provider mynet --date 2026-09-08

# Scrape 3-day window, limit to 10 channels
node bin/epg-scraper.js --provider mynet --date 2026-09-08 --days-forward 2 --max-channels 10

# Slow down further when scraping from a datacenter IP
node bin/epg-scraper.js --provider mynet --delay-ms 1000
```

## Provider: tvnu (Sweden)

- Source: `https://www.tv.nu/kanal/{slug}?datum=YYYY-MM-DD` — tv.nu (Schibsted)
  is Sweden's biggest TV guide.  Every channel page ships the whole day's
  schedule inside the HTML as a JSON string assignment
  (`__INITIAL_STATE__ = "…"`), so no browser/JS rendering is needed.
- Coverage: **69 channels** — the Swedish nationals (SVT 1/2, SVT 24,
  SVT Barn, Kunskapskanalen, TV3, TV4 + Film/Guld/Fakta, Kanal 5/9/10/11,
  TV6, Sjuan, TV8, TV10, TV12), nine TV4 sports feeds (Fotboll, Hockey,
  Motor, Sportkanalen, Tennis, Sport Live 1–4), the Viaplay/V Sport block
  (V Sport 1/Extra/Premium/Golf/Motor/Vinter, Fight Sports, V Sport Live 1–5,
  Viaplay Sport) plus Eurosport 1–2, the Nordic pay-TV feeds
  (SkyShowtime 1-2, SF Kanalen, TLC, Animal Planet, BBC Nordic, BBC Earth,
  Discovery Channel/Science,
  Investigation Discovery, H2, History, National Geographic, Nat Geo Wild,
  Paramount Network, Trace Urban) and the kids/music channels (Cartoon
  Network, Cartoonito, Disney Channel, Nickelodeon, Nick Jr., Nicktoons,
  MTV, MTV Live, MTV 00s, MTV Hits).
- Both `startTime` and `endTime` are published as **absolute epoch
  milliseconds**, so stops are never guessed from the next slot.
- Day pages run **06:00 → 06:00 local**, so the provider fetches the day
  before the window too and buckets every slot by the date it starts on.
  This includes available small-hours slots, but does not guarantee complete
  coverage: tv.nu prunes already-aired slots from the current day, and the
  lookback cannot recover data removed upstream. A later scrape may therefore
  contain fewer of today's programmes, not a more complete day.
- Timestamps carry the **Stockholm offset in force at that instant**
  (`+01:00` winter, `+02:00` summer) because Sweden observes DST; the
  instants are absolute either way.  Swedish titles are emitted as
  `<title lang="sv">`, with the first genre as `<category lang="sv">` and
  the description as `<desc lang="sv">`.
- Channel logos are each page's own `themedLogo` image, preferring the `dark` variant (light-on-transparent artwork for dark UIs) and falling back to `light`.
- Channel ids keep their source-tagged Swedish spelling, e.g.
  `[SVT1HD].SVT1.HD.se`; a channel with no tagged id uses a generic `.se` slug
  (e.g. `SVT.BARN.se`). Swedish ids are exempt from the Turkish folding rule.
- The provider supports `maxChannels` in `scrape()` options.

```bash
# Today's Swedish guide (default window: today, Stockholm time)
node bin/epg-scraper.js --provider tvnu

# A week, output epg_tvnu_SE.xml.gz
node bin/epg-scraper.js --provider tvnu --days-forward 6

# Quick smoke run: 3 channels for one day
node bin/epg-scraper.js --provider tvnu --days-forward 0 --max-channels 3
```

Because one request is made per channel **and day** (plus one extra day for
the small hours), a 7-day run of all 69 channels is 552 fetches — raise
`--delay-ms` if you run it often.

Not available from tv.nu (verified 2026-09-17 — no such channel page,
HTTP 404): TV4 Nyheterna, Dagens Industri TV, Barnmusik, Disney Junior,
Discovery World, Food Network and BBC First (see `UNSUCCESSFUL.md`).

### Matching tvnu's ids to your playlist

A playlist usually carries several quality variants per channel (FHD/HD/SD)
and its own `tvg-id` values.  The guide collapses those variants onto one
canonical id per feed; where your `tvg-id`s differ, remap them with an alias
map — the key is the id the scraper emits, the value the id your player
expects:

```json
{
  "[SVT1HD].SVT1.HD.se": "SVT1.se",
  "[TV3HD].TV3.HD.se": "TV3.se"
}
```

```bash
# A merge run applies the alias map (and keeps the _SE country/language)
node bin/epg-scraper.js --provider tvnu --alias-map aliases.tvnu.json --merge --out epg_tvnu_SE.xml.gz
```


### Sports guide from the sports providers
```bash
# One guide with all 36 scrapeable sports channels
node bin/epg-scraper.js --provider tvplus,beinsports,digiturkburada,sporekraniapi,dsmart,tivibu --merge --sports-only --out epg_sports_merged_TR.xml.gz
```

`--sports-only` keeps each provider's sports subset, so TV+'s general-interest
channels stay in their own guide and do not widen this one (`npm run
merge:sports` is the same run, offline).

`tvplus` wins conflicts; `beinsports` fills beIN Sports 1-4;
`digiturkburada` adds beIN Sports 1-5, Max 1-2 and GS TV (5 / Max / GS TV
exist nowhere else); `sporekraniapi` adds
tabii spor 1-8, S Sport Plus and İdman TV; `dsmart` adds D-Smart's Spor Smart 1-2 from
D-Smart Go's public Erstream EPG API; `tivibu` adds Tivibu Spor and Tivibu Spor 1-4.
(The workflow publishes this same file as `epg_sports_merged_TR.xml.gz`.)

## Scheduled scrapes (GitHub Actions)

`.github/workflows/epg-scraper.yml` builds its matrix and sports-merge inputs
from `src/provider-catalog.js`, then runs the configured providers every day
at 00:30 UTC (03:30 TRT) and publishes XMLTV guides as assets on a rolling
`latest` GitHub Release. `sporekraniapi` supersedes the rolling SSR Spor
Ekranı adapter because its day-scoped responses bound the final event at
midnight, and `beinsports` stays in the matrix for beIN Sports 1–4's live match
times while DigiturkBurada contributes only the feeds it does not serve.
The API job requires the `SPOREKRANI_API_APP_ID` and `SPOREKRANI_API_KEY`
GitHub Secrets.
Mynet runs with an explicit `--delay-ms 500` because a full run is ~260
page fetches; tvnu uses `--days-forward 2 --delay-ms 400`: 69 channels ×
(3 requested days + 1 lookback day) = 276 requests before retries.
The sports-merge and trt-merge jobs reuse per-provider artifacts via offline merge
(`--merge --from`), rather than performing a second scrape for merging; each
job checks which artifacts survived, warns about the missing ones, and passes the
rest to the CLI in `COMMAND_PROFILES` precedence order.
Transport retries and whole-provider retry attempts can still repeat requests.
Outputs are gitignored, so nothing is
committed — and if a day's scrape fails, the previous release stays live.

Resilience: each provider scrape is retried (3 attempts with backoff, plus
hardened `--retries 4 --timeout-ms 30000` transport flags), one provider
failing never blocks the others (`fail-fast: false`, `if-no-files-found:
warn`), and the merge/publish jobs run with `if: !cancelled()` so they
merge and publish whatever guides survived — guides are validated
(size, gzip integrity, `<tv>` root) before they can overwrite the release,
and a run with zero valid guides leaves the previous release untouched.

### Failure alerts (ntfy)

Both workflows define a `notify` job that stays silent on a green run and on
a manually aborted one. It POSTs one message per failed run to an ntfy topic
at priority `high` (4), tagged `warning,rotating_light`, with a `Click`
header that deep-links straight to the failed run, and lists which jobs failed
or were skipped. Subscribe in the ntfy app or web UI to the topic named in the
`NTFY_TOPIC` secret.

> The `epg-scraper` workflow's `notify` job is currently **disabled** (`if:
> false`), so the guide scrape sends no alerts. Restore its `if: ${{
> !cancelled() }}` guard to re-enable them; the `m3u-scraper` job below is
> unaffected.

The `m3u-scraper` workflow gates that job with
`if: ${{ !cancelled() && failure() }}`. The guide scrape cannot: a failed
provider runs under job-level `continue-on-error`, which reports the job to
`needs` — and therefore to `failure()` — as successful, so a `failure()`-gated
`notify` stays skipped in exactly the case the alert exists for (run
41401157580: a `scrape` leg failed, `notify` skipped). Its `notify` job
therefore starts on `if: ${{ !cancelled() }}` and alerts only when a
`scrape-failed-<provider>` marker artifact exists or another stage reports a
non-success result; with neither, it exits without sending anything.

A single provider failing does **not** turn the run red: the `scrape` matrix
job uses `continue-on-error: true`, so the run stays green and the
merge/publish jobs still ship every guide that survived. The failed leg is
still recorded in the run's job list, and it uploads a
`scrape-failed-<provider>` marker artifact, so `notify` fires and the ntfy
message names the provider that failed. Previously published assets stay live
for any provider that failed today.

Two deliberate choices:

- **Priority `high`, not `urgent`.** A flapping source needs attention today,
  but the run still publishes every guide that survived and the previously
  published assets stay live for the rest — that is not a 3 a.m. emergency.
  `urgent` (5) is reserved for real outages.
- **The topic is a secret, not a literal.** On ntfy.sh the topic *name* is the
  read credential — anyone who knows it can subscribe — so it lives in the
  `NTFY_TOPIC` repository secret, never in the workflow. The step echoes the
  server but never the topic, and passes it as a variable so it cannot leak
  into `ps` or a shell trace. A missing secret fails the step with an explicit
  `::error::` instead of silently posting to a guessed topic.

Setup: Settings → Secrets and variables → Actions → add `NTFY_TOPIC` with your
topic name. Edit `NTFY_SERVER` in the workflow to point at your own host if you
self-host instead of ntfy.sh. The alert step is intentionally *not*
failure-tolerant: if ntfy is unreachable the `notify` job goes red, because a
silently dead notification path is worse than one extra red job on a run that
is already red.

`.github/workflows/m3u-scraper.yml` is the playlist counterpart: it builds the
merged IPTV playlist from the committed `m3u.config.json` daily at 06:20 UTC
(5 hours 50 minutes after the guide scrape's 00:30 UTC schedule),
drops streams that fail the config's liveness probe, and publishes the result to
the **same** rolling `latest` release, so both playlist forms are stable URLs
beside the guides:

```
https://github.com/OWNER/REPO/releases/latest/download/playlist.m3u
https://github.com/OWNER/REPO/releases/latest/download/playlist_v2.m3u
```

It runs on its own schedule and concurrency group, and only (re)places those two
assets (`omitNameDuringUpdate`/`omitBodyDuringUpdate` keep the release metadata;
`replacesArtifacts` deletes same-name assets only), leaving the guide workflow's
release name, notes and `epg_*.xml.gz` assets untouched. Both playlists are
validated (`#EXTM3U` header, at least one `#EXTINF`, and equal entry counts)
before they can replace the assets, and a build that fails all three attempts
leaves yesterday's playlists live. The playlists are gitignored build outputs, so
to review a change, regenerate them locally with
`node bin/epg-scraper.js --m3u m3u.config.json --m3u-out playlist.m3u
--m3u-report m3u-report.json` (this writes both `playlist.m3u` and
`playlist_v2.m3u`). Both workflows are also dispatchable by hand from the
Actions tab.

### Using the guide in an IPTV app

Paste one of these stable URLs into your app's XMLTV/EPG source field
(replace `OWNER/REPO` with this repository's path; the URLs start working
after the first successful workflow run, which you can trigger manually via
"Run workflow"):

```
https://github.com/OWNER/REPO/releases/latest/download/epg_hurriyet_TR.xml.gz
https://github.com/OWNER/REPO/releases/latest/download/epg_mynet_TR.xml.gz
https://github.com/OWNER/REPO/releases/latest/download/epg_tvnu_SE.xml.gz
```

The playlist workflow publishes both playlist forms to the same release, so use
one of these URLs in an IPTV player's M3U/playlist field:

```
https://github.com/OWNER/REPO/releases/latest/download/playlist.m3u
https://github.com/OWNER/REPO/releases/latest/download/playlist_v2.m3u
```

`playlist.m3u` sends the curated channels through the homeproxy (reachable only
on the home network); `playlist_v2.m3u` is the direct form that works anywhere.

The repository must be **public** — release assets on private repos require
authentication, which IPTV apps can't do. Workflow run artifacts (the run's
"Artifacts" section) are *not* usable here: they need a GitHub login and
expire after 7 days.

## Output shape

Turkish channel ids follow this project's format (ASCII, folded, no
separators, `.tr`); everything else is standard XMLTV:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<tv generator-info-name="epg-scraper (hurriyet)" generator-info-url="none">
  <channel id="KANALD.tr">
    <display-name lang="tr">KANAL D</display-name>
    <icon src="https://.../94.png" />
    <url>https://www.hurriyet.com.tr/tv-rehberi/yayin-akisi/94/1/kanal-d/</url>
  </channel>
  <programme start="20260907150000 +0300" stop="20260907170000 +0300" channel="KANALD.tr">
    <title lang="tr">Program Adı</title>
    <category lang="tr">Dizi</category>
  </programme>
</tv>
```

Programmes are sorted by channel (codepoint order), then start instant;
equal instants are ordered by their ISO strings for deterministic output.
The writer keeps the first occurrence per `(channel, start, stop)`, even if
titles differ, and throws rather than write a channel id that is not in
canonical form. Turkish providers stamp one `+0300` offset. Exceptions: the Swedish tvnu
guide, whose timestamps carry the Stockholm offset in force at each instant
(`+0100` winter / `+0200` summer) and whose titles carry `lang="sv"`; and
İdman TV, stamped `+0400` (Baku, no DST) — a merged guide may carry
`+0300` and `+0400` side by side.

## Tests

`npm test` (vitest, node environment). All network-dependent behavior is
tested against **fixtures** captured from the real pages (`test/fixtures/`)
and stubbed `fetchImpl` — never against live sites. The live scrape is a
manual step (`npm run scrape`).

Browser tests mock `playwright` via `vi.mock()` — no real browser is
launched during `npm test`.

Channel ids are curated in this repository — there is no upstream id list to
track, and no network access in the suite. `test/channel-id.test.mjs` is the
contract: the folding rule and its idempotence, the Swedish passthrough, the
guide-result seam that folds ids and rewrites programme references, the
writer's refusal to write a non-canonical id, and — over every curated id in
`src/provider-catalog.js` — that each one is canonical and that no two of them
fold onto the same string. Adding a provider or renaming a channel therefore
means editing that provider's `CHANNEL_ID_MAP` and letting the suite prove the
result is still well-formed.

## Layout

```
bin/epg-scraper.js      CLI
src/browser.js          Playwright browser fetcher (optional)
src/compare.js          http-vs-browser / provider-vs-provider comparison
src/merge.js            multi-provider merge for --merge
src/aliases.js          optional channel-id alias map (--alias-map)
src/http.js             fetch helper (UA, timeout, retries)
src/entities.js         HTML entity decoder
src/slug.js             channel-id format: foldChannelId/isCanonicalChannelId + generic slug
src/model.js            guide-result normalization + strict writer validation
src/time.js             wall-clock, guide-instant, and XMLTV timestamp semantics
src/registry.js         provider registry + date-range helper
src/provider-catalog.js authored provider, CI, and sports inventory + curated ids
src/xmltv.js            XMLTV writer + reader (plain + gzip; parseXmltv powers --merge --from)
src/cli.js              CLI implementation (testable)
src/m3u/                standalone --m3u playlist builder (parser, identity, writer, catalog)
m3u.config.json         playlist config the m3u-scraper workflow builds from
src/providers/    provider adapters (hurriyet, trt, mynet, tvplus, beinsports, digiturkburada, sporekrani, sporekraniapi, tivibu, idmantv, tvnu)
scripts/dev-tools.js    lifecycle manager for browser + server
scripts/provider-inventory.js  print provider/CI/sports inventory projections
scripts/scraper-server.js  static file server for EPG output
test/                   vitest suites + fixtures
```
