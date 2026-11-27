// Fetches match history from OP.GG's public MCP endpoint (no API key needed).
// It isn't an official API, so it may change or rate-limit without notice.

const ENDPOINT = 'https://mcp-api.op.gg/mcp';

const MATCH_FIELDS = [
  'data.game_history[].{id,created_at,game_type,game_map,game_length_second}',
  'data.game_history[].participants[].summoner.{game_name,tagline}',
  'data.game_history[].participants[].{champion_id,champion_name,position,team_key,items[]}',
  'data.game_history[].participants[].stats.{kill,death,assist,result,minion_kill,neutral_minion_kill,total_damage_dealt_to_champions,op_score,op_score_rank,largest_multi_kill}',
];

let requestId = 0;

async function callTool(name, args) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: ++requestId,
      method: 'tools/call',
      params: { name, arguments: { ...args, client_app: 'lol-discord-announcer/1.0' } },
    }),
  });
  if (!res.ok) throw new Error(`OP.GG HTTP ${res.status}`);

  let text = await res.text();
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    // Take the last "data:" line of the event stream.
    const lines = text.split('\n').filter((l) => l.startsWith('data:'));
    text = lines.length ? lines[lines.length - 1].slice(5) : '{}';
  }
  const msg = JSON.parse(text);
  if (msg.error) {
    const err = new Error(`OP.GG: ${msg.error.message}`);
    err.notFound = /not found/i.test(msg.error.message);
    throw err;
  }
  if (msg.result?.isError) throw new Error(`OP.GG: ${msg.result.content?.[0]?.text}`);
  return parseCompact(msg.result.content[0].text);
}

// OP.GG returns a compact format:
//   class Foo: a,b
//   Foo(1,"x")
// The class lines give field names; the last line holds the values in that order.
function parseCompact(text) {
  const classes = {};
  const lines = text.split('\n');
  let body = '';
  for (const line of lines) {
    const m = line.match(/^class (\w+): (.*)$/);
    if (m) classes[m[1]] = m[2].split(',').map((s) => s.trim());
    else if (line.trim()) body += line;
  }

  let i = 0;
  const ws = () => { while (/\s/.test(body[i])) i++; };

  function value() {
    ws();
    const c = body[i];
    if (c === '"') return string();
    if (c === '[') {
      i++;
      const arr = [];
      ws();
      if (body[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(value());
        ws();
        if (body[i] === ',') { i++; continue; }
        if (body[i] === ']') { i++; return arr; }
        throw new Error(`Unexpected "${body[i]}" at ${i}`);
      }
    }
    const word = body.slice(i).match(/^[A-Za-z_]\w*/);
    if (word) {
      i += word[0].length;
      const w = word[0];
      if (w === 'null' || w === 'None') return null;
      if (w === 'true' || w === 'True') return true;
      if (w === 'false' || w === 'False') return false;
      ws();
      if (body[i] !== '(') throw new Error(`Expected ( after ${w}`);
      i++;
      const args = [];
      ws();
      if (body[i] !== ')') {
        for (;;) {
          args.push(value());
          ws();
          if (body[i] === ',') { i++; continue; }
          if (body[i] === ')') break;
          throw new Error(`Unexpected "${body[i]}" at ${i}`);
        }
      }
      i++;
      const fields = classes[w] || [];
      const obj = {};
      args.forEach((v, idx) => { obj[fields[idx] ?? idx] = v; });
      return obj;
    }
    const num = body.slice(i).match(/^-?\d+(\.\d+)?([eE][-+]?\d+)?/);
    if (num) { i += num[0].length; return Number(num[0]); }
    throw new Error(`Unexpected "${c}" at ${i}`);
  }

  function string() {
    let j = i + 1;
    while (body[j] !== '"') j += body[j] === '\\' ? 2 : 1;
    const s = JSON.parse(body.slice(i, j + 1));
    i = j + 1;
    return s;
  }

  return value();
}

// Returns recent games, newest first. Each game has exactly one participant: the player.
async function listMatches(gameName, tagLine, region, limit = 10) {
  const out = await callTool('lol_list_summoner_matches', {
    game_name: gameName,
    tag_line: tagLine,
    region: region.toUpperCase(),
    limit: Math.min(20, Math.max(5, limit)),
    desired_output_fields: MATCH_FIELDS,
  });
  return out?.data?.game_history || [];
}

// Current rank per queue: { SOLORANKED: { tier, division, lp, win, lose, image }, FLEXRANKED: {...}, ... }
async function getRanks(gameName, tagLine, region) {
  const out = await callTool('lol_get_summoner_profile', {
    game_name: gameName,
    tag_line: tagLine,
    region: region.toUpperCase(),
    desired_output_fields: [
      'data.summoner.league_stats[].tier_info.{tier,division,lp,tier_image_url}',
      'data.summoner.league_stats[].{game_type,win,lose}',
    ],
  });
  const ranks = {};
  for (const s of out?.data?.summoner?.league_stats || []) {
    if (!s.tier_info?.tier) continue; // unranked in this queue
    ranks[s.game_type] = {
      tier: s.tier_info.tier,
      division: s.tier_info.division,
      lp: s.tier_info.lp ?? 0,
      win: s.win ?? 0,
      lose: s.lose ?? 0,
      image: s.tier_info.tier_image_url,
    };
  }
  return ranks;
}

module.exports = { listMatches, getRanks, parseCompact };
