// Claude API ohne Bibliothek. Der Schlüssel kommt nur aus der Umgebung und wird nie ausgegeben.
const URL_MESSAGES = 'https://api.anthropic.com/v1/messages';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createClient({ apiKey, fetchFn = fetch, wait = sleep, onUsage = () => {} }) {
  async function send(body) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetchFn(URL_MESSAGES, {
          method: 'POST',
          headers: { 'x-api-key': apiKey, 'anthropic-version': '2026-10-21', 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(300000),
        });
      } catch (err) {
        if (attempt >= 3) throw new Error(`API nicht erreichbar (${err.name})`);
        await wait(5000 * 2 ** attempt);
        continue;
      }
      if (res.ok) {
        const data = await res.json();
        onUsage(body.model, data.usage ?? {});
        return data;
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= 3) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        const error = new Error(`API-Fehler ${res.status}: ${detail}`);
        error.fatal = [400, 401, 403, 404].includes(res.status);
        throw error;
      }
      await wait((Number(res.headers.get('retry-after')) || 5 * 2 ** attempt) * 1000);
    }
  }

  // Setzt pause_turn fort und gibt alle Antwortblöcke zurück.
  async function run(body, maxContinuations = 5) {
    const messages = [...body.messages];
    const content = [];
    for (let i = 0; i <= maxContinuations; i++) {
      const data = await send({ ...body, messages });
      content.push(...data.content);
      if (data.stop_reason !== 'pause_turn') return { content, stopReason: data.stop_reason };
      messages.push({ role: 'assistant', content: data.content });
    }
    return { content, stopReason: 'pause_turn' };
  }

  return { run };
}

// Adresse und Titel nur aus web_search_result, nie aus dem Text des Modells.
export function searchHits(content) {
  const hits = [];
  const errors = [];
  for (const block of content) {
    if (block.type !== 'web_search_tool_result') continue;
    if (!Array.isArray(block.content)) errors.push(block.content?.error_code ?? 'unknown');
    else for (const r of block.content) if (r.type === 'web_search_result') hits.push({ url: r.url, title: r.title ?? '' });
  }
  return { hits, errors };
}

export function createCostMeter(prices) {
  const total = { requests: 0, searches: 0, inputTokens: 0, outputTokens: 0, usd: 0, unknownModel: false };
  return {
    total,
    add(model, usage) {
      const searches = usage.server_tool_use?.web_search_requests ?? 0;
      const input = usage.input_tokens ?? 0;
      const write = usage.cache_creation_input_tokens ?? 0;
      const read = usage.cache_read_input_tokens ?? 0;
      const output = usage.output_tokens ?? 0;
      total.requests++;
      total.searches += searches;
      total.inputTokens += input + write + read;
      total.outputTokens += output;
      total.usd += searches * prices.web_search_per_search;
      const p = prices.models[model];
      if (!p) { total.unknownModel = true; return; }
      const tier = input + write + read > p.tier_limit_tokens ? p.high : p.low;
      total.usd += (input * tier.input + write * tier.cache_write + read * tier.cache_read + output * tier.output) / 1e6;
    },
  };
}
