-- LLM usage capture for Kong (2.9.0).
--
-- Turns one LLM provider response that passes through Kong into one Aforo
-- compound event with disjoint token counts. The rules are
-- aforo-metering-sdks contract/LLM-USAGE-SPEC.md; the section numbers below
-- refer to it. The test data is a pinned copy of its fixtures
-- (spec/llm-fixtures/).
--
--   handler.lua access      new_reader(): the request body (for the model
--                           and for estimating INPUT), the path
--   handler.lua body_filter start(), feed(): every response chunk is looked
--                           at, never changed or held back. A streamed
--                           (text/event-stream) body is parsed event by
--                           event as it passes; any other body is kept up
--                           to max_bytes (past that only its first and last
--                           64 KiB, which hold the ids and the usage)
--   handler.lua log         finish(), build_event(): after the client has
--                           the response
--
-- Supported APIs (section 2): OpenAI Chat Completions, OpenAI Responses,
-- Anthropic Messages, Google Gemini generateContent / streamGenerateContent
-- (SSE and the JSON-array form). Recognised by the provider's own markers in
-- the response (section 3, "Recognising an LLM answer"), not the path, so a
-- route that rewrites paths, Azure OpenAI and other OpenAI-compatible
-- upstreams are read too; a body without them sends nothing. An upstream
-- that reports its own counts in x-aforo-*-tokens headers (section 9) wins
-- over the body when at least one of them holds a count.
--
-- The correlation id is keyed by the provider's response id only when the
-- upstream is one of the providers' own hosts, or a host the operator listed
-- (section 5); otherwise by Kong's request id.
--
-- Never sent: prompt or completion text. Text is only counted (Unicode code
-- points, for the ceil(chars / 4) estimate of section 4) and dropped.

local cjson = require("cjson.safe")

local unpack = unpack or table.unpack  -- luacheck: ignore 143

local M = {}

M.TOKEN_TYPES = { "INPUT", "OUTPUT", "CACHE_READ", "CACHE_WRITE", "REASONING" }

M.DEFAULT_METRIC_NAMES = {
    INPUT       = "Agent Input Tokens",
    OUTPUT      = "Agent Output Tokens",
    CACHE_READ  = "Agent Cache Read Tokens",
    CACHE_WRITE = "Agent Cache Write Tokens",
    REASONING   = "Agent Reasoning Tokens",
}

M.API_CHAT      = "openai.chat.completions"
M.API_RESPONSES = "openai.responses"
M.API_ANTHROPIC = "anthropic.messages"
M.API_GEMINI    = "gemini.generateContent"

local API_PROVIDER = {
    [M.API_CHAT]      = "openai",
    [M.API_RESPONSES] = "openai",
    [M.API_ANTHROPIC] = "anthropic",
    [M.API_GEMINI]    = "google",
}

-- Section 5: correlationId = UUID v5 of "<provider>:<responseId>" in this
-- namespace.
M.NAMESPACE = "c8a3a2f4-4b8e-5d39-9a6b-0f6a3c1e7d52"

-- Section 9: the upstream's own counts, already disjoint.
M.COUNT_HEADERS = {
    INPUT       = "x-aforo-input-tokens",
    OUTPUT      = "x-aforo-output-tokens",
    CACHE_READ  = "x-aforo-cache-read-tokens",
    CACHE_WRITE = "x-aforo-cache-write-tokens",
    REASONING   = "x-aforo-reasoning-tokens",
}
M.MODEL_HEADER    = "x-aforo-model"
M.PROVIDER_HEADER = "x-aforo-model-provider"

-- Lengths (section 1 and the metadata table), in characters.
local MODEL_MAX, PROVIDER_MAX, RESPONSE_ID_MAX = 128, 64, 128

-- The ingestor stores a quantity as @Digits(integer = 14): a count at or
-- above 1e14 can only be refused, so it reads as 0 like any other unusable
-- value.
local MAX_COUNT = 1e14

-- What is kept of a body (or one SSE event) larger than max_bytes: its first
-- and last 64 KiB. The ids and the model are at the start of every format,
-- the usage at the end.
local SALVAGE_BYTES = 65536

M.DEFAULT_MAX_BYTES = 1048576

local null = cjson.null

-- ── Counts (section 2) ──────────────────────────────────────

local function tbl(v)
    return type(v) == "table" and v or nil
end

local function str(v)
    return type(v) == "string" and v ~= "" and v or nil
end

-- A non-negative whole count; 0 for anything else (missing, null, not a
-- number, negative, NaN, infinite). A fraction is rounded down. A numeric
-- string counts, as in the Node wrapper.
local function count(v)
    local n
    if type(v) == "number" then
        n = v
    elseif type(v) == "string" then
        n = tonumber((v:match("^%s*(.-)%s*$")))
    end
    if type(n) ~= "number" or n ~= n or n <= 0 or n >= MAX_COUNT then return 0 end
    return math.floor(n)
end
M.count = count

local function reported(v)
    if type(v) == "number" then return v == v end
    return type(v) == "string" and tonumber((v:match("^%s*(.-)%s*$"))) ~= nil
end

-- A header count (section 9): a non-negative integer, else nil.
local function header_number(v)
    if type(v) == "table" then v = v[1] end
    if type(v) ~= "string" then return nil end
    local digits = v:match("^%s*(%d+)%s*$")
    local n = digits and tonumber(digits)
    if not n or n >= MAX_COUNT then return nil end
    return n
end

-- A header count (section 9): a non-negative integer, else 0.
function M.header_count(v)
    return header_number(v) or 0
end

-- The count headers (raw values by token type) when at least one of them
-- holds a valid count, else nil: then the body is read. A header that says
-- "n/a" or "-1" does not hide the body's counts.
function M.usable_header_counts(raw)
    if type(raw) ~= "table" then return nil end
    for _, t in ipairs(M.TOKEN_TYPES) do
        if header_number(raw[t]) then return raw end
    end
    return nil
end

-- ── Trusted response ids (section 5) ────────────────────────
-- The providers' own hosts. An OpenAI-compatible server may reuse response
-- ids (old Ollama: chatcmpl-0..998), and keyed by such an id a later call
-- would be dropped by the ingestor as a duplicate.
M.TRUSTED_RESPONSE_ID_HOSTS = {
    "api.openai.com", "*.openai.azure.com", "*.cognitiveservices.azure.com", "api.anthropic.com",
    "generativelanguage.googleapis.com", "aiplatform.googleapis.com", "*-aiplatform.googleapis.com",
}

local function host_name(v)
    if type(v) ~= "string" then return nil end
    v = string.lower(v:match("^%s*(.-)%s*$"))
    v = v:gsub("%.$", "")
    return v ~= "" and v or nil
end

-- An exact host, or "*" followed by a suffix: any host that ends with the
-- suffix and is longer than it ("*.openai.azure.com" matches one or more
-- labels before ".openai.azure.com"). Case-insensitive. "*" alone matches
-- nothing.
local function host_matches(host, entry)
    entry = host_name(entry)
    if not entry then return false end
    if string.sub(entry, 1, 1) == "*" then
        local suffix = string.sub(entry, 2)
        return suffix ~= "" and #host > #suffix and string.sub(host, -#suffix) == suffix
    end
    return host == entry
end

-- Is a response id from this upstream host trusted? extra: the operator's
-- own list (llm_trusted_response_id_hosts).
function M.response_id_trusted(host, extra)
    host = host_name(host)
    if not host then return false end
    for _, entry in ipairs(M.TRUSTED_RESPONSE_ID_HOSTS) do
        if host_matches(host, entry) then return true end
    end
    if type(extra) == "table" then
        for _, entry in ipairs(extra) do
            if host_matches(host, entry) then return true end
        end
    end
    return false
end

-- total minus its parts, floored at 0. Below zero means a provider bug or a
-- format change: logged once per field (per worker), never raised.
local warned_subtractions = {}
local function minus(total, parts, label, warn)
    if parts > total then
        if not warned_subtractions[label] then
            warned_subtractions[label] = true
            if warn then
                warn("LLM usage: " .. label .. " is larger than its total; counted 0 for the remainder")
            end
        end
        return 0
    end
    return total - parts
end

-- Reads camelCase or snake_case (Gemini REST vs the Python SDK).
local function field(obj, camel, snake)
    local v = obj[camel]
    if v == nil or v == null then v = obj[snake] end
    return v
end

-- Each mapping returns the disjoint counts and whether the input-side count
-- was reported.
local MAPPERS = {}

MAPPERS[M.API_CHAT] = function(u, warn)
    local pd = tbl(u.prompt_tokens_details) or {}
    local cd = tbl(u.completion_tokens_details) or {}
    local cached, cache_write = count(pd.cached_tokens), count(pd.cache_write_tokens)
    local reasoning = count(cd.reasoning_tokens)
    return {
        INPUT       = minus(count(u.prompt_tokens), cached + cache_write,
                            "openai.chat.completions prompt_tokens_details", warn),
        OUTPUT      = minus(count(u.completion_tokens), reasoning,
                            "openai.chat.completions completion_tokens_details.reasoning_tokens", warn),
        CACHE_READ  = cached,
        CACHE_WRITE = cache_write,
        REASONING   = reasoning,
    }, reported(u.prompt_tokens)
end

MAPPERS[M.API_RESPONSES] = function(u, warn)
    local id = tbl(u.input_tokens_details) or {}
    local od = tbl(u.output_tokens_details) or {}
    local cached, cache_write = count(id.cached_tokens), count(id.cache_write_tokens)
    local reasoning = count(od.reasoning_tokens)
    return {
        INPUT       = minus(count(u.input_tokens), cached + cache_write,
                            "openai.responses input_tokens_details", warn),
        OUTPUT      = minus(count(u.output_tokens), reasoning,
                            "openai.responses output_tokens_details.reasoning_tokens", warn),
        CACHE_READ  = cached,
        CACHE_WRITE = cache_write,
        REASONING   = reasoning,
    }, reported(u.input_tokens)
end

-- input_tokens already excludes cache reads and writes; output_tokens
-- includes thinking (when the API reports it separately).
MAPPERS[M.API_ANTHROPIC] = function(u, warn)
    local od = tbl(u.output_tokens_details) or {}
    local thinking = count(od.thinking_tokens)
    return {
        INPUT       = count(u.input_tokens),
        OUTPUT      = minus(count(u.output_tokens), thinking,
                            "anthropic.messages output_tokens_details.thinking_tokens", warn),
        CACHE_READ  = count(u.cache_read_input_tokens),
        CACHE_WRITE = count(u.cache_creation_input_tokens),
        REASONING   = thinking,
    }, reported(u.input_tokens)
end

-- promptTokenCount includes the cached tokens; tool-use prompt, candidates
-- and thoughts are separate.
MAPPERS[M.API_GEMINI] = function(u, warn)
    local cached = count(field(u, "cachedContentTokenCount", "cached_content_token_count"))
    local prompt = field(u, "promptTokenCount", "prompt_token_count")
    return {
        INPUT       = minus(count(prompt), cached, "gemini.generateContent cachedContentTokenCount", warn)
                      + count(field(u, "toolUsePromptTokenCount", "tool_use_prompt_token_count")),
        OUTPUT      = count(field(u, "candidatesTokenCount", "candidates_token_count")),
        CACHE_READ  = cached,
        CACHE_WRITE = 0,
        REASONING   = count(field(u, "thoughtsTokenCount", "thoughts_token_count")),
    }, reported(prompt)
end

-- ── Text (section 4) ────────────────────────────────────────

-- Unicode code points in a UTF-8 string: every byte that is not a
-- continuation byte.
local function code_points(s)
    local _, n = string.gsub(s, "[^\128-\191]", "")
    return n
end
M.code_points = code_points

function M.estimate(chars)
    if type(chars) ~= "number" or chars <= 0 then return 0 end
    return math.ceil(chars / 4)
end

-- Every string in a content value: a string, an array of parts, or a part
-- ({type="text"|"input_text", text}, Gemini {text}), nested content / parts.
local function content_chars(v, depth)
    depth = depth or 0
    if depth > 6 or v == nil or v == null then return 0 end
    if type(v) == "string" then return code_points(v) end
    if type(v) ~= "table" then return 0 end
    local n = 0
    if v[1] ~= nil then
        for _, part in ipairs(v) do n = n + content_chars(part, depth + 1) end
        return n
    end
    if type(v.text) == "string" then n = n + code_points(v.text) end
    if v.content ~= nil then n = n + content_chars(v.content, depth + 1) end
    if v.parts ~= nil then n = n + content_chars(v.parts, depth + 1) end
    return n
end

-- The request's text: messages / input / contents, plus system /
-- instructions / systemInstruction.
local function request_chars(req)
    local n = 0
    for _, key in ipairs({ "messages", "input", "contents", "system", "instructions",
                           "systemInstruction", "system_instruction" }) do
        n = n + content_chars(req[key])
    end
    return n
end
M.request_chars = request_chars

local function add_text(r, v)
    if type(v) == "string" and v ~= "" then r.out_chars = r.out_chars + code_points(v) end
end

-- Tool-call arguments that arrive as an object (Anthropic tool_use input,
-- Gemini functionCall args): counted as their JSON text.
local function add_json_text(r, v)
    if type(v) == "table" then add_text(r, cjson.encode(v)) end
end

-- ── Reader state ────────────────────────────────────────────

-- opts: path (request path), request_body (raw request body or nil),
-- max_bytes, started_at, warn (function(msg), for the once-per-field log).
function M.new_reader(opts)
    opts = opts or {}
    return {
        path         = type(opts.path) == "string" and opts.path or "",
        request_body = type(opts.request_body) == "string" and opts.request_body or nil,
        max_bytes    = tonumber(opts.max_bytes) or M.DEFAULT_MAX_BYTES,
        started_at   = opts.started_at,
        warn         = opts.warn,
        mode         = nil,      -- "sse" | "body" | "unreadable" | "failed"
        unreadable   = nil,      -- why: "encoded" | "not_json"
        stream       = false,
        eof          = false,
        last_chunk_at = nil,
        api          = nil,
        model        = nil,
        response_id  = nil,
        service_tier = nil,
        usage        = nil,      -- the provider's usage object (merged for Anthropic)
        final        = false,    -- the final usage report arrived
        error_seen   = false,
        out_chars    = 0,
    }
end

local function set_api(r, api)
    if r.api == nil then r.api = api end
    return r.api == api
end

-- The first id and model seen are kept (Gemini: the first responseId is the
-- id of the whole call); the service tier is the latest reported.
local function take(r, id, model, tier)
    if r.response_id == nil then r.response_id = str(id) end
    if r.model == nil then r.model = str(model) end
    if str(tier) then r.service_tier = tier end
end

-- Merge src into dst, nested tables included; a later value wins and a null
-- never replaces a value.
local function merge(dst, src)
    for k, v in pairs(src) do
        if v ~= null then
            if type(v) == "table" and type(dst[k]) == "table" then
                merge(dst[k], v)
            elseif type(v) == "table" then
                local copy = {}
                merge(copy, v)
                dst[k] = copy
            else
                dst[k] = v
            end
        end
    end
end

-- ── Provider objects ────────────────────────────────────────

local function chat(r, obj)
    if not set_api(r, M.API_CHAT) then return end
    take(r, obj.id, obj.model, obj.service_tier)
    local usage = tbl(obj.usage)
    if usage then r.usage, r.final = usage, true end
    for _, choice in ipairs(tbl(obj.choices) or {}) do
        -- delta in a stream chunk, message in a whole response
        local m = tbl(choice) and (tbl(choice.delta) or tbl(choice.message))
        if m then
            add_text(r, m.content)
            add_text(r, m.refusal)
            for _, call in ipairs(tbl(m.tool_calls) or {}) do
                local fn = tbl(call) and tbl(call["function"])
                if fn then add_text(r, fn.arguments) end
            end
        end
    end
end

local function responses_output_text(r, output)
    for _, item in ipairs(tbl(output) or {}) do
        if tbl(item) then
            if item.type == "function_call" then add_text(r, item.arguments) end
            for _, part in ipairs(tbl(item.content) or {}) do
                if tbl(part) then
                    add_text(r, part.text)
                    add_text(r, part.refusal)
                end
            end
        end
    end
end

-- A whole Responses object: a non-streamed body, or the one inside a stream
-- event.
local function responses_object(r, resp, final_event)
    take(r, resp.id, resp.model, resp.service_tier)
    local usage = tbl(resp.usage)
    if usage and final_event then r.usage, r.final = usage, true end
    return usage
end

local RESPONSES_FINAL = {
    ["response.completed"] = true, ["response.incomplete"] = true, ["response.failed"] = true,
}
local RESPONSES_DELTA = {
    ["response.output_text.delta"] = true, ["response.refusal.delta"] = true,
    ["response.function_call_arguments.delta"] = true,
}

local function responses_event(r, obj, t)
    if not set_api(r, M.API_RESPONSES) then return end
    local resp = tbl(obj.response)
    if resp then
        local usage = responses_object(r, resp, RESPONSES_FINAL[t])
        if t == "response.failed" and not usage then r.error_seen = true end
    end
    if RESPONSES_DELTA[t] then add_text(r, obj.delta) end
end

-- Background mode (section 3, "Not yet answered"): a queued or in-progress
-- response has no usage yet; the provider bills it when it completes. It
-- sends nothing, not even an estimate.
local NOT_YET_ANSWERED = { queued = true, in_progress = true }

local function responses_body(r, obj)
    if NOT_YET_ANSWERED[obj.status] then return end
    if not set_api(r, M.API_RESPONSES) then return end
    if not responses_object(r, obj, true) then
        responses_output_text(r, obj.output)
    end
end

local function anthropic_usage(r, usage, final)
    if not usage then return end
    if r.usage == nil then r.usage = {} end
    merge(r.usage, usage)
    if str(usage.service_tier) then r.service_tier = usage.service_tier end
    if final and usage.output_tokens ~= nil and usage.output_tokens ~= null then r.final = true end
end

-- Thinking is text the model generated and output_tokens counts it, so it
-- is estimated as OUTPUT (section 4).
local function anthropic_content(r, blocks)
    for _, b in ipairs(tbl(blocks) or {}) do
        if tbl(b) then
            if b.type == "text" then add_text(r, b.text) end
            if b.type == "thinking" then add_text(r, b.thinking) end
            if b.type == "tool_use" then add_json_text(r, b.input) end
        end
    end
end

local function anthropic_body(r, obj)
    if not set_api(r, M.API_ANTHROPIC) then return end
    take(r, obj.id, obj.model)
    anthropic_usage(r, tbl(obj.usage), true)
    if not r.final then anthropic_content(r, obj.content) end
end

-- The stream events that mark an Anthropic answer (section 3). ping is a
-- keep-alive and names no API.
local ANTHROPIC_EVENTS = {
    message_start = true, message_delta = true, message_stop = true,
    content_block_start = true, content_block_delta = true, content_block_stop = true,
}

local function anthropic_event(r, obj, t)
    if not set_api(r, M.API_ANTHROPIC) then return end
    if t == "message_start" then
        local m = tbl(obj.message)
        if m then
            take(r, m.id, m.model)
            -- input and cache counts, and a small running output count
            anthropic_usage(r, tbl(m.usage), false)
        end
    elseif t == "message_delta" then
        -- the cumulative output_tokens (and thinking_tokens): final
        anthropic_usage(r, tbl(obj.usage), true)
    elseif t == "content_block_delta" then
        local d = tbl(obj.delta)
        if d then
            if d.type == "text_delta" then add_text(r, d.text) end
            if d.type == "thinking_delta" then add_text(r, d.thinking) end
            if d.type == "input_json_delta" then add_text(r, d.partial_json) end
        end
    end
end

local function gemini(r, obj)
    if not set_api(r, M.API_GEMINI) then return end
    take(r, field(obj, "responseId", "response_id"), field(obj, "modelVersion", "model_version"))
    -- a running total for the response: the latest wins, not summed
    local usage = tbl(field(obj, "usageMetadata", "usage_metadata"))
    if usage then r.usage = usage end
    for _, cand in ipairs(tbl(obj.candidates) or {}) do
        local content = tbl(cand) and tbl(cand.content)
        for _, part in ipairs(content and tbl(content.parts) or {}) do
            -- thought parts are REASONING, never estimated
            if tbl(part) and part.thought ~= true then
                add_text(r, part.text)
                local call = tbl(field(part, "functionCall", "function_call"))
                if call then add_json_text(r, call.args) end
            end
        end
    end
end

-- Gemini's markers (section 3): usageMetadata, or a candidates entry with
-- content.parts. A "candidates" list of anything else (a people search, a
-- ranking API) is not a Gemini answer.
local function gemini_marked(obj)
    if tbl(field(obj, "usageMetadata", "usage_metadata")) then return true end
    for _, cand in ipairs(tbl(obj.candidates) or {}) do
        local content = tbl(cand) and tbl(cand.content)
        if content and tbl(content.parts) then return true end
    end
    return false
end

-- One decoded JSON value from the response: a whole body, one SSE event, or
-- (Gemini's JSON-array streaming) an array of chunks. Read only when it
-- carries its provider's markers (section 3, "Recognising an LLM answer"):
-- anything else on the route is not an LLM answer and is not estimated.
local function process(r, obj)
    if type(obj) ~= "table" then return end
    if obj[1] ~= nil then
        r.stream = true
        for _, o in ipairs(obj) do process(r, o) end
        return
    end
    local o, t = obj.object, obj.type
    if o == "chat.completion" or o == "chat.completion.chunk" then return chat(r, obj) end
    if o == "response" then return responses_body(r, obj) end
    if type(t) == "string" then
        if string.sub(t, 1, 9) == "response." then return responses_event(r, obj, t) end
        -- A ticketing or chat API's {"type":"message"} is not Anthropic's.
        if t == "message" then
            if obj.role == "assistant" then anthropic_body(r, obj) end
            return
        end
        if ANTHROPIC_EVENTS[t] then return anthropic_event(r, obj, t) end
        if t == "error" then r.error_seen = true; return end
    end
    if gemini_marked(obj) then return gemini(r, obj) end
    if obj.error ~= nil and obj.error ~= null then r.error_seen = true end
end
M._process = process

-- ── Oversized JSON ──────────────────────────────────────────
-- A body or SSE event past max_bytes is not decoded. Its first and last
-- 64 KiB are, as far as metering needs: the type, ids and model from the
-- head, the usage object and service tier from the tail. Keys are matched
-- only as JSON keys ("key":); inside a JSON string a quote is escaped, so
-- text cannot fake one.

local function first_string(s, key)
    return s:match('"' .. key .. '"%s*:%s*"([^"\\]*)"')
end

local function last_string(s, key)
    local found
    for v in s:gmatch('"' .. key .. '"%s*:%s*"([^"\\]*)"') do found = v end
    return found
end

-- The JSON object starting at s[i] ("{"), honouring strings and escapes.
local function object_at(s, i)
    local depth, in_str, esc = 0, false, false
    for j = i, #s do
        local c = string.byte(s, j)
        if in_str then
            if esc then esc = false
            elseif c == 92 then esc = true          -- \
            elseif c == 34 then in_str = false end  -- "
        elseif c == 34 then
            in_str = true
        elseif c == 123 then
            depth = depth + 1                       -- {
        elseif c == 125 then                        -- }
            depth = depth - 1
            if depth == 0 then return string.sub(s, i, j) end
        end
    end
    return nil
end

local function last_object(s, key)
    local pos, found = 1, nil
    local pat = '"' .. key .. '"%s*:%s*()%{'
    while true do
        local start = s:match(pat, pos)
        if not start then break end
        found = start
        pos = start + 1
    end
    if not found then return nil end
    local text = object_at(s, found)
    return text and tbl(cjson.decode(text))
end

-- Identity is looked for in the head first, usage in the tail first; each
-- falls back to the other end for an upstream that orders its keys
-- differently.
local function head_string(head, tail, key)
    return first_string(head, key) or last_string(tail, key)
end

local function tail_string(head, tail, key)
    return last_string(tail, key) or first_string(head, key)
end

local function tail_object(head, tail, key)
    return last_object(tail, key) or last_object(head, key)
end

local function salvage(head, tail)
    local gemini_usage = tail_object(head, tail, "usageMetadata") or tail_object(head, tail, "usage_metadata")
    local model_version = tail_string(head, tail, "modelVersion") or tail_string(head, tail, "model_version")
    if gemini_usage or model_version then
        -- The candidates' text is not kept; a "parts" key in the head still
        -- says they had content (the marker of section 3).
        local parts = string.find(head, '"parts"%s*:%s*%[') ~= nil
        return {
            usageMetadata = gemini_usage,
            modelVersion  = model_version,
            responseId    = tail_string(head, tail, "responseId") or tail_string(head, tail, "response_id"),
            candidates    = parts and { { content = { parts = {} } } } or {},
        }
    end
    local usage = tail_object(head, tail, "usage")
    -- A nested "type" (a content block's) can come before the top-level
    -- one: take the first candidate that is a top-level value.
    local function top_level(key, known)
        local first, last = first_string(head, key), last_string(tail, key)
        if first and known(first) then return first end
        if last and known(last) then return last end
        return nil
    end
    local o = top_level("object", function(v)
        return v == "chat.completion" or v == "chat.completion.chunk" or v == "response"
    end)
    local t = top_level("type", function(v)
        return v == "message" or v == "message_start" or string.sub(v, 1, 9) == "response."
    end)
    local id, model = head_string(head, tail, "id"), head_string(head, tail, "model")
    local tier = tail_string(head, tail, "service_tier")
    -- A Responses stream event first: its inner response also says
    -- "object":"response".
    if t and string.sub(t, 1, 9) == "response." then
        return { type = t, response = { id = id, model = model, service_tier = tier, usage = usage } }
    end
    if o == "chat.completion" or o == "chat.completion.chunk" or o == "response" then
        return { object = o, id = id, model = model, service_tier = tier, usage = usage }
    end
    if t == "message" then
        return { type = t, role = head_string(head, tail, "role"), id = id, model = model, usage = usage }
    end
    if t == "message_start" then
        return { type = t, message = { id = id, model = model, usage = usage } }
    end
    return nil
end
M._salvage = salvage

-- ── Collecting text up to a limit ───────────────────────────

local function collector(max)
    return { parts = {}, size = 0, max = max }
end

local function collect(c, s)
    if s == nil or s == "" then return end
    c.size = c.size + #s
    if c.head then
        c.tail = string.sub(c.tail .. s, -SALVAGE_BYTES)
        return
    end
    c.parts[#c.parts + 1] = s
    if c.size > c.max then
        local all = table.concat(c.parts)
        c.head, c.tail, c.parts = string.sub(all, 1, SALVAGE_BYTES), string.sub(all, -SALVAGE_BYTES), nil
    end
end

-- The collected JSON as a decoded value.
local function decode_collected(c)
    if c.head then return salvage(c.head, c.tail) end
    local s = table.concat(c.parts)
    local v = cjson.decode(s)
    if v ~= nil then return v end
    -- Not JSON as a whole (a truncated body): keep what the head and tail
    -- still say.
    return salvage(s, s)
end

-- ── Server-sent events ──────────────────────────────────────

-- The event's data is complete: decode it (or what is left of an oversized
-- one) and read it. The event name is not needed: every payload carries its
-- type.
local function sse_dispatch(r)
    local s = r.sse
    local data = s.data
    s.data, s.data_lines = nil, 0
    if not data then return end
    if data.head then
        process(r, salvage(data.head, data.tail))
        return
    end
    local text = table.concat(data.parts)
    if text == "" or text == "[DONE]" then return end
    process(r, cjson.decode(text))
end

-- One complete line (the collector holding it). Only "data" lines matter.
local function sse_line(r, line)
    local s = r.sse
    local whole = not line.head and table.concat(line.parts) or nil
    if whole == "" then return sse_dispatch(r) end
    local first = whole or line.head
    if string.sub(first, 1, 5) ~= "data:" and first ~= "data" then return end
    local value = string.sub(first, 6)
    if string.sub(value, 1, 1) == " " then value = string.sub(value, 2) end
    s.data = s.data or collector(r.max_bytes)
    -- several data lines are joined with "\n" (WHATWG event-stream rules)
    if s.data_lines > 0 then collect(s.data, "\n") end
    s.data_lines = s.data_lines + 1
    if whole then
        collect(s.data, value)
    else
        -- A line too long to keep: the data keeps only its head and tail.
        if not s.data.head then
            local before = table.concat(s.data.parts)
            s.data.head = string.sub(before .. value, 1, SALVAGE_BYTES)
            s.data.parts = nil
        end
        s.data.tail = line.tail
        s.data.size = s.data.size + line.size
    end
end

local function sse_feed(r, chunk)
    local s = r.sse
    local pos, n = 1, #chunk
    -- A "\r" ended the last chunk: a "\n" starting this one belongs to it.
    if s.cr then
        s.cr = false
        if string.byte(chunk, 1) == 10 then pos = 2 end
    end
    while pos <= n do
        local i = string.find(chunk, "[\r\n]", pos)
        if not i then
            collect(s.line, string.sub(chunk, pos))
            return
        end
        collect(s.line, string.sub(chunk, pos, i - 1))
        local line = s.line
        s.line = collector(r.max_bytes)
        sse_line(r, line)
        if string.byte(chunk, i) == 13 then
            if i == n then
                s.cr = true
            elseif string.byte(chunk, i + 1) == 10 then
                i = i + 1
            end
        end
        pos = i + 1
    end
end

-- ── Body filter ─────────────────────────────────────────────

-- First call, with the response headers: how to read the body.
function M.start(r, content_type, content_encoding)
    if r.mode then return end
    if type(content_type) == "table" then content_type = content_type[1] end
    if type(content_encoding) == "table" then content_encoding = content_encoding[1] end
    if type(content_encoding) == "string" and content_encoding ~= ""
       and string.lower(content_encoding) ~= "identity" then
        r.mode, r.unreadable = "unreadable", "encoded"
        return
    end
    local ct = type(content_type) == "string" and string.lower(content_type) or nil
    if ct and string.find(ct, "text/event-stream", 1, true) then
        r.mode, r.stream = "sse", true
        r.sse = { line = collector(r.max_bytes), data_lines = 0 }
    elseif ct and ct ~= "" and not string.find(ct, "json", 1, true) then
        -- not JSON (an image, an HTML error page): not kept at all
        r.mode, r.unreadable = "unreadable", "not_json"
    else
        r.mode = "body"
        r.body = collector(r.max_bytes)
        -- Gemini's streamGenerateContent without ?alt=sse: one JSON array
        if string.find(r.path, ":streamGenerateContent", 1, true) then r.stream = true end
    end
end

-- Every chunk, as it passes. Never changes it.
function M.feed(r, chunk, eof, now)
    if type(chunk) == "string" and chunk ~= "" then
        r.last_chunk_at = now or r.last_chunk_at
        if r.mode == "sse" then
            sse_feed(r, chunk)
        elseif r.mode == "body" then
            collect(r.body, chunk)
        end
    end
    if eof then r.eof = true end
end

-- Reading failed (an error in this module): nothing read from the body is
-- trusted, and the rest of it is not read. Headers can still meter it.
function M.fail(r)
    r.mode, r.sse, r.body = "failed", nil, nil
    r.api, r.usage, r.final = nil, nil, false
end

-- ── Log phase ───────────────────────────────────────────────

local function api_from_path(path)
    if string.find(path, ":generateContent", 1, true) or string.find(path, ":streamGenerateContent", 1, true) then
        return M.API_GEMINI
    end
    if string.find(path, "/chat/completions", 1, true) then return M.API_CHAT end
    if string.find(path, "/responses", 1, true) then return M.API_RESPONSES end
    if string.find(path, "/messages", 1, true) then return M.API_ANTHROPIC end
    return nil
end
M.api_from_path = api_from_path

-- The request JSON, decoded once and only when needed.
local function request_json(r)
    if r.request_decoded == nil then
        r.request_decoded = r.request_body and tbl(cjson.decode(r.request_body)) or false
    end
    return r.request_decoded or nil
end

-- Did the upstream go silent for the service's read timeout? Then Kong cut
-- it (reason "timeout"); otherwise a stream that never ended was stopped by
-- the client ("aborted").
function M.timed_out(r, now, read_timeout_ms)
    local last = r.last_chunk_at or r.started_at
    if r.eof or not last or not now or type(read_timeout_ms) ~= "number" or read_timeout_ms <= 0 then
        return false
    end
    local margin = math.min(1000, read_timeout_ms * 0.1)
    return (now - last) * 1000 >= read_timeout_ms - margin
end

-- Everything the event needs, or nil when there is nothing to bill.
-- ctx: status (HTTP status sent), header_counts (raw header values by token
-- type, or nil when no count header was present; used only when one of
-- them holds a count), header_model, header_provider, timed_out.
function M.finish(r, ctx)
    ctx = ctx or {}
    if r.finished then return nil end
    r.finished = true

    if r.mode == "body" and r.body and r.body.size > 0 then
        process(r, decode_collected(r.body))
        r.body = nil
    elseif r.mode == "sse" then
        local s = r.sse
        -- At the end of the stream, a last line without its newline is
        -- whole; in a cut stream it is a fragment and is left alone.
        if r.eof and s.line.size > 0 then
            local line = s.line
            s.line = collector(r.max_bytes)
            sse_line(r, line)
        end
        -- data lines read in full whose blank line never came
        sse_dispatch(r)
    end

    -- Section 9: the headers win only when at least one holds a count.
    local header_counts = M.usable_header_counts(ctx.header_counts)
    local api = r.api or api_from_path(r.path)
    -- Not an LLM response (or one that could not be read), and no headers.
    if not r.api and not header_counts then return nil end

    local counts, reason, estimated_types = {}, nil, nil
    if header_counts then
        for _, t in ipairs(M.TOKEN_TYPES) do counts[t] = M.header_count(header_counts[t]) end
    else
        local has_input = false
        if r.usage then
            counts, has_input = MAPPERS[r.api](r.usage, r.warn)
        else
            for _, t in ipairs(M.TOKEN_TYPES) do counts[t] = 0 end
        end
        -- Gemini reports a running total in every chunk: it is final only
        -- when the response ended.
        local final = r.final or (r.api == M.API_GEMINI and r.usage ~= nil and r.eof)
        local status = tonumber(ctx.status)
        local ok_status = status and status >= 200 and status < 300
        -- Estimation (sections 3 and 4): only for a 2xx the provider served,
        -- and only for the types it did not report.
        if ok_status and (not has_input or not final) then
            if not r.eof then
                reason = r.error_seen and "error" or (ctx.timed_out and "timeout" or "aborted")
            elseif r.error_seen then
                reason = "error"
            elseif r.usage == nil then
                reason = "no_usage"
            else
                -- the response ended without its final usage report
                reason = "error"
            end
            estimated_types = {}
            if not has_input then
                local req = request_json(r)
                local n = req and M.estimate(request_chars(req)) or 0
                counts.INPUT = n
                if n > 0 then estimated_types[#estimated_types + 1] = "INPUT" end
            end
            if not final then
                -- Listed only when the estimate beats the partial count the
                -- provider sent (spec section 1, tokens_estimated_types).
                local n = M.estimate(r.out_chars)
                if n > (counts.OUTPUT or 0) then
                    counts.OUTPUT = n
                    estimated_types[#estimated_types + 1] = "OUTPUT"
                end
            end
        end
    end

    local any = false
    for _, t in ipairs(M.TOKEN_TYPES) do
        if (counts[t] or 0) > 0 then any = true end
    end
    if not any then return nil end

    -- The model the upstream named, else the one the response reports, else
    -- the request's (Gemini: in the path).
    local model = str(ctx.header_model) or r.model
    if not model then
        local req = request_json(r)
        model = req and str(req.model)
    end
    if not model and api == M.API_GEMINI then
        model = r.path:match("/models/([^/:]+):")
    end

    local api_provider = API_PROVIDER[api]
    return {
        api            = api,
        provider       = str(ctx.header_provider) or api_provider,
        -- the canonical provider, so the gateway and an SDK wrapper metering
        -- the same response produce the same correlation id
        id_provider    = api_provider or str(ctx.header_provider),
        model          = model,
        response_id    = r.response_id,
        service_tier   = r.service_tier,
        stream         = r.stream,
        counts         = counts,
        estimated_reason = reason,
        estimated_types  = estimated_types,
    }
end

-- ── The event (sections 1 and 5) ────────────────────────────

local function uuid_bytes(u)
    return (u:gsub("-", ""):gsub("%x%x", function(h) return string.char(tonumber(h, 16)) end))
end
local NAMESPACE_BYTES = uuid_bytes(M.NAMESPACE)

-- UUID version 5 (RFC 9562) of name in the spec's namespace. sha1_bin is
-- ngx.sha1_bin under Kong.
function M.uuid_v5(name, sha1_bin)
    local h = sha1_bin(NAMESPACE_BYTES .. name)
    local b = { string.byte(h, 1, 16) }
    b[7] = b[7] % 16 + 0x50          -- version 5
    b[9] = b[9] % 64 + 0x80          -- RFC 4122 variant
    local hex = string.format(string.rep("%02x", 16), unpack(b))
    return hex:sub(1, 8) .. "-" .. hex:sub(9, 12) .. "-" .. hex:sub(13, 16) .. "-"
        .. hex:sub(17, 20) .. "-" .. hex:sub(21, 32)
end

-- A string cut to max characters (UTF-16 units, as the ingestor counts) at
-- a character boundary. The handler passes its own cutter, which also
-- escapes control characters and malformed bytes.
local function default_cut(v, max)
    if type(v) ~= "string" or v == "" then return nil end
    local out, units, i, n = {}, 0, 1, #v
    while i <= n do
        local c = string.byte(v, i)
        local len = c < 0x80 and 1 or c >= 0xF0 and 4 or c >= 0xE0 and 3 or c >= 0xC0 and 2 or 1
        local u = len == 4 and 2 or 1
        if units + u > max then break end
        out[#out + 1] = string.sub(v, i, i + len - 1)
        units, i = units + u, i + len
    end
    return table.concat(out)
end

-- result: from finish(). opts: customer_id, occurred_at, metric_names
-- (by token type), product_type, session_id, trace_id, request_id (Kong's),
-- upstream_host (the service's host), trusted_hosts (the operator's extra
-- list), sha1_bin, uuid4 (random UUID v4), cut (function(v, max)).
function M.build_event(result, opts)
    local cut = opts.cut or default_cut
    local names = opts.metric_names or {}
    local measurements = {}
    for _, t in ipairs(M.TOKEN_TYPES) do
        local n = result.counts[t] or 0
        if n > 0 then
            measurements[#measurements + 1] = {
                metricName = names[t] or M.DEFAULT_METRIC_NAMES[t],
                quantity   = n,
                unit       = "tokens",
                tokenType  = t,
            }
        end
    end
    if #measurements == 0 then return nil end

    local correlation
    if result.response_id and result.id_provider and opts.sha1_bin
       and M.response_id_trusted(opts.upstream_host, opts.trusted_hosts) then
        correlation = M.uuid_v5(result.id_provider .. ":" .. result.response_id, opts.sha1_bin)
    elseif opts.request_id and opts.sha1_bin then
        -- No response id, or one from a host whose ids are not trusted
        -- (section 5): derived from Kong's request id, so the same request
        -- always gives the same id (Engineering Protocol rule 21) and two
        -- calls never share one.
        correlation = M.uuid_v5("aforo-request:" .. opts.request_id, opts.sha1_bin)
    else
        correlation = opts.uuid4()
    end

    local metadata = {
        llm_api      = result.api,
        response_id  = cut(result.response_id, RESPONSE_ID_MAX),
        stream       = result.stream == true,
        service_tier = cut(result.service_tier, 64),
        agent_id     = cut(opts.agent_id, 64),
        session_id   = cut(opts.session_id, 64),
        trace_id     = cut(opts.trace_id, 128),
    }
    if result.estimated_reason then
        metadata.tokens_estimated        = true
        metadata.tokens_estimated_reason = result.estimated_reason
        if result.estimated_types and #result.estimated_types > 0 then
            metadata.tokens_estimated_types = table.concat(result.estimated_types, ",")
        end
    end

    return {
        correlationId = correlation,
        customerId    = opts.customer_id,
        occurredAt    = opts.occurred_at,
        model         = cut(result.model, MODEL_MAX),
        provider      = cut(result.provider, PROVIDER_MAX),
        productType   = opts.product_type,
        metadata      = metadata,
        measurements  = measurements,
    }
end

-- For tests.
M._reset_warnings = function() warned_subtractions = {} end

return M
