# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The
package is private and never published; releases are version bumps plus tags.

## [1.0.0] — unreleased

Channel ids change in every guide in this release, so a consumer keyed on an old
id needs updating. Swedish (`tvnu`) ids are unchanged.

### Added

- **Curated feeds in the `--m3u` playlist.** Six channels — TRT 1, TV8, A Spor,
  ATV, 24 TV and Kanal D — now ship an authored feed list
  (`src/m3u/curated.js`) with ordered fallback rungs. A rung is a synthetic
  entry (`sourceId: "curated"`) injected before selection, so it outranks every
  fetched copy of its channel; all rungs of a channel keep one `tvg-id` and stay
  contiguous, best rung first. A `Yedek*` backup never inherits its parent's
  headers.
- **Two playlist files per `--m3u` run.** `playlist.m3u` now sends curated
  entries through the homeproxy (`http://10.0.0.3:8081/<scheme>/<host>/<path>?<query>&__h_X-LHD-Agent=...&__h_User-Agent=...`):
  the same two header values as the direct form, percent-encoded once so the
  router does one standard decode, sets them upstream, and passes the original
  query through; child and segment URLs inherit them. `playlist_v2.m3u` is the
  previous direct form, byte for byte. One fetch, one probe, two writes.
- **Per-entry request headers on those entries.** Two `#EXTVLCOPT` lines
  (`http-header=X-LHD-Agent: …` then `http-header=User-Agent: …`). The
  `X-LHD-Agent` JSON is emitted byte-identically: `#EXTVLCOPT` bodies now go
  through `sanitizeRawLine()`, which keeps quotes and removes only CR/LF. The
  liveness probe sends the entry's headers, with a fresh `X-Session-ID` UUID per
  rung that is never written to the playlist.

### Changed

- **M3U liveness rejects dead test-pattern streams.** The probe now parses a
  master playlist's ladder and drops an entry whose video variants are all
  static placeholders — under 0.2 bit/pixel/s, which catches the 24 TV feed
  (1280x720 at 4 fps, 70 kbps) at depth 1. Frame rate alone is not used: ATV
  streams real live content at 4 fps with a normal bitrate. At `depth: 2` it
  follows a master to its best variant and the media playlist to its newest
  segment, rejects empty bodies, HTML/JSON error pages, images and nested
  playlists (`not-media`/`empty-segment`), rejects a playlist with no segments
  (`no-segments`), and reads a segment's H.264 SPS/bitrate so an
  ultra-low-bitrate test card fails as `test-pattern` without master metadata.
  A newest-segment `404` falls back to up to two older segments, a failed
  master variant falls back to the next live variant, and the probe retries
  `404` like a transient failure (the shared CDN can briefly 404 a
  just-published manifest or segment). The committed `m3u.config.json` runs
  depth 2 with `retries: 3`.
- **Daily EPG publishing.** The scheduled provider scrape now also runs on
  Sundays, refreshing the rolling `latest` release every day at 00:30 UTC.
- **BREAKING — Turkish channel ids are now this project's own format.** Uppercase
  ASCII, every Turkish diacritic folded to its Latin letter, no separators:
  `TRT.ÇOCUK.tr` → `TRTCOCUK.tr`, `beIN.SPORTS.1.tr` → `BEINSPORTS1.tr`,
  `KANAL.D.tr` → `KANALD.tr`. Only the `.tr` suffix carries a dot.
  `foldChannelId()` upper-cases, so an id arriving from a third-party guide lands
  on the same spelling as a curated one.
- **Casing never decides channel identity.** `channelIdMatchKey()` in
  `src/slug.js` is what the alias map, `--compare` and `--merge` match ids
  through, so `KANALD.tr` and `kanald.tr` are one channel: a merge unions them
  once, keeps the spelling of the provider that introduced it and rewrites the
  other side's programmes onto it, and a compare reports one shared channel
  rather than an only-a plus an only-b. `--alias-map` keys match
  case-insensitively, and curated ids stay all-caps (`SSPORT1.tr`,
  `SSPORT2.tr`) instead of following a playlist's mixed case.
- Six ids drop a redundant `HD` qualifier, and channel display names drop it
  too: `ANEWSHD.tr` → `ANEWS.tr`, `TRTAVAZHD.tr` → `TRTAVAZ.tr`,
  `TRTWORLDHD.tr` → `TRTWORLD.tr`, `SINEMATVHD.tr` → `SINEMATV.tr`,
  `DAVINCILEARNINGHD.tr` → `DAVINCILEARNING.tr`, `beINSPORTSHABERHD.tr` →
  `BEINSPORTSHABER.tr`, in every guide that carries them (hurriyet, mynet, trt,
  tvplus). HD is a delivery variant, not the channel's identity — the rule that
  already produced `EUROSPORT1.tr` and `NICKELODEON.tr`. Providers normalize the
  label where they build their result (`A NEWS HD` → `A NEWS`,
  `stripQualityQualifier()` in `src/providers/shared.js`), so name and id agree;
  the guide-result seam stores the name it is handed.
- Three ids that had drifted from their channel's current name now follow it, so
  a viewer joining the guide and the playlist by id finds one channel: `FOX.tr` →
  `NOWTV.tr` (the FOX rebrand, spelled `NOW` by every source but mynet),
  `SSport.tr`/`SSport2.tr` → `SSPORT1.tr`/`SSPORT2.tr`, and
  `EUROSPORT1HD.tr`/`EUROSPORT2TRHD.tr` → `EUROSPORT1.tr`/`EUROSPORT2.tr`. The
  playlist catalog's dead `FOX` entry goes with it — no source publishes a `FOX`
  row any more.
- mynet curates four channels it served only through the generic slug, so their
  ids change: `MNKAGO.tr` → `MINIKAGO.tr`, `NICKELODEONSD.tr` →
  `NICKELODEON.tr` (dropping the `SD` qualifier, like every other qualifier).
  `BABYTV.tr` and `DISCOVERYCHANNEL.tr` are unchanged, and now curated rather
  than accidental.
- **The shipped alias map is gone; the providers agree by curation.** mynet pins
  `FB TV` to `FENERBAHCETV.tr` (tvplus's id) and `TV2` to `TEVE2.tr` (hurriyet's,
  for a pair publishing byte-identical schedules), so no merge needs id
  reconciliation and `aliases.mynet-sports.json` is deleted — one of its two
  entries pointed at an id no guide ever published, which renamed a channel in
  the mynet+sports merge instead of reconciling it. `--alias-map` remains the
  tool for reconciling a third-party guide; no shipped guide uses it.
- **TV+ curates 76 channels instead of 16.** A live `ChannelList` probe (172
  channels, 155 with programme data, 17 movie-collection VOD rails) was compared
  slot-by-slot against the hürriyet guide: 26 shared channels, titles agreeing
  89–100% on 24 of them, the residual being the overnight carry-over tvplus
  returns and hürriyet leaves as a repeats block. TV+ is trusted as a guide, so
  the table keeps every channel it serves that hürriyet or mynet also curates —
  the provider now stands alone for that lineup — plus Viasat History, which
  closes the playlist catalog's `HISTORY.tr` gap, and `TRTEBA.tr`, which only
  this platform carries. Each id is one another provider already publishes
  (`NOWTV.tr`, `FENERBAHCETV.tr`, `SOZCUTV.tr`, `TABIISPOR.tr`, …), never a new
  spelling. Five rows exist only because the platform spells a channel
  differently from our guides (`24 HD` for `24TV.tr`, `NICKELODEON` for mynet's
  `NICKELODEON SD`); a coverage fixture pins the table to every channel another
  published guide serves, so a table edit cannot silently drop one again.
- The sports coverage count drops from 38 to **33** distinct sports feeds: the
  old figure counted TV+'s ATV, TRT 1, TV8, TV8,5 and A2 as sports, which they
  never were. Those channels stay in TV+'s own guide.
- The playlist catalog's no-guide list drops from eleven channels to seven: Baby
  TV, Discovery Channel, Minika Go and Nickelodeon are all served by mynet
  (`minika.go.tr`, `nickelodeon.tr` once curated). They were found by comparing
  provider channel lists by name rather than by id, because three of them reach
  the guide through the generic-slug fallback and one is spelled with a Turkish
  dotted capital.
- Playlist (`--m3u`) `tvg-id`s are unchanged (`trt1.tr`, `cnnturk.tr`, …); the
  playlist namespace stays separate from the guide ids.
- **beinsports** channel icons prefer the larger 275×197 transparent
  DigiturkBurada badges for beIN Sports 1-4 over the 83×64 same-site logos.
  The URLs are hardcoded in `CHANNEL_ICON_OVERRIDES` but probed once per
  scrape on the polite transport: a dead asset, a non-image answer, or the
  site's 70-byte 1×1 placeholder keeps the icon parsed from
  `activeLeagues[].image`, so a third-party asset can never break a guide.
  Browser mode exposes no response headers, so it keeps the same-site icon.
- **Spor Ekranı channel icons prefer high-resolution broadcaster assets** over
  the small `img.sporekrani.com` artwork: tabii Spor 1–8 use 384×384 PNGs
  (~60 KB) derived from tabii's 1500×1500 official logos (the only size tabii
  publishes) and re-hosted on `pomf2.lain.la`, S Sport Plus its 1024×1024
  mark, and İdman TV its 1466×585 brand asset. Both `sporekrani` and
  `sporekraniapi` probe each URL once per scrape through the polite transport
  and keep the source icon when an asset is dead; the probe is now shared with
  `beinsports` in `src/providers/icons.js`.
- tvplus's default politeness delay is 500 ms (was 400): it is one
  `PlayBillList` request per curated channel per day.
- `idmantv` leaves the daily CI matrix: `sporekraniapi` now carries İdman TV
  (`IDMANTV.tr`) from the Spor Ekranı API, so the sports merge keeps the channel
  without a separate scrape.  The `idmantv` provider stays registered for manual
  runs.

### Added

- New `dsmart` provider for D-Smart Go's public Erstream EPG API, carrying
  D-Smart's **Spor Smart** (`SPORSMART.tr`, ch. 77, `cmsId=246003`) and
  **Spor Smart 2** (`SPORSMART2.tr`, ch. 82, `cmsId=246171`) — the daily sports
  guide now sources them here instead of `sporekraniapi`. Each run reads the
  current API key from the site's `site-config` response, so a rotation needs
  no code change (a failed config fetch is warned and counted, then falls back
  to the pinned public key). The same config supplies the public CMS settings
  used to fetch each channel's `Logo` image at runtime, so the guide carries
  D-Smart's real `<icon>` URLs (no hardcoded logo URLs; a failed lookup only
  drops the icon).
  The provider documents all 75 channels the API carries but scrapes only those
  two. Live-verified with `--keep-channels` (including a `--days-forward 2`
  run): 2 channels, 0 failed requests, 68 programmes over the 3-day window.
  Total sports coverage stays at 36 channels.
- `--sports-only` (`--merge` only) keeps each provider's curated sports subset,
  so a sports-profile provider that also curates general-interest channels
  cannot widen a sports feed. `npm run merge:sports` and the CI sports merge job
  both carry it.
- `--keep-channels` writes a guide's channel list (and each channel's `<icon>`)
  even when the run found no programmes, instead of refusing it as empty. It is
  for a consumer that matches logos by channel id (an IPTV app) and still wants
  them on a day when every curated feed is off the air. Only a guide with no
  channels at all is refused now; `sporekraniapi`'s daily CI scrape carries the
  flag, and the CI sports merge carries it too, so the published feeds keep the
  tabii spor logos on a quiet day.
- `foldChannelId()` and `isCanonicalChannelId()` in `src/slug.js`, plus the one
  folding seam in `createGuideResult()`, so provider ids, alias targets and
  `programme.channel` references always agree.
- `channelIdMatchKey()` in `src/slug.js`: the case-insensitive key aliases,
  compare and merge match ids through.
- The writer refuses a non-canonical channel id instead of emitting it.
- `test/channel-id.test.mjs`: the folding rule and its idempotence, the Swedish
  passthrough, the seam and the writer's refusal, plus a catalog-wide check that
  every curated id is canonical and that no two fold onto the same match key.

### Removed

- The epgshare01 reference snapshots and their machinery
  (`test/reference.test.mjs`, `test/fixtures/epgshare01/`,
  `scripts/update-reference-ids.js`, `npm run update:reference`,
  `REFERENCE_SNAPSHOTS`, and each catalog entry's `referenceCountry`). Channel
  ids are curated in the provider maps and guarded by the format tests instead,
  which also drops the suite's weekly network re-download.

### Fixed

- **beinsports** published every slot from a day page whose `event_date`
  disagreed with the requested date, stamping it with the requested date. Such
  pages are now skipped (with a warning), matching trt and digiturkburada.
- **Hürriyet** turned a malformed `10:00 - 10:00` row into a 24-hour programme
  that swallowed the following slots; zero-duration rows are now dropped.
- **Security — transport errors no longer leak secret-bearing URLs.** A browser
  navigation error quotes the full target (including `api_key`/`app_id` query
  values); the message now passes through `redactUrl()` before it can reach a
  log line.
- **Security — M3U stream URLs with embedded CR/LF can no longer forge
  `#EXTINF` lines** in the generated playlist. WHATWG `new URL()` strips those
  characters, so strict validation alone could not catch it.
- **M3U liveness `depth: 2`** used the manifest check on the first media
  segment, so a valid 200 `.ts` segment was reported dead and the whole channel
  was dropped. It now checks reachability only and reads just the body head.
- **M3U glob patterns with several `*` wildcards** no longer backtrack
  catastrophically (12 stars took ~5s on a 31-character name). Matching is now a
  linear, anchored subsequence scan.
- `keepAttributes` is functional again in the M3U pipeline: source attributes
  survive collection and the writer can emit custom keys. With dedupe off,
  `applyMaxCopies` now ranks copies before slicing so the highest-weight feed
  survives.
- A guide read from an uppercase `.XML.GZ` file no longer silently skips
  `--sports-only` filtering; the provider-id detection is case-insensitive.
- Unknown HTML entities named after `Object.prototype` properties
  (`&constructor;`, `&toString;`, …) no longer decode into scraped titles.
- `wallToInstant()` now emits canonical `±HH:MM` offsets, so a source passing
  `+0300` no longer has every programme dropped at the guide-result seam.
- The XMLTV reader no longer reads `data-src`/`data-lang` as `src`/`lang`, and
  resolves programmes whose channel id differs only in case. An empty Swedish
  id (`.se`) is now refused.
- `--timeout-ms` is bounded to the timer's range, failed-response bodies are
  cancelled instead of pinning sockets, and playlist-mode write failures are
  reported as clean `error:` lines rather than raw stack traces.
- A long-running beinsports scrape can no longer publish stale CDN/week-rollover
  pages under the wrong date; tvnu fetches a predecessor for every requested
  date (non-contiguous windows); mynet warns about requested dates outside its
  three-day window.
  the events payload only names a logo for a channel that actually has an
  event, so tabii spor 1-5, 7 and 8 shipped without one whenever they were off
  the air. The adapter now backfills logos from Spor Ekranı's channel
  directory, and the one channel that directory does not list (tabii spor 8)
  falls back to its pinned broadcaster logo.
- A programme naming a channel in a pre-fold spelling now resolves to the
  emitted id instead of being dropped as `unknown-channel`.
- The playlist catalog's `History` pattern never matched anything: every source
  spells the channel `Viasat History`, which is why tvplus serving it closed the
  gap and the pattern did not. The pattern is `Viasat History`, so the channel
  reaches playlists.
- `channelIdFromName` dropped every Turkish diacritic instead of folding it, so
  an unmapped channel shipped a letter short — `DİYANET TV` as `DYANETTV.tr`,
  `SÖZCÜ TV` as `SZCTV.tr`. Folding first makes the fallback agree with
  `foldChannelId`.
