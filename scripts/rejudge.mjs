#!/usr/bin/env node
// Prüft das vorhandene Archiv nach den aktuellen Regeln neu (nur Titel und Zusammenfassung, ohne Websuche).
// Es wird nur strenger: entfernen oder von positiv in die Quarantäne, nie hochstufen.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, createCostMeter } from './lib/api.mjs';
import { loadArchive, saveArchive } from './lib/store.mjs';
import { judgeRequest, parseJudgement } from './lib/judge.mjs';
import { loadConfig } from './curate_digest.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BATCH_SIZE = 8;
const NOTE = '\n\nNachprüfung: Der Text jedes Artikels ist hier nur seine Kurzfassung. Bewerte den Inhalt nach den Regeln, die Textlänge spielt keine Rolle.';

export async function rejudge({ dataDir, config, prompt, apiKey, model, dryRun = false, apiFetch = fetch, log = console.log, wait }) {
  const archive = await loadArchive(dataDir);
  const meter = createCostMeter(config.prices);
  const client = createClient({ apiKey, fetchFn: apiFetch, wait, onUsage: meter.add });
  const all = [...archive.positive, ...archive.quarantine];
  const verdicts = new Map();
  for (let i = 0; i < all.length; i += BATCH_SIZE) {
    const batch = all.slice(i, i + BATCH_SIZE);
    const candidates = batch.map((e) => ({
      titleOriginal: e.title,
      sourceName: e.source_name,
      date: e.published_at ? { value: e.published_at } : null,
      description: e.summary,
      text: e.summary,
    }));
    try {
      const result = parseJudgement(await client.run(judgeRequest(model, prompt + NOTE, candidates, [])), batch.length);
      result.forEach((v, n) => { if (v) verdicts.set(batch[n].id, v); });
    } catch (err) {
      if (err.fatal) throw err;
      log(`Bewertung fehlgeschlagen: ${err.message}`);
    }
  }
  if (all.length && !verdicts.size) throw new Error('Keine Bewertung hat funktioniert. Stand bleibt unverändert.');

  const counts = { checked: verdicts.size, removed: 0, demoted: 0 };
  const rejected = (e) => verdicts.get(e.id)?.verdict === 'ABGELEHNT';
  for (const e of all.filter(rejected)) { archive.seen[e.id] = 0; counts.removed++; }
  const demoted = archive.positive.filter((e) => verdicts.get(e.id)?.verdict === 'QUARANTAENE');
  counts.demoted = demoted.length;
  archive.quarantine = [
    ...archive.quarantine.filter((e) => !rejected(e)),
    ...demoted.map((e) => ({ ...e, verdict: 'QUARANTAENE', verdict_reason: verdicts.get(e.id).reason.trim() })),
  ];
  archive.positive = archive.positive.filter((e) => !rejected(e) && !demoted.includes(e));
  if (!dryRun) await saveArchive(dataDir, archive);
  log(`Ergebnis: ${JSON.stringify(counts)}, jetzt positiv ${archive.positive.length}, Quarantäne ${archive.quarantine.length}`);
  log(`Geschätzte Kosten: ${meter.total.usd.toFixed(4)} US-Dollar`);
  return counts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY fehlt.');
  await rejudge({
    dataDir: join(ROOT, 'archive'),
    config: await loadConfig(),
    prompt: await readFile(join(ROOT, 'prompts', 'good_news_research.md'), 'utf8'),
    apiKey: process.env.ANTHROPIC_API_KEY,
    model: process.env.MODEL_JUDGE || 'claude-haiku-5-5',
    dryRun: process.env.DRY_RUN === 'true',
  });
}
