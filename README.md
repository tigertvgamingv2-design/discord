# LoL Match Announcer

A Discord bot that posts a message whenever a League of Legends player you track wins or loses a game.
Match data comes from OP.GG, so you don't need a Riot API key.

## Setup

1. **Create the Discord bot**
   - Go to https://discord.com/developers/applications, then click **New Application**.
   - Open **Bot**, click **Reset Token** and copy the token.
   - Open **OAuth2 → URL Generator**. Tick the `bot` and `applications.commands` scopes, then the
     `Send Messages` and `Embed Links` permissions. Open the generated URL to invite the bot to your server.

2. **Get your server ID.** In Discord, go to Settings → Advanced and turn on Developer Mode. Then right-click your server and choose **Copy Server ID**.
   To send every announcement to one channel, right-click that channel and choose **Copy Channel ID** too.

3. **Configure.** Copy `.env.example` to `.env` and fill in the values.

4. **Run**
   ```
   npm install
   npm start
   ```
   The bot only runs while this window stays open.

## Commands

| Command | What it does |
|---|---|
| `/track riot_id:Name#TAG region:NA` | Start tracking a player. |
| `/untrack riot_id:Name#TAG` | Stop tracking a player. |
| `/tracked` | List the players being tracked. |
| `/link riot_id discord_user` | Attach a Discord user to an account already being watched. |
| `/profile [user]` | Someone's card: rank, LP this week, last 10 games, best champs, awards held, prediction points. |
| `/compare player1 [player2]` | Two players side by side, plus their record together and head to head. |
| `/roast user` | A roast based on their worst recent game. |
| `/mayhem-helper [new_code]` | Sends you your personal Mayhem Helper file (see below). |
| `/mayhem add` / `/mayhem undo` | Log an ARAM: Mayhem game by hand, or remove the last one you logged. |
| `/gametypes` | Admin: every game type the bot has saved and which ones count as Mayhem. |

`/track`, `/link` and `/untrack` are limited to members with the Manage Channels permission.

## Player channels and sign-up

If `PLAYER_CATEGORY_ID` is set, each tracked player gets their own channel in that category. That channel starts with a rank summary and their last 10 games.
The bot also creates `#add-your-account` at the top of the category. Anyone can click **Add my account** there to add their own Riot ID (up to 3 accounts each), or **Remove my account** to remove it and its channel.

Ranked games show the current division and LP, plus the LP gained or lost. OP.GG doesn't provide LP per game, so the bot compares each player's rank before and after the game.
If several ranked games finish between checks, the combined change is shown on the last one. If OP.GG hasn't updated the rank yet, only the current rank is shown.

## Channels the bot makes

| Channel | What's in it |
|---|---|
| `#add-your-account` | Add/Remove account buttons and a **Pings on/off** toggle. |
| `#📊-league-stats` | Rank ladder plus this week's awards, records and prediction leaderboard. Resets every Monday 00:00 UK time, and the first check after that posts a **weekly recap**. |
| `#🌀-mayhem-stats` | ARAM: Mayhem leaderboard and awards (all-time). |
| `#🤝-duo-games` | A combined card for every game 2+ watched players played together, a **Civil War** card when they were on opposite teams, and a best-duos board. |
| `#🎆-highlights` | Pentakills, quadra kills, 20+ kill games, flawless games and 15+ death disasters. |
| `#🔧-bot-admin` | Private. Bot restarts, and an alert if OP.GG stops answering for 10+ minutes. |

Every game post also has **🔮 Next game: Win / Loss** buttons. A call only counts if it was made before that player's next game started (+10 right, -5 wrong). Win/loss streaks of 3, 5, 7 and 10+ get called out with a tilt meter.

`data.json` is backed up once a day to `backups/` (last 14 days). If it's ever unreadable, the bot restores the newest backup on start.

## Mayhem Helper

OP.GG doesn't get ARAM: Mayhem games, so players can run a small helper on their own Windows PC instead:

1. They run `/mayhem-helper`. The bot replies (only they can see it) with `mayhem-helper.cmd`, which already contains their personal code.
2. They double-click it. It copies itself to `%APPDATA%\MayhemHelper` and adds itself to their Startup folder.
3. While their League client is open, every 3 minutes it reads **their own** match history from the client on that PC (no password needed) and sends any new Mayhem games to a webhook in the private `#🔒-mayhem-inbox` channel.
4. The bot saves each game to that player's stats, posts recent ones in their channel like any other game, and deletes the inbox message.

The first run also sends their older Mayhem games from the last 30 in the client. Those are saved without being posted. The messages @-mention the bot, so it can read them without the privileged Message Content intent.
If the bot ever reports in `#🔧-bot-admin` that it can't read them, turn on **Message Content Intent** in the Developer Portal and set `MESSAGE_CONTENT_INTENT=true`.
The bot needs the **Manage Webhooks** permission for this, and **Manage Messages** to tidy the inbox.
`mayhem-helper.cmd` in this folder is the template the bot fills in, so keep it next to `index.js`.

## Running on more than one PC

You can start the bot on two PCs (as a backup) and it won't post anything twice:

- Only one copy is **active**. It edits a "🫀 Bot heartbeat" message in `#🔧-bot-admin` on every check, showing which PC it's on, and attaches its `data.json` every 10 minutes.
- Any other copy stays on **standby**: it doesn't post, edit or answer buttons and commands. If the heartbeat goes quiet for 5 minutes, the standby copy loads the attached data and takes over.
- Before making a channel or a dashboard, the bot looks for one that already exists and reuses it. Before posting a game, it checks the channel for that game.

Each folder keeps its own `.instance-id`, so restarting the bot on the same PC takes its turn straight back.
While a standby copy is taking over (up to 5 minutes after the active one stops), buttons and commands won't answer.

## How it works

Every `POLL_SECONDS` (120 seconds by default), the bot asks OP.GG for each tracked player's 5 most recent games. When it finds a new game, it posts an embed with the result (win, loss or remake), the champion, role, queue, KDA, CS, damage, OP Score and game length.
Only games played after you start tracking a player are announced. Tracked players are saved in `data.json`, so they stay tracked after a restart.

**Limitations:** the bot uses OP.GG's public MCP endpoint (`mcp-api.op.gg`), not an official API. OP.GG could change it, rate-limit it or shut it off without warning.
An announcement can also show up a few minutes after the game ends, depending on when OP.GG picks the game up.
