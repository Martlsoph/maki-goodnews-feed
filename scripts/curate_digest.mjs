#!/usr/bin/env node
// Liest die Feeds, prüft und bewertet gute Nachrichten. Siehe README.md.
import { readFile, appendFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanUrl, urlId } from './lib/urls.mjs';
import { compileBlocklist, blockedWord, alwaysBlockedWord } from './lib/blocklist.mjs';
import { fetchPage, extractPage, decodeEntities } from './lib/page.mjs';
import { createClient, createCostMeter } from './lib/api.mjs';
import { fetchFeed } from './lib/feed.mjs';
import { loadArchive, saveArchive } from './lib/store.mjs';
import { judgeRequest, parseJudgement } from './lib/judge.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ARTICLE_LIMIT = 300;        // harte Obergrenze je Lauf, der Rest kommt beim nächsten dran
const BATCH_SIZE = 8;
const MAX_ATTEMPTS = 3;           // erster Versuch plus 2 Wiederholungen
const MIN_TEXT = 300;             // weniger Zeichen: keine richtige Artikelseite

export function isDue(lastRun, now = new Date(), hours = 20) {
  const last = Date.parse(lastRun?.finished_at ?? '');
  return Number.isNaN(last) || now - last >= hours * 3600000;
}

export function oldestAllowed(now = new Date()) {
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - 6);
  return d.toISOString().slice(0, 10);
}

// Nur die Feeds aus config/feeds.json, keine Websuche. Gibt neue Beiträge zurück.
export async function readFeeds(feeds, { fetchFn = fetch, now = new Date(), log = console.log } = {}) {
  const results = await Promise.all(feeds.map(async (feed) => {
    try {
      const items = await fetchFeed(feed.url, { fetchFn, now });
      log(`Feed ${feed.name}: ${items.length} Einträge`);
      return items.map((item) => ({ ...item, feed: feed.name }));
    } catch (err) {
      log(`Feed ${feed.name} fehlgeschlagen: ${err.message}`);
      return null;
    }
  }));
  if (results.every((r) => r === null)) throw new Error('Kein einziger Feed war erreichbar. Stand bleibt unverändert.');
  // Abwechselnd aus den Feeds, damit bei der Obergrenze keiner leer ausgeht.
  const lists = results.filter(Boolean);
  const out = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (l[i]) out.push(l[i]);
  return out;
}

async function inChunks(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

export async function runDigest({ dryRun = false, model, dataDir, config, prompt, apiKey, apiFetch = fetch, pageFetch = fetch, feedFetch = pageFetch, now = new Date(), log = console.log, wait, save = saveArchive }) {
  const archive = await loadArchive(dataDir);
  const lists = compileBlocklist(config.blocklist);
  const meter = createCostMeter(config.prices);
  const client = createClient({ apiKey, fetchFn: apiFetch, wait, onUsage: meter.add });
  const known = new Set([...archive.positive, ...archive.quarantine].map((e) => e.id));
  const counts = { hits: 0, candidates: 0, positive: 0, quarantine: 0, rejected: 0, duplicate: 0, filtered: 0, empty: 0, tooOld: 0, unreachable: 0, gone: 0, failed: 0 };
  const report = [];
  const note = (verdict, title, url, reason) => report.push({ verdict, title, url, reason });
  const done = (id) => { archive.seen[id] = 0; };                       // 0 = erledigt
  const tried = (id) => { archive.seen[id] = (archive.seen[id] ?? 0) + 1; };
  const isKnown = (id) => known.has(id) || archive.seen[id] === 0 || archive.seen[id] >= MAX_ATTEMPTS;

  // 1. Feeds lesen
  const found = new Map();
  for (const item of await readFeeds(config.feeds, { fetchFn: feedFetch, now, log })) {
    // 2. Dubletten
    const url = cleanUrl(item.url);
    const id = url && urlId(url);
    if (!id || isKnown(id) || found.has(id)) continue;
    if (found.size >= ARTICLE_LIMIT) break;
    found.set(id, { id, url, titleOriginal: item.title, feed: item });
  }
  counts.hits = found.size;

  // 3. Vorfilter Titel
  const open = [];
  for (const c of found.values()) {
    const word = blockedWord(lists, c.titleOriginal);
    if (!word) { open.push(c); continue; }
    counts.filtered++;
    done(c.id);
    note('GEFILTERT', c.titleOriginal, c.url, `Titel enthält „${word}“`);
  }

  // 4.–6. Seite abrufen, Datum lesen, Vorfilter Beschreibung
  const oldest = oldestAllowed(now);
  const pages = await inChunks(open, 5, async (c) => [c, await fetchPage(c.url, { fetchFn: pageFetch })]);
  const candidates = [];
  for (const [c, page] of pages) {
    if (page.status === 'gone' || page.status === 'skip') { counts.gone++; done(c.id); continue; }
    if (page.status === 'retry') { counts.unreachable++; tried(c.id); continue; }
    const info = extractPage(page.html, c.url, now);
    // Was der Seite fehlt, liefert der Feed: Datum, Beschreibung, Text.
    info.date ??= c.feed.date;
    info.description ||= c.feed.description;
    if (info.text.length < MIN_TEXT && c.feed.text.length >= MIN_TEXT) info.text = info.fullText = c.feed.text.slice(0, 2000);
    if (info.date && info.date.value.slice(0, 10) < oldest) { counts.tooOld++; done(c.id); continue; }
    const word = blockedWord(lists, info.description, info.lang);
    if (word) { counts.filtered++; done(c.id); note('GEFILTERT', c.titleOriginal, c.url, `Beschreibung enthält „${word}“`); continue; }
    if (info.text.length < MIN_TEXT) { counts.empty++; done(c.id); note('GEFILTERT', c.titleOriginal, c.url, 'Seite ohne Artikeltext'); continue; }
    const hard = alwaysBlockedWord(lists, info.fullText, c.feed.text);
    if (hard) { counts.filtered++; done(c.id); note('GEFILTERT', c.titleOriginal, c.url, `Artikel enthält „${hard}“`); continue; }
    candidates.push({ ...c, ...info, feed: undefined });
  }
  counts.candidates = candidates.length;

  // 7.+8. Bewerten, gleiche Geschichte nur einmal
  const knownTitles = [...archive.positive, ...archive.quarantine]
    .sort((a, b) => b.found_at.localeCompare(a.found_at)).slice(0, 100).map((e) => e.title);
  const foundAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  let batches = 0;
  let badBatches = 0;
  for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
    const batch = candidates.slice(i, i + BATCH_SIZE);
    batches++;
    let verdicts;
    try {
      verdicts = parseJudgement(await client.run(judgeRequest(model, prompt, batch, knownTitles)), batch.length);
    } catch (err) {
      if (err.fatal) throw err;
      badBatches++;
      counts.failed += batch.length;
      log(`Bewertung fehlgeschlagen: ${err.message}`);
      continue;
    }
    batch.forEach((c, n) => {
      const v = verdicts[n];
      if (!v) { counts.failed++; tried(c.id); return; }
      done(c.id);
      const hard = alwaysBlockedWord(lists, v.title, v.summary);
      if (hard) { counts.rejected++; note('ABGELEHNT', c.titleOriginal, c.url, `Enthält „${hard}“`); return; }
      if (v.duplicate) { counts.duplicate++; note('DOPPELT', c.titleOriginal, c.url, v.reason); return; }
      if (v.verdict === 'ABGELEHNT') { counts.rejected++; note(v.verdict, c.titleOriginal, c.url, v.reason); return; }
      // Ohne belegtes Datum nie direkt nach Positiv.
      const verdict = c.date ? v.verdict : 'QUARANTAENE';
      const reason = c.date || v.verdict !== 'POSITIV' ? v.reason : 'Kein belegtes Veröffentlichungsdatum gefunden.';
      const entry = {
        id: c.id,
        title: v.title.trim(),
        title_original: c.titleOriginal,
        summary: v.summary.trim(),
        category: v.category,
        region: v.region.trim(),
        published_at: c.date?.value ?? null,
        published_time_known: c.date?.timeKnown ?? false,
        source_name: c.sourceName,
        source_url: c.url,
        verdict,
        verdict_reason: reason.trim(),
        found_at: foundAt,
      };
      const target = verdict === 'POSITIV' ? 'positive' : 'quarantine';
      archive[target].push(entry);
      counts[target]++;
      knownTitles.push(entry.title);
      note(verdict, entry.title, c.url, entry.verdict_reason);
    });
  }
  if (batches && badBatches === batches) throw new Error('Keine Bewertung hat funktioniert. Stand bleibt unverändert.');

  // 9. Speichern
  const cost = { ...meter.total, usd: Number(meter.total.usd.toFixed(4)) };
  if (!dryRun) {
    archive.last_run = { finished_at: now.toISOString(), mode: 'feeds', counts, cost };
    await save(dataDir, archive);
  }
  log(`Ergebnis: ${JSON.stringify(counts)}`);
  log(`Tokens: ${cost.inputTokens} rein / ${cost.outputTokens} raus, geschätzte Kosten: ${cost.usd} US-Dollar${cost.unknownModel ? ' (ohne Token-Preise, Modell fehlt in config/prices.json)' : ''}`);
  return { counts, cost, report };
}

export async function loadConfig(root = ROOT) {
  const json = async (name) => JSON.parse(await readFile(join(root, 'config', name), 'utf8'));
  return { blocklist: await json('blocklist.json'), prices: await json('prices.json'), feeds: await json('feeds.json') };
}

const reportLines = (report) => report.map((r) => `- **${r.verdict}** [${r.title.replace(/[[\]<>]/g, ' ')}](${r.url.replace(/\)/g, '%29')}): ${r.reason}`);

async function main() {
  const env = process.env;
  const dryRun = env.DRY_RUN === 'true';
  const dataDir = join(ROOT, 'archive');
  if (env.SCHEDULED === 'true' && !isDue((await loadArchive(dataDir)).last_run)) {
    return console.log('Letzter erfolgreicher Lauf ist keine 20 Stunden her. Nichts zu tun.');
  }
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY fehlt.');
  const { report } = await runDigest({
    dryRun,
    model: env.MODEL_JUDGE || 'claude-haiku-5-5',
    dataDir,
    config: await loadConfig(),
    prompt: await readFile(join(ROOT, 'prompts', 'good_news_research.md'), 'utf8'),
    apiKey: env.ANTHROPIC_API_KEY,
  });
  // Nur beim Testlauf alle Treffer zeigen (auch abgelehnte). Die Protokolle sind öffentlich.
  if (dryRun) {
    const lines = reportLines(report);
    console.log(lines.join('\n'));
    if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, `## Testlauf\n\n${lines.join('\n')}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`::error::${err.message}`);
    process.exitCode = 1;
  });
}
