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

function M.test(language, device)
  return say(language, "message.test", {device = device})
end

function M.restarted(language, device, uptime)
  return say(language, "message.restarted", {device = device, age = age(language, uptime)})
end

-- The text of a waiting message. A restart notice is worded now, so its age is true when it is sent late.
function M.text_of(language, device, item, age)
  if item.kind == "restarted" then
    -- The device had been up `up` seconds when the notice was queued, and the notice has waited `age` since.
    return M.restarted(language, device, math.max(0, (item.up or 0) + age))
  end

  return item.text or ""
end

local function one_line(text)
  return queue.cut((text:gsub("%s+", " ")), 300)
end

-- One message for everything that waited, for a channel that was out of reach or sent too much: how many, how long
-- the oldest waited, and the texts one to a line. When they do not all fit, the oldest are left out and counted.
function M.summary(language, device, items, age_of)
  local header = say(language, "message.summary", {count = #items, age = age(language, age_of(items[1]))})
  local reserve = #say(language, "message.summary-more", {count = #items}) + 2
  local lines = {}
  local used = #header

  for index = #items, 1, -1 do
    local line = one_line(M.text_of(language, device, items[index], age_of(items[index])))

    if used + #line + 1 > queue.SUMMARY_MAX - reserve then
      break
    end

    table.insert(lines, 1, line)
    used = used + #line + 1
  end

  local parts = {header}
  local left_out = #items - #lines

  if left_out > 0 then
    parts[#parts + 1] = say(language, "message.summary-more", {count = left_out})
  end

  for _, line in ipairs(lines) do
    parts[#parts + 1] = line
  end

  return table.concat(parts, "\n")
end

return M
