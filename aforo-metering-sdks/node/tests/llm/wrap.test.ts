/**
 * The wrappers against the real provider SDKs (openai, @anthropic-ai/sdk,
 * @google/genai) talking to a local fake provider that serves the shared
 * fixtures. Checks: the caller gets exactly what the unwrapped client gives;
 * one event per call with the expected counts; streams, early ends, errors.
 */
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import { AforoLlmMeter, AforoLlmMeterOptions, customerFromContext, LlmUsageEvent, withAforoContext } from '../../src/llm';
import { correlationIdFor } from '../../src/llm/ids';
import { hostMatches, trustsResponseIds } from '../../src/llm/hosts';
import { openaiChat } from '../../src/llm/providers/openai';
import type { CoreFetch } from '../../src/transport-core/core';
import { bodyJson } from '../helpers/request-body';
import { EXPECTED, json, sseEvents } from './fixtures';
import { FakeProvider, jsonReply, sseReply } from './fake-provider';

const silent = { debug: () => {}, warn: () => {}, error: () => {} };
const fake = new FakeProvider();

beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  fake.seen.length = 0;
  fake.queue.length = 0;
});

function capture(opts: Partial<AforoLlmMeterOptions> = {}) {
  const batches: LlmUsageEvent[][] = [];
  const drops: Array<{ reason: string; detail?: string; events: LlmUsageEvent[] }> = [];
  const fetch: CoreFetch = async (_url, init) => {
    const events = bodyJson(init).events as LlmUsageEvent[];
    batches.push(events);
    const text = JSON.stringify({ success: true, data: { results: events.map((e) => ({ correlationId: e.correlationId, success: true, retryable: false })) } });
    return { status: 202, headers: { get: () => null }, text: async () => text };
  };
  const meter = new AforoLlmMeter({
    apiKey: 'sk_test_llm_wrap',
    baseUrl: 'https://ingest.example',
    fetch,
    flushIntervalMs: 1e9,
    flushOnExit: false,
    compression: 'none',
    shutdownTimeoutMs: 200,
    logger: silent,
    onDrop: (events, reason, detail) => drops.push({ events, reason, detail }),
    // The fake provider stands in for the real API, so its response ids are trusted.
    trustedResponseIdHosts: ['127.0.0.1'],
    ...opts,
  });
  const events = async () => {
    await meter.flush();
    return batches.flat();
  };
  return { meter, events, drops };
}

const tokens = (e: LlmUsageEvent) => Object.fromEntries(e.measurements.map((m) => [m.tokenType, m.quantity]));
const openai = () => new OpenAI({ apiKey: 'test-key-not-real', baseURL: `${fake.url}/v1`, maxRetries: 0 });
const anthropic = () => new Anthropic({ apiKey: 'test-key-not-real', baseURL: fake.url, maxRetries: 0 });
// httpOptions.fetch: inside Jest's sandbox the SDK's default path cannot reach Node's
// fetch dispatcher; passing fetch is the SDK's own option and changes nothing else.
const gemini = () => new GoogleGenAI({ apiKey: 'test-key-not-real', httpOptions: { baseUrl: fake.url, fetch: (...a: Parameters<typeof fetch>) => fetch(...a) } as any });
const chatParams = { model: 'gpt-4.1', messages: [{ role: 'user' as const, content: 'Why is the sky blue? Answer in one line.' }] };

describe('construction', () => {
  it('refuses a wrapper with no customer', () => {
    const { meter } = capture();
    expect(() => meter.wrapOpenAI(openai(), {} as any)).toThrow(/needs a customer/);
    expect(() => meter.wrapAnthropic(anthropic(), { customer: '  ' })).toThrow(/needs a customer/);
  });

  it('the wrapped client is still the provider client', () => {
    const { meter } = capture();
    const c = openai();
    const w = meter.wrapOpenAI(c, { customer: 'cust_1' });
    expect(w).toBeInstanceOf(OpenAI);
    expect(w.baseURL).toBe(c.baseURL);
    expect(typeof w.models.list).toBe('function');
  });
});

describe('OpenAI Chat Completions', () => {
  it('non-streamed: same response, one event with disjoint counts', async () => {
    const { meter, events } = capture({ productType: 'AI_AGENT' });
    const plain = await openai().chat.completions.create(chatParams);
    const wrapped = await meter.wrapOpenAI(openai(), { customer: 'cust_1' }).chat.completions.create(chatParams);
    expect(JSON.stringify(wrapped)).toBe(JSON.stringify(plain));
    const [e, ...rest] = await events();
    expect(rest).toHaveLength(0);
    expect(e.correlationId).toBe('55a1e42a-3d95-5321-bd4c-9f9fcb9c6208');
    expect(e.customerId).toBe('cust_1');
    expect(e.model).toBe('o4-mini-2025-04-16');
    expect(e.provider).toBe('openai');
    expect(e.productType).toBe('AI_AGENT');
    expect(e.metadata).toEqual({ llm_api: 'openai.chat.completions', stream: false, response_id: 'chatcmpl-AFX1fixture0001', service_tier: 'default' });
    expect(e.measurements.map((m) => [m.tokenType, m.metricName, m.quantity])).toEqual([
      ['INPUT', 'Agent Input Tokens', 176],
      ['OUTPUT', 'Agent Output Tokens', 172],
      ['CACHE_READ', 'Agent Cache Read Tokens', 1024],
      ['REASONING', 'Agent Reasoning Tokens', 128],
    ]);
    await meter.shutdown();
  });

  it('streamed: include_usage is added, the caller sees the chunks it would have seen', async () => {
    const { meter, events } = capture();
    const params = { ...chatParams, stream: true as const };
    const stream = await meter.wrapOpenAI(openai(), { customer: 'cust_1' }).chat.completions.create(params);
    const seen: any[] = [];
    for await (const chunk of stream) seen.push(chunk);
    // Sent with include_usage; the caller's object is untouched.
    expect(fake.seen[0].body.stream_options).toEqual({ include_usage: true });
    expect(params).not.toHaveProperty('stream_options');
    const fixture = sseEvents('openai-chat-stream.sse');
    const expected = fixture.filter((c) => c.choices.length > 0).map(({ usage, ...rest }) => rest);
    expect(seen).toEqual(expected);
    const [e] = await events();
    expect(tokens(e)).toEqual({ INPUT: 40, OUTPUT: 11 });
    expect(e.metadata.stream).toBe(true);
    expect(e.metadata.tokens_estimated).toBeUndefined();
    await meter.shutdown();
  });

  it('streamed with the caller’s own include_usage: chunks and request unchanged', async () => {
    const { meter, events } = capture();
    const stream = await meter
      .wrapOpenAI(openai(), { customer: 'cust_1' })
      .chat.completions.create({ ...chatParams, stream: true, stream_options: { include_usage: true } });
    const seen: any[] = [];
    for await (const chunk of stream) seen.push(chunk);
    expect(seen).toEqual(sseEvents('openai-chat-stream.sse'));
    expect(tokens((await events())[0])).toEqual({ INPUT: 40, OUTPUT: 11 });
    await meter.shutdown();
  });

  it.each([
    ['the caller turned usage off', { stream_options: { include_usage: false } }, {}],
    ['injection is turned off', {}, { injectStreamUsage: false }],
  ])('no usage in the stream (%s): estimated, reason no_usage', async (_n, extraParams, wrapOpts) => {
    const { meter, events } = capture();
    const stream = await meter
      .wrapOpenAI(openai(), { customer: 'cust_1', ...wrapOpts })
      .chat.completions.create({ ...chatParams, stream: true, ...extraParams });
    for await (const _ of stream) void _;
    expect(fake.seen[0].body.stream_options?.include_usage ?? false).toBe(false);
    const [e] = await events();
    // Input: ceil(40 code points / 4) = 10; output: the fixture's expected estimate.
    expect(tokens(e)).toEqual({ INPUT: 10, OUTPUT: EXPECTED['openai-chat-stream-no-usage.sse'].estimatedOutput });
    expect(e.metadata).toMatchObject({ tokens_estimated: true, tokens_estimated_reason: 'no_usage', tokens_estimated_types: 'INPUT,OUTPUT' });
    await meter.shutdown();
  });

  it('caller breaks out early: one estimated event, reason aborted', async () => {
    const { meter, events } = capture();
    const stream = await meter.wrapOpenAI(openai(), { customer: 'cust_1' }).chat.completions.create({ ...chatParams, stream: true });
    let n = 0;
    for await (const _ of stream) if (++n === 3) break;
    const all = await events();
    expect(all).toHaveLength(1);
    expect(all[0].metadata).toMatchObject({ tokens_estimated: true, tokens_estimated_reason: 'aborted' });
    expect(tokens(all[0]).OUTPUT).toBe(2); // role chunk, "The", " sky": 7 code points → ceil(7/4)
    expect(all[0].correlationId).toBe(correlationIdFor('openai', 'chatcmpl-AFX1fixture0002'));
    await meter.shutdown();
  });

  it('network cut mid-stream: the caller gets the same error class, the event is estimated (error)', async () => {
    const { meter, events } = capture();
    fake.queue.push(sseReply('openai-chat-stream.sse', { cutAfterEvents: 4 }));
    const stream = await meter.wrapOpenAI(openai(), { customer: 'cust_1' }).chat.completions.create({ ...chatParams, stream: true });
    const drain = async (s: AsyncIterable<unknown>) => {
      try {
        for await (const _ of s) void _;
      } catch (err) {
        return err as Error;
      }
      return undefined;
    };
    const caught = await drain(stream);
    // The unwrapped client, same cut: the same error.
    fake.queue.push(sseReply('openai-chat-stream.sse', { cutAfterEvents: 4 }));
    const plain = await drain(await openai().chat.completions.create({ ...chatParams, stream: true }));
    expect(caught).toBeDefined();
    expect(caught?.constructor.name).toBe(plain?.constructor.name);
    expect(caught?.message).toBe(plain?.message);
    const [e] = await events();
    expect(e.metadata).toMatchObject({ tokens_estimated: true, tokens_estimated_reason: 'error' });
    await meter.shutdown();
  });

  it('a call the provider refuses throws the provider error and sends nothing', async () => {
    const { meter, events } = capture();
    fake.queue.push({ status: 400, body: JSON.stringify({ error: { message: 'bad request', type: 'invalid_request_error' } }) });
    await expect(meter.wrapOpenAI(openai(), { customer: 'cust_1' }).chat.completions.create(chatParams)).rejects.toBeInstanceOf(OpenAI.BadRequestError);
    expect(await events()).toHaveLength(0);
    expect(meter.stats.openCalls).toBe(0);
    await meter.shutdown();
  });

  it('a retry inside the provider client still gives one event', async () => {
    const { meter, events } = capture();
    fake.queue.push({ status: 500, body: JSON.stringify({ error: { message: 'oops' } }) });
    const client = new OpenAI({ apiKey: 'test-key-not-real', baseURL: `${fake.url}/v1`, maxRetries: 1 });
    await meter.wrapOpenAI(client, { customer: 'cust_1' }).chat.completions.create(chatParams);
    expect(fake.seen).toHaveLength(2);
    expect(await events()).toHaveLength(1);
    await meter.shutdown();
  });

  it('the same response id twice is metered once', async () => {
    const { meter, events } = capture();
    const w = meter.wrapOpenAI(openai(), { customer: 'cust_1' });
    await w.chat.completions.create(chatParams);
    await w.chat.completions.create(chatParams);
    expect(await events()).toHaveLength(1);
    await meter.shutdown();
  });

  it('withResponse() and tee() are metered once; asResponse() keeps an unread body', async () => {
    const { meter, events } = capture();
    const w = meter.wrapOpenAI(openai(), { customer: 'cust_1' });
    const { data, response } = await w.chat.completions.create(chatParams).withResponse();
    expect(data.id).toBe('chatcmpl-AFX1fixture0001');
    expect(response.status).toBe(200);
    const [left, right] = (await w.chat.completions.create({ ...chatParams, stream: true })).tee();
    for await (const _ of left) void _;
    for await (const _ of right) void _;
    const raw = await w.chat.completions.create(chatParams).asResponse();
    expect(((await raw.json()) as any).id).toBe('chatcmpl-AFX1fixture0001');
    const all = await events();
    expect(all.map((e) => e.metadata.response_id)).toEqual(['chatcmpl-AFX1fixture0001', 'chatcmpl-AFX1fixture0002']);
    await meter.shutdown();
  });

  it('a stream never read is sent at shutdown as abandoned (input estimated)', async () => {
    const { meter, events } = capture();
    await meter.wrapOpenAI(openai(), { customer: 'cust_1' }).chat.completions.create({ ...chatParams, stream: true });
    expect(meter.stats.openCalls).toBe(1);
    await meter.shutdown();
    const [e] = await events();
    expect(e.metadata).toMatchObject({ tokens_estimated_reason: 'abandoned' });
    expect(tokens(e)).toEqual({ INPUT: 10 });
  });
});

describe('OpenAI Responses', () => {
  it('non-streamed and streamed give the same counts', async () => {
    const { meter, events } = capture();
    const w = meter.wrapOpenAI(openai(), { customer: 'cust_1' });
    const plain = await w.responses.create({ model: 'o4-mini', input: 'Pick a data structure.' });
    expect(plain.id).toBe('resp_fixture0003');
    const stream = await w.responses.create({ model: 'o4-mini', input: 'Pick a data structure.', stream: true });
    const types: string[] = [];
    for await (const ev of stream) types.push(ev.type);
    expect(types).toEqual(sseEvents('openai-responses-stream.sse').map((e) => e.type));
    const all = await events();
    // The same response id: one event (the second is the same response).
    expect(all).toHaveLength(1);
    expect(tokens(all[0])).toEqual(EXPECTED['openai-responses.json'].tokens);
    await meter.shutdown();
  });
});

describe('Anthropic Messages', () => {
  it('non-streamed and streamed', async () => {
    const { meter, events } = capture();
    const w = meter.wrapAnthropic(anthropic(), { customer: 'cust_9' });
    const msg = await w.messages.create({ model: 'claude-sonnet-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'Summarize.' }] });
    expect(JSON.stringify(msg)).toBe(JSON.stringify(json('anthropic-messages.json')));
    const stream = await w.messages.create({ model: 'claude-sonnet-4-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'Hi' }] });
    const types: string[] = [];
    for await (const ev of stream) types.push(ev.type);
    // The SDK itself drops ping events; the wrapper passes on exactly what the SDK yields.
    expect(types).toEqual(sseEvents('anthropic-messages-stream.sse').map((e) => e.type).filter((t) => t !== 'ping'));
    const all = await events();
    expect(all.map(tokens)).toEqual([EXPECTED['anthropic-messages.json'].tokens, EXPECTED['anthropic-messages-stream.sse'].tokens]);
    expect(all[0].metadata.service_tier).toBe('standard');
    await meter.shutdown();
  });

  it('thinking tokens are REASONING, out of OUTPUT', async () => {
    const { meter, events } = capture();
    fake.queue.push(sseReply('anthropic-messages-stream-thinking.sse'));
    const stream = await meter
      .wrapAnthropic(anthropic(), { customer: 'cust_9' })
      .messages.create({ model: 'claude-sonnet-4-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'Count' }] });
    for await (const _ of stream) void _;
    expect(tokens((await events())[0])).toEqual({ INPUT: 20, OUTPUT: 150, REASONING: 350 });
    await meter.shutdown();
  });

  it('provider error mid-stream: real input, estimated output, same error to the caller', async () => {
    const { meter, events } = capture();
    fake.queue.push(sseReply('anthropic-messages-stream-error.sse'));
    const stream = await meter
      .wrapAnthropic(anthropic(), { customer: 'cust_9' })
      .messages.create({ model: 'claude-sonnet-4-5', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'Hi' }] });
    let caught: any;
    try {
      for await (const _ of stream) void _;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Anthropic.APIError);
    const [e] = await events();
    expect(tokens(e)).toEqual({ INPUT: 30, OUTPUT: 5, CACHE_READ: 4096 });
    expect(e.metadata).toMatchObject({ tokens_estimated: true, tokens_estimated_reason: 'error', tokens_estimated_types: 'OUTPUT' });
    await meter.shutdown();
  });

  it('beta.messages.create is metered too', async () => {
    const { meter, events } = capture();
    await meter
      .wrapAnthropic(anthropic(), { customer: 'cust_9' })
      .beta.messages.create({ model: 'claude-sonnet-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'Summarize.' }] });
    expect(tokens((await events())[0])).toEqual(EXPECTED['anthropic-messages.json'].tokens);
    await meter.shutdown();
  });
});

describe('Gemini', () => {
  it('generateContent and generateContentStream', async () => {
    const { meter, events } = capture();
    const w = meter.wrapGemini(gemini(), { customer: 'cust_g' });
    const res = await w.models.generateContent({ model: 'gemini-2.5-flash', contents: 'Say hello in French.' });
    expect(res.responseId).toBe('gemfixture0006');
    const stream = await w.models.generateContentStream({ model: 'gemini-2.5-flash', contents: 'A poem.', config: { automaticContinuation: false } as any });
    const texts: string[] = [];
    for await (const chunk of stream) texts.push(chunk.text ?? '');
    expect(texts.join('')).toBe('Roses are red, violets are blue.');
    const all = await events();
    expect(all.map(tokens)).toEqual([EXPECTED['gemini-generate.json'].tokens, EXPECTED['gemini-stream.sse'].tokens]);
    expect(all.map((e) => e.provider)).toEqual(['google', 'google']);
    await meter.shutdown();
  });

  it('a stream left early is estimated (aborted) with the reported input', async () => {
    const { meter, events } = capture();
    const stream = await meter
      .wrapGemini(gemini(), { customer: 'cust_g' })
      .models.generateContentStream({ model: 'gemini-2.5-flash', contents: 'A poem.', config: { automaticContinuation: false } as any });
    for await (const _ of stream) break;
    const [e] = await events();
    // The provider's partial output count (3) beats the text estimate ("Roses": 2), so
    // nothing was estimated: the event is flagged (final usage missing) without types.
    expect(e.metadata).toMatchObject({ tokens_estimated: true, tokens_estimated_reason: 'aborted' });
    expect(e.metadata.tokens_estimated_types).toBeUndefined();
    expect(tokens(e)).toEqual({ INPUT: 12, OUTPUT: 3 });
    await meter.shutdown();
  });
});

describe('identity and failure isolation', () => {
  it('reads customer, agent, session and trace from withAforoContext', async () => {
    const { meter, events } = capture();
    const w = meter.wrapOpenAI(openai(), { customer: customerFromContext });
    await withAforoContext({ customerId: 'ctx_cust', agentId: 'agent_7', sessionId: 'sess_1', traceId: 'trace_1' }, () =>
      w.chat.completions.create(chatParams),
    );
    const [e] = await events();
    expect(e.customerId).toBe('ctx_cust');
    expect(e.productType).toBe('API');
    expect(e.metadata).toMatchObject({ agent_id: 'agent_7', session_id: 'sess_1', trace_id: 'trace_1' });
    await meter.shutdown();
  });

  it('productType: API by default; a wrapper can set AI_AGENT with its own agent and session resolvers', async () => {
    const { meter, events } = capture();
    await meter.wrapOpenAI(openai(), { customer: 'c' }).chat.completions.create(chatParams);
    await meter
      .wrapAnthropic(anthropic(), { customer: 'c', productType: 'AI_AGENT', agentId: () => 'agent_9', sessionId: () => 'sess_9' })
      .messages.create({ model: 'claude-sonnet-4-5', max_tokens: 100, messages: [{ role: 'user', content: 'Summarize.' }] });
    const all = await events();
    expect(all.map((e) => e.productType)).toEqual(['API', 'AI_AGENT']);
    expect(all[1].metadata).toMatchObject({ agent_id: 'agent_9', session_id: 'sess_9' });
    await meter.shutdown();
  });

  it('no customer for a call: the call works, the event is dropped as invalid', async () => {
    const { meter, events, drops } = capture();
    const res = await meter.wrapOpenAI(openai(), { customer: customerFromContext }).chat.completions.create(chatParams);
    expect(res.id).toBe('chatcmpl-AFX1fixture0001');
    expect(await events()).toHaveLength(0);
    expect(drops.map((d) => d.reason)).toEqual(['invalid']);
    await meter.shutdown();
  });

  it('a resolver, a mapping or an estimator that throws never reaches the caller', async () => {
    const { meter, events } = capture({ estimateTokens: () => { throw new Error('estimator broke'); } });
    const w = meter.wrapOpenAI(openai(), { customer: () => { throw new Error('resolver broke'); } });
    await expect(w.chat.completions.create(chatParams)).resolves.toHaveProperty('id');
    const spy = jest.spyOn(openaiChat, 'fromResponse').mockImplementation(() => { throw new Error('mapping broke'); });
    const w2 = meter.wrapOpenAI(openai(), { customer: 'cust_1' });
    try {
      await expect(w2.chat.completions.create(chatParams)).resolves.toHaveProperty('id');
    } finally {
      spy.mockRestore();
    }
    const stream = await w2.chat.completions.create({ ...chatParams, stream: true, stream_options: { include_usage: false } });
    for await (const _ of stream) void _;
    expect(meter.stats.meteringErrors).toBeGreaterThanOrEqual(3);
    // The estimator failed, so the default rule was used.
    expect(tokens((await events())[0]).OUTPUT).toBe(EXPECTED['openai-chat-stream-no-usage.sse'].estimatedOutput);
    await meter.shutdown();
  });

  it('a call that throws synchronously is re-thrown unchanged', async () => {
    const { meter } = capture();
    const client = { chat: { completions: { create: () => { throw new TypeError('bad args'); } } } };
    expect(() => meter.wrapOpenAI(client, { customer: 'c' }).chat.completions.create()).toThrow(TypeError);
    expect(meter.stats.openCalls).toBe(0);
    await meter.shutdown();
  });
});

describe('wrapped and unwrapped streams yield the same chunks, in order', () => {
  const collect = async (s: AsyncIterable<unknown>) => {
    const out: string[] = [];
    for await (const c of s) out.push(JSON.stringify(c));
    return out;
  };
  const cases: Array<[string, (meter: AforoLlmMeter, wrap: boolean) => Promise<AsyncIterable<unknown>>]> = [
    ['OpenAI chat (caller asks for usage)', async (m, wrap) => {
      const c = wrap ? m.wrapOpenAI(openai(), { customer: 'c' }) : openai();
      return c.chat.completions.create({ ...chatParams, stream: true, stream_options: { include_usage: true } });
    }],
    ['OpenAI responses', async (m, wrap) => {
      const c = wrap ? m.wrapOpenAI(openai(), { customer: 'c' }) : openai();
      return c.responses.create({ model: 'o4-mini', input: 'x', stream: true });
    }],
    ['Anthropic messages', async (m, wrap) => {
      const c = wrap ? m.wrapAnthropic(anthropic(), { customer: 'c' }) : anthropic();
      return c.messages.create({ model: 'claude-sonnet-4-5', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'x' }] });
    }],
    ['Gemini generateContentStream', async (m, wrap) => {
      const c = wrap ? m.wrapGemini(gemini(), { customer: 'c' }) : gemini();
      return c.models.generateContentStream({ model: 'gemini-2.5-flash', contents: 'x', config: { automaticContinuation: false } as any });
    }],
  ];
  it.each(cases)('%s', async (_name, open) => {
    const { meter } = capture();
    const plain = await collect(await open(meter, false));
    const wrapped = await collect(await open(meter, true));
    expect(wrapped).toEqual(plain);
    expect(plain.length).toBeGreaterThan(2);
    await meter.shutdown();
  });
});

describe('a non-streamed answer without usage', () => {
  it('is estimated from the request and response text, reason no_usage', async () => {
    const { meter, events } = capture();
    const body = { ...json('openai-chat.json') };
    delete body.usage;
    fake.queue.push({ body: JSON.stringify(body) });
    await meter.wrapOpenAI(openai(), { customer: 'c' }).chat.completions.create(chatParams);
    const [e] = await events();
    // Input: 40 code points → 10; output: "Paris is the capital of France." (31) → 8.
    expect(tokens(e)).toEqual({ INPUT: 10, OUTPUT: 8 });
    expect(e.metadata).toMatchObject({ tokens_estimated: true, tokens_estimated_reason: 'no_usage' });
    await meter.shutdown();
  });

  it('a custom estimator is used for both sides', async () => {
    const { meter, events } = capture({ estimateTokens: (text, ctx) => (ctx.kind === 'input' ? 100 : text.length) });
    const body = { ...json('openai-chat.json') };
    delete body.usage;
    fake.queue.push({ body: JSON.stringify(body) });
    await meter.wrapOpenAI(openai(), { customer: 'c' }).chat.completions.create(chatParams);
    expect(tokens((await events())[0])).toEqual({ INPUT: 100, OUTPUT: 31 });
    await meter.shutdown();
  });
});

describe('which response ids key the event (spec section 5)', () => {
  it('the providers’ own hosts are trusted; patterns match whole labels; anything else is not', () => {
    expect(trustsResponseIds('https://api.openai.com/v1')).toBe(true);
    expect(trustsResponseIds('https://API.Anthropic.com')).toBe(true);
    expect(trustsResponseIds('https://my-res.openai.azure.com/openai')).toBe(true);
    expect(trustsResponseIds('https://us-central1-aiplatform.googleapis.com/')).toBe(true);
    expect(trustsResponseIds('https://generativelanguage.googleapis.com/')).toBe(true);
    expect(trustsResponseIds('http://localhost:11434/v1')).toBe(false); // e.g. Ollama
    expect(trustsResponseIds('https://api.openai.com.evil.example/v1')).toBe(false);
    expect(trustsResponseIds('https://evilapi.openai.com/v1')).toBe(false);
    expect(trustsResponseIds('not a url')).toBe(false);
    expect(trustsResponseIds(undefined)).toBe(false);
    expect(hostMatches('-aiplatform.googleapis.com', '*-aiplatform.googleapis.com')).toBe(false); // must be longer
    expect(hostMatches('anything.example', '*')).toBe(false);
    expect(hostMatches('llm.internal.example', '*.internal.example')).toBe(true);
    expect(trustsResponseIds('https://llm.internal.example', ['*.internal.example'])).toBe(true);
  });

  it('an untrusted host that reuses a response id: every call is its own event, not a duplicate', async () => {
    const { meter, events } = capture({ trustedResponseIdHosts: [] });
    const w = meter.wrapOpenAI(openai(), { customer: 'cust_1' });
    await w.chat.completions.create(chatParams);
    await w.chat.completions.create(chatParams); // the fake answers with the same id both times
    const sent = await events();
    expect(sent).toHaveLength(2);
    expect(sent[0].correlationId).not.toBe(sent[1].correlationId);
    expect(sent[0].correlationId).not.toBe(correlationIdFor('openai', 'chatcmpl-AFX1fixture0001'));
    expect(sent[0].metadata?.response_id).toBe('chatcmpl-AFX1fixture0001');
    await meter.shutdown();
  });

  it('a host added with trustedResponseIdHosts keys by the response id', async () => {
    const { meter, events } = capture({ trustedResponseIdHosts: ['127.0.0.1'] });
    await meter.wrapOpenAI(openai(), { customer: 'cust_1' }).chat.completions.create(chatParams);
    expect((await events())[0].correlationId).toBe(correlationIdFor('openai', 'chatcmpl-AFX1fixture0001'));
    await meter.shutdown();
  });

  it('a bad trustedResponseIdHosts is refused at construction', () => {
    expect(() => new AforoLlmMeter({ apiKey: 'k', baseUrl: 'https://ingest.example', flushOnExit: false, trustedResponseIdHosts: [''] } as AforoLlmMeterOptions)).toThrow(/trustedResponseIdHosts/);
    expect(() => new AforoLlmMeter({ apiKey: 'k', baseUrl: 'https://ingest.example', flushOnExit: false, trustedResponseIdHosts: 'x' as any } as AforoLlmMeterOptions)).toThrow(/trustedResponseIdHosts/);
  });
});

describe('OpenAI Responses in background mode', () => {
  it.each(['queued', 'in_progress'])('a %s response sends nothing (the provider bills it when it completes)', async (status) => {
    const { meter, events } = capture();
    const body = { id: 'resp_bg1', object: 'response', status, model: 'gpt-4.1', output: [], usage: null };
    fake.queue.push({ body: JSON.stringify(body) });
    const got = await meter.wrapOpenAI(openai(), { customer: 'c' }).responses.create({ model: 'gpt-4.1', input: 'Summarise the report.', background: true } as any);
    expect((got as any).status).toBe(status);
    expect(await events()).toHaveLength(0);
    await meter.shutdown();
  });

  it('a completed response without usage is still estimated (no_usage)', async () => {
    const { meter, events } = capture();
    const body = { id: 'resp_done', object: 'response', status: 'completed', model: 'gpt-4.1', output: [], usage: null };
    fake.queue.push({ body: JSON.stringify(body) });
    await meter.wrapOpenAI(openai(), { customer: 'c' }).responses.create({ model: 'gpt-4.1', input: 'Summarise the report.' } as any);
    const [e] = await events();
    expect(e.metadata).toMatchObject({ tokens_estimated: true, tokens_estimated_reason: 'no_usage' });
    await meter.shutdown();
  });
});
