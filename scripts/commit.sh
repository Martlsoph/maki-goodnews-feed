#!/usr/bin/env bash
# Speichert das Archiv ins Repo, mit Wiederholung bei gleichzeitigen Änderungen.
set -u
git add -- archive/positive.json archive/quarantine.json archive/seen.json archive/last_run.json
if git diff --cached --quiet; then echo "Nichts zu speichern."; exit 0; fi
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git commit -q -m "${1:-Neue gute Nachrichten}"
for i in 1 2 3 4 5; do
  git pull --rebase --autostash origin main && git push origin HEAD:main && exit 0
  sleep 15
done
echo "::error::Das Archiv konnte nicht gepusht werden."
exit 1
