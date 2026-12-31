-- What a stored value may look like. Every check returns the value to keep, or nil when it is not acceptable, so a
-- caller can tell "no" from "empty" by the field's own rules.
local net = require("mndw.net")

local M = {}

local function plain(text)
  return type(text) == "string" and not text:find("%c")
end

-- A web address with a host name or an IPv4 address, an optional port and path, and no user name in it.
function M.address(value)
  if not plain(value) or #value > 512 or value:find("[%s\"'<>\\^`{|}]") then
    return nil
  end

  local rest = value:match("^https?://(.+)$")

  if rest == nil then
    return nil
  end

  local authority = rest:match("^([^/?#]+)")

  if authority == nil or authority:find("@", 1, true) then
    return nil
  end

  local host = authority:match("^(.-):%d+$") or authority

  if not net.valid_host(host) then
    return nil
  end

  return value
end

-- The base address of a server: no slash at the end, so a path can be added.
function M.server(value)
  local address = M.address(value)

  return address and (address:gsub("/+$", ""))
end

-- wget speaks only HTTP to a proxy, and a user name in the address would end up in a file; neither is accepted.
function M.proxy(value)
  if value == "" then
    return ""
  end

  local address = M.address(value)

  if address == nil or not address:find("^http://") or address:find("[?#]") or address:find("^http://[^/]+/.") then
    return nil
  end

  return address
end

function M.chat(value)
  if type(value) ~= "string" then
    return nil
  end

  local number = value:find("^%-?%d+$") ~= nil and #value <= 20
  local name = value:find("^@[%w_]+$") ~= nil and #value >= 6 and #value <= 33

  if value == "" or number or name then
    return value
  end

  return nil
end

function M.label(value)
  if plain(value) and #value >= 1 and #value <= 64 then
    return value
  end

  return nil
end

function M.priority(value)
  if type(value) == "number" and value >= 1 and value <= 5 and value == math.floor(value) then
    return value
  end

  return nil
end

function M.language(value)
  if value == "en" or value == "ru" then
    return value
  end

  return nil
end

function M.notice_level(value)
  if value == "all" or value == "warning" or value == "error" then
    return value
  end

  return nil
end

function M.telegram_token(value)
  if plain(value) and #value <= 128 and value:find("^%d+:[%w_%-]+$") then
    return value
  end

  return nil
end

function M.ntfy_topic(value)
  if plain(value) and value:find("^[%w_%-]+$") and #value <= 64 then
    return value
  end

  return nil
end

function M.ntfy_token(value)
  if plain(value) and value:find("^[%w_%-]+$") and #value <= 200 then
    return value
  end

  return nil
end

-- `Name: value`, to be written as a line of wget's settings: no line break can get in.
function M.header(value)
  if plain(value) and #value <= 512 and value:find("^[%w%-_]+:%s*%S.*$") then
    return value
  end

  return nil
end

function M.webhook_url(value)
  return M.address(value)
end

return M
