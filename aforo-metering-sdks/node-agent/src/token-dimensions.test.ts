/**
 * Token dimensions: top-level `model` / `provider` / `tokenType` and the opt-in split of
 * tokens into one event per token type. The default (no `splitTokens`) is locked to the
 * exact events the SDK sent before these fields existed.
 */
import * as fs from 'fs';
import * as path from 'path';
import AforoAgent, { AforoAgentConfig, TOKEN_TYPES } from './index';
import { bodyJson } from '../test-support/request-body';

function harness(override: Partial<AforoAgentConfig> = {}) {
  const sent: any[] = [];
  const warnings: string[] = [];
  const fetchImpl = jest.fn(async (_url: any, init: any) => {
    const body = bodyJson(init);
    sent.push(...body.events);
    return new Response(
      JSON.stringify({ success: true, data: { accepted: body.events.length, duplicates: 0, failed: 0, errors: [] } }),
      { status: 202 },
    );
  });
  const agent = new AforoAgent({
    apiKey: 'sk_test_key',
    customerId: 'cust_123',
    agentId: 'support-bot',
    fetchImpl: fetchImpl as unknown as typeof fetch,
    flushIntervalMs: 60_000,
    logger: { warn: (m: string) => warnings.push(m) } as any,
    ...override,
  });
  return { agent, sent, warnings };
}

describe('default mode (splitTokens off) is unchanged', () => {
  it('recordTokens sends one Tokens Consumed event with no model / provider / tokenType fields', async () => {
    const { agent, sent } = harness();
    const session = agent.startSession({ sessionId: 's1', modelProvider: 'ANTHROPIC', modelName: 'claude-sonnet-4-6' });
    await session.recordTokens('claude-sonnet-4-6', 320, 84);
    await agent.flush();

    expect(sent).toHaveLength(1);
    const ev = sent[0];
    expect(ev.metricName).toBe('Tokens Consumed');
    expect(ev.quantity).toBe(404);
    expect(ev).not.toHaveProperty('model');
    expect(ev).not.toHaveProperty('provider');
    expect(ev).not.toHaveProperty('tokenType');
    expect(ev.metadata).toMatchObject({
      model_provider: 'ANTHROPIC', model_name: 'claude-sonnet-4-6', input_tokens: 320, output_tokens: 84,
    });
    // Exactly the keys the event had before this change.
    expect(Object.keys(ev).sort()).toEqual([
      'agentId', 'customerId', 'idempotencyKey', 'metadata', 'metricName', 'occurredAt',
      'productType', 'quantity', 'sessionId', 'traceId',
    ]);
    await agent.shutdown();
  });

  it('a step with tokens still sends Agent Steps + one Tokens Consumed', async () => {
    const { agent, sent } = harness();
    const session = agent.startSession({ sessionId: 's2' });
    await session.recordStep({ inputTokens: 10, outputTokens: 5, modelName: 'gpt-4o' });
    await agent.flush();
    expect(sent.map((e) => e.metricName)).toEqual(['Agent Steps', 'Tokens Consumed']);
    expect(sent[1].quantity).toBe(15);
    expect(sent[1]).not.toHaveProperty('tokenType');
    await agent.shutdown();
  });

  it('cache / reasoning counts are ignored with one warning; the combined event is as before', async () => {
    const { agent, sent, warnings } = harness();
    const session = agent.startSession({ sessionId: 's3' });
    await session.recordTokens('gpt-4o', 100, 20, { cacheReadTokens: 900, reasoningTokens: 64 });
    await session.recordTokens('gpt-4o', 100, 20, { cacheReadTokens: 900 });
    await agent.flush();
    expect(sent).toHaveLength(2);
    expect(sent.every((e) => e.metricName === 'Tokens Consumed' && e.quantity === 120)).toBe(true);
    expect(warnings.filter((w) => w.includes('splitTokens'))).toHaveLength(1);
    await agent.shutdown();
  });
});

describe('split mode (splitTokens: true)', () => {
  it('one event per token type above 0, each with top-level model, provider and tokenType', async () => {
    const { agent, sent } = harness({ splitTokens: true });
    const session = agent.startSession({ sessionId: 's4' });
    await session.recordTokens('claude-sonnet-4-6', 1200, 300, {
      provider: 'ANTHROPIC', cacheReadTokens: 8000, cacheWriteTokens: 500, reasoningTokens: 64,
    });
    await agent.flush();

    expect(sent.map((e) => [e.metricName, e.quantity, e.tokenType])).toEqual([
      ['Agent Input Tokens', 1200, 'INPUT'],
      ['Agent Output Tokens', 300, 'OUTPUT'],
      ['Agent Cache Read Tokens', 8000, 'CACHE_READ'],
      ['Agent Cache Write Tokens', 500, 'CACHE_WRITE'],
      ['Agent Reasoning Tokens', 64, 'REASONING'],
    ]);
    for (const ev of sent) {
      expect(ev.model).toBe('claude-sonnet-4-6');
      expect(ev.provider).toBe('ANTHROPIC');
      expect(ev.metadata.model_name).toBe('claude-sonnet-4-6');
    }
    // No combined event: the same tokens are never counted twice.
    expect(sent.some((e) => e.metricName === 'Tokens Consumed')).toBe(false);
    // Each event carries only its own count for cost attribution.
    expect(sent.reduce((n, e) => n + e.metadata.input_tokens, 0)).toBe(1200);
    expect(sent.reduce((n, e) => n + e.metadata.output_tokens, 0)).toBe(300);
    // Idempotency keys stay <sessionId>:<sequence>.
    expect(sent.map((e) => e.idempotencyKey)).toEqual(['s4:1', 's4:2', 's4:3', 's4:4', 's4:5']);
    await agent.shutdown();
  });

  it('zero counts send nothing; the session model and provider are the default', async () => {
    const { agent, sent } = harness({ splitTokens: true });
    const session = agent.startSession({ sessionId: 's5', modelProvider: 'OPENAI', modelName: 'gpt-4o' });
    await session.recordTokens(undefined, 50, 0);
    await session.recordStep({ inputTokens: 7, outputTokens: 3 });
    await agent.flush();
    expect(sent.map((e) => [e.metricName, e.quantity])).toEqual([
      ['Agent Input Tokens', 50],
      ['Agent Steps', 1],
      ['Agent Input Tokens', 7],
      ['Agent Output Tokens', 3],
    ]);
    expect(sent[0]).toMatchObject({ model: 'gpt-4o', provider: 'OPENAI', tokenType: 'INPUT' });
    await agent.shutdown();
  });

  it('metric names can be overridden', async () => {
    const { agent, sent } = harness({ splitTokens: true, tokenMetricNames: { inputTokens: 'Prompt tokens' } });
    await agent.startSession({ sessionId: 's6' }).recordTokens('gpt-4o', 5, 0);
    await agent.flush();
    expect(sent[0].metricName).toBe('Prompt tokens');
    await agent.shutdown();
  });
});

describe('recordUsage with model / provider / tokenType', () => {
  it('sends them top-level; token type is trimmed and upper-cased', async () => {
    const { agent, sent } = harness();
    const session = agent.startSession({ sessionId: 's7' });
    await session.recordUsage('Agent Images', 4, { model: ' gpt-image-1 ', provider: 'OPENAI' });
    await session.recordUsage('Agent Cache Read Tokens', 900, { model: 'gpt-4o', tokenType: ' cache_read ' });
    await agent.flush();
    expect(sent[0]).toMatchObject({ metricName: 'Agent Images', model: 'gpt-image-1', provider: 'OPENAI' });
    expect(sent[0]).not.toHaveProperty('tokenType');
    expect(sent[1]).toMatchObject({ tokenType: 'CACHE_READ', model: 'gpt-4o' });
    await agent.shutdown();
  });

  it('an unknown token type is left off with a warning and the event is still sent', async () => {
    const { agent, sent, warnings } = harness();
    await agent.startSession({ sessionId: 's8' }).recordUsage('Agent Input Tokens', 10, { tokenType: 'PROMPT' });
    await agent.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0].quantity).toBe(10);
    expect(sent[0]).not.toHaveProperty('tokenType');
    expect(warnings.some((w) => w.includes('PROMPT') && w.includes('not a token type'))).toBe(true);
    await agent.shutdown();
  });

  it('a model longer than the column is left off; the event is still sent', async () => {
    const { agent, sent, warnings } = harness();
    await agent.startSession({ sessionId: 's9' }).recordUsage('Agent Images', 1, { model: 'm'.repeat(129) });
    await agent.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty('model');
    expect(warnings.some((w) => w.includes('model is longer than 128'))).toBe(true);
    await agent.shutdown();
  });

  it('without the options the event has none of the fields', async () => {
    const { agent, sent } = harness();
    await agent.startSession({ sessionId: 's10' }).recordUsage('knowledgeQueries', 1);
    await agent.flush();
    expect(sent[0]).not.toHaveProperty('model');
    expect(sent[0]).not.toHaveProperty('provider');
    expect(sent[0]).not.toHaveProperty('tokenType');
    await agent.shutdown();
  });
});

test('TOKEN_TYPES lists exactly the contract\'s token types', () => {
  const fixture = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../../contract/ingest-contract.json'), 'utf8'),
  );
  const contract = fixture.endpoints['/v1/ingest/batch'].eventOptionalFields.tokenType.values;
  expect([...TOKEN_TYPES].sort()).toEqual([...contract].sort());
  expect(fixture.schemas.ingestEvent.properties.tokenType.enum).toEqual(contract);
});
