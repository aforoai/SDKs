/**
 * LLM token usage from a buffered provider response: the AWS metering
 * proxy's half of contract/LLM-USAGE-SPEC.md (aforo-metering-sdks, rules of
 * 2026-12-11). metering-proxy.js loads this module only when
 * LLM_USAGE_ENABLED=true.
 *
 * In: the upstream's status, headers and body (whole, or what arrived before
 * a timeout or network error), the request's JSON body and path. Out: the
 * usage record's "llm" object, which aforo-metering (index.js) turns into
 * one compound event: disjoint token counts by type, model, provider, the
 * response id, the correlation id, and which counts were estimated and why.
 * Text is only counted (Unicode code points) and dropped; it never leaves
 * this module.
 *
 * Formats read (provider documentation and SDK releases read 2026-12-11,
 * listed in the spec's "Provider references"):
 *   OpenAI Chat Completions  JSON; SSE chunks, usage in the usage-only last
 *                            chunk (stream_options.include_usage)
 *   OpenAI Responses         JSON; SSE, usage in response.completed,
 *                            response.incomplete or response.failed
 *   Anthropic Messages       JSON; SSE, message_start then message_delta
 *   Google Gemini            JSON; SSE (?alt=sse); a JSON array
 *                            (streamGenerateContent without alt=sse)
 * x-aforo-*-tokens response headers (spec section 9) win over the body when
 * at least one of them holds a count.
 *
 * A body is read only when it carries its provider's markers (spec section
 * 3, "Recognising an LLM answer"): object chat.completion / chunk, object
 * response / response.* events, Anthropic type message with role assistant
 * or its stream events, Gemini usageMetadata or candidates with
 * content.parts. Anything else on the route sends nothing, not even an
 * estimate. A background Responses answer still queued or in progress sends
 * nothing either (section 3, "Not yet answered").
 *
 * The response id keys the correlation id only when the proxy's upstream is
 * a provider's own host, or one the operator listed (section 5); otherwise
 * the API Gateway request id does.
 */
'use strict';

const crypto = require('crypto');

const TOKEN_TYPES = Object.freeze(['INPUT', 'OUTPUT', 'CACHE_READ', 'CACHE_WRITE', 'REASONING']);
// Namespace of the `<provider>:<responseId>` correlation ids (spec section 5).
// Fixed: changing it re-keys every event.
const LLM_CORRELATION_NAMESPACE = 'c8a3a2f4-4b8e-5d39-9a6b-0f6a3c1e7d52';
// A Lambda proxy response is at most 6 MB, so a buffered body is never
// larger; anything above this is not read.
const MAX_LLM_BODY_BYTES = 6 * 1024 * 1024;
const MAX_MODEL = 128;
const MAX_PROVIDER = 64;
const MAX_RESPONSE_ID = 128;
const MAX_SERVICE_TIER = 64;

// The providers' own hosts (spec section 5): their response ids are unique
// per call. An OpenAI-compatible server may reuse ids (old Ollama:
// chatcmpl-0..998); keyed by such an id the ingestor would drop a later call
// as a duplicate.
const TRUSTED_RESPONSE_ID_HOSTS = Object.freeze([
    'api.openai.com', '*.openai.azure.com', '*.cognitiveservices.azure.com', 'api.anthropic.com',
    'generativelanguage.googleapis.com', 'aiplatform.googleapis.com', '*-aiplatform.googleapis.com',
]);

const HEADER_COUNTS = [
    ['INPUT', 'x-aforo-input-tokens'],
    ['OUTPUT', 'x-aforo-output-tokens'],
    ['CACHE_READ', 'x-aforo-cache-read-tokens'],
    ['CACHE_WRITE', 'x-aforo-cache-write-tokens'],
    ['REASONING', 'x-aforo-reasoning-tokens'],
];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v !== '' ? v : undefined);

/** A non-negative whole count; 0 for anything else (missing, NaN, negative, text). */
function count(value) {
    const n = typeof value === 'number' ? value
        : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

const warnedSubtractions = new Set();

/** `total` minus its parts, floored at 0; a negative result is logged once per field pair. */
function minus(total, parts, label, warn) {
    const sum = parts.reduce((a, b) => a + b, 0);
    if (sum > total) {
        if (typeof warn === 'function' && !warnedSubtractions.has(label)) {
            warnedSubtractions.add(label);
            warn(`LLM usage: ${label} is larger than its total; counted 0 for the remainder`);
        }
        return 0;
    }
    return total - sum;
}

/** A field by its camelCase or snake_case name (Gemini differs by client). */
function field(obj, camel, snake) {
    if (!isObj(obj)) return undefined;
    if (obj[camel] !== undefined) return obj[camel];
    return snake !== undefined ? obj[snake] : undefined;
}

/** A string cut to `max` UTF-16 units (the ingestor counts Java String.length()), never splitting a pair. */
function cut(value, max) {
    if (typeof value !== 'string' || value === '') return undefined;
    if (value.length <= max) return value;
    let end = max;
    const c = value.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end -= 1;
    return value.slice(0, end);
}

// ── Trusted response ids (spec section 5) ──

function hostName(value) {
    if (typeof value !== 'string') return '';
    return value.trim().toLowerCase().replace(/\.$/, '');
}

/**
 * An exact host, or "*" followed by a suffix: any host that ends with the
 * suffix and is longer than it ("*.openai.azure.com" matches one or more
 * labels before ".openai.azure.com"). Case-insensitive. "*" alone matches
 * nothing.
 */
function hostMatches(host, entry) {
    const e = hostName(entry);
    if (!e) return false;
    if (e.startsWith('*')) {
        const suffix = e.slice(1);
        return suffix !== '' && host.length > suffix.length && host.endsWith(suffix);
    }
    return host === e;
}

/**
 * Whether a response id from this upstream host may key the correlation id.
 * extra: the operator's own hosts (array, or a comma-separated string).
 */
function responseIdTrusted(host, extra) {
    const h = hostName(host);
    if (!h) return false;
    const more = Array.isArray(extra) ? extra : String(extra || '').split(',');
    return TRUSTED_RESPONSE_ID_HOSTS.some((e) => hostMatches(h, e)) || more.some((e) => hostMatches(h, e));
}

// ── Estimation (spec section 4) ──

function codePoints(text) {
    let n = 0;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
            const d = text.charCodeAt(i + 1);
            if (d >= 0xdc00 && d <= 0xdfff) i++;
        }
        n++;
    }
    return n;
}

/** A running code-point count of the text a call sent or received. The text itself is not kept. */
class TextTally {
    constructor() { this.chars = 0; }

    add(text) {
        if (typeof text === 'string' && text !== '') this.chars += codePoints(text);
    }

    /** ceil(code points / 4); 0 for no text. */
    estimate() {
        return this.chars > 0 ? Math.ceil(this.chars / 4) : 0;
    }
}

/** Every string in a content value: a string, an array of parts, or a part. */
function addContentText(tally, content, depth = 0) {
    if (depth > 6 || content === null || content === undefined) return;
    if (typeof content === 'string') { tally.add(content); return; }
    if (Array.isArray(content)) {
        for (const part of content) addContentText(tally, part, depth + 1);
        return;
    }
    if (typeof content === 'object') {
        if (typeof content.text === 'string') tally.add(content.text);
        if (content.content !== undefined) addContentText(tally, content.content, depth + 1);
        if (content.parts !== undefined) addContentText(tally, content.parts, depth + 1);
    }
}

// ── Disjoint mapping (spec section 2) ──

function chatCounts(usage, warn) {
    const prompt = count(usage && usage.prompt_tokens);
    const d = usage && isObj(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
    const cached = count(d.cached_tokens);
    const cacheWrite = count(d.cache_write_tokens);
    const completion = count(usage && usage.completion_tokens);
    const cd = usage && isObj(usage.completion_tokens_details) ? usage.completion_tokens_details : {};
    const reasoning = count(cd.reasoning_tokens);
    return {
        INPUT: minus(prompt, [cached, cacheWrite], 'openai prompt_tokens_details', warn),
        OUTPUT: minus(completion, [reasoning], 'openai completion_tokens_details.reasoning_tokens', warn),
        CACHE_READ: cached,
        CACHE_WRITE: cacheWrite,
        REASONING: reasoning,
    };
}

function responsesCounts(usage, warn) {
    const input = count(usage && usage.input_tokens);
    const d = usage && isObj(usage.input_tokens_details) ? usage.input_tokens_details : {};
    const cached = count(d.cached_tokens);
    const cacheWrite = count(d.cache_write_tokens);
    const output = count(usage && usage.output_tokens);
    const od = usage && isObj(usage.output_tokens_details) ? usage.output_tokens_details : {};
    const reasoning = count(od.reasoning_tokens);
    return {
        INPUT: minus(input, [cached, cacheWrite], 'openai input_tokens_details', warn),
        OUTPUT: minus(output, [reasoning], 'openai output_tokens_details.reasoning_tokens', warn),
        CACHE_READ: cached,
        CACHE_WRITE: cacheWrite,
        REASONING: reasoning,
    };
}

function anthropicCounts(usage, warn) {
    const output = count(usage && usage.output_tokens);
    const od = usage && isObj(usage.output_tokens_details) ? usage.output_tokens_details : {};
    const thinking = count(od.thinking_tokens);
    return {
        INPUT: count(usage && usage.input_tokens),
        OUTPUT: minus(output, [thinking], 'anthropic output_tokens_details.thinking_tokens', warn),
        CACHE_READ: count(usage && usage.cache_read_input_tokens),
        CACHE_WRITE: count(usage && usage.cache_creation_input_tokens),
        REASONING: thinking,
    };
}

function geminiCounts(meta, warn) {
    const prompt = count(field(meta, 'promptTokenCount', 'prompt_token_count'));
    const cached = count(field(meta, 'cachedContentTokenCount', 'cached_content_token_count'));
    const toolUse = count(field(meta, 'toolUsePromptTokenCount', 'tool_use_prompt_token_count'));
    return {
        INPUT: minus(prompt, [cached], 'gemini cachedContentTokenCount', warn) + toolUse,
        OUTPUT: count(field(meta, 'candidatesTokenCount', 'candidates_token_count')),
        CACHE_READ: cached,
        REASONING: count(field(meta, 'thoughtsTokenCount', 'thoughts_token_count')),
    };
}

// ── Per-API readers. A report says what the provider reported:
//    counts, inputReported (INPUT / cache counts arrived), final (the last
//    usage report arrived), model, responseId, serviceTier. ──

function chatMessageText(choice, tally) {
    const m = isObj(choice) ? (choice.message || choice.delta) : null;
    if (!isObj(m)) return;
    tally.add(m.content);
    tally.add(m.refusal);
    for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        tally.add(call && call.function && call.function.arguments);
    }
}

class ChatStreamReader {
    constructor(api, output, warn) { Object.assign(this, { api, output, warn, usage: null, errored: false }); }

    push(chunk) {
        if (!isObj(chunk)) return;
        if (isObj(chunk.error)) { this.errored = true; return; }
        if (this.id === undefined) this.id = str(chunk.id);
        if (this.model === undefined) this.model = str(chunk.model);
        this.tier = str(chunk.service_tier) || this.tier;
        for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) chatMessageText(choice, this.output);
        if (isObj(chunk.usage)) this.usage = chunk.usage;
    }

    report() {
        const final = isObj(this.usage);
        return {
            counts: final ? chatCounts(this.usage, this.warn) : {},
            inputReported: final, final, model: this.model, responseId: this.id, serviceTier: this.tier,
        };
    }
}

const RESPONSES_TERMINAL = new Set(['response.completed', 'response.incomplete', 'response.failed']);
const RESPONSES_DELTAS = new Set(['response.output_text.delta', 'response.refusal.delta', 'response.function_call_arguments.delta']);

class ResponsesStreamReader {
    constructor(api, output, warn) { Object.assign(this, { api, output, warn, usage: null, errored: false }); }

    push(event) {
        if (!isObj(event)) return;
        if (event.type === 'error') { this.errored = true; return; }
        const r = event.response;
        if (isObj(r)) {
            if (this.id === undefined) this.id = str(r.id);
            this.model = str(r.model) || this.model;
            this.tier = str(r.service_tier) || this.tier;
            if (RESPONSES_TERMINAL.has(event.type) && isObj(r.usage)) this.usage = r.usage;
        }
        if (RESPONSES_DELTAS.has(event.type)) this.output.add(event.delta);
    }

    report() {
        const final = isObj(this.usage);
        return {
            counts: final ? responsesCounts(this.usage, this.warn) : {},
            inputReported: final, final, model: this.model, responseId: this.id, serviceTier: this.tier,
        };
    }
}

/** Every reported (non-null) field overwrites: message_delta usage is cumulative. */
function mergeUsage(into, from) {
    for (const [k, v] of Object.entries(from)) {
        if (v === null || v === undefined) continue;
        into[k] = isObj(v) ? { ...(isObj(into[k]) ? into[k] : {}), ...v } : v;
    }
}

class AnthropicStreamReader {
    constructor(api, output, warn) {
        Object.assign(this, { api, output, warn, usage: {}, started: false, final: false, errored: false });
    }

    push(event) {
        if (!isObj(event)) return;
        if (event.type === 'error') { this.errored = true; return; }
        if (event.type === 'message_start') {
            const m = event.message;
            if (isObj(m)) {
                if (this.id === undefined) this.id = str(m.id);
                this.model = str(m.model) || this.model;
                if (isObj(m.usage)) { mergeUsage(this.usage, m.usage); this.started = true; }
            }
        } else if (event.type === 'content_block_delta') {
            const d = event.delta;
            if (isObj(d)) {
                this.output.add(d.text);
                this.output.add(d.thinking);
                this.output.add(d.partial_json);
            }
        } else if (event.type === 'message_delta' && isObj(event.usage)) {
            mergeUsage(this.usage, event.usage);
            this.final = true;
        }
    }

    report() {
        const any = this.started || this.final;
        return {
            counts: any ? anthropicCounts(this.usage, this.warn) : {},
            inputReported: any, final: this.final, model: this.model, responseId: this.id,
            serviceTier: str(this.usage.service_tier),
        };
    }
}

function geminiCandidateText(response, tally) {
    const candidates = isObj(response) ? response.candidates : null;
    for (const c of Array.isArray(candidates) ? candidates : []) {
        const parts = isObj(c) && isObj(c.content) && Array.isArray(c.content.parts) ? c.content.parts : [];
        // A thought part's text is reasoning, not output.
        for (const part of parts) if (isObj(part) && part.thought !== true) tally.add(part.text);
    }
}

function geminiFinished(response) {
    const candidates = isObj(response) ? response.candidates : null;
    if (!Array.isArray(candidates)) return false;
    return candidates.some((c) => {
        const reason = field(c, 'finishReason', 'finish_reason');
        return reason !== undefined && reason !== null && reason !== 'FINISH_REASON_UNSPECIFIED';
    });
}

class GeminiStreamReader {
    constructor(api, output, warn) { Object.assign(this, { api, output, warn, meta: null, final: false, errored: false }); }

    push(chunk) {
        if (!isObj(chunk)) return;
        if (isObj(chunk.error)) { this.errored = true; return; }
        // The first id is the call's id (also across automatic continuation).
        if (this.id === undefined) this.id = str(field(chunk, 'responseId', 'response_id'));
        this.model = str(field(chunk, 'modelVersion', 'model_version')) || this.model;
        const meta = field(chunk, 'usageMetadata', 'usage_metadata');
        if (isObj(meta)) this.meta = meta; // a running total: the latest wins
        geminiCandidateText(chunk, this.output);
        if (geminiFinished(chunk)) this.final = true;
    }

    report() {
        const has = isObj(this.meta);
        return {
            counts: has ? geminiCounts(this.meta, this.warn) : {},
            inputReported: has, final: has && this.final, model: this.model, responseId: this.id,
            serviceTier: has ? str(field(this.meta, 'serviceTier', 'service_tier')) : undefined,
        };
    }
}

const CHAT = {
    name: 'openai.chat.completions',
    provider: 'openai',
    Reader: ChatStreamReader,
    fromResponse(o, warn) {
        const final = isObj(o.usage);
        return {
            counts: final ? chatCounts(o.usage, warn) : {}, inputReported: final, final,
            model: str(o.model), responseId: str(o.id), serviceTier: str(o.service_tier),
        };
    },
    responseText(o, tally) { for (const c of Array.isArray(o.choices) ? o.choices : []) chatMessageText(c, tally); },
    requestText(req, tally) { for (const m of Array.isArray(req.messages) ? req.messages : []) addContentText(tally, m && m.content); },
};

const RESPONSES = {
    name: 'openai.responses',
    provider: 'openai',
    Reader: ResponsesStreamReader,
    fromResponse(o, warn) {
        const final = isObj(o.usage);
        return {
            counts: final ? responsesCounts(o.usage, warn) : {}, inputReported: final, final,
            model: str(o.model), responseId: str(o.id), serviceTier: str(o.service_tier),
        };
    },
    responseText(o, tally) {
        for (const item of Array.isArray(o.output) ? o.output : []) {
            if (!isObj(item)) continue;
            addContentText(tally, item.content);
            tally.add(item.arguments); // function_call
        }
    },
    requestText(req, tally) {
        tally.add(req.instructions);
        if (typeof req.input === 'string') { tally.add(req.input); return; }
        for (const item of Array.isArray(req.input) ? req.input : []) {
            if (!isObj(item)) continue;
            addContentText(tally, item.content);
            tally.add(item.output); // function_call_output
        }
    },
};

const ANTHROPIC = {
    name: 'anthropic.messages',
    provider: 'anthropic',
    Reader: AnthropicStreamReader,
    fromResponse(o, warn) {
        const final = isObj(o.usage);
        return {
            counts: final ? anthropicCounts(o.usage, warn) : {}, inputReported: final, final,
            model: str(o.model), responseId: str(o.id), serviceTier: final ? str(o.usage.service_tier) : undefined,
        };
    },
    responseText(o, tally) {
        for (const block of Array.isArray(o.content) ? o.content : []) {
            if (!isObj(block)) continue;
            tally.add(block.text);
            tally.add(block.thinking);
            if (block.type === 'tool_use' && block.input !== undefined) {
                try { tally.add(JSON.stringify(block.input)); } catch { /* not serializable */ }
            }
        }
    },
    requestText(req, tally) {
        addContentText(tally, req.system);
        for (const m of Array.isArray(req.messages) ? req.messages : []) addContentText(tally, m && m.content);
    },
};

const GEMINI = {
    name: 'gemini.generateContent',
    provider: 'google',
    Reader: GeminiStreamReader,
    fromResponse(o, warn) {
        const meta = field(o, 'usageMetadata', 'usage_metadata');
        const final = isObj(meta);
        return {
            counts: final ? geminiCounts(meta, warn) : {}, inputReported: final, final,
            model: str(field(o, 'modelVersion', 'model_version')), responseId: str(field(o, 'responseId', 'response_id')),
            serviceTier: final ? str(field(meta, 'serviceTier', 'service_tier')) : undefined,
        };
    },
    responseText: geminiCandidateText,
    requestText(req, tally) {
        addContentText(tally, req.contents);
        addContentText(tally, field(req, 'systemInstruction', 'system_instruction'));
        if (isObj(req.config)) addContentText(tally, field(req.config, 'systemInstruction', 'system_instruction'));
    },
};

// Anthropic's stream events (spec section 3). ping is a keep-alive and
// names no API.
const ANTHROPIC_STREAM_EVENTS = new Set([
    'message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop',
]);

/** Gemini's markers: usageMetadata, or a candidates entry with content.parts. */
function geminiMarked(o) {
    if (isObj(field(o, 'usageMetadata', 'usage_metadata'))) return true;
    return Array.isArray(o.candidates)
        && o.candidates.some((c) => isObj(c) && isObj(c.content) && Array.isArray(c.content.parts));
}

/**
 * The API a response body or stream event belongs to, by the provider's own
 * markers (spec section 3); null when it carries none. A ticketing API's
 * {"type":"message"} or a search API's {"candidates":[…]} is not an LLM
 * answer.
 */
function detectApi(o) {
    if (!isObj(o)) return null;
    if (o.object === 'chat.completion' || o.object === 'chat.completion.chunk') return CHAT;
    if (o.object === 'response') return RESPONSES;
    if (typeof o.type === 'string' && o.type.startsWith('response.') && isObj(o.response)) return RESPONSES;
    if ((o.type === 'message' && o.role === 'assistant') || ANTHROPIC_STREAM_EVENTS.has(o.type)) return ANTHROPIC;
    if (geminiMarked(o)) return GEMINI;
    return null;
}

// Background mode: no usage yet; the provider bills it when it completes.
const NOT_YET_ANSWERED = new Set(['queued', 'in_progress']);

// ── Body formats ──

/**
 * The data payloads of a text/event-stream body, in order (each event's data
 * lines joined). A line ends in CRLF, CR or LF (WHATWG event-stream rules).
 */
function sseData(text) {
    const out = [];
    let data = null;
    const flush = () => { if (data) { out.push(data.join('\n')); data = null; } };
    for (const line of text.split(/\r\n|\r|\n/)) {
        if (line === '') {
            flush();
        } else if (line.startsWith('data:')) {
            let v = line.slice(5);
            if (v.startsWith(' ')) v = v.slice(1);
            (data = data || []).push(v);
        }
    }
    flush();
    return out;
}

/**
 * The complete objects of a JSON array body, in order. A body cut mid-array
 * (timeout) gives the objects that arrived whole.
 */
function jsonArrayObjects(text) {
    const out = [];
    let i = text.indexOf('[');
    if (i === -1) return out;
    i++;
    const n = text.length;
    while (i < n) {
        while (i < n && (text[i] === ',' || text[i] === ' ' || text[i] === '\n' || text[i] === '\r' || text[i] === '\t')) i++;
        if (i >= n || text[i] !== '{') break;
        const start = i;
        let depth = 0;
        let inString = false;
        let closed = false;
        for (; i < n; i++) {
            const c = text[i];
            if (inString) {
                if (c === '\\') i++;
                else if (c === '"') inString = false;
                continue;
            }
            if (c === '"') inString = true;
            else if (c === '{' || c === '[') depth++;
            else if (c === '}' || c === ']') {
                depth--;
                if (depth === 0) { i++; closed = true; break; }
            }
        }
        if (!closed) break;
        try { out.push(JSON.parse(text.slice(start, i))); } catch { break; }
    }
    return out;
}

/** Reads stream events: the API is the first event that names one. */
function readStream(values, warn) {
    const output = new TextTally();
    let api = null;
    let reader = null;
    for (const v of values) {
        if (!reader) {
            api = detectApi(v);
            if (!api) continue;
            reader = new api.Reader(api, output, warn);
        }
        reader.push(v);
    }
    return reader ? { api, report: reader.report(), output, errored: reader.errored } : null;
}

/** What the body says: { api, report, output (text tally), stream, errored }; null when not an LLM response. */
function readBody(contentType, text, warn) {
    const ct = String(contentType || '').toLowerCase();
    if (ct.includes('text/event-stream')) {
        const values = [];
        for (const d of sseData(text)) {
            if (d === '[DONE]') continue;
            try { values.push(JSON.parse(d)); } catch { /* not JSON: skipped */ }
        }
        const r = readStream(values, warn);
        return r ? { ...r, stream: true } : null;
    }
    if (ct && !ct.includes('json')) return null;
    const trimmed = text.trimStart();
    if (trimmed.startsWith('[')) {
        // Gemini streamGenerateContent without alt=sse: one JSON array of chunks.
        const r = readStream(jsonArrayObjects(trimmed), warn);
        return r && r.api === GEMINI ? { ...r, stream: true } : null;
    }
    let o;
    try { o = JSON.parse(text); } catch { return null; }
    const api = detectApi(o);
    if (!api) return null;
    // Spec section 3, "Not yet answered": nothing, not even an estimate.
    if (api === RESPONSES && NOT_YET_ANSWERED.has(o.status)) return null;
    const output = new TextTally();
    const report = api.fromResponse(o, warn);
    if (!report.final) api.responseText(o, output);
    return { api, report, output, stream: false, errored: false };
}

function headerValue(headers, name) {
    if (typeof headers === 'function') return headers(name);
    if (!isObj(headers)) return undefined;
    for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return v === undefined || v === null ? undefined : String(v);
    return undefined;
}

/** Counts from x-aforo-*-tokens headers; null unless at least one is a whole number. */
function headerCounts(headers) {
    const counts = {};
    let any = false;
    for (const [type, name] of HEADER_COUNTS) {
        const v = String(headerValue(headers, name) || '').trim();
        if (/^[0-9]{1,15}$/.test(v)) { counts[type] = Number(v); any = true; } else { counts[type] = 0; }
    }
    return any ? counts : null;
}

/** The model a request names: its `model` field, else Gemini's REST path (…/models/<model>:generateContent). */
function requestModel(request, path) {
    if (isObj(request) && str(request.model)) return request.model;
    const m = /\/models\/([^/:]+):(?:stream)?[Gg]enerate[Cc]ontent/.exec(String(path || ''));
    if (!m) return undefined;
    try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

/** RFC 4122 version 5 (SHA-1, name-based) UUID. */
function uuidV5(name, namespace = LLM_CORRELATION_NAMESPACE) {
    const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
    const hash = crypto.createHash('sha1').update(Buffer.concat([ns, Buffer.from(name, 'utf8')])).digest();
    hash[6] = (hash[6] & 0x0f) | 0x50;
    hash[8] = (hash[8] & 0x3f) | 0x80;
    const h = hash.subarray(0, 16).toString('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * The record's "llm" object for one upstream answer, or null when it carries
 * no LLM usage (not a 2xx, not one of the four APIs and no count headers,
 * compressed, too large, or every count zero and nothing to estimate).
 *
 * input:
 *   status        the upstream's HTTP status
 *   headers       its response headers (object, any case) or a lookup function
 *   body          Buffer: the whole body, or what arrived before endState
 *   endState      'complete' | 'timeout' | 'error' (cut by the proxy's
 *                 timeout / a network error while reading the body)
 *   request       the request's parsed JSON body (null when not JSON)
 *   path          the request path (Gemini names its model there)
 *   requestId     the API Gateway request id: keys the correlation id when
 *                 the response id may not
 *   responseIdTrusted  true when the upstream is a provider's own host (or
 *                 one the operator listed): only then does the response id
 *                 key the correlation id (spec section 5)
 * options:
 *   warn               logger for a subtraction below zero (once per field pair)
 *   providerFromModel  model -> provider family, used when no header names one
 */
function parseLlmUsage(input, options = {}) {
    const { status, headers, body, endState = 'complete', request = null, path = '', requestId = '' } = input || {};
    const trusted = !!(input && input.responseIdTrusted === true);
    const warn = options.warn;
    const s = Number(status);
    if (!(s >= 200 && s < 300)) return null;

    let read = null;
    const buf = Buffer.isBuffer(body) ? body : (typeof body === 'string' ? Buffer.from(body, 'utf8') : null);
    if (buf && buf.length > 0 && buf.length <= MAX_LLM_BODY_BYTES && !headerValue(headers, 'content-encoding')) {
        read = readBody(headerValue(headers, 'content-type'), buf.toString('utf8'), warn);
    }
    const fromHeaders = headerCounts(headers);
    if (!read && !fromHeaders) return null;

    const report = read ? read.report : { counts: {}, inputReported: true, final: true };
    const counts = fromHeaders || { ...report.counts };
    let estimated;
    if (!fromHeaders && !report.final) {
        // Counts the provider did not send: estimated from text (spec section 4).
        const types = [];
        if (!report.inputReported) {
            const tally = new TextTally();
            if (isObj(request)) read.api.requestText(request, tally);
            counts.INPUT = tally.estimate();
            if (counts.INPUT > 0) types.push('INPUT');
        }
        // Listed only when the estimate beats the partial count the provider
        // sent (spec section 1, tokens_estimated_types).
        const out = read.output.estimate();
        if (out > (counts.OUTPUT || 0)) {
            counts.OUTPUT = out;
            types.push('OUTPUT');
        }
        const reason = endState === 'timeout' ? 'timeout'
            : endState === 'error' || read.errored ? 'error' : 'no_usage';
        estimated = { reason, types };
    }

    const tokens = {};
    for (const t of TOKEN_TYPES) if (counts[t] > 0) tokens[t] = counts[t];
    if (Object.keys(tokens).length === 0) return null;

    const model = cut(str(headerValue(headers, 'x-aforo-model')) || report.model || requestModel(request, path), MAX_MODEL);
    const shapeProvider = read ? read.api.provider : undefined;
    const fromModel = typeof options.providerFromModel === 'function' ? options.providerFromModel(model) : '';
    const provider = cut(str(String(headerValue(headers, 'x-aforo-model-provider') || '').trim()) || str(fromModel) || shapeProvider, MAX_PROVIDER);
    const responseId = report.responseId;
    const out = {};
    if (read) out.api = read.api.name;
    if (provider) out.provider = provider;
    if (model) out.model = model;
    if (responseId) out.responseId = cut(responseId, MAX_RESPONSE_ID);
    // A trusted response id is keyed by the API's provider (openai /
    // anthropic / google), not a header's: the same response metered by an
    // SDK wrapper and a gateway then gets the same id and the ingestor keeps
    // it once. Any other answer is keyed by the API Gateway request id, so
    // two calls to a server that reuses its ids never share one.
    out.responseIdTrusted = trusted;
    if (trusted && responseId && shapeProvider) out.correlationId = uuidV5(`${shapeProvider}:${responseId}`);
    else if (str(String(requestId || ''))) out.correlationId = uuidV5(`aforo-request:${requestId}`);
    else out.correlationId = crypto.randomUUID();
    out.stream = read ? read.stream : false;
    const tier = cut(report.serviceTier, MAX_SERVICE_TIER);
    if (tier) out.serviceTier = tier;
    out.tokens = tokens;
    if (estimated) out.estimated = estimated;
    return out;
}

module.exports = {
    parseLlmUsage,
    responseIdTrusted,
    uuidV5,
    detectApi,
    sseData,
    jsonArrayObjects,
    requestModel,
    codePoints,
    TOKEN_TYPES,
    LLM_CORRELATION_NAMESPACE,
    MAX_LLM_BODY_BYTES,
    TRUSTED_RESPONSE_ID_HOSTS,
};
