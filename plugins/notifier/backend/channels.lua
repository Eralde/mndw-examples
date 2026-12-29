-- The three channels: which values each one keeps, the request that sends a message, and what an answer means.
local mndw = require("mndw")
local rules = require("rules")

local json = mndw.json

local M = {}

M.ORDER = {"telegram", "ntfy", "webhook"}

-- `fields` are the values the page may read back; `secrets` are the ones it may only replace. `address` names the
-- field that says where the secrets go: a new address asks for them again, so a stored token cannot be sent
-- somewhere else by a change of address alone.
M.kinds = {
  telegram = {
    defaults = {enabled = false, api = "https://api.telegram.org", chat = "", proxy = ""},
    fields = {api = rules.server, chat = rules.chat, proxy = rules.proxy},
    required = {"chat"},
    secrets = {
      {name = "token", check = rules.telegram_token, required = true},
    },
    address = "api",
  },
  ntfy = {
    defaults = {enabled = false, server = "https://ntfy.sh", priority = 3, proxy = ""},
    fields = {server = rules.server, priority = rules.priority, proxy = rules.proxy},
    required = {},
    secrets = {
      {name = "topic", check = rules.ntfy_topic, required = true},
      {name = "token", check = rules.ntfy_token, required = false},
    },
    address = "server",
  },
  webhook = {
    defaults = {enabled = false, label = "device", proxy = ""},
    fields = {label = rules.label, proxy = rules.proxy},
    required = {"label"},
    secrets = {
      {name = "url", check = rules.webhook_url, required = true},
      {name = "header", check = rules.header, required = false},
    },
    -- The address itself is a secret: replacing it asks for the header again.
    address = nil,
    secret_address = "url",
  },
}

local function proxy_lines(proxy)
  if proxy == nil or proxy == "" then
    return ""
  end

  return "use_proxy = on\nhttp_proxy = " .. proxy .. "\nhttps_proxy = " .. proxy
end

local function with_header(lines, header)
  if header == nil or header == "" then
    return lines
  end

  return lines .. (lines == "" and "" or "\n") .. "header = " .. header
end

-- The request that sends `message` ({text, title}) through a channel. `device` is the device's name for the receiver.
function M.request(kind, settings, secrets, message, device)
  local rc = proxy_lines(settings.proxy)

  if kind == "telegram" then
    return {
      url = settings.api .. "/bot" .. secrets.token .. "/sendMessage",
      body = json.encode({
        chat_id = settings.chat,
        text = message.text,
        disable_web_page_preview = true,
        link_preview_options = {is_disabled = true},
      }),
      type = "application/json",
      rc = rc,
    }
  end

  if kind == "ntfy" then
    return {
      url = settings.server .. "/",
      body = json.encode({
        topic = secrets.topic,
        title = device,
        message = message.text,
        priority = settings.priority,
      }),
      type = "application/json",
      rc = with_header(rc, secrets.token and secrets.token ~= "" and ("Authorization: Bearer " .. secrets.token) or nil),
    }
  end

  return {
    url = secrets.url,
    body = json.encode({
      topic = settings.label,
      text = message.text,
      ts = mndw.utc(message.at or mndw.time()),
      device = device,
      plugin = mndw.plugin.id,
    }),
    type = "application/json",
    rc = with_header(rc, secrets.header),
  }
end

-- Asks Telegram for the chats that wrote to the bot. It names no `allowed_updates`: Telegram keeps that list as a
-- setting of the bot, so naming it here would change what other programs that read the bot receive.
function M.updates_request(api, token, proxy)
  return {
    url = api .. "/bot" .. token .. "/getUpdates",
    body = json.encode({limit = 30, timeout = 0}),
    type = "application/json",
    rc = proxy_lines(proxy),
  }
end

local function chat_title(chat)
  if type(chat.title) == "string" then
    return chat.title
  end

  local name = {}

  for _, key in ipairs({"first_name", "last_name"}) do
    if type(chat[key]) == "string" then
      name[#name + 1] = chat[key]
    end
  end

  if #name > 0 then
    return table.concat(name, " ")
  end

  return type(chat.username) == "string" and ("@" .. chat.username) or ""
end

-- The chats in a getUpdates answer, each once, the newest first.
function M.chats_of(body)
  local answer = json.decode(body)
  local chats = {}

  if type(answer) ~= "table" or type(answer.result) ~= "table" then
    return chats
  end

  local seen = {}

  for index = #answer.result, 1, -1 do
    local update = answer.result[index]

    for _, key in ipairs({"message", "channel_post", "my_chat_member"}) do
      local chat = type(update) == "table" and type(update[key]) == "table" and update[key].chat

      if type(chat) == "table" and type(chat.id) == "number" then
        local id = string.format("%.0f", chat.id)

        if not seen[id] then
          seen[id] = true
          chats[#chats + 1] = {id = id, title = chat_title(chat), type = type(chat.type) == "string" and chat.type or ""}
        end
      end
    end
  end

  return chats
end

local function failure(action, code, wait)
  return {ok = false, action = action, code = code, wait = wait}
end

local function description_of(body)
  local answer = json.decode(body or "")

  if type(answer) ~= "table" then
    return "", nil
  end

  local retry_after = type(answer.parameters) == "table" and answer.parameters.retry_after or nil

  return type(answer.description) == "string" and answer.description:lower() or "", retry_after
end

-- What one run of notify.sh means for the channel. `run` is {exit, http, body} or {failed = <code of the call>}.
-- The action is `retry` (try the same message later), `stop` (the settings are wrong: wait for the person) or `drop`
-- (this message cannot be sent, the next one can).
function M.interpret(kind, run)
  if run.failed == "not_found" then
    return failure("stop", "no-wget")
  elseif run.failed == "timeout" then
    return failure("retry", "timeout")
  elseif run.failed ~= nil then
    return failure("retry", "internal")
  end

  if run.exit == 0 then
    return {ok = true}
  elseif run.exit == 91 then
    return failure("stop", "no-wget")
  elseif run.exit == 4 then
    return failure("retry", "no-network")
  elseif run.exit == 5 then
    return failure("retry", "certificate")
  elseif run.exit ~= 8 or run.http == nil then
    return failure("retry", "internal")
  end

  local http = run.http
  local description, retry_after = description_of(run.body)

  if http == 429 then
    return failure("retry", "rate-limited", tonumber(retry_after))
  elseif http >= 300 and http < 400 then
    -- notify.sh follows no redirect. An address that is sent on to another one is a setting to correct, not a bad
    -- message: every waiting message would meet the same answer.
    return failure("stop", "redirected")
  elseif http >= 500 or http == 408 then
    return failure("retry", http == 408 and "timeout" or "server-error")
  elseif kind == "telegram" and (http == 401 or http == 404) then
    return failure("stop", "bad-token")
  elseif kind == "telegram" and http == 403 then
    return failure("stop", "chat-forbidden")
  elseif kind == "telegram" and http == 409 and description:find("webhook", 1, true) then
    return failure("stop", "webhook-active")
  elseif kind == "telegram" and http == 409 then
    -- Another program is reading the bot's messages at this moment; it will be over soon.
    return failure("retry", "bot-busy")
  elseif kind == "telegram" and http == 400 and description:find("chat not found", 1, true) then
    return failure("stop", "chat-not-found")
  elseif http == 401 or http == 403 then
    return failure("stop", "denied")
  elseif http == 404 then
    return failure("stop", "not-found")
  end

  return failure("drop", "rejected")
end

return M
