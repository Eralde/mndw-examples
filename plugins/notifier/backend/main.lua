-- Notifications: sends a message to Telegram, ntfy or a webhook. The page here edits the settings; the sender task
-- does the sending (sender.lua); notify.sh is the only thing that touches the network.
local mndw = require("mndw")
local channels = require("channels")
local kinds = require("kinds")
local listener = require("listener")
local rules = require("rules")
local sender = require("sender")
local store = require("store")
local timebase = require("timebase")

local json = mndw.json

local started_at = mndw.now()
local ready = false
local ready_event = mndw.event()

local function reply(status, value)
  return {status = status, headers = {["Cache-Control"] = "no-store"}, json = value}
end

local function invalid(code, field)
  return reply(422, {error = "invalid", code = code, field = field})
end

-- The handlers wait for the documents to be loaded; the loading task wakes them all.
local function await_ready()
  if not ready then
    ready_event:wait(10)
  end

  return ready
end

local function body_of(request)
  local value = json.decode(request.body or "")

  if type(value) ~= "table" or value == json.null then
    return nil
  end

  return value
end

local function channel_view(kind)
  local spec = channels.kinds[kind]
  local settings = store.settings.channels[kind]
  local state = sender.runtime[kind]
  local items = store.queue[kind]
  local wall = mndw.time()
  local mono = mndw.now()
  local view = {
    enabled = settings.enabled,
    configured = store.configured(kind),
    secrets = {},
    waiting = #items,
    oldest = items[1] and timebase.wall_of(items[1], wall, mono) or nil,
    stopped = state.stopped,
  }
  local last = store.state.channels[kind]

  -- What happened in this boot is shown by the uptime, so a clock that was set since does not make it look old.
  if last.lastOk ~= nil then
    view.lastOk = timebase.wall_of(last.lastOk, wall, mono)
  end

  if last.lastError ~= nil then
    view.lastError = {
      code = last.lastError.code,
      at = timebase.wall_of(last.lastError, wall, mono),
      http = last.lastError.http,
    }
  end

  for name in pairs(spec.fields) do
    view[name] = settings[name]
  end

  for _, secret in ipairs(spec.secrets) do
    view.secrets[secret.name] = store.secret_set(kind, secret.name)
  end

  -- The sender plans on the plugin's own clock; the page reads the device's clock.
  if #items > 0 and settings.enabled and state.stopped == nil and state.next_at > mono then
    view.nextTryAt = math.ceil(wall + (state.next_at - mono))
  end

  return view
end

-- What the person asked to be told about, and the plugins that wrote a message (each with its own switch).
local function kinds_view()
  local view = {}

  for _, id in ipairs(kinds.ORDER) do
    view[id] = {on = store.settings.kinds[id].on}
  end

  view.notices.level = store.settings.kinds.notices.level
  view.clients.random = store.settings.kinds.clients.random

  return view
end

local function plugins_view()
  local list = {}

  for id, plugin in pairs(store.state.noticePlugins) do
    list[#list + 1] = {id = id, label = plugin.label, on = store.settings.kinds.notices.plugins[id] ~= false}
  end

  table.sort(list, function(left, right)
    if left.label ~= right.label then
      return left.label < right.label
    end

    return left.id < right.id
  end)

  return json.array(list)
end

local function state_view()
  local view = {
    language = store.settings.language,
    kinds = kinds_view(),
    noticePlugins = plugins_view(),
    wget = sender.wget(),
    now = math.floor(mndw.time()),
    channels = {},
  }

  for _, kind in ipairs(channels.ORDER) do
    view.channels[kind] = channel_view(kind)
  end

  return view
end

local function copy(source)
  local result = {}

  for key, value in pairs(source) do
    result[key] = value
  end

  return result
end

local function field_code(name)
  return name == "api" and "invalid-address" or name == "server" and "invalid-address" or "invalid-" .. name
end

-- The secrets a save sets or removes. A secret that is not in the request, or is in it empty, stays as it is: an old
-- page or a slip must never delete one. Only `removeSecrets` names the ones to remove. When the place the secrets are
-- sent to changed (the address, or the proxy it goes through), every secret that is set must be typed again or removed.
local function merge_secrets(kind, spec, given, removing, must_repeat)
  local merged = copy(store.secrets[kind] or {})

  for _, secret in ipairs(spec.secrets) do
    local value = given[secret.name]

    if removing[secret.name] then
      merged[secret.name] = nil
    elseif value == nil or value == "" then
      if must_repeat and store.secret_set(kind, secret.name) then
        return nil, invalid("secret-required", secret.name)
      end
    else
      local checked = type(value) == "string" and secret.check(value)

      if not checked then
        return nil, invalid(field_code(secret.name), secret.name)
      end

      merged[secret.name] = checked
    end
  end

  return merged
end

-- The names in `removeSecrets` as a set; nil when the list is not a list of this channel's secret names, or names a
-- secret that the request also sets.
local function removals(spec, listed, given)
  local names = {}
  local removing = {}

  for _, secret in ipairs(spec.secrets) do
    names[secret.name] = true
  end

  if listed == nil then
    return removing
  elseif type(listed) ~= "table" then
    return nil
  end

  for _, name in ipairs(listed) do
    if type(name) ~= "string" or not names[name] or (given[name] ~= nil and given[name] ~= "") then
      return nil
    end

    removing[name] = true
  end

  return removing
end

local function missing_for_enabled(kind, spec, settings, secrets)
  for _, name in ipairs(spec.required) do
    if settings[name] == "" then
      return name
    end
  end

  for _, secret in ipairs(spec.secrets) do
    if secret.required and (type(secrets[secret.name]) ~= "string" or secrets[secret.name] == "") then
      return secret.name
    end
  end

  return nil
end

local function save_channel(body)
  local kind = body.id
  local spec = type(kind) == "string" and channels.kinds[kind]

  if not spec then
    return reply(404, {error = "unknown-channel"})
  end

  local current = store.settings.channels[kind]
  local changed = copy(current)

  if type(body.enabled) == "boolean" then
    changed.enabled = body.enabled
  end

  for name, check in pairs(spec.fields) do
    if body[name] ~= nil then
      local checked = check(body[name])

      if checked == nil then
        return invalid(field_code(name), name)
      end

      changed[name] = checked
    end
  end

  local given = type(body.secrets) == "table" and body.secrets or {}
  -- A proxy sees the whole request when the address is plain http, so a new proxy counts as a new address.
  local address_changed = (spec.address ~= nil and changed[spec.address] ~= current[spec.address])
    or changed.proxy ~= current.proxy
  local replaces_address = spec.secret_address ~= nil and given[spec.secret_address] ~= nil
    and given[spec.secret_address] ~= ""
  local removing = removals(spec, body.removeSecrets, given)

  if removing == nil then
    return reply(400, {error = "bad-request"})
  end

  local merged, problem = merge_secrets(kind, spec, given, removing, address_changed or replaces_address)

  if merged == nil then
    return problem
  end

  if changed.enabled then
    local missing = missing_for_enabled(kind, spec, changed, merged)

    if missing ~= nil then
      return invalid("required", missing)
    end
  end

  store.settings.channels[kind] = changed
  store.secrets[kind] = merged
  store.save_settings()
  store.save_secrets()
  sender.reset(kind)

  return reply(200, channel_view(kind))
end

-- The changes to the kinds of events, checked before any of them is made, so a request with one wrong part changes
-- nothing. `patch` is {<kind> = {on, level, random, plugins = {<plugin> = on}}}; what it leaves out stays.
local function check_kinds(patch)
  if type(patch) ~= "table" then
    return false
  end

  for id, change in pairs(patch) do
    if type(id) ~= "string" or not kinds.is_kind(id) or type(change) ~= "table" then
      return false
    elseif change.on ~= nil and type(change.on) ~= "boolean" then
      return false
    elseif change.level ~= nil and (id ~= "notices" or not rules.notice_level(change.level)) then
      return false
    elseif change.random ~= nil and (id ~= "clients" or type(change.random) ~= "boolean") then
      return false
    elseif change.plugins ~= nil then
      if id ~= "notices" or type(change.plugins) ~= "table" then
        return false
      end

      for plugin, on in pairs(change.plugins) do
        if store.state.noticePlugins[plugin] == nil or type(on) ~= "boolean" then
          return false
        end
      end
    end
  end

  return true
end

local function apply_kinds(patch)
  for id, change in pairs(patch) do
    local setting = store.settings.kinds[id]

    if change.on ~= nil then
      setting.on = change.on
    end

    if change.level ~= nil then
      setting.level = change.level
    end

    if change.random ~= nil then
      setting.random = change.random
    end

    for plugin, on in pairs(change.plugins or {}) do
      -- Only a plugin that was switched off is kept: the others are on.
      if on then
        setting.plugins[plugin] = nil
      else
        setting.plugins[plugin] = false
      end
    end
  end
end

local function save_general(body)
  local language = body.language == nil and store.settings.language or rules.language(body.language)

  if language == nil then
    return invalid("invalid-language", "language")
  end

  if body.kinds ~= nil and not check_kinds(body.kinds) then
    return invalid("invalid-kinds", "kinds")
  end

  store.settings.language = language

  if body.kinds ~= nil then
    apply_kinds(body.kinds)
  end

  store.save_settings()

  return reply(200, state_view())
end

local function search_chats(body)
  local settings = store.settings.channels.telegram
  local token = body.token
  local api = body.api == nil and settings.api or rules.server(body.api)
  local proxy = body.proxy == nil and settings.proxy or rules.proxy(body.proxy)

  if api == nil then
    return invalid("invalid-address", "api")
  elseif proxy == nil then
    return invalid("invalid-proxy", "proxy")
  end

  if token == nil or token == "" then
    token = (store.secrets.telegram or {}).token

    -- A stored token goes only to the stored address, through the stored proxy.
    if api ~= settings.api or proxy ~= settings.proxy then
      return invalid("secret-required", "token")
    end
  end

  if token == nil then
    return invalid("required", "token")
  elseif not rules.telegram_token(token) then
    return invalid("invalid-token", "token")
  end

  local answer = sender.ask({kind = "chats", api = api, token = token, proxy = proxy})

  if answer == nil then
    return reply(504, {error = "timeout"})
  end

  return reply(200, answer)
end

local function counters()
  local result = {
    uptimeSeconds = math.floor(mndw.now() - started_at),
    rssKb = mndw.rss_kb() or json.null,
  }

  for name, count in pairs(store.state.counters) do
    result[name] = count
  end

  for _, kind in ipairs(channels.ORDER) do
    result["waiting_" .. kind] = #store.queue[kind]
  end

  return result
end

mndw.http("GET", "/state", function()
  if not await_ready() then
    return reply(503, {error = "starting"})
  end

  return reply(200, state_view())
end)

-- The routes that write settings or secrets take turns: every write of a document lets another request run, and two
-- of them could undo each other. A turn is held for at most `TURN_LIMIT` seconds (a write takes milliseconds). A
-- request that has no turn within that time answers 503 "busy". A turn that was never given back (the request that
-- held it failed, and a waiting call cannot run inside pcall to catch that) is taken over when its time is out, so a
-- failure delays the next request by at most `TURN_LIMIT` seconds and never blocks it. The limit is far below the 30 s
-- after which the host answers 504 to a request, so a request that waits still gets its answer in time.
local TURN_LIMIT = 5
local turn = nil
local turn_over = mndw.event()

local function in_turn(handle)
  return function(body)
    local came = mndw.now()

    while turn ~= nil and mndw.now() - turn.since < TURN_LIMIT and mndw.now() - came < TURN_LIMIT do
      turn_over:wait(math.max(0.1, math.min(TURN_LIMIT - (mndw.now() - turn.since), TURN_LIMIT - (mndw.now() - came))))
    end

    if turn ~= nil and mndw.now() - turn.since < TURN_LIMIT then
      return reply(503, {error = "busy"})
    end

    local mine = {since = mndw.now()}

    turn = mine

    local answer = handle(body)

    if turn == mine then
      turn = nil
    end

    while turn_over:notify() do
    end

    return answer
  end
end

-- A POST route: the body is read as a JSON object and the handler runs once the documents are loaded.
local function post(path, handle)
  mndw.http("POST", path, function(request)
    local body = body_of(request)

    if body == nil then
      return reply(400, {error = "bad-request"})
    end

    if not await_ready() then
      return reply(503, {error = "starting"})
    end

    return handle(body)
  end)
end

post("/settings", in_turn(save_general))
post("/channel/save", in_turn(save_channel))

post("/channel/test", function(body)
  local kind = body.id

  if type(kind) ~= "string" or channels.kinds[kind] == nil then
    return reply(404, {error = "unknown-channel"})
  elseif not store.configured(kind) then
    return reply(409, {error = "not-configured"})
  end

  local answer = sender.ask({kind = "test", channel = kind})

  if answer == nil then
    return reply(504, {error = "timeout"})
  end

  return reply(200, answer)
end)

-- Takes everything of a channel away: the settings, the secrets, the waiting messages, what the sender remembers and
-- what the page shows of the last success and problem. One request, and all of it or none.
post("/channel/reset", in_turn(function(body)
  local kind = body.id

  if type(kind) ~= "string" or channels.kinds[kind] == nil then
    return reply(404, {error = "unknown-channel"})
  end

  local restore = sender.forget(kind)

  if not store.reset_channel(kind, restore) then
    return reply(500, {error = "internal"})
  end

  return reply(200, channel_view(kind))
end))

post("/channel/clear", function(body)
  local kind = body.id

  if type(kind) ~= "string" or channels.kinds[kind] == nil then
    return reply(404, {error = "unknown-channel"})
  end

  store.queue[kind] = {}
  store.mark("queue")
  store.flush()

  return reply(200, channel_view(kind))
end)

post("/telegram/chats", search_chats)

mndw.http("GET", "/diagnostics", function()
  if not await_ready() then
    return reply(503, {error = "starting"})
  end

  return reply(200, {wget = sender.wget(), bus = listener.status(), counters = counters()})
end)

mndw.on_diagnostics(function()
  if not ready then
    return {}
  end

  return counters()
end)

mndw.spawn(function()
  store.load()
  ready = true

  while ready_event:notify() do
  end

  -- Stamps are read by the seconds since this start of the plugin, which a change of the clock cannot move. A message
  -- that waited over a restart of the plugin is read by the wall time it was written with. This comes before the first
  -- event is read, or its stamp would have no start to count from.
  timebase.start(string.format("run-%.3f", mndw.time()), 0, mndw.now())
  mndw.spawn(listener.run, {scope = "plugin"})
  sender.run()
end, {scope = "plugin"})
