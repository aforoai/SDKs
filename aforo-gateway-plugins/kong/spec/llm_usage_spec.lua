-- LLM usage capture (2.9.0): llm-usage.lua, and its wiring in handler.lua
-- and event-buffer.lua.
--
-- The provider responses are a pinned copy of aforo-metering-sdks
-- contract/llm-fixtures/ (spec/llm-fixtures/, kept byte-identical), and the
-- counts come from its expected.json, the same file the Node, Python, AWS
-- and Azure implementations test against.
--
-- Its own PDK / ngx mocks, as access_spec.lua: busted insulates each file.

-- Real SHA-1 from the openssl CLI (installed by CI), so the correlation ids
-- are checked against the spec's test vectors. Under Kong this is
-- ngx.sha1_bin.
local function sha1_bin(s)
    local tmp = os.tmpname()
    local f = assert(io.open(tmp, "wb"))
    f:write(s)
    f:close()
    local p = assert(io.popen("openssl dgst -sha1 -binary " .. tmp, "r"))
    local out = p:read("*a")
    p:close()
    os.remove(tmp)
    assert(#out == 20, "openssl dgst -sha1 failed")
    return out
end

local function new_dict()
    local d = { store = {}, exp = {} }
    local function alive(self, k)
        local e = self.exp[k]
        if e and ngx.now() >= e then self.store[k], self.exp[k] = nil, nil end
    end
    function d:get(k) alive(self, k); return self.store[k] end
    function d:safe_set(k, v, ttl)
        self.store[k] = v
        self.exp[k] = (ttl and ttl > 0) and (ngx.now() + ttl) or nil
        return true
    end
    d.set = d.safe_set
    function d:safe_add(k, v, ttl)
        alive(self, k)
        if self.store[k] ~= nil then return false, "exists" end
        return self:safe_set(k, v, ttl)
    end
    d.add = d.safe_add
    function d:ttl(k)
        alive(self, k)
        if self.store[k] == nil then return nil, "not found" end
        return self.exp[k] and (self.exp[k] - ngx.now()) or 0
    end
    function d:expire(k, ttl)
        if self.store[k] == nil then return nil, "not found" end
        self.exp[k] = (ttl and ttl > 0) and (ngx.now() + ttl) or nil
        return true
    end
    function d:delete(k) self.store[k], self.exp[k] = nil, nil end
    local function list(self, k, create)
        local v = self.store[k]
        if v == nil and create then v = { __list = true }; self.store[k] = v end
        return v
    end
    function d:rpush(k, v) local l = list(self, k, true); l[#l + 1] = v; return #l end
    function d:lpush(k, v) local l = list(self, k, true); table.insert(l, 1, v); return #l end
    function d:lpop(k)
        local l = list(self, k)
        if not l then return nil end
        local v = table.remove(l, 1)
        if #l == 0 then self.store[k] = nil end
        return v
    end
    function d:rpop(k)
        local l = list(self, k)
        if not l then return nil end
        local v = table.remove(l)
        if #l == 0 then self.store[k] = nil end
        return v
    end
    function d:llen(k) local l = list(self, k); return l and #l or 0 end
    function d:incr(k, v, init)
        local cur = self.store[k]
        if cur == nil then
            if init == nil then return nil, "not found" end
            cur = init
        end
        self.store[k] = cur + v
        return self.store[k]
    end
    function d:capacity() return 10485760 end
    function d:free_space() return 10485760 end
    return d
end

local NOW = { t = 1788268682.221 }
_G.ngx = _G.ngx or {}
ngx.shared = { aforo_buffer = new_dict(), aforo_cache = new_dict() }
ngx.timers = {}
ngx.timer = {
    at = function(delay, fn, ...) table.insert(ngx.timers, { delay = delay, fn = fn, args = { ... } }); return true end,
    every = function() return true end,
}
ngx.now = function() return NOW.t end
ngx.sleep = function() end
ngx.worker = { pid = function() return 1 end, id = function() return 0 end }
ngx.md5 = function(s) return (s:gsub("[^%w]", "_")) end
ngx.escape_uri = function(s) return s end
ngx.var = { request_id = "kongreq-1" }
ngx.req = { get_body_file = function() return nil end }
ngx.sha1_bin = sha1_bin
ngx.arg = {}

local RANDOM_UUID = "11111111-2222-4333-8444-555555555555"
package.loaded["kong.tools.uuid"] = { uuid = function() return RANDOM_UUID end }

local http_mock = { requests = {}, responses = {} }
package.loaded["resty.http"] = {
    new = function()
        return {
            set_timeout = function() end,
            request_uri = function(_, url, params)
                table.insert(http_mock.requests, { url = url, params = params })
                local r = table.remove(http_mock.responses, 1) or { status = 202 }
                if r.err then return nil, r.err end
                return { status = r.status, body = r.body or "", headers = r.headers or {} }
            end,
        }
    end,
}

local function lower_keys(t)
    local out = {}
    for k, v in pairs(t or {}) do out[string.lower(k)] = v end
    return out
end

-- The service the route proxies to. Its host decides whether a response id
-- may key the correlation id (spec section 5).
local SERVICE = { host = "llm.upstream.test" }
local TEST_HOSTS = { "llm.upstream.test" }

local mock
mock = {
    request = {
        _headers = {}, _method = "POST", _path = "/v1/chat/completions", _body = nil,
        get_header = function(n) return mock.request._headers[string.lower(n)] end,
        get_headers = function() return mock.request._headers end,
        get_method = function() return mock.request._method end,
        get_path = function() return mock.request._path end,
        get_raw_body = function() return mock.request._body end,
        get_query = function() return {} end,
    },
    response = {
        _status = 200, _headers = {}, _exit = nil,
        get_status = function() return mock.response._status end,
        get_header = function(n) return mock.response._headers[string.lower(n)] end,
        exit = function(status, body) mock.response._exit = { status = status, body = body } end,
        set_header = function() end,
    },
    service = {
        request = {
            _set = {},
            set_header = function(n, v) mock.service.request._set[n] = v end,
        },
    },
    client = { _consumer = nil, get_consumer = function() return mock.client._consumer end },
    router = {
        get_service = function() return { name = "llm-svc", host = SERVICE.host, read_timeout = 60000 } end,
        get_route = function() return { name = "llm-route" } end,
    },
    ctx = { shared = {} },
    log = {
        _warns = {},
        info = function() end,
        debug = function() end,
        err = function(...) table.insert(mock.log._warns, table.concat({ ... })) end,
        warn = function(...)
            local parts = {}
            for i = 1, select("#", ...) do parts[i] = tostring((select(i, ...))) end
            table.insert(mock.log._warns, table.concat(parts))
        end,
    },
}
_G.kong = mock

local cjson = require("cjson.safe")
local llm = require("llm-usage")
local handler = require("handler")

local FIXTURES = "spec/llm-fixtures/"

local function read_file(path)
    local f = assert(io.open(path, "rb"))
    local s = f:read("*a")
    f:close()
    return s
end

local EXPECTED = assert(cjson.decode(read_file(FIXTURES .. "expected.json")))

local function fixture_names()
    local names = {}
    for name in pairs(EXPECTED) do
        if string.sub(name, 1, 1) ~= "$" then names[#names + 1] = name end
    end
    table.sort(names)
    return names
end

-- The request each fixture answers, as the path and body a client would send.
local REQUEST_TEXT = "Why is the sky blue? Answer in one sentence."
local function fixture_request(name)
    if string.find(name, "gemini", 1, true) then
        local stream = string.find(name, "stream", 1, true)
        return "/v1beta/models/gemini-2.5-flash:" .. (stream and "streamGenerateContent" or "generateContent"),
            cjson.encode({ contents = { { role = "user", parts = { { text = REQUEST_TEXT } } } } })
    elseif string.find(name, "anthropic", 1, true) then
        return "/v1/messages", cjson.encode({ model = "claude-sonnet-4-5", max_tokens = 64,
            messages = { { role = "user", content = REQUEST_TEXT } } })
    elseif string.find(name, "responses", 1, true) then
        return "/v1/responses", cjson.encode({ model = "o4-mini", input = REQUEST_TEXT })
    end
    return "/v1/chat/completions", cjson.encode({ model = "gpt-4.1",
        messages = { { role = "user", content = REQUEST_TEXT } } })
end

local function content_type(name)
    return string.match(name, "%.sse$") and "text/event-stream" or "application/json"
end

-- Runs a body through a reader in chunks of `size` bytes (0: whole).
local function read_body(path, request_body, ctype, body, size, opts)
    opts = opts or {}
    local r = llm.new_reader({ path = path, request_body = request_body, max_bytes = opts.max_bytes,
                               warn = opts.warn })
    llm.start(r, ctype, opts.encoding)
    if size == 0 then
        llm.feed(r, body, false, NOW.t)
    else
        for i = 1, #body, size do llm.feed(r, string.sub(body, i, i + size - 1), false, NOW.t) end
    end
    if opts.eof ~= false then llm.feed(r, "", true, NOW.t) end
    return r, llm.finish(r, { status = opts.status or 200, header_counts = opts.header_counts,
                              header_model = opts.header_model, header_provider = opts.header_provider,
                              timed_out = opts.timed_out })
end

local function nonzero(counts)
    local out = {}
    for _, t in ipairs(llm.TOKEN_TYPES) do
        if (counts[t] or 0) > 0 then out[t] = counts[t] end
    end
    return out
end

describe("LLM usage: provider responses (contract fixtures)", function()
    it("has an expected entry for every fixture file, and a file for every entry", function()
        local p = assert(io.popen("ls " .. FIXTURES, "r"))
        local files = {}
        for name in p:lines() do
            if name ~= "README.md" and name ~= "expected.json" then files[name] = true end
        end
        p:close()
        for _, name in ipairs(fixture_names()) do
            assert.is_true(files[name] == true, "no file for " .. name)
            files[name] = nil
        end
        assert.same({}, files)
    end)

    for _, name in ipairs(fixture_names()) do
        local e = EXPECTED[name]
        for _, size in ipairs({ 0, 1, 7, 64 }) do
            it(name .. " gives the expected counts (" .. (size == 0 and "one chunk" or size .. "-byte chunks") .. ")", function()
                local path, request_body = fixture_request(name)
                local _, res = read_body(path, request_body, content_type(name),
                                         read_file(FIXTURES .. name), size)
                assert.is_not_nil(res)
                assert.equals(e.api, res.api)
                assert.equals(e.provider, res.provider)
                assert.equals(e.model, res.model)
                assert.equals(e.responseId, res.response_id)
                if e.serviceTier then assert.equals(e.serviceTier, res.service_tier) end
                local stream = string.match(name, "%.sse$") ~= nil or string.find(name, "stream-array", 1, true) ~= nil
                assert.equals(stream, res.stream)

                if e.estimatedReason then
                    assert.equals(e.estimatedReason, res.estimated_reason)
                    assert.equals(e.estimatedOutput, res.counts.OUTPUT)
                    -- what the provider reported is kept as reported
                    for t, n in pairs(e.tokens) do assert.equals(n, res.counts[t]) end
                    local types = table.concat(res.estimated_types, ",")
                    assert.is_truthy(string.find(types, "OUTPUT", 1, true))
                    if e.tokens.INPUT then
                        assert.is_falsy(string.find(types, "INPUT", 1, true))
                    else
                        -- no input count: the request text, ceil(chars / 4)
                        assert.equals(math.ceil(#REQUEST_TEXT / 4), res.counts.INPUT)
                        assert.is_truthy(string.find(types, "INPUT", 1, true))
                    end
                else
                    assert.is_nil(res.estimated_reason)
                    assert.same(e.tokens, nonzero(res.counts))
                end
            end)
        end
    end

    it("matches the spec's correlation id test vectors", function()
        assert.equals("55a1e42a-3d95-5321-bd4c-9f9fcb9c6208", llm.uuid_v5("openai:chatcmpl-AFX1fixture0001", sha1_bin))
        assert.equals("f3a8fb4e-c7c7-57a5-92df-909874309484", llm.uuid_v5("anthropic:msg_fixture0004", sha1_bin))
        assert.equals("2bc8dc11-8970-5d68-9d0b-f09bf4d6600d", llm.uuid_v5("google:gemfixture0006", sha1_bin))
    end)
end)

describe("LLM usage: mapping and reading rules", function()
    before_each(function() llm._reset_warnings() end)

    it("reads a count as a non-negative whole number, else 0", function()
        assert.equals(12, llm.count(12))
        assert.equals(12, llm.count("12"))
        assert.equals(3, llm.count(3.7))
        assert.equals(0, llm.count(-5))
        assert.equals(0, llm.count("abc"))
        assert.equals(0, llm.count(nil))
        assert.equals(0, llm.count(cjson.null))
        assert.equals(0, llm.count(0 / 0))
        assert.equals(0, llm.count(math.huge))
        assert.equals(0, llm.count(1e15))      -- past the ingestor's 14 integer digits
        assert.equals(0, llm.count({}))
    end)

    it("reads a header count only as a non-negative integer", function()
        assert.equals(12, llm.header_count("12"))
        assert.equals(7, llm.header_count(" 7 "))
        assert.equals(9, llm.header_count({ "9", "4" }))
        assert.equals(0, llm.header_count("-1"))
        assert.equals(0, llm.header_count("1.5"))
        assert.equals(0, llm.header_count(""))
        assert.equals(0, llm.header_count("abc"))
        assert.equals(0, llm.header_count(nil))
        assert.equals(0, llm.header_count("100000000000000"))
    end)

    it("gives 0 for a subtraction below zero, keeps the subtracted part, and logs it once", function()
        local warns = {}
        local warn = function(m) warns[#warns + 1] = m end
        local body = cjson.encode({ id = "chatcmpl-x", object = "chat.completion", model = "m",
            usage = { prompt_tokens = 100, completion_tokens = 10,
                      prompt_tokens_details = { cached_tokens = 150 } } })
        for _ = 1, 2 do
            local _, res = read_body("/v1/chat/completions", nil, "application/json", body, 0, { warn = warn })
            assert.equals(0, res.counts.INPUT)
            assert.equals(150, res.counts.CACHE_READ)
            assert.equals(10, res.counts.OUTPUT)
        end
        assert.equals(1, #warns)
    end)

    it("reads Gemini's snake_case usage (the Python SDK's form)", function()
        local body = cjson.encode({ response_id = "g1", model_version = "gemini-2.5-pro",
            usage_metadata = { prompt_token_count = 50, cached_content_token_count = 20,
                               tool_use_prompt_token_count = 5, candidates_token_count = 7,
                               thoughts_token_count = 3 } })
        local _, res = read_body("/x", nil, "application/json", body, 0)
        assert.equals(llm.API_GEMINI, res.api)
        assert.same({ INPUT = 35, CACHE_READ = 20, OUTPUT = 7, REASONING = 3 }, nonzero(res.counts))
        assert.equals("gemini-2.5-pro", res.model)
        assert.equals("g1", res.response_id)
    end)

    it("takes the latest Anthropic input and cache counts from message_delta", function()
        local sse = table.concat({
            'event: message_start',
            'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-x","usage":{"input_tokens":30,"cache_read_input_tokens":8,"output_tokens":1}}}',
            '',
            'event: message_delta',
            'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":35,"output_tokens":10}}',
            '',
            'event: message_stop',
            'data: {"type":"message_stop"}',
            '', '' }, "\n")
        local _, res = read_body("/v1/messages", nil, "text/event-stream", sse, 5)
        assert.same({ INPUT = 35, CACHE_READ = 8, OUTPUT = 10 }, nonzero(res.counts))
        assert.is_nil(res.estimated_reason)
    end)

    it("reads CR and CRLF line endings, split anywhere", function()
        local events = {
            'data: {"id":"chatcmpl-c","object":"chat.completion.chunk","model":"gpt-x","choices":[{"delta":{"content":"Hi"}}]}',
            'data: {"id":"chatcmpl-c","object":"chat.completion.chunk","model":"gpt-x","choices":[],"usage":{"prompt_tokens":9,"completion_tokens":2}}',
            'data: [DONE]',
        }
        for _, nl in ipairs({ "\r\n", "\r" }) do
            local body = table.concat(events, nl .. nl) .. nl .. nl
            for _, size in ipairs({ 1, 2, 3, 0 }) do
                local _, res = read_body("/v1/chat/completions", nil, "text/event-stream", body, size)
                assert.same({ INPUT = 9, OUTPUT = 2 }, nonzero(res.counts))
                assert.equals("chatcmpl-c", res.response_id)
            end
        end
    end)

    it("joins several data lines of one event", function()
        local body = 'data: {"id":"chatcmpl-m","object":"chat.completion.chunk",\ndata: "model":"gpt-x","choices":[],\n'
            .. 'data: "usage":{"prompt_tokens":4,"completion_tokens":5}}\n\n'
        local _, res = read_body("/v1/chat/completions", nil, "text/event-stream", body, 0)
        assert.same({ INPUT = 4, OUTPUT = 5 }, nonzero(res.counts))
    end)

    it("counts request text in Unicode code points across every request shape", function()
        assert.equals(5, llm.code_points("héllo"))
        assert.equals(1, llm.code_points("\240\159\152\128"))          -- one emoji
        local req = {
            system = { { type = "text", text = "abcd" } },                 -- Anthropic blocks: 4
            instructions = "efgh",                                          -- Responses: 4
            messages = {
                { role = "user", content = "ijkl" },                        -- 4
                { role = "user", content = { { type = "text", text = "mn" },
                                             { type = "image_url", image_url = { url = "http://x" } } } }, -- 2
            },
            contents = { { role = "user", parts = { { text = "opqr" } } } },    -- Gemini: 4
            systemInstruction = { parts = { { text = "st" } } },             -- 2
        }
        assert.equals(20, llm.request_chars(req))
    end)

    it("estimates both sides of a stream cut before its usage (aborted, or timeout)", function()
        local body = 'data: {"id":"chatcmpl-a","object":"chat.completion.chunk","model":"gpt-x","choices":[{"delta":{"content":"12345678"}}]}\n\n'
        local req = cjson.encode({ messages = { { role = "user", content = "abcdefghijkl" } } })
        local _, res = read_body("/v1/chat/completions", req, "text/event-stream", body, 0, { eof = false })
        assert.equals("aborted", res.estimated_reason)
        assert.same({ "INPUT", "OUTPUT" }, res.estimated_types)
        assert.same({ INPUT = 3, OUTPUT = 2 }, nonzero(res.counts))
        local _, res2 = read_body("/v1/chat/completions", req, "text/event-stream", body, 0,
                                  { eof = false, timed_out = true })
        assert.equals("timeout", res2.estimated_reason)
    end)

    it("does not estimate when the final usage arrived before the stream was cut", function()
        local body = read_file(FIXTURES .. "openai-chat-stream.sse")
        body = string.sub(body, 1, (string.find(body, "data: [DONE]", 1, true)))
        local _, res = read_body("/v1/chat/completions", nil, "text/event-stream", body, 0, { eof = false })
        assert.is_nil(res.estimated_reason)
        assert.same({ INPUT = 40, OUTPUT = 11 }, nonzero(res.counts))
    end)

    it("takes the larger of the partial output count and the text estimate", function()
        -- message_start reports output_tokens 9; 8 characters of text estimate 2
        local body = table.concat({
            'data: {"type":"message_start","message":{"id":"msg_p","model":"c","usage":{"input_tokens":5,"output_tokens":9}}}',
            '', 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"12345678"}}', '', '' }, "\n")
        local _, res = read_body("/v1/messages", nil, "text/event-stream", body, 0, { eof = false })
        assert.equals(9, res.counts.OUTPUT)
        assert.equals(5, res.counts.INPUT)
        -- The reported partial count won, so nothing was estimated; the
        -- response is still flagged (its final usage never came).
        assert.same({}, res.estimated_types)
        assert.equals("aborted", res.estimated_reason)
    end)

    it("decides a timeout from the service's read_timeout and the last chunk", function()
        local r = llm.new_reader({ started_at = 1000 })
        r.last_chunk_at = 1000
        assert.is_true(llm.timed_out(r, 1060, 60000))
        assert.is_true(llm.timed_out(r, 1059.5, 60000))   -- within the 1 s margin
        assert.is_false(llm.timed_out(r, 1030, 60000))
        assert.is_false(llm.timed_out(r, 1060, nil))
        r.eof = true
        assert.is_false(llm.timed_out(r, 2000, 60000))
    end)

    it("estimates nothing for a non-2xx answer and sends no event for an error body", function()
        local body = '{"error":{"message":"Rate limit reached","type":"requests","code":"rate_limit_exceeded"}}'
        local _, res = read_body("/v1/chat/completions", '{"messages":[{"role":"user","content":"hello"}]}',
                                 "application/json", body, 0, { status = 429 })
        assert.is_nil(res)
    end)

    it("keeps nothing of a body that is not JSON", function()
        local r, res = read_body("/v1/chat/completions", nil, "text/html; charset=utf-8",
                                 "<html><body>Bad gateway</body></html>", 0, { status = 200 })
        assert.equals("not_json", r.unreadable)
        assert.is_nil(r.body)
        assert.is_nil(res)
    end)

    it("sends nothing for a response that is not from an LLM API", function()
        local _, res = read_body("/v1/accounts", nil, "application/json", '{"id":"acct_1","balance":10}', 0)
        assert.is_nil(res)
    end)

    -- Built in the providers' own key order (cjson.encode orders keys at random).
    it("reads the usage of a body larger than max_bytes from its head and tail", function()
        local big = string.rep("lorem ipsum ", 40000)        -- 480 KB of content
        local body = '{"id":"chatcmpl-big","object":"chat.completion","created":1765440000,"model":"gpt-big",'
            .. '"choices":[{"index":0,"message":{"role":"assistant","content":"' .. big .. '","refusal":null},'
            .. '"finish_reason":"stop"}],"usage":{"prompt_tokens":300,"completion_tokens":120000,'
            .. '"prompt_tokens_details":{"cached_tokens":100},"completion_tokens_details":{"reasoning_tokens":20}},'
            .. '"service_tier":"flex","system_fingerprint":"fp"}'
        local r, res = read_body("/v1/chat/completions", nil, "application/json", body, 8192,
                                 { max_bytes = 65536 })
        assert.is_nil(r.body)
        assert.equals("chatcmpl-big", res.response_id)
        assert.equals("gpt-big", res.model)
        assert.equals("flex", res.service_tier)
        assert.same({ INPUT = 200, CACHE_READ = 100, OUTPUT = 119980, REASONING = 20 }, nonzero(res.counts))
    end)

    it("reads an oversized body whose keys come in another order", function()
        local big = string.rep("y", 200000)
        local body = '{"usage":{"input_tokens":7,"output_tokens":9},"content":[{"type":"text","text":"' .. big
            .. '"}],"model":"claude-x","role":"assistant","type":"message","id":"msg_late"}'
        local _, res = read_body("/v1/messages", nil, "application/json", body, 0, { max_bytes = 65536 })
        assert.equals(llm.API_ANTHROPIC, res.api)
        assert.equals("msg_late", res.response_id)
        assert.same({ INPUT = 7, OUTPUT = 9 }, nonzero(res.counts))
    end)

    it("reads the usage of a stream event larger than max_bytes (a long Responses output)", function()
        local big = string.rep("x", 300000)
        local completed = '{"type":"response.completed","sequence_number":9,"response":{"id":"resp_big",'
            .. '"object":"response","created_at":1765440002,"status":"completed","model":"o4-mini",'
            .. '"service_tier":"default","output":[{"type":"message","id":"msg_1","content":[{"type":"output_text",'
            .. '"text":"' .. big .. '","annotations":[]}]}],"usage":{"input_tokens":50,"output_tokens":75000,'
            .. '"output_tokens_details":{"reasoning_tokens":1000},"total_tokens":75050},"user":null,"metadata":{}}}'
        local body = 'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_big","object":"response","model":"o4-mini","usage":null}}\n\n'
            .. "event: response.completed\ndata: " .. completed .. "\n\n"
        for _, size in ipairs({ 4096, 0 }) do
            local _, res = read_body("/v1/responses", nil, "text/event-stream", body, size, { max_bytes = 65536 })
            assert.equals("resp_big", res.response_id)
            assert.is_nil(res.estimated_reason)
            assert.same({ INPUT = 50, OUTPUT = 74000, REASONING = 1000 }, nonzero(res.counts))
        end
    end)

    it("does not read a compressed body, but the headers still meter it", function()
        local body = read_file(FIXTURES .. "openai-chat.json")
        local r, res = read_body("/v1/chat/completions", nil, "application/json", body, 0, { encoding = "gzip" })
        assert.equals("encoded", r.unreadable)
        assert.is_nil(res)
        local _, res2 = read_body("/v1/chat/completions", nil, "application/json", body, 0,
            { encoding = "gzip", header_counts = { INPUT = "10", OUTPUT = "20" } })
        assert.equals(llm.API_CHAT, res2.api)               -- from the path
        assert.same({ INPUT = 10, OUTPUT = 20 }, nonzero(res2.counts))
    end)

    it("takes the x-aforo-* headers over the body, and the model and provider from them", function()
        local body = read_file(FIXTURES .. "anthropic-messages.json")
        local _, res = read_body("/v1/messages", nil, "application/json", body, 0, {
            header_counts = { INPUT = "5", OUTPUT = "6", CACHE_READ = "x", CACHE_WRITE = "", REASONING = "-2" },
            header_model = "my-model", header_provider = "bedrock" })
        assert.same({ INPUT = 5, OUTPUT = 6 }, nonzero(res.counts))
        assert.equals("my-model", res.model)
        assert.equals("bedrock", res.provider)
        -- the correlation id stays on the canonical provider and the response id
        assert.equals("anthropic", res.id_provider)
        assert.equals("msg_fixture0004", res.response_id)
        assert.is_nil(res.estimated_reason)
    end)

    it("falls back to the request's model, and to Gemini's model in the path", function()
        local body = '{"id":"chatcmpl-n","object":"chat.completion","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}'
        local _, res = read_body("/v1/chat/completions", '{"model":"gpt-from-request"}', "application/json", body, 0)
        assert.equals("gpt-from-request", res.model)
        local g = '{"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":4},"responseId":"g2"}'
        local _, res2 = read_body("/v1beta/models/gemini-2.5-flash-lite:generateContent", nil, "application/json", g, 0)
        assert.equals("gemini-2.5-flash-lite", res2.model)
    end)

    -- Spec section 3, "Recognising an LLM answer (gateways)".
    it("sends nothing for a body without the provider's markers, not even an estimate", function()
        local people = '{"candidates":[{"name":"Alice","score":0.9}]}'
        local _, res = read_body("/v1/search", '{"input":"find Alice in the people directory"}',
                                 "application/json", people, 0)
        assert.is_nil(res)
        local ticket = '{"type":"message","id":"tkt_1","text":"Your password was reset."}'
        local _, res2 = read_body("/v1/messages",
            '{"messages":[{"role":"user","content":"Please reset my password"}]}', "application/json", ticket, 0)
        assert.is_nil(res2)
        -- an Anthropic keep-alive alone names no API
        local _, res3 = read_body("/v1/messages", '{"messages":[{"role":"user","content":"hello there"}]}',
                                  "text/event-stream", 'event: ping\ndata: {"type":"ping"}\n\n', 0)
        assert.is_nil(res3)
        -- With the markers they are read: Gemini by a candidate's
        -- content.parts, Anthropic by role assistant.
        local g = '{"candidates":[{"content":{"role":"model","parts":[{"text":"12345678"}]}}]}'
        local _, res4 = read_body("/v1/x", nil, "application/json", g, 0)
        assert.equals(llm.API_GEMINI, res4.api)
        assert.equals("no_usage", res4.estimated_reason)
        assert.equals(2, res4.counts.OUTPUT)
        local a = '{"id":"msg_r","type":"message","role":"assistant","model":"claude-x","content":[],'
            .. '"usage":{"input_tokens":3,"output_tokens":4}}'
        local _, res5 = read_body("/v1/x", nil, "application/json", a, 0)
        assert.same({ INPUT = 3, OUTPUT = 4 }, nonzero(res5.counts))
    end)

    it("still reads the x-aforo-* headers on a body without markers", function()
        local _, res = read_body("/v1/search", nil, "application/json", '{"candidates":[{"name":"Alice"}]}', 0,
                                 { header_counts = { INPUT = "5" } })
        assert.same({ INPUT = 5 }, nonzero(res.counts))
        assert.is_nil(res.api)
    end)

    it("sends nothing for an oversized {type: message} without role assistant", function()
        local big = string.rep("y", 200000)
        local body = '{"usage":{"input_tokens":7,"output_tokens":9},"content":[{"type":"text","text":"' .. big
            .. '"}],"model":"claude-x","type":"message","id":"msg_late"}'
        local _, res = read_body("/v1/messages", nil, "application/json", body, 0, { max_bytes = 65536 })
        assert.is_nil(res)
    end)

    -- Spec section 3, "Not yet answered: no event".
    it("sends nothing for a background Responses answer that is queued or in progress", function()
        local req = '{"model":"o4-mini","background":true,"input":"Write a long essay about the sea."}'
        for _, status in ipairs({ "queued", "in_progress" }) do
            local body = '{"id":"resp_bg","object":"response","created_at":1765440000,"status":"' .. status
                .. '","background":true,"model":"o4-mini","output":[],"usage":null}'
            local _, res = read_body("/v1/responses", req, "application/json", body, 0)
            assert.is_nil(res)
        end
        -- the finished one is metered
        local done = '{"id":"resp_bg","object":"response","status":"completed","model":"o4-mini",'
            .. '"output":[],"usage":{"input_tokens":12,"output_tokens":30}}'
        local _, res = read_body("/v1/responses", req, "application/json", done, 0)
        assert.same({ INPUT = 12, OUTPUT = 30 }, nonzero(res.counts))
    end)

    -- Spec section 4: Anthropic's output_tokens includes thinking.
    it("estimates Anthropic thinking text as OUTPUT", function()
        local thinking = string.rep("t", 40)
        local body = table.concat({
            'data: {"type":"message_start","message":{"id":"msg_th","model":"claude-x","usage":{"input_tokens":10,"output_tokens":1}}}',
            '',
            'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
            '',
            'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"' .. thinking .. '"}}',
            '', '' }, "\n")
        local _, res = read_body("/v1/messages", nil, "text/event-stream", body, 0, { eof = false })
        assert.equals("aborted", res.estimated_reason)
        assert.equals(10, res.counts.OUTPUT)                -- ceil(40 / 4), above the partial 1
        assert.same({ "OUTPUT" }, res.estimated_types)
        local whole = '{"id":"msg_tb","type":"message","role":"assistant","model":"claude-x","content":['
            .. '{"type":"thinking","thinking":"abcdefgh","signature":"sig"},{"type":"text","text":"abcd"}]}'
        local _, res2 = read_body("/v1/messages", nil, "application/json", whole, 0)
        assert.equals(3, res2.counts.OUTPUT)                -- ceil(12 / 4)
        -- Gemini's thought parts stay out: Gemini reports them apart
        local g = '{"candidates":[{"content":{"parts":[{"text":"' .. string.rep("r", 40) .. '","thought":true},'
            .. '{"text":"abcd"}]}}]}'
        local _, res3 = read_body("/v1/x", nil, "application/json", g, 0)
        assert.equals(1, res3.counts.OUTPUT)
    end)

    -- Spec section 9: the headers win when at least one holds a count.
    it("reads the body when no count header holds a valid count", function()
        local body = read_file(FIXTURES .. "openai-chat.json")
        local want = EXPECTED["openai-chat.json"].tokens
        for _, h in ipairs({ { OUTPUT = "n/a" }, { INPUT = "-1", OUTPUT = "", CACHE_READ = "1.5", REASONING = "abc" } }) do
            local _, res = read_body("/v1/chat/completions", nil, "application/json", body, 0, { header_counts = h })
            assert.same(want, nonzero(res.counts))
        end
        -- "0" is a count: the headers win, and all zero sends nothing
        local _, res = read_body("/v1/chat/completions", nil, "application/json", body, 0,
                                 { header_counts = { OUTPUT = "0", INPUT = "n/a" } })
        assert.is_nil(res)
    end)
end)

-- Spec section 5: only the providers' own response ids key the event.
describe("LLM usage: trusted response ids", function()
    it("trusts the providers' own hosts, and the operator's list", function()
        for _, h in ipairs({ "api.openai.com", "API.OpenAI.com", "api.openai.com.", "myres.openai.azure.com",
                             "a.b.openai.azure.com", "x.cognitiveservices.azure.com", "api.anthropic.com",
                             "generativelanguage.googleapis.com", "aiplatform.googleapis.com",
                             "us-central1-aiplatform.googleapis.com" }) do
            assert.is_true(llm.response_id_trusted(h), h)
        end
        for _, h in ipairs({ "localhost", "127.0.0.1", "openai.azure.com", "evilopenai.azure.com",
                             "api.openai.com.evil.test", "-aiplatform.googleapis.com", "ollama.internal", "" }) do
            assert.is_false(llm.response_id_trusted(h), h)
        end
        assert.is_false(llm.response_id_trusted(nil))
        assert.is_true(llm.response_id_trusted("ollama.internal", { "Ollama.Internal" }))
        assert.is_true(llm.response_id_trusted("llm.corp.test", { "*.corp.test" }))
        assert.is_false(llm.response_id_trusted("corp.test", { "*.corp.test" }))
        assert.is_false(llm.response_id_trusted("anything.test", { "*" }))
    end)

    local function chat_result()
        local path, request_body = fixture_request("openai-chat.json")
        local _, res = read_body(path, request_body, "application/json", read_file(FIXTURES .. "openai-chat.json"), 0)
        return res
    end
    local function event(opts)
        local o = { customer_id = "c", occurred_at = "t", sha1_bin = sha1_bin, uuid4 = function() return RANDOM_UUID end }
        for k, v in pairs(opts) do o[k] = v end
        return llm.build_event(chat_result(), o)
    end

    it("keys by the response id only from a trusted host, else by the request id", function()
        assert.equals("55a1e42a-3d95-5321-bd4c-9f9fcb9c6208",
            event({ upstream_host = "api.openai.com", request_id = "kreq-7" }).correlationId)
        local ev = event({ upstream_host = "localhost", request_id = "kreq-7" })
        assert.equals(llm.uuid_v5("aforo-request:kreq-7", sha1_bin), ev.correlationId)
        assert.equals("chatcmpl-AFX1fixture0001", ev.metadata.response_id)
        -- two calls to a server that reuses its ids get two ids
        assert.not_equals(ev.correlationId, event({ upstream_host = "localhost", request_id = "kreq-8" }).correlationId)
        -- no host known: not trusted either
        assert.equals(llm.uuid_v5("aforo-request:kreq-7", sha1_bin), event({ request_id = "kreq-7" }).correlationId)
        -- no request id: a random one
        assert.equals(RANDOM_UUID, event({ upstream_host = "localhost" }).correlationId)
    end)
end)

describe("LLM usage: the event", function()
    local function result_for(name)
        local path, request_body = fixture_request(name)
        local _, res = read_body(path, request_body, content_type(name), read_file(FIXTURES .. name), 0)
        return res
    end

    local function event_for(name, extra)
        local opts = { customer_id = "cust_42", occurred_at = "2026-12-11T10:15:00.000Z",
                       upstream_host = SERVICE.host, trusted_hosts = TEST_HOSTS,
                       sha1_bin = sha1_bin, uuid4 = function() return RANDOM_UUID end }
        for k, v in pairs(extra or {}) do opts[k] = v end
        return llm.build_event(result_for(name), opts)
    end

    it("matches the spec's example event for openai-chat.json", function()
        local ev = event_for("openai-chat.json", { product_type = "AI_AGENT" })
        assert.same({
            correlationId = "55a1e42a-3d95-5321-bd4c-9f9fcb9c6208",
            customerId = "cust_42",
            occurredAt = "2026-12-11T10:15:00.000Z",
            model = "o4-mini-2025-04-16",
            provider = "openai",
            productType = "AI_AGENT",
            metadata = { llm_api = "openai.chat.completions", response_id = "chatcmpl-AFX1fixture0001",
                         stream = false, service_tier = "default" },
            measurements = {
                { metricName = "Agent Input Tokens", quantity = 176, unit = "tokens", tokenType = "INPUT" },
                { metricName = "Agent Output Tokens", quantity = 172, unit = "tokens", tokenType = "OUTPUT" },
                { metricName = "Agent Cache Read Tokens", quantity = 1024, unit = "tokens", tokenType = "CACHE_READ" },
                { metricName = "Agent Reasoning Tokens", quantity = 128, unit = "tokens", tokenType = "REASONING" },
            },
        }, ev)
    end)

    it("lists measurements in the fixed order, with configured metric names, zero types left out", function()
        local ev = event_for("openai-responses-cache-write.json", { metric_names = {
            INPUT = "in", OUTPUT = "out", CACHE_READ = "cr", CACHE_WRITE = "cw", REASONING = "rs" } })
        local order, names = {}, {}
        for i, m in ipairs(ev.measurements) do order[i], names[i] = m.tokenType, m.metricName end
        assert.same({ "INPUT", "OUTPUT", "CACHE_READ", "CACHE_WRITE", "REASONING" }, order)
        assert.same({ "in", "out", "cr", "cw", "rs" }, names)
        local ev2 = event_for("gemini-stream.sse")
        order = {}
        for i, m in ipairs(ev2.measurements) do order[i] = m.tokenType end
        assert.same({ "INPUT", "OUTPUT", "REASONING" }, order)
        assert.is_nil(ev2.productType)
        assert.is_true(ev2.metadata.stream)
    end)

    it("gives the same correlation id for the same response, streamed or not", function()
        assert.equals(event_for("openai-responses.json").correlationId,
                      event_for("openai-responses-stream.sse").correlationId)
        assert.equals("f3a8fb4e-c7c7-57a5-92df-909874309484", event_for("anthropic-messages.json").correlationId)
        assert.equals("2bc8dc11-8970-5d68-9d0b-f09bf4d6600d", event_for("gemini-generate.json").correlationId)
    end)

    it("marks estimated counts in metadata", function()
        local ev = event_for("anthropic-messages-stream-error.sse")
        assert.is_true(ev.metadata.tokens_estimated)
        assert.equals("error", ev.metadata.tokens_estimated_reason)
        assert.equals("OUTPUT", ev.metadata.tokens_estimated_types)
        local ev2 = event_for("openai-chat-stream-no-usage.sse")
        assert.equals("no_usage", ev2.metadata.tokens_estimated_reason)
        assert.equals("INPUT,OUTPUT", ev2.metadata.tokens_estimated_types)
    end)

    it("uses a random id when the response has none, and cuts long values", function()
        local res = { api = llm.API_CHAT, provider = string.rep("p", 80), id_provider = "openai",
                      model = string.rep("m", 200), stream = true, counts = { INPUT = 1 } }
        local ev = llm.build_event(res, { customer_id = "c", occurred_at = "t", sha1_bin = sha1_bin,
            uuid4 = function() return RANDOM_UUID end, session_id = "sess", trace_id = "tr" })
        assert.equals(RANDOM_UUID, ev.correlationId)
        assert.equals(128, #ev.model)
        assert.equals(64, #ev.provider)
        assert.is_nil(ev.metadata.response_id)
        assert.equals("sess", ev.metadata.session_id)
        assert.equals("tr", ev.metadata.trace_id)
    end)

    it("is nothing when every count is zero", function()
        assert.is_nil(llm.build_event({ api = llm.API_CHAT, counts = { INPUT = 0, OUTPUT = 0 } },
            { uuid4 = function() return RANDOM_UUID end }))
        local _, res = read_body("/v1/chat/completions", nil, "application/json",
            '{"id":"c0","object":"chat.completion","usage":{"prompt_tokens":0,"completion_tokens":0}}', 0)
        assert.is_nil(res)
    end)
end)

-- ── Through the plugin: access → body_filter → log → flush ──────────────
describe("LLM usage through the plugin", function()
    local ENDPOINT = "https://api.aforo.test/v1/ingest/batch"
    local COMPOUND = "https://api.aforo.test/api/v1/ingest/compound/batch"

    local function conf(extra)
        local c = {
            aforo_endpoint = ENDPOINT, api_key = "sk_test_key", tenant_id = "tenant_1",
            default_metric = "api_calls", flush_count = 50, flush_interval_ms = 5000,
            exclude_paths = {}, exclude_status_codes = { 401, 403, 429 },
            include_metadata = true, llm_usage_enabled = true,
            session_id_header = "X-Aforo-Session-Id", trace_id_header = "X-Aforo-Trace-Id",
            llm_trusted_response_id_hosts = TEST_HOSTS,
        }
        for k, v in pairs(extra or {}) do c[k] = v end
        return c
    end

    local function compound_conf(c)
        return { aforo_endpoint = handler._llm_endpoint(c), api_key = c.api_key, tenant_id = c.tenant_id,
                 flush_interval_ms = c.flush_interval_ms, flush_count = 50, result_format = "compound" }
    end

    local function compound_events(c)
        local l = ngx.shared.aforo_buffer.store[handler._buffer_key(compound_conf(c))]
        local out = {}
        for i = 1, (l and #l or 0) do out[i] = cjson.decode(l[i]) end
        return out
    end

    local function plain_count(c)
        return ngx.shared.aforo_buffer:llen(handler._buffer_key(c))
    end

    -- opts: path, request_body, status, headers (response), chunks, eof, no_customer
    local function proxy(c, opts)
        mock.request._path = opts.path or "/v1/chat/completions"
        mock.request._body = opts.request_body
        mock.request._headers = {}
        mock.response._status = opts.status or 200
        mock.response._headers = lower_keys(opts.headers or { ["Content-Type"] = "application/json" })
        mock.ctx.shared = {}
        mock.response._exit = nil
        mock.client._consumer = not opts.no_customer and { custom_id = "cust_42" } or nil
        handler:access(c)
        for _, chunk in ipairs(opts.chunks or {}) do
            ngx.arg = { chunk, false }
            handler:body_filter(c)
            assert.equals(chunk, ngx.arg[1])           -- passed on untouched
        end
        if opts.eof ~= false then
            ngx.arg = { "", true }
            handler:body_filter(c)
        end
        handler:log(c)
    end

    local function fixture_chunks(name, size)
        local body = read_file(FIXTURES .. name)
        local chunks = {}
        for i = 1, #body, size do chunks[#chunks + 1] = string.sub(body, i, i + size - 1) end
        return chunks
    end

    before_each(function()
        ngx.shared.aforo_buffer = new_dict()
        ngx.shared.aforo_cache = new_dict()
        ngx.timers = {}
        http_mock.requests, http_mock.responses = {}, {}
        mock.log._warns = {}
        mock.service.request._set = {}
        llm._reset_warnings()
    end)

    it("derives the compound endpoint from aforo_endpoint, or takes llm_usage_endpoint", function()
        assert.equals(COMPOUND, handler._llm_endpoint(conf()))
        assert.equals("http://ingestor:8084/api/v1/ingest/compound/batch",
            handler._llm_endpoint(conf({ aforo_endpoint = "http://ingestor:8084/v1/ingest/batch?x=1" })))
        assert.equals("https://other/x", handler._llm_endpoint(conf({ llm_usage_endpoint = "https://other/x" })))
        assert.is_nil(handler._llm_endpoint(conf({ aforo_endpoint = "not a url" })))
    end)

    it("asks the upstream for an uncompressed answer unless told not to", function()
        proxy(conf(), { chunks = {} })
        assert.equals("identity", mock.service.request._set["Accept-Encoding"])
        mock.service.request._set = {}
        proxy(conf({ llm_usage_identity_encoding = false }), { chunks = {} })
        assert.is_nil(mock.service.request._set["Accept-Encoding"])
        mock.service.request._set = {}
        proxy(conf({ llm_usage_enabled = false }), { chunks = {} })
        assert.is_nil(mock.service.request._set["Accept-Encoding"])
    end)

    it("buffers one compound event for a streamed Chat Completions response, besides the request event", function()
        local c = conf({ llm_product_type = " ai_agent " })
        proxy(c, {
            request_body = '{"model":"gpt-4.1","stream":true,"messages":[{"role":"user","content":"hi"}]}',
            headers = { ["Content-Type"] = "text/event-stream; charset=utf-8",
                        ["X-Aforo-Session-Id"] = "sess-9", ["X-Aforo-Trace-Id"] = "trace-9" },
            chunks = fixture_chunks("openai-chat-stream.sse", 37),
        })
        local evs = compound_events(c)
        assert.equals(1, #evs)
        local ev = evs[1]
        assert.equals(llm.uuid_v5("openai:chatcmpl-AFX1fixture0002", sha1_bin), ev.correlationId)
        assert.equals("cust_42", ev.customerId)
        assert.equals("gpt-4.1-2025-04-14", ev.model)
        assert.equals("openai", ev.provider)
        assert.equals("AI_AGENT", ev.productType)
        assert.same({ llm_api = "openai.chat.completions", response_id = "chatcmpl-AFX1fixture0002",
                      stream = true, service_tier = "default", session_id = "sess-9", trace_id = "trace-9" },
                    ev.metadata)
        assert.equals(2, #ev.measurements)
        assert.equals(40, ev.measurements[1].quantity)
        assert.equals(11, ev.measurements[2].quantity)
        assert.equals(1, plain_count(c))          -- llm_usage_request_event defaults to true
    end)

    it("sends only the LLM event with llm_usage_request_event = false", function()
        local c = conf({ llm_usage_request_event = false })
        proxy(c, { path = "/v1/messages", chunks = fixture_chunks("anthropic-messages.json", 100) })
        assert.equals(1, #compound_events(c))
        assert.equals(0, plain_count(c))
        assert.equals(llm.uuid_v5("anthropic:msg_fixture0004", sha1_bin), compound_events(c)[1].correlationId)
    end)

    it("estimates from the request text when the stream carried no usage", function()
        local c = conf()
        proxy(c, {
            request_body = cjson.encode({ model = "gpt-4.1", stream = true,
                messages = { { role = "user", content = "Why is the sky blue?" } } }),    -- 20 characters
            headers = { ["Content-Type"] = "text/event-stream" },
            chunks = fixture_chunks("openai-chat-stream-no-usage.sse", 50),
        })
        local ev = compound_events(c)[1]
        assert.equals("no_usage", ev.metadata.tokens_estimated_reason)
        assert.equals("INPUT,OUTPUT", ev.metadata.tokens_estimated_types)
        assert.equals(5, ev.measurements[1].quantity)
        assert.equals(12, ev.measurements[2].quantity)
    end)

    -- Half a stream, then the log phase `gap` seconds after the last chunk.
    local function cut_stream(c, gap)
        local chunks = fixture_chunks("anthropic-messages-stream.sse", 64)
        local orig, t = ngx.now, NOW.t
        ngx.now = function() return t end
        local ok, err = pcall(function()
            mock.request._path, mock.request._body = "/v1/messages", nil
            mock.response._status = 200
            mock.response._headers = lower_keys({ ["Content-Type"] = "text/event-stream" })
            mock.ctx.shared = {}
            mock.client._consumer = { custom_id = "cust_42" }
            handler:access(c)
            for i = 1, math.floor(#chunks / 2) do
                ngx.arg = { chunks[i], false }
                handler:body_filter(c)
            end
            t = t + gap
            handler:log(c)
        end)
        ngx.now = orig
        assert(ok, err)
        return compound_events(c)[1]
    end

    it("meters a stream Kong cut at the service's read_timeout as timeout", function()
        local ev = cut_stream(conf(), 61)          -- read_timeout 60000 ms
        assert.equals("timeout", ev.metadata.tokens_estimated_reason)
        assert.is_true(ev.metadata.tokens_estimated)
        -- message_start's partial output count beats the half-stream's text
        -- estimate, so no type is listed (spec: tokens_estimated_types).
        assert.is_nil(ev.metadata.tokens_estimated_types)
        assert.equals(30, ev.measurements[1].quantity)      -- INPUT as reported by message_start
    end)

    it("meters a stream the client left as aborted", function()
        local ev = cut_stream(conf(), 2)
        assert.equals("aborted", ev.metadata.tokens_estimated_reason)
    end)

    it("meters from the x-aforo-* headers when the answer is compressed", function()
        local c = conf()
        proxy(c, { headers = { ["Content-Type"] = "application/json", ["Content-Encoding"] = "gzip",
                               ["X-Aforo-Input-Tokens"] = "12", ["X-Aforo-Output-Tokens"] = "3",
                               ["X-Aforo-Model"] = "house-model", ["X-Aforo-Model-Provider"] = "house" },
                   chunks = { "\31\139binary" } })
        local ev = compound_events(c)[1]
        assert.equals("house-model", ev.model)
        assert.equals("house", ev.provider)
        -- No response id could be read: derived from Kong's request id
        -- (rule 21), not random.
        assert.equals(llm.uuid_v5("aforo-request:kongreq-1", sha1_bin), ev.correlationId)
        assert.equals(12, ev.measurements[1].quantity)
        assert.equals(3, ev.measurements[2].quantity)
    end)

    it("keys by Kong's request id when the service's host is not trusted", function()
        local c = conf({ llm_trusted_response_id_hosts = {} })
        proxy(c, { chunks = fixture_chunks("openai-chat.json", 200) })
        local ev = compound_events(c)[1]
        assert.equals(llm.uuid_v5("aforo-request:kongreq-1", sha1_bin), ev.correlationId)
        assert.equals("chatcmpl-AFX1fixture0001", ev.metadata.response_id)
        -- a provider's own host needs no setting
        local orig = SERVICE.host
        SERVICE.host = "api.openai.com"
        local ok, err = pcall(function()
            local c2 = conf({ llm_trusted_response_id_hosts = {}, tenant_id = "tenant_2" })
            proxy(c2, { chunks = fixture_chunks("openai-chat.json", 200) })
            assert.equals("55a1e42a-3d95-5321-bd4c-9f9fcb9c6208", compound_events(c2)[1].correlationId)
        end)
        SERVICE.host = orig
        assert(ok, err)
    end)

    it("meters from the body when the count headers hold no count", function()
        local c = conf()
        proxy(c, { headers = { ["Content-Type"] = "application/json", ["X-Aforo-Output-Tokens"] = "n/a" },
                   chunks = fixture_chunks("openai-chat.json", 200) })
        local evs = compound_events(c)
        assert.equals(1, #evs)
        assert.equals(176, evs[1].measurements[1].quantity)
        assert.equals(4, #evs[1].measurements)
    end)

    it("sends productType API unless configured, and the configured agent id", function()
        local c = conf()
        c.llm_product_type = nil
        c.agent_id = "agent_7"
        proxy(c, { headers = { ["Content-Type"] = "application/json", ["X-Aforo-Input-Tokens"] = "12" },
                   chunks = { "{}" } })
        local ev = compound_events(c)[1]
        assert.equals("API", ev.productType)
        assert.equals("agent_7", ev.metadata.agent_id)
    end)

    it("does not meter without a customer, or a request this plugin refused", function()
        local c = conf()
        proxy(c, { no_customer = true, chunks = fixture_chunks("openai-chat.json", 200) })
        assert.equals(0, #compound_events(c))
        local c2 = conf({ jwt_validation_enabled = true, jwt_issuer = "https://auth" })
        proxy(c2, { chunks = fixture_chunks("openai-chat.json", 200) })
        assert.equals(401, mock.response._exit.status)
        assert.equals(0, #compound_events(c2))
    end)

    it("does nothing with llm_usage_enabled off", function()
        local c = conf({ llm_usage_enabled = false })
        proxy(c, { chunks = fixture_chunks("openai-chat.json", 200) })
        assert.is_nil(mock.ctx.shared.aforo_llm)
        assert.equals(0, #compound_events(c))
        assert.equals(1, plain_count(c))
    end)

    it("keeps the response flowing and meters from headers when reading fails", function()
        local c = conf()
        local orig = llm.feed
        llm.feed = function() error("boom") end
        proxy(c, { headers = { ["Content-Type"] = "application/json", ["X-Aforo-Input-Tokens"] = "4" },
                   chunks = fixture_chunks("openai-chat.json", 200) })
        llm.feed = orig
        local evs = compound_events(c)
        assert.equals(1, #evs)
        assert.equals(4, evs[1].measurements[1].quantity)
        assert.equals(1, #evs[1].measurements)
    end)

    describe("delivery to the compound endpoint", function()
        local function push(c, n)
            local dest = compound_conf(c)
            local key = handler._buffer_key(dest)
            for i = 1, n do
                ngx.shared.aforo_buffer:rpush(key, cjson.encode({ correlationId = "id-" .. i, customerId = "c",
                    occurredAt = "t", measurements = { { metricName = "m", quantity = 1 } } }))
            end
            return dest, key
        end

        it("posts {events} to the compound path with the key, at most 500 a request", function()
            local c = conf()
            local dest, key = push(c, 1200)
            handler._flush_buffer(false, dest, false)
            assert.equals(3, #http_mock.requests)
            local sizes = {}
            for i, req in ipairs(http_mock.requests) do
                assert.equals(COMPOUND, req.url)
                assert.equals("sk_test_key", req.params.headers["X-API-Key"])
                sizes[i] = #cjson.decode(req.params.body).events
            end
            assert.same({ 500, 500, 200 }, sizes)
            assert.equals(0, ngx.shared.aforo_buffer:llen(key))
        end)

        it("resends a retryable event and drops a rejected one (enveloped results)", function()
            local c = conf()
            local dest, key = push(c, 3)
            http_mock.responses = { { status = 202, body = cjson.encode({ success = true, data = {
                results = {
                    { correlationId = "id-1", success = true, retryable = false },
                    { correlationId = "id-2", success = false, retryable = true },
                    { correlationId = "id-3", success = false, retryable = false, errors = { "Metric not found" } },
                } } }) } }
            handler._flush_buffer(false, dest, false)
            assert.equals(1, ngx.shared.aforo_buffer:llen(key))
            assert.equals("id-2", cjson.decode(ngx.shared.aforo_buffer.store[key][1]).correlationId)
            assert.equals(1, ngx.shared.aforo_cache.store["aforo_dropped:ingestor_rejected"])
        end)

        it("reads bare results too", function()
            local c = conf()
            local dest, key = push(c, 2)
            http_mock.responses = { { status = 202, body = cjson.encode({ results = {
                { success = true }, { retryable = true } } }) } }
            handler._flush_buffer(false, dest, false)
            assert.equals(1, ngx.shared.aforo_buffer:llen(key))
        end)

        it("falls back to the batch rules when results do not answer every event", function()
            local c = conf()
            local dest, key = push(c, 3)
            http_mock.responses = { { status = 202, body = cjson.encode({ data = { results = {
                { retryable = true } } } }) } }
            handler._flush_buffer(false, dest, false)
            assert.equals(0, ngx.shared.aforo_buffer:llen(key))
            assert.is_nil(ngx.shared.aforo_cache.store["aforo_dropped:ingestor_rejected"])
        end)

        it("keeps compound and plain events in separate buffers even on one URL", function()
            local c = conf()
            local same = { aforo_endpoint = ENDPOINT, api_key = c.api_key, tenant_id = c.tenant_id }
            local compound = { aforo_endpoint = ENDPOINT, api_key = c.api_key, tenant_id = c.tenant_id,
                               result_format = "compound" }
            assert.not_equals(handler._buffer_key(same), handler._buffer_key(compound))
            -- the plain key is what it was before 2.9.0
            assert.equals(handler._buffer_key(c), handler._buffer_key(same))
        end)
    end)
end)
