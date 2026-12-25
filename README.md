# maki-goodnews-feed

Recherche und Nachrichtenarchiv für die werbefreie Android-App MaKi.GOODNEWS.
Zweimal pro Woche liest ein Skript über GitHub Actions sechs Feeds mit guten Nachrichten, bewertet die neuen Beiträge und speichert sie als JSON.

## Dateien
| Datei | Inhalt |
|---|---|
| `archive/positive.json` | Meldungen mit Urteil POSITIV |
| `archive/quarantine.json` | Zweifelsfälle mit Begründung |
| `archive/seen.json` | nur Hash und Zahl (0 = erledigt, 1 bis 3 = Fehlversuche) |
| `archive/last_run.json` | letzter erfolgreicher Lauf, Zähler, geschätzte Kosten |
| `prompts/good_news_research.md` | Regeln für Suche und Bewertung |
| `config/` | Feeds, Sperrwörter, Preise |

Es werden keine Artikeltexte und keine Bilder gespeichert. Adresse, Datum und Quelle kommen aus dem Code, nie vom Modell.

## Lauf
- Automatisch Sonntag ab 10:07 und Mittwoch ab 15:07 Uhr (deutsche Zeit), mit je zwei Ersatzstarts.
- Der Zeitplan ist erst aktiv, wenn die Repo-Variable `GOODNEWS_AUTOMATIK` auf `an` steht.
- Von Hand unter „Actions“: `mode` (`regular`, `rejudge`) und `dry_run`. **Jeder Start kostet Geld.**
- Einziges Secret: `ANTHROPIC_API_KEY`. Nie in eine Datei schreiben.
- Quellen sind nur die Feeds in `config/feeds.json`, keine Websuche. Höchstens 300 Beiträge je Lauf.
- „Feeds prüfen“ unter „Actions“ kostet nichts.
- Modell über `MODEL_JUDGE`, Standard `claude-haiku-5-5`.

Eine nicht erreichbare Seite wird nur erneut versucht, solange sie noch im Feed steht.

## Tests
```
node --test
```
Node ab Version 22, keine weiteren Pakete. Die Tests nutzen Beispieldaten und rufen keine API auf.
