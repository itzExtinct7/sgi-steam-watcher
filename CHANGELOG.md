# Changelog

## 1.16.0

- Connected automatic historical price imports to the Steam Library Watch Vercel proxy.
- Added the shared proxy access header to the plugin so users do not need to configure credentials or settings.
- Kept the Open-SteamDB API key server-side in Vercel; it is not included in the plugin.
- Added the proxy host permission and removed the direct Open-SteamDB host permission.
- Updated proxy error handling so temporary upstream failures are retried automatically.
- Kept Steam Store as the source for current prices and local snapshots.


## 1.15.0

- Renamed the plugin to Steam Library Watch; the internal plugin ID remains unchanged so existing saved data is retained.
- Removed proxy URL, bearer-token, and archive API-key settings from the plugin. Legacy saved proxy credentials are deleted during upgrade.
- Switched recent history lookups to Open-SteamDB's public no-key API, with no shared secret in the client.
- Added automatic history imports for existing and newly added watchlist entries, with a daily refresh cycle and paced requests.
- Removed manual archive-import buttons; history now syncs in the background when records are available.
- Kept current prices and local snapshots sourced from Steam Store.
- Updated the README and plugin metadata for the single product identity.


## 1.14.0

- Redesigned the full interface while retaining the existing dark blue colour palette.
- Added a more prominent overview dashboard, refreshed section navigation, clearer metrics, and more polished responsive game and tracker cards.
- Added the private Vercel proxy connection for optional Open-SteamDB historical price imports.
- Moved archive authentication to a locally stored proxy bearer token; the Open-SteamDB API key remains server-side in Vercel.
- Removed the legacy locally stored direct Open-SteamDB API key during upgrade.
- Kept current price checks on Steam Store and left DLC ownership verification unchanged.

## 1.13.2
- Added bounded individual Steam metadata retries for imported games with missing names.
- Avoids storing generic Steam App placeholders as game titles.
- Speeds up individual DLC ownership checks with bounded parallel workers, batched ownership-cache I/O, and adaptive rate-limit fallback.

# Changelog

## 1.13.1
- Strengthened library and wishlist imports so every imported AppID receives an immediate Steam Store price lookup attempt, not just a batched best-effort lookup.
- Added bounded individual App Details retries for imported games whose batched StoreBrowse/App Details price data is missing, while preserving Steam region and currency.
- Imported items now record a first local price-history snapshot whenever Steam returns a verified price, and explicitly mark unavailable prices rather than treating them as free or zero.
- Kept import resilient: a temporary price lookup failure does not discard a valid library or wishlist item; the next scheduled/manual price check can retry it.

## 1.13.0
- Manual AppID additions now use StoreBrowse as the primary way to verify a Steam store item; App Details is only a fallback, so a `success: false` App Details response no longer blocks valid public store items.
- Added support for StoreBrowse's numeric app type values for games and DLC.
- Library imports now fall back to the plugin's last successfully scanned game list when SGI's live games list is temporarily empty or unavailable.
- Wishlist imports now fall back from Dynamic Store `rgWishlist` to Steam's `IWishlistService/GetWishlist` endpoint, and check the wishlist count before treating an empty response as a genuinely empty wishlist.
- Imports no longer fail solely because optional StoreBrowse or App Details price enrichment is rate-limited; valid game IDs are still added with their SGI/Steam names and can be priced later.
- Import now records available Steam StoreBrowse prices immediately, with currency obtained from Steam's regional price service, and starts local history snapshots for verified prices.
- Improved Steam Store asset URL template handling and supported additional library/banner asset fields.
- Added a second Steam CDN header-image fallback in game, DLC and price-tracker cards when the StoreBrowse artwork URL is absent or unavailable.

## 1.12.0
- Fixed the malformed regional-pricing settings markup so the country picker, refresh schedule, and Discord controls remain separate.
- Kept Discord webhook settings independent of automatic/manual regional pricing.
- Added optional local Open-SteamDB API-key storage and a key test button; archive requests send the key in `X-API-Key`.
- Resolved Steam currency per selected country through Steam StoreBrowse and used it for price verification and history snapshots.
- Improved Steam Store price parsing so formatted text without a numeric/currency-backed price is not treated as a verified history point.
- Requested StoreBrowse best-purchase-option data explicitly and improved game artwork lookup using both `assets` and `assets_without_overrides`.
- Added artwork enrichment to SGI library imports and replaced stale generic game image placeholders during scans, with a batched App Details image fallback when StoreBrowse returns no usable artwork.
- Fixed the history loader to resolve currency from Steam instead of relying on an incomplete App Details response. Region-scoped currencies are never reused after switching countries.
- Extended individual Steam price fallbacks to every unresolved tracked AppID when the batched price request omits data.
- Kept the price chart useful with one recorded point while it waits for the next observation to draw a trend line.

- Reworked the Steam Price Tracker into expandable game and DLC cards with search, source/type filters, and sorting.
- Added per-item price-history charts with 30-day, 90-day, 1-year, and all-record ranges, plus current, lowest, average, and point-count summaries.
- Kept history strictly separated by Steam country and currency. Automatic region detection reads the signed-in Steam Store page; a manual country is available only as a fallback.
- Added configurable background price checks: off, 1, 2, 4, 6, 8, 12, or 24 hours. The schedule persists per Steam account.
- Clarified that live prices come only from Steam Store and that optional Open-SteamDB history is incomplete third-party Steam data.
- Improved tracker imports, responsive layout, region status, and price-check metadata.

# Changelog

## 1.8.0
- Added Steam message 857 individual ownership-ticket checks for DLC not conclusively identified by the signed-in owned-AppID list or StoreBrowse.
- Uses response 858 fields (`eresult`, `app_id`, `ticket`): a valid ticket confirms Owned; Steam `NoLicenseOrExpired` (15) confirms Not owned.
- Added the `steam-messages` permission.
- Individual checks run through the existing adaptive Steam request queue and preserve unresolved results on request/auth/rate-limit errors.
- Ownership refresh and full scans now reconcile the individual results into saved DLC rows and counts.

- Corrected an ownership false-negative: absence from Steam's Dynamic Store `rgOwnedApps` list is no longer treated as proof of Not owned; that list can be non-exhaustive.
- Positive matches in `rgOwnedApps` confirm Owned. Fresh StoreBrowse data is also checked for explicitly returned `already_owned` flags; unresolved DLC stays Unverified.
- Refresh ownership now fetches fresh StoreBrowse item data for every known DLC and recalculates the saved states and summary counts.
- Migrates old Not owned statuses that were inferred solely from the Dynamic Store list back to Unverified unless a fresh explicit Steam flag confirms them.
- Added an ownership explanation to the library summary and DLC status tooltips.

## 1.6.0
- Added account-authenticated ownership reconciliation using Steam's Dynamic Store `rgOwnedApps` list, which includes owned DLC AppIDs.
- Ownership is reconciled for new, existing and cached DLC rows; owned/not-owned counts and filters now update from the same saved state.
- Added a dedicated Refresh ownership action so ownership can be corrected without rerunning the full catalogue and price scan.
- Retained StoreBrowse ownership flags as a fallback when Steam's signed-in owned-app list is unavailable; uncertain results remain Unverified.
- Serialized progressive state publishing to avoid overlapping detail and price batches overwriting one another.

# Changelog

## 1.5.0
- Replaced the fully serialized Steam request queue with a small adaptive request pool (up to two in-flight requests).
- Reduced the normal request start gap to 450 ms while retaining shared rate-limit detection and exponential cooldowns.
- Automatically drops to one in-flight request after a Steam rate-limit response and only cautiously restores parallel requests after sustained success.
- Skips the full regional price refresh when the previous price check is still within the six-hour refresh window; cached verified prices remain visible.
- Kept existing progressive result publishing and saved scan data behaviour.


## 1.4.0
- Improved ownership parsing across the Steam StoreBrowse response fields the plugin can access.
- Kept the last confirmed ownership result when a later Steam response omits ownership data, and marked that it could not be refreshed.
- Added a tooltip explaining that Unverified does not mean Not owned.
- Increased request batch sizes to reduce total round trips.
- Reduced the normal inter-request delay from 1.4 seconds to 0.9 seconds while keeping requests serialized.
- Added longer adaptive cooldowns after Steam rate limits and short retries for temporary network/server failures.
- Allowed non-rate-limit detail batch failures to be skipped so other batches can still populate results.


## 1.3.0
- Show games as soon as the Steam library is loaded.
- Publish newly discovered DLC after each catalogue batch instead of waiting for the full scan.
- Update DLC names, artwork, ownership and prices as each Steam detail batch completes.
- Keep previously saved results visible while new scan data is arriving.
- Refresh the page's results automatically during an active scan.


## 1.2.0
- Added live scan phase reporting through a background progress channel.
- Added scan cancellation at safe phase boundaries.
- Added visible phase updates for library loading, DLC discovery, detail loading and price checks.
- Preserved existing scan results if a scan is cancelled or fails.

1.1.2
- Added resilient game-list normalization and a saved-library fallback when SGI temporarily returns an empty live list.
- Added a Refresh games control and clearer library-loading diagnostics.
- Added an honest indeterminate scan indicator with elapsed time and rate-limit pacing explanation.
- Prevented duplicate scans and removed the page-wide interaction lock during scanning.


## 1.1.1
- Reduced Steam request batch sizes.
- Serialized Steam API requests to prevent request bursts.
- Added shared cooldown and exponential backoff for Steam result 84 / HTTP 429.
- Limited individual App Details fallback requests to one at a time.
- Preserved saved library data when a rate limit prevents a scan from completing.

1.1.0
- Added a per-game App Details catalogue check when opening a game, merging additional DLC AppIDs without removing StoreBrowse results.
- Added a per-game refresh action and a fallback game header image from Steam App Details.
- Added a capped, low-concurrency single-AppID price fallback when the regional batch lookup has no price result.
- Rebuilt My DLC as a game-first library with large game artwork and expandable per-game DLC lists.
- DLC entries now show owned, not-owned and unverified states together inside each game's section.
- Added a larger catalogue request count, retry for games omitted from the first catalogue response, and retention of previously discovered DLC when a later Steam scan omits it.
- Fixed Steam asset URL construction by replacing both the AppID and filename placeholders in Steam's asset template.
- Fixed Store page links by resolving Steam's relative store paths against the store hostname and using canonical AppID links as a fallback.
- Added a regional Steam price lookup using the App Details price-overview response, with the StoreBrowse purchase option kept as a fallback.
- Added price verification counts to scan results and clearer states for cached catalogue entries and unavailable prices.
- Added the `steam-web-read` permission for Steam Store price lookups.
- Preserved the existing watchlist and optional Discord price-drop notifications.

## 1.0.3
- Added Steam DLC header artwork using the returned asset URL template and image hash.
- Improved price parsing for Steam purchase-option and price-overview response shapes.
- Added regional currency formatting when Steam provides a numeric price but no formatted string.
- Kept unavailable prices distinct from verified free DLC.

## 1.0.2
- Replaced the disabled DLC lookup method with the documented Solr DLC listing method.
- Added optional Discord webhook notifications for DLC price drops and a test message.
- Improved the scan error message for Steam result 80.


## 1.9.0
- Increased the shared adaptive Steam request pool to up to four concurrent requests with a shorter request start gap.
- Ownership-ticket checks now reuse confirmed Owned / Not owned results for 12 hours.
- Only definitive ticket outcomes are cached; transient errors and inconclusive responses are retried on a later refresh.
- Rate-limit handling still reduces concurrency and applies the existing cooldown.


## 1.10.0
- Added a unified Steam Price Tracker for SGI library games, Steam wishlist games and manually entered AppIDs.
- Kept the existing DLC Checker integration: discovered DLC can still be added directly to the same tracker.
- Added Steam Store current-price checks, price-drop notifications and local price snapshots for games and DLC.
- Added optional recent Steam-only daily price records and same-day changes from Open-SteamDB, with 12-hour per-AppID caching and fallback to local snapshots.
- Added `net:steam.s-db.org` permission for historical archive requests.
- Existing tracked DLC entries are kept and treated as DLC during migration.
