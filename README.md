# Hawk Bot

Hawk Bot is a configurable Discord community bot with polished ticket workflows, permission-aware moderation, member profiles, giveaways, and voice playback.

## Run locally or on a Node.js host

1. Use Node.js 22.12 or newer and install dependencies with `npm ci`.
2. Set `DISCORD_TOKEN` and `CLIENT_ID` as environment variables.
3. Set `DATABASE_URL` to a persistent PostgreSQL database for production. `PGSSL=true` enables PostgreSQL TLS for hosts that require it.
4. Set the service start command to `npm start`. The bot initializes its database tables and registers slash commands when it starts.
5. Enable only the privileged intents your features use (**Server Members**, **Message Content**, **Guild Invites**, and **Guild Moderation**) in the Discord Developer Portal. Grant the bot the permissions required for the features you enable; voice playback needs Connect and Speak in the target channel. The host must allow outbound network and UDP traffic for Discord voice.

Without `DATABASE_URL`, the bot uses temporary in-memory storage; settings, tickets, XP, and giveaway data will not persist across restarts.

## Features

- `/profile` and `/leaderboard` with message-based XP and levels.
- `/invites check [member]` tracks invite-attributed joins; `/invites leaderboard` shows the top inviters. Invite attribution requires the Guild Invites intent and Manage Server permission.
- `/ticket setup` configures ticket channels and creates **Hawk Ticket Staff** if it is missing. The server owner assigns that role to members who can view, claim, close, and review tickets.
- When the bot joins a server, it creates assignable **Hawk Ticket Staff**, **Hawk Giveaway Manager**, **Hawk Channel Manager**, and **Hawk Bot Manager** roles (requires Manage Roles). Those roles grant ticket setup, giveaway management, `/clear`, and common bot configuration access respectively; the owner decides who receives them.
- Ticket panels support custom themes and emojis. New tickets show member context, and ticket open/close events go to the configured moderation log.
- Add ticket themes with `/ticket theme-add` using just a name, description, emoji, and optional questions; remove them by name with `/ticket theme-remove`.
- `/ticket block-role` and `/ticket unblock-role` to prevent or restore ticket creation for selected roles.
- A built-in **Partnership** ticket category. Links are allowed in partnership tickets even when automatic link removal is enabled elsewhere.
- Welcome and leave messages are opt-in: configure them with `/welcome setup` and `/leave setup`.
- Case-insensitive automod, triggers, and auto-replies. Add filter terms individually with `/automod add-word` or in bulk using `/automod add-words` (comma- or newline-separated, up to 200). Configure link removal with `/automod links`; members receive three warnings before a five-minute timeout.
- Auto-role, scam phrase guard, and moderation log channel configuration. Channel/role deletions and member bans are audit-logged; after two such actions within 10 minutes, Hawk Bot temporarily removes the actor’s manageable roles and gives the server owner restore/keep controls in the mod-log.
- `/kick`, `/ban`, `/nick`, `/say`, `/giveaway` (with an optional required entry role), YouTube song search or video playback with `/play`, and `/stop`.
- Server owners and the configured global command admin (`1292815622413226035`) can manage access. Members can also use management commands when they have the relevant Discord permission (for example, Manage Server for settings, Manage Messages for `/clear`, and Manage Events for giveaways) or an explicit role/member grant. Moderation actions still require the bot itself to have the necessary Discord permissions and role hierarchy. The safety guard requires View Audit Log, Manage Roles, and a configured `/logs setup` channel.
- `/clear` asks for confirmation and posts a completion notice.
- `/commands` sends a command guide by direct message.

Use `/application setup` to design the form with a name, description, emoji, review channel, and optional questions. Only the server owner or Hawk Ticket Staff can configure it. Applicants can answer questions or submit a free-form application in a private channel. Pending answers live temporarily in the database; after accept/reject, the application record is deleted and answer files are removed from the review post. Leaderboard and invite history remain stored. The applicant gets a DM with the decision; configure a role if accepted applicants should receive one automatically.

Use `/commands` for a paginated, plain-language command guide in your DMs. The server owner, configured global command admin, or a member with Manage Server can use `/permissions grant` or `/permissions revoke` to manage command access by role or individual member.

## External Google AI Studio dashboard API

The bot can provide a secure API for a separately hosted Google AI Studio or GitHub Pages dashboard. Ticket and application setup can also be done directly through Discord’s `/ticket setup` and `/application setup` commands. There is no `index.html` website in this repository.

Configure these variables on the bot host:

- `DISCORD_CLIENT_SECRET`: OAuth2 client secret from the Discord Developer Portal (keep it secret; never put it in the website).
- `DASHBOARD_CALLBACK_URL`: public HTTPS bot API callback, for example `https://YOUR-BOT-HOST/auth/discord/callback`. Add this exact URL under the Discord application’s OAuth2 redirect URLs.
- `DASHBOARD_URL`: the dashboard page, for example `https://hawkclient.ai.studio/discord/panel`.
- `DASHBOARD_PORT`: optional API port; defaults to the hosting provider’s `PORT`, or `3001`.
- `DASHBOARD_CLIENT_ID`: optional override; by default the existing `CLIENT_ID` is used.

Set `DASHBOARD_URL` to the full external page URL, not just its domain. The API only accepts browser requests from that website’s origin.

### Login and API flow

1. Send the user to `${API_BASE_URL}/auth/discord`.
2. After Discord login, the browser returns to the dashboard URL with a one-time `hawk_auth` value in the URL fragment. Read and remove the fragment, then exchange it with `POST /api/auth/exchange` and JSON `{ "code": "..." }`.
3. Keep the returned `sessionToken` in the page’s memory and send `Authorization: Bearer <sessionToken>` with API requests. The session expires after at most eight hours; `POST /api/auth/logout` ends it.
4. `GET /api/guilds` returns only servers where Hawk Bot is present and the signed-in user has Manage Server or Administrator.
5. Use `GET /api/guilds/{guildId}/tickets` to load available channels, categories, roles, themes, and settings. `PUT` the same path to save fields such as `panelChannelId`, `categoryId`, `staffRoleId`, `transcriptChannelId`, `reviewChannelId`, `applicationRoleId`, `applicationQuestions`, and `themes`. A theme has `{ "name", "description", "emoji", "questions" }`.
6. Publish the ticket panel with `POST /api/guilds/{guildId}/tickets/panel` and JSON `{ "channelId": "..." }`. Themes and settings apply immediately; publishing posts a new panel. `/refresh` only refreshes Discord slash-command definitions and is not needed for ticket-panel updates.

All guild IDs and setting values are validated against the selected server. The OAuth access token and Discord client secret remain on the bot host; the website receives only a short-lived dashboard session token.
