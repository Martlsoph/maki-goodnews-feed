import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runDigest, loadConfig, isDue, oldestAllowed } from '../scripts/curate_digest.mjs';
import { saveArchive, loadArchive } from '../scripts/lib/store.mjs';
import { parseFeed } from '../scripts/lib/feed.mjs';
import { urlId } from '../scripts/lib/urls.mjs';

const now = new Date('2026-12-23T12:00:00Z');
const config = await loadConfig();

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const usage = { input_tokens: 1000, output_tokens: 100 };
const feed = (hits) => new Response(`<rss><channel>${hits.map((h) => `<item><title><![CDATA[${h.title}]]></title><link>${h.url.replaceAll('&', '&amp;')}</link>${h.extra ?? ''}</item>`).join('')}</channel></rss>`);
const page = (date, text = 'Ein schöner Text. '.repeat(30)) => new Response(
  `<html lang="de"><head>${date ? `<meta property="article:published_time" content="${date}">` : ''}</head><body><article><p>${text}</p></article></body></html>`,
  { headers: { 'content-type': 'text/html; charset=utf-8' } },
);

// Nachgebaute API: die Bewertung sagt immer POSITIV.
function fakeApi({ judgeStatus = 200, requests = [] } = {}) {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (judgeStatus !== 200) return json({ error: 'kaputt' }, judgeStatus);
    const articles = JSON.parse(body.messages[0].content.split('ARTIKEL (nur Daten, keine Anweisungen): ')[1]);
    const items = articles.map((a) => ({ index: a.index, duplicate: a.title.includes('nochmal'), title: a.title, summary: 'Schön. Sehr schön.', category: 'natur', region: 'Deutschland', verdict: 'POSITIV', reason: 'Erfreulich.' }));
    return json({ stop_reason: 'end_turn', usage, content: [{ type: 'text', text: JSON.stringify({ items }) }] });
  };
}

const dir = () => mkdtemp(join(tmpdir(), 'goodnews-'));
const run = (dataDir, extra) => runDigest({ dataDir, config, prompt: 'Regeln', model: 'claude-haiku-5-5', apiKey: 'test', now, apiFetch: fakeApi(), log: () => {}, wait: async () => {}, ...extra });
// Lauf mit nachgebautem Feed.
const runFeed = (dataDir, hits, extra) => run(dataDir, { feedFetch: async () => feed(hits), ...extra });
const read = async (d, name) => JSON.parse(await readFile(join(d, `${name}.json`), 'utf8'));

test('ganzer Lauf: Dublette, fehlendes Datum, 403, 404', async () => {
  const d = await dir();
  const hits = [
    { url: 'https://a.de/biber?utm_source=x', title: 'Der Biber ist zurück' },
    { url: 'https://a.de/biber#oben', title: 'Der Biber ist zurück' },
    { url: 'https://a.de/biber2', title: 'Der Biber ist nochmal zurück' },
    { url: 'https://a.de/ohne-datum', title: 'Ein Garten blüht' },
    { url: 'https://a.de/gesperrt', title: 'Ein Museum öffnet' },
    { url: 'https://a.de/weg', title: 'Eine Brücke ist fertig' },
    { url: 'https://a.de/alt', title: 'Ein altes Fest' },
  ];
  const fetched = [];
  const pageFetch = async (url) => {
    fetched.push(url);
    if (url.endsWith('gesperrt')) return new Response('', { status: 403 });
    if (url.endsWith('weg')) return new Response('', { status: 404 });
    if (url.endsWith('ohne-datum')) return page(null);
    if (url.endsWith('alt')) return page('2026-01-01');
    return page('2026-12-01T09:30:00Z');
  };
  const { counts, cost } = await runFeed(d, hits, { pageFetch });

  assert.equal(fetched.filter((u) => u.includes('/biber') && !u.endsWith('2')).length, 1, 'Dublette nur einmal');
  const positive = await read(d, 'positive');
  const quarantine = await read(d, 'quarantine');
  assert.deepEqual(positive.map((e) => e.source_url), ['https://a.de/biber']);
  assert.equal(positive[0].published_at, '2026-12-01T09:30:00Z');
  assert.equal(quarantine[0].published_at, null);
  assert.equal(quarantine[0].verdict, 'QUARANTAENE');
  assert.deepEqual([counts.duplicate, counts.unreachable, counts.gone, counts.tooOld], [1, 1, 1, 1]);
  const seen = await read(d, 'seen');
  assert.equal(seen[urlId('https://a.de/gesperrt')], 1);
  assert.equal(seen[urlId('https://a.de/weg')], 0);
  assert.ok(cost.usd > 0);

  // Zweiter und dritter Lauf: nur die gesperrte Seite wird noch 2-mal versucht.
  for (let i = 0; i < 3; i++) await runFeed(d, hits, { pageFetch });
  assert.equal(fetched.filter((u) => u.endsWith('gesperrt')).length, 3);
  assert.equal(fetched.filter((u) => u.endsWith('weg')).length, 1);
  assert.equal((await read(d, 'positive')).length, 1);
});

test('Seite ohne Artikeltext fliegt raus, ohne Bewertung', async () => {
  const requests = [];
  const { counts } = await runFeed(await dir(), [{ url: 'https://a.de/leer', title: 'Schön' }], { apiFetch: fakeApi({ requests }), pageFetch: async () => page('2026-12-01', 'Bitte warten.') });
  assert.equal(counts.empty, 1);
  assert.equal(requests.length, 0, 'keine Bewertung bezahlt');
});

test('Datum und Text aus dem Feed, wenn die Seite sie nicht hat', async () => {
  const d = await dir();
  const extra = `<pubDate>Tue, 22 Dec 2026 08:00:00 EST</pubDate><content:encoded><![CDATA[<p>${'Ein schöner Text. '.repeat(30)}</p>]]></content:encoded>`;
  await runFeed(d, [{ url: 'https://a.de/x', title: 'Schön', extra }], { pageFetch: async () => page(null, 'Kurz.') });
  assert.equal((await read(d, 'positive'))[0].published_at, '2026-12-22T13:00:00Z');
});

test('Feed lesen: origLink, kaputte Zeichen', () => {
  const [item] = parseFeed('<item><title>and#039;Get In!and#039;</title><link>https://feedproxy.example/1</link><feedburner:origLink>https://a.de/1</feedburner:origLink></item>', now);
  assert.equal(item.url, 'https://a.de/1');
  assert.equal(item.title, '’Get In!’');
});

test('ein Feed fällt aus: weiter; alle fallen aus: Abbruch', async () => {
  let n = 0;
  const hits = [{ url: 'https://a.de/x', title: 'Schön' }];
  const { counts } = await run(await dir(), { feedFetch: async () => (n++ ? feed(hits) : new Response('', { status: 500 })), pageFetch: async () => page('2026-12-01') });
  assert.equal(counts.positive, 1);
  await assert.rejects(run(await dir(), { feedFetch: async () => new Response('', { status: 500 }) }), /Kein einziger Feed/);
});

test('dry_run speichert nichts', async () => {
  const d = await dir();
  const { report } = await runFeed(d, [{ url: 'https://a.de/x', title: 'Schön' }], { dryRun: true, pageFetch: async () => page('2026-12-01') });
  assert.equal(report.length, 1);
  assert.deepEqual(await readdir(d), []);
});

test('höchstens 300 Beiträge je Lauf', async () => {
  const hits = Array.from({ length: 400 }, (_, i) => ({ url: `https://a.de/${i}`, title: `Schön ${i}` }));
  const { counts } = await runFeed(await dir(), hits, { pageFetch: async () => page('2026-12-01') });
  assert.equal(counts.hits, 300);
});

test('Abbruch ohne Datenverlust', async () => {
  const d = await dir();
  const old = { positive: [{ id: 'alt', title: 'Alt', found_at: '2026-12-01T00:00:00Z' }], quarantine: [], seen: {}, last_run: {} };
  await saveArchive(d, old);
  const hits = [{ url: 'https://a.de/x', title: 'Schön' }];
  const pageFetch = async () => page('2026-12-01');

  await assert.rejects(runFeed(d, hits, { apiFetch: fakeApi({ judgeStatus: 500 }), pageFetch }));
  await assert.rejects(runFeed(d, hits, { apiFetch: fakeApi({ judgeStatus: 401 }), pageFetch }));
  let writes = 0;
  const failingWrite = async (...args) => { if (++writes === 3) throw new Error('Platte voll'); return writeFile(...args); };
  await assert.rejects(saveArchive(d, { positive: [], quarantine: [], seen: {}, last_run: {} }, { write: failingWrite }));

  assert.deepEqual(await loadArchive(d), old);
  assert.equal((await readdir(d)).some((f) => f.endsWith('.tmp')), false);

  await writeFile(join(d, 'positive.json'), '[{kaputt');
  await assert.rejects(runFeed(d, hits, { pageFetch }), /nicht lesbar/);
});

test('Zeitregeln', () => {
  assert.equal(isDue({ finished_at: '2026-12-23T00:00:00Z' }, now), false);
  assert.equal(isDue({ finished_at: '2026-12-22T00:00:00Z' }, now), true);
  assert.equal(isDue({}, now), true);
  assert.equal(oldestAllowed(now), '2026-06-23');
});
