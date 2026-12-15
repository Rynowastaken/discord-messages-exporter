# Discord Messages Exporter

**Keep the conversations worth keeping.**

Export messages from Discord — one person, one channel, or an entire server — into a clean JSON file. Then open the local console to search, filter, and explore the archive without scrolling back through Discord.

[**Download the latest release →**](https://github.com/Rynowastaken/discord-messages-exporter/releases/latest) · [**Bot Token Setup Guide →**](docs/BOT-SETUP.md)

Windows · Linux · Your archive stays on your machine

![The Insights page showing message stats, activity over time, and the posting clock](docs/screenshots/insights.webp)

## ✨ What you get

- 🤖 **First-class Bot Token support** — officially supported Discord API path with minimal read-only permissions (`View Channel` + `Read Message History`, integer `66560`).
- 🗂️ **Three ways to export** — one author, one channel, or every text channel in a server.
- 🔎 **A real search engine** — full-text search plus filters for author, channel, date, and content type.
- 🖼️ **Messages that look like messages** — markdown, custom emoji, reactions, replies, mentions, link previews, stickers, and attachments.
- 📊 **Insights worth opening** — activity over time, a weekday-by-hour posting clock, top authors, reactions, words, links, and more.
- 🎨 **A console you can make yours** — nine color schemes, brightness controls, and a custom background.
- 🔒 **Local by default** — your exports, index, and settings live on your computer.

## 🚀 Get started (Bot Token recommended)

1. **Create a read-only Discord Bot** following the step-by-step [**Bot Token Setup Guide**](docs/BOT-SETUP.md) (enable **Message Content Intent** and invite with permissions integer `66560`).
2. **Download** the latest release for Windows or Linux (or run the CLI / Web Console with Node.js 24+).
3. **Connect your Bot Token** when prompted (tick **Bot token** in the app, or set `DISCORD_BOT_TOKEN` for the CLI).
4. **Pick a scope** — one author, a whole channel, or a server — and **start the export**, then open it in the Explorer.

The Windows build is a portable folder: unzip it and run `Discord Messages Exporter.exe`. Linux builds are available as `.deb`, `.rpm`, and AppImage.

> The desktop app needs no separate Node.js install.

## ⌨️ CLI quick start

Bot Token mode is first-class in the CLI. Setting `DISCORD_BOT_TOKEN` automatically enables bot mode (or pass `--bot` with `--token` / `DISCORD_TOKEN`):

```bash
# Export an entire channel with a Bot Token (recommended)
DISCORD_BOT_TOKEN=YOUR_BOT_TOKEN discord-messages-exporter export \
  --channel 123456789012345678 \
  --out channel.json

# Export a single author within a date window
DISCORD_BOT_TOKEN=YOUR_BOT_TOKEN discord-messages-exporter export \
  --channel 123456789012345678 \
  --author 987654321098765432 \
  --since 2024-01-01 \
  --out author.json
```

See [**docs/BOT-SETUP.md**](docs/BOT-SETUP.md) for permissions, Message Content Intent, invite URLs, and bot limitations (no user DMs, only channels the bot can access, and direct history scanning without Discord's user-only `/messages/search` endpoint).

## 🧭 Take the tour

### Export

Choose a person, a channel, or a server. Set a date window, choose how attachments are handled, and watch the crawl progress live. Stop and resume whenever you need to — finished work is kept.

![The export console with author, channel, and server modes](docs/screenshots/export.webp)

### Explorer

Every finished export and imported JSON file lives in one library. Load an older export, open its messages or insights, or download the original JSON again.

![The export library with recent exports and storage usage](docs/screenshots/explorer.webp)

### Messages

Search the whole archive and narrow it down by author, channel, date, or content type. Pick out images, videos, audio, files, code blocks, links, or stickers in one click. The posting clock works as a filter too — click a busy hour to see what was posted then.

![Message search with the content-type filter and posting clock](docs/screenshots/messages.webp)

![The same messages filtered to code blocks only](docs/screenshots/content-filter.webp)

### Insights

See when the archive is active, who posts the most, which reactions and words come up again and again, and how message lengths are distributed. Every chart has a readable table or tooltip behind it.

### Appearance

Match the console to your setup with nine color schemes, adjustable colorfulness and brightness, and a custom background image.

![The Appearance settings with color schemes and a background preview](docs/screenshots/appearance.webp)

## 🌐 Prefer the browser?

The same console can be self-hosted and opened at `http://127.0.0.1:8788`. You will need Node.js 24 or newer.

```bash
npm ci
npm --prefix web ci
npm run web:start
```

## 🔐 Your data stays yours

- Your Discord token stays in the server process, or in the OS keychain on Linux / a Windows-account-encrypted file on Windows if you choose to remember it. It is never written to browser storage.
- Exports, indexes, and settings are stored locally on your machine.
- Attachment downloads are optional. When you skip them, the export keeps metadata and Discord's signed CDN links — which expire.
- You can point the export folder anywhere you like in **Settings → Files**.

## ⚠️ User Token Risk Warning

> **Strongly recommended: use a Bot Token ([setup guide](docs/BOT-SETUP.md)).**
>
> Automating a personal Discord **user token** ("self-botting") may violate Discord's Terms of Service and carries serious risks:
> - **Platform-manipulation enforcement & account suspension:** Automated user-token traffic can trigger Discord's anti-abuse enforcement even at conservative request rates, leading to immediate token invalidation, account strikes, or permanent account suspension.
> - **Full account exposure:** A leaked user token grants complete access to your personal Discord account, including private DMs, servers, and account settings.
>
> Use a Bot Token (`DISCORD_BOT_TOKEN` / `--bot`) whenever possible, and only export content you have permission to keep.

## ❓ Good to know

- **Large exports are fine.** Crawls are split into ranges, progress is saved, and interrupted exports resume where they stopped — even if you need to rotate a token mid-crawl.
- **Nothing is overwritten.** The Explorer reads exports without modifying them.
- **Where do exports go?** Each run is written to the app data folder under `runs/<job>/messages.json`. Set an **Export folder** in **Settings → Files** to also get a copy in a named folder you choose.
- **Imported files work too.** Already have a messages JSON? Drop it into the Explorer and it gets indexed for search and charts.
- **Need to report a problem?** Download a diagnostic server log from **Settings → Files → Download logs**. Tokens are redacted.
- **The JSON is yours.** It is human-readable and works without this app.

## License

MIT
