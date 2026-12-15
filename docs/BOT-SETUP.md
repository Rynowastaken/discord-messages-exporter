# Bot Token Setup & Permissions Guide

**Bot Token mode is the recommended way to run `discord-messages-exporter`.**

Using a Discord Bot Token uses Discord's official REST API path for bots, scopes access to explicit read-only permissions on servers you choose, and avoids the Terms of Service and account-suspension risks of automating a personal user account.

---

## Quick Checklist

| Requirement | Value / Setting | Why it is needed |
|---|---|---|
| **Privileged Gateway Intent** | **Message Content Intent** (`ON`) | Without it, Discord returns empty `content`, `embeds`, `attachments`, and `components` in REST channel history for messages that do not mention the bot. |
| **OAuth2 Scope** | `bot` | Authorizes adding the bot to a server. |
| **Minimal Permissions** | `View Channel` (`1024`) + `Read Message History` (`65536`) | Allows listing and paginating historical messages without write or moderation rights. |
| **Permissions Integer** | `66560` | Exact bitmask for `View Channel` + `Read Message History`. |
| **Environment Variable** | `DISCORD_BOT_TOKEN=YOUR_BOT_TOKEN` | Automatically activates Bot Token mode in the CLI, TUI, and Web Console. |

---

## Step 1: Create a Discord Application & Bot

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and sign in.
2. Click **New Application**, give it a name (for example, `Server Archive Bot`), and click **Create**.
3. Open **General Information** and copy the **Application ID** (you will need this for the invite URL in Step 4).
4. In the left sidebar, open **Bot**.
5. (Recommended) Turn **Public Bot** **OFF** if only you should be able to invite this bot to servers.

## Step 2: Enable Message Content Intent

1. Still on the **Bot** page, scroll down to **Privileged Gateway Intents**.
2. Enable **MESSAGE CONTENT INTENT**.
3. Click **Save Changes**.

> **Why is this required for REST exports?**
> Even though `discord-messages-exporter` uses Discord's REST API rather than a live Gateway connection, Discord enforces the Message Content Intent on `GET /channels/{id}/messages`. If this intent is left off, message objects are still returned, but `content`, `embeds`, `attachments`, and `components` will be empty for messages that do not mention the bot.

## Step 3: Generate & Securely Store the Bot Token

1. On the **Bot** page, click **Reset Token** (or **View Token** on a brand-new bot) and copy the token.
2. **Treat this token as a secret:**
   - **Never** hardcode it in scripts, commit it to Git, or paste it into issues/logs.
   - Do **not** include a leading `Bot ` prefix when saving it (the exporter adds `Authorization: Bot ...` automatically, and strips an accidental leading `Bot ` prefix if pasted).
   - **CLI / TUI**: pass it via an environment variable (`DISCORD_BOT_TOKEN`) or interactive hidden prompt rather than shell history.
   - **Desktop / Web Console**: use **Remember in the OS keychain** (Secret Service on Linux) or Windows DPAPI-encrypted `token.enc`, or set `DISCORD_BOT_TOKEN` in the server's environment.

```bash
# Example (Linux/macOS shell — prefix with a space if HISTCONTROL=ignorespace)
export DISCORD_BOT_TOKEN="YOUR_BOT_TOKEN"
```

```powershell
# Example (Windows PowerShell, current session only)
$env:DISCORD_BOT_TOKEN = "YOUR_BOT_TOKEN"
```

If a token is ever exposed or invalidated, return to **Developer Portal → Bot → Reset Token**, generate a fresh token, update `DISCORD_BOT_TOKEN`, and resume your export from the existing `--work` directory.

## Step 4: Invite the Bot with Minimal Read-Only Permissions

The exporter only needs **two read-only permissions**:

- **View Channel** (`1024`)
- **Read Message History** (`65536`)
- Combined permissions integer: **`66560`** (`1024 + 65536`)

### Option A: Direct Invite URL

Replace `YOUR_APPLICATION_ID` with the Application ID from Step 1 and open the URL in your browser:

```text
https://discord.com/oauth2/authorize?client_id=YOUR_APPLICATION_ID&permissions=66560&scope=bot
```

### Option B: OAuth2 URL Generator

1. In the Developer Portal, open **OAuth2 → URL Generator**.
2. Under **Scopes**, check **`bot`**.
3. Under **Bot Permissions**, check only:
   - **View Channels**
   - **Read Message History**
4. Confirm the generated URL ends with `permissions=66560` and open it to invite the bot to a server where you have the **Manage Server** permission.

### Private Channels & Category Overrides

Server-level permissions only cover public channels. If you want the bot to export a **private channel** (or a channel with role overrides that deny `@everyone`), explicitly add the bot's role or user to that channel's permissions with **View Channel** and **Read Message History** allowed.

---

## Step 5: Run Exports in Bot Token Mode

### CLI

Setting `DISCORD_BOT_TOKEN` automatically enables Bot Token mode — no `--bot` flag required:

```bash
# Export an entire channel
DISCORD_BOT_TOKEN=YOUR_BOT_TOKEN discord-messages-exporter export \
  --channel 123456789012345678 \
  --out channel_archive.json

# Export a single author from a channel within a date window
DISCORD_BOT_TOKEN=YOUR_BOT_TOKEN discord-messages-exporter export \
  --channel 123456789012345678 \
  --author 987654321098765432 \
  --since 2024-01-01 \
  --until 2025-01-01 \
  --work ./crawl_work \
  --out author_archive.json
```

You can also pass `--bot` explicitly (or set `DISCORD_TOKEN_TYPE=bot` / `DISCORD_BOT=1` with `DISCORD_TOKEN`):

```bash
DISCORD_TOKEN=YOUR_BOT_TOKEN discord-messages-exporter export \
  --bot \
  --channel 123456789012345678
```

> **Resuming after a stop or token reset:**
> Keep the same `--work` directory and re-run the command with your new `DISCORD_BOT_TOKEN`. Completed ranges in `work/done/` are skipped automatically.

### Interactive TUI

```bash
DISCORD_BOT_TOKEN=YOUR_BOT_TOKEN discord-messages-exporter-tui
```

Select **[1] Bot token (recommended)** at sign-in (pre-selected automatically when `DISCORD_BOT_TOKEN` is set).

### Web Console & Desktop App

- **In the UI**: open **Settings → Token**, paste `YOUR_BOT_TOKEN`, and tick **Bot token**.
- **Via server environment**:

```bash
DISCORD_TOKEN=YOUR_BOT_TOKEN DISCORD_TOKEN_IS_BOT=1 node dist/web/server.js
```

---

## Step 6: Bot Mode Limitations & Expected Behavior

Discord enforces stricter API boundaries for bot tokens than for user accounts. Keep these limitations in mind:

1. **No Direct Messages (DMs) or Group DMs:** Bots cannot read personal DM channels between users. Bot mode is for server (guild) channels only.
2. **Only accessible channels are visible:** A bot can only read channels where it has both **View Channel** and **Read Message History**. Channels it cannot access return HTTP `403 Forbidden` (or are omitted from channel lists). In multi-channel / whole-server exports, inaccessible channels are reported cleanly without discarding already-completed channels.
3. **Guild discovery is limited to invited servers:** `/users/@me/guilds` only lists servers the bot has been invited to.
4. **No server-side search endpoint (`/guilds/{id}/messages/search`):** Discord restricts `/messages/search` to user tokens. In Bot Token mode:
   - `export` scans channel history directly (filtering by `--author` locally when specified).
   - `--since` defaults to the channel's creation time unless you pass an explicit `--since YYYY-MM-DD`.
   - `info` and `--check-total` are skipped because they depend on `/messages/search`.

---

## Troubleshooting

| Symptom | Likely Cause | Fix |
|---|---|---|
| **HTTP 401 Unauthorized** | Token was reset, revoked, or copied with extra characters. | Reset/copy the token in Developer Portal → Bot, update `DISCORD_BOT_TOKEN`, and re-run with the same `--work` directory to resume. |
| **HTTP 403 Forbidden (Missing Access)** | Bot is not in the server, or lacks `View Channel` / `Read Message History` on that channel. | Re-invite with `permissions=66560` and verify private-channel permission overrides for the bot's role/member. |
| **Messages exported with empty `content` / `attachments`** | **Message Content Intent** is disabled. | Enable **MESSAGE CONTENT INTENT** under Developer Portal → Bot → Privileged Gateway Intents, save changes, and re-export. |
| **HTTP 404 Unknown Channel** | Wrong channel ID, deleted channel, or bot cannot see the channel. | Verify the channel ID (enable Developer Mode in Discord → right-click channel → Copy Channel ID) and confirm the bot is in that server. |
