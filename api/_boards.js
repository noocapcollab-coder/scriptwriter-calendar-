// Shared by api/scripts.js and api/add-topic.js so the roster can never drift
// between reading and writing. Files prefixed with _ are not routed by Vercel.

export const NOTION = 'https://api.notion.com/v1';
export const VERSION = '2025-09-03';

// dateProp (optional) names the date column that holds the posting date, for
// boards where the "first column mentioning post" guess picks the wrong one.
//
// format is a property of the board: REELS boards are short form throughout.
// Add a long-form YouTube board through the page's Creators panel.
export const BOARDS = [
  { creator: 'Brad',    ds: '28b508e9-9dda-81ba-8d7f-000b84b83fbd', format: 'Short' },
  { creator: 'Chris',   ds: '2a1508e9-9dda-8125-bd63-000bb75578dd', format: 'Short' },
  { creator: 'Lindsay', ds: '301508e9-9dda-811b-83c7-000b46be09b1', format: 'Short' },
  { creator: 'Emtech',  ds: '328508e9-9dda-8000-b3c9-000b0d791507', format: 'Short' },
  { creator: 'Duncan',  ds: '328508e9-9dda-8186-b4ca-000bd212e84b', format: 'Short' },
  { creator: 'Valeri',  ds: 'f0dbec00-505d-4e16-8e51-b2fcfea21445', format: 'Short' },
  // Nicole's dashboard only holds linked "View of…" copies, so point straight at
  // the source: NICOLE'S CONTENT DATABASE (Client Portals / TEMPLATE DATABASE).
  // It mixes short and long form; each row's Format column decides which.
  // Nicole stopped working with NOOCAP on 7 Nov 2026, so her board is off the calendar.
  // { creator: 'Nicole',    ds: '25b449d2-35ba-4026-992e-39af9974b158', format: 'Short' },
  // DAVID IYA CONTENT PLANNER, the source board on his dashboard. Pointing at
  // the board itself, because looking it up through the dashboard page broke.
  // New topics get their date in POST DATE, like every other board (Harsh, Nov 14). Older cards that only have
  // DUE DATE still show, because the calendar falls back to any date on the card.
  { creator: 'David Iya', ds: '898508e9-9dda-8383-ad90-070f01618f5a', format: 'Short', dateProp: 'POST DATE' },
  // AI LEARNS - CONTENT, the source board on the AI LEARNS dashboard (added 31 Oct 2026)
  { creator: 'AI Learns', ds: 'af9dcf07-9aef-4ee1-b627-bbc904dfe227', format: 'Short' },
  // SULEIMAN NAJIM - CONTENT, the source board on his dashboard (added 28 Nov 2026). Like David's, it has both
  // POST DATE and DUE DATE, so the posting date is pinned to POST DATE.
  { creator: 'Suleiman', ds: '425508e9-9dda-8152-bacd-000bcd694d0d', format: 'Short', dateProp: 'POST DATE' }
];

// Notion allows an integration about 3 requests a second, shared with every
// n8n workflow using the same token. Every call in this project goes through
// notionFetch, which spaces calls out and, when Notion answers 429 (rate
// limited) or a 5xx blip, waits as long as Notion asks and tries again.
const GAP_MS = 380;
const MAX_TRIES = 5;
let nextSlot = 0;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function slot() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + GAP_MS;
  if (at > now) await sleep(at - now);
}

export async function notionFetch(url, opts = {}) {
  let wait = 1000;
  for (let i = 1; ; i++) {
    await slot();
    const r = await fetch(url, opts);
    const retryable = r.status === 429 || r.status === 502 || r.status === 503 || r.status === 504;
    if (!retryable || i >= MAX_TRIES) return r;
    const ra = parseFloat(r.headers.get('retry-after'));
    const ms = Number.isFinite(ra) ? ra * 1000 : wait;
    // Push the shared queue back too, so other calls don't pile straight in.
    nextSlot = Math.max(nextSlot, Date.now() + ms);
    await sleep(ms);
    wait = Math.min(wait * 2, 8000);
  }
}

export function headers() {
  return {
    'Authorization': 'Bearer ' + process.env.NOTION_TOKEN,
    'Notion-Version': VERSION,
    'Content-Type': 'application/json'
  };
}

// "Name:id:Long" from the page's own roster editor. Ids are normalised and
// format-checked; anything malformed is dropped rather than queried.
export function parseExtra(raw) {
  if (!raw) return [];
  return String(raw).split(',').slice(0, 12).map(pair => {
    const i = pair.indexOf(':');
    if (i < 1) return null;
    const creator = pair.slice(0, i).trim().slice(0, 40);
    const rest = pair.slice(i + 1).trim().split(':');
    const hex = rest[0].replace(/-/g, '').toLowerCase();
    const format = /^long$/i.test(rest[1] || '') ? 'Long' : 'Short';
    if (!creator || !/^[0-9a-f]{32}$/.test(hex)) return null;
    const ds = [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
    return { creator, ds, format };
  }).filter(Boolean);
}

export function rosterFor(query) {
  const hidden = String(query.hide || '').split(',').map(x => x.trim()).filter(Boolean);
  const extra = parseExtra(query.extra);
  const seenDs = new Set();
  const seenName = new Set();
  // Built-in entries come first, so a hand-added duplicate of the same creator
  // loses rather than appearing twice.
  return BOARDS.concat(extra)
    .filter(b => !hidden.includes(b.creator))
    .filter(b => {
      const name = b.creator.trim().toLowerCase();
      if (seenDs.has(b.ds) || seenName.has(name)) return false;
      seenDs.add(b.ds); seenName.add(name); return true;
    });
}


// Notion has two ids per database: the database id you get from a page link,
// and the data source id the query endpoint actually wants. Pasting the wrong
// one is the usual cause of a 404, so resolve it rather than making the user
// hunt for it: try the id as given, and if it isn't a data source, ask the
// databases endpoint which data source belongs to it.
const dsCache = new Map();

export async function resolveDs(id, creator) {
  const hit = dsCache.get(id);
  if (hit) return hit;

  const direct = await notionFetch(`${NOTION}/data_sources/${id}`, { headers: headers() });
  if (direct.ok) { dsCache.set(id, id); return id; }

  // Might be a database id. Only take it if it actually names a data source —
  // a page id can come back 200 here with nothing useful on it, so a miss
  // falls through to the page walk rather than giving up.
  const asDb = await notionFetch(`${NOTION}/databases/${id}`, { headers: headers() });
  if (asDb.ok) {
    const j = await asDb.json().catch(() => ({}));
    const first = (j.data_sources || [])[0];
    if (first && first.id) { dsCache.set(id, first.id); return first.id; }
  }

  // Otherwise treat it as a dashboard page and look inside for a board,
  // preferring one whose title mentions REELS.
  const probe = await notionFetch(`${NOTION}/blocks/${id}/children?page_size=1`, { headers: headers() });
  if (!probe.ok) {
    throw new Error(probe.status === 404
      ? 'the integration cannot see that page or board — open it in Notion, ' +
        'then ••• → Connections → add the NOOCAP Ops Dashboard integration'
      : `could not read that page (${probe.status})`);
  }

  const inside = await databaseInsidePage(id);
  if (inside) {
    const resolved = await resolveDs(inside, creator);
    dsCache.set(id, resolved);
    return resolved;
  }

  const searched = await findBoardByName(creator);
  if (searched && searched !== id) {
    const resolved = await resolveDs(searched, null);
    dsCache.set(id, resolved);
    return resolved;
  }

  throw new Error('that page opened fine but the board on it is a linked "View of…" copy, ' +
    'which Notion does not expose — share the original REELS board with the integration ' +
    'and use its id');
}

// Walk a page's blocks a couple of levels deep (boards often sit inside
// columns or toggles) and return the best child database id.
async function databaseInsidePage(pageId, depth = 0, seen = new Set()) {
  if (depth > 3 || seen.has(pageId)) return null;
  seen.add(pageId);
  const r = await notionFetch(`${NOTION}/blocks/${pageId}/children?page_size=100`, { headers: headers() });
  if (!r.ok) return null;
  const j = await r.json();
  const blocks = j.results || [];

  const dbs = blocks.filter(b => b.type === 'child_database');
  if (dbs.length) {
    const named = dbs.find(b => /reel/i.test((b.child_database && b.child_database.title) || ''));
    return (named || dbs[0]).id;
  }

  // A dashboard often points at the real board rather than holding it.
  for (const b of blocks) {
    if (b.type !== 'link_to_page') continue;
    const l = b.link_to_page || {};
    if (l.database_id) return l.database_id;
    if (l.data_source_id) return l.data_source_id;
    if (l.page_id) {
      const found = await databaseInsidePage(l.page_id, depth + 1, seen);
      if (found) return found;
    }
  }

  const containers = ['column_list', 'column', 'toggle', 'synced_block', 'callout', 'child_page'];
  for (const b of blocks) {
    if (b.type !== 'child_page' && !b.has_children) continue;
    if (!containers.includes(b.type)) continue;
    const found = await databaseInsidePage(b.id, depth + 1, seen);
    if (found) return found;
  }
  return null;
}

// Last resort: ask Notion for a board by name. Anything shared with the
// integration is searchable, so this finds boards a dashboard only links to.
async function findBoardByName(creator) {
  if (!creator) return null;
  const r = await notionFetch(`${NOTION}/search`, {
    method: 'POST', headers: headers(),
    body: JSON.stringify({ query: `${creator} REELS`, page_size: 20 })
  });
  if (!r.ok) return null;
  const j = await r.json();
  const first = String(creator).trim().split(/\s+/)[0].toLowerCase();

  const titleOf = o => {
    const t = o.title || (o.name ? [{ plain_text: o.name }] : []);
    return (Array.isArray(t) ? t.map(x => x.plain_text || '').join('') : String(t || '')).toLowerCase();
  };

  const hits = (j.results || []).filter(o => o.object === 'database' || o.object === 'data_source');
  const exact = hits.find(o => titleOf(o).includes(first) && /reel/.test(titleOf(o)));
  const loose = hits.find(o => titleOf(o).includes(first));
  const pick = exact || loose;
  return pick ? pick.id : null;
}


// Loads a card and confirms it lives on one of the roster's boards, so the
// write endpoints can never touch an arbitrary Notion page. Returns
// { page, ds, hex, board } or throws an Error carrying an http status.
export async function loadRosterCard(id, query) {
  const hex = String(id || '').replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw Object.assign(new Error('Bad card id'), { status: 400 });

  const pr = await notionFetch(`${NOTION}/pages/${hex}`, { headers: headers() });
  const page = await pr.json().catch(() => ({}));
  if (!pr.ok) throw Object.assign(new Error((page && page.message) || `Notion returned ${pr.status}`), { status: pr.status });

  const parent = page.parent || {};
  const parentIds = [parent.data_source_id, parent.database_id]
    .filter(Boolean).map(x => String(x).replace(/-/g, ''));
  const roster = rosterFor(query || {});
  // Built-in ids are usually the data source itself, so check them first
  // and only resolve (extra Notion calls) when nothing matched.
  for (const b of roster) {
    if (parentIds.includes(String(b.ds).replace(/-/g, ''))) return { page, ds: b.ds, hex, board: b };
  }
  for (const b of roster) {
    try {
      const ds = await resolveDs(b.ds, b.creator);
      if (parentIds.includes(String(ds).replace(/-/g, ''))) return { page, ds, hex, board: b };
    } catch {}
  }
  throw Object.assign(new Error('That card is not on one of the creator boards'), { status: 403 });
}

// The card's stage column (the numbered 1- Idea ... 12- Posted flow). Boards also carry posting columns such as
// "YouTube Status" and "TikTok Status" (Zernio posting, Nov 30); taking the first "...status" column read those
// instead, so whole boards vanished from the calendar (Harsh, Dec 5). Exactly "Status" wins, then a status-type
// column, then a select named ...status that isn't a platform's posting column. Returns the property key or null.
export const PLATFORM_STATUS = /\b(youtube|yt|tiktok|instagram|insta|ig|facebook|fb|linkedin|x|twitter|threads|posting|post)\b/i;
export function stageKey(props) {
  const keys = Object.keys(props || {}).filter((k) => props[k] && (props[k].type === 'status' || props[k].type === 'select'));
  return keys.find((k) => /^\s*status\s*$/i.test(k))
    || keys.find((k) => props[k].type === 'status')
    || keys.find((k) => /status/i.test(k) && !PLATFORM_STATUS.test(k))
    || null;
}
