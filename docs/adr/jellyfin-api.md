# Jellyfin-compatible playback API

## Decision

Lumen answers a read-only, video-only subset of the Jellyfin 12.4 API at `/jellyfin`, so viewers can use Jellyfin's native apps (Findroid, Swiftfin, Jellyfin for Android TV; Infuse best effort) with a Lumen server.

The [Jellyfin router](../../apps/server/src/jelly_router.blood) and its sibling `jelly_*.blood` files own the external API, catalog mapping, playback decisions and reporting. Keeping that protocol in the server lets the Lumen clients evolve independently. It uses Lumen's existing tables and shares authentication, admission limits, media access checks, conversion slots and subtitle extraction. The [HTTP dispatcher](../../apps/server/src/main.blood) normalizes these requests before rate limiting so alternate spellings have the same limits.

**Access tokens instead of playback grants.** A Jellyfin app signs in as an ordinary Lumen device named `<Device> (Jellyfin)`, and its media URLs carry `api_key` and `PlaySessionId`. Apps keep `PlaybackInfo` URLs through long pauses and cannot renew a one-hour grant, so every media request re-authenticates the token and re-checks library access instead. Revoking the device or the account, or removing library access, takes effect on the next request. The token is read from the `MediaBrowser`/`Emby` authorization headers, `X-Emby-Token`, `X-MediaBrowser-Token` or `api_key`; never from the web app's cookie, so another site cannot borrow a browser sign-in.

**One device per app installation and account.** The device ID is a name-based UUID of the app's `DeviceId` and the username, the same shape the desktop uses. Several viewers can then share one television, and revoking one leaves the others signed in.

**Artwork answers without credentials.** Jellyfin apps load images without a token, and some (Fladder) without the image's tag, so an item's artwork is served to anyone who names the item. Item IDs are random UUIDs that only listings to viewers with access reveal, so they cannot be guessed, but anyone a viewer shares an image link with can open it. A `tag` that matches the image's content hash lets the response be cached permanently.

**Version claim.** The server reports Jellyfin `12.4.0`, the release current apps are built against. It also accepts the 10.9+ routes, the older `/Users/{userId}/…` forms, and `/Videos/ActiveEncodings`, which 12 removed but older apps still call, all matched without regard to case. The [compatibility tests](../../tests/e2e/jellyfin.blood) check responses against a subset of the 12.4.0 OpenAPI document covering Lumen's routes.

**Playback.** The [playback decision](../../apps/server/src/jelly_playback.blood) plays the file directly when it fits the app's direct-play profiles, its codec conditions and the stricter of the request's and the profile's bitrate cap. Otherwise it offers Lumen's adaptive HLS ladder under that cap. Apps also condition direct play on the video's profile, level, bit depth and dynamic range, which the catalog does not record. The [profile probe](../../apps/server/src/jelly_profile.blood) reads them with ffprobe when a file is first played and keeps them for those exact bytes; the response reports the same values the decision used. Probing on play rather than at scan time needs no migration and covers files scanned before. A probe that fails leaves the values unknown, and the app's own rules for unknown values decide. Text subtitles are embedded in direct play when the profile allows, or extracted under a transcoding slot using the [same FFmpeg extractor and cache](../../apps/server/src/subtitles.blood) as the web app. Picture subtitles are dropped from converted streams. Progress and track choices go to Lumen's playback sessions and track memory, so they carry over to Lumen's own apps.

## Alternatives

- **Hosting `jellyfin-web`, for Jellyfin Media Player and other wrappers.** Rejected: it would tie Lumen to Jellyfin's web client and its server behaviour, and Lumen already ships its own web app.
- **Lumen playback grants in Jellyfin URLs.** Rejected because apps hold those URLs across pauses longer than a grant lives.
- **Requiring a token for artwork.** Rejected because the target apps load images without one, so every poster would be missing.
- **Requiring the image's tag.** Tried first and dropped: Fladder sends none, and the tag protects little beyond the item ID, since any link that carries the tag carries the ID too, and a public poster's hash can be computed by anyone who has the poster.
- **A device per `DeviceId` alone.** Rejected because a second account on the same installation would be refused as a device owned by someone else.
- **Recording video profile, level, bit depth and range at scan time.** Deferred: it needs a migration and core ingest changes, and files already scanned would lack the values until a rescan. Lumen's own players could use them too, which would make it worth revisiting.
- **Letting conditions on values Lumen does not know pass.** Rejected: an app that cannot decode 10-bit video would be sent it.
- **DirectStream (copy the video, convert only the audio or container).** Deferred. Files whose audio an app cannot decode, such as DTS or TrueHD on Android TV, are fully converted at up to 1080p. It is the first follow-up and would help Lumen's web app too.
- **Jellyfin shapes in `packages/contracts`.** Only the server consumes the Jellyfin protocol. The shared contracts describe what the Lumen clients use.
