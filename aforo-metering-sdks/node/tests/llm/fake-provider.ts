/**
 * A local HTTP server that answers like OpenAI, Anthropic and Gemini from the
 * shared fixtures, so the real provider SDKs can be wrapped and tested with
 * no network and no keys. Streams are written event by event; a reply can be
 * cut after N events (socket destroyed) or end early.
 */
import * as http from 'http';
import type { AddressInfo } from 'net';
import { raw } from './fixtures';

export interface Reply {
  status?: number;
  contentType?: string;
  body: string;
  /** Write only this many SSE events, then destroy the socket (a network cut). */
  cutAfterEvents?: number;
  /** Write only this many SSE events, then end the response normally. */
  endAfterEvents?: number;
}

export interface Seen {
  path: string;
  body: any;
}

export class FakeProvider {
  url = '';
  readonly seen: Seen[] = [];
  readonly queue: Reply[] = [];
  private server?: http.Server;

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let body: any = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          body = {};
        }
        const path = req.url ?? '';
        this.seen.push({ path, body });
        this.answer(this.queue.shift() ?? route(path, body), res);
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections?.();
    await new Promise<void>((r) => this.server?.close(() => r()) ?? r());
  }

  private answer(reply: Reply, res: http.ServerResponse): void {
    const status = reply.status ?? 200;
    const sse = (reply.contentType ?? '').includes('event-stream');
    // The Gemini SDK puts response headers on every chunk: a Date header would make two
    // identical answers differ whenever the calls fall in different seconds.
    res.sendDate = false;
    res.writeHead(status, { 'Content-Type': reply.contentType ?? 'application/json', 'x-request-id': 'req_fake' });
    if (!sse) {
      res.end(reply.body);
      return;
    }
    const events = reply.body.split(/(?<=\r?\n\r?\n)/).filter((e) => e.trim() !== '');
    const limit = reply.cutAfterEvents ?? reply.endAfterEvents ?? events.length;
    let i = 0;
    const write = () => {
      if (i < Math.min(limit, events.length)) {
        res.write(events[i++]);
        setImmediate(write);
        return;
      }
      if (reply.cutAfterEvents !== undefined) res.socket?.destroy();
      else res.end();
    };
    write();
  }
}

const SSE = 'text/event-stream';

export function sseReply(name: string, extra: Partial<Reply> = {}): Reply {
  return { contentType: SSE, body: raw(name), ...extra };
}

export function jsonReply(name: string, extra: Partial<Reply> = {}): Reply {
  return { body: raw(name), ...extra };
}

function route(path: string, body: any): Reply {
  if (path.endsWith('/chat/completions')) {
    if (!body.stream) return jsonReply('openai-chat.json');
    return sseReply(body.stream_options?.include_usage ? 'openai-chat-stream.sse' : 'openai-chat-stream-no-usage.sse');
  }
  if (path.endsWith('/responses')) return body.stream ? sseReply('openai-responses-stream.sse') : jsonReply('openai-responses.json');
  if (path.endsWith('/messages')) return body.stream ? sseReply('anthropic-messages-stream.sse') : jsonReply('anthropic-messages.json');
  if (path.includes(':streamGenerateContent')) return sseReply('gemini-stream.sse');
  if (path.includes(':generateContent')) return jsonReply('gemini-generate.json');
  return { status: 404, body: JSON.stringify({ error: { message: `no route ${path}` } }) };
}
