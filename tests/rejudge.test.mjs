import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rejudge } from '../scripts/rejudge.mjs';
import { searchTasks, loadConfig } from '../scripts/curate_digest.mjs';
import { loadArchive, saveArchive } from '../scripts/lib/store.mjs';

test('Jede zweite Suche gilt dem Alltag, Natur bleibt selten', async () => {
  const { plan } = await loadConfig();
  const tasks = searchTasks(plan, 14, 140);
  assert.equal(tasks.filter((t) => t.topic.category === 'gemeinschaft').length, 7);
  assert.ok(tasks.filter((t) => t.topic.category === 'natur').length <= 1);
  assert.ok(tasks.every((t) => t.region && t.anchor && t.topic.hint));
});

test('Nachprüfung entfernt und stuft herab, aber nie hoch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gn-'));
  const e = (id) => ({ id, title: id, summary: 'x', source_name: 'q', published_at: null });
  await saveArchive(dir, { positive: [e('a'), e('b'), e('c')], quarantine: [e('d'), e('f')], seen: {}, last_run: { finished_at: 'x' } });
  const want = ['ABGELEHNT', 'QUARANTAENE', 'POSITIV', 'POSITIV', 'ABGELEHNT'];
  const items = want.map((verdict, index) => ({ index, duplicate: false, title: 't', summary: 's', category: 'natur', region: '', verdict, reason: 'r' }));
  const apiFetch = async () => new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ items }) }], usage: {} }), { status: 200 });
  await rejudge({ dataDir: dir, config: await loadConfig(), prompt: 'p', apiKey: 'k', model: 'claude-haiku-5-5', apiFetch, log: () => {} });
  const after = await loadArchive(dir);
  assert.deepEqual(after.positive.map((x) => x.id), ['c']);
  assert.deepEqual(after.quarantine.map((x) => x.id), ['d', 'b']);
  assert.equal(after.seen.a, 0);
  assert.equal(after.last_run.finished_at, 'x');
});
