// RSS-Feeds lesen. Adresse, Titel und Datum kommen nur aus diesem Code.
import { decodeEntities, parseDate, USER_AGENT } from './page.mjs';

const MAX_CHARS = 5_000_000;

const unwrap = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
const tag = (block, name) => unwrap(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(block)?.[1] ?? '').trim();
const plain = (s) => decodeEntities(decodeEntities(s).replace(/<[^>]+>/g, ' ')).replace(/and#0?39;/g, '’').replace(/\s+/g, ' ').trim();

// RSS schreibt „Thu, 24 Dec 2026 08:00:00 EST“, das wird erst in eine eindeutige ISO-Angabe übersetzt.
function feedDate(raw, now) {
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : parseDate(new Date(ms).toISOString(), now);
}

export function parseFeed(xml, now = new Date()) {
  const items = [];
  for (const [, block] of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const url = decodeEntities(tag(block, 'feedburner:origLink') || tag(block, 'link'));
    const title = plain(tag(block, 'title'));
    if (!url || !title) continue;
    const description = plain(tag(block, 'description')).slice(0, 600);
    const content = plain(tag(block, 'content:encoded'));
    items.push({ url, title, description, text: content.length > description.length ? content : description, date: feedDate(tag(block, 'pubDate'), now) });
  }
  return items;
}

// Gibt die Einträge zurück oder wirft mit kurzem Grund.
export async function fetchFeed(url, { fetchFn = fetch, timeoutMs = 20000, now = new Date() } = {}) {
  const res = await fetchFn(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.8' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Status ${res.status}`);
  const items = parseFeed((await res.text()).slice(0, MAX_CHARS), now);
  if (!items.length) throw new Error('keine Einträge');
  return items;
}
