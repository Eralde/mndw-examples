-- What the plugin keeps: settings, secrets, the waiting messages and what each channel last did. Four documents in
-- the plugin's storage, loaded once and written when they change.
--   settings.json  what the page shows and edits
--   secrets.json   tokens, topics and secret addresses; the page can replace them but never read them
--   queue.json     the waiting messages; it exists only while some wait
--   state.json     the last success and error of each channel, the counters, how far the bus was read, the plugins
--                  that wrote a message
local mndw = require("mndw")
local channels = require("channels")
local kinds = require("kinds")

local json = mndw.json

local M = {}

-- Counted since the plugin was first started; the page shows them in the diagnostics.
M.COUNTERS = {"sent", "failed", "dropped", "expired", "lost", "summaries", "tests", "events", "unknown", "repeats"}
-- The plugins that wrote a message are kept so the page can list them; a handful is all there ever is.
M.NOTICE_PLUGINS_MAX = 50

M.settings = nil
M.secrets = nil
M.queue = nil
M.state = nil

-- Which documents the sender changed in memory and has not written yet; `flush` writes them. A change that may wait
-- (how far the bus was read: after a crash the events are read again, and found to be settled) only says so, and
-- `flush_lazy` writes it, so a stream of events that nobody is told about does not wear the storage.
local dirty = {}
local lazy = {}
local flushing = false
local flushed = mndw.event()
local FLUSH_PATIENCE = 15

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

-- The kinds of events a person asked for. Everything is off until chosen. A settings file of version 0.1 has no
-- `kinds`; its restart switch counts only when it was stored, as a choice or as what the old page saved, and it was
-- the one kind there was.
function M.kinds_of(settings)
  local result = kinds.defaults()
  local stored = type(settings.kinds) == "table" and settings.kinds or nil

  if stored == nil then
    result.restart.on = settings.restartNotice == true

    return result
  end

  for _, id in ipairs(kinds.ORDER) do
    local entry = type(stored[id]) == "table" and stored[id] or {}

    result[id].on = entry.on == true

    if id == "notices" then
      for _, level in ipairs(kinds.LEVELS) do
        if entry.level == level then
          result[id].level = level
        end
      end

      -- Only a plugin that was switched off is kept: the others are on.
      if type(entry.plugins) == "table" then
        for plugin, on in pairs(entry.plugins) do
          if type(plugin) == "string" and on == false then
            result[id].plugins[plugin] = false
          end
        end
      end
    elseif id == "clients" then
      result[id].random = entry.random == true
    end
  end

  return result
end

-- The lines of a waiting message about events, as they were stored: what does not look like a line is left out.
function M.lines_of(stored)
  local lines = {}

  for _, entry in ipairs(type(stored) == "table" and stored or {}) do
    if type(entry) == "table" and type(entry.key) == "string" and type(entry.at) == "number" then
      local values = {}

      for name, value in pairs(type(entry.values) == "table" and entry.values or {}) do
        if type(name) == "string" and (type(value) == "string" or type(value) == "number") then
          values[name] = value
        end
      end

      lines[#lines + 1] = {
        key = entry.key,
        values = values,
        aged = entry.aged == true or nil,
        at = entry.at,
        boot = type(entry.boot) == "string" and entry.boot or nil,
        up = type(entry.up) == "number" and entry.up or nil,
        lag = type(entry.lag) == "number" and entry.lag or 0,
        subject = type(entry.subject) == "string" and entry.subject or nil,
        variant = type(entry.variant) == "string" and entry.variant or nil,
        ts = type(entry.ts) == "number" and entry.ts or nil,
        joined = entry.joined == true or nil,
      }
    end
  end

  return lines
end

function M.notice_plugins_of(stored)
  local plugins = {}

  for id, entry in pairs(type(stored) == "table" and stored or {}) do
    if type(id) == "string" and type(entry) == "table" then
      plugins[id] = {label = type(entry.label) == "string" and entry.label or id}
    end
  end

  return plugins
end

-- A plugin wrote a message: the page lists it, with a switch, from now on. Returns whether it is new.
function M.note_plugin(plugin)
  local known = M.state.noticePlugins[plugin.id]

  if known ~= nil and known.label == plugin.label then
    return false
  end

  local size = 0

  for _ in pairs(M.state.noticePlugins) do
    size = size + 1
  end

  if known == nil and size >= M.NOTICE_PLUGINS_MAX then
    return false
  end

  M.state.noticePlugins[plugin.id] = {label = plugin.label}
  M.mark("state")

  return true
end

-- A plugin was removed: it leaves the list, and its place may be taken by another. Its switch stays in the settings,
-- so a plugin put back keeps what the person chose.
function M.forget_plugin(id)
  if M.state.noticePlugins[id] ~= nil then
    M.state.noticePlugins[id] = nil
    M.mark("state")
  end
end

function M.load()
  local settings = read("settings.json")

  M.settings = {
    language = settings.language == "ru" and "ru" or "en",
    kinds = M.kinds_of(settings),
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
        elseif item.kind == "events" then
          local lines = M.lines_of(item.lines)

          if #lines > 0 then
            M.queue[kind][#M.queue[kind] + 1] = {kind = "events", lines = lines, at = item.at, boot = boot, up = up}
          end
        end
      end
    end
  end

  local state = read("state.json")

  M.state = {
    channels = {},
    counters = {},
    cursor = type(state.cursor) == "string" and state.cursor or nil,
    noticePlugins = M.notice_plugins_of(state.noticePlugins),
  }

  for _, kind in ipairs(channels.ORDER) do
    local entry = type(state.channels) == "table" and state.channels[kind]

    if type(entry) ~= "table" then
      entry = {}
    end

    M.state.channels[kind] = {
      lastOk = stamp_of(entry.lastOk),
      lastError = type(entry.lastError) == "table" and stamp_of(entry.lastError) and entry.lastError or nil,
    }
  end

  for _, name in ipairs(M.COUNTERS) do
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

-- Says that a document changed in memory ("queue" or "state"); the next `flush` writes it.
function M.mark(name)
  dirty[name] = true
end

-- Says that the state changed in a way that may wait for the next `flush_lazy`.
function M.touch_state()
  lazy.state = true
end

local function save_state()
  local state = {
    channels = {},
    counters = M.state.counters,
    cursor = M.state.cursor,
    noticePlugins = M.state.noticePlugins,
  }

  for kind, entry in pairs(M.state.channels) do
    state.channels[kind] = {lastOk = entry.lastOk, lastError = entry.lastError}
  end

  return write("state.json", state)
end

-- The queue is written only while a message waits; with none waiting, the document is removed.
local function save_queue()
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

-- Writes what was marked. Waits, so it never runs inside pcall. The queue goes first: a state that says "read up to
-- here" must never reach the disk before the messages made from what was read. Two tasks write the documents (the
-- reader of the bus and the sender); one that comes while the other writes waits for it, or an older copy of the queue
-- could reach the disk after a newer one, and a message that was sent would be sent again after a restart.
function M.flush()
  local came = mndw.now()

  -- A wake-up is no turn: another writer may take it first, so the wait is by time, not by the number of wake-ups.
  while flushing and mndw.now() - came < FLUSH_PATIENCE do
    flushed:wait(FLUSH_PATIENCE)
  end

  local queue_changed = dirty.queue
  local state_changed = dirty.state

  dirty = {}

  if state_changed then
    lazy.state = false
  end

  flushing = true

  local queue_ok = true
  local state_ok = true

  if queue_changed then
    queue_ok = save_queue()
  end

  -- The state says how far the bus was read; with the messages made from it not safe, it stays where it was.
  if state_changed then
    state_ok = queue_ok and save_state()
  end

  flushing = false

  -- What could not be written stays marked, and the next flush tries again.
  dirty.queue = dirty.queue or not queue_ok or nil
  dirty.state = dirty.state or not state_ok or nil

  while flushed:notify() do
  end

  return queue_ok and state_ok
end

-- Writes the state when a change that could wait is still unwritten.
function M.flush_lazy()
  if lazy.state then
    dirty.state = true
  end

  if next(dirty) ~= nil then
    M.flush()
  end
end

-- Puts one channel back to what it was before it was set up: off, with its default values, no secrets, no waiting
-- messages, and no record of the last success or the last problem. The documents are written before this says yes; when
-- one of them cannot be, everything is put back as it was (what was queued meanwhile stays) and the answer is false.
-- `undone` gives the sender back its stop and its pause; it runs before the first write of the undo, which lets other
-- tasks run, and a channel that is on again in memory must not send without them.
function M.reset_channel(kind, undone)
  local was = {
    settings = M.settings.channels[kind],
    secrets = M.secrets[kind],
    queue = M.queue[kind],
    state = M.state.channels[kind],
  }

  M.settings.channels[kind] = copy(channels.kinds[kind].defaults)
  M.secrets[kind] = nil
  M.queue[kind] = {}
  M.state.channels[kind] = {}
  M.mark("queue")
  M.mark("state")

  -- `flush` says whether it wrote, and that is what is asked here. Do not read `dirty` into `written` instead: this
  -- engine compiles `written = not dirty.queue and not dirty.state` wrongly when `written` already exists (it gives
  -- true with both flags set), and another channel may mark `dirty` while the writes wait.
  if M.save_settings() and M.save_secrets() and M.flush() then
    return true
  end

  local arrived = M.queue[kind]

  M.settings.channels[kind] = was.settings
  M.secrets[kind] = was.secrets
  M.queue[kind] = was.queue
  M.state.channels[kind] = was.state

  for _, item in ipairs(arrived) do
    was.queue[#was.queue + 1] = item
  end

  undone()

  -- The secrets go first, and the settings only if they did: the worst that is left on the disk is a channel that
  -- is off.
  if M.save_secrets() then
    M.save_settings()
  end

  M.mark("queue")
  M.mark("state")
  M.flush()

  return false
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
