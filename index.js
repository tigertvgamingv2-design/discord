require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  StringSelectMenuBuilder,
} = require('discord.js');
const opgg = require('./opgg');

const { DISCORD_TOKEN, GUILD_ID, ANNOUNCE_CHANNEL_ID } = process.env;
const POLL_SECONDS = Math.max(60, Number(process.env.POLL_SECONDS) || 120);
const DATA_FILE = path.join(__dirname, 'data.json');

if (!DISCORD_TOKEN || !GUILD_ID) {
  console.error('Missing DISCORD_TOKEN or GUILD_ID in .env (see .env.example)');
  process.exit(1);
}

const REGIONS = ['na', 'euw', 'eune', 'kr', 'br', 'lan', 'las', 'oce', 'jp', 'tr', 'ru', 'me', 'sg', 'tw', 'vn'];

const QUEUES = {
  SOLORANKED: 'Ranked Solo/Duo',
  RANKED: 'Ranked',
  FLEXRANKED: 'Ranked Flex',
  NORMAL: 'Normal',
  ARAM: 'ARAM',
  URF: 'URF',
  ARURF: 'ARURF',
  CLASH: 'Clash',
  BOT: 'Co-op vs AI',
};

// ---------- Storage ----------
// players: { ["name#tag|region"]: { name, regionKey, channelId, lastMatchId } }
const BACKUP_DIR = path.join(__dirname, 'backups');
const BACKUP_KEEP = 14; // days of backups to keep

function loadData() {
  const read = (file) => {
    const d = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return d.source === 'opgg' ? d : null;
  };
  try {
    return read(DATA_FILE) || { source: 'opgg', players: {} };
  } catch (err) {
    if (!fs.existsSync(DATA_FILE)) return { source: 'opgg', players: {} };
    // data.json is broken: start from the newest backup instead of wiping everyone's stats.
    console.error('data.json is unreadable:', err.message);
    const backups = fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.json')).sort().reverse() : [];
    for (const f of backups) {
      try {
        const d = read(path.join(BACKUP_DIR, f));
        if (d) {
          console.error(`Restored from backups/${f}`);
          fs.copyFileSync(DATA_FILE, `${DATA_FILE}.broken-${Date.now()}`);
          return d;
        }
      } catch {
        // try the next one
      }
    }
    return { source: 'opgg', players: {} };
  }
}
// Write to a temp file then swap it in, so a crash mid-write can't leave a half-written data.json.
function saveData() {
  data.savedAt = Date.now(); // lets a second copy of the bot tell whose data is newer
  const tmp = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
// One copy of data.json per day in backups/, keeping the last BACKUP_KEEP days.
function backupData() {
  try {
    if (!fs.existsSync(DATA_FILE)) return;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const file = path.join(BACKUP_DIR, `data-${new Date().toISOString().slice(0, 10)}.json`);
    if (fs.existsSync(file)) return;
    fs.copyFileSync(DATA_FILE, file);
    console.log(`Backed up data.json to backups/${path.basename(file)}`);
    const old = fs.readdirSync(BACKUP_DIR).filter((f) => /^data-.*\.json$/.test(f)).sort().reverse().slice(BACKUP_KEEP);
    for (const f of old) fs.unlinkSync(path.join(BACKUP_DIR, f));
  } catch (err) {
    console.error("Couldn't back up data.json:", err.message);
  }
}
const data = loadData();
const keyFor = (name, regionKey) => `${name.toLowerCase()}|${regionKey}`;

// ---------- Champion icons ----------
let ddragon = { version: null, byKey: {}, names: {} };
async function loadDdragon() {
  try {
    const version = (await (await fetch('https://ddragon.leagueoflegends.com/api/versions.json')).json())[0];
    const champs = (await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/champion.json`)).json()).data;
    const byKey = {};
    const names = {}; // champion key -> display name ("62" -> "Wukong")
    for (const c of Object.values(champs)) {
      byKey[c.key] = c.id;
      names[c.key] = c.name;
    }
    ddragon = { ...ddragon, version, byKey, names };
    // Item names, skipping trinkets (wards / lenses) since everyone has one.
    const items = (await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${version}/data/en_US/item.json`)).json()).data;
    ddragon.items = Object.fromEntries(
      Object.entries(items).map(([id, it]) => [id, { name: it.name, trinket: (it.tags || []).includes('Trinket') }]),
    );
  } catch {
    // icons are optional
  }
  try {
    // Arena and Mayhem augments share this list (from Community Dragon, the same data the League client uses).
    const list = await (
      await fetch('https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/cherry-augments.json')
    ).json();
    ddragon.augments = Object.fromEntries(list.map((a) => [String(a.id), { name: a.nameTRA, rarity: a.rarity }]));
  } catch {
    // augment names are optional
  }
}
const RARITY_EMOJI = { kSilver: '⚪', kGold: '🟡', kPrismatic: '🌈' };
const itemNames = (ids) =>
  (ids || []).filter((id) => !ddragon.items?.[id]?.trinket).map((id) => ddragon.items?.[id]?.name || `Item ${id}`);
const augmentName = (id) => ddragon.augments?.[id]?.name || `Augment ${id}`;
const augmentLabel = (id) => `${RARITY_EMOJI[ddragon.augments?.[id]?.rarity] || '🎲'} ${augmentName(id)}`;

// ---------- Rank helpers ----------
// Match game_type -> the queue name OP.GG uses for that queue's rank.
const RANK_QUEUE = { SOLORANKED: 'SOLORANKED', FLEXRANKED: 'FLEXRANKED', RANKED: 'RANKED5S' };
const TIERS = ['IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND', 'MASTER', 'GRANDMASTER', 'CHALLENGER'];
const ROMAN = { 1: 'I', 2: 'II', 3: 'III', 4: 'IV' };
const TIER_EMOJI = {
  IRON: '⚫', BRONZE: '🟤', SILVER: '⚪', GOLD: '🟡', PLATINUM: '🟢', EMERALD: '💚',
  DIAMOND: '💎', MASTER: '🟣', GRANDMASTER: '🔴', CHALLENGER: '👑',
};
const titleCase = (s) => String(s || '').replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (m) => m.toUpperCase());

// One number for a rank so LP changes across divisions can be compared. Master+ has no divisions.
function rankScore(r) {
  const t = TIERS.indexOf(r.tier);
  if (t < 0) return null;
  if (t >= 7) return 2800 + r.lp;
  return t * 400 + (4 - (r.division || 4)) * 100 + r.lp;
}
function rankName(r) {
  const tierIdx = TIERS.indexOf(r.tier);
  const div = tierIdx >= 7 || !r.division ? '' : ` ${ROMAN[r.division] || r.division}`;
  return `${TIER_EMOJI[r.tier] || '🏅'} **${titleCase(r.tier)}${div}** · ${r.lp} LP`;
}
// 1 = promoted (new division or tier), -1 = demoted, 0 = same division.
const rankLevel = (r) => TIERS.indexOf(r.tier) * 10 - (TIERS.indexOf(r.tier) >= 7 ? 0 : r.division || 0);
function rankChange(lp) {
  if (!lp?.rank || !lp.before) return 0;
  return Math.sign(rankLevel(lp.rank) - rankLevel(lp.before));
}
const plainRank = (r) =>
  `${titleCase(r.tier)}${TIERS.indexOf(r.tier) >= 7 || !r.division ? '' : ` ${ROMAN[r.division] || r.division}`}`;
const pick = (list) => list[Math.floor(Math.random() * list.length)];

const PROMO_LINES = [
  '🎉 {who} just got **PROMOTED** to **{rank}**! Huge GG, congrats! 🥳',
  '🚀 {who} climbed to **{rank}**! The grind is paying off, congrats! 🎉',
  '👑 Make way, {who} is now **{rank}**! Well deserved, GG! 🎊',
  '🔥 {who} hit **{rank}**! Absolute machine. Congrats! 🏆',
];
const DEMOTE_LINES = [
  '😂😂😂 {who} just got **DEMOTED** to **{rank}**. Have you tried playing with your monitor on?',
  '🤣 HAHAHA {who} fell to **{rank}**. Even the minions had better macro than you.',
  '💀 {who} is now **{rank}**. Riot should give you a refund for that division.',
  '😭😂 {who} demoted to **{rank}**. Your team didn\'t lose that game, you did.',
  '🤡 {who} dropped to **{rank}**. Uninstalling is also a valid strategy.',
  '😆 LMAO {who} is back in **{rank}**. Welcome home, you clearly belong here.',
  '🪦 RIP {who}\'s rank. **{rank}** now. Maybe try ARAM, it\'s less embarrassing.',
];

const { WIN_LINES, LOSS_LINES } = require('./lines'); // edit lines.js to change these

// Pinged line based on whether a game was won or lost.
function resultShout(player, game) {
  const p = game.participants[0];
  const s = p.stats;
  const won = String(s.result).toUpperCase() === 'WIN';
  const who = player.discordId ? `<@${player.discordId}>` : `**${player.name}**`;
  return pick(won ? WIN_LINES : LOSS_LINES)
    .replaceAll('{who}', who)
    .replaceAll('{champ}', p.champion_name)
    .replaceAll('{kda}', `${s.kill}/${s.death}/${s.assist}`);
}

// The pinged promo/demote line posted above the game embed.
function rankShout(player, lp) {
  const change = rankChange(lp);
  if (!change) return null;
  const who = player.discordId ? `<@${player.discordId}>` : `**${player.name}**`;
  return pick(change > 0 ? PROMO_LINES : DEMOTE_LINES).replace('{who}', who).replace('{rank}', plainRank(lp.rank));
}

function winRate(r) {
  const total = r.win + r.lose;
  return total ? `${r.win}W ${r.lose}L · ${Math.round((r.win / total) * 100)}%` : '-';
}

// ---------- Announcements ----------
// lp (optional): { rank, before } — rank is the current rank in this game's queue, before is the saved rank prior to it.
function buildEmbed(player, game, lp) {
  const p = game.participants[0];
  const s = p.stats;
  const won = String(s.result || '').toUpperCase() === 'WIN';
  const [gameName, tagLine] = player.name.split('#');

  const len = game.game_length_second || 0;
  const duration = `${Math.floor(len / 60)}:${String(len % 60).padStart(2, '0')}`;
  const ratio = ((s.kill + s.assist) / Math.max(1, s.death)).toFixed(2);
  const cs = (s.minion_kill || 0) + (s.neutral_minion_kill || 0);
  const csMin = len ? (cs / (len / 60)).toFixed(1) : '0';
  const queue = isMayhem(game.game_type, game.game_map)
    ? '🌀 ARAM: Mayhem'
    : QUEUES[game.game_type] || titleCase(game.game_type || 'Unknown');
  const position = p.position ? ` · ${titleCase(p.position)}` : '';
  const profile = `https://op.gg/lol/summoners/${player.regionKey}/${encodeURIComponent(`${gameName}-${tagLine}`)}`;

  // OP.GG's created_at is when the game ENDED (checked: a recent game's created_at + length lands in the future).
  // <t:…> tags make Discord show the time in each viewer's own time zone.
  const endedAt = Math.floor(new Date(game.created_at).getTime() / 1000);
  const lines = [`**${p.champion_name}**${position}${len ? ` · ⏱️ ${duration}` : ''}`, `🕒 Ended <t:${endedAt}:t> · <t:${endedAt}:R>`];
  if (lp?.rank) {
    const now = rankScore(lp.rank);
    const was = lp.before ? rankScore(lp.before) : null;
    const diff = now != null && was != null ? now - was : null;
    lines.push('');
    if (diff) {
      const sign = diff > 0 ? '+' : '−';
      lines.push(`${diff > 0 ? '📈' : '📉'} **${sign}${Math.abs(diff)} LP**${lp.games > 1 ? ` (over ${lp.games} games)` : ''}`);
    }
    lines.push(rankName(lp.rank));
    const change = rankChange(lp);
    if (change > 0) lines.push('⬆️ **PROMOTED!**');
    else if (change < 0) lines.push('⬇️ **Demoted**');
  }

  const embed = new EmbedBuilder()
    .setAuthor({ name: player.name, url: profile, iconURL: lp?.rank?.image || undefined })
    .setTitle(`${won ? '✅ VICTORY' : '❌ DEFEAT'} · ${queue}`)
    .setColor(won ? 0x2ecc71 : 0xe74c3c)
    // Each embed needs its own URL: Discord merges embeds in one message that share a URL into a single card.
    .setURL(`${profile}?game=${encodeURIComponent(game.id)}`)
    .setDescription(lines.join('\n'))
    .addFields(
      { name: '⚔️ KDA', value: `${s.kill} / ${s.death} / ${s.assist}\n${ratio} KDA`, inline: true },
      { name: '🌾 CS', value: game.src === 'manual' ? '-' : `${cs}\n${csMin}/min`, inline: true },
      { name: '💥 Damage', value: Number(s.total_damage_dealt_to_champions || 0).toLocaleString(), inline: true },
    )
    .setFooter({
      text: game.src === 'client' ? 'Sent by Mayhem Helper' : game.src === 'manual' ? 'Logged by hand with /mayhem add' : `OP Score ${s.op_score != null ? s.op_score : '-'} · Data from OP.GG`,
    })
    .setTimestamp(new Date(endedAt * 1000));
  if (lp?.rank) embed.addFields({ name: '📊 Season', value: winRate(lp.rank), inline: true });
  if (p.augments?.length) embed.addFields({ name: '🎲 Augments', value: p.augments.map(augmentLabel).join('\n').slice(0, 1024) });
  const built = itemNames(p.items);
  if (built.length) embed.addFields({ name: '🛠️ Items', value: built.join(' · ').slice(0, 1024) });

  const champId = ddragon.byKey[String(p.champion_id)];
  if (ddragon.version && champId) {
    embed.setThumbnail(`https://ddragon.leagueoflegends.com/cdn/${ddragon.version}/img/champion/${champId}.png`);
  }
  return embed;
}

// ---------- Reuse, don't recreate ----------
// Another copy of the bot (on another PC, or with an empty data.json) may already have made a channel or board.
// Look for it first, so nothing gets made twice.
async function findChannel(name, { parentId, type = ChannelType.GuildText, topic } = {}) {
  const guild = await client.guilds.fetch(GUILD_ID);
  const all = await guild.channels.fetch();
  const matches = all
    .filter((c) => c && c.type === type && (c.name === name || (topic && c.topic === topic)))
    .filter((c) => parentId === undefined || c.parentId === parentId)
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)); // oldest first
  return matches.first() || null;
}

// The bot's own message in a channel whose first embed title starts with `prefix` (oldest one wins).
async function findBotMessage(channel, prefix) {
  const msgs = await channel.messages.fetch({ limit: 100 }).catch(() => null);
  if (!msgs) return null;
  return (
    [...msgs.values()]
      .filter((m) => m.author.id === client.user.id && m.embeds[0]?.title?.startsWith(prefix))
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))[0] || null
  );
}

// Edits a dashboard message in place: the saved one, else the one already in the channel, else a new one.
async function upsertBoard(channel, idKey, prefix, payload) {
  let msg = data[idKey] ? await channel.messages.fetch(data[idKey]).catch(() => null) : null;
  if (!msg) msg = await findBotMessage(channel, prefix);
  if (msg) {
    await msg.edit(payload);
  } else {
    msg = await channel.send(payload);
  }
  if (data[idKey] !== msg.id) {
    data[idKey] = msg.id;
    saveData();
  }
  return msg;
}

// True if the bot already posted a card for this game in the channel (checks the last 30 messages).
async function alreadyPosted(channel, gameId) {
  const msgs = await channel.messages.fetch({ limit: 30 }).catch(() => null);
  return !!msgs && [...msgs.values()].some((m) => m.author.id === client.user.id && m.embeds.some((e) => gameIdOf(e.url) === gameId));
}

// Category for players who were added by sign-up or /track (not permanent ones).
// Uses SIGNUP_CATEGORY_ID if set, otherwise creates "League watch – sign-ups" once and remembers it.
const SIGNUP_CATEGORY_NAME = 'League watch – sign-ups';
async function getSignupCategoryId() {
  if (process.env.SIGNUP_CATEGORY_ID) return process.env.SIGNUP_CATEGORY_ID;
  if (data.signupCategoryId && (await client.channels.fetch(data.signupCategoryId).catch(() => null))) {
    return data.signupCategoryId;
  }
  const found = await findChannel(SIGNUP_CATEGORY_NAME, { type: ChannelType.GuildCategory });
  if (found) {
    data.signupCategoryId = found.id;
    saveData();
    return found.id;
  }
  const guild = await client.guilds.fetch(GUILD_ID);
  const main = await client.channels.fetch(process.env.PLAYER_CATEGORY_ID).catch(() => null);
  const category = await guild.channels.create({
    name: 'League watch – sign-ups',
    type: ChannelType.GuildCategory,
    position: main ? main.position + 1 : undefined, // right under the permanent category
  });
  data.signupCategoryId = category.id;
  saveData();
  console.log(`Created category ${category.name}`);
  return category.id;
}

// Each player gets their own text channel: permanent players in PLAYER_CATEGORY_ID, everyone else in the sign-up category.
// If that isn't set or the channel can't be created, falls back to ANNOUNCE_CHANNEL_ID / the /track channel.
async function getPlayerChannel(player) {
  let categoryId = process.env.PLAYER_CATEGORY_ID;
  if (categoryId && !player.permanent) {
    categoryId = await getSignupCategoryId().catch((err) => {
      console.error("Couldn't set up the sign-up category:", err.message);
      return process.env.PLAYER_CATEGORY_ID;
    });
  }
  if (categoryId) {
    if (player.playerChannelId) {
      const existing = await client.channels.fetch(player.playerChannelId).catch(() => null);
      if (existing) {
        // Move channels that are in the wrong category (e.g. sign-ups made before the split).
        if (existing.parentId !== categoryId) {
          await existing.setParent(categoryId, { lockPermissions: true }).catch((err) =>
            console.error(`Couldn't move #${existing.name}:`, err.message),
          );
        }
        return existing;
      }
    }
    try {
      const guild = await client.guilds.fetch(GUILD_ID);
      const name = player.name.replace('#', '-').toLowerCase().replace(/[^\p{L}\p{N}-]+/gu, '-').slice(0, 90);
      const topic = `Wins and losses for ${player.name} (${player.regionKey.toUpperCase()})`;
      // Already made (by another copy of the bot)? Use it, and don't resend their history.
      const found = await findChannel(name, { topic });
      if (found) {
        player.playerChannelId = found.id;
        saveData();
        if (found.parentId !== categoryId) await found.setParent(categoryId, { lockPermissions: true }).catch(() => {});
        return found;
      }
      const channel = await guild.channels.create({
        name,
        type: ChannelType.GuildText,
        parent: categoryId,
        topic,
      });
      player.playerChannelId = channel.id;
      player.backfilled = false; // a fresh channel starts with their last 10 games
      saveData();
      console.log(`Created #${channel.name} for ${player.name}`);
      return channel;
    } catch (err) {
      console.error(`Couldn't create a channel for ${player.name} (bot needs Manage Channels):`, err.message);
    }
  }
  const channelId = ANNOUNCE_CHANNEL_ID || player.channelId;
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel) console.error(`Can't access channel ${channelId}. Check the bot can see it and send messages there.`);
  return channel;
}

const BACKFILL_COUNT = 10;
// Any mode, but only games with a real result (remakes come back as UNKNOWN).
const isAnnounceable = (g) => ['WIN', 'LOSE'].includes(String(g.participants?.[0]?.stats?.result).toUpperCase());
const startedAt = (g) => new Date(g.created_at).getTime();
const busy = new Set();

// ---------- ARAM: Mayhem detection ----------
// OP.GG's label for Mayhem isn't documented, so: anything named like Mayhem, or any Howling Abyss game that
// isn't plain ARAM. If that guesses wrong, set MAYHEM_GAME_TYPES in .env to the exact label(s) the bot logs.
const MAYHEM_TYPES = new Set(
  (process.env.MAYHEM_GAME_TYPES || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
);
function isMayhem(type, map) {
  const t = String(type || '').toUpperCase();
  if (/MAYHEM|KIWI/.test(t)) return true; // includes games from the Mayhem Helper and /mayhem add
  if (MAYHEM_TYPES.size) return MAYHEM_TYPES.has(t);
  return /HOWLING|ABYSS/i.test(String(map || '')) && t !== 'ARAM';
}

// Logs each new game type / map pair once, so unknown labels (like Mayhem's) are easy to spot.
function noteGameTypes(games) {
  data.seenGameTypes ??= [];
  for (const g of games) {
    const combo = `${g.game_type} @ ${g.game_map}`;
    if (data.seenGameTypes.includes(combo)) continue;
    data.seenGameTypes.push(combo);
    console.log(`New game type seen: ${combo}${isMayhem(g.game_type, g.game_map) ? ' (counted as Mayhem)' : ''}`);
  }
}

// Saves a compact copy of each game for the stats channel. Returns how many new games were added.
const GAME_HISTORY_LIMIT = 300;
const refreshQueue = new Set(); // ids of games whose already-posted cards need items/augments added

// Game id from a card's link (buildEmbed puts it in "?game=").
function gameIdOf(url) {
  try {
    return new URL(url).searchParams.get('game');
  } catch {
    return null;
  }
}
const embedChars = (embeds) =>
  embeds
    .map((e) => (e.toJSON ? e.toJSON() : e))
    .reduce(
      (t, e) =>
        t + (e.title?.length || 0) + (e.description?.length || 0) + (e.footer?.text?.length || 0) + (e.author?.name?.length || 0) +
        (e.fields || []).reduce((s, f) => s + f.name.length + f.value.length, 0),
      0,
    );

// Edits cards the bot already posted so they show items and augments.
// Looks through the last 100 messages in the player channels involved, #🌀-mayhem-stats and #🎆-highlights.
async function refreshPostedCards() {
  if (!data.cardsUpgradedV1) {
    // First run with items/augments: fix up everything saved so far.
    for (const p of Object.values(data.players)) for (const g of p.games || []) if (g.items?.length || g.aug?.length) refreshQueue.add(g.id);
    data.cardsUpgradedV1 = true;
    saveData();
  }
  if (!refreshQueue.size) return;
  const ids = new Set(refreshQueue);
  refreshQueue.clear();
  const byId = new Map();
  const channels = new Set([data.mayhemChannelId, data.highlightsChannelId].filter(Boolean));
  for (const p of Object.values(data.players)) {
    for (const g of p.games || []) {
      if (!ids.has(g.id)) continue;
      byId.set(g.id, g);
      if (p.playerChannelId) channels.add(p.playerChannelId);
    }
  }
  let edited = 0;
  for (const channelId of channels) {
    const channel = await client.channels.fetch(channelId).catch(() => null);
    const msgs = await channel?.messages.fetch({ limit: 100 }).catch(() => null);
    if (!msgs) continue;
    for (const msg of msgs.values()) {
      if (msg.author.id !== client.user.id || !msg.embeds.length) continue;
      let changed = false;
      const build = (withItems) =>
        msg.embeds.map((e) => {
          const g = byId.get(gameIdOf(e.url));
          if (!g) return e;
          const names = e.fields.map((f) => f.name);
          const add = [];
          if (g.aug?.length && !names.includes('🎲 Augments')) add.push({ name: '🎲 Augments', value: g.aug.map(augmentLabel).join('\n').slice(0, 1024) });
          const built = itemNames(g.items);
          if (withItems && built.length && !names.includes('🛠️ Items')) add.push({ name: '🛠️ Items', value: built.join(' · ').slice(0, 1024) });
          if (!add.length) return e;
          changed = true;
          return EmbedBuilder.from(e).addFields(add);
        });
      let embeds = build(true);
      // A message can hold 6,000 characters of embeds. The 10-game history post can run out of room, so drop items there.
      if (changed && embedChars(embeds) > 5900) {
        changed = false;
        embeds = build(false);
      }
      if (!changed || embedChars(embeds) > 5900) continue;
      await msg
        .edit({ embeds })
        .then(() => edited++)
        .catch((err) => console.error(`Couldn't update a card in #${channel.name}:`, err.message));
    }
  }
  if (edited) console.log(`Added items/augments to ${edited} posted message(s)`);
}
function recordGames(player, games) {
  noteGameTypes(games);
  player.games ??= [];
  const known = new Map(player.games.map((g) => [g.id, g]));
  let added = 0;
  for (const g of games) {
    if (!isAnnounceable(g)) continue;
    const p = g.participants[0];
    const s = p.stats;
    const old = known.get(g.id);
    if (old) {
      // Games saved before these fields existed: fill them in.
      if (old.team === undefined && p.team_key) { old.team = p.team_key; added++; }
      if (old.mk === undefined && s.largest_multi_kill != null) old.mk = s.largest_multi_kill;
      if (old.rk === undefined && s.op_score_rank != null) old.rk = s.op_score_rank;
      // Items/augments arriving for a game that's already been posted: save them and fix up the old card.
      if (old.items === undefined && p.items?.length) {
        old.items = p.items.filter((x) => x > 0);
        refreshQueue.add(g.id);
      }
      if (old.aug === undefined && p.augments?.length) {
        old.aug = p.augments;
        refreshQueue.add(g.id);
      }
      continue;
    }
    // Same game from another source (Mayhem Helper vs OP.GG): same champ, ended within 3 minutes.
    if (player.games.some((x) => x.champ === p.champion_name && Math.abs(x.at - startedAt(g)) < 180000)) continue;
    player.games.push({
      id: g.id,
      at: startedAt(g),
      win: String(s.result).toUpperCase() === 'WIN',
      champ: p.champion_name,
      pos: p.position || null,
      q: g.game_type,
      map: g.game_map || null,
      k: s.kill || 0,
      d: s.death || 0,
      a: s.assist || 0,
      cs: (s.minion_kill || 0) + (s.neutral_minion_kill || 0),
      dmg: s.total_damage_dealt_to_champions || 0,
      len: g.game_length_second || 0,
      team: p.team_key || null, // BLUE / RED, for duo and civil-war detection
      mk: s.largest_multi_kill || 0, // 5 = pentakill
      rk: s.op_score_rank ?? null, // 1 = best OP score in the game
      src: g.src || undefined, // 'client' = Mayhem Helper, 'manual' = /mayhem add
      items: p.items?.length ? p.items.filter((x) => x > 0) : undefined, // item ids at the end of the game
      aug: p.augments?.length ? p.augments : undefined, // Mayhem augment ids, in the order picked
    });
    added++;
  }
  if (added) {
    player.games.sort((x, y) => x.at - y.at);
    if (player.games.length > GAME_HISTORY_LIMIT) player.games = player.games.slice(-GAME_HISTORY_LIMIT);
  }
  return added;
}

// ---------- Pings ----------
// People who turned pings off (button in #add-your-account) still get @-mentioned, just without a notification.
const pingable = (...ids) => ids.flat().filter((id) => id && !data.noPing?.[id]);
const mentionOf = (player) => (player.discordId ? `<@${player.discordId}>` : `**${short(player.name)}**`);

// ---------- Streak callouts ----------
// Current win/loss streak up to and including this game.
function streakAt(player, gameId) {
  const list = player.games || [];
  const i = list.findIndex((g) => g.id === gameId);
  if (i < 0) return { win: false, n: 0 };
  let n = 0;
  for (let j = i; j >= 0 && list[j].win === list[i].win; j--) n++;
  return { win: list[i].win, n };
}
function tiltMeter(n) {
  const filled = Math.min(5, n);
  return `${'🟥'.repeat(filled)}${'⬜'.repeat(5 - filled)}${n >= 5 ? ' **MAX TILT**' : ''}`;
}
// Called out at 3, 5, 7, then every game from 10.
function streakLine(player, gameId) {
  const { win, n } = streakAt(player, gameId);
  if (!(n === 3 || n === 5 || n === 7 || n >= 10)) return null;
  const who = mentionOf(player);
  if (win) {
    if (n === 3) return `🔥 ${who} is **ON FIRE**, 3 wins in a row! ${'🔥'.repeat(3)}`;
    if (n === 5) return `🔥🔥 ${who} is **unstoppable**, 5 straight wins! Someone stop them!`;
    return `☄️ ${who} has won **${n} in a row**. Are we sure this isn't a smurf?`;
  }
  if (n === 3) return `🧊 ${who} has lost **3 in a row**. Maybe log off? 🧊\nTilt meter: ${tiltMeter(n)}`;
  if (n === 5) return `🥶 ${who} is on a **5 game losing streak**. Step away from the keyboard.\nTilt meter: ${tiltMeter(n)}`;
  return `🚨 ${who} has lost **${n} in a row**. Someone physically unplug their PC.\nTilt meter: ${tiltMeter(n)}`;
}

// ---------- Highlights ----------
// Big games (good or hilariously bad) also get posted in #🎆-highlights.
function highlightsOf(g) {
  const out = [];
  if (g.mk >= 5) out.push('🌟 **PENTAKILL!** 🌟');
  else if (g.mk === 4) out.push('💫 **QUADRA KILL!**');
  if (g.k >= 20) out.push(`🗡️ **${g.k} KILLS** in one game!`);
  if (g.d === 0 && g.k + g.a >= 15) out.push(`😇 **Flawless:** ${g.k}/0/${g.a}, not a single death!`);
  if (g.d >= 15) out.push(`💀 **${g.d} deaths.** An inting masterclass.`);
  return out;
}

async function ensureReadOnlyChannel(dataKey, name, topic, position) {
  const categoryId = process.env.PLAYER_CATEGORY_ID;
  if (!categoryId) return null;
  let channel = data[dataKey] ? await client.channels.fetch(data[dataKey]).catch(() => null) : null;
  if (!channel) {
    channel = await findChannel(name, { parentId: categoryId });
    if (channel) {
      data[dataKey] = channel.id;
      saveData();
    }
  }
  if (!channel) {
    const guild = await client.guilds.fetch(GUILD_ID);
    channel = await guild.channels.create({
      name,
      type: ChannelType.GuildText,
      parent: categoryId,
      topic,
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.SendMessages], allow: [PermissionFlagsBits.ViewChannel] },
        { id: client.user.id, allow: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.ViewChannel, PermissionFlagsBits.EmbedLinks] },
      ],
    });
    data[dataKey] = channel.id;
    saveData();
    console.log(`Created #${channel.name}`);
  }
  if (position != null && channel.position !== position) await channel.setPosition(position).catch(() => {});
  return channel;
}
const ensureHighlightsChannel = () =>
  ensureReadOnlyChannel('highlightsChannelId', '🎆-highlights', 'Pentakills, monster games and legendary int.', 6);

// ---------- Predictions ----------
// Anyone can call a player's NEXT game. A call only counts if it was made before that game started
// (OP.GG gives end time + length, so we know the start), so you can't bet after watching them win.
const BET_RIGHT = 10;
const BET_WRONG = -5;
function betButtons(key) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`bet:win:${key}`).setLabel('Next game: Win').setEmoji('🔮').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`bet:lose:${key}`).setLabel('Next game: Loss').setEmoji('🔮').setStyle(ButtonStyle.Danger),
  );
}
// Settles bets made before this game started. Returns a line for the game post, or null.
function settleBets(key, game) {
  const bets = data.bets?.[key];
  if (!bets) return null;
  const won = String(game.participants[0].stats.result).toUpperCase() === 'WIN';
  const start = startedAt(game) - (game.game_length_second || 0) * 1000;
  const right = [];
  const wrong = [];
  for (const [userId, bet] of Object.entries(bets)) {
    if (bet.at >= start) continue; // made mid-game: rolls over to the next one
    const correct = (bet.pick === 'win') === won;
    data.points ??= {};
    const s = (data.points[userId] ??= { pts: 0, right: 0, wrong: 0 });
    s.pts += correct ? BET_RIGHT : BET_WRONG;
    s[correct ? 'right' : 'wrong']++;
    // Streak of correct calls in a row, and this week's points (reset every Monday like the other awards).
    s.streak = correct ? (s.streak || 0) + 1 : 0;
    s.bestStreak = Math.max(s.bestStreak || 0, s.streak);
    const ws = weekStart();
    if (s.week?.start !== ws) {
      if (s.week) s.lastWeek = s.week; // kept for the weekly recap
      s.week = { start: ws, pts: 0, right: 0, wrong: 0 };
    }
    s.week.pts += correct ? BET_RIGHT : BET_WRONG;
    s.week[correct ? 'right' : 'wrong']++;
    (correct ? right : wrong).push(`<@${userId}>`);
    delete bets[userId];
  }
  if (!right.length && !wrong.length) return null;
  schedulePointsUpdate();
  return `🔮 **Predictions:** ${right.length ? `✅ ${right.join(' ')} (+${BET_RIGHT})` : ''}${right.length && wrong.length ? ' · ' : ''}${wrong.length ? `❌ ${wrong.join(' ')} (${BET_WRONG})` : ''}`;
}

async function handleBet(interaction) {
  const [, pick, ...rest] = interaction.customId.split(':');
  const key = rest.join(':');
  const p = data.players[key];
  if (!p) return interaction.reply({ content: "That account isn't on the watch any more.", ephemeral: true });
  if (pick === 'lose' && ownerOf(p) === interaction.user.id) {
    return interaction.reply({ content: "You can't bet on yourself losing. Nice try 😏", ephemeral: true });
  }
  data.bets ??= {};
  (data.bets[key] ??= {})[interaction.user.id] = { pick, at: Date.now() };
  saveData();
  schedulePointsUpdate(); // shows up under "open calls"
  await interaction.reply({
    content:
      `🔮 Locked in: **${short(p.name)}** will **${pick === 'win' ? 'WIN' : 'LOSE'}** their next game.\n` +
      `Right = +${BET_RIGHT} pts, wrong = ${BET_WRONG} pts. If they're already in a game, it counts for the one after. Click again to change your pick.`,
    ephemeral: true,
  });
}

// ---------- Points leaderboard ----------
// #🔮-predictions: all-time and weekly points, accuracy, streaks and everyone's open calls.
const ensurePointsChannel = () =>
  ensureReadOnlyChannel('pointsChannelId', '🔮-predictions', 'Prediction points leaderboard. Click 🔮 under any game post to play.', 5);

// Everyone with points, best first. scope 'all' or 'week' (this week's points only).
function pointsRanking(scope = 'all') {
  const ws = weekStart();
  return Object.entries(data.points || {})
    .map(([id, s]) => {
      const src = scope === 'week' ? (s.week?.start === ws ? s.week : { pts: 0, right: 0, wrong: 0 }) : s;
      const calls = src.right + src.wrong;
      return { id, pts: src.pts, right: src.right, wrong: src.wrong, calls, acc: calls ? src.right / calls : 0, streak: s.streak || 0, bestStreak: s.bestStreak || 0 };
    })
    .filter((r) => r.calls)
    .sort((a, b) => b.pts - a.pts || b.acc - a.acc || b.calls - a.calls);
}

function buildPointsBoard() {
  const medal = (i) => ['🥇', '🥈', '🥉'][i] || `**${i + 1}.**`;
  const row = (r, i) => `${medal(i)} <@${r.id}> · **${r.pts} pts** · ${r.right}✅ ${r.wrong}❌ (${pct(r.acc)})${r.streak >= 3 ? ` · 🔥${r.streak}` : ''}`;
  const all = pointsRanking('all');
  const week = pointsRanking('week');
  const MIN_CALLS = 5;
  const sharp = best(all.filter((r) => r.calls >= MIN_CALLS), (r) => r.acc + r.calls / 1e4);
  const hot = best(all.filter((r) => r.streak >= 2), (r) => r.streak);
  const record = best(all.filter((r) => r.bestStreak >= 2), (r) => r.bestStreak);
  const busiest = best(all, (r) => r.calls);
  const clown = worst(all.filter((r) => r.calls >= MIN_CALLS), (r) => r.acc - r.calls / 1e4);
  // Calls waiting on someone's next game.
  const open = Object.entries(data.bets || {})
    .flatMap(([key, bets]) => Object.entries(bets).map(([uid, b]) => ({ uid, b, p: data.players[key] })))
    .filter((x) => x.p)
    .sort((a, b) => b.b.at - a.b.at)
    .slice(0, 15)
    .map((x) => `<@${x.uid}> says **${short(x.p.name)}** will ${x.b.pick === 'win' ? '✅ win' : '❌ lose'}`);
  const now = Math.floor(Date.now() / 1000);
  return [
    new EmbedBuilder()
      .setTitle('🔮 Points Leaderboard · All Time')
      .setColor(0x8e44ad)
      .setDescription(
        (all.slice(0, 20).map(row).join('\n') || 'No predictions yet. Click 🔮 under any game post to make the first call!') +
          `\n\n**How it works:** click 🔮 **Next game: Win / Loss** under any game post. Right = **+${BET_RIGHT}**, wrong = **${BET_WRONG}**. ` +
          "It only counts if you called it before that game started. You can't bet on yourself to lose. Updated <t:" + now + ':R>',
      ),
    new EmbedBuilder()
      .setTitle('📅 This Week')
      .setColor(0x9b59b6)
      .setDescription(
        (week.slice(0, 10).map(row).join('\n') || 'No calls settled this week yet.') +
          `\nResets <t:${Math.floor((weekStart() + WEEK_MS) / 1000)}:R>`,
      )
      .addFields(
        { name: '🎯 Sharpest', value: sharp ? `<@${sharp.id}>\n${pct(sharp.acc)} over ${sharp.calls} calls` : `Needs ${MIN_CALLS}+ calls`, inline: true },
        { name: '🔥 Hot streak', value: hot ? `<@${hot.id}>\n${hot.streak} right in a row` : '-', inline: true },
        { name: '🏆 Best streak ever', value: record ? `<@${record.id}>\n${record.bestStreak} in a row` : '-', inline: true },
        { name: '🗳️ Most calls', value: busiest ? `<@${busiest.id}>\n${busiest.calls} calls` : '-', inline: true },
        { name: '🤡 Worst prophet', value: clown && clown !== sharp ? `<@${clown.id}>\n${pct(clown.acc)} right` : '-', inline: true },
      ),
    new EmbedBuilder()
      .setTitle('⏳ Open Calls')
      .setColor(0x6c5ce7)
      .setDescription(open.join('\n') || 'No open calls. Go make one!')
      .setFooter({ text: 'Settled automatically when that player finishes their next game.' }),
  ];
}

async function updatePointsChannel() {
  const channel = await ensurePointsChannel();
  if (!channel) return;
  await upsertBoard(channel, 'pointsMessageId', '🔮 Points Leaderboard', { content: '', embeds: buildPointsBoard(), allowedMentions: { parse: [] } });
}
let pointsTimer = null;
function schedulePointsUpdate() {
  clearTimeout(pointsTimer);
  pointsTimer = setTimeout(() => {
    updatePointsChannel().catch((err) => console.error("Couldn't update the points channel:", err.message));
  }, 5000);
}

// /points [user]: someone's prediction record.
async function handlePoints(interaction) {
  const user = interaction.options.getUser('user') || interaction.user;
  const self = user.id === interaction.user.id;
  const all = pointsRanking('all');
  const week = pointsRanking('week');
  const me = all.find((r) => r.id === user.id);
  const myWeek = week.find((r) => r.id === user.id);
  const open = Object.entries(data.bets || {})
    .filter(([key, bets]) => bets[user.id] && data.players[key])
    .map(([key, bets]) => `**${short(data.players[key].name)}** will ${bets[user.id].pick === 'win' ? '✅ win' : '❌ lose'}`);
  if (!me && !open.length) {
    return interaction.reply({
      content: `${self ? "You haven't" : `<@${user.id}> hasn't`} made any predictions yet. Click 🔮 under any game post to start.`,
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
  }
  const embed = new EmbedBuilder()
    .setTitle('🔮 Prediction record')
    .setColor(0x8e44ad)
    .setDescription(`<@${user.id}>`)
    .addFields(
      { name: '🏅 All time', value: me ? `**${me.pts} pts** · #${all.indexOf(me) + 1} of ${all.length}\n${me.right}✅ ${me.wrong}❌ (${pct(me.acc)})` : 'No settled calls yet', inline: true },
      { name: '📅 This week', value: myWeek ? `**${myWeek.pts} pts** · #${week.indexOf(myWeek) + 1} of ${week.length}\n${myWeek.right}✅ ${myWeek.wrong}❌` : 'Nothing settled yet', inline: true },
      { name: '🔥 Streak', value: me ? `${me.streak} right in a row now\nBest ever: ${me.bestStreak}` : '-', inline: true },
      { name: '⏳ Open calls', value: open.join('\n').slice(0, 1024) || 'None' },
    );
  await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
}

async function checkPlayer(key) {
  if (busy.has(key)) return; // /track and the poll loop could otherwise run the same player twice
  busy.add(key);
  try {
    const player = data.players[key];
    if (!player) return;
    const channel = await getPlayerChannel(player);
    if (!channel) return;

    const [gameName, tagLine] = player.name.split('#');
    // Fetch extra when backfilling so remakes being skipped still leaves 10 games.
    // First time (or players from before stats existed): grab 20 so the stats board has some history.
    const games = await opgg.listMatches(gameName, tagLine, player.regionKey, player.backfilled && player.games && player.itemsFetched ? 10 : 20);
    player.itemsFetched = true; // first check after the items update grabs 20, so older cards get items too
    if (recordGames(player, games) || refreshQueue.size) saveData();

    const fetchRanks = () =>
      opgg.getRanks(gameName, tagLine, player.regionKey).catch((err) => {
        console.error(`Couldn't get rank for ${player.name}:`, err.message);
        return null;
      });
    const snapshot = (ranks) => {
      if (!ranks) return;
      player.ranks = Object.fromEntries(
        Object.entries(ranks).map(([q, r]) => [q, { tier: r.tier, division: r.division, lp: r.lp }]),
      );
      // The first rank we ever saw, so the stats board can show LP gained/lost since tracking began.
      if (!player.startRanks) {
        player.startRanks = { ...player.ranks };
        player.startRanksAt = Date.now();
      }
    };

    // Channel already has game cards (another copy of the bot posted them): skip the 10-game history.
    if (!player.backfilled) {
      const recentMsgs = await channel.messages.fetch({ limit: 20 }).catch(() => null);
      if (recentMsgs && [...recentMsgs.values()].some((m) => m.author.id === client.user.id && m.embeds.some((e) => gameIdOf(e.url)))) {
        player.backfilled = true;
        player.lastSeenAt = games.length ? startedAt(games[0]) : Date.now();
        snapshot(await fetchRanks());
        saveData();
        return;
      }
    }

    // Games come newest first; send them oldest first.
    if (!player.backfilled) {
      const recent = games.filter(isAnnounceable).slice(0, BACKFILL_COUNT).reverse();
      const ranks = await fetchRanks();
      snapshot(ranks);

      const rankLines = ranks
        ? [['SOLORANKED', 'Solo/Duo'], ['FLEXRANKED', 'Flex']]
            .filter(([q]) => ranks[q])
            .map(([q, label]) => `**${label}:** ${rankName(ranks[q])} · ${winRate(ranks[q])}`)
        : [];
      const header = [
        `## 📜 ${player.name}`,
        ...(rankLines.length ? rankLines : ['Unranked']),
        recent.length ? `\nLast ${recent.length} games, oldest first:` : '\nNo recent games found.',
      ].join('\n');

      // Past games don't have LP info, so these show current rank only on the latest ranked game per queue.
      const latestRanked = {};
      for (const g of recent) if (RANK_QUEUE[g.game_type]) latestRanked[g.game_type] = g.id;
      const embeds = recent.map((g) => {
        const rank = latestRanked[g.game_type] === g.id ? ranks?.[RANK_QUEUE[g.game_type]] : null;
        return buildEmbed(player, g, rank ? { rank } : null);
      });
      // Discord allows up to 10 embeds per message.
      await channel.send({ content: header, embeds, allowedMentions: { users: [] } });
      // Finish with a congrats or an insult based on their most recent game.
      if (recent.length) {
        await channel.send({
          content: resultShout(player, recent[recent.length - 1]),
          components: [betButtons(key)],
          allowedMentions: { users: pingable(player.discordId) },
        });
      }
      player.backfilled = true;
      player.lastSeenAt = games.length ? startedAt(games[0]) : Date.now() - 60 * 60 * 1000;
      saveData();
      console.log(`Backfilled ${recent.length} games for ${player.name}`);
      return;
    }

    // Players added before rank tracking existed: save a starting rank so the next game shows LP change.
    if (!player.ranks) {
      snapshot(await fetchRanks());
      saveData();
    }

    // Older saves tracked by match id; fall back to when the player was added.
    const lastSeenAt = player.lastSeenAt ?? player.trackedAt ?? Date.now();
    const fresh = games.filter((g) => startedAt(g) > lastSeenAt);
    if (!fresh.length) return;

    const toSend = fresh.filter(isAnnounceable).reverse();

    // For ranked games, compare the rank now with the one saved last time to get the LP change.
    // If several games in one queue finished between checks, the change goes on the last one.
    let lpFor = {};
    if (toSend.some((g) => RANK_QUEUE[g.game_type])) {
      const ranks = await fetchRanks();
      if (ranks) {
        const count = {};
        for (const g of toSend) if (RANK_QUEUE[g.game_type]) count[g.game_type] = (count[g.game_type] || 0) + 1;
        for (const g of toSend) {
          const q = RANK_QUEUE[g.game_type];
          if (!q || !ranks[q]) continue;
          const isLast = toSend.filter((x) => x.game_type === g.game_type).pop() === g;
          lpFor[g.id] = isLast
            ? { rank: ranks[q], before: player.ranks?.[q], games: count[g.game_type] }
            : null;
        }
        snapshot(ranks);
      }
    }

    // Remember LP change per game for the stats board.
    for (const [id, lp] of Object.entries(lpFor)) {
      if (!lp?.before) continue;
      const entry = player.games?.find((g) => g.id === id);
      const diff = rankScore(lp.rank) - rankScore(lp.before);
      if (entry && Number.isFinite(diff)) entry.lp = diff;
    }

    player.lastSeenAt = Math.max(...fresh.map(startedAt));
    saveData();

    for (const game of toSend) {
      // Not saved = the same game already came in from the Mayhem Helper and was posted then.
      if (!player.games?.some((g) => g.id === game.id)) continue;
      await announceGame(player, key, channel, game, lpFor[game.id]);
    }
    saveData(); // bets settled above
  } finally {
    busy.delete(key);
  }
}

// One game post in the player's channel, plus a copy in #🎆-highlights for big games.
async function announceGame(player, key, channel, game, lp) {
  if (await alreadyPosted(channel, game.id)) return; // another copy of the bot got there first
  // Promotion/demotion line wins; otherwise a congrats or insult for the win/loss.
  const shout = rankShout(player, lp) || resultShout(player, game);
  const stored = player.games?.find((g) => g.id === game.id);
  const highlights = stored ? highlightsOf(stored) : [];
  const extra = [...highlights, streakLine(player, game.id), settleBets(key, game)].filter(Boolean);
  const embed = buildEmbed(player, game, lp);
  const content = [shout, ...extra].join('\n');
  await channel.send({
    content,
    embeds: [embed],
    components: [betButtons(key)],
    allowedMentions: { users: pingable(player.discordId) },
  });
  console.log(`Announced ${game.id} for ${player.name}`);
  if (isMayhem(game.game_type, game.game_map)) await mayhemFeed(content, embed);
  if (highlights.length) {
    const hl = await ensureHighlightsChannel().catch(() => null);
    await hl
      ?.send({ content: `${mentionOf(player)}\n${highlights.join('\n')}`, embeds: [embed], allowedMentions: { users: pingable(player.discordId) } })
      .catch((err) => console.error("Couldn't post highlight:", err.message));
  }
}

// ---------- Rank roles ----------
// One role per tier. Each linked Discord user gets the role for the highest Solo/Duo rank across their accounts.
const ROLE_COLORS = {
  IRON: 0x5e5552, BRONZE: 0x8c5a3c, SILVER: 0x9aa4af, GOLD: 0xd4a82a, PLATINUM: 0x2fa89b,
  EMERALD: 0x1fae5a, DIAMOND: 0x5a8fe6, MASTER: 0x9d4dc9, GRANDMASTER: 0xd9363e, CHALLENGER: 0xf4c874,
};

async function ensureRankRoles(guild) {
  await guild.roles.fetch();
  data.rankRoles = data.rankRoles || {};
  // Create highest first: new roles land at the bottom, so Iron ends up lowest and Challenger highest.
  for (const tier of [...TIERS].reverse()) {
    let role = data.rankRoles[tier] && guild.roles.cache.get(data.rankRoles[tier]);
    if (!role) role = guild.roles.cache.find((r) => r.name === titleCase(tier));
    if (!role) {
      role = await guild.roles.create({
        name: titleCase(tier),
        color: ROLE_COLORS[tier],
        hoist: true, // list members by rank in the sidebar
        mentionable: false,
        reason: 'League rank role',
      });
      console.log(`Created role ${role.name}`);
    }
    data.rankRoles[tier] = role.id;
  }
  saveData();
}

async function syncRankRoles() {
  const guild = await client.guilds.fetch(GUILD_ID);
  if (!data.rankRoles || TIERS.some((t) => !guild.roles.cache.has(data.rankRoles[t]))) await ensureRankRoles(guild);
  const rankRoleIds = new Set(Object.values(data.rankRoles));

  // Best Solo/Duo rank per Discord user.
  const best = {};
  for (const p of Object.values(data.players)) {
    if (!p.discordId) continue;
    best[p.discordId] ??= null;
    const solo = p.ranks?.SOLORANKED;
    if (solo && (!best[p.discordId] || rankScore(solo) > rankScore(best[p.discordId]))) best[p.discordId] = solo;
  }
  // Also clean up anyone who still has a rank role but no longer has a linked account.
  for (const id of data.rankRoleHolders || []) best[id] ??= null;

  for (const [userId, rank] of Object.entries(best)) {
    // force: the bot doesn't receive member-update events, so its cached copy never shows roles it just added.
    const member = await guild.members.fetch({ user: userId, force: true }).catch(() => null);
    if (!member) continue;
    const want = rank ? data.rankRoles[rank.tier] : null;
    const remove = member.roles.cache.filter((r) => rankRoleIds.has(r.id) && r.id !== want);
    try {
      if (remove.size) await member.roles.remove(remove, 'Rank changed');
      if (want && !member.roles.cache.has(want)) {
        await member.roles.add(want, 'League rank');
        console.log(`Gave ${member.user.tag} the ${titleCase(rank.tier)} role`);
      }
    } catch (err) {
      console.error(`Couldn't update rank role for ${member.user.tag} (bot's role must be above the rank roles):`, err.message);
    }
  }
  data.rankRoleHolders = Object.entries(best).filter(([, r]) => r).map(([id]) => id);
  saveData();
}

// ---------- Stats channel ----------
// One read-only channel with a dashboard the bot edits after every check (edits don't ping anyone).
// Everything except the rank ladder covers THIS WEEK only (from Monday 00:00 UK time), so every week is a
// fresh race and lower-ranked players get as much of a shot at the awards as anyone.
const MIN_GAMES = 3; // minimum games to qualify for an average-based award

const ensureStatsChannel = () =>
  ensureReadOnlyChannel('statsChannelId', '📊-league-stats', 'This week on the watch. Awards reset every Monday.', 2);

const fmt = (n) => Math.round(n).toLocaleString('en-GB');
const short = (name) => name.split('#')[0];
const hours = (sec) => `${(sec / 3600).toFixed(1)}h`;
const pct = (x) => `${Math.round(x * 100)}%`;
const mins = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const signed = (n) => `${n > 0 ? '+' : ''}${fmt(n)}`;
const best = (list, f) => (list.length ? list.reduce((a, b) => (f(b) > f(a) ? b : a)) : null);
const worst = (list, f) => (list.length ? list.reduce((a, b) => (f(b) < f(a) ? b : a)) : null);
const lines = (list) => list.filter(Boolean).join('\n');

function streakOf(games) {
  if (!games.length) return { win: false, n: 0 };
  const last = games[games.length - 1].win;
  let n = 0;
  for (let i = games.length - 1; i >= 0 && games[i].win === last; i--) n++;
  return { win: last, n };
}
function longestStreak(games, win) {
  let top = 0;
  let run = 0;
  for (const g of games) {
    run = g.win === win ? run + 1 : 0;
    top = Math.max(top, run);
  }
  return top;
}
// Hour of day (UK time, since everyone is on EUW) for "night owl" stats.
const TZ = 'Europe/London';
const ukHour = (ms) => Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: TZ }).format(ms));

// Monday 00:00 UK time of the week that contains ms.
function weekStart(ms = Date.now()) {
  const parts = (t) =>
    Object.fromEntries(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23', weekday: 'short',
      })
        .formatToParts(t)
        .map((x) => [x.type, x.value]),
    );
  const p = parts(ms);
  const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday);
  const guess = Date.UTC(+p.year, +p.month - 1, +p.day - dow); // that Monday, 00:00 UTC
  const q = parts(guess);
  const offset = Date.UTC(+q.year, +q.month - 1, +q.day, +q.hour, +q.minute) - guess; // UK time minus UTC
  return guess - offset;
}
const WEEK_MS = 7 * 86400 * 1000;

// LP gained/lost in Solo/Duo since the bot first saw this player's rank.
function lpSinceStart(p) {
  const now = p.ranks?.SOLORANKED;
  const start = p.startRanks?.SOLORANKED;
  if (!now || !start) return 0;
  return (rankScore(now) ?? 0) - (rankScore(start) ?? 0);
}
// LP gained/lost in Solo/Duo since Monday (or since they were added, if that was this week).
function lpThisWeek(p) {
  const now = p.ranks?.SOLORANKED;
  const base = p.weekRanks?.SOLORANKED || p.startRanks?.SOLORANKED;
  if (!now || !base) return 0;
  return (rankScore(now) ?? 0) - (rankScore(base) ?? 0);
}

// Every player with their games cut down to [from, to).
function viewFor(from, to = Infinity) {
  return Object.entries(data.players).map(([key, p]) => ({
    ...p,
    key,
    lpWeek: lpThisWeek(p),
    games: (p.games || []).filter((g) => g.at >= from && g.at < to),
  }));
}

function playerSummary(p) {
  const g = p.games || [];
  const sum = (list, f) => list.reduce((t, x) => t + f(x), 0);
  const wins = g.filter((x) => x.win).length;
  const time = sum(g, (x) => x.len);
  const deaths = sum(g, (x) => x.d);
  // Supports don't farm, so leave their games out of CS stats.
  const farmGames = g.filter((x) => x.pos !== 'SUPPORT');
  const farmTime = sum(farmGames, (x) => x.len);
  const champs = {};
  for (const x of g) champs[x.champ] = (champs[x.champ] || 0) + 1;
  const [mainChamp, mainCount] = Object.entries(champs).sort((a, b) => b[1] - a[1])[0] || [null, 0];
  return {
    p,
    games: g.length,
    wins,
    losses: g.length - wins,
    wr: g.length ? wins / g.length : 0,
    kda: (sum(g, (x) => x.k) + sum(g, (x) => x.a)) / Math.max(1, deaths),
    killsPer: g.length ? sum(g, (x) => x.k) / g.length : 0,
    assistsPer: g.length ? sum(g, (x) => x.a) / g.length : 0,
    deathsPer: g.length ? deaths / g.length : 0,
    dmgPer: g.length ? sum(g, (x) => x.dmg) / g.length : 0,
    csMin: farmTime ? sum(farmGames, (x) => x.cs) / (farmTime / 60) : null,
    avgLen: g.filter((x) => x.len).length ? time / g.filter((x) => x.len).length : 0,
    time,
    lp: p.lpWeek ?? lpSinceStart(p),
    streak: streakOf(g),
    bestWinStreak: longestStreak(g, true),
    worstLossStreak: longestStreak(g, false),
    uniqueChamps: Object.keys(champs).length,
    champs,
    mainChamp,
    mainShare: g.length ? mainCount / g.length : 0,
    gray: g.filter((x) => x.d >= 10).length,
    clean: g.filter((x) => x.d <= 1).length,
    mvps: g.filter((x) => x.rk === 1).length,
    nightGames: g.filter((x) => ukHour(x.at) < 6).length,
    today: g.filter((x) => x.at > Date.now() - 24 * 3600 * 1000).length,
    aram: g.filter((x) => x.q === 'ARAM').length,
    lastAt: g.length ? g[g.length - 1].at : 0,
  };
}

// Games where 2+ tracked accounts were on the same team.
// pairs: win/loss record for every pair of accounts. groups: each team-up, as a list of { p, g }.
function teamUps(players) {
  const byGame = {};
  for (const p of players) for (const g of p.games || []) (byGame[g.id] ??= []).push({ p, g });
  const pairs = {};
  const groups = [];
  for (const members of Object.values(byGame)) {
    const sides = {};
    for (const m of members) (sides[m.g.team || 'SAME'] ??= []).push(m);
    for (const side of Object.values(sides)) {
      if (side.length < 2) continue;
      groups.push(side);
      for (let i = 0; i < side.length; i++) {
        for (let j = i + 1; j < side.length; j++) {
          const names = [side[i].p.name, side[j].p.name].sort();
          const r = (pairs[names.join('+')] ??= { names, w: 0, l: 0 });
          if (side[0].g.win) r.w++;
          else r.l++;
        }
      }
    }
  }
  const list = Object.values(pairs).map((r) => ({ ...r, n: r.w + r.l, wr: r.w / (r.w + r.l) }));
  return { pairs: list, groups };
}
const pairName = (r) => r.names.map(short).join(' + ');

// The whole board for games in [from, to). Returns the dashboard pages plus pieces the recap and /profile reuse.
function buildBoard(from, to = Infinity, label = 'This Week') {
  const players = viewFor(from, to);
  const rows = players.map(playerSummary);
  const all = players.flatMap((p) => p.games.map((g) => ({ ...g, who: p.name })));
  const q = rows.filter((r) => r.games >= MIN_GAMES); // qualified for average-based awards
  const now = Math.floor(Date.now() / 1000);
  const holders = []; // { name, label, value } for /profile
  const award = (emoji, title, r, value) => {
    if (!r) return null;
    holders.push({ name: r.p.name, label: `${emoji} ${title}`, value });
    return `${emoji} **${title}:** ${short(r.p.name)} · ${value}`;
  };
  const rec = (emoji, title, g, value) => {
    if (!g) return null;
    holders.push({ name: g.who, label: `${emoji} ${title}`, value: `${g.champ} · ${value}` });
    return `${emoji} **${title}:** ${short(g.who)} on ${g.champ} · ${value}`;
  };
  const { pairs } = teamUps(players);
  const duoPool = pairs.filter((r) => r.n >= MIN_GAMES);
  const bestDuo = best(duoPool, (r) => r.wr + r.n / 1000); // more games breaks ties
  const worstDuo = worst(duoPool, (r) => r.wr - r.n / 1000);
  const weekLabel = `<t:${Math.floor(from / 1000)}:D>`;

  // 1. Rank ladder (current rank; trend is this week's LP)
  const ladder = [...players]
    .sort((a, b) => (rankScore(b.ranks?.SOLORANKED || {}) ?? -1) - (rankScore(a.ranks?.SOLORANKED || {}) ?? -1))
    .slice(0, 25)
    .map((p, i) => {
      const r = p.ranks?.SOLORANKED;
      const medal = ['🥇', '🥈', '🥉'][i] || `**${i + 1}.**`;
      const trend = p.lpWeek ? ` (${p.lpWeek > 0 ? '📈' : '📉'} ${signed(p.lpWeek)} this week)` : '';
      return `${medal} **${short(p.name)}** · ${r ? rankName(r) : '❔ Unranked'}${trend}`;
    });
  const ladderEmbed = new EmbedBuilder()
    .setTitle('🏆 Solo/Duo Ladder')
    .setColor(0xf1c40f)
    .setDescription(ladder.join('\n') || 'Nobody on the watch yet.');

  // 2. Everyone combined, this week
  const wins = all.filter((g) => g.win).length;
  const tot = (f) => all.reduce((t, g) => t + f(g), 0);
  const totLp = players.reduce((t, p) => t + p.lpWeek, 0);
  const today = all.filter((g) => g.at > Date.now() - 24 * 3600 * 1000);
  const champCounts = {};
  for (const g of all) champCounts[g.champ] = (champCounts[g.champ] || 0) + 1;
  const topChamp = Object.entries(champCounts).sort((a, b) => b[1] - a[1])[0];
  const totalsEmbed = new EmbedBuilder()
    .setTitle('📊 This Week, Everyone Combined')
    .setColor(0x5865f2)
    .setDescription(
      `Week of ${weekLabel} · resets <t:${Math.floor((from + WEEK_MS) / 1000)}:R>\n` +
        `${players.length} accounts on the watch · ${fmt(all.length)} games this week · updated <t:${now}:R>`,
    )
    .addFields(
      { name: '🎮 Games', value: `${fmt(all.length)}\n${wins}W ${all.length - wins}L · ${all.length ? pct(wins / all.length) : '0%'}`, inline: true },
      { name: '⚔️ K / D / A', value: `${fmt(tot((g) => g.k))} / ${fmt(tot((g) => g.d))} / ${fmt(tot((g) => g.a))}\n${((tot((g) => g.k) + tot((g) => g.a)) / Math.max(1, tot((g) => g.d))).toFixed(2)} KDA`, inline: true },
      { name: '⏳ Time played', value: `${hours(tot((g) => g.len))}\nthat's ${(tot((g) => g.len) / 86400).toFixed(1)} days`, inline: true },
      { name: '💥 Damage', value: fmt(tot((g) => g.dmg)), inline: true },
      { name: '🌾 Minions killed', value: fmt(tot((g) => g.cs)), inline: true },
      { name: '📈 Solo/Duo LP', value: `${signed(totLp)} LP\nthis week`, inline: true },
      { name: '📅 Last 24h', value: `${today.length} games · ${today.filter((g) => g.win).length}W ${today.filter((g) => !g.win).length}L`, inline: true },
      { name: '⭐ Most played champ', value: topChamp ? `${topChamp[0]} (${topChamp[1]} games)` : '-', inline: true },
      { name: '💀 Gray screens', value: `${fmt(tot((g) => g.d))} deaths\n≈ ${hours(tot((g) => g.d) * 30)} spent dead`, inline: true },
    );

  // 3. Hall of Fame
  const kdaKing = best(q, (r) => r.kda);
  const winner = best(q, (r) => r.wr);
  const dmg = best(q, (r) => r.dmgPer);
  const farmers = q.filter((r) => r.csMin != null);
  const farmer = best(farmers, (r) => r.csMin);
  const killer = best(q, (r) => r.killsPer);
  const helper = best(q, (r) => r.assistsPer);
  const hot = best(rows.filter((r) => r.streak.win && r.streak.n >= 2), (r) => r.streak.n);
  const everStreak = best(rows.filter((r) => r.bestWinStreak >= 3), (r) => r.bestWinStreak);
  const printer = best(rows.filter((r) => r.lp > 0), (r) => r.lp);
  const untouchable = best(rows.filter((r) => r.clean), (r) => r.clean);
  const mvp = best(rows.filter((r) => r.mvps), (r) => r.mvps);
  const fameEmbed = new EmbedBuilder()
    .setTitle(`🏅 Hall of Fame · ${label}`)
    .setColor(0x2ecc71)
    .setDescription(
      lines([
        award('👑', 'KDA King', kdaKing, `${kdaKing?.kda.toFixed(2)} KDA`),
        award('🎯', 'Best Win Rate', winner, `${pct(winner?.wr || 0)} (${winner?.wins}W ${winner?.losses}L)`),
        award('💥', 'Damage Dealer', dmg, `${fmt(dmg?.dmgPer || 0)} per game`),
        award('🗡️', 'Bloodthirsty', killer, `${killer?.killsPer.toFixed(1)} kills per game`),
        award('🤝', 'Team Player', helper, `${helper?.assistsPer.toFixed(1)} assists per game`),
        award('🌾', 'Professional Farmer', farmer, `${farmer?.csMin.toFixed(1)} CS/min`),
        award('⭐', 'MVP Machine', mvp, `best OP score in ${mvp?.mvps} game${mvp?.mvps === 1 ? '' : 's'}`),
        award('🛡️', 'Untouchable', untouchable, `${untouchable?.clean} games with 0-1 deaths`),
        award('🔥', 'On Fire', hot, `${hot?.streak.n} wins in a row right now`),
        award('🚂', 'Longest Win Streak', everStreak, `${everStreak?.bestWinStreak} in a row`),
        award('📈', 'LP Printer', printer, `+${printer?.lp} LP`),
        bestDuo ? `💞 **Duo of the Week:** ${pairName(bestDuo)} · ${bestDuo.w}W ${bestDuo.l}L (${pct(bestDuo.wr)})` : null,
      ]) || 'Not enough games yet this week.',
    );
  if (bestDuo) for (const n of bestDuo.names) holders.push({ name: n, label: '💞 Duo of the Week', value: pairName(bestDuo) });

  // 4. Hall of Shame
  const feeder = best(q, (r) => r.deathsPer);
  const loser = worst(q, (r) => r.wr);
  const grayest = best(rows.filter((r) => r.gray), (r) => r.gray);
  const lowFarm = worst(farmers, (r) => r.csMin);
  const tilted = best(rows.filter((r) => !r.streak.win && r.streak.n >= 2), (r) => r.streak.n);
  const everTilt = best(rows.filter((r) => r.worstLossStreak >= 3), (r) => r.worstLossStreak);
  const donor = worst(rows.filter((r) => r.lp < 0), (r) => r.lp);
  const lowKda = worst(q, (r) => r.kda);
  const shameEmbed = new EmbedBuilder()
    .setTitle(`🤡 Hall of Shame · ${label}`)
    .setColor(0xe74c3c)
    .setDescription(
      lines([
        award('🪦', 'Chief Feeder', feeder, `${feeder?.deathsPer.toFixed(1)} deaths per game`),
        award('🤡', 'Free Win for the Enemy', loser !== winner ? loser : null, `${pct(loser?.wr || 0)} win rate`),
        award('📉', 'Worst KDA', lowKda !== kdaKing ? lowKda : null, `${lowKda?.kda.toFixed(2)} KDA`),
        award('⚰️', 'Gray Screen Enjoyer', grayest, `${grayest?.gray} games with 10+ deaths`),
        award('🥬', 'Allergic to Minions', lowFarm !== farmer ? lowFarm : null, `${lowFarm?.csMin?.toFixed(1)} CS/min`),
        award('🧊', 'Absolutely Tilted', tilted, `${tilted?.streak.n} losses in a row right now`),
        award('🕳️', 'Worst Losing Streak', everTilt, `${everTilt?.worstLossStreak} in a row`),
        award('💸', 'LP Donor', donor, `${donor?.lp} LP`),
        worstDuo && worstDuo !== bestDuo
          ? `💔 **Cursed Duo:** ${pairName(worstDuo)} · ${worstDuo.w}W ${worstDuo.l}L (${pct(worstDuo.wr)})`
          : null,
      ]) || 'Nobody to shame yet this week... give it time.',
    );

  // 5. Fun facts
  const noLifer = best(rows.filter((r) => r.time), (r) => r.time);
  const owl = best(rows.filter((r) => r.nightGames), (r) => r.nightGames);
  const grinder = best(rows.filter((r) => r.today >= 3), (r) => r.today);
  const oneTrick = best(rows.filter((r) => r.games >= 5 && r.mainShare >= 0.3), (r) => r.mainShare);
  const ocean = best(rows.filter((r) => r.games >= 5), (r) => r.uniqueChamps);
  const aramAndy = best(rows.filter((r) => r.aram >= 3), (r) => r.aram);
  const speed = worst(q, (r) => r.avgLen);
  const marathon = best(q, (r) => r.avgLen);
  // Missing in Action looks at all games, not just this week.
  const lastPlayed = Object.values(data.players)
    .filter((p) => p.games?.length)
    .map((p) => ({ p, lastAt: p.games[p.games.length - 1].at }));
  const mia = worst(lastPlayed, (r) => r.lastAt);
  const funEmbed = new EmbedBuilder()
    .setTitle(`🎲 Fun Facts · ${label}`)
    .setColor(0x1abc9c)
    .setDescription(
      lines([
        award('🛌', 'Touch Grass Award', noLifer, `${hours(noLifer?.time || 0)} played`),
        award('📅', 'Grinder of the Day', grinder, `${grinder?.today} games in the last 24h`),
        award('🦉', 'Night Owl', owl, `${owl?.nightGames} games between midnight and 6am`),
        award('🎭', 'One-Trick Pony', oneTrick, `${pct(oneTrick?.mainShare || 0)} of games on ${oneTrick?.mainChamp}`),
        award('🌈', 'Champion Ocean', ocean !== oneTrick ? ocean : null, `${ocean?.uniqueChamps} different champs`),
        award('❄️', 'ARAM Andy', aramAndy, `${aramAndy?.aram} ARAM games`),
        award('⚡', 'Speedrunner', speed, `games average ${mins(speed?.avgLen || 0)}`),
        award('🐌', 'Marathon Runner', marathon !== speed ? marathon : null, `games average ${mins(marathon?.avgLen || 0)}`),
        mia && Date.now() - mia.lastAt > 3 * 86400 * 1000
          ? award('👻', 'Missing in Action', mia, `last game <t:${Math.floor(mia.lastAt / 1000)}:R>`)
          : null,
      ]) || 'Not enough games yet this week.',
    )
    .setFooter({ text: `Average-based awards need at least ${MIN_GAMES} games this week` });

  // 6. Single-game records
  const mostKills = best(all, (g) => g.k);
  const mostDeaths = best(all, (g) => g.d);
  const mostAssists = best(all, (g) => g.a);
  const bigDmg = best(all, (g) => g.dmg);
  const longest = best(all, (g) => g.len);
  const fastWin = worst(all.filter((g) => g.win && g.len > 600), (g) => g.len);
  const perfect = best(all.filter((g) => g.d === 0 && g.k + g.a >= 5), (g) => g.k + g.a);
  const bigCs = best(all, (g) => g.cs);
  const multi = best(all.filter((g) => g.mk >= 3), (g) => g.mk);
  const multiName = { 3: 'Triple kill', 4: 'Quadra kill', 5: 'PENTAKILL' };
  const recordsEmbed = new EmbedBuilder()
    .setTitle(`📜 Records · ${label}`)
    .setColor(0x9b59b6)
    .setDescription(
      lines([
        rec('🗡️', 'Most kills', mostKills, `${mostKills?.k} kills`),
        rec('🤝', 'Most assists', mostAssists, `${mostAssists?.a} assists`),
        rec('💥', 'Most damage', bigDmg, fmt(bigDmg?.dmg || 0)),
        rec('🌾', 'Most CS', bigCs, `${bigCs?.cs} CS`),
        rec('🌟', 'Biggest multikill', multi, multiName[Math.min(5, multi?.mk || 3)]),
        rec('😇', 'Best deathless game', perfect, `${perfect?.k}/0/${perfect?.a}`),
        rec('⚡', 'Fastest win', fastWin, mins(fastWin?.len || 0)),
        rec('🐌', 'Longest game', longest, mins(longest?.len || 0)),
        rec('💀', 'Most deaths', mostDeaths, `${mostDeaths?.d} deaths 😂`),
      ]) || 'No games yet this week.',
    );

  // 7. Everyone at a glance
  const table = rows
    .filter((r) => r.games)
    .sort((a, b) => b.wr - a.wr || b.games - a.games)
    .slice(0, 25)
    .map((r) => {
      const name = short(r.p.name).slice(0, 16).padEnd(16);
      return `${name} ${`${r.wins}-${r.losses}`.padStart(7)} ${pct(r.wr).padStart(4)} ${r.kda.toFixed(2).padStart(5)}`;
    });
  const tableEmbed = new EmbedBuilder()
    .setTitle(`👥 Everyone · ${label}`)
    .setColor(0x3498db)
    .setDescription(
      table.length
        ? `\`\`\`\n${'Player'.padEnd(16)} ${'W-L'.padStart(7)} ${'WR'.padStart(4)} ${'KDA'.padStart(5)}\n${table.join('\n')}\n\`\`\``
        : 'No games yet this week.',
    );

  // 8. Predictions: top 5 here, the full leaderboard has its own channel.
  const prophets = pointsRanking('all')
    .slice(0, 5)
    .map((r, i) => `${['🥇', '🥈', '🥉'][i] || `**${i + 1}.**`} <@${r.id}> · **${r.pts} pts** (${r.right}✅ ${r.wrong}❌)`);
  const predEmbed = new EmbedBuilder()
    .setTitle('🔮 Prediction Leaderboard')
    .setColor(0x8e44ad)
    .setDescription(
      `${prophets.join('\n') || 'No predictions yet.'}\n\n` +
        `Full leaderboard: ${data.pointsChannelId ? `<#${data.pointsChannelId}>` : '#🔮-predictions'} · your own score: \`/points\`\n` +
        `Click 🔮 under any game post to call that player's **next** game. Right +${BET_RIGHT} pts, wrong ${BET_WRONG}.`,
    );

  return {
    // Two messages so neither goes over Discord's 6,000-character limit per message.
    pages: [
      [ladderEmbed, totalsEmbed, tableEmbed, predEmbed],
      [fameEmbed, shameEmbed, funEmbed, recordsEmbed],
    ],
    fameEmbed,
    shameEmbed,
    holders,
    rows,
    all,
    pairs,
  };
}

const buildStatsEmbeds = () => buildBoard(weekStart()).pages;

async function updateStatsChannel() {
  const channel = await ensureStatsChannel();
  if (!channel) return;
  const pages = buildStatsEmbeds();
  // Older versions kept a single message id.
  if (data.statsMessageId && !data.statsMessageIds) data.statsMessageIds = [data.statsMessageId];
  data.statsMessageIds ??= [];
  // Each page is found by its first embed's title if the saved id is missing.
  const prefixes = ['🏆 Solo/Duo Ladder', '🏅 Hall of Fame'];
  for (let i = 0; i < pages.length; i++) {
    const payload = { content: '', embeds: pages[i], allowedMentions: { parse: [] } };
    const id = data.statsMessageIds[i];
    let existing = id ? await channel.messages.fetch(id).catch(() => null) : null;
    // The weekly recap also has a Hall of Fame, so only reuse a message with no text above it.
    if (!existing) {
      const found = await findBotMessage(channel, prefixes[i]);
      if (found && !found.content) existing = found;
    }
    if (existing) await existing.edit(payload);
    else existing = await channel.send(payload);
    if (data.statsMessageIds[i] !== existing.id) {
      data.statsMessageIds[i] = existing.id;
      saveData();
    }
  }
}

// ---------- Weekly recap ----------
// The first check after Monday 00:00 UK time posts last week's results, then the board starts fresh.
function buildRecap(from, to) {
  const board = buildBoard(from, to, 'Last Week');
  const { rows, all, pairs } = board;
  const played = rows.filter((r) => r.games);
  const q = played.filter((r) => r.games >= MIN_GAMES);
  const wins = all.filter((g) => g.win).length;
  const item = (emoji, title, who, value) => (who ? `${emoji} **${title}:** ${who} · ${value}` : null);
  const gainer = best(played.filter((r) => r.lp > 0), (r) => r.lp);
  const loser = worst(played.filter((r) => r.lp < 0), (r) => r.lp);
  const grinder = best(played, (r) => r.games);
  const topWr = best(q, (r) => r.wr);
  const lowKda = worst(q, (r) => r.kda);
  const hot = best(played.filter((r) => r.bestWinStreak >= 2), (r) => r.bestWinStreak);
  const cold = best(played.filter((r) => r.worstLossStreak >= 2), (r) => r.worstLossStreak);
  const duo = best(pairs.filter((r) => r.n >= MIN_GAMES), (r) => r.wr + r.n / 1000);
  const goty = best(all, (g) => g.k * 2 + g.a - g.d * 2 + (g.win ? 5 : 0));
  // Most prediction points in that week.
  const prophet = best(
    Object.entries(data.points || {})
      .map(([id, p]) => ({ id, w: [p.week, p.lastWeek].find((x) => x?.start === from) }))
      .filter((x) => x.w && x.w.right + x.w.wrong),
    (x) => x.w.pts,
  );
  // Player of the week: most LP gained, or best win rate if nobody gained LP.
  const potw = gainer || topWr;

  const recap = new EmbedBuilder()
    .setTitle('🗓️ Weekly Recap')
    .setColor(0xf39c12)
    .setDescription(
      [
        `**<t:${Math.floor(from / 1000)}:D> – <t:${Math.floor((to - 1) / 1000)}:D>**`,
        `${fmt(all.length)} games · ${wins}W ${all.length - wins}L · ${fmt(all.reduce((t, g) => t + g.k, 0))} kills · ${hours(all.reduce((t, g) => t + g.len, 0))} played`,
        '',
        potw ? `## 🏆 Player of the Week: ${short(potw.p.name)}` : null,
        potw ? (gainer ? `+${gainer.lp} LP this week` : `${pct(topWr.wr)} win rate (${topWr.wins}W ${topWr.losses}L)`) : null,
        '',
        item('📈', 'Biggest LP gain', gainer && short(gainer.p.name), `+${gainer?.lp} LP`),
        item('📉', 'Biggest LP loss', loser && short(loser.p.name), `${loser?.lp} LP`),
        item('🎮', 'Most games', grinder && short(grinder.p.name), `${grinder?.games} games`),
        item('🎯', 'Best win rate', topWr && short(topWr.p.name), `${pct(topWr?.wr || 0)}`),
        item('🪦', 'Worst KDA', lowKda !== topWr && lowKda && short(lowKda.p.name), `${lowKda?.kda.toFixed(2)} KDA`),
        item('🚂', 'Longest win streak', hot && short(hot.p.name), `${hot?.bestWinStreak} in a row`),
        item('🕳️', 'Longest losing streak', cold && short(cold.p.name), `${cold?.worstLossStreak} in a row`),
        item('💞', 'Duo of the week', duo && pairName(duo), `${duo?.w}W ${duo?.l}L`),
        item('🎬', 'Game of the week', goty && short(goty.who), `${goty?.champ} ${goty?.k}/${goty?.d}/${goty?.a}`),
        item('🔮', 'Prophet of the week', prophet && `<@${prophet.id}>`, `${prophet?.w.pts} pts (${prophet?.w.right}✅ ${prophet?.w.wrong}❌)`),
      ]
        .filter((x) => x !== null && x !== false)
        .join('\n') || 'Nobody played this week. Shameful.',
    )
    .setFooter({ text: 'New week, clean slate. Everyone is back to 0.' });
  return { content: '# 🗓️ The weekly recap is in!', embeds: [recap, board.fameEmbed, board.shameEmbed], allowedMentions: { parse: [] } };
}

const snapshotWeek = () => {
  for (const p of Object.values(data.players)) p.weekRanks = p.ranks ? JSON.parse(JSON.stringify(p.ranks)) : undefined;
};

async function weeklyRollover() {
  const ws = weekStart();
  if (!data.weekStart) {
    // First run with weekly stats: this week's LP counts from now.
    data.weekStart = ws;
    snapshotWeek();
    saveData();
    return;
  }
  if (data.weekStart >= ws) return;
  const channel = await ensureStatsChannel();
  if (channel) {
    await channel.send(buildRecap(data.weekStart, ws));
    console.log('Posted the weekly recap');
  }
  snapshotWeek();
  data.weekStart = ws;
  saveData();
}

// ---------- Mayhem stats channel ----------
async function ensureMayhemChannel() {
  const categoryId = process.env.PLAYER_CATEGORY_ID;
  if (!categoryId) return null;
  let channel = data.mayhemChannelId ? await client.channels.fetch(data.mayhemChannelId).catch(() => null) : null;
  if (!channel) {
    channel = await findChannel('🌀-mayhem-stats', { parentId: categoryId });
    if (channel) {
      data.mayhemChannelId = channel.id;
      saveData();
    }
  }
  if (!channel) {
    const guild = await client.guilds.fetch(GUILD_ID);
    channel = await guild.channels.create({
      name: '🌀-mayhem-stats',
      type: ChannelType.GuildText,
      parent: categoryId,
      topic: 'ARAM: Mayhem stats for everyone on the watch. Updates automatically.',
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.SendMessages], allow: [PermissionFlagsBits.ViewChannel] },
        { id: client.user.id, allow: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.ViewChannel, PermissionFlagsBits.EmbedLinks] },
      ],
    });
    data.mayhemChannelId = channel.id;
    data.mayhemMessageId = null;
    saveData();
    console.log(`Created #${channel.name}`);
  }
  if (channel.position !== 3) await channel.setPosition(3).catch(() => {}); // under #league-stats
  return channel;
}

function buildMayhemEmbeds() {
  // Same per-player maths as the main board, just on Mayhem games only.
  const players = Object.values(data.players).map((p) => ({ ...p, games: (p.games || []).filter((g) => isMayhem(g.q, g.map)) }));
  const rows = players.map(playerSummary).filter((r) => r.games);
  const all = players.flatMap((p) => p.games.map((g) => ({ ...g, who: p.name })));
  const now = Math.floor(Date.now() / 1000);

  if (!all.length) {
    return [
      new EmbedBuilder()
        .setTitle('🌀 ARAM: Mayhem')
        .setColor(0xff6b9d)
        .setDescription(
          `No Mayhem games tracked yet. Go queue some chaos! 🎲\n\nThis fills in automatically as people on the watch play Mayhem.\nUpdated <t:${now}:R>`,
        ),
    ];
  }

  const q = rows.filter((r) => r.games >= MIN_GAMES);
  const best = (list, f) => (list.length ? list.reduce((a, b) => (f(b) > f(a) ? b : a)) : null);
  const worst = (list, f) => (list.length ? list.reduce((a, b) => (f(b) < f(a) ? b : a)) : null);
  const pct = (x) => `${Math.round(x * 100)}%`;
  const award = (emoji, title, r, value) => (r ? `${emoji} **${title}:** ${short(r.p.name)} · ${value}` : null);
  const rec = (emoji, title, g, value) => (g ? `${emoji} **${title}:** ${short(g.who)} on ${g.champ} · ${value}` : null);
  const tot = (f) => all.reduce((t, g) => t + f(g), 0);
  const wins = all.filter((g) => g.win).length;
  const champCounts = {};
  for (const g of all) champCounts[g.champ] = (champCounts[g.champ] || 0) + 1;
  const topChamps = Object.entries(champCounts).sort((a, b) => b[1] - a[1]).slice(0, 3);

  const table = rows
    .sort((a, b) => b.wr - a.wr || b.games - a.games)
    .slice(0, 25)
    .map((r) => {
      const name = short(r.p.name).slice(0, 16).padEnd(16);
      return `${name} ${`${r.wins}-${r.losses}`.padStart(6)} ${pct(r.wr).padStart(4)} ${r.kda.toFixed(2).padStart(5)} ${`${Math.round(r.dmgPer / 1000)}k`.padStart(4)}`;
    });
  const boardEmbed = new EmbedBuilder()
    .setTitle('🌀 ARAM: Mayhem Leaderboard')
    .setColor(0xff6b9d)
    .setDescription(
      `${fmt(all.length)} Mayhem games · ${wins}W ${all.length - wins}L · ${pct(wins / all.length)}\nUpdated <t:${now}:R>\n` +
        `\`\`\`\n${'Player'.padEnd(16)} ${'W-L'.padStart(6)} ${'WR'.padStart(4)} ${'KDA'.padStart(5)} ${'Dmg'.padStart(4)}\n${table.join('\n')}\n\`\`\``,
    )
    .addFields(
      { name: '⚔️ K / D / A', value: `${fmt(tot((g) => g.k))} / ${fmt(tot((g) => g.d))} / ${fmt(tot((g) => g.a))}`, inline: true },
      { name: '💥 Damage', value: fmt(tot((g) => g.dmg)), inline: true },
      { name: '⏳ Time in the chaos', value: hours(tot((g) => g.len)), inline: true },
      { name: '⭐ Favourite champs', value: topChamps.map(([c, n]) => `${c} (${n})`).join('\n') || '-', inline: true },
    );

  const addict = best(rows, (r) => r.games);
  const mvp = best(q, (r) => r.kda);
  const monster = best(q, (r) => r.dmgPer);
  const lucky = best(q, (r) => r.wr);
  const cursed = worst(q, (r) => r.wr);
  const gremlin = best(q, (r) => r.deathsPer);
  const slayer = best(q, (r) => r.killsPer);
  const hot = best(rows.filter((r) => r.streak.win && r.streak.n >= 2), (r) => r.streak.n);
  const cold = best(rows.filter((r) => !r.streak.win && r.streak.n >= 2), (r) => r.streak.n);
  const awardsEmbed = new EmbedBuilder()
    .setTitle('🎪 Mayhem Awards')
    .setColor(0xa66bff)
    .setDescription(
      [
        award('👑', 'Mayhem MVP', mvp, `${mvp?.kda.toFixed(2)} KDA`),
        award('💥', 'Damage Monster', monster, `${fmt(monster?.dmgPer || 0)} per game`),
        award('🗡️', 'Slayer', slayer, `${slayer?.killsPer.toFixed(1)} kills per game`),
        award('🍀', 'Augment Gods Favour You', lucky, `${pct(lucky?.wr || 0)} win rate`),
        award('🔥', 'Chaos Streak', hot, `${hot?.streak.n} wins in a row`),
        '',
        award('😈', 'Chaos Gremlin', gremlin, `${gremlin?.deathsPer.toFixed(1)} deaths per game`),
        award('🎲', 'Cursed Augments', cursed !== lucky ? cursed : null, `${pct(cursed?.wr || 0)} win rate`),
        award('🥶', 'Rolling Badly', cold, `${cold?.streak.n} losses in a row`),
        award('🎰', 'Mayhem Addict', addict, `${addict?.games} games played`),
      ]
        .filter((x) => x !== null)
        .join('\n')
        .trim() || 'Not enough Mayhem games yet.',
    )
    .setFooter({ text: `Average-based awards need at least ${MIN_GAMES} Mayhem games` });

  const mostKills = best(all, (g) => g.k);
  const bigDmg = best(all, (g) => g.dmg);
  const mostDeaths = best(all, (g) => g.d);
  const perfect = best(all.filter((g) => g.d === 0 && g.k + g.a >= 5), (g) => g.k + g.a);
  const mostAssists = best(all, (g) => g.a);
  const recordsEmbed = new EmbedBuilder()
    .setTitle('📜 Mayhem Records')
    .setColor(0x6b8cff)
    .setDescription(
      [
        rec('🗡️', 'Most kills', mostKills, `${mostKills?.k} kills`),
        rec('💥', 'Most damage', bigDmg, fmt(bigDmg?.dmg || 0)),
        rec('🤝', 'Most assists', mostAssists, `${mostAssists?.a} assists`),
        rec('😇', 'Deathless game', perfect, `${perfect?.k}/0/${perfect?.a}`),
        rec('💀', 'Most deaths', mostDeaths, `${mostDeaths?.d} deaths 😂`),
      ]
        .filter(Boolean)
        .join('\n'),
    );

  // Augments and items (only games sent by the Mayhem Helper have these).
  const augStats = {};
  const itemCounts = {};
  for (const g of all) {
    for (const id of g.aug || []) {
      const s = (augStats[id] ??= { id, n: 0, w: 0, who: {} });
      s.n++;
      if (g.win) s.w++;
      s.who[g.who] = (s.who[g.who] || 0) + 1;
    }
    for (const name of itemNames(g.items)) itemCounts[name] = (itemCounts[name] || 0) + 1;
  }
  const augList = Object.values(augStats);
  const embeds = [boardEmbed, awardsEmbed, recordsEmbed];
  if (augList.length) {
    const popular = [...augList].sort((a, b) => b.n - a.n || b.w - a.w).slice(0, 8);
    const rated = augList.filter((a) => a.n >= MIN_GAMES);
    const lucky = best(rated, (a) => a.w / a.n + a.n / 1000);
    const cursed = worst(rated, (a) => a.w / a.n - a.n / 1000);
    const favourite = (a) => short(Object.entries(a.who).sort((x, y) => y[1] - x[1])[0][0]);
    const topItems = Object.entries(itemCounts).sort((a, b) => b[1] - a[1]).slice(0, 5);
    embeds.push(
      new EmbedBuilder()
        .setTitle('🎲 Augments & Items')
        .setColor(0xf5a623)
        .setDescription(
          [
            lucky ? `🍀 **Luckiest augment:** ${augmentLabel(lucky.id)} · ${pct(lucky.w / lucky.n)} win rate over ${lucky.n} picks` : null,
            cursed && cursed !== lucky ? `💀 **Most cursed augment:** ${augmentLabel(cursed.id)} · ${pct(cursed.w / cursed.n)} win rate over ${cursed.n} picks` : null,
          ]
            .filter(Boolean)
            .join('\n') || `Augments need ${MIN_GAMES}+ picks to be rated luckiest or most cursed.`,
        )
        .addFields(
          {
            name: '🔥 Most picked',
            value: popular.map((a) => `${augmentLabel(a.id)} · ${a.n}× (${a.w}W ${a.n - a.w}L) · mostly ${favourite(a)}`).join('\n').slice(0, 1024),
          },
          ...(topItems.length ? [{ name: '🛠️ Most built items', value: topItems.map(([n, c]) => `${n} (${c})`).join(' · ').slice(0, 1024) }] : []),
        )
        .setFooter({ text: 'Augments and items come from the Mayhem Helper. Games logged with /mayhem add don\'t have them.' }),
    );
  }
  return embeds;
}

// Posts a Mayhem game card under the board in #🌀-mayhem-stats (no pings: they're pinged in their own channel).
async function mayhemFeed(content, embed) {
  const posted = await mayhemPostedIds();
  const id = gameIdOf(embed.data?.url);
  if (id && posted.has(id)) return; // already has a card
  const channel = await ensureMayhemChannel().catch(() => null);
  await channel
    ?.send({ content, embeds: [embed], allowedMentions: { parse: [] } })
    .then(() => id && posted.add(id))
    .catch((err) => console.error("Couldn't post to the Mayhem channel:", err.message));
  scheduleMayhemUpdate();
}

// Game ids that already have a card in #🌀-mayhem-stats (read from the channel once, then kept up to date).
let mayhemPosted = null;
async function mayhemPostedIds() {
  if (mayhemPosted) return mayhemPosted;
  mayhemPosted = new Set();
  const channel = data.mayhemChannelId ? await client.channels.fetch(data.mayhemChannelId).catch(() => null) : null;
  const msgs = await channel?.messages.fetch({ limit: 100 }).catch(() => null);
  for (const m of msgs?.values() || []) for (const e of m.embeds) if (gameIdOf(e.url)) mayhemPosted.add(gameIdOf(e.url));
  return mayhemPosted;
}

// Refresh the Mayhem board a few seconds after new games come in (the helper sends them in quick bursts).
let mayhemTimer = null;
function scheduleMayhemUpdate() {
  clearTimeout(mayhemTimer);
  mayhemTimer = setTimeout(() => {
    updateMayhemChannel().catch((err) => console.error("Couldn't update the Mayhem channel:", err.message));
  }, 5000);
}

// A saved game turned back into the OP.GG shape, so buildEmbed can draw it.
function gameFromStored(g) {
  return {
    id: g.id,
    created_at: new Date(g.at).toISOString(),
    game_type: g.q,
    game_map: g.map,
    game_length_second: g.len,
    src: g.src,
    participants: [
      {
        champion_id: Object.keys(ddragon.names).find((k) => ddragon.names[k] === g.champ),
        champion_name: g.champ,
        position: g.pos,
        team_key: g.team,
        items: g.items,
        augments: g.aug,
        stats: {
          kill: g.k,
          death: g.d,
          assist: g.a,
          result: g.win ? 'WIN' : 'LOSE',
          minion_kill: g.cs,
          neutral_minion_kill: 0,
          total_damage_dealt_to_champions: g.dmg,
          op_score: null,
          largest_multi_kill: g.mk,
        },
      },
    ],
  };
}

async function updateMayhemChannel() {
  const channel = await ensureMayhemChannel();
  if (!channel) return;
  // Both the empty board and the full one start with "🌀 ARAM: Mayhem"; game cards in the feed start with ✅/❌.
  await upsertBoard(channel, 'mayhemMessageId', '🌀 ARAM: Mayhem', { content: '', embeds: buildMayhemEmbeds() });
}

// ---------- Duo / squad channel ----------
// Every game where 2+ people on the watch played together also gets one combined card in #🤝-duo-games
// (their normal cards still go to their own channels). Friends on opposite teams get a Civil War card.
const ensureDuoChannel = () =>
  ensureReadOnlyChannel('duoChannelId', '🤝-duo-games', 'Games played together (and against each other).', 4);
const SQUAD_NAMES = { 2: '🤝 Duo', 3: '👥 Trio', 4: '🫂 4-Stack', 5: '🖐️ 5-Stack' };
const DUO_WIN_LINES = [
  '🤝 {who} carried together! Dream team.',
  '🎉 {who} took the W together. Friendship wins again.',
  '💪 {who} stomped as a squad!',
  '🔥 {who} are unstoppable together.',
  '🏆 {who} just proved teamwork makes the dream work.',
];
const DUO_LOSS_LINES = [
  '💔 {who} lost together. Whose fault was it? 👀',
  '🤡 {who} queued up just to lose as a group.',
  '😬 {who} took an L together. Group therapy at 9.',
  '🪦 {who} went down together. At least nobody died alone.',
  '🔍 {who} lost. Investigation into who threw is ongoing.',
];
const CIVIL_WAR_LINES = [
  '⚔️ **CIVIL WAR!** {who} were on opposite teams.',
  '🥊 Friendship over: {who} faced off in the same game.',
  '🍿 {who} met on the Rift as enemies. Grab the popcorn.',
];
const TEAMUP_MAX_AGE = 6 * 3600 * 1000; // don't post team-ups older than this
const joinNames = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list[0]);

function memberField({ p, g }) {
  const ratio = ((g.k + g.a) / Math.max(1, g.d)).toFixed(2);
  return {
    name: `${g.win ? '✅' : '❌'} ${short(p.name)}${g.rk === 1 ? ' ⭐' : ''}`,
    value: `**${g.champ}**${g.pos ? ` · ${titleCase(g.pos)}` : ''}\n⚔️ ${g.k}/${g.d}/${g.a} (${ratio})\n💥 ${fmt(g.dmg)} · 🌾 ${g.cs}`,
    inline: true,
  };
}

// members: [{ p, g }] for one game. records: together-records keyed by sorted account names.
function buildTeamUpPost(members, records) {
  const g0 = members[0].g;
  const sides = {};
  for (const m of members) (sides[m.g.team || 'SAME'] ??= []).push(m);
  const sideList = Object.values(sides);
  const civil = sideList.length > 1;
  const ended = Math.floor(g0.at / 1000);
  const queue = isMayhem(g0.q, g0.map) ? '🌀 ARAM: Mayhem' : QUEUES[g0.q] || titleCase(g0.q || 'Unknown');
  const who = joinNames(members.map((m) => mentionOf(m.p)));
  const desc = [`⏱️ ${mins(g0.len)} · 🕒 Ended <t:${ended}:t> · <t:${ended}:R>`];
  let title;
  let color;
  let line;
  if (civil) {
    const winners = members.filter((m) => m.g.win).map((m) => `**${short(m.p.name)}**`);
    const losers = members.filter((m) => !m.g.win).map((m) => `**${short(m.p.name)}**`);
    title = `⚔️ CIVIL WAR · ${queue}`;
    color = 0xe67e22;
    line = pick(CIVIL_WAR_LINES).replace('{who}', who);
    desc.push('', `🏆 **Bragging rights:** ${joinNames(winners)}`, `🫠 **Humbled:** ${joinNames(losers)}`);
  } else {
    title = `${g0.win ? '✅ VICTORY' : '❌ DEFEAT'} · ${SQUAD_NAMES[members.length] || '👥 Squad'} · ${queue}`;
    color = g0.win ? 0x2ecc71 : 0xe74c3c;
    line = pick(g0.win ? DUO_WIN_LINES : DUO_LOSS_LINES).replace('{who}', who);
    const r = records[members.map((m) => m.p.name).sort().join('+')];
    if (r) desc.push(`📊 Together: **${r.w}W ${r.l}L** (${pct(r.w / (r.w + r.l))})`);
    const carry = best(members, (m) => -(m.g.rk ?? 11));
    const anchor = worst(members, (m) => -(m.g.rk ?? 0));
    if (carry?.g.rk && anchor !== carry) {
      desc.push(g0.win ? `💪 **Carry:** ${short(carry.p.name)}` : `⚓ **Anchor:** ${short(anchor.p.name)}`);
    }
  }
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setColor(color)
    .setDescription(desc.join('\n'))
    .addFields(members.map(memberField))
    .setFooter({ text: '⭐ = best OP score in the game · Data from OP.GG' })
    .setTimestamp(new Date(g0.at));
  return { content: line, embeds: [embed], allowedMentions: { parse: [] } }; // they're already pinged in their own channels
}

function teamUpRecords(groups) {
  const records = {};
  for (const side of groups) {
    const r = (records[side.map((m) => m.p.name).sort().join('+')] ??= { w: 0, l: 0 });
    if (side[0].g.win) r.w++;
    else r.l++;
  }
  return records;
}

async function postTeamUps() {
  const players = viewFor(0);
  const byGame = {};
  for (const p of players) for (const g of p.games) (byGame[g.id] ??= []).push({ p, g });
  data.teamUpsPosted ??= {};
  data.teamUpsPending ??= {};
  const now = Date.now();
  if (!data.teamUpsSince) data.teamUpsSince = now; // don't flood the channel with old games on the first run
  const records = teamUpRecords(teamUps(players).groups);
  let channel;
  for (const [id, members] of Object.entries(byGame)) {
    if (members.length < 2 || data.teamUpsPosted[id]) continue;
    const g0 = members[0].g;
    if (g0.at < data.teamUpsSince || now - g0.at > TEAMUP_MAX_AGE) continue;
    // Wait one more check so everyone in that game has been fetched before posting.
    if (!data.teamUpsPending[id]) {
      data.teamUpsPending[id] = now;
      continue;
    }
    if (now - data.teamUpsPending[id] < POLL_SECONDS * 1000 - 5000) continue;
    channel ??= await ensureDuoChannel();
    if (!channel) break;
    await channel.send(buildTeamUpPost(members, records));
    data.teamUpsPosted[id] = g0.at;
    delete data.teamUpsPending[id];
    console.log(`Posted team-up ${id} (${members.map((m) => short(m.p.name)).join(', ')})`);
  }
  for (const [id, at] of Object.entries(data.teamUpsPosted)) if (now - at > 14 * 86400 * 1000) delete data.teamUpsPosted[id];
  for (const [id, at] of Object.entries(data.teamUpsPending)) if (now - at > 86400 * 1000) delete data.teamUpsPending[id];
  saveData();
}

// The pinned-style board at the top of the duo channel.
function buildDuoBoard() {
  const { pairs } = teamUps(viewFor(0));
  const week = teamUps(viewFor(weekStart())).pairs.filter((r) => r.n >= MIN_GAMES);
  const table = pairs
    .filter((r) => r.n >= 2)
    .sort((a, b) => b.wr - a.wr || b.n - a.n)
    .slice(0, 20)
    .map((r) => `${pairName(r).slice(0, 30).padEnd(30)} ${`${r.w}-${r.l}`.padStart(6)} ${pct(r.wr).padStart(4)}`);
  const duoOfWeek = best(week, (r) => r.wr + r.n / 1000);
  const mostTogether = best(pairs, (r) => r.n);
  const cursed = worst(pairs.filter((r) => r.n >= MIN_GAMES), (r) => r.wr - r.n / 1000);
  const show = (r) => (r ? `${pairName(r)}\n${r.w}W ${r.l}L (${pct(r.wr)})` : '-');
  return [
    new EmbedBuilder()
      .setTitle('🤝 Best Duos')
      .setColor(0xff9ff3)
      .setDescription(
        (table.length
          ? `\`\`\`\n${'Duo'.padEnd(30)} ${'W-L'.padStart(6)} ${'WR'.padStart(4)}\n${table.join('\n')}\n\`\`\``
          : 'No games played together yet.') + `\nEvery game played together gets a card below. Updated <t:${Math.floor(Date.now() / 1000)}:R>`,
      )
      .addFields(
        { name: '💞 Duo of the week', value: show(duoOfWeek), inline: true },
        { name: '🏋️ Most games together', value: show(mostTogether), inline: true },
        { name: '💔 Cursed duo', value: show(cursed !== duoOfWeek ? cursed : null), inline: true },
      )
      .setFooter({ text: `Stats count every pair in the game, so a 5-stack adds a game to 10 duos. Duo of the week needs ${MIN_GAMES}+ games.` }),
  ];
}

async function updateDuoBoard() {
  const channel = await ensureDuoChannel();
  if (!channel) return;
  await upsertBoard(channel, 'duoMessageId', '🤝 Best Duos', { content: '', embeds: buildDuoBoard() });
}

// ---------- Admin alerts ----------
// Private channel (only admins can see it) for "the bot has a problem" messages.
async function ensureAdminChannel() {
  if (process.env.ADMIN_CHANNEL_ID) return client.channels.fetch(process.env.ADMIN_CHANNEL_ID).catch(() => null);
  let channel = data.adminChannelId ? await client.channels.fetch(data.adminChannelId).catch(() => null) : null;
  if (channel) return channel;
  channel = await findChannel('🔧-bot-admin');
  if (channel) {
    data.adminChannelId = channel.id;
    saveData();
    return channel;
  }
  const guild = await client.guilds.fetch(GUILD_ID);
  channel = await guild.channels.create({
    name: '🔧-bot-admin',
    type: ChannelType.GuildText,
    parent: process.env.PLAYER_CATEGORY_ID || undefined,
    topic: 'Bot status and problems. Only admins can see this.',
    permissionOverwrites: [
      { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
      { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks] },
    ],
  });
  data.adminChannelId = channel.id;
  saveData();
  console.log(`Created #${channel.name}`);
  return channel;
}
async function adminAlert(text) {
  console.log(`[admin] ${text}`);
  const channel = await ensureAdminChannel().catch((err) => console.error("Couldn't open the admin channel:", err.message));
  await channel?.send({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
}

const OPGG_ALERT_AFTER = 10 * 60 * 1000;
const opggHealth = { downSince: null, alerted: false, lastError: null };
function trackOpggHealth(ok, failed) {
  if (ok) {
    if (opggHealth.alerted) adminAlert(`✅ OP.GG is answering again. Any games missed while it was down will be posted now.`);
    Object.assign(opggHealth, { downSince: null, alerted: false });
    return;
  }
  if (!failed) return;
  opggHealth.downSince ??= Date.now();
  const down = Date.now() - opggHealth.downSince;
  if (!opggHealth.alerted && down >= OPGG_ALERT_AFTER) {
    opggHealth.alerted = true;
    adminAlert(
      `⚠️ **OP.GG hasn't answered for ${Math.round(down / 60000)} minutes**, so no games are being posted.\n` +
        `Last error: \`${String(opggHealth.lastError).slice(0, 300)}\`\nThe bot keeps retrying and will post here when it's back.`,
    );
  }
}

let polling = false;
async function pollAll() {
  if (polling) return;
  polling = true;
  try {
    let ok = 0;
    let failed = 0;
    for (const key of Object.keys(data.players)) {
      try {
        await checkPlayer(key);
        ok++;
      } catch (err) {
        failed++;
        opggHealth.lastError = err.message;
        console.error(`Error checking ${data.players[key]?.name}:`, err.message);
      }
      await new Promise((r) => setTimeout(r, 1500)); // be gentle with OP.GG
    }
    trackOpggHealth(ok, failed);
    await processHelperInbox().catch((err) => console.error("Couldn't read the Mayhem inbox:", err.message));
    await refreshPostedCards().catch((err) => console.error("Couldn't update old cards:", err.message));
    backupData();
    // Ranks were refreshed above; update everyone's rank role to match.
    await syncRankRoles().catch((err) => console.error("Couldn't sync rank roles:", err.message));
    await weeklyRollover().catch((err) => console.error("Couldn't post the weekly recap:", err.message));
    await updateStatsChannel().catch((err) => console.error("Couldn't update the stats channel:", err.message));
    await updateMayhemChannel().catch((err) => console.error("Couldn't update the Mayhem channel:", err.message));
    await updateDuoBoard().catch((err) => console.error("Couldn't update the duo board:", err.message));
    await postTeamUps().catch((err) => console.error("Couldn't post duo games:", err.message));
    await updatePointsChannel().catch((err) => console.error("Couldn't update the points channel:", err.message));
  } finally {
    polling = false;
  }
}

// ---------- Mayhem Helper ----------
// OP.GG doesn't get Mayhem games, so friends can run mayhem-helper.cmd on their own PC. It reads their own match
// history from the League client they're logged into and posts each Mayhem game to a webhook in a private
// #🔒-mayhem-inbox channel. The message @-mentions the bot, which lets the bot read it without the privileged
// Message Content intent. Each person gets their own code so nobody can send games for someone else.
const HELPER_RE = /mhs1 ([a-f0-9]{24}) (\{.*\})\s*$/s;
const HELPER_ANNOUNCE_MAX_AGE = 6 * 3600 * 1000; // games older than this aren't posted in the player's channel
const HELPER_FIRST_SYNC_WINDOW = 60 * 60 * 1000; // old games only get cards during the first hour of someone's first sync

async function ensureMayhemInbox() {
  let channel = data.mayhemInboxId ? await client.channels.fetch(data.mayhemInboxId).catch(() => null) : null;
  if (!channel) {
    channel = await findChannel('🔒-mayhem-inbox');
    if (channel) {
      data.mayhemInboxId = channel.id;
      saveData();
    }
  }
  if (!channel) {
    const guild = await client.guilds.fetch(GUILD_ID);
    channel = await guild.channels.create({
      name: '🔒-mayhem-inbox',
      type: ChannelType.GuildText,
      parent: process.env.PLAYER_CATEGORY_ID || undefined,
      topic: 'Mayhem Helper drops games here for the bot. Nobody needs to look at this.',
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
        { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory] },
      ],
    });
    data.mayhemInboxId = channel.id;
    data.mayhemWebhook = null;
    saveData();
    console.log(`Created #${channel.name}`);
  }
  return channel;
}

async function ensureMayhemWebhook() {
  const channel = await ensureMayhemInbox();
  const hooks = await channel.fetchWebhooks().catch(() => null);
  if (data.mayhemWebhook && (!hooks || hooks.has(data.mayhemWebhook.id))) return data.mayhemWebhook;
  // Reuse the bot's existing webhook, so helper files people already have keep working.
  const existing = hooks?.find((h) => h.name === 'Mayhem Helper' && h.owner?.id === client.user.id && h.token);
  if (existing) {
    data.mayhemWebhook = { id: existing.id, url: existing.url };
    saveData();
    return data.mayhemWebhook;
  }
  const hook = await channel.createWebhook({ name: 'Mayhem Helper', reason: 'Mayhem Helper uploads' });
  data.mayhemWebhook = { id: hook.id, url: hook.url };
  saveData();
  return data.mayhemWebhook;
}

// Turns a Mayhem Helper game into the same shape OP.GG games have, so all the normal code works on it.
function clientGame(p) {
  const int = (x, max = 1e7) => Math.max(0, Math.min(max, Math.round(Number(x) || 0)));
  const len = int(p.len, 7200);
  const end = int(p.start, 9e15) + len * 1000;
  return {
    id: `lcu:${String(p.id).replace(/\D/g, '')}`,
    created_at: new Date(end).toISOString(),
    game_type: 'MAYHEM_CLIENT',
    game_map: 'HOWLING_ABYSS',
    game_length_second: len,
    src: 'client',
    participants: [
      {
        champion_id: int(p.champ, 100000),
        champion_name: ddragon.names[String(int(p.champ, 100000))] || `Champion ${int(p.champ, 100000)}`,
        position: null,
        team_key: p.team === 'RED' ? 'RED' : 'BLUE',
        items: (Array.isArray(p.items) ? p.items : []).map((x) => int(x, 1e6)).filter(Boolean).slice(0, 7),
        augments: (Array.isArray(p.aug) ? p.aug : []).map((x) => int(x, 1e6)).filter(Boolean).slice(0, 6),
        stats: {
          kill: int(p.k, 200),
          death: int(p.d, 200),
          assist: int(p.a, 300),
          result: p.win ? 'WIN' : 'LOSE',
          minion_kill: int(p.cs, 2000),
          neutral_minion_kill: 0,
          total_damage_dealt_to_champions: int(p.dmg),
          op_score: null,
          op_score_rank: null,
          largest_multi_kill: int(p.mk, 5),
        },
      },
    ],
  };
}

let warnedNoContent = false;
async function ingestHelperMessage(msg) {
  if (!data.mayhemWebhook || msg.webhookId !== data.mayhemWebhook.id) return;
  data.helperSeen ??= [];
  if (data.helperSeen.includes(msg.id)) return;
  if (!msg.content) {
    if (!warnedNoContent) {
      warnedNoContent = true;
      adminAlert(
        "⚠️ A Mayhem Helper message arrived but the bot couldn't read it. Turn on **Message Content Intent** in the " +
          'Discord Developer Portal (your app → Bot), add `MESSAGE_CONTENT_INTENT=true` to `.env`, and restart.',
      );
    }
    return;
  }
  const done = () => {
    data.helperSeen.push(msg.id);
    if (data.helperSeen.length > 500) data.helperSeen = data.helperSeen.slice(-500);
    msg.delete().catch(() => {}); // keeps the inbox tidy if the bot has Manage Messages
  };
  const m = msg.content.match(HELPER_RE);
  const userId = m && data.helperTokens?.[m[1]];
  let payload = null;
  try {
    payload = m && JSON.parse(m[2]);
  } catch {
    // ignore broken messages
  }
  if (!userId || !payload?.id) return done();

  const riot = String(payload.riot || '').normalize('NFC').toLowerCase();
  const entry = Object.entries(data.players).find(
    ([, p]) => ownerOf(p) === userId && p.name.normalize('NFC').toLowerCase() === riot,
  );
  if (!entry) {
    data.helperUnknown ??= {};
    if (!data.helperUnknown[`${userId}|${riot}`]) {
      data.helperUnknown[`${userId}|${riot}`] = true;
      client.users
        .send(userId, `🌀 Your Mayhem Helper sent games for **${payload.riot}**, but that account isn't on the watch under your name. Add it in <#${data.signupChannelId}> and it'll start counting.`)
        .catch(() => {});
    }
    return done();
  }
  const [key, player] = entry;
  // First helper sync for this account: remember whether they already had Mayhem stats.
  // Old games from their match history only get cards if they didn't (otherwise they'd be reposts).
  if (!player.helperSince) {
    player.helperSince = Date.now();
    player.helperFreshStart = !(player.games || []).some((g) => isMayhem(g.q, g.map));
  }
  const game = clientGame(payload);
  const added = recordGames(player, [game]);
  done();
  saveData();
  const stored = player.games.find((g) => g.id === game.id);
  if (!stored) return; // same game already came in from OP.GG
  if (added || refreshQueue.has(game.id)) scheduleMayhemUpdate();
  if (added) console.log(`Mayhem Helper: ${player.name} ${game.participants[0].champion_name} ${game.participants[0].stats.result}`);
  if (added && player.backfilled && Date.now() - startedAt(game) < HELPER_ANNOUNCE_MAX_AGE) {
    // Just played: normal post in their channel (with ping), which also copies it to #🌀-mayhem-stats.
    const channel = await getPlayerChannel(player);
    if (channel) await announceGame(player, key, channel, game, null);
    saveData();
  } else if (
    player.helperFreshStart &&
    Date.now() - player.helperSince < HELPER_FIRST_SYNC_WINDOW &&
    !(await mayhemPostedIds()).has(game.id)
  ) {
    // Older game from their match history, on their first sync with no Mayhem stats before: card in #🌀-mayhem-stats only, no ping.
    await mayhemFeed(`📜 ${mentionOf(player)} · Mayhem game from their match history`, buildEmbed(player, gameFromStored(stored), null));
  }
}

// Catches anything that arrived while the bot was offline.
async function processHelperInbox() {
  if (!data.mayhemInboxId || !data.mayhemWebhook) return;
  const channel = await client.channels.fetch(data.mayhemInboxId).catch(() => null);
  const msgs = await channel?.messages.fetch({ limit: 100 }).catch(() => null);
  if (!msgs) return;
  for (const msg of [...msgs.values()].reverse()) await ingestHelperMessage(msg);
}

async function handleHelperCommand(interaction) {
  await interaction.deferReply({ ephemeral: true });
  if (!accountsOf(interaction.user.id).length) {
    return interaction.editReply(`Add your League account in <#${data.signupChannelId}> first, then run this again.`);
  }
  let hook;
  try {
    hook = await ensureMayhemWebhook();
  } catch (err) {
    console.error("Couldn't set up the Mayhem inbox:", err.message);
    return interaction.editReply("I couldn't set up the Mayhem inbox. The bot needs the **Manage Channels** and **Manage Webhooks** permissions.");
  }
  data.helperTokens ??= {};
  let token = Object.keys(data.helperTokens).find((t) => data.helperTokens[t] === interaction.user.id);
  if (token && interaction.options.getBoolean('new_code')) {
    delete data.helperTokens[token];
    token = null;
  }
  if (!token) {
    token = crypto.randomBytes(12).toString('hex');
    data.helperTokens[token] = interaction.user.id;
    saveData();
  }
  const template = fs.readFileSync(path.join(__dirname, 'mayhem-helper.cmd'), 'utf8');
  const file = template
    .replace('__WEBHOOK__', hook.url)
    .replace('__TOKEN__', token)
    .replace('__BOTID__', client.user.id)
    .replace(/\r?\n/g, '\r\n'); // batch files need Windows line endings
  await interaction.editReply({
    content: [
      '🌀 **Your Mayhem Helper** (Windows only)',
      '1. Download the file below and double-click it.',
      '   If Windows says "Windows protected your PC", click **More info → Run anyway**.',
      '2. That\'s it. It installs itself, starts with Windows, and sends your Mayhem games while League is open.',
      '   Your last 30 games are checked straight away, so older Mayhem games count too.',
      '',
      'It only reads **your own** match history from your League client. It never sees your password.',
      "🔐 The file has your personal code in it, so **don't share it**. If it leaks, run `/mayhem-helper new_code:True` and use the new file.",
      'To uninstall: delete `Mayhem Helper.cmd` from your Startup folder (Win+R → `shell:startup`).',
    ].join('\n'),
    files: [{ attachment: Buffer.from(file, 'utf8'), name: 'mayhem-helper.cmd' }],
  });
}

// /mayhem add: log a game by hand. /mayhem undo: remove your last hand-logged game.
async function handleMayhemCommand(interaction) {
  const sub = interaction.options.getSubcommand();
  const mine = accountsOf(interaction.user.id);
  if (!mine.length) {
    return interaction.reply({ content: `Add your League account in <#${data.signupChannelId}> first.`, ephemeral: true });
  }
  if (sub === 'undo') {
    let found = null;
    for (const a of mine) {
      const p = data.players[a.key];
      const g = (p.games || []).filter((x) => x.src === 'manual').pop();
      if (g && (!found || g.at > found.g.at)) found = { p, g };
    }
    if (!found) return interaction.reply({ content: "You haven't logged any Mayhem games by hand.", ephemeral: true });
    found.p.games = found.p.games.filter((x) => x !== found.g);
    saveData();
    scheduleMayhemUpdate();
    return interaction.reply({ content: `↩️ Removed your ${found.g.win ? 'win' : 'loss'} on ${found.g.champ} (${found.g.k}/${found.g.d}/${found.g.a}).`, ephemeral: true });
  }

  const wanted = interaction.options.getString('account');
  const account = wanted ? mine.find((a) => a.name.toLowerCase() === wanted.trim().toLowerCase()) : mine[0];
  if (!account) {
    return interaction.reply({ content: `That isn't one of your accounts. Yours: ${mine.map((a) => `\`${a.name}\``).join(', ')}`, ephemeral: true });
  }
  const typed = interaction.options.getString('champion').trim();
  const champ = Object.values(ddragon.names).find((n) => n.toLowerCase().replace(/[^a-z]/g, '') === typed.toLowerCase().replace(/[^a-z]/g, '')) || typed.slice(0, 30);
  const won = interaction.options.getString('result') === 'win';
  const k = interaction.options.getInteger('kills');
  const d = interaction.options.getInteger('deaths');
  const a = interaction.options.getInteger('assists');
  const player = data.players[account.key];
  player.games ??= [];
  player.games.push({
    id: `manual:${interaction.user.id}:${Date.now()}`,
    at: Date.now(),
    win: won,
    champ,
    pos: null,
    q: 'MAYHEM_MANUAL',
    map: 'HOWLING_ABYSS',
    k,
    d,
    a,
    cs: 0,
    dmg: interaction.options.getInteger('damage') || 0,
    len: (interaction.options.getInteger('minutes') || 0) * 60,
    team: null,
    mk: 0,
    rk: null,
    src: 'manual',
  });
  const logged = player.games[player.games.length - 1];
  player.games.sort((x, y) => x.at - y.at);
  saveData();
  await interaction.reply({
    content: `🌀 Logged a Mayhem **${won ? 'WIN ✅' : 'LOSS ❌'}** for **${short(player.name)}** on ${champ}, ${k}/${d}/${a}. Made a mistake? \`/mayhem undo\``,
    allowedMentions: { parse: [] },
  });
  // After replying: Discord only gives a command 3 seconds to answer.
  await mayhemFeed(`🌀 ${mentionOf(player)} logged a Mayhem game.`, buildEmbed(player, gameFromStored(logged), null));
}

// ---------- Slash commands ----------
const regionChoices = REGIONS.map((r) => ({ name: r.toUpperCase(), value: r }));

const commands = [
  new SlashCommandBuilder()
    .setName('track')
    .setDescription('Announce wins/losses for a League player')
    .addStringOption((o) => o.setName('riot_id').setDescription('Riot ID, e.g. Faker#KR1').setRequired(true))
    .addStringOption((o) =>
      o.setName('region').setDescription('Server the player plays on').setRequired(true).addChoices(...regionChoices),
    )
    .addUserOption((o) => o.setName('discord_user').setDescription('Their Discord account (gets pings and the rank role)'))
    .addBooleanOption((o) =>
      o.setName('permanent').setDescription("Put them with the permanent players; they can't remove it themselves"),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
  new SlashCommandBuilder()
    .setName('link')
    .setDescription("Attach a Discord user to a League account that's already being watched")
    .addStringOption((o) => o.setName('riot_id').setDescription('Riot ID, e.g. Faker#KR1').setRequired(true))
    .addUserOption((o) => o.setName('discord_user').setDescription('Their Discord account').setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
  new SlashCommandBuilder()
    .setName('untrack')
    .setDescription('Stop tracking a League player')
    .addStringOption((o) => o.setName('riot_id').setDescription('Riot ID, e.g. Faker#KR1').setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
  new SlashCommandBuilder().setName('tracked').setDescription('List tracked League players'),
  new SlashCommandBuilder()
    .setName('gametypes')
    .setDescription('Show every game type the bot has seen and which ones count as Mayhem')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
  new SlashCommandBuilder()
    .setName('mayhem-helper')
    .setDescription('Get the Mayhem Helper for your PC, so your ARAM: Mayhem games count')
    .addBooleanOption((o) => o.setName('new_code').setDescription('Make a new personal code (if your old file leaked)')),
  new SlashCommandBuilder()
    .setName('mayhem')
    .setDescription('Log an ARAM: Mayhem game by hand')
    .addSubcommand((c) =>
      c
        .setName('add')
        .setDescription('Log a Mayhem game you just played')
        .addStringOption((o) => o.setName('result').setDescription('Did you win?').setRequired(true).addChoices({ name: 'Win', value: 'win' }, { name: 'Loss', value: 'loss' }))
        .addStringOption((o) => o.setName('champion').setDescription('Champion you played').setRequired(true).setMaxLength(30))
        .addIntegerOption((o) => o.setName('kills').setDescription('Kills').setRequired(true).setMinValue(0).setMaxValue(200))
        .addIntegerOption((o) => o.setName('deaths').setDescription('Deaths').setRequired(true).setMinValue(0).setMaxValue(200))
        .addIntegerOption((o) => o.setName('assists').setDescription('Assists').setRequired(true).setMinValue(0).setMaxValue(300))
        .addIntegerOption((o) => o.setName('damage').setDescription('Damage to champions (optional)').setMinValue(0).setMaxValue(1000000))
        .addIntegerOption((o) => o.setName('minutes').setDescription('Game length in minutes (optional)').setMinValue(1).setMaxValue(90))
        .addStringOption((o) => o.setName('account').setDescription('Which of your accounts (Name#TAG), if you have more than one')),
    )
    .addSubcommand((c) => c.setName('undo').setDescription('Remove the last Mayhem game you logged by hand')),
  new SlashCommandBuilder()
    .setName('points')
    .setDescription("Prediction points: rank, accuracy, streak and open calls")
    .addUserOption((o) => o.setName('user').setDescription('Whose points (default: you)')),
  new SlashCommandBuilder()
    .setName('profile')
    .setDescription("Someone's League card: rank, form, best champs and awards")
    .addUserOption((o) => o.setName('user').setDescription('Who to look at (default: you)')),
  new SlashCommandBuilder()
    .setName('compare')
    .setDescription('Put two players side by side')
    .addUserOption((o) => o.setName('player1').setDescription('First player').setRequired(true))
    .addUserOption((o) => o.setName('player2').setDescription('Second player (default: you)')),
  new SlashCommandBuilder()
    .setName('roast')
    .setDescription('Roast someone based on their worst recent game')
    .addUserOption((o) => o.setName('user').setDescription('Who to roast').setRequired(true)),
].map((c) => c.toJSON());

// ---------- /profile, /compare, /roast ----------
const accountsOf = (userId) =>
  Object.entries(data.players)
    .filter(([, p]) => ownerOf(p) === userId)
    .map(([key, p]) => ({ ...p, key }));

// All of a person's accounts merged into one.
function personStats(userId) {
  const accounts = accountsOf(userId);
  if (!accounts.length) return null;
  const games = accounts.flatMap((p) => p.games || []).sort((a, b) => a.at - b.at);
  const lpWeek = accounts.reduce((t, p) => t + lpThisWeek(p), 0);
  const ranked = accounts.map((p) => p.ranks?.SOLORANKED).filter(Boolean);
  return {
    accounts,
    games,
    all: playerSummary({ name: '', games, lpWeek }),
    week: playerSummary({ name: '', games: games.filter((g) => g.at >= weekStart()), lpWeek }),
    rank: best(ranked, (r) => rankScore(r) ?? -1),
  };
}
const nameOf = (interaction, option, fallbackUser) => {
  const member = option ? interaction.options.getMember(option) : interaction.member;
  const user = (option && interaction.options.getUser(option)) || fallbackUser;
  return member?.displayName || user?.globalName || user?.username || 'Someone';
};

async function handleProfile(interaction) {
  const user = interaction.options.getUser('user') || interaction.user;
  const self = user.id === interaction.user.id;
  const accounts = accountsOf(user.id);
  if (!accounts.length) {
    return interaction.reply({
      content: `${self ? "You don't" : `<@${user.id}> doesn't`} have any accounts on the watch yet. Add one in <#${data.signupChannelId}>.`,
      ephemeral: true,
    });
  }
  const holders = buildBoard(weekStart()).holders;
  const embed = new EmbedBuilder()
    .setTitle(`📇 ${nameOf(interaction, interaction.options.getUser('user') ? 'user' : null, user)}`)
    .setThumbnail(user.displayAvatarURL())
    .setColor(0x5865f2);
  for (const p of accounts.slice(0, 5)) {
    const s = playerSummary({ ...p, lpWeek: lpThisWeek(p) });
    const g = p.games || [];
    const form = g.slice(-10).map((x) => (x.win ? '🟩' : '🟥')).join('') || '-';
    const top = Object.entries(s.champs)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([c, n]) => {
        const w = g.filter((x) => x.champ === c && x.win).length;
        return `${c} ${w}W ${n - w}L`;
      })
      .join(' · ');
    const solo = p.ranks?.SOLORANKED;
    const flex = p.ranks?.FLEXRANKED;
    const value = [
      `${solo ? rankName(solo) : '❔ Unranked'} · Solo/Duo`,
      flex ? `${rankName(flex)} · Flex` : null,
      `📈 ${signed(lpThisWeek(p))} LP this week · ${signed(lpSinceStart(p))} since tracking`,
      `🎮 ${s.games} games · ${s.wins}W ${s.losses}L (${pct(s.wr)}) · ${s.kda.toFixed(2)} KDA`,
      `📅 Last ${Math.min(10, g.length)}: ${form}`,
      top ? `⭐ ${top}` : null,
      s.streak.n >= 2 ? (s.streak.win ? `🔥 ${s.streak.n} win streak` : `🧊 ${s.streak.n} loss streak · tilt ${tiltMeter(s.streak.n)}`) : null,
      p.playerChannelId ? `<#${p.playerChannelId}>` : null,
    ];
    embed.addFields({ name: `${p.permanent ? '📌 ' : ''}${p.name}`, value: lines(value).slice(0, 1024) });
  }
  const mine = holders.filter((h) => accounts.some((a) => a.name === h.name));
  embed.addFields({
    name: '🏅 Awards this week',
    value: mine.map((h) => `${h.label} · ${h.value}`).join('\n').slice(0, 1024) || 'None yet. Go earn one!',
  });
  const pts = data.points?.[user.id];
  embed.addFields({ name: '🔮 Predictions', value: pts ? `${pts.pts} pts · ${pts.right}✅ ${pts.wrong}❌` : 'None yet', inline: true });
  if (data.noPing?.[user.id]) embed.addFields({ name: '🔕 Pings', value: 'Off', inline: true });
  await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
}

async function handleCompare(interaction) {
  const u1 = interaction.options.getUser('player1');
  const u2 = interaction.options.getUser('player2') || interaction.user;
  if (u1.id === u2.id) return interaction.reply({ content: 'Pick two different people.', ephemeral: true });
  const a = personStats(u1.id);
  const b = personStats(u2.id);
  const missing = [!a && u1, !b && u2].filter(Boolean);
  if (missing.length) {
    return interaction.reply({ content: `${missing.map((u) => `<@${u.id}>`).join(' and ')} ${missing.length > 1 ? "don't" : "doesn't"} have any accounts on the watch.`, ephemeral: true });
  }
  const n1 = nameOf(interaction, 'player1', u1).slice(0, 10);
  const n2 = nameOf(interaction, interaction.options.getUser('player2') ? 'player2' : null, u2).slice(0, 10);
  const rankText = (r) => (r ? plainRank(r) : 'Unranked');
  // [label, shown A, shown B, score A, score B] — higher score wins; null = no winner.
  const rows = [
    ['Rank', rankText(a.rank), rankText(b.rank), rankScore(a.rank || {}) ?? -1, rankScore(b.rank || {}) ?? -1],
    ['Games', a.all.games, b.all.games, null, null],
    ['Win rate', pct(a.all.wr), pct(b.all.wr), a.all.wr, b.all.wr],
    ['KDA', a.all.kda.toFixed(2), b.all.kda.toFixed(2), a.all.kda, b.all.kda],
    ['Kills/game', a.all.killsPer.toFixed(1), b.all.killsPer.toFixed(1), a.all.killsPer, b.all.killsPer],
    ['Deaths/game', a.all.deathsPer.toFixed(1), b.all.deathsPer.toFixed(1), -a.all.deathsPer, -b.all.deathsPer],
    ['Assists/game', a.all.assistsPer.toFixed(1), b.all.assistsPer.toFixed(1), a.all.assistsPer, b.all.assistsPer],
    ['Damage/game', `${(a.all.dmgPer / 1000).toFixed(1)}k`, `${(b.all.dmgPer / 1000).toFixed(1)}k`, a.all.dmgPer, b.all.dmgPer],
    ['CS/min', a.all.csMin?.toFixed(1) ?? '-', b.all.csMin?.toFixed(1) ?? '-', a.all.csMin ?? 0, b.all.csMin ?? 0],
    ['LP this week', signed(a.week.lp), signed(b.week.lp), a.week.lp, b.week.lp],
    ['Week W-L', `${a.week.wins}-${a.week.losses}`, `${b.week.wins}-${b.week.losses}`, a.week.wr, b.week.wr],
  ];
  let w1 = 0;
  let w2 = 0;
  const table = rows.map(([label, x, y, sx, sy]) => {
    let mark = ' ';
    if (sx != null && sx !== sy) {
      mark = sx > sy ? '◀' : '▶';
      if (sx > sy) w1++;
      else w2++;
    }
    return `${label.padEnd(13)}${String(x).padStart(11)} ${mark} ${String(y).padEnd(11)}`;
  });
  // Shared games: same team = together, opposite teams = head to head.
  const bGames = new Map(b.games.map((g) => [g.id, g]));
  let tw = 0;
  let tl = 0;
  let h1 = 0;
  let h2 = 0;
  for (const g of a.games) {
    const o = bGames.get(g.id);
    if (!o) continue;
    if (g.team && o.team && g.team !== o.team) {
      if (g.win) h1++;
      else h2++;
    } else if (g.win) tw++;
    else tl++;
  }
  const verdict = w1 === w2 ? "🤝 Dead even. Settle it in a 1v1." : `🏆 **${w1 > w2 ? n1 : n2}** wins ${Math.max(w1, w2)} of ${w1 + w2} categories.`;
  const embed = new EmbedBuilder()
    .setTitle(`⚖️ ${n1} vs ${n2}`)
    .setColor(0xf1c40f)
    .setDescription(
      `\`\`\`\n${''.padEnd(13)}${n1.padStart(11)}   ${n2.padEnd(11)}\n${table.join('\n')}\n\`\`\`\n${verdict}` +
        (tw + tl ? `\n🤝 Together: **${tw}W ${tl}L**` : '') +
        (h1 + h2 ? `\n⚔️ Head to head: **${n1} ${h1} – ${h2} ${n2}**` : ''),
    )
    .setFooter({ text: 'All tracked games across all their accounts · ◀ ▶ = who is better' });
  await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
}

const ROAST_LINES = [
  '{who}, you went {kda} on {champ}. The enemy team should send you a thank-you card.',
  '{who} died {deaths} times on {champ}. The gray screen has seen more of you than your family has.',
  'Your win rate is {wr}, {who}. A coin flip would climb faster than you.',
  "{who} is {rank}. Not because of bad teammates. It's you. It was always you.",
  '{who} played {champ} and went {kda}. Riot is considering disabling the champ just to protect it from you.',
  '{who}, {deaths} deaths in one game? Were you trying to feed the whole Rift personally?',
  "I've seen better KDAs than {kda} from caster minions, {who}.",
  "{who}'s {champ} is so bad the champion filed a restraining order.",
  '{who} with a {wr} win rate is the main reason the enemy team climbs.',
  'Every time {who} locks in {champ}, an elo-booster gets a new client.',
  '{who} went {kda}. If inting was a role, you would be Challenger.',
  '{deaths} deaths, {who}? Set the death screen as your wallpaper, you clearly love it.',
  "{who} thinks {kda} on {champ} was a good game. That's adorable.",
  "{who}'s LP this week: {lp}. People go to jail for losing value that fast.",
  "{who}, your {champ} has the map awareness of a ward that's been placed in the fountain.",
  'Scientists studied {who} going {kda} on {champ}. They still have no idea what the plan was.',
];
async function handleRoast(interaction) {
  const user = interaction.options.getUser('user');
  const s = personStats(user.id);
  const who = `<@${user.id}>`;
  const ping = { users: pingable(user.id) };
  if (!s?.games.length) {
    return interaction.reply({ content: `${who} has no tracked games. Can't roast someone who's too scared to play. 🐔`, allowedMentions: ping });
  }
  // Their worst of the last 20 games: lowest KDA, most deaths breaks ties.
  // Skip near-empty games (early surrenders) so the roast has something to work with.
  const recent = s.games.slice(-20).filter((x) => x.k + x.d + x.a >= 3);
  const g = worst(recent.length ? recent : s.games.slice(-20), (x) => (x.k + x.a) / Math.max(1, x.d) - x.d / 100);
  const line = pick(ROAST_LINES)
    .replaceAll('{who}', who)
    .replaceAll('{champ}', g.champ)
    .replaceAll('{kda}', `${g.k}/${g.d}/${g.a}`)
    .replaceAll('{deaths}', String(g.d))
    .replaceAll('{wr}', pct(s.all.wr))
    .replaceAll('{rank}', s.rank ? plainRank(s.rank) : 'unranked')
    .replaceAll('{lp}', signed(s.week.lp));
  await interaction.reply({ content: `🔥 ${line}`, allowedMentions: ping });
}

// Shared by /track and the sign-up button. Returns the reply text; starts the backfill in the background.
// addedVia: 'signup' (button, counts toward the member's limit) or 'admin' (/track).
async function addPlayer(riotId, regionKey, { channelId, addedBy, discordId, permanent = false, addedVia } = {}) {
  riotId = riotId.trim();
  regionKey = regionKey.trim().toLowerCase();
  const hash = riotId.lastIndexOf('#');
  if (hash < 1 || hash === riotId.length - 1) return 'Use the full Riot ID with tag, like `Faker#KR1`.';
  if (!REGIONS.includes(regionKey)) return `Unknown region **${regionKey}**. Use one of: ${REGIONS.map((r) => r.toUpperCase()).join(', ')}.`;

  let games;
  try {
    games = await opgg.listMatches(riotId.slice(0, hash), riotId.slice(hash + 1), regionKey);
  } catch (err) {
    if (err.notFound) return `OP.GG couldn't find **${riotId}** on ${regionKey.toUpperCase()}. Check the name, tag and region.`;
    throw err;
  }

  const me = games[0]?.participants?.[0]?.summoner;
  const name = me ? `${me.game_name}#${me.tagline}` : riotId;
  const key = keyFor(name, regionKey);
  if (data.players[key]) {
    const existing = data.players[key];
    const ch = existing.playerChannelId;
    // An admin re-adding an account with a Discord user just updates the link.
    if (addedVia === 'admin' && discordId && existing.discordId !== discordId) {
      existing.discordId = discordId;
      saveData();
      return `**${name}** is already being watched${ch ? ` in <#${ch}>` : ''}. Linked it to <@${discordId}>.`;
    }
    return `**${name}** is already being watched${ch ? ` in <#${ch}>` : ''}.`;
  }
  data.players[key] = {
    name,
    regionKey,
    channelId,
    addedBy,
    addedVia,
    discordId,
    permanent: permanent || undefined,
    trackedAt: Date.now(),
    backfilled: false,
  };
  saveData();
  const channel = await getPlayerChannel(data.players[key]);
  checkPlayer(key).catch((err) => console.error(`Backfill failed for ${name}:`, err.message));
  const target = channel ? `<#${channel.id}>` : 'the announcement channel';
  const extras = [discordId && `Linked to <@${discordId}>.`, permanent && '📌 Permanent.'].filter(Boolean).join(' ');
  return `Now watching **${name}** (${regionKey.toUpperCase()}). Wins and losses will be posted in ${target}, starting with the last ${BACKFILL_COUNT} games.${extras ? ` ${extras}` : ''}`;
}

async function handleTrack(interaction) {
  await interaction.deferReply();
  const reply = await addPlayer(interaction.options.getString('riot_id'), interaction.options.getString('region'), {
    channelId: interaction.channelId,
    addedBy: interaction.user.id,
    addedVia: 'admin',
    discordId: interaction.options.getUser('discord_user')?.id,
    permanent: interaction.options.getBoolean('permanent') ?? false,
  });
  await interaction.editReply({ content: reply, allowedMentions: { users: [] } });
}

async function handleLink(interaction) {
  const needle = interaction.options.getString('riot_id').trim().toLowerCase();
  const user = interaction.options.getUser('discord_user');
  const key = Object.keys(data.players).find((k) => data.players[k].name.toLowerCase() === needle);
  if (!key) {
    return interaction.reply({ content: "That account isn't being watched yet. Add it with `/track` first.", ephemeral: true });
  }
  data.players[key].discordId = user.id;
  saveData();
  const p = data.players[key];
  const note = PERMANENT.some((x) => keyFor(x.name, x.regionKey) === key)
    ? '\n⚠️ This account is set in `.env`; its Discord ID there will override this on restart, so update `.env` too.'
    : '';
  await interaction.reply({
    content: `🔗 Linked **${p.name}** to <@${user.id}>. They'll get pings and their rank role on the next check.${note}`,
    allowedMentions: { users: [] },
    ephemeral: true,
  });
}

// Who an account belongs to: the Discord user it's linked to, or whoever added it if it isn't linked.
// So an admin who /tracks someone else's account doesn't end up "owning" it.
const ownerOf = (p) => p.discordId || p.addedBy;

// ---------- Sign-up channel ----------
// A read-only channel at the top of the category with buttons so anyone can add or remove their own account.
const SIGNUP_LIMIT = 3; // accounts one member can add themselves (admins can /track more)

function signupMessage() {
  const embed = new EmbedBuilder()
    .setTitle('🎮 Add your League account to the watch')
    .setColor(0x5865f2)
    .setDescription(
      [
        'Click **Add my account** and enter your Riot ID and region.',
        `You'll get your own channel in this category with your last ${BACKFILL_COUNT} games, and every win or loss after that gets posted there.`,
        '',
        '**Riot ID** is your name and tag, like `Jordgasmic#EUW`.',
        `**Region** is one of: ${REGIONS.map((r) => r.toUpperCase()).join(', ')}.`,
        '',
        `You can add up to ${SIGNUP_LIMIT} accounts. Click **Remove my account** to stop being watched.`,
        '',
        "Don't want pings for every win, loss and insult? Click **Pings on/off**. You still get your posts, just without the notification.",
        '',
        '**Commands:** `/profile` your card · `/compare` two players side by side · `/roast` someone',
        '',
        "🌀 **Play ARAM: Mayhem?** OP.GG can't see those games. Run `/mayhem-helper` to get a small app for your PC that sends them in, or log one by hand with `/mayhem add`.",
      ].join('\n'),
    );
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('signup_add').setLabel('Add my account').setStyle(ButtonStyle.Success).setEmoji('➕'),
    new ButtonBuilder().setCustomId('signup_remove').setLabel('Remove my account').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('signup_pings').setLabel('Pings on/off').setEmoji('🔕').setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [embed], components: [row] };
}

async function ensureSignupChannel() {
  const categoryId = process.env.PLAYER_CATEGORY_ID;
  if (!categoryId) return;
  const guild = await client.guilds.fetch(GUILD_ID);

  let channel = data.signupChannelId ? await client.channels.fetch(data.signupChannelId).catch(() => null) : null;
  if (!channel) {
    channel = await findChannel('add-your-account', { parentId: categoryId });
    if (channel) {
      data.signupChannelId = channel.id;
      saveData();
    }
  }
  if (!channel) {
    channel = await guild.channels.create({
      name: 'add-your-account',
      type: ChannelType.GuildText,
      parent: categoryId,
      topic: 'Click the button to add your League account to the watch',
      permissionOverwrites: [
        { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.SendMessages], allow: [PermissionFlagsBits.ViewChannel] },
        { id: client.user.id, allow: [PermissionFlagsBits.SendMessages, PermissionFlagsBits.ViewChannel, PermissionFlagsBits.EmbedLinks] },
      ],
    });
    data.signupChannelId = channel.id;
    data.signupMessageId = null;
    saveData();
    console.log(`Created #${channel.name}`);
  }
  if (channel.position !== 1) await channel.setPosition(1).catch(() => {});

  await upsertBoard(channel, 'signupMessageId', '🎮 Add your League account', signupMessage());
}

async function handleSignupButton(interaction) {
  if (interaction.customId === 'signup_add') {
    // Only accounts they signed up themselves count; ones an admin added don't.
    const mine = Object.values(data.players).filter(
      (p) => ownerOf(p) === interaction.user.id && !p.permanent && p.addedVia !== 'admin',
    );
    if (mine.length >= SIGNUP_LIMIT) {
      return interaction.reply({ content: `You've already added ${SIGNUP_LIMIT} accounts. Remove one first.`, ephemeral: true });
    }
    const modal = new ModalBuilder().setCustomId('signup_modal').setTitle('Add your League account');
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('riot_id')
          .setLabel('Riot ID (name#tag)')
          .setPlaceholder('Jordgasmic#EUW')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(40),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('region')
          .setLabel('Region (EUW, EUNE, NA, KR...)')
          .setValue('EUW')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(5),
      ),
    );
    return interaction.showModal(modal);
  }

  if (interaction.customId === 'signup_pings') {
    data.noPing ??= {};
    const off = !data.noPing[interaction.user.id];
    if (off) data.noPing[interaction.user.id] = true;
    else delete data.noPing[interaction.user.id];
    saveData();
    return interaction.reply({
      content: off
        ? "🔕 Pings **off**. Your games still get posted, you just won't be notified. Click again to turn them back on."
        : "🔔 Pings **on**. You'll be notified for your wins, losses, promotions and streaks.",
      ephemeral: true,
    });
  }

  if (interaction.customId === 'signup_remove') {
    // Accounts that belong to them, including permanent ones (shown, but can't be removed).
    const mine = Object.entries(data.players)
      .filter(([, p]) => ownerOf(p) === interaction.user.id)
      .slice(0, 25); // Discord's menu limit
    if (!mine.length) {
      return interaction.reply({ content: "You don't have any accounts on the watch. Click **Add my account** to add one.", ephemeral: true });
    }
    const select = new StringSelectMenuBuilder()
      .setCustomId('signup_remove_pick')
      .setPlaceholder('Pick the account to remove')
      .addOptions(
        mine.map(([key, p]) => ({
          label: `${p.name} (${p.regionKey.toUpperCase()})`,
          description: p.permanent ? '📌 Permanent account' : undefined,
          value: key,
        })),
      );
    return interaction.reply({ components: [new ActionRowBuilder().addComponents(select)], ephemeral: true });
  }
}

async function handleSignupModal(interaction) {
  await interaction.deferReply({ ephemeral: true });
  const reply = await addPlayer(interaction.fields.getTextInputValue('riot_id'), interaction.fields.getTextInputValue('region'), {
    channelId: ANNOUNCE_CHANNEL_ID,
    addedBy: interaction.user.id,
    addedVia: 'signup',
    discordId: interaction.user.id, // signing yourself up links the account to you for promo/demote pings
  });
  await interaction.editReply(reply);
}

async function handleSignupRemove(interaction) {
  const key = interaction.values[0];
  const p = data.players[key];
  if (p?.permanent) {
    return interaction.update({ content: `📌 **${p.name}** is a permanent account and can't be deleted.`, components: [] });
  }
  // Non-permanent accounts can only be removed by the person they belong to (admins use /untrack).
  if (!p || ownerOf(p) !== interaction.user.id) {
    return interaction.update({ content: "You can't remove that account.", components: [] });
  }
  delete data.players[key];
  saveData();
  if (p.playerChannelId) {
    const ch = await client.channels.fetch(p.playerChannelId).catch(() => null);
    if (ch) await ch.delete(`${interaction.user.tag} removed their account`).catch(() => {});
  }
  await interaction.update({ content: `Removed **${p.name}** from the watch and deleted its channel.`, components: [] });
}

// PERMANENT_PLAYERS=Name#TAG:region,Other#TAG:region  (always tracked, can't be /untracked)
const PERMANENT = (process.env.PERMANENT_PLAYERS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    // Name#TAG:region or Name#TAG:region:discordUserId
    const parts = s.split(':').map((x) => x.trim());
    const discordId = /^\d{15,21}$/.test(parts[parts.length - 1]) ? parts.pop() : undefined;
    const regionKey = (parts.pop() || '').toLowerCase();
    return { name: parts.join(':'), regionKey, discordId };
  })
  .filter((p) => p.name.includes('#') && REGIONS.includes(p.regionKey));

async function ensurePermanentPlayers() {
  for (const { name, regionKey, discordId } of PERMANENT) {
    const existing = data.players[keyFor(name, regionKey)];
    if (existing) {
      if (discordId && existing.discordId !== discordId) {
        existing.discordId = discordId;
        saveData();
      }
      continue;
    }
    // The poll loop sends their last 10 games on its first pass.
    data.players[keyFor(name, regionKey)] = {
      name,
      regionKey,
      channelId: ANNOUNCE_CHANNEL_ID,
      trackedAt: Date.now(),
      backfilled: false,
      permanent: true,
      discordId,
    };
    saveData();
    console.log(`Permanently tracking ${name} (${regionKey.toUpperCase()})`);
  }
}

async function handleUntrack(interaction) {
  const needle = interaction.options.getString('riot_id').trim().toLowerCase();
  const key = Object.keys(data.players).find((k) => data.players[k].name.toLowerCase() === needle);
  if (!key) return interaction.reply({ content: "That player isn't being tracked.", ephemeral: true });
  if (PERMANENT.some((p) => keyFor(p.name, p.regionKey) === key)) {
    return interaction.reply({ content: `**${data.players[key].name}** is permanently tracked (set in .env).`, ephemeral: true });
  }
  const { name } = data.players[key];
  delete data.players[key];
  saveData();
  await interaction.reply(`Stopped tracking **${name}**.`);
}

// Admin check for Mayhem detection: every game type / map pair in the saved games, with counts.
async function handleGameTypes(interaction) {
  const counts = {};
  for (const p of Object.values(data.players)) {
    for (const g of p.games || []) {
      const k = `${g.q} @ ${g.map || '?'}`;
      counts[k] ??= { n: 0, who: new Set(), mayhem: isMayhem(g.q, g.map) };
      counts[k].n++;
      counts[k].who.add(short(p.name));
    }
  }
  const rows = Object.entries(counts)
    .sort((a, b) => b[1].n - a[1].n)
    .map(([k, c]) => `${c.mayhem ? '🌀' : '▫️'} \`${k}\` · ${c.n} games · ${[...c.who].slice(0, 6).join(', ')}`);
  const mode = MAYHEM_TYPES.size
    ? `MAYHEM_GAME_TYPES is set to: ${[...MAYHEM_TYPES].join(', ')}`
    : 'Auto-detecting (any Mayhem/Kiwi label, or a Howling Abyss game that is not plain ARAM).';
  await interaction.reply({
    content: [
      '**Game types in saved games** (🌀 = counted as Mayhem)',
      rows.join('\n') || 'No games saved yet.',
      '',
      mode,
      'If a Mayhem game shows as ▫️, put its label in MAYHEM_GAME_TYPES in .env and restart.',
    ]
      .join('\n')
      .slice(0, 2000),
    ephemeral: true,
  });
}

async function handleList(interaction) {
  const list = Object.values(data.players);
  if (!list.length) return interaction.reply('No players are being tracked. Use `/track` to add one.');
  await interaction.reply(
    list
      .map((p) => `• **${p.name}** (${p.regionKey.toUpperCase()})${p.permanent ? ' 📌' : ''}${p.playerChannelId ? ` → <#${p.playerChannelId}>` : ''}`)
      .join('\n'),
  );
}

// ---------- How-it-works channel ----------
// A read-only guide at the very top of the category. Rebuilt on every start so it always matches the bot.
const ensureGuideChannel = () =>
  ensureReadOnlyChannel('guideChannelId', '📖-how-it-works', 'What the League watch does and how to use it.', 0);

function buildGuide() {
  const ch = (id, fallback) => (data[id] ? `<#${data[id]}>` : `#${fallback}`);
  const signup = ch('signupChannelId', 'add-your-account');
  const stats = ch('statsChannelId', '📊-league-stats');
  const mayhem = ch('mayhemChannelId', '🌀-mayhem-stats');
  const duo = ch('duoChannelId', '🤝-duo-games');
  const highlights = ch('highlightsChannelId', '🎆-highlights');
  const mins = Math.round(POLL_SECONDS / 60);
  return [
    new EmbedBuilder()
      .setTitle('📖 How the League watch works')
      .setColor(0x5865f2)
      .setDescription(
        [
          `The bot watches everyone's League games and posts every win and loss here, with stats, awards and a lot of trash talk. It checks OP.GG about every ${mins} minute${mins === 1 ? '' : 's'}, so posts show up a few minutes after a game ends.`,
          '',
          '**1. Join in**',
          `Go to ${signup}, click **Add my account** and enter your Riot ID (like \`Name#TAG\`) and region. You can add up to ${SIGNUP_LIMIT} accounts.`,
          `You get your own channel, starting with your last ${BACKFILL_COUNT} games.`,
          '',
          '**2. Your channel**',
          'Every game gets a card showing the result, champ, KDA, CS, damage and when it ended. Ranked games also show your rank and how much LP you won or lost.',
          'You get pinged with a congrats or an insult after every game. **Promoted?** You get a proper congrats. **Demoted?** Everyone laughs at you.',
          `Don't want the pings? Click **Pings on/off** in ${signup}.`,
        ].join('\n'),
      ),
    new EmbedBuilder()
      .setTitle('📊 Stats, awards and rank roles')
      .setColor(0xf1c40f)
      .setDescription(
        [
          `${stats} has the Solo/Duo ladder and this week's Hall of Fame, Hall of Shame, Fun Facts and Records.`,
          '**Everything resets every Monday at 00:00 UK time**, so every week is a fresh race and anyone can win an award, whatever their rank. Average-based awards need at least 3 games that week.',
          '',
          '🗓️ **Weekly recap:** after Sunday night the bot posts last week\'s results: Player of the Week, biggest LP gain and loss, best duo, game of the week and more.',
          '',
          '🏅 **Rank roles:** you get a role for your Solo/Duo tier (Iron to Challenger). If you have several accounts, your highest one counts.',
        ].join('\n'),
      ),
    new EmbedBuilder()
      .setTitle('🔥 Streaks, highlights, duos and predictions')
      .setColor(0xe67e22)
      .setDescription(
        [
          '🔥 **Streaks:** win or lose 3, 5, 7 or 10+ in a row and the bot calls it out. Losing streaks come with a tilt meter 🟥🟥🟥⬜⬜.',
          `🎆 **Highlights:** pentakills, quadra kills, 20+ kill games, flawless games and 15+ death disasters also go in ${highlights}.`,
          `🤝 **Duos:** when 2 or more people on the watch play together, ${duo} gets one card for the whole group with everyone's stats. If friends end up on opposite teams, it's a ⚔️ **Civil War** card. The board at the top shows the best and worst duos.`,
          '',
          '🔮 **Predictions:** every game post has **Next game: Win / Loss** buttons. Call what a player does in their next game: right = **+10 pts**, wrong = **-5 pts**.',
          `It only counts if you called it **before** that game started, so no betting after you've seen the result. You can't bet on yourself to lose. Full leaderboard in ${ch('pointsChannelId', '🔮-predictions')}, your own score with `/points`.`,
        ].join('\n'),
      ),
    new EmbedBuilder()
      .setTitle('🌀 ARAM: Mayhem')
      .setColor(0xff6b9d)
      .setDescription(
        [
          `OP.GG can't see Mayhem games, so they're tracked separately in ${mayhem}. There are two ways to get yours in:`,
          '',
          '**Mayhem Helper (automatic, Windows)**',
          '1. Type `/mayhem-helper`. The bot sends you a file only you can see.',
          '2. Double-click it. If Windows says "Windows protected your PC", click **More info → Run anyway**.',
          '3. Done. It starts with Windows and sends your Mayhem games while League is open, including your recent older ones.',
          "It only reads **your own** match history from the League client on your PC. It never asks for or sees your password. The file has a personal code in it, so **don't share it**. If it leaks, run `/mayhem-helper new_code:True`.",
          '',
          '**By hand**',
          '`/mayhem add` with the result, champ and K/D/A (damage and game length are optional). Logged the wrong thing? `/mayhem undo`.',
        ].join('\n'),
      ),
    new EmbedBuilder()
      .setTitle('⌨️ Commands')
      .setColor(0x3498db)
      .setDescription(
        [
          '`/profile` · your card (or someone else\'s): rank, LP this week, last 10 games, best champs, awards, prediction points',
          '`/compare` · two players side by side, plus their record together and head to head',
          '`/roast` · roasts someone based on their worst recent game',
          '`/points` · your prediction points, rank, accuracy, streak and open calls',
          '`/mayhem add` · `/mayhem undo` · `/mayhem-helper` · Mayhem tracking (see above)',
          '`/tracked` · everyone on the watch',
          '',
          '**Admins:** `/track` adds an account (and can link it to someone\'s Discord or make it permanent) · `/link` attaches a Discord user to an account · `/untrack` removes one · `/gametypes` shows which game types count as Mayhem',
          '',
          '📌 Permanent accounts can\'t be removed with the button. Ask an admin.',
        ].join('\n'),
      )
      .setFooter({ text: 'Game data comes from OP.GG and the Mayhem Helper. This guide updates itself when the bot restarts.' }),
  ];
}

async function updateGuideChannel() {
  const channel = await ensureGuideChannel();
  if (!channel) return;
  await upsertBoard(channel, 'guideMessageId', '📖 How the League watch works', {
    content: '',
    embeds: buildGuide(),
    allowedMentions: { parse: [] },
  });
}

// ---------- Running on more than one PC ----------
// Only one copy of the bot is "active" (posting, editing, answering buttons). The active copy edits a heartbeat
// message in #🔧-bot-admin every check and attaches its data.json to it every 10 minutes. Any other copy just
// watches that heartbeat; if it goes quiet for a few minutes, the standby copy loads the attached data and takes over.
const INSTANCE_FILE = path.join(__dirname, '.instance-id'); // per folder, so a restart on the same PC keeps its turn
const INSTANCE_ID = (() => {
  try {
    const id = fs.readFileSync(INSTANCE_FILE, 'utf8').trim();
    if (/^[a-f0-9]{8}$/.test(id)) return id;
  } catch {
    // first run
  }
  const id = crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(INSTANCE_FILE, id);
  return id;
})();
const HOST = require('os').hostname();
const HEARTBEAT_TAG = '🫀 **Bot heartbeat**';
const HEARTBEAT_STALE = Math.max(5 * 60 * 1000, POLL_SECONDS * 3000); // no heartbeat for this long = take over
const SNAPSHOT_EVERY = 10 * 60 * 1000;
let isActive = false;
let lastSnapshotAt = 0;

async function findHeartbeat(channel) {
  const msgs = await channel.messages.fetch({ limit: 50 });
  const beats = [...msgs.values()]
    .filter((m) => m.author.id === client.user.id && m.content.startsWith(HEARTBEAT_TAG))
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  for (const extra of beats.slice(1)) await extra.delete().catch(() => {}); // only ever keep one
  return beats[0] || null;
}
const heartbeatOwner = (msg) => msg?.content.match(/instance `([a-f0-9]{8})`/)?.[1] || null;
const heartbeatAge = (msg) => (msg ? Date.now() - (msg.editedTimestamp || msg.createdTimestamp) : Infinity);

// Swap in another copy's data.json if it's newer than ours.
async function loadSnapshot(msg) {
  const file = msg?.attachments.find((a) => a.name === 'data.json');
  if (!file) return false;
  try {
    const snap = await (await fetch(file.url)).json();
    if (snap?.source !== 'opgg' || (snap.savedAt || 0) <= (data.savedAt || 0)) return false;
    for (const k of Object.keys(data)) delete data[k];
    Object.assign(data, snap);
    mayhemPosted = null;
    saveData();
    console.log(`Loaded the latest data from the other copy (saved ${new Date(snap.savedAt).toLocaleString('en-GB')})`);
    return true;
  } catch (err) {
    console.error("Couldn't load the other copy's data:", err.message);
    return false;
  }
}

// Returns true if this copy should do the work right now.
async function electionTick() {
  const channel = await ensureAdminChannel();
  if (!channel) return true; // nowhere to coordinate: just run
  let beat = await findHeartbeat(channel);
  const owner = heartbeatOwner(beat);
  if (owner && owner !== INSTANCE_ID && heartbeatAge(beat) < HEARTBEAT_STALE) {
    if (isActive) console.log(`Another copy (instance ${owner}) is active now. Standing by.`);
    isActive = false;
    return false;
  }
  const takingOver = !isActive;
  if (takingOver && owner && owner !== INSTANCE_ID) await loadSnapshot(beat); // pick up where the other copy left off

  const content =
    `${HEARTBEAT_TAG} · active on **${HOST}** (instance \`${INSTANCE_ID}\`) · checked <t:${Math.floor(Date.now() / 1000)}:R>\n` +
    '-# Only this copy posts. Any other running copy waits and takes over if this one stops.';
  const snapshot = Date.now() - lastSnapshotAt >= SNAPSHOT_EVERY || takingOver;
  const json = snapshot ? Buffer.from(JSON.stringify(data)) : null;
  const files = json && json.length < 7.5 * 1024 * 1024 ? [{ attachment: json, name: 'data.json' }] : null;
  const payload = { content, allowedMentions: { parse: [] }, ...(files ? { files, attachments: [] } : {}) };
  beat = beat ? await beat.edit(payload) : await channel.send(payload);
  if (files) lastSnapshotAt = Date.now();

  if (takingOver) {
    // Two copies starting at the same moment: wait, then check who wrote last. The last writer wins.
    await new Promise((r) => setTimeout(r, 3000 + Math.random() * 4000));
    const again = await findHeartbeat(channel);
    if (heartbeatOwner(again) && heartbeatOwner(again) !== INSTANCE_ID) {
      console.log('Another copy started at the same time and won. Standing by.');
      return false;
    }
    isActive = true;
    console.log(`This copy is active (instance ${INSTANCE_ID} on ${HOST}).`);
  }
  return true;
}

let setupDone = false;
async function tick() {
  const active = await electionTick().catch((err) => {
    console.error("Couldn't check the heartbeat:", err.message);
    return isActive; // keep doing whatever we were doing
  });
  if (!active) return;
  if (!setupDone) {
    setupDone = true;
    await ensureSignupChannel().catch((err) => console.error("Couldn't set up the sign-up channel:", err.message));
    adminAlert(`🟢 Bot active on **${HOST}**. Watching ${Object.keys(data.players).length} accounts, checking every ${POLL_SECONDS}s.`);
    await ensurePermanentPlayers();
    await processHelperInbox().catch((err) => console.error("Couldn't read the Mayhem inbox:", err.message));
    await pollAll();
    // Guide goes up after the first check, so the channels it links to exist by then.
    await updateGuideChannel().catch((err) => console.error("Couldn't update the guide channel:", err.message));
    return;
  }
  await pollAll();
}

// ---------- Discord client ----------
// GuildMessages lets the bot see Mayhem Helper messages (they @-mention the bot, so no privileged intent is needed).
const intents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages];
if (process.env.MESSAGE_CONTENT_INTENT === 'true') intents.push(GatewayIntentBits.MessageContent);
const client = new Client({ intents });

client.on('messageCreate', (msg) => {
  if (!isActive || msg.channelId !== data.mayhemInboxId) return; // the standby copy leaves it to the active one
  ingestHelperMessage(msg).catch((err) => console.error('Mayhem Helper message failed:', err.message));
});

client.once('clientReady', async () => {
  console.log(`Logged in as ${client.user.tag} (instance ${INSTANCE_ID} on ${HOST})`);
  const guild = await client.guilds.fetch(GUILD_ID);
  await guild.commands.set(commands);
  console.log('Slash commands registered.');

  await loadDdragon();
  setInterval(loadDdragon, 6 * 60 * 60 * 1000);

  backupData();
  // A short random wait, so two copies started together don't check the heartbeat at the same instant.
  await new Promise((r) => setTimeout(r, Math.random() * 5000));
  let ticking = false;
  const run = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await tick();
    } finally {
      ticking = false;
    }
  };
  await run();
  if (!isActive) console.log('Another copy of the bot is active. This one is on standby and will take over if it stops.');
  setInterval(run, POLL_SECONDS * 1000);
  console.log(`Checking every ${POLL_SECONDS}s.`);
});

client.on('interactionCreate', async (interaction) => {
  if (!isActive) return; // only the active copy answers buttons and commands
  try {
    if (interaction.isButton() && interaction.customId.startsWith('signup_')) return await handleSignupButton(interaction);
    if (interaction.isButton() && interaction.customId.startsWith('bet:')) return await handleBet(interaction);
    if (interaction.isModalSubmit() && interaction.customId === 'signup_modal') return await handleSignupModal(interaction);
    if (interaction.isStringSelectMenu() && interaction.customId === 'signup_remove_pick') return await handleSignupRemove(interaction);
    if (!interaction.isChatInputCommand()) return;
    if (interaction.commandName === 'track') await handleTrack(interaction);
    else if (interaction.commandName === 'link') await handleLink(interaction);
    else if (interaction.commandName === 'untrack') await handleUntrack(interaction);
    else if (interaction.commandName === 'tracked') await handleList(interaction);
    else if (interaction.commandName === 'gametypes') await handleGameTypes(interaction);
    else if (interaction.commandName === 'mayhem-helper') await handleHelperCommand(interaction);
    else if (interaction.commandName === 'mayhem') await handleMayhemCommand(interaction);
    else if (interaction.commandName === 'points') await handlePoints(interaction);
    else if (interaction.commandName === 'profile') await handleProfile(interaction);
    else if (interaction.commandName === 'compare') await handleCompare(interaction);
    else if (interaction.commandName === 'roast') await handleRoast(interaction);
  } catch (err) {
    console.error(err);
    const msg = "Couldn't reach OP.GG right now. Try again in a minute.";
    if (interaction.deferred || interaction.replied) await interaction.editReply(msg).catch(() => {});
    else await interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
  }
});

client.login(DISCORD_TOKEN);

module.exports = { buildEmbed, buildStatsEmbeds, buildMayhemEmbeds, recordGames, isMayhem, data, buildBoard, buildRecap, buildDuoBoard, buildTeamUpPost, teamUps, teamUpRecords, weekStart, streakLine, highlightsOf, settleBets, personStats, viewFor, handleProfile, handleCompare, handleRoast, handleBet, betButtons, clientGame, ingestHelperMessage, handleMayhemCommand, handleHelperCommand, buildGuide, loadDdragon, refreshPostedCards, gameIdOf, client, electionTick, upsertBoard, alreadyPosted, INSTANCE_ID, isActiveNow: () => isActive, buildPointsBoard, handlePoints, pointsRanking };
module.exports.rankShout = rankShout; module.exports.PERMANENT = PERMANENT;
