-- Notifications: sends a message to Telegram, ntfy or a webhook. The page here edits the settings; the sender task
-- does the sending (sender.lua); notify.sh is the only thing that touches the network.
local mndw = require("mndw")
local channels = require("channels")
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

local function state_view()
  local view = {
    language = store.settings.language,
    restartNotice = store.settings.restartNotice,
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

local function save_general(body)
  local language = body.language == nil and store.settings.language or rules.language(body.language)

  if language == nil then
    return invalid("invalid-language", "language")
  end

  if body.restartNotice ~= nil and type(body.restartNotice) ~= "boolean" then
    return invalid("invalid-restartNotice", "restartNotice")
  end

  store.settings.language = language

  if body.restartNotice ~= nil then
    store.settings.restartNotice = body.restartNotice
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

post("/settings", save_general)
post("/channel/save", save_channel)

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

post("/channel/clear", function(body)
  local kind = body.id

  if type(kind) ~= "string" or channels.kinds[kind] == nil then
    return reply(404, {error = "unknown-channel"})
  end

  store.queue[kind] = {}
  store.save_queue()

  return reply(200, channel_view(kind))
end)

post("/telegram/chats", search_chats)

mndw.http("GET", "/diagnostics", function()
  if not await_ready() then
    return reply(503, {error = "starting"})
  end

  return reply(200, {wget = sender.wget(), counters = counters()})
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

  sender.run()
end, {scope = "plugin"})
