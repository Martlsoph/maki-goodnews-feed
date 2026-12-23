import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractPage, parseDate } from '../scripts/lib/page.mjs';
import { cleanUrl, urlId } from '../scripts/lib/urls.mjs';

const now = new Date('2026-12-23T12:00:00Z');

test('Adresse wird normalisiert', () => {
  assert.equal(cleanUrl('https://beispiel.de/a?utm_source=x&id=2#oben'), 'https://beispiel.de/a?id=2');
  assert.equal(urlId('http://beispiel.de/a/'), urlId('https://beispiel.de/a?fbclid=1'));
  assert.equal(cleanUrl('javascript:alert(1)'), null);
});

test('Datum: nur eindeutige Angaben', () => {
  assert.deepEqual(parseDate('2026-12-01T10:30:00+01:00', now), { value: '2026-12-01T09:30:00Z', timeKnown: true });
  assert.deepEqual(parseDate('2026-12-01T00:00:00Z', now), { value: '2026-12-01', timeKnown: false });
  assert.deepEqual(parseDate('2026-12-01T09:30:00', now), { value: '2026-12-01', timeKnown: false });
  for (const bad of ['1. Dezember 2026', '2026-02-30', '2031-01-01', '', undefined]) assert.equal(parseDate(bad, now), null);
});

test('Seite auslesen', () => {
  const html = `<html lang="de"><head><meta property="og:site_name" content="Waldbote"><meta name="description" content="Der Biber ist zur&uuml;ck.">
    <script type="application/ld+json">{"@graph":[{"@type":"NewsArticle","datePublished":"2026-11-05"}]}</script></head>
    <body><nav>Menü</nav><article><h1>Biber</h1><p>Am Fluss lebt wieder ein Biber.</p></article></body></html>`;
  const info = extractPage(html, 'https://www.beispiel.de/biber', now);
  assert.equal(info.sourceName, 'Waldbote');
  assert.equal(info.description, 'Der Biber ist zurück.');
  assert.deepEqual(info.date, { value: '2026-11-05', timeKnown: false });
  assert.equal(info.text, 'Biber Am Fluss lebt wieder ein Biber.');
});

test('ein <time> außerhalb des Artikels zählt nicht', () => {
  const info = extractPage('<html><body><time datetime="2026-12-20">heute</time><p>Text</p></body></html>', 'https://beispiel.de/x', now);
  assert.equal(info.date, null);
  assert.equal(info.sourceName, 'beispiel.de');
});
