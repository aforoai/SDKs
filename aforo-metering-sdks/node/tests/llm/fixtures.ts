/**
 * The shared LLM fixtures in contract/llm-fixtures (provider bodies built from
 * the provider documentation) and their expected counts.
 */
import { readFileSync } from 'fs';
import * as path from 'path';

export const FIXTURE_DIR = path.resolve(__dirname, '../../../contract/llm-fixtures');

export interface Expected {
  provider: string;
  api: string;
  model: string;
  responseId: string;
  serviceTier?: string;
  tokens: Record<string, number>;
  estimatedReason?: string;
  outputText?: string;
  estimatedOutput?: number;
}

export const EXPECTED: Record<string, Expected> = JSON.parse(readFileSync(path.join(FIXTURE_DIR, 'expected.json'), 'utf8'));
delete (EXPECTED as any).$comment;

export function raw(name: string): string {
  return readFileSync(path.join(FIXTURE_DIR, name), 'utf8');
}

export function json(name: string): any {
  return JSON.parse(raw(name));
}

/** The JSON data of each SSE event, in order ([DONE] dropped). Handles LF and CRLF. */
export function sseEvents(name: string): any[] {
  return raw(name)
    .split(/\r?\n\r?\n/)
    .map((block) =>
      block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n'),
    )
    .filter((d) => d !== '' && d !== '[DONE]')
    .map((d) => JSON.parse(d));
}

/** The provider events of a fixture: SSE events, a JSON array's elements, or one JSON body. */
export function streamChunks(name: string): any[] {
  if (name.endsWith('.sse')) return sseEvents(name);
  const body = json(name);
  return Array.isArray(body) ? body : [body];
}
