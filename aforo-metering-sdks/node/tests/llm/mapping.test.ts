/**
 * Provider mappings against the shared fixtures (LLM-USAGE-SPEC.md section 2):
 * every fixture gives exactly its expected disjoint counts, model and id.
 */
import { anthropicMessages } from '../../src/llm/providers/anthropic';
import { geminiGenerate } from '../../src/llm/providers/gemini';
import { chatCounts, openaiChat, openaiResponses } from '../../src/llm/providers/openai';
import type { ProviderMapping } from '../../src/llm/providers/types';
import { TextTally, codePoints, defaultEstimate } from '../../src/llm/estimate';
import { correlationIdFor, uuidV5 } from '../../src/llm/ids';
import { minus, nonZero, TokenCounts } from '../../src/llm/tokens';
import { EXPECTED, json, streamChunks } from './fixtures';

const MAPPINGS: Record<string, ProviderMapping> = {
  'openai.chat.completions': openaiChat,
  'openai.responses': openaiResponses,
  'anthropic.messages': anthropicMessages,
  'gemini.generateContent': geminiGenerate,
};

const asObject = (counts: TokenCounts) => Object.fromEntries(nonZero(counts));
const isStream = (name: string) => name.endsWith('.sse') || name.endsWith('-array.json');

describe('fixtures: disjoint counts', () => {
  for (const [name, exp] of Object.entries(EXPECTED)) {
    it(name, () => {
      const mapping = MAPPINGS[exp.api];
      expect(mapping.provider).toBe(exp.provider);
      let report;
      if (isStream(name)) {
        const reader = mapping.streamReader({ output: new TextTally(false) });
        for (const chunk of streamChunks(name)) reader.push(chunk);
        report = reader.report();
      } else {
        report = mapping.fromResponse(json(name));
      }
      expect(report.model).toBe(exp.model);
      expect(report.responseId).toBe(exp.responseId);
      if (exp.serviceTier) expect(report.serviceTier).toBe(exp.serviceTier);
      if (exp.estimatedReason) {
        expect(report.final).toBe(false);
        for (const [t, n] of Object.entries(exp.tokens)) expect(report.counts[t as keyof TokenCounts]).toBe(n);
      } else {
        expect(report.final).toBe(true);
        expect(asObject(report.counts)).toEqual(exp.tokens);
      }
    });
  }
});

describe('no token is counted twice', () => {
  it('OpenAI cached and cache-write tokens leave INPUT; reasoning leaves OUTPUT', () => {
    const counts = chatCounts(json('openai-chat-cache-write.json').usage);
    const usage = json('openai-chat-cache-write.json').usage;
    expect((counts.INPUT ?? 0) + (counts.CACHE_READ ?? 0) + (counts.CACHE_WRITE ?? 0)).toBe(usage.prompt_tokens);
    expect((counts.OUTPUT ?? 0) + (counts.REASONING ?? 0)).toBe(usage.completion_tokens);
  });

  it('Gemini: the parts add up to totalTokenCount', () => {
    const body = json('gemini-generate.json');
    const c = geminiGenerate.fromResponse(body).counts;
    const sum = Object.values(c).reduce((a, b) => a + (b ?? 0), 0);
    expect(sum).toBe(body.usageMetadata.totalTokenCount);
  });

  it('Anthropic thinking tokens leave OUTPUT', () => {
    const body = json('anthropic-messages-thinking.json');
    const c = anthropicMessages.fromResponse(body).counts;
    expect((c.OUTPUT ?? 0) + (c.REASONING ?? 0)).toBe(body.usage.output_tokens);
  });

  it('a part larger than its total gives 0 and warns once', () => {
    const warn = jest.fn();
    expect(minus(10, [7, 8], 'test-pair', warn)).toBe(0);
    expect(minus(10, [7, 8], 'test-pair', warn)).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('missing, negative, fractional and string counts', () => {
    expect(chatCounts({ prompt_tokens: -5, completion_tokens: 3.9, prompt_tokens_details: { cached_tokens: 'x' } })).toEqual({
      INPUT: 0,
      OUTPUT: 3,
      CACHE_READ: 0,
      CACHE_WRITE: 0,
      REASONING: 0,
    });
    expect(anthropicMessages.fromResponse({ id: 'm' }).final).toBe(false);
  });

  it('Gemini snake_case (Python SDK) reads the same as camelCase', () => {
    const meta = json('gemini-generate.json').usageMetadata;
    const snake = {
      prompt_token_count: meta.promptTokenCount,
      cached_content_token_count: meta.cachedContentTokenCount,
      candidates_token_count: meta.candidatesTokenCount,
      thoughts_token_count: meta.thoughtsTokenCount,
      tool_use_prompt_token_count: meta.toolUsePromptTokenCount,
    };
    expect(geminiGenerate.fromResponse({ usage_metadata: snake, response_id: 'r', model_version: 'm' }).counts).toEqual(
      geminiGenerate.fromResponse(json('gemini-generate.json')).counts,
    );
  });
});

describe('streams', () => {
  it('OpenAI: with injected usage, the usage-only chunk is hidden and usage:null removed', () => {
    const reader = openaiChat.streamReader({ output: new TextTally(false), hideInjectedUsage: true });
    const chunks = streamChunks('openai-chat-stream.sse');
    const shown = chunks.filter((c) => !reader.push(c));
    expect(shown).toHaveLength(chunks.length - 1);
    expect(shown.every((c) => !('usage' in c))).toBe(true);
    expect(reader.report().counts).toMatchObject({ INPUT: 40, OUTPUT: 11 });
  });

  it('OpenAI: without injection every chunk passes untouched', () => {
    const reader = openaiChat.streamReader({ output: new TextTally(false) });
    const chunks = streamChunks('openai-chat-stream.sse');
    expect(chunks.filter((c) => reader.push(c))).toHaveLength(0);
    expect(chunks[1]).toHaveProperty('usage', null);
  });

  it('collects the streamed text length for estimation', () => {
    const tally = new TextTally(false);
    const reader = openaiChat.streamReader({ output: tally });
    for (const c of streamChunks('openai-chat-stream-no-usage.sse')) reader.push(c);
    expect(tally.chars).toBe(EXPECTED['openai-chat-stream-no-usage.sse'].outputText!.length);
    expect(defaultEstimate(tally.chars)).toBe(EXPECTED['openai-chat-stream-no-usage.sse'].estimatedOutput);
  });

  it('Anthropic: a stream cut after message_start has real input and a partial output', () => {
    const tally = new TextTally(false);
    const reader = anthropicMessages.streamReader({ output: tally });
    for (const c of streamChunks('anthropic-messages-stream-error.sse')) reader.push(c);
    const r = reader.report();
    expect(r.inputReported).toBe(true);
    expect(r.final).toBe(false);
    expect(r.counts.OUTPUT).toBe(1);
    expect(defaultEstimate(tally.chars)).toBe(EXPECTED['anthropic-messages-stream-error.sse'].estimatedOutput);
  });

  it('Gemini: usage is the latest running total, not a sum, and the first id is kept', () => {
    const reader = geminiGenerate.streamReader({ output: new TextTally(false) });
    const chunks = streamChunks('gemini-stream.sse');
    reader.push(chunks[0]);
    expect(reader.report().final).toBe(false);
    for (const c of chunks.slice(1)) reader.push({ ...c, responseId: 'later-hop' });
    expect(reader.report().responseId).toBe('gemfixture0007');
    expect(reader.report().counts).toMatchObject({ INPUT: 12, OUTPUT: 13, REASONING: 20 });
  });
});

describe('estimation and ids', () => {
  it('counts code points, not UTF-16 units', () => {
    expect(codePoints('a😀b')).toBe(3);
    expect(defaultEstimate(0)).toBe(0);
    expect(defaultEstimate(9)).toBe(3);
  });

  it('a throwing estimator falls back to the rule', () => {
    const t = new TextTally(true);
    t.add('12345678');
    const onErr = jest.fn();
    expect(t.estimate(() => { throw new Error('boom'); }, { kind: 'output', provider: 'openai' }, onErr)).toBe(2);
    expect(onErr).toHaveBeenCalled();
    expect(t.estimate(() => 99.7, { kind: 'output', provider: 'openai' }, onErr)).toBe(99);
  });

  it('correlation ids match the spec test vectors', () => {
    expect(correlationIdFor('openai', 'chatcmpl-AFX1fixture0001')).toBe('55a1e42a-3d95-5321-bd4c-9f9fcb9c6208');
    expect(correlationIdFor('anthropic', 'msg_fixture0004')).toBe('f3a8fb4e-c7c7-57a5-92df-909874309484');
    expect(correlationIdFor('google', 'gemfixture0006')).toBe('2bc8dc11-8970-5d68-9d0b-f09bf4d6600d');
    expect(uuidV5('x')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe('request and response text (estimation only)', () => {
  const chars = (fn: (t: TextTally) => void) => {
    const t = new TextTally(false);
    fn(t);
    return t.chars;
  };

  it('OpenAI chat: string and part contents', () => {
    const params = { messages: [{ role: 'system', content: 'abc' }, { role: 'user', content: [{ type: 'text', text: 'defg' }, { type: 'image_url', image_url: { url: 'x' } }] }] };
    expect(chars((t) => openaiChat.requestText(params, t))).toBe(7);
  });

  it('OpenAI responses: instructions, input items and function outputs', () => {
    const params = { instructions: 'ab', input: [{ role: 'user', content: [{ type: 'input_text', text: 'cde' }] }, { type: 'function_call_output', output: 'fg' }] };
    expect(chars((t) => openaiResponses.requestText(params, t))).toBe(7);
    expect(chars((t) => openaiResponses.requestText({ input: 'hello' }, t))).toBe(5);
    expect(chars((t) => openaiResponses.responseText(json('openai-responses.json'), t))).toBe('Use a hash map.'.length);
  });

  it('Anthropic: system blocks and message parts; response thinking, text and tool input', () => {
    const params = { system: [{ type: 'text', text: 'ab' }], messages: [{ role: 'user', content: [{ type: 'text', text: 'cd' }] }, { role: 'assistant', content: 'e' }] };
    expect(chars((t) => anthropicMessages.requestText(params, t))).toBe(5);
    const response = { content: [{ type: 'thinking', thinking: 'xy' }, { type: 'text', text: 'z' }, { type: 'tool_use', input: { a: 1 } }] };
    expect(chars((t) => anthropicMessages.responseText(response, t))).toBe(3 + JSON.stringify({ a: 1 }).length);
  });

  it('Gemini: contents in every shape and the system instruction; thought parts are not output', () => {
    expect(chars((t) => geminiGenerate.requestText({ contents: 'abc', config: { systemInstruction: 'de' } }, t))).toBe(5);
    expect(chars((t) => geminiGenerate.requestText({ contents: [{ role: 'user', parts: [{ text: 'ab' }, { inlineData: {} }] }] }, t))).toBe(2);
    const response = { candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }, { text: 'out' }] } }] };
    expect(chars((t) => geminiGenerate.responseText(response, t))).toBe(3);
  });

  it('a non-streamed response with no usage is not final', () => {
    expect(openaiResponses.fromResponse({ id: 'r', model: 'm' }).final).toBe(false);
    expect(geminiGenerate.fromResponse({ responseId: 'g' }).final).toBe(false);
  });
});
