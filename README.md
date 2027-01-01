# Steam Library Watch

A Steam Game Idler plugin for browsing your library, checking DLC ownership, and keeping an eye on game and DLC prices.

## What it does

- Scans your Steam library and organises discovered DLC by game.
- Uses Steam responses to show confirmed ownership; uncertain results stay unverified.
- Tracks regional Steam Store prices for games and DLC added to your watchlist.
- Imports recent Open-SteamDB price records automatically when data is available.
- Keeps local Steam price snapshots, price-drop alerts, and optional Discord notifications.

## Price history

Current prices and local snapshots come from Steam Store. Recent archive records are requested through the Steam Library Watch service, which forwards requests to Open-SteamDB using the owner's server-side API key. Users do not need to enter a key, proxy URL, or token. Requests are paced by the plugin.

Open-SteamDB does not track every AppID or region. Its no-key API currently limits price lookups to recent changes, and older records are available through its public data files. This plugin does not claim to import a complete lifetime price history. Local snapshots continue to build as automatic or manual Steam price checks run.

## Settings

The plugin only exposes user preferences such as Steam region, scan mode, price-check frequency, and optional Discord notifications. Proxy access is built in; there are no proxy credentials or archive API keys for users to configure.

## Compatibility

- Steam Game Idler 6.7.1 or newer
- Plugin version: 1.16.0
- Author: Mr Extinct Codes

The internal plugin ID remains `dlc-watcher` so existing installations can upgrade without changing their saved plugin data.
