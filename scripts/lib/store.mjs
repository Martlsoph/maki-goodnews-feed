import { readFile, writeFile, rename, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const FILES = { positive: [], quarantine: [], seen: {}, last_run: {} };

// Kaputte Dateien brechen ab, damit nie ein voller Stand überschrieben wird.
export async function loadArchive(dir) {
  const out = {};
  for (const [name, empty] of Object.entries(FILES)) {
    try {
      out[name] = JSON.parse(await readFile(join(dir, `${name}.json`), 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`${name}.json ist nicht lesbar: ${err.message}`);
      out[name] = structuredClone(empty);
    }
  }
  return out;
}

// Erst alles in temporäre Dateien, dann ersetzen.
export async function saveArchive(dir, data, { write = writeFile } = {}) {
  await mkdir(dir, { recursive: true });
  const names = Object.keys(FILES);
  try {
    for (const name of names) await write(join(dir, `${name}.json.tmp`), `${JSON.stringify(data[name], null, 2)}\n`, 'utf8');
  } catch (err) {
    for (const name of names) await rm(join(dir, `${name}.json.tmp`), { force: true });
    throw err;
  }
  for (const name of names) await rename(join(dir, `${name}.json.tmp`), join(dir, `${name}.json`));
}
