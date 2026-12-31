-- What a person can ask to be told about, and what one event of the bus means for them. Pure: an event goes in, and
-- what comes out says whether it is to be told, to which kind it belongs and which line of text it makes. Nothing
-- here asks the device anything: a line is worded from the fields of the event, and a field that is absent gives the
-- shorter text.

local M = {}

-- The order of the page. The id is also the name in the settings.
M.ORDER = {"restart", "connection", "extenders", "storage", "plugin-failed", "mndw-updated", "notices", "clients"}

-- The roots Notifier subscribes to. What comes below them and is not listed here counts as an event without a text.
M.TOPICS = {"wan", "mws", "storage", "plugin", "daemon", "net"}

M.LEVELS = {"all", "warning", "error"}

-- The levels of a notice a setting lets through.
local LEVEL_RANK = {info = 1, warning = 2, error = 3}
local LEVEL_NEEDS = {all = 1, warning = 2, error = 3}

-- Topics that are known and never told: the actions of the person, and the notes of mndw about itself.
local SILENT = {
  ["mws.session_up"] = true,
  ["mws.session_down"] = true,
  ["wan.internet_lost"] = true,
  ["wan.internet_restored"] = true,
  ["plugin.installed"] = true,
  ["plugin.approved"] = true,
  ["plugin.removed"] = true,
  ["plugin.started"] = true,
  ["daemon.stopping"] = true,
}

local LIMIT = {name = 100, error = 200, text = 500, version = 64, path = 64}

-- A text cut to `limit` characters (not bytes: a Russian letter is two), never in the middle of one.
local function cut_characters(text, limit)
  local characters = 0

  for index = 1, #text do
    local byte = text:byte(index)

    -- A byte that is not the continuation of a character starts one.
    if byte < 128 or byte >= 192 then
      characters = characters + 1

      if characters > limit then
        return text:sub(1, index - 1)
      end
    end
  end

  return text
end

-- The line and paragraph separators, the next-line mark and the marks that turn the direction of the text.
local MARKS = {"\226\128[\168\169\142\143\170-\174]", "\226\129[\166-\169]", "\194\133"}

-- The text of a field, or nil when it is absent or not text. A line break or another control character is a space,
-- and so is what ends a line or turns the direction of the text in Unicode.
local function field(value, limit)
  if type(value) ~= "string" then
    return nil
  end

  local clean = value:gsub("%c", " ")

  for _, mark in ipairs(MARKS) do
    clean = clean:gsub(mark, " ")
  end

  clean = cut_characters(clean, limit):match("^%s*(.-)%s*$")

  return clean ~= "" and clean or nil
end

local function count(value)
  if type(value) == "number" and value >= 0 and value == value and value < 2 ^ 53 then
    return value
  end

  return nil
end

local function root_of(topic)
  return topic:match("^([^.]+)")
end

-- A line: the key of its text, the values the text uses, and what tells one event from another.
--   subject  what the event is about (an extender, a plugin); the same subject with the same variant is a repeat
--   variant  what happened to it
--   aged     the text counts the time since the event itself, so it never gets "(7 min ago)" added
local function line(kind, key, values, subject, variant, aged)
  return {kind = kind, key = key, values = values, subject = subject, variant = variant, aged = aged}
end

local function restarted(payload)
  if payload.device_rebooted ~= true then
    return nil
  end

  local uptime = count(payload.device_uptime_ms)

  if uptime ~= nil then
    return line("restart", "message.restarted", {uptime = uptime / 1000}, "device", "restarted", true)
  end

  return line("restart", "message.restarted-plain", {}, "device", "restarted", true)
end

local function connection(topic, payload)
  -- What a loss and its return are about is the interface; the name only words the text, and may be known for one of
  -- the two events and not for the other.
  local subject = field(payload.interface, LIMIT.name) or ""
  local interface = field(payload.label, LIMIT.name) or field(payload.interface, LIMIT.name)

  if topic == "wan.disconnected" then
    if interface == nil then
      return line("connection", "message.connection-down-plain", {}, subject, topic)
    end

    return line("connection", "message.connection-down", {interface = interface}, subject, topic)
  end

  if interface == nil then
    return line("connection", "message.connection-up-bare", {}, subject, topic)
  end

  local address = field(payload.address, LIMIT.name)

  if address == nil then
    return line("connection", "message.connection-up-plain", {interface = interface}, subject, topic)
  end

  return line("connection", "message.connection-up", {interface = interface, address = address}, subject, topic)
end

local function extender(topic, payload)
  local mac = field(payload.mac, LIMIT.name)
  local name = field(payload.name, LIMIT.name) or mac

  if name == nil then
    return nil
  end

  local subject = mac or name
  local values = {name = name}

  if topic == "mws.extender_disconnected" then
    -- A restart that a person started is not news; the connected line that follows says the extender is back.
    if payload.reason == "restart" then
      return false
    end

    return line("extenders", "message.extender-disconnected", values, subject, topic)
  elseif topic == "mws.extender_connected" then
    local away = count(payload.down_ms)

    if payload.rebooted == true then
      return line("extenders", "message.extender-restarted", values, subject, topic .. ".restarted")
    elseif away ~= nil and away > 0 then
      values.length = away / 1000

      return line("extenders", "message.extender-connected-after", values, subject, topic)
    end

    return line("extenders", "message.extender-connected", values, subject, topic)
  elseif topic == "mws.extender_added" then
    return line("extenders", "message.extender-added", values, subject, topic)
  end

  return line("extenders", "message.extender-removed", values, subject, topic)
end

local function storage(topic, payload)
  local path = field(payload.path, LIMIT.path) or "/opt"
  local available = count(payload.available_bytes)
  local total = count(payload.total_bytes)
  local stem = topic == "storage.low" and "message.storage-low" or "message.storage-ok"
  local values = {path = path}

  if available == nil then
    return line("storage", stem .. "-plain", values, path, topic)
  end

  values.available = available

  if total ~= nil and topic == "storage.low" then
    values.total = total

    return line("storage", stem .. "-total", values, path, topic)
  end

  return line("storage", stem, values, path, topic)
end

local function plugin_stopped(payload)
  if payload.reason ~= "failed" then
    return nil
  end

  local name = field(payload.name, LIMIT.name)
  local shown = field(payload.label, LIMIT.name) or name

  if shown == nil then
    return nil
  end

  local error_text = field(payload.error, LIMIT.error)

  if error_text ~= nil then
    return line("plugin-failed", "message.plugin-failed-error", {plugin = shown, error = error_text}, name or shown, "failed")
  end

  return line("plugin-failed", "message.plugin-failed", {plugin = shown}, name or shown, "failed")
end

local function updated(payload)
  local version = field(payload.version, LIMIT.version)

  if version == nil then
    return line("mndw-updated", "message.mndw-updated-plain", {}, "mndw", "updated")
  end

  return line("mndw-updated", "message.mndw-updated", {version = version}, "mndw", "updated:" .. version)
end

-- A message of a plugin. The text of each language of the page is kept next to the plain one, so the line can be
-- worded in the language that is set when it is sent.
local function notice(payload)
  local plugin = field(payload.plugin, LIMIT.name)
  local text = field(payload.text, LIMIT.text)
  local level = LEVEL_RANK[payload.level] and payload.level or nil

  if plugin == nil or text == nil or level == nil then
    return nil
  end

  local values = {
    plugin = field(payload.label, LIMIT.name) or plugin,
    text = text,
  }

  if type(payload.texts) == "table" then
    values.text_en = field(payload.texts.en, LIMIT.text)
    values.text_ru = field(payload.texts.ru, LIMIT.text)
  end

  local key = field(payload.key, LIMIT.name) or ""
  local result = line("notices", "message.notice", values, plugin .. ":" .. key, text)

  result.plugin = {id = plugin, label = values.plugin}
  result.level = level

  return result
end

local function client(payload)
  local mac = field(payload.mac, LIMIT.name)

  if mac == nil then
    return nil
  end

  local name = field(payload.name, LIMIT.name)
  local values = {name = name, ip = field(payload.ip, LIMIT.name), mac = mac}
  local key = name ~= nil and "message.client-new" or "message.client-new-noname"
  local result = line("clients", key, values, mac, "net.client_new")

  result.random = payload.random_mac == true

  return result
end

-- What one event of the bus is. Returns one of
--   {silent = true}   known, and never told
--   {unknown = true}  inside a root Notifier listens to, but not a topic it has a text for
--   a line            see `line`
function M.classify(event)
  local topic = type(event) == "table" and event.topic
  local payload = type(event) == "table" and type(event.payload) == "table" and event.payload or {}

  if type(topic) ~= "string" then
    return {unknown = true}
  end

  local root = root_of(topic)
  local result

  if SILENT[topic] then
    return {silent = true}
  elseif topic == "daemon.started" then
    result = restarted(payload)
  elseif topic == "daemon.updated" then
    result = updated(payload)
  elseif topic == "wan.connected" or topic == "wan.disconnected" then
    result = connection(topic, payload)
  elseif topic == "mws.extender_connected" or topic == "mws.extender_disconnected" or topic == "mws.extender_added"
    or topic == "mws.extender_removed" then
    result = extender(topic, payload)
  elseif topic == "storage.low" or topic == "storage.ok" then
    result = storage(topic, payload)
  elseif topic == "plugin.stopped" then
    result = plugin_stopped(payload)

    if result == nil and field(payload.name, LIMIT.name) ~= nil then
      return {silent = true}
    end
  elseif topic == "plugin.notice" then
    result = notice(payload)
  elseif topic == "net.client_new" then
    result = client(payload)
  elseif root == "net" then
    -- The root is asked for one topic; the addresses and the leases that come with it are not for a chat.
    return {silent = true}
  else
    return {unknown = true}
  end

  -- `false`: this one is known and is not told (a restart that a person started).
  if result == false or (result == nil and topic == "daemon.started") then
    return {silent = true}
  elseif result == nil then
    return {unknown = true}
  end

  return result
end

-- Whether the settings of a kind let a notice through: the level, and the plugin that wrote it.
function M.notice_allowed(setting, line_of)
  if (LEVEL_RANK[line_of.level] or 0) < (LEVEL_NEEDS[setting.level] or LEVEL_NEEDS.warning) then
    return false
  end

  return setting.plugins[line_of.plugin.id] ~= false
end

-- The settings of every kind as they are when nothing was chosen: everything is off.
function M.defaults()
  local settings = {}

  for _, id in ipairs(M.ORDER) do
    settings[id] = {on = false}
  end

  settings.notices.level = "warning"
  settings.notices.plugins = {}
  settings.clients.random = false

  return settings
end

function M.is_kind(id)
  for _, known in ipairs(M.ORDER) do
    if known == id then
      return true
    end
  end

  return false
end

return M
