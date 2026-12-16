# EPG Scraping

The project turns heterogeneous television-guide sources into reusable XMLTV guides while preserving source identity, timing, and programme precedence.

## Language

**Provider Adapter**:
A source-specific guide producer that owns one television guide site's channel lineup, schedule interpretation, and transport protocol.
_Avoid_: Scraper implementation, source connector

**Guide**:
A normalized collection of channels and programme slots suitable for comparison, merge, reuse, or XMLTV output.
_Avoid_: Result object, XML string

**Programme Slot**:
One time-bounded listing on a channel, carrying a title and optional subtitle, description, category, or image.
_Avoid_: Programme record, event

**Channel Identity**:
The stable XMLTV channel id used to recognize the same television feed across provider names and guide sources. Turkish ids are uppercase ASCII (`TRTCOCUK.tr`, no separators, only the `.tr` suffix carries a dot); Swedish ids keep their source-tagged spelling. It names the channel's *current* name and carries no qualifier that is not the channel's own (no `HD`, no legacy brand), so a rebrand is a rename and the identity survives a spelling change on any one source.
_Avoid_: Channel name, slug, source slug

**Channel Match Key**:
The case-insensitive form of a channel identity, used wherever ids from more than one origin are joined (the alias map, `--compare`, `--merge`). Casing decides how an id is written, never which channel it is, so `KANALD.tr` and `kanald.tr` are one channel and a merge keeps whichever spelling arrived first.
_Avoid_: Normalized id, folded id

**Guide Window**:
The ordered set of calendar dates a provider run is expected to cover.
_Avoid_: Date range, scrape period

**Source Wall Time**:
The date and clock time displayed by a provider before it is attached to the guide's correct UTC offset.
_Avoid_: Programme start, UTC instant

**Programme Instant**:
The absolute point in time identified by a programme slot's offset-bearing start or stop timestamp.
_Avoid_: Wall timestamp, XMLTV text

**Merge Precedence**:
The provider or input-file order that decides which value wins when merged guides disagree about a channel or programme slot.
_Avoid_: Source priority, winner order

**Guide Language**:
The language tag applied to a guide's human-readable channel and programme text.
_Avoid_: Locale setting, country code

**Provider Inventory**:
The authoritative lineup of provider registrations, scheduled jobs, curated channel identities, and guide merge profiles.
_Avoid_: Provider list, CI matrix

## Playlist language (`--m3u`)

**Playlist Entry**:
One `#EXTINF` line plus its stream URL as published by an M3U source. An entry
is *not* a channel: the same channel is usually published by several sources and
under several decorated names.
_Avoid_: Channel, programme

**Channel Group**:
The set of playlist entries recognized as one channel, formed by union-find
over the union of their normalized attribute keys (`tvg-id`, `tvg-name`, the
resolution-stripped display name, the quality-stripped display name).
_Avoid_: Playlist entry, dedupe group

**Feed Identity**:
The normalized stream URL that decides whether two entries in one channel group
are the *same* feed (and must therefore collapse) or genuinely different
alternates (and must therefore be renamed).
_Avoid_: URL, channel id

**Naming Style**:
The rule that gives a channel's first copy its base name and its further copies
distinguishable suffixes — `numbered` (`ATV B2`), `backup` (`ATV Backup`,
default), `source`, `keep-first`, `fail`.
_Avoid_: Suffix scheme, rename policy

**Edition**:
A distinct channel that shares a base name with another (`ATV Alanya` vs `ATV`,
`TRT 4K` vs `TRT 1`). Editions are never folded into their base channel and
never pulled in by a base-channel request.
_Avoid_: Variant, regional copy

**Rung**:
One stream URL of a curated feed, in preference order: rung 1 is the preferred
feed, the rest are fallbacks. Every rung of a channel shares its `tvg-id` and
`tvg-name`; a rung never points at another rung's URL.
_Avoid_: Backup URL, variant

**Entry Header**:
A static request header a playlist entry carries (the app's gate header and its
`User-Agent`) as an `#EXTVLCOPT` line, and which the liveness probe sends again.
The per-playback `X-Session-ID` is *not* an entry header: it is generated per
rung at probe time and never written to the playlist.
_Avoid_: HTTP header, cookie

**Router URL**:
The homeproxy form of a curated rung's URL: the router base, the upstream
scheme/host/path, the original query, then the entry headers as `__h_<name>`
query values, each percent-encoded exactly once. It is written only to
`playlist.m3u`; `playlist_v2.m3u` keeps the upstream URL and its `#EXTVLCOPT`
headers. _Avoid_: Proxy URL, rewritten URL, gateway link

**Test-Pattern Stream**:
A live-looking HLS stream whose video is a still test card (colour bars) or
slideshow — the 24 TV placeholder is 1280x720 at 4 fps and 70 kbps. Its
manifest ladder or its segment's H.264 SPS/bitrate marks it `test-pattern`, so
the liveness probe drops it like any other dead entry. Low frame rate alone is
not enough: ATV streams real content at 4 fps with a normal bitrate.
_Avoid_: Blank screen, placeholder image
