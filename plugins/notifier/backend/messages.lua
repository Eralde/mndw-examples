-- The texts of the messages a person receives, in the language chosen on the page. The catalogs in i18n/ are their
-- source; texts.lua is made from them by scripts/sync-texts.mjs.
local texts = require("texts")
local queue = require("queue")

local M = {}

local function say(language, key, values)
  local catalog = texts[language] or texts.en
  local text = catalog[key] or texts.en[key] or key

  return (text:gsub("{([%w_]+)}", function(name)
    local value = values and values[name]

    return value ~= nil and tostring(value) or "{" .. name .. "}"
  end))
end

local function age(language, seconds)
  if seconds >= 3600 then
    return math.floor(seconds / 3600) .. " " .. say(language, "unit.hours")
  end

  return math.max(1, math.floor(seconds / 60)) .. " " .. say(language, "unit.minutes")
end

-- How long something lasted, as a person says it: seconds below a minute, then minutes and hours.
local function duration(language, seconds)
  if seconds < 60 then
    return math.max(1, math.floor(seconds + 0.5)) .. " " .. say(language, "unit.seconds")
  end

  return age(language, seconds)
end

-- A text with the values of a line. A value that is absent takes its comma with it, so a part that is not known
-- leaves no hole ("New client on the network: 10.0.0.5, aa:bb"), and never the word "nil".
local function fill(text, values)
  text = text:gsub(", {([%w_]+)}", function(name)
    if values[name] == nil then
      return ""
    end
  end)
  text = text:gsub("{([%w_]+)}, ", function(name)
    if values[name] == nil then
      return ""
    end
  end)

  return (text:gsub("{([%w_]+)}", function(name)
    return values[name] ~= nil and tostring(values[name]) or ""
  end))
end

-- Sizes as the event log shows them: "4,2 МБ", "1.3 GB". The decimal sign is the language's.
local function bytes(language, count)
  local units = language == "ru" and {"Б", "КБ", "МБ", "ГБ"} or {"B", "KB", "MB", "GB"}
  local index = 1
  local value = count

  while value >= 1024 and index < #units do
    value = value / 1024
    index = index + 1
  end

  local shown = index == 1 and string.format("%d", value) or string.format("%.1f", value)

  if language == "ru" then
    shown = shown:gsub("%.", ",")
  end

  return shown .. " " .. units[index]
end

-- The text of a return that took its loss away (see queue.join_breaks): a break of a few seconds is "was down for 4 s
-- and is back", a longer one says how long the connection was away.
function M.break_key(event_line, values)
  local length = values.length

  if length == nil then
    return event_line.key
  elseif length < 60 then
    return values.interface ~= nil and "message.connection-blip" or "message.connection-blip-bare"
  end

  return "message.connection-up-after" .. event_line.key:sub(#"message.connection-up" + 1)
end

-- A line that is told this long after its event gets "(7 min ago)" at its end.
M.LATE_AFTER = 120

-- The text of one line of an event. `elapsed` is how many seconds have passed since the event itself happened; it
-- is what makes a text such as "restarted 3 min ago" true at the moment it is sent, however long it waited.
function M.line(language, device, event_line, elapsed)
  local values = event_line.values or {}
  local shown = {device = device}

  for name, value in pairs(values) do
    shown[name] = value
  end

  if values.uptime ~= nil then
    shown.age = age(language, values.uptime + elapsed)
  end

  if values.length ~= nil then
    shown.length = duration(language, values.length)
  end

  for _, name in ipairs({"available", "total"}) do
    if type(values[name]) == "number" then
      shown[name] = bytes(language, values[name])
    end
  end

  shown.text = values["text_" .. language] or values.text

  local key = event_line.key

  if event_line.joined then
    key = M.break_key(event_line, values)

    if values.length ~= nil then
      shown.seconds = math.max(1, math.floor(values.length + 0.5))
    end
  end

  local catalog = texts[language] or texts.en
  local text = fill(catalog[key] or texts.en[key] or key, shown)

  if not event_line.aged and elapsed >= M.LATE_AFTER then
    text = text .. " " .. fill(catalog["message.late"] or texts.en["message.late"], {age = age(language, elapsed)})
  end

  return text
end

function M.test(language, device)
  return say(language, "message.test", {device = device})
end

function M.restarted(language, device, uptime)
  return say(language, "message.restarted", {device = device, age = age(language, uptime)})
end

-- The lines of a waiting message, one entry each: its text, and whether a plugin wrote it. `age_of(stamp)` says how
-- long ago a stamp was made. A restart notice of version 0.1 is worded now, so its age is true when it is sent late; a
-- message about events words each of its lines the same way, from the time of its event.
function M.entries_of(language, device, item, age_of)
  if item.kind == "restarted" then
    -- The device had been up `up` seconds when the notice was queued, and the notice has waited since.
    return {{text = M.restarted(language, device, math.max(0, (item.up or 0) + age_of(item)))}}
  elseif item.kind == "events" then
    local result = {}

    for _, event_line in ipairs(item.lines or {}) do
      result[#result + 1] = {
        text = M.line(language, device, event_line, math.max(0, age_of(event_line) + (event_line.lag or 0))),
        notice = event_line.key == "message.notice",
      }
    end

    return result
  end

  return {{text = item.text or ""}}
end

function M.lines_of(language, device, item, age_of)
  local result = {}

  for index, entry in ipairs(M.entries_of(language, device, item, age_of)) do
    result[index] = entry.text
  end

  return result
end

function M.text_of(language, device, item, age_of)
  return table.concat(M.lines_of(language, device, item, age_of), "\n")
end

local function one_line(text)
  return queue.cut((text:gsub("%s+", " ")), 300)
end

-- One message for everything that waited, for a channel that was out of reach or sent too much: how many, how long
-- the oldest waited, and the texts one to a line. When they do not all fit, the messages of plugins are left out
-- first, then the oldest; what is left out is counted.
function M.summary(language, device, items, age_of)
  local header = say(language, "message.summary", {count = #items, age = age(language, age_of(items[1]))})
  local reserve = #say(language, "message.summary-more", {count = #items * 10}) + 2
  local budget = queue.SUMMARY_MAX - reserve - #header

  -- Each line of each message is a line of the summary.
  local all = {}

  for _, item in ipairs(items) do
    for _, entry in ipairs(M.entries_of(language, device, item, age_of)) do
      all[#all + 1] = {text = one_line(entry.text), notice = entry.notice}
    end
  end

  -- The newest are kept when they do not all fit, and what a plugin wrote only after the rest.
  local kept = {}

  for _, notices in ipairs({false, true}) do
    for index = #all, 1, -1 do
      local entry = all[index]

      if (entry.notice or false) == notices then
        if #entry.text + 1 > budget then
          break
        end

        kept[index] = true
        budget = budget - #entry.text - 1
      end
    end
  end

  local parts = {header}
  local lines = {}

  for index, entry in ipairs(all) do
    if kept[index] then
      lines[#lines + 1] = entry.text
    end
  end

  if #all > #lines then
    parts[#parts + 1] = say(language, "message.summary-more", {count = #all - #lines})
  end

  for _, line in ipairs(lines) do
    parts[#parts + 1] = line
  end

  return table.concat(parts, "\n")
end

return M
