#!/usr/bin/env node
// Sucht, prüft und bewertet gute Nachrichten. Siehe README.md.
import { readFile, appendFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanUrl, urlId } from './lib/urls.mjs';
import { compileBlocklist, blockedWord, alwaysBlockedWord } from './lib/blocklist.mjs';
import { fetchPage, extractPage, decodeEntities } from './lib/page.mjs';
import { createClient, searchHits, createCostMeter } from './lib/api.mjs';
import { loadArchive, saveArchive } from './lib/store.mjs';
import { judgeRequest, parseJudgement } from './lib/judge.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BACKFILL_START = '2026-06';
const SEARCH_LIMIT = 40;          // harte Obergrenze je Lauf bzw. je Backfill-Monat
const SEARCHES_PER_REQUEST = 3;
const BATCH_SIZE = 8;
const MAX_ATTEMPTS = 3;           // erster Versuch plus 2 Wiederholungen
const MIN_TEXT = 300;             // weniger Zeichen: keine richtige Artikelseite

export function isDue(lastRun, now = new Date(), hours = 20) {
  const last = Date.parse(lastRun?.finished_at ?? '');
  return Number.isNaN(last) || now - last >= hours * 3600000;
}

export function backfillMonths(now = new Date()) {
  const months = [];
  for (let d = new Date(`${BACKFILL_START}-01T00:00:00Z`); d <= now; d.setUTCMonth(d.getUTCMonth() + 1)) {
    months.push(d.toISOString().slice(0, 7));
  }
  return months;
}

export function oldestAllowed(mode, now = new Date()) {
  if (mode === 'backfill') return `${BACKFILL_START}-01`;
  const d = new Date(now);
  d.setUTCMonth(d.getUTCMonth() - 6);
  return d.toISOString().slice(0, 10);
}

// Jede zweite Suche gilt Menschen im Alltag, die andere Hälfte den übrigen Themen. Alles wechselt von Lauf zu Lauf.
export function searchTasks(plan, count, offset) {
  const { everyday, topics, regions, anchors } = plan;
  return Array.from({ length: count }, (_, i) => {
    const n = offset + i;
    const k = Math.floor(n / 2);
    if (n % 2 === 0) {
      return {
        topic: { category: everyday.category, hint: everyday.hints[k % everyday.hints.length] },
        region: regions[(k * 5 + Math.floor(k / everyday.hints.length)) % regions.length],
        anchor: everyday.anchors[(k * 3) % everyday.anchors.length],
      };
    }
    return {
      topic: topics[k % topics.length],
      region: regions[(k * 3 + Math.floor(k / topics.length)) % regions.length],
      anchor: anchors[(k * 7) % anchors.length],
    };
  });
}

function searchRequest(model, system, task, maxUses, period, today) {
  const content = [
    `Suche mit dem Websuche-Werkzeug nach einzelnen Beiträgen mit guten Nachrichten, ${maxUses} verschiedene Suchanfragen: möglichst je eine für Nachrichtenartikel, Blogbeiträge und Podcast-Folgen.`,
    `Thema: ${task.topic.category} (${task.topic.hint}). Region: ${task.region.name}. Sprache: ${task.region.language}. Ankerwort als Anregung: ${task.anchor}.`,
    `Heute ist der ${today}. Zeitraum: ${period}. Nimm Monat und Jahr in die Suchanfragen auf, damit ältere Artikel wegbleiben.`,
    'Nur einzelne Beiträge mit richtigem Text (Podcasts mit Begleittext), keine Shops, Kursangebote, Firmenseiten oder Übersichten.',
    'Antworte danach nur mit dem Wort: fertig',
  ].join('\n');
  return {
    model,
    max_tokens: 4000,
    system,
    messages: [{ role: 'user', content }],
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: maxUses }],
    output_config: { effort: 'low' },
  };
}

async function inChunks(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

export async function runDigest({ mode = 'regular', month, dryRun = false, maxSearches = SEARCH_LIMIT, models, dataDir, config, prompt, apiKey, apiFetch = fetch, pageFetch = fetch, now = new Date(), log = console.log, wait, save = saveArchive }) {
  const archive = await loadArchive(dataDir);
  const lists = compileBlocklist(config.blocklist);
  const meter = createCostMeter(config.prices);
  const client = createClient({ apiKey, fetchFn: apiFetch, wait, onUsage: meter.add });
  const budget = Math.max(0, Math.min(Number(maxSearches) || SEARCH_LIMIT, SEARCH_LIMIT));
  const known = new Set([...archive.positive, ...archive.quarantine].map((e) => e.id));
  const counts = { hits: 0, candidates: 0, positive: 0, quarantine: 0, rejected: 0, duplicate: 0, filtered: 0, empty: 0, tooOld: 0, unreachable: 0, gone: 0, failed: 0 };
  const report = [];
  const note = (verdict, title, url, reason) => report.push({ verdict, title, url, reason });
  const done = (id) => { archive.seen[id] = 0; };                       // 0 = erledigt
  const tried = (id) => { archive.seen[id] = (archive.seen[id] ?? 0) + 1; };
  const isKnown = (id) => known.has(id) || archive.seen[id] === 0 || archive.seen[id] >= MAX_ATTEMPTS;

  // 1. Suchen
  const period = mode === 'backfill' ? `veröffentlicht im Monat ${month}` : 'neu veröffentlicht in den letzten 6 Wochen';
  const offset = mode === 'backfill' ? backfillMonths(now).indexOf(month) * 14 : Math.floor(now.getTime() / (3.5 * 86400000)) * 14;
  const tasks = searchTasks(config.plan, Math.ceil(budget / SEARCHES_PER_REQUEST), Math.max(0, offset));
  const found = new Map();
  let reserved = 0;
  let searchFailures = 0;
  for (const task of tasks) {
    const maxUses = Math.min(SEARCHES_PER_REQUEST, budget - reserved);
    if (maxUses <= 0) break;
    reserved += maxUses;
    let result;
    try {
      result = await client.run(searchRequest(models.search, prompt, task, maxUses, period, now.toISOString().slice(0, 10)));
    } catch (err) {
      if (err.fatal) throw err;
      searchFailures++;
      log(`Suche fehlgeschlagen: ${err.message}`);
      continue;
    }
    const { hits, errors } = searchHits(result.content);
    if (errors.length) log(`Suchfehler in der Antwort: ${errors.join(', ')}`);
    if (!hits.length) searchFailures++;
    for (const hit of hits) {
      // 2. Dubletten
      const url = cleanUrl(hit.url);
      const id = url && urlId(url);
      if (!id) continue;
      if (isKnown(id) || found.has(id)) continue;
      found.set(id, { id, url, titleOriginal: decodeEntities(hit.title).trim() });
    }
  }
  if (tasks.length && searchFailures === tasks.length) throw new Error('Keine einzige Suche hat Treffer geliefert. Stand bleibt unverändert.');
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
  const oldest = oldestAllowed(mode, now);
  const pages = await inChunks(open, 5, async (c) => [c, await fetchPage(c.url, { fetchFn: pageFetch })]);
  const candidates = [];
  for (const [c, page] of pages) {
    if (page.status === 'gone' || page.status === 'skip') { counts.gone++; done(c.id); continue; }
    if (page.status === 'retry') { counts.unreachable++; tried(c.id); continue; }
    const info = extractPage(page.html, c.url, now);
    if (info.date && info.date.value.slice(0, 10) < oldest) { counts.tooOld++; done(c.id); continue; }
    const word = blockedWord(lists, info.description, info.lang);
    if (word) { counts.filtered++; done(c.id); note('GEFILTERT', c.titleOriginal, c.url, `Beschreibung enthält „${word}“`); continue; }
    if (info.text.length < MIN_TEXT) { counts.empty++; done(c.id); note('GEFILTERT', c.titleOriginal, c.url, 'Seite ohne Artikeltext'); continue; }
    const hard = alwaysBlockedWord(lists, info.fullText);
    if (hard) { counts.filtered++; done(c.id); note('GEFILTERT', c.titleOriginal, c.url, `Artikel enthält „${hard}“`); continue; }
    candidates.push({ ...c, ...info });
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
      verdicts = parseJudgement(await client.run(judgeRequest(models.judge, prompt, batch, knownTitles)), batch.length);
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
    archive.last_run = { finished_at: now.toISOString(), mode, ...(month && { month }), counts, cost };
    await save(dataDir, archive);
  }
  log(`Ergebnis: ${JSON.stringify(counts)}`);
  log(`Suchen: ${cost.searches}, Tokens: ${cost.inputTokens} rein / ${cost.outputTokens} raus, geschätzte Kosten: ${cost.usd} US-Dollar${cost.unknownModel ? ' (ohne Token-Preise, Modell fehlt in config/prices.json)' : ''}`);
  return { counts, cost, report };
}

export async function loadConfig(root = ROOT) {
  const json = async (name) => JSON.parse(await readFile(join(root, 'config', name), 'utf8'));
  return { blocklist: await json('blocklist.json'), prices: await json('prices.json'), plan: await json('search_plan.json') };
}

const reportLines = (report) => report.map((r) => `- **${r.verdict}** [${r.title.replace(/[[\]<>]/g, ' ')}](${r.url.replace(/\)/g, '%29')}): ${r.reason}`);

async function main() {
  const env = process.env;
  const args = process.argv.slice(2);
  if (args.includes('--list-months')) return console.log(backfillMonths().join(' '));
  const mode = env.MODE || 'regular';
  if (!['regular', 'backfill'].includes(mode)) throw new Error(`Unbekannter MODE: ${mode}`);
  const dryRun = env.DRY_RUN === 'true';
  const month = mode === 'backfill' ? env.BACKFILL_MONTH : undefined;
  if (mode === 'backfill' && !backfillMonths().includes(month)) throw new Error('BACKFILL_MONTH fehlt oder liegt außerhalb des Zeitraums.');
  const dataDir = join(ROOT, 'archive');
  if (env.SCHEDULED === 'true' && !isDue((await loadArchive(dataDir)).last_run)) {
    return console.log('Letzter erfolgreicher Lauf ist keine 20 Stunden her. Nichts zu tun.');
  }
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY fehlt.');
  const { report } = await runDigest({
    mode,
    month,
    dryRun,
    maxSearches: env.MAX_SEARCHES,
    models: { search: env.MODEL_SEARCH || 'claude-haiku-5-5', judge: env.MODEL_JUDGE || 'claude-haiku-5-5' },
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
