// Meters a fake streamed OpenAI call end to end, with no network and no keys:
//
//   cd node && npm ci && npm run build
//   node examples/llm-usage/stream-to-mock-ingestor.mjs
//
// It starts the repo's mock ingestor and a local server that answers like
// OpenAI from contract/llm-fixtures/openai-chat-stream.sse, wraps a real
// `openai` client, streams one completion, and prints the compound event and
// the per-token-type rows the mock ingestor stored.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import OpenAI from 'openai';
import { AforoLlmMeter } from '@aforoai/metering/llm';
import { startMockIngestor } from '../../../mock-ingestor/src/server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = readFileSync(path.join(here, '../../../contract/llm-fixtures/openai-chat-stream.sse'), 'utf8');

// A stand-in for api.openai.com: answers every chat request with the recorded stream.
const provider = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(fixture);
  });
});
await new Promise((r) => provider.listen(0, '127.0.0.1', r));
const providerUrl = `http://127.0.0.1:${provider.address().port}/v1`;

const ingestor = await startMockIngestor();

// The local fake stands in for api.openai.com, whose response ids are trusted;
// without this line its calls would each get a new correlation id instead.
const meter = new AforoLlmMeter({ apiKey: 'sk_test_example', baseUrl: ingestor.url, trustedResponseIdHosts: ['127.0.0.1'] });
const openai = meter.wrapOpenAI(new OpenAI({ apiKey: 'not-a-real-key', baseURL: providerUrl }), {
  customer: 'cust_example',
});

const stream = await openai.chat.completions.create({
  model: 'gpt-4.1',
  messages: [{ role: 'user', content: 'Why is the sky blue?' }],
  stream: true,
});
let text = '';
for await (const chunk of stream) text += chunk.choices[0]?.delta?.content ?? '';
console.log('model answered:', text);

await meter.shutdown();
const state = ingestor.state();
console.log('compound event:', JSON.stringify(state.compoundEvents[0], null, 2));
console.log('stored rows:');
for (const m of state.measurements) console.log(`  ${m.tokenType.padEnd(11)} ${String(m.quantity).padStart(5)}  ${m.metricName}  (key ${m.key})`);

await ingestor.close();
provider.close();
