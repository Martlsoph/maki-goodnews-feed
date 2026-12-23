import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compileBlocklist, blockedWord, alwaysBlockedWord } from '../scripts/lib/blocklist.mjs';

const lists = compileBlocklist(JSON.parse(await readFile(new URL('../config/blocklist.json', import.meta.url), 'utf8')));

test('harmlose Titel kommen durch', () => {
  for (const t of ['Schimpfwort', 'Flusskrebs kehrt zurück', 'Igel kriegt neues Zuhause', 'abnehmender Mond', 'Mordsspaß beim Dorffest', 'Es war ein Rekordjahr']) {
    assert.equal(blockedWord(lists, t, 'de'), null, t);
    assert.equal(blockedWord(lists, t), null, t);
  }
});

test('gesperrte Wörter werden erkannt', () => {
  for (const t of ['Die neue Impfung ist da', 'Buch über den Weltkrieg', 'Mord im Park', 'Die Diät für alle', 'Abnehmen leicht gemacht', 'Hoffnung bei Brustkrebs']) {
    assert.ok(blockedWord(lists, t, 'de'), t);
  }
  for (const t of ['A new vaccine for the winter', 'The war is over', 'Tips for weight loss']) assert.ok(blockedWord(lists, t, 'en'), t);
});

test('andere Sprachen entscheidet die KI', () => {
  assert.equal(blockedWord(lists, 'La guerre est finie, war', 'fr'), null);
});

test('Klimawandel fliegt in jeder Sprache raus', () => {
  for (const t of ['Trotz Klimawandels blüht der Garten', 'Klimawandelfolgen', 'Birds and Climate\nChange', 'El cambio climático', 'As mudanças climáticas', 'Les changements climatiques', '气候变化', 'Klima\u00adwandel']) {
    assert.ok(alwaysBlockedWord(lists, t), t);
    assert.ok(blockedWord(lists, t, 'fr'), t);
  }
  assert.equal(alwaysBlockedWord(lists, 'Mildes Klima am Bodensee, Klimaanlage, Wandel im Dorf'), null);
});
