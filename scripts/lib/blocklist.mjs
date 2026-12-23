const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function compileBlocklist(config) {
  const lists = {};
  for (const [lang, entries] of Object.entries(config)) {
    if (lang === 'immer') continue;
    lists[lang] = entries.map((e) => {
      const start = e.auch_wortende ? '' : '(?<![\\p{L}\\p{N}])';
      const body = escape(e.wort).replace(/ /g, '[\\s-]+');
      return { wort: e.wort, re: new RegExp(`${start}${body}(?![\\p{L}\\p{N}])`, e.gross_klein_beachten ? 'u' : 'iu') };
    });
  }
  // „immer“: gilt in jeder Sprache, auch als Teil eines Wortes und im ganzen Artikeltext.
  lists.immer = (config.immer ?? []).map((wort) => ({ wort, re: new RegExp(escape(wort).replace(/[ -]/g, '[\\s-]+'), 'iu') }));
  return lists;
}

export function alwaysBlockedWord(lists, ...texts) {
  const text = texts.filter(Boolean).join('\n').replace(/\u00ad/g, '');
  return lists.immer.find((e) => e.re.test(text))?.wort ?? null;
}

const DE = /(?<![\p{L}])(der|die|das|und|ist|ein|eine|mit|für|von|im|am|auf|nicht|es|bei|zum|zur|den|dem)(?![\p{L}])|[äöüß]/giu;
const EN = /(?<![\p{L}])(the|and|of|to|is|are|for|with|on|at|from|a|an|after|new|has|its|by)(?![\p{L}])/giu;

// Sprache aus der Seitenangabe, sonst grob aus dem Text. Unklar: null (dann entscheidet die KI).
export function detectLang(text, htmlLang) {
  const declared = (htmlLang || '').slice(0, 2).toLowerCase();
  if (declared) return declared;
  const de = (text.match(DE) || []).length;
  const en = (text.match(EN) || []).length;
  if (de > en) return 'de';
  if (en > de) return 'en';
  return null;
}

// Liefert das gesperrte Wort oder null.
export function blockedWord(lists, text, htmlLang) {
  if (!text) return null;
  const always = alwaysBlockedWord(lists, text);
  if (always) return always;
  const list = lists[detectLang(text, htmlLang)];
  return list?.find((e) => e.re.test(text))?.wort ?? null;
}
