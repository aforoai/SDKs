-- Unit tests for aforo-metering Kong plugin
-- Run with: busted spec/

-- ── ngx / resty.http mocks ─────────────────────────────────────
-- Installed BEFORE requiring the handler so it binds to them. The shared dict
-- implements the list operations the event buffer relies on with OpenResty's
-- semantics (atomic per call; list ops on a non-list key fail).
local function new_shared_dict()
    -- Memory is modelled for lists, as the real dict behaves: each element
    -- takes a slab slot, pushes fail with "no memory" when the dict is full
    -- (they evict nothing), and free_space() reports what is left.
    local d = { store = {}, exp = {}, fail_push = false, cap = 10485760, used = 0 }
    local function slot(v)
        local n = #v + 48
        if n > 2048 then return math.ceil(n / 4096) * 4096 end
        local p = 16
        while p < n do p = p * 2 end
        return p
    end
    -- Expiry follows ngx.now(), so a test can move time forward.
    local free_scalar
    local function expired(self, k)
        local e = self.exp[k]
        if e and ngx.now() >= e then free_scalar(self, k); self.store[k] = nil; self.exp[k] = nil; return true end
        return false
    end
    -- Scalars take slab slots too. safe_set of an existing key into another
    -- size class frees the old value first and, with no room, then fails:
    -- the key is gone -- as the real shdict does.
    local function scalar_slot(k, v)
        return slot(tostring(k) .. tostring(v))
    end
    free_scalar = function(self, k)
        local v = self.store[k]
        if v ~= nil and not (type(v) == "table" and v.__list) then
            self.used = self.used - scalar_slot(k, v)
        end
    end
    function d:get(k) expired(self, k); return self.store[k] end
    function d:safe_set(k, v, ttl)
        expired(self, k)
        local old = self.store[k]
        if old ~= nil and type(old) == "table" and old.__list then return nil, "value not a list" end
        local new_slot = scalar_slot(k, v)
        if old ~= nil and scalar_slot(k, old) == new_slot then
            self.store[k] = v                                  -- same slot, in place
        else
            if old ~= nil then free_scalar(self, k); self.store[k] = nil; self.exp[k] = nil end
            if self.fail_push or self.used + new_slot > self.cap then return false, "no memory" end
            self.store[k] = v
            self.used = self.used + new_slot
        end
        self.exp[k] = (ttl and ttl > 0) and (ngx.now() + ttl) or nil
        return true
    end
    function d:safe_add(k, v, ttl)
        expired(self, k)
        if self.store[k] ~= nil then return false, "exists" end
        return self:safe_set(k, v, ttl)
    end
    -- set/add are only used by tests to arrange state: never refused.
    function d:set(k, v, ttl)
        free_scalar(self, k)
        self.store[k] = v
        self.used = self.used + scalar_slot(k, v)
        self.exp[k] = (ttl and ttl > 0) and (ngx.now() + ttl) or nil
        return true
    end
    function d:add(k, v, ttl)
        expired(self, k)
        if self.store[k] ~= nil then return false, "exists" end
        return self:set(k, v, ttl)
    end
    function d:ttl(k)
        expired(self, k)
        if self.store[k] == nil then return nil, "not found" end
        return self.exp[k] and (self.exp[k] - ngx.now()) or 0
    end
    function d:expire(k, ttl)
        expired(self, k)
        if self.store[k] == nil then return nil, "not found" end
        self.exp[k] = (ttl and ttl > 0) and (ngx.now() + ttl) or nil
        return true
    end
    function d:delete(k)
        local v = self.store[k]
        if type(v) == "table" and v.__list then
            for _, e in ipairs(v) do self.used = self.used - slot(e) end
        else
            free_scalar(self, k)
        end
        self.store[k] = nil
        self.exp[k] = nil
    end
    local function list(self, k, create)
        local v = self.store[k]
        if v == nil then
            if not create then return nil end
            v = { __list = true }; self.store[k] = v
        end
        if type(v) ~= "table" or not v.__list then return nil, "value not a list" end
        return v
    end
    local function room(self, v)
        if self.fail_push or self.used + slot(v) > self.cap then return false end
        return true
    end
    function d:rpush(k, v)
        if not room(self, v) then return nil, "no memory" end
        local l, err = list(self, k, true); if not l then return nil, err end
        l[#l + 1] = v; self.used = self.used + slot(v); return #l
    end
    function d:lpush(k, v)
        if not room(self, v) then return nil, "no memory" end
        local l, err = list(self, k, true); if not l then return nil, err end
        table.insert(l, 1, v); self.used = self.used + slot(v); return #l
    end
    function d:lpop(k)
        local l, err = list(self, k, false); if not l then return nil, err end
        local v = table.remove(l, 1)
        if v then self.used = self.used - slot(v) end
        if #l == 0 then self.store[k] = nil end
        return v
    end
    function d:rpop(k)
        local l, err = list(self, k, false); if not l then return nil, err end
        local v = table.remove(l)
        if v then self.used = self.used - slot(v) end
        if #l == 0 then self.store[k] = nil end
        return v
    end
    function d:llen(k)
        local l, err = list(self, k, false)
        if err then return nil, err end
        return l and #l or 0
    end
    function d:incr(k, v, init)
        local cur = self.store[k]
        if cur == nil then
            if init == nil then return nil, "not found" end
            cur = init
        end
        self.store[k] = cur + v
        return self.store[k]
    end
    function d:capacity() return self.cap end
    function d:free_space() return math.max(0, self.cap - self.used) end
    return d
end

_G.ngx = _G.ngx or {}
ngx.shared = { aforo_buffer = new_shared_dict() }
ngx.timers = {}
ngx.timer = {
    at = function(delay, fn, ...) table.insert(ngx.timers, { delay = delay, fn = fn, args = { ... } }); return true end,
    every = function(delay, fn, ...) table.insert(ngx.timers, { every = true, delay = delay, fn = fn, args = { ... } }); return true end,
}
ngx.now = function() return 1788268682.221 end
ngx.sleeps = {}
ngx.sleep = function(s) table.insert(ngx.sleeps, s) end
ngx.worker = ngx.worker or { pid = function() return 1 end }
ngx.worker.id = ngx.worker.id or function() return 0 end
ngx.escape_uri = ngx.escape_uri or function(s) return s end
-- Stand-in for ngx.md5: distinct inputs give distinct keys, which is all the
-- buffer and mappings keys need here.
ngx.md5 = ngx.md5 or function(s) return (s:gsub("[^%w]", "_")) end

-- resty.http mock: records every request and answers from a queue of
-- scripted responses ({status=...} or {err="timeout"}); default 202.
local http_mock = { requests = {}, responses = {} }
package.loaded["resty.http"] = {
    new = function()
        return {
            set_timeout = function(_, ms) http_mock.timeout = ms end,
            request_uri = function(_, url, params)
                table.insert(http_mock.requests, { url = url, params = params })
                if http_mock.on_request then http_mock.on_request(#http_mock.requests) end
                local r = table.remove(http_mock.responses, 1) or { status = 202 }
                if r.err then return nil, r.err end
                return { status = r.status, body = r.body or "", headers = r.headers or {} }
            end,
        }
    end,
}

local cjson = require("cjson.safe")
local handler = require("handler")

-- Minimal PDK mock.
-- Declared before it is assigned: the accessors below refer to mock_kong, and
-- inside its own table constructor a `local mock_kong = {...}` is not yet in
-- scope -- they resolved the nil global instead and every access-phase test
-- failed with "attempt to index global 'mock_kong'".
local mock_kong
mock_kong = {
    request = {
        _headers = {},
        get_header = function(name)
            return mock_kong.request._headers[name]
        end,
        get_headers = function()
            return mock_kong.request._headers
        end,
        get_method = function() return "GET" end,
        get_path = function() return "/v1/accounts/123" end,
        get_raw_body = function() return nil end,
        get_query = function() return {} end,
    },
    response = {
        get_status = function() return 200 end,
        -- Upstream response headers (X-Aforo-*), set per test.
        _headers = {},
        get_header = function(name)
            return mock_kong.response._headers[name]
        end,
        -- Records instead of exiting, as Kong's access phase does: exit only
        -- stores the response and the handler keeps running unless it returns.
        _exit = nil,
        _set_headers = {},
        exit = function(status, body, headers)
            mock_kong.response._exit = { status = status, body = body, headers = headers }
        end,
        set_header = function(name, value)
            mock_kong.response._set_headers[name] = value
        end,
    },
    client = {
        get_consumer = function() return nil end,
    },
    router = {
        get_service = function() return { name = "test-svc" } end,
        get_route = function() return { name = "test-route" } end,
    },
    ctx = { shared = {} },
    log = {
        info = function(...) end,
        warn = function(...) end,
        err = function(...) end,
        debug = function(...) end,
    },
    tools = {
        uuid = function() return "test-uuid" end,
    },
}

-- Replace global kong
_G.kong = mock_kong

describe("aforo-metering handler", function()

    before_each(function()
        mock_kong.request._headers = {}
        mock_kong.response._headers = {}
        mock_kong.ctx.shared = {}
    end)

    describe("access phase", function()

        it("stashes W3C trace context from request headers", function()
            mock_kong.request._headers = {
                ["traceparent"] = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
                ["tracestate"] = "congo=t61rcWkgMzE",
                ["x-trace-id"] = "legacy-trace-123",
                ["x-request-id"] = "req-456",
            }

            local conf = {}
            handler:access(conf)

            assert.is_not_nil(mock_kong.ctx.shared.aforo_trace)
            assert.equals(
                "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
                mock_kong.ctx.shared.aforo_trace.traceparent
            )
            assert.equals("congo=t61rcWkgMzE", mock_kong.ctx.shared.aforo_trace.tracestate)
            assert.equals("legacy-trace-123", mock_kong.ctx.shared.aforo_trace.xTraceId)
            assert.equals("req-456", mock_kong.ctx.shared.aforo_trace.xRequestId)
        end)

        it("stashes nil values when trace headers are absent", function()
            mock_kong.request._headers = {}

            local conf = {}
            handler:access(conf)

            assert.is_not_nil(mock_kong.ctx.shared.aforo_trace)
            assert.is_nil(mock_kong.ctx.shared.aforo_trace.traceparent)
            assert.is_nil(mock_kong.ctx.shared.aforo_trace.tracestate)
            assert.is_nil(mock_kong.ctx.shared.aforo_trace.xTraceId)
            assert.is_nil(mock_kong.ctx.shared.aforo_trace.xRequestId)
        end)
    end)

    -- ── Security regression tests ───────────────────────────────
    -- Lock in the 2026-04-23 IDOR fix (advisory findings #7-#10).
    -- These assertions must hold on every v2.x+ release.
    describe("resolve_customer_id (security regression)", function()

        it("prefers JWT customer_id over consumer identity", function()
            mock_kong.ctx.shared = {
                aforo_jwt_claims = { signature_verified = true, customer_id ="cust_from_jwt" }
            }
            local consumer = { username = "cust_from_consumer" }
            local headers = { ["x-customer-id"] = "cust_forged_header" }

            local result = handler._resolve_customer_id({}, consumer, headers)
            assert.equals("cust_from_jwt", result)
        end)

        it("IGNORES x-customer-id request header", function()
            mock_kong.ctx.shared = {}  -- no JWT
            local consumer = nil
            local headers = { ["x-customer-id"] = "cust_forged_header" }

            local result = handler._resolve_customer_id({}, consumer, headers)
            -- Header is IGNORED. Without JWT or consumer, returns nil.
            -- Must NEVER return "cust_forged_header".
            assert.is_nil(result)
        end)

        it("IGNORES ?customer_id= query parameter", function()
            mock_kong.ctx.shared = {}
            mock_kong.request.get_query = function()
                return { customer_id = "cust_forged_query" }
            end

            local result = handler._resolve_customer_id({ customer_id_source = "query_param" }, nil, {})
            -- customer_id_source="query_param" is no longer accepted.
            -- The legacy config value must never reach into the query string.
            assert.is_nil(result)

            mock_kong.request.get_query = function() return {} end  -- reset
        end)

        it("falls back to Kong consumer identity when no JWT", function()
            mock_kong.ctx.shared = {}
            local consumer = { custom_id = "consumer_custom_1" }

            local result = handler._resolve_customer_id({}, consumer, {})
            assert.equals("consumer_custom_1", result)
        end)

        it("IGNORES customer_id_source='header' legacy config", function()
            mock_kong.ctx.shared = {}
            local headers = { ["x-customer-id"] = "cust_forged" }

            local result = handler._resolve_customer_id(
                { customer_id_source = "header" }, nil, headers)
            -- customer_id_source="header" was removed from the schema
            -- one_of list 2026-04-23. A stale config that still carries
            -- the value must NOT cause the header to be trusted.
            assert.is_nil(result)
        end)
    end)
    -- ── Event buffer (shared-dict list) ─────────────────────────
    -- Locks in the 2026-09-21 fix: the buffer was a JSON array under one key,
    -- appended by get/decode/insert/set and drained by get/delete, so
    -- concurrent workers lost events. It is now a list touched only by atomic
    -- rpush / lpop / lpush / rpop.
    describe("event buffer", function()
        local dict
        local conf = {
            aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
            api_key = "sk_test_key",
            tenant_id = "tenant_1",
            default_metric = "api_calls",
            flush_count = 50,
            flush_interval_ms = 5000,
            exclude_paths = {},
            exclude_status_codes = {},
        }
        local BUFFER_KEY = handler._buffer_key(conf)

        local function log_request(customer_id)
            mock_kong.ctx.shared = { aforo_jwt_claims = { signature_verified = true, customer_id =customer_id } }
            handler:log(conf)
        end

        local function buffered()
            local l = dict.store[BUFFER_KEY]
            local out = {}
            for i = 1, (l and #l or 0) do out[i] = cjson.decode(l[i]) end
            return out
        end

        local function fill(n, prefix)
            for i = 1, n do
                dict:rpush(BUFFER_KEY, cjson.encode({ customerId = (prefix or "c") .. i }))
            end
        end

        local function sent_events(i)
            return cjson.decode(http_mock.requests[i].params.body).events
        end

        before_each(function()
            dict = new_shared_dict()
            ngx.shared.aforo_buffer = dict
            ngx.timers = {}
            http_mock.requests = {}
            http_mock.responses = {}
            http_mock.on_request = nil
        end)

        it("appends each event as its own list element with a single atomic push", function()
            -- Record every operation that touches the buffer key: the fix is
            -- precisely that no read-modify-write sequence remains.
            local ops = {}
            for _, name in ipairs({ "get", "set", "rpush", "lpush", "lpop", "rpop", "delete" }) do
                local orig = dict[name]
                dict[name] = function(self, k, ...)
                    if k == BUFFER_KEY then table.insert(ops, name) end
                    return orig(self, k, ...)
                end
            end

            log_request("cust_a")
            log_request("cust_b")
            log_request("cust_c")

            assert.same({ "rpush", "rpush", "rpush" }, ops)
            local events = buffered()
            assert.equals(3, #events)
            assert.equals("cust_a", events[1].customerId)
            assert.equals("cust_c", events[3].customerId)
            -- Only the first event, into an empty buffer, schedules the timed flush.
            assert.equals(1, #ngx.timers)
            assert.equals(5, ngx.timers[1].delay)
        end)

        it("schedules an immediate flush once flush_count events are buffered", function()
            fill(49)
            log_request("cust_50")
            -- The timed flush every non-empty buffer keeps pending, plus one immediate.
            assert.equals(2, #ngx.timers)
            assert.equals(5, ngx.timers[1].delay)
            assert.equals(0, ngx.timers[2].delay)
        end)

        it("caps the buffer at MAX_BUFFER_SIZE, dropping the newest, and still schedules a flush", function()
            fill(10000)
            log_request("cust_overflow")
            local events = buffered()
            assert.equals(10000, #events)
            assert.equals("c10000", events[10000].customerId)
            -- A full buffer must not stop flushing forever.
            assert.equals(2, #ngx.timers)
            assert.equals(0, ngx.timers[2].delay)
            -- ...but not one flush per dropped request.
            log_request("cust_overflow_2")
            assert.equals(2, #ngx.timers)
        end)

        it("flushes with X-API-Key alone and empties the buffer", function()
            fill(3)
            handler._flush_buffer(false, conf)

            assert.equals(1, #http_mock.requests)
            local headers = http_mock.requests[1].params.headers
            assert.equals("sk_test_key", headers["X-API-Key"])
            assert.is_nil(headers["Authorization"])
            assert.equals(3, #sent_events(1))
            assert.equals(0, #buffered())
        end)

        it("drains a backlog in batches the ingestor accepts (<= 1000)", function()
            fill(2500)
            handler._flush_buffer(false, conf)

            assert.equals(3, #http_mock.requests)
            assert.equals(1000, #sent_events(1))
            assert.equals(1000, #sent_events(2))
            assert.equals(500, #sent_events(3))
            assert.equals("c1", sent_events(1)[1].customerId)
            assert.equals("c2500", sent_events(3)[500].customerId)
            assert.equals(0, #buffered())
        end)

        it("drops a batch rejected with a permanent 4xx and keeps draining the rest", function()
            fill(1500)
            http_mock.responses = { { status = 422, body = "unprocessable" } }
            handler._flush_buffer(false, conf)

            -- One attempt for the rejected batch (no retry), one for the remainder.
            assert.equals(2, #http_mock.requests)
            assert.equals(500, #sent_events(2))
            assert.equals(0, #buffered())
        end)

        it("re-buffers on 5xx ahead of events that arrived during the attempt", function()
            fill(2, "old")
            http_mock.responses = { { status = 503 }, { status = 503 }, { status = 503 } }
            http_mock.on_request = function(n)
                if n == 1 then dict:rpush(BUFFER_KEY, cjson.encode({ customerId = "new1" })) end
            end
            handler._flush_buffer(false, conf)

            assert.equals(3, #http_mock.requests)
            local events = buffered()
            assert.equals(3, #events)
            assert.equals("old1", events[1].customerId)
            assert.equals("old2", events[2].customerId)
            assert.equals("new1", events[3].customerId)
        end)

        it("re-buffers on timeout and on 429, which invite a retry", function()
            fill(1)
            http_mock.responses = { { err = "timeout" }, { err = "timeout" }, { err = "timeout" } }
            handler._flush_buffer(false, conf)
            assert.equals(1, #buffered())

            http_mock.responses = { { status = 429 }, { status = 429 }, { status = 429 } }
            handler._flush_buffer(false, conf)
            assert.equals(1, #buffered())
        end)

        it("honours Retry-After on 429 and re-buffers past the cap", function()
            fill(1)
            ngx.sleeps = {}
            http_mock.responses = {
                { status = 429, headers = { ["Retry-After"] = "7" } },
                { status = 202 },
            }
            handler._flush_buffer(false, conf)
            assert.same({ 7 }, ngx.sleeps)
            assert.equals(0, #buffered())

            fill(1)
            ngx.sleeps = {}
            http_mock.requests = {}
            http_mock.responses = { { status = 429, headers = { ["Retry-After"] = "3600" } } }
            handler._flush_buffer(false, conf)
            -- No hour-long sleep inside the timer: one attempt, then re-buffered.
            assert.equals(1, #http_mock.requests)
            assert.same({}, ngx.sleeps)
            assert.equals(1, #buffered())
        end)

        it("keeps the oldest when a re-buffer would exceed MAX_BUFFER_SIZE", function()
            fill(10, "old")
            http_mock.responses = { { status = 500 }, { status = 500 }, { status = 500 } }
            http_mock.on_request = function(n)
                -- The buffer refills to the cap while the batch is in flight.
                if n == 1 then fill(10000, "new") end
            end
            handler._flush_buffer(false, conf)

            local events = buffered()
            assert.equals(10000, #events)
            assert.equals("old1", events[1].customerId)
            assert.equals("old10", events[10].customerId)
            assert.equals("new9990", events[10000].customerId)
        end)
    end)
    -- ── Delivery (2026-10-12) ───────────────────────────────────
    -- The metering-path review's findings, as tests of the fixed behaviour.
    describe("delivery", function()
        local dict
        local function conf(o)
            local c = {
                aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
                api_key = "sk_A", tenant_id = "tenantA",
                default_metric = "api_calls", flush_count = 50, flush_interval_ms = 5000,
                quantity_header = "X-Aforo-Quantity", metric_header = "X-Aforo-Metric",
                exclude_paths = {}, exclude_status_codes = { 401, 403, 429 },
            }
            for k, v in pairs(o or {}) do c[k] = v end
            return c
        end
        local function log(c, cust, headers, response_headers)
            mock_kong.request._headers = headers or {}
            mock_kong.response._headers = response_headers or {}
            mock_kong.ctx.shared = { aforo_jwt_claims = { signature_verified = true, customer_id =cust or "cust_a" } }
            handler:log(c)
        end
        local function raw(c)
            return dict.store[handler._buffer_key(c)] or {}
        end
        local function buffered(c)
            local out = {}
            for i, e in ipairs(raw(c)) do out[i] = cjson.decode(e) end
            return out
        end
        local function sent(i) return cjson.decode(http_mock.requests[i].params.body).events end
        local function run(t) t.fn(false, unpack(t.args)) end
        local function timers_at(delay)
            local n = 0
            for _, t in ipairs(ngx.timers) do if t.delay == delay then n = n + 1 end end
            return n
        end
        local function customers_delivered()
            local out = {}
            for i, r in ipairs(http_mock.requests) do
                if r.status == 202 then
                    for _, e in ipairs(sent(i)) do out[#out + 1] = e.customerId end
                end
            end
            table.sort(out)
            return out
        end
        -- Answer each POST by looking at what it carries.
        local function respond_by_body(fn)
            http_mock.on_request = function(n)
                local status = fn(http_mock.requests[n].params.body)
                http_mock.requests[n].status = status
                table.insert(http_mock.responses, 1, { status = status })
            end
        end

        before_each(function()
            dict = new_shared_dict()
            ngx.shared.aforo_buffer = dict
            ngx.timers, ngx.sleeps = {}, {}
            http_mock.requests, http_mock.responses, http_mock.on_request = {}, {}, nil
        end)

        it("keeps a timed flush pending after a failed flush, so low traffic still drains", function()
            local c = conf()
            log(c, "c1"); log(c, "c2"); log(c, "c3")
            assert.equals(1, #ngx.timers)
            http_mock.responses = { { status = 503 }, { status = 503 }, { status = 503 } }
            run(table.remove(ngx.timers, 1))
            assert.equals(3, #buffered(c))
            -- Already rescheduled: no need to wait for flush_count more requests.
            assert.equals(1, #ngx.timers)
            assert.equals(5, ngx.timers[1].delay)
            run(table.remove(ngx.timers, 1))      -- ingestor healthy again
            assert.equals(0, #buffered(c))
            assert.equals(3, #sent(4))
        end)

        it("runs at most one immediate flush per buffer, and none during backoff", function()
            local c = conf({ flush_count = 5 })
            local k = handler._buffer_key(c)
            dict:set(k .. ":lock", true)          -- a flush is running in another worker
            for i = 1, 200 do log(c, "c" .. i) end
            assert.equals(1, #ngx.timers)         -- just the pending timed flush
            assert.equals(0, timers_at(0))
            dict:delete(k .. ":lock")
            for i = 201, 400 do log(c, "c" .. i) end
            assert.equals(1, timers_at(0))        -- one immediate flush, not one per request

            ngx.timers = {}
            dict:delete(k .. ":kick")
            dict:set(k .. ":backoff", true)       -- the last flush failed
            for i = 401, 450 do log(c, "c" .. i) end
            assert.equals(0, timers_at(0))
        end)

        it("an immediate flush that finds a flush running leaves it alone", function()
            local c = conf({ flush_count = 1 })
            log(c, "c1")
            local kick
            for _, t in ipairs(ngx.timers) do if t.delay == 0 then kick = t end end
            dict:set(handler._buffer_key(c) .. ":lock", true)
            run(kick)
            assert.equals(0, #http_mock.requests)
            assert.equals(1, #buffered(c))
        end)

        it("makes one quick send when the worker is exiting, and keeps what fails", function()
            local c = conf()
            log(c, "c1"); log(c, "c2")
            local t = table.remove(ngx.timers, 1)
            t.fn(true, unpack(t.args))            -- premature: reload / shutdown
            assert.equals(1, #http_mock.requests)
            assert.equals(2, #sent(1))
            assert.equals(0, #buffered(c))

            log(c, "c3")
            http_mock.responses = { { status = 503 } }
            handler._flush_buffer(true, c)
            assert.equals(2, #http_mock.requests) -- one attempt, no retries
            assert.same({}, ngx.sleeps)
            assert.equals(1, #buffered(c))
        end)

        it("flushes each plugin instance's events with its own key and endpoint", function()
            local A = conf()
            local B = conf({ api_key = "sk_B", tenant_id = "tenantB",
                             aforo_endpoint = "http://ingestor-b.test/v1/ingest/batch" })
            log(A, "cust_of_A"); log(B, "cust_of_B")
            assert.equals(2, #ngx.timers)
            run(table.remove(ngx.timers, 1)); run(table.remove(ngx.timers, 1))
            assert.equals(2, #http_mock.requests)
            local by_url = {}
            for i, r in ipairs(http_mock.requests) do by_url[r.url] = { r = r, events = sent(i) } end
            local a, b = by_url["http://ingestor.test/v1/ingest/batch"], by_url["http://ingestor-b.test/v1/ingest/batch"]
            assert.equals("sk_A", a.r.params.headers["X-API-Key"])
            assert.equals("tenantA", a.r.params.headers["X-Tenant-Id"])
            assert.equals(1, #a.events)
            assert.equals("cust_of_A", a.events[1].customerId)
            assert.equals("sk_B", b.r.params.headers["X-API-Key"])
            assert.equals("tenantB", b.r.params.headers["X-Tenant-Id"])
            assert.equals(1, #b.events)
            assert.equals("cust_of_B", b.events[1].customerId)
        end)

        it("keeps the batch on 401, 403 and 404, without a retry storm", function()
            for _, status in ipairs({ 401, 403, 404 }) do
                dict = new_shared_dict(); ngx.shared.aforo_buffer = dict
                http_mock.requests = {}
                local c = conf()
                log(c, "c1"); log(c, "c2")
                http_mock.responses = { { status = status, body = '{"title":"Unauthorized"}' } }
                handler._flush_buffer(false, c)
                assert.equals(1, #http_mock.requests)
                assert.equals(2, #buffered(c))
            end
        end)

        it("re-sends only the events a 202 says could not be stored (bare shape, no envelope)", function()
            local c = conf()
            log(c, "c1"); log(c, "c2"); log(c, "c3")
            http_mock.responses = { { status = 202, body = '{"accepted":1,"duplicates":0,"failed":2,"errors":['
                .. '{"index":0,"message":"The event could not be stored: connection refused"},'
                .. '{"index":2,"message":"metricName Metric name is required"}]}' } }
            handler._flush_buffer(false, c)
            local left = buffered(c)
            assert.equals(1, #left)
            assert.equals("c1", left[1].customerId)
        end)

        -- The ingestor's real 202 (KongBatchResponseShapeTest): the platform
        -- envelope, per-event errors under data.errors, none at the top level.
        local function envelope(accepted, failed, errors)
            return cjson.encode({ success = true, data = { accepted = accepted, duplicates = 0,
                                                           failed = failed, errors = errors } })
        end
        local function capture_errs()
            local errs, orig = {}, mock_kong.log.err
            mock_kong.log.err = function(...)
                local parts = {}
                for i = 1, select("#", ...) do parts[i] = tostring((select(i, ...))) end
                errs[#errs + 1] = table.concat(parts)
            end
            return errs, function() mock_kong.log.err = orig end
        end

        it("reads per-event errors inside the envelope: accepted and failed in one batch", function()
            local c = conf()
            log(c, "c1"); log(c, "c2"); log(c, "c3")
            local errs, restore = capture_errs()
            http_mock.responses = { { status = 202, body = envelope(2, 1, {
                { index = 2, message = "Quota exceeded for metric 'api_calls': 2/2 MONTHLY limit reached (HARD_LIMIT)" } }) } }
            handler._flush_buffer(false, c)
            restore()
            assert.equals(0, #buffered(c))     -- two stored, one dropped: nothing left to send
            assert.equals(1, #errs)
            assert.truthy(errs[1]:find("rejected 1 of 3 event(s)", 1, true))
            assert.truthy(errs[1]:find("dropped", 1, true))
            assert.truthy(errs[1]:find("Quota exceeded for metric 'api_calls'", 1, true))
        end)

        it("re-sends, alone, an event the envelope says could not be stored", function()
            local c = conf()
            log(c, "c1"); log(c, "c2"); log(c, "c3")
            http_mock.responses = {
                { status = 202, body = envelope(2, 1, {
                    { index = 1, message = "The event could not be stored: deadlock detected" } }) },
                { status = 202, body = envelope(1, 0, {}) },
            }
            handler._flush_buffer(false, c)
            local left = buffered(c)
            assert.equals(1, #left)
            assert.equals("c2", left[1].customerId)
            -- The next flush sends that one event, not the batch again.
            handler._flush_buffer(false, c)
            assert.equals(2, #http_mock.requests)
            local resent = sent(2)
            assert.equals(1, #resent)
            assert.equals("c2", resent[1].customerId)
            assert.equals(0, #buffered(c))
        end)

        it("drops, with the count and the reason, an event the envelope rejects for good", function()
            local c = conf()
            log(c, "c1"); log(c, "c2")
            local errs, restore = capture_errs()
            http_mock.responses = { { status = 202, body = envelope(0, 2, {
                { index = 0, message = "Quota exceeded for metric 'api_calls' (HARD_LIMIT)" },
                { index = 1, message = "Unknown metric 'nope'" } }) } }
            handler._flush_buffer(false, c)
            restore()
            assert.equals(1, #http_mock.requests)
            assert.equals(0, #buffered(c))
            assert.truthy(errs[1]:find("rejected 2 of 2 event(s) in a batch; dropped, not retried", 1, true))
            assert.truthy(errs[1]:find("Unknown metric 'nope'", 1, true))
        end)

        it("treats an envelope without errors, or with null data, as all stored", function()
            local c = conf()
            log(c, "c1"); log(c, "c2")
            http_mock.responses = {
                { status = 202, body = '{"success":true,"data":{"accepted":2,"failed":0,"errors":null}}' },
            }
            handler._flush_buffer(false, c)
            assert.equals(0, #buffered(c))
            log(c, "c3")
            http_mock.responses = { { status = 202, body = '{"success":true,"data":null}' } }
            handler._flush_buffer(false, c)
            assert.equals(0, #buffered(c))
        end)

        it("bisects a batch the ingestor answers 400, so one bad event costs only itself", function()
            local c = conf()
            for i = 1, 8 do log(c, "c" .. i) end
            respond_by_body(function(body) return body:find('"c5"', 1, true) and 400 or 202 end)
            handler._flush_buffer(false, c)
            assert.same({ "c1", "c2", "c3", "c4", "c6", "c7", "c8" }, customers_delivered())
            assert.equals(0, #buffered(c))
            assert.is_true(#http_mock.requests <= 7)  -- log2(8) levels, not one POST per event
        end)

        it("splits a batch the ingestor answers 413", function()
            local c = conf()
            for i = 1, 4 do log(c, "c" .. i) end
            respond_by_body(function(body)
                local _, n = body:gsub('"customerId"', "")
                return n > 2 and 413 or 202
            end)
            handler._flush_buffer(false, c)
            assert.same({ "c1", "c2", "c3", "c4" }, customers_delivered())
        end)

        it("drops a single event the ingestor answers 400, with the reason", function()
            local c = conf()
            log(c, "c1")
            http_mock.responses = { { status = 400, body = "Invalid UTF-8" } }
            handler._flush_buffer(false, c)
            assert.equals(1, #http_mock.requests)
            assert.equals(0, #buffered(c))
        end)

        it("gives every AGENTIC_API event a traceId the client can neither withhold nor choose", function()
            -- AGENTIC_API bills per trace (goal): a client that could pick the
            -- trace could fold every goal into one by repeating a traceparent.
            local c = conf({ product_type = "AGENTIC_API", trace_id_header = "X-Aforo-Trace-Id" })
            local tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
            ngx.var = { request_id = "kongreq1" }
            log(c, "c1")
            log(c, "c2", { traceparent = tp, ["x-trace-id"] = "legacy-1" })
            log(c, "c3", { traceparent = tp }, { ["X-Aforo-Trace-Id"] = "goal-42" })
            -- Present but unusable: skipped, not billed as a one-request goal.
            log(c, "c4", nil, { ["X-Aforo-Trace-Id"] = string.rep("t", 129) })
            ngx.var = nil
            local evs = buffered(c)
            local ids = {}
            for i, e in ipairs(evs) do ids[i] = e.traceId end
            assert.same({ "kongreq1", "kongreq1", "goal-42" }, ids)
            -- The client's trace context is still recorded, for correlation only.
            assert.equals(tp, evs[2].trace.traceparent)
            assert.equals("legacy-1", evs[2].trace.xTraceId)
        end)

        it("caches central mappings per tenant", function()
            local url = "http://catalog/internal/v1/metrics/gateway-mappings"
            local A = conf({ mappings_url = url })
            local B = conf({ tenant_id = "tenantB", api_key = "sk_B", mappings_url = url })
            dict:set(handler._mappings_key(A), cjson.encode({ { matchType = "PREFIX", value = "/v1/accounts",
                                                                 metricName = "tenantA_metric" } }))
            dict:set(handler._mappings_key(A) .. ":at", ngx.now())
            log(A, "a"); log(B, "b")
            assert.equals("tenantA_metric", buffered(A)[1].metricName)
            assert.equals("api_calls", buffered(B)[1].metricName)
        end)

        -- G324 (2.8.3): each worker decodes the mappings JSON once and again
        -- only when the string in shared memory changes. The cache is module
        -- state that outlives a test, so each test uses its own tenant.
        describe("decoded mappings cache (G324)", function()
            local url = "http://catalog/internal/v1/metrics/gateway-mappings"
            local function rules(metric)
                return cjson.encode({ { matchType = "PREFIX", value = "/v1/accounts", metricName = metric } })
            end
            -- cjson.decode calls on `raw` (or on any mappings JSON) while fn runs.
            local function decodes_of(raw, fn)
                local orig, n = cjson.decode, 0
                cjson.decode = function(s, ...)
                    if type(s) == "string" and (s == raw or (raw == nil and s:find('"matchType"', 1, true))) then
                        n = n + 1
                    end
                    return orig(s, ...)
                end
                local ok, err = pcall(fn)
                cjson.decode = orig
                assert(ok, err)
                return n
            end
            local function metrics(c)
                local out = {}
                for i, e in ipairs(buffered(c)) do out[i] = e.metricName end
                return out
            end

            it("decodes once across requests", function()
                local c = conf({ tenant_id = "g324-once", mappings_url = url })
                local raw = rules("m1")
                dict:set(handler._mappings_key(c), raw)
                assert.equals(1, decodes_of(raw, function()
                    for i = 1, 5 do log(c, "c" .. i) end
                end))
                assert.same({ "m1", "m1", "m1", "m1", "m1" }, metrics(c))
            end)

            it("decodes again after the table in shared memory changes", function()
                local c = conf({ tenant_id = "g324-change", mappings_url = url })
                local key = handler._mappings_key(c)
                dict:set(key, rules("m1"))
                assert.equals(1, decodes_of(nil, function() log(c, "a"); log(c, "b") end))
                dict:set(key, rules("m2"))                -- a refresh stored a new table
                assert.equals(1, decodes_of(nil, function() log(c, "c"); log(c, "d") end))
                assert.same({ "m1", "m1", "m2", "m2" }, metrics(c))
            end)

            it("copes with a missing, deleted or unreadable table", function()
                local c = conf({ tenant_id = "g324-gone", mappings_url = url })
                local key = handler._mappings_key(c)
                log(c, "a")                               -- never fetched
                dict:set(key, rules("m1"))
                log(c, "b")
                dict:delete(key)                          -- evicted or flushed
                log(c, "c")
                dict:set(key, "not json")
                assert.equals(1, decodes_of("not json", function() log(c, "d"); log(c, "e") end))
                dict:set(key, rules("m1"))                -- the same table as before the delete
                log(c, "f")
                assert.same({ "api_calls", "m1", "api_calls", "api_calls", "api_calls", "m1" }, metrics(c))
            end)

            it("keeps one table per tenant and mappings_url", function()
                local A = conf({ tenant_id = "g324-a", mappings_url = url })
                local B = conf({ tenant_id = "g324-b", mappings_url = url })
                local A2 = conf({ tenant_id = "g324-a", mappings_url = url .. "?v=2" })
                dict:set(handler._mappings_key(A), rules("metric_a"))
                dict:set(handler._mappings_key(B), rules("metric_b"))
                dict:set(handler._mappings_key(A2), rules("metric_a2"))
                assert.equals(3, decodes_of(nil, function()
                    for _ = 1, 3 do log(A, "a"); log(B, "b"); log(A2, "a2") end
                end))
                -- A and A2 share one event buffer (same endpoint, tenant and key).
                assert.same({ "metric_a", "metric_a2", "metric_a", "metric_a2", "metric_a", "metric_a2" },
                    metrics(A))
                assert.same({ "metric_b", "metric_b", "metric_b" }, metrics(B))
            end)
        end)

        it("drops unusable client values instead of poisoning the batch", function()
            local c = conf()
            local orig = mock_kong.request.get_path
            mock_kong.request.get_path = function() return "/caf\233/\0x " .. string.rep("p", 600) end
            log(c, "c1", {
                traceparent = "00-\255\254-bad",
                ["x-trace-id"] = { "first", "second" },     -- a repeated header
                ["x-request-id"] = string.rep("x", 500),
                tracestate = "vendor=1",
            })
            mock_kong.request.get_path = orig
            local encoded = raw(c)[1]
            assert.is_nil(encoded:find("[\128-\255]"), "malformed bytes reached the batch body")
            local e = cjson.decode(encoded)
            assert.is_nil(e.trace.traceparent)
            assert.equals("first", e.trace.xTraceId)
            assert.is_nil(e.trace.xRequestId)
            assert.equals("vendor=1", e.trace.tracestate)
            -- Only the malformed byte and the control character are escaped.
            assert.equals(512, #e.endpointPath)
            assert.equals("/caf%E9/%00x ppp", e.endpointPath:sub(1, 16))
        end)

        it("keeps valid Unicode unchanged: paths, tool names, metric names, customer ids", function()
            local c = conf({ mcp_enabled = true })
            local orig_path, orig_method = mock_kong.request.get_path, mock_kong.request.get_method
            mock_kong.request.get_path = function() return "/café/ü" end
            log(c, "kündin", nil, { ["X-Aforo-Metric"] = "nachrichten_gesendet_ü" })
            mock_kong.request.get_method = function() return "POST" end
            mock_kong.ctx.shared = { aforo_jwt_claims = { signature_verified = true, customer_id ="cust_a" },
                aforo_raw_body = '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"t b é","_meta":{"agent_id":"a1"}}}' }
            mock_kong.request._headers, mock_kong.response._headers = {}, {}
            handler:log(c)
            mock_kong.request.get_path, mock_kong.request.get_method = orig_path, orig_method
            local evs = buffered(c)
            assert.equals("/café/ü", evs[1].endpointPath)
            assert.equals("nachrichten_gesendet_ü", evs[1].metricName)
            assert.equals("kündin", evs[1].customerId)
            assert.equals("t b é", evs[2].toolName)
        end)

        it("counts identity limits in characters as the ingestor does, not bytes", function()
            local c = conf()
            log(c, string.rep("\195\169", 40))            -- 'é' x 40: 40 characters, 80 bytes
            log(c, string.rep("\240\159\152\128", 32))    -- 32 emoji: 64 UTF-16 units -- at the limit
            log(c, string.rep("\240\159\152\128", 33))    -- 66 units: over customerId's 64
            log(c, "bad\255id")                           -- not text: would poison the batch
            local ids = {}
            for i, e in ipairs(buffered(c)) do ids[i] = #e.customerId end
            assert.same({ 80, 128 }, ids)
        end)

        it("skips the event when an upstream identity header is present but unusable", function()
            local c = conf({ product_type = "AI_AGENT", agent_id = "default-agent",
                             agent_id_header = "X-Aforo-Agent-Id", session_id_header = "X-Aforo-Session-Id" })
            local long_agent = "support-agent-production-eu-west-1-v2"   -- 37 characters
            log(c, "c1", nil, { ["X-Aforo-Agent-Id"] = long_agent })
            log(c, "c2", nil, { ["X-Aforo-Session-Id"] = "sess\1ion" })
            log(conf(), "c3", nil, { ["X-Aforo-Metric"] = "sms\255sent" })
            assert.equals(0, #buffered(c))
            assert.equals(0, #buffered(conf()))
            -- Absent headers still fall back as designed.
            log(c, "c4")
            assert.equals("default-agent", buffered(c)[1].agentId)
        end)

        it("with mcp_meter_non_tool_calls, also meters the other messages of a mixed batch", function()
            local c = conf({ mcp_enabled = true, mcp_meter_non_tool_calls = true })
            local orig_method = mock_kong.request.get_method
            mock_kong.request.get_method = function() return "POST" end
            mock_kong.request._headers, mock_kong.response._headers = {}, {}
            mock_kong.ctx.shared = { aforo_jwt_claims = { signature_verified = true, customer_id ="cust_a" }, aforo_raw_body = cjson.encode({
                { jsonrpc = "2.0", id = 1, method = "tools/list" },
                { jsonrpc = "2.0", id = 2, method = "tools/call", params = { name = "search" } },
            }) }
            handler:log(c)
            mock_kong.request.get_method = orig_method
            local evs = buffered(c)
            assert.equals(2, #evs)
            assert.equals("search", evs[1].toolName)
            assert.equals("api_calls", evs[2].metricName)
            assert.is_nil(evs[2].toolName)
        end)

        it("rounds quantity to the ingestor's 6 decimals and skips what rounds to 0", function()
            local c = conf()
            log(c, "c1", nil, { ["X-Aforo-Quantity"] = "0.3333333" })
            log(c, "c2", nil, { ["X-Aforo-Quantity"] = "0.0000001" })
            log(c, "c3", nil, { ["X-Aforo-Quantity"] = "1e15" })
            local evs = buffered(c)
            assert.equals(1, #evs)
            assert.equals(0.333333, evs[1].quantity)
        end)

        -- ── review 2: delivery ──────────────────────────────────
        -- ── review 4: buffers never move; one key, one buffer ─────
        local function keys_used()
            local out = {}
            for i, r in ipairs(http_mock.requests) do
                local ids = {}
                for _, e in ipairs(sent(i)) do ids[#ids + 1] = e.customerId end
                out[#out + 1] = r.params.headers["X-API-Key"] .. ":" .. table.concat(ids, ",")
            end
            return out
        end

        it("delivers two instances with different keys each with its own key", function()
            local A = conf({ api_key = "sk_a", __plugin_id = "plugin-A" })
            local B = conf({ api_key = "sk_b", __plugin_id = "plugin-B" })
            log(A, "a1"); log(B, "b1"); log(A, "a2")
            for _, t in ipairs(ngx.timers) do run(t) end
            table.sort(http_mock.requests, function(x, y) return x.params.headers["X-API-Key"] < y.params.headers["X-API-Key"] end)
            assert.same({ "sk_a:a1,a2", "sk_b:b1" }, keys_used())
        end)

        it("keeps events refused under the old key with that key after a rotation; new ones use the new key", function()
            local old = conf({ api_key = "sk_old", __plugin_id = "plugin-1" })
            local new = conf({ api_key = "sk_new", __plugin_id = "plugin-1" })
            log(old, "o1"); log(old, "o2")
            http_mock.responses = { { status = 401 } }
            handler._flush_buffer(false, old)                -- refused: held under sk_old
            log(new, "n1")                                    -- the rotated config
            http_mock.requests = {}
            http_mock.responses = { { status = 202 }, { status = 401 } }
            handler._flush_buffer(false, new)
            handler._flush_buffer(false, old)
            assert.same({ "sk_new:n1", "sk_old:o1,o2" }, keys_used())   -- never crossed
            assert.equals(2, #buffered(old))                  -- still waiting for sk_old
            -- If the old key works again, they go out with it.
            http_mock.responses = { { status = 202 } }
            handler._flush_buffer(false, old)
            assert.equals(0, #buffered(old))
            assert.equals("sk_old", http_mock.requests[#http_mock.requests].params.headers["X-API-Key"])
        end)

        it("never moves buffered events when tenant_id or aforo_endpoint changes", function()
            local stg = conf({ api_key = "sk_stg", tenant_id = "tenant-staging",
                               aforo_endpoint = "http://staging/v1/ingest/batch", __plugin_id = "plugin-1" })
            local prd = conf({ api_key = "sk_prd", tenant_id = "tenant-prod",
                               aforo_endpoint = "http://prod/v1/ingest/batch", __plugin_id = "plugin-1" })
            log(stg, "s1"); log(prd, "p1")
            handler._flush_buffer(false, prd)
            assert.equals(1, #http_mock.requests)
            assert.equals("http://prod/v1/ingest/batch", http_mock.requests[1].url)
            assert.same({ "sk_prd:p1" }, keys_used())
            assert.equals(1, #buffered(stg))
        end)

        it("does not grow the registry across reloads that give the plugin a new id", function()
            for i = 1, 11 do
                log(conf({ api_key = "sk_a", __plugin_id = "random-id-" .. i }), "c" .. i)
            end
            assert.equals(1, dict:llen("aforo:registry"))
            assert.equals(11, #buffered(conf({ api_key = "sk_a" })))
        end)

        it("prunes empty buffers whose settings expired from the registry", function()
            local A = conf({ api_key = "sk_a" })
            local B = conf({ api_key = "sk_b" })
            log(A, "a1"); log(B, "b1")
            handler._flush_buffer(false, A)                  -- A is empty now
            dict:delete(handler._buffer_key(A) .. ":conf")   -- and its settings expired
            handler._rearm(false)
            local reg = {}
            for i, k in ipairs(dict.store["aforo:registry"]) do reg[i] = k end
            assert.same({ handler._buffer_key(B) }, reg)
        end)

        it("backs off a refused destination exponentially, at most 5 minutes, and resets on a 2xx", function()
            local c = conf({ flush_interval_ms = 5000 })
            local k = handler._buffer_key(c)
            log(c, "c1")
            local delays = {}
            for _ = 1, 8 do
                ngx.timers = {}
                http_mock.responses = { { status = 401 } }
                dict:delete(k .. ":pending")
                handler._flush_buffer(false, c)
                delays[#delays + 1] = ngx.timers[#ngx.timers].delay
            end
            assert.same({ 10, 20, 40, 80, 160, 300, 300, 300 }, delays)
            ngx.timers = {}
            http_mock.responses = { { status = 202 } }
            log(c, "c2"); dict:delete(k .. ":pending")
            handler._flush_buffer(false, c)
            assert.is_nil(dict:get(k .. ":held_n"))
            log(c, "c3")
            assert.equals(5, ngx.timers[#ngx.timers].delay)
        end)

        it("marks a destination failing at its first failed attempt, until a 2xx", function()
            local c = conf()
            local k = handler._buffer_key(c)
            log(c, "c1")
            local seen
            http_mock.responses = { { status = 503 }, { status = 503 }, { status = 503 } }
            http_mock.on_request = function(n) if n == 2 then seen = dict:get(k .. ":failing") end end
            handler._flush_buffer(false, c)
            assert.is_true(seen, "not marked failing before the retries were over")
            assert.is_true(dict:ttl(k .. ":failing") >= 480)
            http_mock.on_request = nil
            http_mock.responses = { { status = 202 } }
            handler._flush_buffer(false, c)
            assert.is_nil(dict:get(k .. ":failing"))
        end)

        it("never refuses a healthy destination while a failing one has events to give up", function()
            dict.cap = 128 * 1024
            local Y = conf({ api_key = "sk_y", flush_count = 100000 })
            local X = conf({ api_key = "sk_x", flush_count = 100000 })
            while dict:free_space() > 600 do log(Y, "y") end
            dict:set(handler._buffer_key(Y) .. ":failing", true)
            local refused, pushed = 0, 0
            local i = 0
            while #buffered(Y) > 0 do                       -- while Y has anything to give up
                i = i + 1
                local before = #buffered(X)
                log(X, "x" .. i)
                pushed = pushed + 1
                if #buffered(X) == before then refused = refused + 1 end
            end
            assert.is_true(pushed > 100)
            assert.equals(0, refused)
        end)

        it("reports exactly how many events a re-buffer kept and dropped", function()
            dict.cap = 96 * 1024
            local c = conf({ flush_count = 100000 })
            for i = 1, 40 do log(c, "old" .. i) end
            local errs = {}
            local orig = mock_kong.log.err
            mock_kong.log.err = function(...) errs[#errs + 1] = table.concat({ ... }) end
            http_mock.responses = { { status = 503 }, { status = 503 }, { status = 503 } }
            http_mock.on_request = function(n)
                if n == 1 then while dict:free_space() > 300 do log(c, "new") end end
            end
            local before_new
            handler._flush_buffer(false, c)
            mock_kong.log.err = orig
            local left = buffered(c)
            local old_left, new_left = 0, 0
            for _, e in ipairs(left) do if e.customerId:find("^old") then old_left = old_left + 1 else new_left = new_left + 1 end end
            local line
            for _, l in ipairs(errs) do if l:find("put back", 1, true) then line = l end end
            assert.is_not_nil(line)
            local kept = tonumber(line:match("(%d+) of 40 event%(s%) put back"))
            assert.equals(old_left, kept)
        end)

        it("never strands events: settings outlive every event, and expired events are dropped with a log", function()
            assert.is_true(handler._conf_ttl > handler._max_event_age + 3600)
            local now0 = ngx.now()
            local orig_now = ngx.now
            local c = conf()
            log(c, "c1")
            local errs = {}
            local orig_err = mock_kong.log.err
            mock_kong.log.err = function(...) errs[#errs + 1] = table.concat({ ... }) end
            -- 72 h and a minute later, with no traffic in between:
            ngx.now = function() return now0 + handler._max_event_age + 60 end
            assert.is_not_nil(dict:get(handler._buffer_key(c) .. ":conf"))   -- settings still there
            run(table.remove(ngx.timers, 1))
            ngx.now, mock_kong.log.err = orig_now, orig_err
            assert.equals(0, #http_mock.requests)                  -- nothing the ingestor would refuse
            assert.equals(0, #buffered(c))
            local said = false
            for _, l in ipairs(errs) do if l:find("older than 72 hours", 1, true) then said = true end end
            assert.is_true(said)
        end)

        it("re-arms a timed flush after a worker exit (reload)", function()
            local c = conf()
            log(c, "c1")
            local t = table.remove(ngx.timers, 1)
            http_mock.responses = { { status = 503 } }
            t.fn(true, unpack(t.args))               -- premature: worker exiting; send fails, kept
            assert.equals(1, #buffered(c))
            ngx.timers = {}                          -- new worker: no timers survive
            log(c, "c2")
            assert.equals(1, #ngx.timers, "no timed flush armed")
        end)

        it("re-arms flushes on worker 0 with no traffic at all", function()
            local c = conf()
            log(c, "c1")
            local k = handler._buffer_key(c)
            ngx.timers = {}
            dict:delete(k .. ":pending")             -- the timer died with its worker
            handler:init_worker()
            assert.equals(1, #ngx.timers)
            assert.is_true(ngx.timers[1].every)
            local every = table.remove(ngx.timers, 1)
            every.fn(false)
            assert.equals(1, #ngx.timers)            -- a timed flush for the stranded buffer
            run(table.remove(ngx.timers, 1))
            assert.equals(0, #buffered(c))
        end)

        it("keeps at most the newest 500 events for a destination the ingestor refuses", function()
            local c = conf({ flush_count = 100000 })
            for i = 1, 1200 do log(c, "c" .. i) end
            http_mock.responses = { { status = 401 } }
            handler._flush_buffer(false, c)
            local left = buffered(c)
            assert.equals(500, #left)
            assert.equals("c701", left[1].customerId)
            assert.equals("c1200", left[500].customerId)
            log(c, "c1201")                           -- full: the oldest makes room
            left = buffered(c)
            assert.equals(500, #left)
            assert.equals("c702", left[1].customerId)
            assert.equals("c1201", left[500].customerId)
        end)

        it("drops events older than 72 hours when the ingestor refuses the destination", function()
            local c = conf()
            local k = handler._buffer_key(c)
            dict:rpush(k, cjson.encode({ customerId = "old", occurredAt = "2026-08-01T00:00:00.000Z" }))
            log(c, "fresh")
            http_mock.responses = { { status = 403 } }
            handler._flush_buffer(false, c)
            local left = buffered(c)
            assert.equals(1, #left)
            assert.equals("fresh", left[1].customerId)
        end)

        it("never lets a refused destination stop a healthy one from buffering", function()
            dict.cap = 256 * 1024                     -- a small dict
            local A = conf({ flush_count = 100000 })
            local B = conf({ tenant_id = "tenantB", api_key = "sk_B", flush_count = 100000,
                             aforo_endpoint = "http://ingestor-b.test/v1/ingest/batch" })
            for i = 1, 600 do log(A, "a" .. i) end    -- A fills the dict to the brim
            local a_before = #buffered(A)
            assert.is_true(a_before < 600)
            dict:set(handler._buffer_key(A) .. ":held", true)   -- A's key is refused (401)
            for i = 1, 100 do log(B, "b" .. i) end
            assert.equals(100, #buffered(B))          -- B lost nothing
            assert.is_true(#buffered(A) < a_before)   -- A made the room
            -- A refused destination gets no room at others' expense: with the
            -- dict full of B's events, A's push evicts none of them.
            while dict:free_space() > 1024 do log(B, "b_fill") end
            local b_now = #buffered(B)
            log(A, "a_new")
            assert.equals(b_now, #buffered(B))
        end)

        -- ── review 5 ────────────────────────────────────────────
        local function slot(n)
            n = n + 48
            if n > 2048 then return math.ceil(n / 4096) * 4096 end
            local p = 16
            while p < n do p = p * 2 end
            return p
        end
        -- Events of ~1.2 KB (2 KiB slots), as in the field: a long path, which
        -- the event carries twice (endpointPath and metadata.endpoint_path).
        local LONG_PATH = "/v1/" .. string.rep("p", 500)
        local function big(fn)
            local orig = mock_kong.request.get_path
            mock_kong.request.get_path = function() return LONG_PATH end
            local ok, err = pcall(fn)
            mock_kong.request.get_path = orig
            assert(ok, err)
        end
        local PAD = string.rep("p", 1300)

        it("F1: never holds events for a buffer without its settings, even on a full dict", function()
            dict.cap = 256 * 1024
            local A = conf({ api_key = "sk_a", flush_count = 100000, flush_interval_ms = 10000000 })
            local B = conf({ api_key = "sk_b", flush_count = 100000, flush_interval_ms = 200 })
            local kA, kB = handler._buffer_key(A), handler._buffer_key(B)
            big(function()
                local n = 0
                while dict:free_space() > 4096 and n < 2000 do log(A, "a"); n = n + 1 end
            end)
            http_mock.responses = { { status = 503 }, { status = 503 }, { status = 503 } }
            handler._flush_buffer(false, A)                 -- A is failing now
            while dict:rpush(kA, cjson.encode({ customerId = "a", pad = PAD })) do end   -- A refills the dict
            local f = 0                                      -- other destinations' settings fill the small slots
            while dict:safe_set("aforo:events:filler" .. f .. ":conf", string.rep("c", 280)) do f = f + 1 end
            local function invariant(label)
                if (dict:llen(kB) or 0) > 0 then
                    assert.is_not_nil(dict:get(kB .. ":conf"), label .. ": B holds events without settings")
                end
            end
            big(function()
                log(B, "b1"); invariant("first push")
                for round = 1, 30 do
                    for _ = 1, 20 do log(A, "a") end
                    log(B, "b" .. round); invariant("round " .. round)
                end
            end)
        end)

        it("F2: the registry survives a full dict, and refused/failing buffers stay evictable and re-armed", function()
            dict.cap = 256 * 1024
            local A = conf({ api_key = "sk_a", flush_count = 100000, flush_interval_ms = 10000000 })
            local kA = handler._buffer_key(A)
            log(A, "a0")
            -- Enough other destinations that one more grows a registry *string*
            -- into the next slab size class (how the old registry was lost).
            local function entry(i) return handler._buffer_key(conf({ api_key = "sk_d" .. i })) end
            local len, i = #('["' .. kA .. '"]'), 0
            while true do
                i = i + 1
                local nxt = len + #entry(i) + 3
                if slot(nxt + 20) > slot(len + 20) and i > 3 then break end
                len = nxt
                local c = conf({ api_key = "sk_d" .. i }); log(c, "d" .. i); handler._flush_buffer(false, c)
            end
            big(function()
                local n = 0
                while dict:free_space() > 4096 and n < 2000 do log(A, "a"); n = n + 1 end
            end)
            http_mock.responses = { { status = 503 }, { status = 503 }, { status = 503 } }
            handler._flush_buffer(false, A)                 -- A failing
            while dict:rpush(kA, cjson.encode({ customerId = "a", pad = PAD })) do end
            local f = 0                                      -- other destinations' settings fill the small slots
            while dict:safe_set("aforo:events:filler" .. f .. ":conf", string.rep("c", 280)) do f = f + 1 end
            local C = conf({ api_key = "sk_c_new" })        -- a new destination: the registry grows
            local okc = 0
            big(function()
                for n = 1, 50 do
                    local before = #buffered(C)
                    log(C, "c" .. n)
                    if #buffered(C) > before then okc = okc + 1 end
                end
            end)
            assert.equals(50, okc)                          -- C evicted the failing A to make room
            -- A reload: A's timers die; rearm must still know A.
            dict:delete(kA .. ":pending")
            ngx.timers = {}
            handler._rearm(false)
            assert.is_not_nil(dict:get(kA .. ":pending"), "A was not re-armed: the registry lost it")
        end)

        it("keeps the oldest when its own newer events filled the dict during a failed flush", function()
            dict.cap = 64 * 1024
            local A = conf({ flush_count = 100000 })
            for i = 1, 20 do log(A, "old" .. i) end
            http_mock.responses = { { status = 503 }, { status = 503 }, { status = 503 } }
            http_mock.on_request = function(n)
                if n == 1 then while dict:free_space() > 512 do log(A, "new") end end
            end
            handler._flush_buffer(false, A)
            local left = buffered(A)
            for i = 1, 20 do assert.equals("old" .. i, left[i].customerId) end
        end)

        it("never refuses events while the dict has room, whatever happened before", function()
            dict.cap = 64 * 1024
            local A = conf({ flush_count = 100000 })
            while dict:free_space() > 4096 do log(A, "a") end   -- full
            dict:delete(handler._buffer_key(A))               -- drained (or evicted) by anyone
            log(A, "after")
            assert.equals(1, #buffered(A))
        end)

        it("treats a 400 for every part of the batch as a refused request, not 2n-1 POSTs", function()
            local c = conf({ flush_count = 100000 })
            for i = 1, 1000 do log(c, "c" .. i) end
            respond_by_body(function() return 400 end)
            handler._flush_buffer(false, c)
            assert.equals(3, #http_mock.requests)     -- the batch and its two halves
            assert.equals(500, #buffered(c))          -- kept, as for a 404 (the newest 500)
            assert.is_true(dict:get(handler._buffer_key(c) .. ":held"))
        end)

        it("checks the flush time budget before every POST", function()
            local c = conf({ flush_count = 100000 })
            for i = 1, 16 do log(c, "c" .. i) end
            local clock = ngx.now()
            local orig_now = ngx.now
            ngx.now = function() return clock end
            respond_by_body(function(body)
                clock = clock + 61                      -- every POST takes "a minute"
                return body:find('"c3"', 1, true) and 400 or 202
            end)
            handler._flush_buffer(false, c)
            ngx.now = orig_now
            assert.equals(1, #http_mock.requests)     -- no bisection past the budget
            assert.equals(16, #buffered(c))
        end)

        it("only ever releases its own flush lock", function()
            local c = conf()
            log(c, "c1")
            local k = handler._buffer_key(c)
            http_mock.on_request = function()
                dict:set(k .. ":lock", "another-flush")   -- the lock expired and was taken over
            end
            handler._flush_buffer(false, c)
            assert.equals("another-flush", dict:get(k .. ":lock"))
        end)

        it("does not bisect on the way out", function()
            local c = conf()
            for i = 1, 8 do log(c, "c" .. i) end
            http_mock.responses = { { status = 400 } }
            handler._flush_buffer(true, c)
            assert.equals(1, #http_mock.requests)
            assert.equals(8, #buffered(c))
        end)

        it("skips an event whose identity is over the ingestor's limit, with the reason", function()
            local c = conf({ product_type = "AI_AGENT", agent_id = string.rep("a", 37) })
            log(c, "c1")
            assert.equals(0, #buffered(c))
        end)
        -- ── review 3 ────────────────────────────────────────────
        it("R1: a 413 batch whose halves are still too big is split further, not held", function()
            -- A proxy in front of the ingestor takes at most ~250 events per body.
            local c = conf({ flush_count = 100000 })
            for i = 1, 1000 do log(c, "c" .. i) end
            respond_by_body(function(body)
                local _, n = body:gsub('"customerId"', "")
                return n > 250 and 413 or 202
            end)
            handler._flush_buffer(false, c)
            handler._flush_buffer(false, c)          -- and a second flush, for good measure
            assert.is_nil(dict:get(handler._buffer_key(c) .. ":held"), "destination marked refused")
            assert.equals(1000, #customers_delivered())
        end)

        it("R2: one instance's stale key does not hold another instance's events", function()
            -- Two services of one tenant, same endpoint. Service A still has a
            -- revoked key; service B was rotated to a good one.
            local A = conf({ api_key = "sk_revoked", flush_count = 100000 })
            local B = conf({ api_key = "sk_good", flush_count = 100000 })
            http_mock.on_request = function(n)
                local key = http_mock.requests[n].params.headers["X-API-Key"]
                http_mock.requests[n].status = key == "sk_good" and 202 or 401
                table.insert(http_mock.responses, 1, { status = http_mock.requests[n].status })
            end
            for i = 1, 5 do log(B, "b" .. i) end
            log(A, "a1")                             -- A's request happens to be the last one
            handler._flush_buffer(false, B)          -- B's own timer / flush
            local b_sent = 0
            for i, r in ipairs(http_mock.requests) do
                if r.status == 202 then
                    for _, e in ipairs(sent(i)) do if e.customerId:sub(1, 1) == "b" then b_sent = b_sent + 1 end end
                end
            end
            assert.equals(5, b_sent)
        end)

        it("R3: UTF-8 validity matrix (customerId)", function()
            local c = conf()
            local cases = {
                { "\224\160\128", true },  { "\224\159\191", false }, -- E0 A0 80 ok, E0 9F BF overlong
                { "\237\159\191", true },  { "\237\160\128", false }, -- ED 9F BF ok, ED A0 80 surrogate
                { "\238\128\128", true },  { "\239\191\191", true },  -- EE 80 80, EF BF BF
                { "\240\144\128\128", true }, { "\240\143\191\191", false }, -- U+10000, overlong
                { "\244\143\191\191", true }, { "\244\144\128\128", false }, -- U+10FFFF, > U+10FFFF
                { "\245\128\128\128", false }, { "\192\128", false }, { "\193\191", false },
                { "\194\128", true }, { "x\226\130", false }, { "x\240\159\152", false }, { "x\195", false },
                { "\128", false }, { "a\237\190\128b", false },
            }
            local want = {}
            for i, case in ipairs(cases) do
                log(c, "id" .. i .. "-" .. case[1])
                if case[2] then want[#want + 1] = "id" .. i .. "-" .. case[1] end
            end
            local got = {}
            for i, e in ipairs(buffered(c)) do got[i] = e.customerId end
            assert.same(want, got)
        end)

        it("R4: a refused destination keeps its NEWEST events, as the docs and the log say", function()
            local c = conf({ flush_count = 100000 })
            for i = 1, 1000 do log(c, "old" .. i) end
            http_mock.responses = { { status = 401 } }
            handler._flush_buffer(false, c)          -- refused: held, 1000 kept
            for i = 1, 300 do log(c, "new" .. i) end -- the next flush interval's traffic
            http_mock.responses = { { status = 401 } }
            handler._flush_buffer(false, c)
            local left = buffered(c)
            assert.equals("new300", left[#left].customerId)
        end)

        it("R6: held is cleared once the key works, even if the 202 reports a transient per-event error", function()
            local c = conf({ flush_count = 100000 })
            log(c, "c1"); log(c, "c2")
            http_mock.responses = { { status = 401 } }
            handler._flush_buffer(false, c)
            http_mock.responses = { { status = 202, body = '{"accepted":1,"failed":1,"errors":['
                .. '{"index":0,"message":"The event could not be stored: deadlock"}]}' } }
            handler._flush_buffer(false, c)
            assert.is_nil(dict:get(handler._buffer_key(c) .. ":held"))
        end)

        it("R7: events a re-buffer drops are reported even inside the 60 s log throttle", function()
            local c = conf({ flush_count = 100000 })
            local errs = {}
            local orig = mock_kong.log.err
            mock_kong.log.err = function(...) errs[#errs + 1] = table.concat({ ... }) end
            for i = 1, 10 do log(c, "c" .. i) end
            http_mock.responses = { { status = 503 }, { status = 503 }, { status = 503 } }
            handler._flush_buffer(false, c)          -- first failure: logged, nothing dropped
            -- Second failure 5 s later: the buffer filled up meanwhile, so the re-buffer drops.
            http_mock.responses = { { status = 503 }, { status = 503 }, { status = 503 } }
            local k = handler._buffer_key(c)
            http_mock.on_request = function(n)
                if n == 4 then for i = 1, 10000 do dict:rpush(k, cjson.encode({ customerId = "n" .. i })) end end
            end
            handler._flush_buffer(false, c)
            mock_kong.log.err = orig
            local reported = false
            for _, l in ipairs(errs) do if l:find("dropped", 1, true) then reported = true end end
            assert.equals(10000, #buffered(c))       -- 10 events were dropped by the second flush...
            assert.is_true(reported, "...and no log line says so")
        end)

        it("R2b: a timer flush (as in production) sends B's events with whichever key was pushed last", function()
            local A = conf({ api_key = "sk_revoked", flush_count = 100000 })
            local B = conf({ api_key = "sk_good", flush_count = 100000 })
            for i = 1, 5 do log(B, "b" .. i) end
            log(A, "a1")
            http_mock.responses = { { status = 401 } }
            run(table.remove(ngx.timers, 1))         -- the pending timed flush
            assert.equals("sk_good", http_mock.requests[1].params.headers["X-API-Key"])
        end)
    end)
    -- ── Billing correctness (2026-10-12) ────────────────────────
    describe("billing correctness", function()
        local dict
        local function conf(o)
            local c = {
                aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
                api_key = "sk_A", tenant_id = "tenantA", default_metric = "api_calls",
                metric_header = "X-Aforo-Metric", quantity_header = "X-Aforo-Quantity",
                agent_id_header = "X-Aforo-Agent-Id", session_id_header = "X-Aforo-Session-Id",
                exclude_paths = { "/health", "/ready", "/metrics" }, exclude_status_codes = {},
            }
            for k, v in pairs(o or {}) do c[k] = v end
            return c
        end
        local MCP = { mcp_enabled = true }
        -- One request. opts: method, path, body (the access-phase stash),
        -- headers (request), response (headers), var (ngx.var).
        local function log(c, opts)
            opts = opts or {}
            mock_kong.request._headers = opts.headers or {}
            mock_kong.response._headers = opts.response or {}
            mock_kong.ctx.shared = { aforo_jwt_claims = { signature_verified = true, customer_id ="cust_a" }, aforo_raw_body = opts.body }
            ngx.var = opts.var or { request_id = "kongreq" }
            local m, p = mock_kong.request.get_method, mock_kong.request.get_path
            mock_kong.request.get_method = function() return opts.method or "GET" end
            mock_kong.request.get_path = function() return opts.path or "/v1/accounts/123" end
            handler:log(c)
            mock_kong.request.get_method, mock_kong.request.get_path = m, p
            ngx.var = nil
        end
        local function buffered(c)
            local l = dict.store[handler._buffer_key(c)] or {}
            local out = {}
            for i, e in ipairs(l) do out[i] = cjson.decode(e) end
            return out
        end
        local function tool_call(name, meta)
            return cjson.encode({ jsonrpc = "2.0", id = 1, method = "tools/call",
                                  params = { name = name, _meta = meta } })
        end

        before_each(function()
            dict = new_shared_dict()
            ngx.shared.aforo_buffer = dict
            ngx.timers = {}
        end)

        it("excludes a path and what is below it, not every path sharing its prefix", function()
            local c = conf()
            for _, p in ipairs({ "/healthcare/patients/42", "/metrics-api/v1/series", "/ready-meals/orders",
                                 "/health", "/health/live", "/metrics" }) do
                log(c, { path = p })
            end
            local paths = {}
            for i, e in ipairs(buffered(c)) do paths[i] = e.endpointPath end
            assert.same({ "/healthcare/patients/42", "/metrics-api/v1/series", "/ready-meals/orders" }, paths)
        end)

        it("bills response_size from the bytes actually sent, also without Content-Length", function()
            local c = conf({ quantity_source = "response_size" })
            log(c, { var = { request_id = "r1", body_bytes_sent = "5000" } })  -- chunked: no Content-Length
            assert.equals(5000, buffered(c)[1].quantity)
        end)

        it("reports the whole request time, not Kong's own latency", function()
            local c = conf(MCP)
            log(c, { response = { ["X-Kong-Proxy-Latency"] = "2" }, var = { request_id = "r1", request_time = "0.504" } })
            log(c, { method = "POST", body = tool_call("search", { agent_id = "a1" }),
                     response = { ["X-Kong-Proxy-Latency"] = "2" }, var = { request_id = "r2", request_time = "0.504" } })
            local evs = buffered(c)
            assert.equals(504, evs[1].responseTimeMs)
            assert.equals(504, evs[2].responseTimeMs)
            assert.equals(504, evs[2].executionDurationMs)
        end)

        it("keeps metadata.endpoint_path with include_metadata=false", function()
            local c = conf({ include_metadata = false })
            log(c, { path = "/v1/sms" })
            local e = buffered(c)[1]
            assert.same({ endpoint_path = "/v1/sms" }, e.metadata)
        end)

        it("maps the upstream status to executionStatus by the shared table", function()
            local o = handler._outcome_from_status
            local expect = {
                [200] = "SUCCESS", [204] = "SUCCESS", [304] = "SUCCESS",
                [400] = "VALIDATION_FAILED", [422] = "VALIDATION_FAILED",
                [401] = "BLOCKED", [403] = "BLOCKED", [429] = "BLOCKED",
                [404] = "ERROR", [500] = "ERROR", [502] = "ERROR",
                [408] = "TIMEOUT", [504] = "TIMEOUT", [499] = "CANCELLED",
            }
            for status, outcome in pairs(expect) do
                assert.equals(outcome, o(status), tostring(status))
            end
            assert.is_nil(o(101))
            assert.is_nil(o(nil))
            assert.equals("VALIDATION_FAILED", o(404, { ["404"] = "validation_failed" }))
            assert.equals("ERROR", o(500, { ["500"] = "NOT_A_STATUS" }))
        end)

        it("sends executionStatus on every event, MCP tool calls included", function()
            local orig = mock_kong.response.get_status
            local c = conf({ mcp_enabled = true, status_outcomes = { ["404"] = "VALIDATION_FAILED" } })
            for _, s in ipairs({ 200, 500, 404 }) do
                mock_kong.response.get_status = function() return s end
                log(c, { var = { request_id = "r" .. s } })
            end
            mock_kong.response.get_status = function() return 503 end
            log(c, { method = "POST", body = tool_call("search"), var = { request_id = "r-mcp" } })
            mock_kong.response.get_status = orig
            local got = {}
            for i, e in ipairs(buffered(c)) do got[i] = e.executionStatus end
            assert.same({ "SUCCESS", "ERROR", "VALIDATION_FAILED", "ERROR" }, got)
        end)

        it("survives any MCP body, and still bills a tools/call without a usable name", function()
            local c = conf(MCP)
            local bodies = { "1", '"text"', "null", "[]", "[1,2]", "{}",
                '{"jsonrpc":"2.0","method":"tools/call","params":null}',
                '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"search","_meta":null}}',
                '{"jsonrpc":"2.0","method":"tools/call","params":{"name":42}}' }
            for i, body in ipairs(bodies) do
                assert.has_no.errors(function()
                    log(c, { method = "POST", body = body, var = { request_id = "r" .. i } })
                end, body)
            end
            local tools = {}
            for _, e in ipairs(buffered(c)) do
                if e.toolName then tools[#tools + 1] = e.toolName end
            end
            assert.same({ "unknown", "search", "unknown" }, tools)
        end)

        it("bills each tools/call in a JSON-RPC batch, and none of the protocol messages", function()
            local c = conf(MCP)
            local batch = '[' .. tool_call("search", { agent_id = "a1" }) .. ','
                .. '{"jsonrpc":"2.0","id":2,"method":"ping"},'
                .. tool_call("fetch", { agent_id = "a1" }) .. ']'
            log(c, { method = "POST", body = batch })
            local evs = buffered(c)
            assert.equals(2, #evs)
            assert.equals("search", evs[1].toolName)
            assert.equals("fetch", evs[2].toolName)
            assert.not_equals(evs[1].idempotencyKey, evs[2].idempotencyKey)
        end)

        it("does not bill MCP protocol messages unless mcp_meter_non_tool_calls is set", function()
            local msgs = {
                '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
                '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
                '{"jsonrpc":"2.0","id":3,"method":"ping"}',
                '{"jsonrpc":"2.0","method":"notifications/initialized"}',
            }
            local c = conf(MCP)
            for _, m in ipairs(msgs) do log(c, { method = "POST", body = m }) end
            assert.equals(0, #buffered(c))
            -- Not JSON-RPC at all: unaffected.
            log(c, { method = "POST", body = '{"hello":"world"}' })
            log(c, { method = "GET" })
            assert.equals(2, #buffered(c))

            dict = new_shared_dict(); ngx.shared.aforo_buffer = dict
            local on = conf({ mcp_enabled = true, mcp_meter_non_tool_calls = true })
            for _, m in ipairs(msgs) do log(on, { method = "POST", body = m }) end
            local evs = buffered(on)
            assert.equals(4, #evs)
            assert.equals("api_calls", evs[1].metricName)
        end)

        it("takes the MCP agent from the agent response header, else the verified customer -- never the request", function()
            -- _meta.agent_id and X-Agent-Id are the client's to write; config's
            -- agent_id would put every customer under one agent.
            local c = conf({ mcp_enabled = true, agent_id = "agent_cfg" })
            local forged = { ["x-agent-id"] = "forged", ["X-Agent-Id"] = "forged",
                             ["X-Aforo-Agent-Id"] = "forged" }
            log(c, { method = "POST", body = tool_call("t", { agent_id = "agent_meta" }), headers = forged,
                     response = { ["X-Aforo-Agent-Id"] = "agent_hdr" } })
            log(c, { method = "POST", body = tool_call("t", { agent_id = "agent_meta" }), headers = forged })
            local ids, types = {}, {}
            for i, e in ipairs(buffered(c)) do ids[i], types[i] = e.agentId, e.productType end
            assert.same({ "agent_hdr", "cust_a" }, ids)
            assert.same({ "MCP_SERVER", "MCP_SERVER" }, types)
        end)

        it("takes the MCP session from the upstream response only", function()
            local c = conf(MCP)
            local client = { ["Mcp-Session-Id"] = "client-chosen" }
            log(c, { method = "POST", body = tool_call("t"), headers = client, var = { request_id = "r1" } })
            log(c, { method = "POST", body = tool_call("t"), headers = client, var = { request_id = "r2" },
                     response = { ["Mcp-Session-Id"] = "srv-session-1" } })
            log(c, { method = "POST", body = tool_call("t"), headers = client, var = { request_id = "r3" },
                     response = { ["Mcp-Session-Id"] = "srv-session-1", ["X-Aforo-Session-Id"] = "aforo-sess" } })
            -- MCP does not bound Mcp-Session-Id: a long one is hashed, not dropped.
            local md5, long = ngx.md5, string.rep("s", 200)
            ngx.md5 = function(x)   -- the buffer key is an md5 too
                if x == long then return "0123456789abcdef0123456789abcdef" end
                return md5(x)
            end
            log(c, { method = "POST", body = tool_call("t"), var = { request_id = "r4" },
                     response = { ["Mcp-Session-Id"] = long } })
            ngx.md5 = md5
            local got = {}
            for i, e in ipairs(buffered(c)) do got[i] = e.sessionId or "none" end
            assert.same({ "none", "srv-session-1", "aforo-sess",
                          "mcp-0123456789abcdef0123456789abcdef" }, got)
        end)

        it("on an AI_AGENT route, takes MCP agent and session from config and the upstream only", function()
            local c = conf({ mcp_enabled = true, product_type = "AI_AGENT", agent_id = "agent_cfg" })
            log(c, { method = "POST", body = tool_call("t", { agent_id = "agent_meta" }),
                     headers = { ["Mcp-Session-Id"] = "client-session" }, var = { request_id = "kongreq1" } })
            log(c, { method = "POST", body = tool_call("t", { agent_id = "agent_meta" }),
                     response = { ["X-Aforo-Session-Id"] = "sess-42" }, var = { request_id = "kongreq2" } })
            local evs = buffered(c)
            assert.equals("agent_cfg", evs[1].agentId)
            assert.equals("kongreq1", evs[1].sessionId)
            assert.equals("sess-42", evs[2].sessionId)
        end)

        it("names an MCP tool call by the metric header, then the mappings, then mcp_server.tool_invocations", function()
            local c = conf({ mcp_enabled = true, default_metric = "api_calls",
                             metric_mappings = { { path_pattern = "^/mcp/premium", metric_name = "premium_tools" } } })
            local body = tool_call("t", { agent_id = "a1" })
            log(c, { method = "POST", path = "/mcp", body = body, response = { ["X-Aforo-Metric"] = "tool_x" } })
            log(c, { method = "POST", path = "/mcp/premium", body = body })
            log(c, { method = "POST", path = "/mcp", body = body })
            local names = {}
            for i, e in ipairs(buffered(c)) do names[i] = e.metricName end
            assert.same({ "tool_x", "premium_tools", "mcp_server.tool_invocations" }, names)
        end)

        it("reads a tools/call body that Kong spooled to a file", function()
            local path = os.tmpname()
            local f = io.open(path, "wb"); f:write(tool_call("big_tool", { agent_id = "a1" })); f:close()
            local orig_raw = mock_kong.request.get_raw_body
            mock_kong.request.get_raw_body = function() return nil, "request body did not fit into client body buffer" end
            ngx.req = { get_body_file = function() return path end }
            local c = conf(MCP)
            mock_kong.ctx.shared = {}
            handler:access(c)
            local stash = mock_kong.ctx.shared.aforo_raw_body
            mock_kong.request.get_raw_body = orig_raw
            ngx.req = nil
            os.remove(path)
            log(c, { method = "POST", body = stash })
            assert.equals("big_tool", buffered(c)[1].toolName)
        end)
        it("R5: an unusable agent or session response header skips the tool calls, not bills them elsewhere", function()
            local c = conf(MCP)
            local body = cjson.encode({
                { jsonrpc = "2.0", id = 1, method = "tools/call", params = { name = "a", _meta = { agent_id = "a1" } } },
                { jsonrpc = "2.0", id = 2, method = "tools/call", params = { name = "b" } },
            })
            log(c, { method = "POST", body = body, response = { ["X-Aforo-Agent-Id"] = string.rep("a", 37) } })
            log(c, { method = "POST", body = body, response = { ["X-Aforo-Session-Id"] = string.rep("s", 65) } })
            assert.equals(0, #buffered(c))
            log(c, { method = "POST", body = body })
            assert.equals(2, #buffered(c))
        end)

        it("meters only tool calls on an MCP_SERVER product, with no mcp_enabled needed", function()
            local c = conf({ product_type = "MCP_SERVER", mcp_meter_non_tool_calls = true })
            log(c, { method = "POST", path = "/mcp", body = '{"jsonrpc":"2.0","id":1,"method":"initialize"}' })
            log(c, { method = "GET", path = "/mcp" })          -- SSE stream
            log(c, { method = "DELETE", path = "/mcp" })       -- session end
            assert.equals(0, #buffered(c))
            log(c, { method = "POST", path = "/mcp", body = tool_call("get_balance") })
            local evs = buffered(c)
            assert.equals(1, #evs)
            assert.equals("MCP_SERVER", evs[1].productType)
            assert.equals("get_balance", evs[1].toolName)
            assert.equals("cust_a", evs[1].agentId)
        end)

        it("bills an MCP_SERVER product's tool calls to its default_metric, unless that is still api_calls", function()
            local c = conf({ product_type = "MCP_SERVER", default_metric = "ledger_tool_calls" })
            log(c, { method = "POST", path = "/mcp", body = tool_call("t") })
            log(conf({ product_type = "MCP_SERVER" }), { method = "POST", path = "/mcp", body = tool_call("t") })
            assert.equals("ledger_tool_calls", buffered(c)[1].metricName)
            assert.equals("mcp_server.tool_invocations", buffered(conf())[2].metricName)
        end)
    end)
    -- ── productType ─────────────────────────────────────────────
    describe("product_type", function()
        local BUFFER_KEY = handler._buffer_key({ aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
                                                 api_key = "sk_test_key" })
        local dict
        local function conf(pt)
            return {
                aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
                api_key = "sk_test_key",
                default_metric = "api_calls",
                product_type = pt,
                mcp_enabled = true,
                exclude_paths = {},
                exclude_status_codes = {},
            }
        end
        local function buffered()
            local l = dict.store[BUFFER_KEY]
            local out = {}
            for i = 1, (l and #l or 0) do out[i] = cjson.decode(l[i]) end
            return out
        end
        local function log(c, method, raw_body, headers)
            mock_kong.request._headers = headers or {}
            mock_kong.ctx.shared = {
                aforo_jwt_claims = { signature_verified = true, customer_id ="cust_a" },
                aforo_raw_body = raw_body,
            }
            local orig = mock_kong.request.get_method
            mock_kong.request.get_method = function() return method or "GET" end
            handler:log(c)
            mock_kong.request.get_method = orig
        end
        local TOOL_CALL = '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"search"}}'

        before_each(function()
            dict = new_shared_dict()
            ngx.shared.aforo_buffer = dict
            ngx.timers = {}
        end)

        it("defaults to API on every event", function()
            log(conf(nil))
            assert.equals("API", buffered()[1].productType)
        end)

        it("trims and upper-cases the configured value, passing unknown types through", function()
            log(conf("  agentic_api "))
            log(conf("NEW_TYPE"))
            local events = buffered()
            assert.equals("AGENTIC_API", events[1].productType)
            assert.equals("NEW_TYPE", events[2].productType)
        end)

        it("skips events missing the fields their type requires", function()
            log(conf("GRAPHQL_API"))
            log(conf("AI_AGENT"))
            -- X-Agent-Id is client-settable, never a source for agentId.
            log(conf("AI_AGENT"), "GET", nil, { ["x-agent-id"] = "agent_forged", ["Mcp-Session-Id"] = "s1" })
            assert.equals(0, #buffered())
        end)

        it("sends every MCP tool call as MCP_SERVER, the verified customer as the agent", function()
            local with_meta = '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"search",'
                .. '"_meta":{"agent_id":"agent_1"}}}'
            log(conf("API"), "POST", with_meta, {})
            local configured = conf("API"); configured.agent_id = "agent_cfg"
            log(configured, "POST", TOOL_CALL, {})
            -- X-Agent-Id is the client's to set: never a source for agentId.
            log(conf("API"), "POST", TOOL_CALL, { ["x-agent-id"] = "agent_forged", ["X-Agent-Id"] = "agent_forged" })
            local events = buffered()
            assert.equals(3, #events)
            for _, e in ipairs(events) do
                assert.equals("MCP_SERVER", e.productType)
                assert.equals("search", e.toolName)
                assert.equals("cust_a", e.agentId)
            end
        end)
    end)
    -- ── AI_AGENT identity ───────────────────────────────────────
    -- agentId / sessionId come from operator config or the upstream RESPONSE
    -- only. Request headers are client-settable and must never be a source.
    describe("AI_AGENT identity", function()
        local BUFFER_KEY = handler._buffer_key({ aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
                                                 api_key = "sk_test_key", tenant_id = "tenant_1" })
        local dict, warnings, orig_get_consumer, orig_warn

        -- Schema defaults spelled out: busted hands conf to the handler as-is,
        -- without the defaults Kong would fill in.
        local function conf(overrides)
            local c = {
                aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
                api_key = "sk_test_key",
                tenant_id = "tenant_1",
                default_metric = "api_calls",
                product_type = "AI_AGENT",
                quantity_header = "X-Aforo-Quantity",
                agent_id_header = "X-Aforo-Agent-Id",
                session_id_header = "X-Aforo-Session-Id",
                exclude_paths = {},
                exclude_status_codes = {},
            }
            for k, v in pairs(overrides or {}) do c[k] = v end
            return c
        end
        local function buffered()
            local l = dict.store[BUFFER_KEY]
            local out = {}
            for i = 1, (l and #l or 0) do out[i] = cjson.decode(l[i]) end
            return out
        end
        -- One proxied request: request headers from the client, response
        -- headers from the upstream, request ID from Kong (nginx $request_id).
        -- The customer is the Kong consumer. The client's X-Request-Id is
        -- there to prove it is ignored.
        local function log(c, request_headers, response_headers)
            mock_kong.request._headers = request_headers or { ["X-Request-Id"] = "client-req-1" }
            mock_kong.response._headers = response_headers or {}
            ngx.var = { request_id = "kong-req-1" }
            handler:log(c)
        end

        before_each(function()
            dict = new_shared_dict()
            ngx.shared.aforo_buffer = dict
            ngx.timers = {}
            warnings = {}
            orig_get_consumer = mock_kong.client.get_consumer
            orig_warn = mock_kong.log.warn
            mock_kong.client.get_consumer = function()
                return { custom_id = "cust_acme", username = "acme-corp" }
            end
            mock_kong.log.warn = function(...)
                local parts = {}
                for i = 1, select("#", ...) do parts[i] = tostring((select(i, ...))) end
                table.insert(warnings, table.concat(parts))
            end
        end)

        after_each(function()
            mock_kong.client.get_consumer = orig_get_consumer
            mock_kong.log.warn = orig_warn
            ngx.var = nil
        end)

        it("meters with config agent_id, one session per request", function()
            log(conf({ agent_id = "fraud-shield-agent" }))
            local events = buffered()
            assert.equals(1, #events)
            local e = events[1]
            assert.equals("AI_AGENT", e.productType)
            assert.equals("cust_acme", e.customerId)
            assert.equals("fraud-shield-agent", e.agentId)
            -- The session fallback is Kong's request ID, never the client's.
            assert.equals("kong-req-1", e.sessionId)
            assert.equals("kong-req-1", e.idempotencyKey)
            assert.equals(1, e.quantity)
        end)

        it("lets upstream response headers override config and report tokens", function()
            log(conf({ agent_id = "fraud-shield-agent" }), nil, {
                ["X-Aforo-Agent-Id"]   = "fraud-shield-v2",
                ["X-Aforo-Session-Id"] = "sess-42",
                ["X-Aforo-Quantity"]   = "2100",
            })
            local e = buffered()[1]
            assert.equals("AI_AGENT", e.productType)
            assert.equals("fraud-shield-v2", e.agentId)
            assert.equals("sess-42", e.sessionId)
            assert.equals(2100, e.quantity)
            assert.equals("kong-req-1", e.idempotencyKey)
        end)

        it("uses the trusted session as the trace, never the client's traceparent", function()
            -- The ingestor folds AI_AGENT events into sessions by traceId, and
            -- fills a missing one from the client's traceparent.
            local tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
            log(conf({ agent_id = "fraud-shield-agent" }), { traceparent = tp })
            log(conf({ agent_id = "fraud-shield-agent" }), { traceparent = tp },
                { ["X-Aforo-Session-Id"] = "sess-42" })
            local evs = buffered()
            assert.equals("kong-req-1", evs[1].traceId)
            assert.equals("sess-42", evs[2].traceId)
            assert.equals(tp, evs[2].trace.traceparent)
        end)

        it("ignores a response header that is turned off (null)", function()
            -- Kong hands the handler nil for a setting configured as null.
            local c = conf({ agent_id = "fraud-shield-agent" })
            c.agent_id_header, c.session_id_header = nil, nil
            log(c, nil, {
                ["X-Aforo-Agent-Id"]   = "fraud-shield-v2",
                ["X-Aforo-Session-Id"] = "sess-42",
            })
            local e = buffered()[1]
            assert.equals("fraud-shield-agent", e.agentId)
            assert.equals("kong-req-1", e.sessionId)
        end)

        it("never reads agent or session IDs from client request headers", function()
            local forged = {
                ["X-Request-Id"]       = "client-req-1",
                ["X-Aforo-Agent-Id"]   = "agent_forged",
                ["x-aforo-agent-id"]   = "agent_forged",
                ["X-Agent-Id"]         = "agent_forged",
                ["x-agent-id"]         = "agent_forged",
                ["X-Aforo-Session-Id"] = "sess_forged",
                ["x-aforo-session-id"] = "sess_forged",
            }
            -- Configured: config wins over every forged header.
            log(conf({ agent_id = "fraud-shield-agent" }), forged)
            -- Not configured: the forged headers do not fill the gap.
            log(conf(), forged)
            local events = buffered()
            assert.equals(1, #events)
            assert.equals("fraud-shield-agent", events[1].agentId)
            assert.equals("kong-req-1", events[1].sessionId)
        end)

        it("falls back to the Kong service's id as the agent, never to a request header", function()
            local orig = mock_kong.router.get_service
            mock_kong.router.get_service = function()
                return { id = "5b1c9a52-7d8e-4c1a-9f3e-2a6b8c0d4e11", name = "fraud-shield" }
            end
            log(conf(), { ["X-Agent-Id"] = "agent_forged", ["X-Aforo-Agent-Id"] = "agent_forged" })
            log(conf({ agent_id = "fraud-shield-agent" }))
            mock_kong.router.get_service = orig
            local evs = buffered()
            assert.equals("5b1c9a52-7d8e-4c1a-9f3e-2a6b8c0d4e11", evs[1].agentId)
            assert.equals("fraud-shield-agent", evs[2].agentId)
        end)

        it("skips an event with no agent ID anywhere and names the fix", function()
            log(conf())
            log(conf({ agent_id = "" }), nil, { ["X-Aforo-Agent-Id"] = "" })
            assert.equals(0, #buffered())
            -- Throttled: one warning per window, not one per request.
            assert.equals(1, #warnings)
            assert.truthy(warnings[1]:find("requires agentId", 1, true))
            assert.truthy(warnings[1]:find("config.agent_id", 1, true))
            assert.truthy(warnings[1]:find("X-Aforo-Agent-Id response header", 1, true))
        end)

        it("adds nothing to API events", function()
            -- As configured before these settings existed.
            local plain = conf({ product_type = "API" })
            plain.agent_id_header, plain.session_id_header = nil, nil
            log(plain)
            log(conf({ product_type = "API", agent_id = "fraud-shield-agent" }), nil, {
                ["X-Aforo-Agent-Id"]   = "fraud-shield-v2",
                ["X-Aforo-Session-Id"] = "sess-42",
            })
            local events = buffered()
            assert.equals(2, #events)
            assert.equals("API", events[2].productType)
            assert.is_nil(events[2].agentId)
            assert.is_nil(events[2].sessionId)
            assert.equals(1, events[2].quantity)
            -- Field for field the event an API service sent before these settings.
            assert.same(events[1], events[2])
        end)
    end)
    -- ── Idempotency key ─────────────────────────────────────────
    -- Locks in the 2026-10-12 fix. The key was the client's X-Request-Id and
    -- the ingestor silently drops a repeated (tenant, key), so a client that
    -- repeated one ID on every call was billed once. Only Kong may mint it.
    describe("idempotency key", function()
        local BUFFER_KEY = handler._buffer_key({ aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
                                                 api_key = "sk_test_key", tenant_id = "tenant_1" })
        local CLIENT_ID = "client-chosen-id"
        local TOOL_CALL = '{"jsonrpc":"2.0","method":"tools/call",'
            .. '"params":{"name":"search","_meta":{"agent_id":"agent_1"}}}'
        local dict
        local conf = {
            aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
            api_key = "sk_test_key",
            tenant_id = "tenant_1",
            default_metric = "api_calls",
            mcp_enabled = true,
            flush_count = 50,
            exclude_paths = {},
            exclude_status_codes = {},
        }
        local function buffered()
            local l = dict.store[BUFFER_KEY]
            local out = {}
            for i = 1, (l and #l or 0) do out[i] = cjson.decode(l[i]) end
            return out
        end
        local function keys()
            local out = {}
            for i, e in ipairs(buffered()) do out[i] = e.idempotencyKey end
            return out
        end
        -- One request with the client's chosen ID in every header the plugin
        -- used to read, and kong_id as nginx's $request_id (nil: none).
        local function log(kong_id, method, raw_body)
            mock_kong.request._headers = {
                ["X-Request-Id"]      = CLIENT_ID,
                ["X-Kong-Request-Id"] = CLIENT_ID,
            }
            mock_kong.ctx.shared = {
                aforo_jwt_claims = { signature_verified = true, customer_id ="cust_a" },
                aforo_raw_body = raw_body,
            }
            ngx.var = kong_id and { request_id = kong_id } or nil
            local orig = mock_kong.request.get_method
            mock_kong.request.get_method = function() return method or "GET" end
            handler:log(conf)
            mock_kong.request.get_method = orig
        end

        before_each(function()
            dict = new_shared_dict()
            ngx.shared.aforo_buffer = dict
            ngx.timers = {}
            http_mock.requests = {}
            http_mock.responses = {}
            http_mock.on_request = nil
        end)

        after_each(function()
            ngx.var = nil
            mock_kong.request.get_id = nil
        end)

        it("uses Kong's request ID, never the client's X-Request-Id", function()
            log("kong-id-1")
            log("kong-id-2")
            local k = keys()
            assert.same({ "kong-id-1", "kong-id-2" }, k)
            assert.not_equals(CLIENT_ID, k[1])
            assert.not_equals(CLIENT_ID, k[2])
        end)

        it("does the same for MCP tool calls", function()
            log("kong-id-1", "POST", TOOL_CALL)
            log("kong-id-2", "POST", TOOL_CALL)
            local events = buffered()
            assert.equals(2, #events)
            assert.equals("MCP_SERVER", events[1].productType)
            assert.not_equals(events[1].idempotencyKey, events[2].idempotencyKey)
            for i, e in ipairs(events) do
                assert.is_nil(e.idempotencyKey:find(CLIENT_ID, 1, true))
                assert.truthy(e.idempotencyKey:find(":kong-id-" .. i .. ":", 1, true))
            end
        end)

        it("prefers kong.request.get_id where the PDK has it", function()
            mock_kong.request.get_id = function() return "pdk-id-1" end
            log("nginx-id-1")
            assert.same({ "pdk-id-1" }, keys())
        end)

        it("falls back to a fresh UUID when Kong exposes no request ID", function()
            log(nil)
            log(nil)
            local k = keys()
            assert.equals(2, #k)
            assert.not_equals(k[1], k[2])
            assert.not_equals(CLIENT_ID, k[1])
            assert.not_equals(CLIENT_ID, k[2])
        end)

        it("keeps the same key through a re-buffer and a later retry", function()
            log("kong-id-1")
            http_mock.responses = { { status = 503 }, { status = 503 }, { status = 503 } }
            handler._flush_buffer(false, conf)
            assert.equals(1, #buffered())
            http_mock.responses = { { status = 202 } }
            handler._flush_buffer(false, conf)
            assert.equals(0, #buffered())
            -- Three failed attempts, then the re-buffered event sent: every one
            -- carried the key minted at log time, so the ingestor can still
            -- collapse a retry whose earlier attempt did land.
            assert.equals(4, #http_mock.requests)
            for i = 1, 4 do
                local sent = cjson.decode(http_mock.requests[i].params.body).events
                assert.equals(1, #sent)
                assert.equals("kong-id-1", sent[1].idempotencyKey)
            end
        end)
    end)
    -- ── Pre-flight quota check ──────────────────────────────────
    describe("preflight quota", function()
        local dict
        local function conf(overrides)
            local c = {
                aforo_endpoint = "https://usage-ingestor.test/v1/ingest/batch",
                api_key = "sk_ingest",
                tenant_id = "tenant_1",
                default_metric = "api_calls",
                preflight_quota_enabled = true,
                preflight_quota_timeout_ms = 100,
                preflight_quota_cache_ttl_ms = 1000,
                preflight_quota_fail_open = true,
            }
            for k, v in pairs(overrides or {}) do c[k] = v end
            return c
        end

        local function with_customer(id)
            mock_kong.ctx.shared = { aforo_jwt_claims = { signature_verified = true, customer_id =id } }
        end

        before_each(function()
            dict = new_shared_dict()
            ngx.shared.aforo_buffer = dict
            http_mock.requests = {}
            http_mock.responses = {}
            http_mock.on_request = nil
            mock_kong.response._exit = nil
            mock_kong.response._set_headers = {}
        end)

        -- The access phase resets ctx.shared.aforo_trace but keeps the JWT
        -- claims we stash, as Kong would after validation.
        local function access(c)
            handler:access(c)
        end

        it("makes no call and never blocks when disabled", function()
            with_customer("cust_a")
            http_mock.responses = { { status = 200, body = '{"decision":"DENY"}' } }
            access(conf({ preflight_quota_enabled = false }))
            assert.equals(0, #http_mock.requests)
            assert.is_nil(mock_kong.response._exit)
        end)

        it("posts to /api/v1/quota/check with X-API-Key and the verified customer", function()
            with_customer("cust_jwt")
            mock_kong.request._headers = { ["x-customer-id"] = "cust_forged" }
            http_mock.responses = { { status = 200, body = '{"decision":"ALLOW"}' } }
            access(conf())

            assert.equals(1, #http_mock.requests)
            local req = http_mock.requests[1]
            assert.equals("https://usage-ingestor.test/api/v1/quota/check", req.url)
            assert.equals("POST", req.params.method)
            assert.equals("sk_ingest", req.params.headers["X-API-Key"])
            assert.is_nil(req.params.headers["Authorization"])
            local body = cjson.decode(req.params.body)
            assert.equals("cust_jwt", body.customerId)
            assert.equals("api_calls", body.metricName)
            assert.is_nil(mock_kong.response._exit)
        end)

        it("answers 429 on DENY with Retry-After", function()
            with_customer("cust_a")
            http_mock.responses = { { status = 200,
                body = '{"decision":"DENY","reason":"Wallet empty","retryAfterMs":30000}' } }
            access(conf())
            assert.is_not_nil(mock_kong.response._exit)
            assert.equals(429, mock_kong.response._exit.status)
            assert.equals("30", mock_kong.response._exit.headers["Retry-After"])
        end)

        it("fails open on timeout and on non-200", function()
            with_customer("cust_a")
            http_mock.responses = { { err = "timeout" } }
            access(conf())
            assert.is_nil(mock_kong.response._exit)

            http_mock.responses = { { status = 500 } }
            access(conf())
            assert.is_nil(mock_kong.response._exit)
            assert.equals(2, #http_mock.requests)
        end)

        it("refuses with 503 on error only when fail-open is turned off", function()
            with_customer("cust_a")
            http_mock.responses = { { err = "timeout" } }
            access(conf({ preflight_quota_fail_open = false }))
            assert.equals(503, mock_kong.response._exit.status)
        end)

        it("caches ALLOW per tenant/customer/metric, and DENY until its Retry-After (2.8.0)", function()
            with_customer("cust_a")
            http_mock.responses = { { status = 200, body = '{"decision":"ALLOW"}' } }
            access(conf())
            access(conf())
            assert.equals(1, #http_mock.requests)

            with_customer("cust_b")
            http_mock.responses = {
                { status = 200, body = '{"decision":"DENY"}' },
                { status = 200, body = '{"decision":"DENY"}' },
            }
            access(conf())
            access(conf())
            -- The second DENY comes from the cache (G333; before 2.8.0 it asked again).
            assert.equals(2, #http_mock.requests)
            assert.equals(429, mock_kong.response._exit.status)
        end)

        it("caches WARN like ALLOW, still marking the response, and never DENY", function()
            with_customer("cust_near_limit")
            http_mock.responses = { { status = 200, body = '{"decision":"WARN","reason":"Overage"}' } }
            access(conf())
            mock_kong.response._set_headers = {}
            access(conf())
            access(conf())
            assert.equals(1, #http_mock.requests)                  -- one call, then the cache
            assert.equals("approaching-limit", mock_kong.response._set_headers["X-RateLimit-Warning"])
            assert.is_nil(mock_kong.response._exit)

            -- With the cache off, every request asks.
            http_mock.responses = { { status = 200, body = '{"decision":"WARN"}' },
                                    { status = 200, body = '{"decision":"WARN"}' } }
            access(conf({ preflight_quota_cache_ttl_ms = 0 }))
            access(conf({ preflight_quota_cache_ttl_ms = 0 }))
            assert.equals(3, #http_mock.requests)
        end)

        it("skips the check when no verified customer is known", function()
            mock_kong.ctx.shared = {}
            mock_kong.request._headers = { ["x-customer-id"] = "cust_forged" }
            access(conf())
            assert.equals(0, #http_mock.requests)
        end)

        -- One request through the access phase: method, path and the raw
        -- body Kong would hand get_raw_body.
        local function request(c, opts)
            local m, p, b = mock_kong.request.get_method, mock_kong.request.get_path,
                            mock_kong.request.get_raw_body
            mock_kong.request.get_method = function() return opts.method or "GET" end
            mock_kong.request.get_path = function() return opts.path or "/v1/accounts/123" end
            mock_kong.request.get_raw_body = function() return opts.body end
            local req = ngx.req
            ngx.req = { get_body_file = function() return nil end }   -- nothing spooled
            handler:access(c)
            ngx.req = req
            if opts.log then
                ngx.var = { request_id = opts.request_id or "kongreq" }
                handler:log(c)
                ngx.var = nil
            end
            mock_kong.request.get_method, mock_kong.request.get_path = m, p
            mock_kong.request.get_raw_body = b
        end
        local function checked_metrics()
            local out = {}
            for i, r in ipairs(http_mock.requests) do out[i] = cjson.decode(r.params.body).metricName end
            return out
        end
        local function buffered(c)
            return dict.store[handler._buffer_key(c)] or {}
        end

        it("does not meter the call it denied, and meters the one it allowed", function()
            local c = conf({ exclude_status_codes = {} })
            with_customer("cust_a")
            http_mock.responses = { { status = 200, body = '{"decision":"DENY","retryAfterMs":5000}' } }
            request(c, { method = "POST", path = "/v1/payments", log = true })
            assert.equals(429, mock_kong.response._exit.status)
            assert.equals("5", mock_kong.response._exit.headers["Retry-After"])
            assert.equals(0, #buffered(c))

            mock_kong.response._exit = nil
            with_customer("cust_b")
            http_mock.responses = { { status = 200, body = '{"decision":"ALLOW"}' } }
            request(c, { method = "POST", path = "/v1/payments", log = true })
            assert.is_nil(mock_kong.response._exit)
            assert.equals(1, #buffered(c))
        end)

        it("never answers Retry-After: 0, and its Retry-After wins over the ingestor's", function()
            with_customer("cust_a")
            http_mock.responses = { { status = 200, body = '{"decision":"DENY","retryAfterMs":400,'
                .. '"headers":{"Retry-After":"0","X-RateLimit-Remaining":"0"}}' } }
            access(conf())
            local h = mock_kong.response._exit.headers
            assert.equals("1", h["Retry-After"])
            assert.equals(1, mock_kong.response._exit.body.retryAfter)
            assert.equals("0", h["X-RateLimit-Remaining"])
        end)

        it("waits 300 ms by default, then fails open", function()
            with_customer("cust_a")
            local c = conf()
            c.preflight_quota_timeout_ms = nil   -- as Kong fills the schema default
            http_mock.responses = { { err = "timeout" } }
            access(c)
            assert.equals(300, http_mock.timeout)
            assert.is_nil(mock_kong.response._exit)
            assert.is_nil(mock_kong.ctx.shared.aforo_refused)   -- let through, so metered
        end)

        it("checks the metric the request bills to: mappings, and an MCP_SERVER product's tool metric", function()
            with_customer("cust_a")
            local api = conf({ metric_mappings = { { path_pattern = "^/v1/payments", metric_name = "payments" } } })
            request(api, { method = "POST", path = "/v1/payments" })
            local mcp = conf({ product_type = "MCP_SERVER", default_metric = "ledger_tool_calls" })
            request(mcp, { method = "POST", path = "/mcp",
                           body = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_balance"}}' })
            assert.same({ "payments", "ledger_tool_calls" }, checked_metrics())
        end)

        it("never checks, so never blocks, an MCP message that is not a tool call", function()
            with_customer("cust_a")
            http_mock.responses = {}
            for _ = 1, 5 do table.insert(http_mock.responses, { status = 200, body = '{"decision":"DENY"}' }) end
            local mcp = conf({ product_type = "MCP_SERVER", default_metric = "ledger_tool_calls" })
            for _, body in ipairs({
                '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
                '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
                '{"jsonrpc":"2.0","id":3,"method":"ping"}',
                '{"jsonrpc":"2.0","method":"notifications/initialized"}',
            }) do
                request(mcp, { method = "POST", path = "/mcp", body = body })
            end
            request(mcp, { method = "GET", path = "/mcp" })
            -- Also on an mcp_enabled route of an API product.
            request(conf({ mcp_enabled = true }), { method = "POST", path = "/mcp",
                body = '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' })
            assert.equals(0, #http_mock.requests)
            assert.is_nil(mock_kong.response._exit)

            -- A tool call is checked, and refused when the quota is spent.
            request(mcp, { method = "POST", path = "/mcp",
                           body = '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"t"}}' })
            assert.equals(1, #http_mock.requests)
            assert.equals(429, mock_kong.response._exit.status)
        end)

        it("skips excluded paths and checks both metrics of a mixed MCP batch it will bill twice", function()
            with_customer("cust_a")
            request(conf({ exclude_paths = { "/health" } }), { path = "/health/live" })
            assert.equals(0, #http_mock.requests)
            local c = conf({ mcp_enabled = true, mcp_meter_non_tool_calls = true })
            request(c, { method = "POST", path = "/mcp", body = cjson.encode({
                { jsonrpc = "2.0", id = 1, method = "tools/list" },
                { jsonrpc = "2.0", id = 2, method = "tools/call", params = { name = "t" } },
            }) })
            assert.same({ "mcp_server.tool_invocations", "api_calls" }, checked_metrics())
        end)
    end)
    -- ── Each product type, end to end ───────────────────────────
    -- A key-auth consumer calls the live-test upstream's endpoint for each
    -- type (kong-gateway-test/upstream.py), through the access phase with
    -- pre-flight on, the upstream response and the log phase; the buffer is
    -- then flushed and every event in the POST to /v1/ingest/batch is checked
    -- against what the ingestor validates for its productType.
    describe("each product type end to end", function()
        -- IngestUsageEventRequest bean validation, the descriptors'
        -- eventSchema.requiredFields (as SchemaBasedEventValidator maps them
        -- to top-level fields) and ExecutionStatuses.ALLOWED.
        local REQUIRED = {
            API         = {},
            AGENTIC_API = { "endpointPath", "httpMethod", "statusCode", "traceId" },
            AI_AGENT    = { "agentId", "sessionId" },
            MCP_SERVER  = { "toolName", "agentId" },
        }
        local MAX = { customerId = 64, metricName = 255, idempotencyKey = 255, traceId = 128,
                      sessionId = 64, productType = 20, agentId = 36, toolName = 64,
                      executionStatus = 20, endpointPath = 512, httpMethod = 16 }
        local STATUSES = { SUCCESS = 1, PARTIAL = 1, TIMEOUT = 1, ERROR = 1, VALIDATION_FAILED = 1,
                           FAILED = 1, FAILURE = 1, CANCELLED = 1, PENDING = 1, BLOCKED = 1,
                           HITL_REQUIRED = 1 }
        local function ingestor_errors(e)
            local errs = {}
            local function blank(v) return v == nil or v == "" end
            for _, f in ipairs({ "customerId", "metricName", "idempotencyKey", "occurredAt", "productType" }) do
                if blank(e[f]) then errs[#errs + 1] = f .. " is required" end
            end
            if type(e.quantity) ~= "number" or e.quantity <= 0 then errs[#errs + 1] = "quantity must be positive" end
            for f, max in pairs(MAX) do
                if type(e[f]) == "string" and #e[f] > max then errs[#errs + 1] = f .. " over " .. max end
            end
            local required = REQUIRED[e.productType]
            if not required then errs[#errs + 1] = "unexpected productType " .. tostring(e.productType) end
            for _, f in ipairs(required or {}) do
                if blank(e[f]) then errs[#errs + 1] = f .. " is required for " .. e.productType end
            end
            if e.executionStatus ~= nil and not STATUSES[e.executionStatus] then
                errs[#errs + 1] = "executionStatus " .. tostring(e.executionStatus)
            end
            return errs
        end

        local dict, orig
        local CONSUMER = { id = "6f0e1d2c-3b4a-4596-8877-665544332211", username = "acme",
                           custom_id = "cust_acme", tags = { "aforo-managed" } }
        local SERVICE = { id = "0a1b2c3d-4e5f-4061-8273-948596a7b8c9", name = "novapay" }

        local function conf(product_type, o)
            local c = {
                aforo_endpoint = "https://api.aforo.test/v1/ingest/batch",
                api_key = "sk_ingest", tenant_id = "fintech", product_type = product_type,
                default_metric = "api_calls", metric_header = "X-Aforo-Metric",
                quantity_header = "X-Aforo-Quantity", agent_id_header = "X-Aforo-Agent-Id",
                session_id_header = "X-Aforo-Session-Id", trace_id_header = "X-Aforo-Trace-Id",
                quantity_source = "1", include_metadata = true, flush_count = 50, flush_interval_ms = 5000,
                exclude_paths = { "/health", "/ready", "/metrics" }, exclude_status_codes = { 401, 403, 429 },
                preflight_quota_enabled = true, preflight_quota_cache_ttl_ms = 0,
                preflight_quota_fail_open = true,
            }
            for k, v in pairs(o or {}) do c[k] = v end
            return c
        end

        -- One call through Kong. req: method, path, headers (client), body.
        -- res: status, headers (upstream). Pre-flight answers ALLOW.
        local function call(c, req, res)
            mock_kong.ctx.shared = {}
            mock_kong.request._headers = req.headers or {}
            mock_kong.response._headers = {}
            mock_kong.response._exit = nil
            mock_kong.request.get_method = function() return req.method or "POST" end
            mock_kong.request.get_path = function() return req.path end
            mock_kong.request.get_raw_body = function() return req.body end
            ngx.req = { get_body_file = function() return nil end }
            http_mock.responses = { { status = 200, body = '{"decision":"ALLOW"}' } }
            handler:access(c)
            ngx.req = nil
            http_mock.responses = {}
            -- The upstream answers; Kong sends it to the client; then the log phase.
            mock_kong.response.get_status = function() return res and res.status or 200 end
            mock_kong.response._headers = res and res.headers or {}
            ngx.var = { request_id = req.id or "kreq" }
            handler:log(c)
            ngx.var = nil
        end

        local function checked()
            local out = {}
            for _, r in ipairs(http_mock.requests) do
                if r.url:find("/quota/check", 1, true) then
                    out[#out + 1] = cjson.decode(r.params.body).metricName
                end
            end
            return out
        end

        -- Flush and return the events the ingestor received, each checked.
        local function delivered(c)
            handler._flush_buffer(false, c)
            local events = {}
            for _, r in ipairs(http_mock.requests) do
                if r.url == c.aforo_endpoint then
                    for _, e in ipairs(cjson.decode(r.params.body).events) do
                        assert.same({}, ingestor_errors(e), cjson.encode(e))
                        events[#events + 1] = e
                    end
                end
            end
            return events
        end

        before_each(function()
            dict = new_shared_dict()
            ngx.shared.aforo_buffer = dict
            ngx.timers = {}
            http_mock.requests, http_mock.responses, http_mock.on_request = {}, {}, nil
            orig = {
                get_consumer = mock_kong.client.get_consumer, get_service = mock_kong.router.get_service,
                get_method = mock_kong.request.get_method, get_path = mock_kong.request.get_path,
                get_raw_body = mock_kong.request.get_raw_body, get_status = mock_kong.response.get_status,
            }
            mock_kong.client.get_consumer = function() return CONSUMER end
            mock_kong.router.get_service = function() return SERVICE end
        end)

        after_each(function()
            mock_kong.client.get_consumer = orig.get_consumer
            mock_kong.router.get_service = orig.get_service
            mock_kong.request.get_method, mock_kong.request.get_path = orig.get_method, orig.get_path
            mock_kong.request.get_raw_body = orig.get_raw_body
            mock_kong.response.get_status = orig.get_status
        end)

        it("API: POST /v1/payments, an upstream with no Aforo code, one call one unit", function()
            local c = conf("API", { metric_mappings = { { path_pattern = "^/v1/payments", metric_name = "payments" } } })
            call(c, { path = "/v1/payments", id = "k1" })
            call(c, { path = "/v1/payments", id = "k2" }, { status = 500 })
            call(c, { path = "/v1/payments", id = "k3" }, { status = 401 })   -- excluded
            call(c, { method = "GET", path = "/health", id = "k4" })           -- excluded, never checked
            assert.same({ "payments", "payments", "payments" }, checked())
            local evs = delivered(c)
            assert.equals(2, #evs)
            assert.equals("API", evs[1].productType)
            assert.equals("cust_acme", evs[1].customerId)
            assert.equals("payments", evs[1].metricName)
            assert.equals(1, evs[1].quantity)
            assert.equals("SUCCESS", evs[1].executionStatus)
            assert.equals("ERROR", evs[2].executionStatus)
            assert.is_nil(evs[1].agentId)
            assert.is_nil(evs[1].traceId)
        end)

        it("AI_AGENT: POST /v1/fraud/assess, tokens and session from the upstream's response headers", function()
            local c = conf("AI_AGENT", { default_metric = "fraud_tokens", agent_id = "fraud-shield" })
            local forged = { ["X-Aforo-Agent-Id"] = "forged", ["X-Aforo-Session-Id"] = "forged",
                             ["X-Aforo-Quantity"] = "1", traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" }
            call(c, { path = "/v1/fraud/assess", headers = forged, id = "k1" },
                 { headers = { ["X-Aforo-Quantity"] = "2100", ["X-Aforo-Session-Id"] = "fsa_1a2b3c" } })
            -- Nothing configured, nothing sent: the Kong service is the agent,
            -- the request its own session.
            call(conf("AI_AGENT", { default_metric = "fraud_tokens" }), { path = "/v1/fraud/assess", id = "k2" })
            assert.same({ "fraud_tokens", "fraud_tokens" }, checked())
            local evs = delivered(c)
            assert.equals(2, #evs)
            assert.equals("AI_AGENT", evs[1].productType)
            assert.equals("fraud-shield", evs[1].agentId)
            assert.equals("fsa_1a2b3c", evs[1].sessionId)
            assert.equals("fsa_1a2b3c", evs[1].traceId)
            assert.equals(2100, evs[1].quantity)
            assert.equals(SERVICE.id, evs[2].agentId)
            assert.equals("k2", evs[2].sessionId)
            assert.equals(1, evs[2].quantity)
        end)

        it("AGENTIC_API: POST /v1/kyc/verify, one goal per call unless the upstream names the trace", function()
            local c = conf("AGENTIC_API", { default_metric = "kyc_verifications" })
            local tp = { traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" }
            call(c, { path = "/v1/kyc/verify", headers = tp, id = "k1" })
            call(c, { path = "/v1/kyc/verify", headers = tp, id = "k2" })
            call(c, { path = "/v1/kyc/verify", headers = tp, id = "k3" },
                 { headers = { ["X-Aforo-Trace-Id"] = "goal-7" } })
            assert.same({ "kyc_verifications", "kyc_verifications", "kyc_verifications" }, checked())
            local evs = delivered(c)
            local traces = {}
            for i, e in ipairs(evs) do traces[i] = e.traceId end
            -- The repeated client traceparent does not fold calls into one goal.
            assert.same({ "k1", "k2", "goal-7" }, traces)
            assert.equals("/v1/kyc/verify", evs[1].endpointPath)
            assert.equals("POST", evs[1].httpMethod)
            assert.equals(200, evs[1].statusCode)
        end)

        it("MCP_SERVER: POST /mcp, an upstream with no Aforo code, one event per tools/call", function()
            local c = conf("MCP_SERVER", { default_metric = "ledger_tool_calls" })
            local session = { ["Mcp-Session-Id"] = "mcp_5f3a" }
            call(c, { path = "/mcp", id = "k1", body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' },
                 { headers = session })
            call(c, { path = "/mcp", id = "k2", headers = session,
                      body = '{"jsonrpc":"2.0","method":"notifications/initialized"}' }, { status = 202, headers = session })
            call(c, { path = "/mcp", id = "k3", headers = session, body = '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' },
                 { headers = session })
            call(c, { path = "/mcp", id = "k4", headers = session, body = cjson.encode({
                { jsonrpc = "2.0", id = 3, method = "tools/call",
                  params = { name = "query_ledger", _meta = { agent_id = "forged" } } },
                { jsonrpc = "2.0", id = 4, method = "tools/call", params = { name = "get_balance" } },
                { jsonrpc = "2.0", id = 5, method = "ping" },
            }) }, { headers = session })
            -- Only the request that bills was checked.
            assert.same({ "ledger_tool_calls" }, checked())
            local evs = delivered(c)
            assert.equals(2, #evs)
            for i, tool in ipairs({ "query_ledger", "get_balance" }) do
                assert.equals("MCP_SERVER", evs[i].productType)
                assert.equals(tool, evs[i].toolName)
                assert.equals("ledger_tool_calls", evs[i].metricName)
                assert.equals("cust_acme", evs[i].agentId)
                assert.equals("mcp_5f3a", evs[i].sessionId)
                assert.equals("SUCCESS", evs[i].executionStatus)
                assert.equals(1, evs[i].quantity)
            end
            assert.not_equals(evs[1].idempotencyKey, evs[2].idempotencyKey)
        end)
    end)
    -- ── Schema ──────────────────────────────────────────────────
    -- Kong validates the schema itself at startup and refuses to load the
    -- plugin on any violation, so these are checked without a running Kong.
    -- ── Carried from the internal line (2.6.0) ───────────────────
    -- gRPC / GraphQL / WebSocket events, identity only from a verified token,
    -- drop counting, and Rule #21 on every key.
    describe("protocol events, verified identity and drops (2.6.0)", function()
        local dict
        local function conf(o)
            local c = {
                aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
                api_key = "sk_A", tenant_id = "tenantA", default_metric = "api_calls",
                exclude_paths = {}, exclude_status_codes = { 401, 403, 429 },
            }
            for k, v in pairs(o or {}) do c[k] = v end
            return c
        end
        -- opts: method, path, status, body, headers, response, var, claims, consumer
        local function log(c, opts)
            opts = opts or {}
            mock_kong.request._headers = opts.headers or {}
            mock_kong.response._headers = opts.response or {}
            mock_kong.ctx.shared = { aforo_raw_body = opts.body,
                aforo_jwt_claims = opts.claims or { signature_verified = true, customer_id = "cust_a" } }
            ngx.var = opts.var or { request_id = "kongreq" }
            local m, p, st, cons = mock_kong.request.get_method, mock_kong.request.get_path,
                mock_kong.response.get_status, mock_kong.client.get_consumer
            mock_kong.request.get_method = function() return opts.method or "POST" end
            mock_kong.request.get_path = function() return opts.path or "/v1/things" end
            mock_kong.response.get_status = function() return opts.status or 200 end
            mock_kong.client.get_consumer = function() return opts.consumer end
            handler:log(c)
            mock_kong.request.get_method, mock_kong.request.get_path = m, p
            mock_kong.response.get_status, mock_kong.client.get_consumer = st, cons
            ngx.var = nil
        end
        local function buffered(c)
            local out = {}
            for i, e in ipairs(dict.store[handler._buffer_key(c)] or {}) do out[i] = cjson.decode(e) end
            return out
        end

        before_each(function()
            dict = new_shared_dict()
            ngx.shared.aforo_buffer = dict
            ngx.timers = {}
        end)

        it("meters a gRPC call with service, method and the grpc-status outcome", function()
            local c = conf({ grpc_enabled = true })
            log(c, { path = "/acme.UserService/GetUser", headers = { ["content-type"] = "application/grpc" },
                     response = { ["grpc-status"] = "5" }, var = { request_id = "r-grpc" } })
            local e = buffered(c)[1]
            assert.equals("GRPC_API", e.productType)
            assert.equals("grpc_api.rpc_calls", e.metricName)
            assert.equals("acme.UserService", e.grpcService)
            assert.equals("GetUser", e.grpcMethod)
            assert.equals("grpc:tenantA:r-grpc", e.idempotencyKey)
            assert.equals("ERROR", e.executionStatus)   -- NOT_FOUND, not the HTTP 200
        end)

        it("does not meter a gRPC UNAUTHENTICATED by default, as a plain 401 is not", function()
            local c = conf({ grpc_enabled = true })
            log(c, { path = "/acme.UserService/GetUser", headers = { ["content-type"] = "application/grpc" },
                     response = { ["grpc-status"] = "16" } })
            assert.equals(0, #buffered(c))
        end)

        it("caps a client-chosen gRPC method instead of skipping the call", function()
            local c = conf({ grpc_enabled = true })
            log(c, { path = "/acme.UserService/" .. string.rep("m", 300),
                     headers = { ["content-type"] = "application/grpc" } })
            local e = buffered(c)[1]
            assert.is_not_nil(e, "an oversized method name must not opt the call out of metering")
            assert.equals(128, #e.grpcMethod)
        end)

        it("meters a GraphQL operation with its type and name", function()
            local c = conf({ graphql_enabled = true })
            log(c, { path = "/graphql", headers = { ["content-type"] = "application/json" },
                     body = cjson.encode({ query = "mutation AddUser { addUser { id } }" }),
                     var = { request_id = "r-gql" } })
            local e = buffered(c)[1]
            assert.equals("GRAPHQL_API", e.productType)
            assert.equals("MUTATION", e.gqlOperationType)
            assert.equals("AddUser", e.gqlOperationName)
            assert.equals("gql:tenantA:r-gql", e.idempotencyKey)
            assert.equals("SUCCESS", e.executionStatus)
        end)

        it("meters a WebSocket handshake once per connection, keyed on Kong's request id", function()
            local c = conf({ websocket_enabled = true })
            -- The client reuses its Sec-WebSocket-Key: still two connections.
            for _, id in ipairs({ "r-ws1", "r-ws2" }) do
                log(c, { method = "GET", path = "/ws", status = 101, var = { request_id = id },
                         headers = { upgrade = "websocket", ["Sec-WebSocket-Key"] = "same-key" } })
            end
            local evs = buffered(c)
            assert.equals(2, #evs)
            assert.equals("WEBSOCKET_API", evs[1].productType)
            assert.equals("ws:tenantA:r-ws1", evs[1].idempotencyKey)
            assert.equals("ws:tenantA:r-ws2", evs[2].idempotencyKey)
            assert.equals("same-key", evs[1].wsConnectionId)
            assert.is_nil(evs[1].executionStatus)   -- 101 is not a final outcome
        end)

        it("leaves gRPC, GraphQL and WebSocket alone unless each is enabled", function()
            local c = conf()
            log(c, { path = "/acme.UserService/GetUser", headers = { ["content-type"] = "application/grpc" } })
            assert.equals("API", buffered(c)[1].productType)
        end)

        it("uses an unverified token's claims for neither customerId nor keyId", function()
            local c = conf()
            -- jwt_allow_unverified_signature let this token through; the route's
            -- consumer is the identity.
            log(c, { method = "GET", consumer = { custom_id = "consumer_1" },
                     claims = { signature_verified = false, customer_id = "forged", key_id = "forged-key" } })
            local e = buffered(c)[1]
            assert.equals("consumer_1", e.customerId)
            assert.is_nil(e.metadata.keyId)
            -- A verified token supplies both.
            log(c, { method = "GET", claims = { signature_verified = true, customer_id = "cust_v", key_id = "key-1" } })
            e = buffered(c)[2]
            assert.equals("cust_v", e.customerId)
            assert.equals("key-1", e.metadata.keyId)
        end)

        it("counts the events it skips, by reason", function()
            local c = conf({ product_type = "AI_AGENT", agent_id_header = ngx.null })
            log(c, { method = "GET" })    -- AI_AGENT without an agent id
            assert.equals(1, dict.store["aforo_dropped:missing_fields"])
        end)

        it("builds every idempotency key from Kong's request id, never a clock (Rule #21)", function()
            local f = assert(io.open("handler.lua"))
            local src = f:read("*a")
            f:close()
            local n = 0
            for line in src:gmatch("[^\n]+") do
                if line:find("%.idempotencyKey%s*=") and not line:find("^%s*%-%-") then
                    n = n + 1
                    assert.is_nil(line:find("ngx%.now") or line:find("os%.time") or line:find("os%.clock")
                        or line:find("uuid%("), "idempotency key built from a clock or a random value: " .. line)
                    assert.truthy(line:find("request_id", 1, true), "idempotency key not from request_id: " .. line)
                end
            end
            assert.is_true(n >= 5)   -- API, MCP, gRPC, GraphQL, WebSocket
        end)
    end)

    describe("schema", function()
        local config_fields, saved_typedefs

        lazy_setup(function()
            saved_typedefs = package.loaded["kong.db.schema.typedefs"]
            package.loaded["kong.db.schema.typedefs"] = { no_consumer = {}, protocols_http = {} }
            package.loaded["schema"] = nil
            local schema = require("schema")
            for _, f in ipairs(schema.fields) do
                if f.config then config_fields = f.config.fields end
            end
        end)

        lazy_teardown(function()
            package.loaded["kong.db.schema.typedefs"] = saved_typedefs
        end)

        local function field(name)
            for _, f in ipairs(config_fields) do
                if f[name] then return f[name] end
            end
        end

        it("keeps every description within Kong's 500-character limit", function()
            local too_long = {}
            local function walk(fields, prefix)
                for _, f in ipairs(fields) do
                    local name, def = next(f)
                    if def.description and #def.description > 500 then
                        too_long[#too_long + 1] = prefix .. name .. " (" .. #def.description .. ")"
                    end
                    if def.fields then walk(def.fields, prefix .. name .. ".") end
                    if def.elements and def.elements.fields then
                        walk(def.elements.fields, prefix .. name .. "[].")
                    end
                end
            end
            walk(config_fields, "config.")
            -- Longer and Kong fails at boot: "length must be at most 500".
            assert.same({}, too_long)
        end)

        it("declares the AI_AGENT identity settings", function()
            assert.equals("string", field("agent_id").type)
            assert.is_nil(field("agent_id").default)
            assert.equals("X-Aforo-Agent-Id", field("agent_id_header").default)
            assert.equals("X-Aforo-Session-Id", field("session_id_header").default)
            assert.equals("X-Aforo-Trace-Id", field("trace_id_header").default)
        end)

        it("declares status_outcomes, which org-service writes, as a map of status code to outcome", function()
            local f = field("status_outcomes")
            assert.equals("map", f.type)
            assert.equals("^[2-5]%d%d$", f.keys.match)
            assert.truthy(("404"):match(f.keys.match))
            assert.falsy(("1xx"):match(f.keys.match))
            assert.equals(11, #f.values.one_of)
        end)
    end)
end)

-- ── MCP tool-call outcome from the upstream's answer (2.8.5) ────────────────
-- A tool that fails inside an HTTP 200 (a JSON-RPC error, or isError: true)
-- used to be metered SUCCESS, because the status came from the HTTP code only.
describe("MCP tool-call outcome from the answer", function()
    local dict
    local function conf(o)
        local c = {
            aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
            api_key = "sk_A", tenant_id = "tenantA", default_metric = "tool_calls",
            product_type = "MCP_SERVER",
            exclude_paths = { "/health" }, exclude_status_codes = {},
        }
        for k, v in pairs(o or {}) do c[k] = v end
        return c
    end
    local function call(id, name)
        return { jsonrpc = "2.0", id = id, method = "tools/call", params = { name = name or "send_sms" } }
    end
    -- Body filter, as nginx drives it: each chunk, then the last (empty) one.
    local function stream(c, chunks)
        for _, chunk in ipairs(chunks) do
            ngx.arg = { chunk, false }
            handler:body_filter(c)
            assert.equals(chunk, ngx.arg[1])   -- passed through unchanged
        end
        ngx.arg = { "", true }
        handler:body_filter(c)
        ngx.arg = nil
    end
    -- One MCP POST: request body, upstream answer (chunks), response headers, status.
    local function request(c, opts)
        mock_kong.request._headers = {}
        mock_kong.response._headers = opts.response or { ["Content-Type"] = "application/json" }
        mock_kong.ctx.shared = {
            aforo_jwt_claims = { signature_verified = true, customer_id = "cust_a" },
            aforo_raw_body = opts.body,
            aforo_mcp_answer = opts.no_capture and nil or { parts = {}, size = 0 },
        }
        local m, p, st = mock_kong.request.get_method, mock_kong.request.get_path, mock_kong.response.get_status
        mock_kong.request.get_method = function() return "POST" end
        mock_kong.request.get_path = function() return "/mcp" end
        mock_kong.response.get_status = function() return opts.status or 200 end
        if opts.answer then stream(c, type(opts.answer) == "table" and opts.answer or { opts.answer }) end
        ngx.var = { request_id = opts.request_id or "kongreq" }
        handler:log(c)
        ngx.var = nil
        mock_kong.request.get_method, mock_kong.request.get_path, mock_kong.response.get_status = m, p, st
    end
    local function statuses(c)
        local out = {}
        for i, e in ipairs(dict.store[handler._buffer_key(c)] or {}) do
            out[i] = cjson.decode(e).executionStatus
        end
        return out
    end

    before_each(function()
        dict = new_shared_dict()
        ngx.shared.aforo_buffer = dict
        ngx.timers = {}
    end)

    it("meters a tool that failed inside a 200 as ERROR, a timeout as TIMEOUT, the rest SUCCESS", function()
        local c = conf()
        local body = cjson.encode({ call(4), call(5, "check_balance"), call(6), call(7) })
        local answer = cjson.encode({
            { jsonrpc = "2.0", id = 4, result = { content = { { type = "text", text = "sent" } }, isError = false } },
            { jsonrpc = "2.0", id = 5, result = { content = {} } },
            { jsonrpc = "2.0", id = 6, result = { content = { { type = "text", text = "bad number" } }, isError = true } },
            { jsonrpc = "2.0", id = 7, error = { code = -32001, message = "Request timed out" } },
        })
        request(c, { body = body, answer = answer })
        assert.same({ "SUCCESS", "SUCCESS", "ERROR", "TIMEOUT" }, statuses(c))
    end)

    it("meters a JSON-RPC error (unknown tool, bad params) as ERROR", function()
        local c = conf()
        request(c, { body = cjson.encode(call(1, "no_such_tool")),
                     answer = cjson.encode({ jsonrpc = "2.0", id = 1,
                                             error = { code = -32602, message = "Unknown tool" } }) })
        assert.same({ "ERROR" }, statuses(c))
    end)

    it("reads the answer from an SSE stream split across chunks, with CRLF and multi-line data", function()
        local c = conf()
        local sse = "event: message\r\nid: 1\r\n"
            .. "data: {\"jsonrpc\":\"2.0\",\r\n"
            .. "data: \"method\":\"notifications/progress\",\"params\":{}}\r\n\r\n"
            .. "event: message\r\n"
            .. "data: {\"jsonrpc\":\"2.0\",\"id\":9,\"result\":{\"content\":[],\"isError\":true}}\r\n\r\n"
        request(c, { body = cjson.encode(call(9)),
                     response = { ["Content-Type"] = "text/event-stream" },
                     answer = { sse:sub(1, 40), sse:sub(41, 120), sse:sub(121) } })
        assert.same({ "ERROR" }, statuses(c))
        assert.equals(2, #handler._sse_messages(sse))
    end)

    it("keeps the HTTP outcome when the answer was not seen or does not answer the call", function()
        local c = conf()
        local ok_result = cjson.encode({ jsonrpc = "2.0", id = 1, result = { isError = true } })
        -- compressed
        request(c, { body = cjson.encode(call(1)), answer = ok_result,
                     response = { ["Content-Type"] = "application/json", ["Content-Encoding"] = "gzip" } })
        -- larger than the cap
        request(c, { body = cjson.encode(call(1)), answer = { string.rep("x", 1048577) } })
        -- not JSON
        request(c, { body = cjson.encode(call(1)), answer = "<html>oops</html>" })
        -- an answer to another id; and the string "1" is not the number 1
        request(c, { body = cjson.encode(call(2)), answer = ok_result })
        request(c, { body = cjson.encode(call("1")), answer = ok_result })
        -- a stream that closed before the answer
        request(c, { body = cjson.encode(call(1)), response = { ["Content-Type"] = "text/event-stream" },
                     answer = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\n" })
        -- nothing kept (no answer capture)
        request(c, { body = cjson.encode(call(1)), no_capture = true })
        assert.same({ "SUCCESS", "SUCCESS", "SUCCESS", "SUCCESS", "SUCCESS", "SUCCESS", "SUCCESS" }, statuses(c))
    end)

    it("leaves a non-2xx answer its HTTP outcome, whatever the body says", function()
        local c = conf()
        request(c, { body = cjson.encode(call(1)), status = 400,
                     answer = cjson.encode({ jsonrpc = "2.0", id = 1, result = { isError = false } }) })
        request(c, { body = cjson.encode(call(1)), status = 503,
                     answer = cjson.encode({ jsonrpc = "2.0", id = 1, result = { isError = false } }) })
        assert.same({ "VALIDATION_FAILED", "ERROR" }, statuses(c))
    end)

    it("does not keep an answer, or touch the body, when nothing asked for it", function()
        mock_kong.ctx.shared = {}
        ngx.arg = { "chunk", false }
        handler:body_filter(conf())
        assert.equals("chunk", ngx.arg[1])
        assert.is_nil(mock_kong.ctx.shared.aforo_mcp_answer)
        ngx.arg = nil
    end)

    it("the access phase keeps the answer only for a POST with a tools/call that has an id", function()
        local function access(body, method)
            mock_kong.ctx.shared = {}
            mock_kong.request._headers = {}
            local m, b = mock_kong.request.get_method, mock_kong.request.get_raw_body
            mock_kong.request.get_method = function() return method or "POST" end
            mock_kong.request.get_raw_body = function() return body end
            local req = ngx.req
            ngx.req = { get_body_file = function() return nil end }
            handler:access(conf())
            ngx.req = req
            mock_kong.request.get_method, mock_kong.request.get_raw_body = m, b
            return mock_kong.ctx.shared.aforo_mcp_answer ~= nil
        end
        assert.is_true(access(cjson.encode(call(1))))
        assert.is_true(access(cjson.encode({ { jsonrpc = "2.0", id = 1, method = "ping" }, call(2) })))
        assert.is_false(access('{"jsonrpc":"2.0","method":"tools/call","params":{"name":"t"}}'))  -- no id
        assert.is_false(access('{"jsonrpc":"2.0","id":1,"method":"tools/list"}'))
        assert.is_false(access(cjson.encode(call(1)), "GET"))
    end)
end)

-- ── MCP_SERVER request bodies (2.8.5) ────────────────────────────────────────
-- A body that is not JSON-RPC 2.0 used to reach the API unbilled, and one
-- over 1 MB was not read and so not billed: both let a tool run for free.
describe("MCP_SERVER request bodies", function()
    local dict
    local function conf(o)
        local c = {
            aforo_endpoint = "http://ingestor.test/v1/ingest/batch",
            api_key = "sk_A", tenant_id = "tenantA", default_metric = "tool_calls",
            product_type = "MCP_SERVER",
            exclude_paths = { "/mcp/health" }, exclude_status_codes = {},
        }
        for k, v in pairs(o or {}) do c[k] = v end
        return c
    end
    -- Access, then (unless refused) log. opts: body (nil = not readable), method, path, log.
    local function request(c, opts)
        mock_kong.request._headers = {}
        mock_kong.response._headers = { ["Content-Type"] = "application/json" }
        mock_kong.response._exit = nil
        mock_kong.ctx.shared = { aforo_jwt_claims = { signature_verified = true, customer_id = "cust_a" } }
        local m, p, b = mock_kong.request.get_method, mock_kong.request.get_path, mock_kong.request.get_raw_body
        mock_kong.request.get_method = function() return opts.method or "POST" end
        mock_kong.request.get_path = function() return opts.path or "/mcp" end
        mock_kong.request.get_raw_body = function() return opts.body end
        local req = ngx.req
        ngx.req = { get_body_file = function() return nil end }
        handler:access(c)
        ngx.req = req
        if opts.log ~= false and not mock_kong.response._exit then
            ngx.var = { request_id = opts.request_id or "kongreq" }
            handler:log(c)
            ngx.var = nil
        end
        mock_kong.request.get_method, mock_kong.request.get_path, mock_kong.request.get_raw_body = m, p, b
        return mock_kong.response._exit
    end
    local function buffered(c)
        local out = {}
        for i, e in ipairs(dict.store[handler._buffer_key(c)] or {}) do out[i] = cjson.decode(e) end
        return out
    end

    before_each(function()
        dict = new_shared_dict()
        ngx.shared.aforo_buffer = dict
        ngx.timers = {}
    end)

    it("refuses a POST that is not JSON-RPC 2.0 with 400 and a JSON-RPC error, and bills nothing", function()
        local c = conf()
        local cases = {
            { "not json at all", -32700 },
            { "", -32700 },
            { '{"jsonrpc":"2.0","method":"tools/call",}', -32700 },              -- trailing comma
            { '{"method":"tools/call","id":1,"params":{"name":"send_sms"}}', -32600 }, -- no jsonrpc
            { '{"jsonrpc":"1.0","method":"tools/call","id":1}', -32600 },
            { '{"jsonrpc":"2.0","method":5,"id":1}', -32600 },
            { '{"jsonrpc":"2.0","id":1}', -32600 },                                -- neither request nor response
            { '[]', -32600 }, { '{}', -32600 }, { '42', -32600 }, { 'null', -32600 },
            { '[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a"}},{"id":2,"method":"tools/call"}]', -32600 },
        }
        for _, case in ipairs(cases) do
            local exit = request(c, { body = case[1] })
            assert.is_table(exit, case[1])
            assert.equals(400, exit.status)
            assert.equals("2.0", exit.body.jsonrpc)
            assert.equals(cjson.null, exit.body.id)
            assert.equals(case[2], exit.body.error.code, case[1])
        end
        assert.equals(0, #buffered(c))
    end)

    it("lets well-formed messages through: requests, notifications, a client's response, batches", function()
        local c = conf()
        for _, body in ipairs({
            '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
            '{"jsonrpc":"2.0","method":"notifications/initialized"}',
            '{"jsonrpc":"2.0","id":"srv-1","result":{"content":[]}}',           -- answer to a server request
            '{"jsonrpc":"2.0","id":"srv-2","error":{"code":-1,"message":"no"}}',
            '[{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"a"}},{"jsonrpc":"2.0","method":"notifications/x"}]',
        }) do
            assert.is_nil(request(c, { body = body }), body)
        end
        assert.equals(1, #buffered(c))   -- the one tools/call
    end)

    it("checks only POSTs on an MCP_SERVER product, and not on an excluded path", function()
        assert.is_nil(request(conf(), { method = "GET", body = "" }))
        assert.is_nil(request(conf(), { method = "DELETE", body = "" }))
        assert.is_nil(request(conf(), { path = "/mcp/health", body = "ok" }))
        -- An API product with mcp_enabled: a non-JSON-RPC body is an ordinary API call.
        assert.is_nil(request(conf({ product_type = "API", mcp_enabled = true }), { body = "plain text" }))
    end)

    it("bills a POST whose body could not be read (over 1 MB) as one tools/call, and checks its quota", function()
        local c = conf()
        assert.is_nil(request(c, { body = nil }))
        local evs = buffered(c)
        assert.equals(1, #evs)
        assert.equals("MCP_SERVER", evs[1].productType)
        assert.equals("unknown", evs[1].toolName)
        assert.equals(1, evs[1].quantity)
        -- A request this plugin's access phase never saw (key-auth answered 401) is not billed this way.
        mock_kong.ctx.shared = { aforo_jwt_claims = { signature_verified = true, customer_id = "cust_a" } }
        local m = mock_kong.request.get_method
        mock_kong.request.get_method = function() return "POST" end
        ngx.var = { request_id = "kongreq-401" }
        handler:log(c)
        ngx.var = nil
        mock_kong.request.get_method = m
        assert.equals(1, #buffered(c))
    end)
end)
