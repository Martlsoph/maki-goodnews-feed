#!/usr/bin/env node
// Kostenlose Probe ohne KI: Sind die Feeds erreichbar, lassen sich die Artikel abrufen? Speichert nichts.
import { loadConfig, readFeeds } from './curate_digest.mjs';
import { fetchPage, extractPage } from './lib/page.mjs';

const { feeds } = await loadConfig();
const items = await readFeeds(feeds);
for (const feed of feeds) {
  const own = items.filter((i) => i.feed === feed.name);
  if (!own.length) continue;
  const dates = own.map((i) => i.date?.value).filter(Boolean).sort();
  const sample = await Promise.all(own.slice(0, 3).map(async (i) => {
    const page = await fetchPage(i.url);
    if (page.status !== 'ok') return `${page.status} ${page.code}`;
    const info = extractPage(page.html, i.url);
    return `ok (${info.text.length} Zeichen, Datum ${info.date?.value ?? i.date?.value ?? 'fehlt'})`;
  }));
  console.log(`${feed.name}: ${own.length} Einträge von ${dates[0]} bis ${dates.at(-1)}; 3 Artikel: ${sample.join(' | ')}`);
}
