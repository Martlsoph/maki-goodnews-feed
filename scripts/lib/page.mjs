// Seite abrufen und auslesen. Adresse, Datum und Quelle kommen nur aus diesem Code.
export const USER_AGENT = 'MaKiGoodNewsBot/1.0 (news curation, non-commercial)';
const MAX_BYTES = 1_500_000;
const TEXT_LIMIT = 2000;

async function readLimited(res) {
  if (!res.body) return new Uint8Array(await res.arrayBuffer()).slice(0, MAX_BYTES);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MAX_BYTES) break;
  }
  return Buffer.concat(chunks).subarray(0, MAX_BYTES);
}

function decode(bytes, contentType) {
  const head = Buffer.from(bytes.subarray(0, 2048)).toString('latin1');
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /charset=["']?([\w-]+)/i.exec(head)?.[1] ?? 'utf-8';
  try { return new TextDecoder(charset).decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

// status: 'ok' | 'gone' (merken, nie wieder) | 'retry' (später erneut) | 'skip' (keine Webseite)
export async function fetchPage(url, { fetchFn = fetch, timeoutMs = 15000 } = {}) {
  try {
    const res = await fetchFn(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml', 'accept-language': 'de,en;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404 || res.status === 410) return { status: 'gone', code: res.status };
    if (!res.ok) return { status: 'retry', code: res.status };
    const type = res.headers.get('content-type') || '';
    if (type && !/html/i.test(type)) return { status: 'skip', code: res.status };
    return { status: 'ok', code: res.status, html: decode(await readLimited(res), type) };
  } catch (err) {
    return { status: 'retry', code: err?.name || 'error' };
  }
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', eacute: 'é', egrave: 'è', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', bdquo: '„', shy: '' };
export const decodeEntities = (s) => s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return ENTITIES[e] ?? m;
  const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n <= 0x10ffff ? String.fromCodePoint(n) : m;
});

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

function metaMap(html) {
  const map = {};
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const key = (a.property || a.name || a.itemprop || '').toLowerCase();
    if (key && a.content && !map[key]) map[key] = a.content.trim();
  }
  return map;
}

function jsonLdNodes(html) {
  const nodes = [];
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      nodes.push(v);
      if (v['@graph']) walk(v['@graph']);
      if (v.mainEntity) walk(v.mainEntity);
    }
  };
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { walk(JSON.parse(m[1].trim())); } catch { /* kaputtes JSON-LD ignorieren */ }
  }
  return nodes;
}

// Nur eindeutige ISO-Angaben. Ohne Zeitzone oder bei 00:00:00 gilt die Uhrzeit als unbekannt. Nie schätzen.
export function parseDate(raw, now = new Date()) {
  if (typeof raw !== 'string') return null;
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?/i.exec(raw);
  if (!m) return null;
  const [, y, mo, d, h, mi, s = '00', zone] = m;
  const day = `${y}-${mo}-${d}`;
  const check = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== day) return null;
  if (check.getTime() > now.getTime() + 2 * 86400000) return null;
  if (!h || !zone || (h === '00' && mi === '00' && s === '00')) return { value: day, timeKnown: false };
  const full = new Date(`${day}T${h}:${mi}:${s}${zone.toUpperCase().replace(/([+-]\d{2})(\d{2})$/, '$1:$2')}`);
  if (Number.isNaN(full.getTime())) return null;
  return { value: full.toISOString().replace('.000Z', 'Z'), timeKnown: true };
}

function findDate(html, meta, nodes, now) {
  const isArticle = (n) => /Article|BlogPosting|Report/i.test([n['@type']].flat().join(' '));
  const candidates = [
    ...nodes.filter(isArticle).map((n) => n.datePublished),
    ...nodes.map((n) => n.datePublished),
    meta['article:published_time'],
    meta.datepublished,
  ];
  const timeTags = (part) => [...part.matchAll(/<time\b[^>]*>/gi)].map((m) => attrs(m[0]));
  const marked = timeTags(html).filter((a) => a.itemprop === 'datePublished' || 'pubdate' in a);
  const article = /<article\b[\s\S]*?<\/article>/i.exec(html)?.[0] ?? '';
  candidates.push(...marked.map((a) => a.datetime), ...timeTags(article).map((a) => a.datetime));
  for (const c of candidates) {
    const parsed = parseDate(c, now);
    if (parsed) return parsed;
  }
  return null;
}

function bodyText(html, limit = TEXT_LIMIT) {
  const clean = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ');
  const part = /<article\b[\s\S]*<\/article>/i.exec(clean)?.[0] ?? /<main\b[\s\S]*<\/main>/i.exec(clean)?.[0] ?? /<body\b[\s\S]*/i.exec(clean)?.[0] ?? clean;
  return decodeEntities(part.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, limit);
}

export function extractPage(html, url, now = new Date()) {
  const meta = metaMap(html);
  const nodes = jsonLdNodes(html);
  const publisher = nodes.map((n) => [n.publisher].flat()[0]?.name).find((n) => typeof n === 'string');
  const host = new URL(url).hostname.replace(/^www\./, '');
  return {
    lang: attrs(/<html\b[^>]*>/i.exec(html)?.[0] ?? '').lang ?? '',
    description: (meta['og:description'] || meta.description || '').slice(0, 600),
    sourceName: (meta['og:site_name'] || decodeEntities(publisher || '') || host).trim().slice(0, 80),
    date: findDate(html, meta, nodes, now),
    text: bodyText(html),
    fullText: bodyText(html, Infinity),
  };
}
