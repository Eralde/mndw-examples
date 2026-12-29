-- What the plugin keeps: settings, secrets, the waiting messages and what each channel last did. Four documents in
-- the plugin's storage, loaded once and written when they change.
--   settings.json  what the page shows and edits
--   secrets.json   tokens, topics and secret addresses; the page can replace them but never read them
--   queue.json     the waiting messages; it exists only while some wait
--   state.json     the last success and error of each channel, the counters, the id of the boot already announced
local mndw = require("mndw")
local channels = require("channels")

local json = mndw.json

local M = {}

M.settings = nil
M.secrets = nil
M.queue = nil
M.state = nil

-- Which documents the sender changed in memory and has not written yet; `flush` writes them.
local dirty = {}

local function read(name)
  local text, code = mndw.storage.read(name)

  if text == nil then
    if code ~= "not_found" then
      mndw.log("storage: could not read " .. name .. ": " .. tostring(code))
    end

    return {}
  end

  local value = json.decode(text)

  if type(value) ~= "table" then
    mndw.log("storage: " .. name .. " is not a JSON object; starting without it")

    return {}
  end

  return value
end

local function write(name, value)
  local saved, code = mndw.storage.write(name, json.encode(value))

  if saved == nil then
    mndw.log("storage: could not write " .. name .. ": " .. tostring(code))
  end

  return saved ~= nil
end

local function copy(table_value)
  local result = {}

  for key, value in pairs(table_value) do
    result[key] = value
  end

  return result
end

-- A stamp (see timebase.lua) from what was stored; a bare number is a wall time with no boot.
local function stamp_of(value)
  if type(value) == "number" then
    return {at = value}
  elseif type(value) == "table" and type(value.at) == "number" then
    return value
  end

  return nil
end

function M.load()
  local settings = read("settings.json")

  M.settings = {
    language = settings.language == "ru" and "ru" or "en",
    restartNotice = settings.restartNotice ~= false,
    channels = {},
  }

  local stored = type(settings.channels) == "table" and settings.channels or {}

  for _, kind in ipairs(channels.ORDER) do
    local entry = copy(channels.kinds[kind].defaults)

    if type(stored[kind]) == "table" then
      for key, default in pairs(entry) do
        if type(stored[kind][key]) == type(default) then
          entry[key] = stored[kind][key]
        end
      end
    end

    M.settings.channels[kind] = entry
  end

  M.secrets = read("secrets.json")

  local queue = read("queue.json")

  M.queue = {}

  for _, kind in ipairs(channels.ORDER) do
    local items = type(queue[kind]) == "table" and queue[kind] or {}

    M.queue[kind] = {}

    for _, item in ipairs(items) do
      if type(item) == "table" and type(item.at) == "number" then
        local boot = type(item.boot) == "string" and item.boot or nil
        local up = type(item.up) == "number" and item.up or nil

        if type(item.text) == "string" then
          M.queue[kind][#M.queue[kind] + 1] = {text = item.text, at = item.at, boot = boot, up = up}
        elseif item.kind == "restarted" and up ~= nil then
          M.queue[kind][#M.queue[kind] + 1] = {kind = "restarted", at = item.at, boot = boot, up = up}
        end
      end
    end
  end

  local state = read("state.json")

  M.state = {channels = {}, counters = {}, bootId = type(state.bootId) == "string" and state.bootId or nil}

  for _, kind in ipairs(channels.ORDER) do
    local entry = type(state.channels) == "table" and state.channels[kind] or {}

    M.state.channels[kind] = {
      lastOk = stamp_of(entry.lastOk),
      lastError = type(entry.lastError) == "table" and stamp_of(entry.lastError) and entry.lastError or nil,
    }
  end

  for _, name in ipairs({"sent", "failed", "dropped", "expired", "lost", "summaries", "tests"}) do
    local count = type(state.counters) == "table" and state.counters[name] or 0

    M.state.counters[name] = type(count) == "number" and count or 0
  end
end

function M.save_settings()
  return write("settings.json", M.settings)
end

function M.save_secrets()
  return write("secrets.json", M.secrets)
end

function M.save_state()
  local state = {channels = {}, counters = M.state.counters, bootId = M.state.bootId}

  for kind, entry in pairs(M.state.channels) do
    state.channels[kind] = {lastOk = entry.lastOk, lastError = entry.lastError}
  end

  return write("state.json", state)
end

-- The queue is written only while a message waits; with none waiting, the document is removed.
function M.save_queue()
  local waiting = false
  local document = {}

  for kind, items in pairs(M.queue) do
    if #items > 0 then
      waiting = true
      document[kind] = json.array(items)
    end
  end

  if waiting then
    return write("queue.json", document)
  end

  local removed, code = mndw.storage.remove("queue.json")

  if removed == nil then
    mndw.log("storage: could not remove queue.json: " .. tostring(code))
  end

  return removed ~= nil
end

-- Says that a document changed in memory ("queue" or "state"); the next `flush` writes it.
function M.mark(name)
  dirty[name] = true
end

-- Writes what was marked. Waits, so it never runs inside pcall.
function M.flush()
  local queue_changed = dirty.queue
  local state_changed = dirty.state

  dirty = {}

  if queue_changed then
    M.save_queue()
  end

  if state_changed then
    M.save_state()
  end
end

function M.secret_set(kind, name)
  local secrets = M.secrets[kind]

  return type(secrets) == "table" and type(secrets[name]) == "string" and secrets[name] ~= ""
end

-- Whether a channel has everything it needs to send.
function M.configured(kind)
  local spec = channels.kinds[kind]
  local settings = M.settings.channels[kind]

  for _, name in ipairs(spec.required) do
    if settings[name] == "" then
      return false
    end
  end

  for _, secret in ipairs(spec.secrets) do
    if secret.required and not M.secret_set(kind, secret.name) then
      return false
    end
  end

  return true
end

return M
