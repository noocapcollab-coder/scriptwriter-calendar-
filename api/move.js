// api/move.js — moves a card to another post date (drag on the calendar). Takes { id, date: 'YYYY-MM-DD' }.
//
// It writes the column the calendar reads the post date from (findPostDate in scripts.js), so a moved card lands
// on the new day and can't snap back: the board's pinned dateProp first, then the first date column mentioning
// "post" that already holds a date, then any column mentioning "post", then the date column that holds the date.

import { NOTION, headers, loadRosterCard, notionFetch } from './_boards.js';

export function postDateKey(props, prefer) {
  const dates = Object.keys(props).filter(k => props[k] && props[k].type === 'date');
  if (prefer && dates.includes(prefer)) return prefer;
  const filled = k => !!(props[k].date && props[k].date.start);
  return dates.find(k => /post/i.test(k) && filled(k))
    || dates.find(k => /post/i.test(k))
    || dates.find(filled)
    || dates[0]
    || null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  if (!process.env.NOTION_TOKEN) return res.status(500).json({ error: 'NOTION_TOKEN is not set in Vercel' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body) } catch { body = {} } }
  body = body || {};
  const date = String(body.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Date must be YYYY-MM-DD' });

  try {
    const { page, hex, board } = await loadRosterCard(body.id, req.query);
    const props = page.properties || {};
    const key = postDateKey(props, board && board.dateProp);
    if (!key) return res.status(422).json({ error: 'That card has no date column to move' });

    // Keep a time of day if the card had one, so a 6pm slot stays 6pm on the new day.
    const old = props[key].date && props[key].date.start;
    const start = old && old.length > 10 ? date + old.slice(10) : date;

    const r = await notionFetch(`${NOTION}/pages/${hex}`, {
      method: 'PATCH', headers: headers(),
      body: JSON.stringify({ properties: { [key]: { date: { start } } } })
    });
    const j = await r.json();
    if (!r.ok) return res.status(r.status).json({ error: (j && j.message) || `Notion returned ${r.status}` });
    return res.status(200).json({ id: j.id, date: start, column: key });
  } catch (e) {
    return res.status(e.status || 500).json({ error: String((e && e.message) || e) });
  }
}
