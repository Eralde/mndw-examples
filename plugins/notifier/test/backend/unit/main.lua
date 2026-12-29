-- Takes the place of backend/main.lua in the unit run: it checks the pure modules (rules, queue, channels, messages)
-- inside the real Lua host, because nothing outside the host runs this Lua. GET /run answers with what failed.
local mndw = require("mndw")
local channels = require("channels")
local messages = require("messages")
local queue = require("queue")
local rules = require("rules")
local timebase = require("timebase")

local json = mndw.json

local passed = 0
local failures = {}

local function same(name, actual, expected)
  local a = json.encode({actual})
  local e = json.encode({expected})

  if a == e then
    passed = passed + 1
  else
    failures[#failures + 1] = {name = name, expected = expected, actual = actual}
  end
end

local function items(count, at)
  local list = {}

  for index = 1, count do
    list[index] = {text = "m" .. index, at = at or 0}
  end

  return list
end

-- rules
same("address: https", rules.address("https://api.telegram.org"), "https://api.telegram.org")
same("address: port and path", rules.address("http://192.168.1.2:8080/x?y=1"), "http://192.168.1.2:8080/x?y=1")
same("address: no scheme", rules.address("api.telegram.org"), nil)
same("address: ftp", rules.address("ftp://a.test"), nil)
same("address: a space", rules.address("https://a b.test"), nil)
same("address: a user name", rules.address("https://user:pw@a.test"), nil)
same("address: no host", rules.address("https://"), nil)
same("address: a bad host", rules.address("https://-bad.test"), nil)
same("address: a line break", rules.address("https://a.test/\nx"), nil)
same("address: too long", rules.address("https://a.test/" .. string.rep("x", 600)), nil)
same("address: not text", rules.address(5), nil)
same("server: the last slash goes", rules.server("https://ntfy.sh/"), "https://ntfy.sh")
same("proxy: none", rules.proxy(""), "")
same("proxy: host and port", rules.proxy("http://proxy.test:3128"), "http://proxy.test:3128")
same("proxy: a slash at the end", rules.proxy("http://proxy.test:3128/"), "http://proxy.test:3128/")
same("proxy: https", rules.proxy("https://proxy.test"), nil)
same("proxy: socks", rules.proxy("socks5://proxy.test:1080"), nil)
same("proxy: a user name", rules.proxy("http://u:p@proxy.test"), nil)
same("proxy: a path", rules.proxy("http://proxy.test/path"), nil)
same("chat: a number", rules.chat("-1001234567890"), "-1001234567890")
same("chat: a channel name", rules.chat("@my_channel"), "@my_channel")
same("chat: empty means not set", rules.chat(""), "")
same("chat: words", rules.chat("my chat"), nil)
same("chat: a short name", rules.chat("@ab"), nil)
same("telegram token", rules.telegram_token("123456789:AAH-x_y"), "123456789:AAH-x_y")
same("telegram token: no colon", rules.telegram_token("abc"), nil)
same("ntfy topic", rules.ntfy_topic("my-topic_1"), "my-topic_1")
same("ntfy topic: a slash", rules.ntfy_topic("a/b"), nil)
same("header", rules.header("Authorization: Bearer abc"), "Authorization: Bearer abc")
same("header: no name", rules.header(": value"), nil)
same("header: a space in the name", rules.header("bad name: v"), nil)
same("header: two lines", rules.header("A: b\nC: d"), nil)
same("priority", {rules.priority(1), rules.priority(5), rules.priority(0), rules.priority(3.5), rules.priority("3")}, {1, 5})
same("language", {rules.language("ru"), rules.language("de")}, {"ru"})

-- queue
local pushed = {}
same("push: nothing lost", queue.push(pushed, {text = "a", at = 1}), 0)
same("push: kept", pushed, {{text = "a", at = 1}})

local cut = {}

queue.push(cut, {text = string.rep("я", 600), at = 1})
same("push: the text is cut inside the limit", #cut[1].text <= queue.TEXT_MAX, true)
same("push: and between characters", #cut[1].text % 2, 0)

local full = items(50)

same("push: the 51st loses the oldest", queue.push(full, {text = "new", at = 0}), 1)
same("push: and the queue stays at fifty", {#full, full[1].text, full[50].text}, {50, "m2", "new"})

local aged = {
  {text = "old1", at = -25 * 3600},
  {text = "fresh1", at = -23 * 3600},
  {text = "old2", at = -90000},
  {text = "fresh2", at = -3600},
}

local function waited_since(wall)
  return function(item)
    return wall - item.at
  end
end

same("expire: how many", queue.expire(aged, waited_since(0)), 2)
same("expire: what is left, in order", {#aged, aged[1].text, aged[2].text}, {2, "fresh1", "fresh2"})
same("summarizes: five are sent one by one", queue.summarizes(items(5)), false)
same("summarizes: six are a summary", queue.summarizes(items(6)), true)

-- timebase: this boot is read by the uptime, an earlier boot by the wall time it was written with.
timebase.start("boot-2", 200, 10)

same("timebase: a stamp holds the time, the boot and the seconds since boot", timebase.stamp(5000.7, 40), {at = 5000, boot = "boot-2", up = 230})
same("timebase: the age of this boot comes from the uptime, whatever the clock says", timebase.age({at = 1, boot = "boot-2", up = 100}, 99999999, 40), 130)
same("timebase: the age of an earlier boot is the wall time as written", timebase.age({at = 1000, boot = "boot-1", up = 50}, 4600, 40), 3600)
same("timebase: a stamp with no boot is read by the wall clock", timebase.age({at = 1000}, 1100, 40), 100)
same("timebase: this boot as a wall time now", timebase.wall_of({at = 1, boot = "boot-2", up = 100}, 99999999, 40), 99999999 - 130)
same("timebase: an earlier boot as a wall time now", timebase.wall_of({at = 1000, boot = "boot-1", up = 50}, 4600, 40), 1000)

-- The clock was set far forward after boot 2 began: a message of boot 2 written with the wrong clock is not old, and a
-- message of boot 1 that has its true time is not moved.
local mixed = {
  {text = "of boot 1", at = 190000, boot = "boot-1", up = 400},
  {text = "of boot 2", at = 5, boot = "boot-2", up = 100},
}
local clock_set = 200000

same("expire: nothing waited a day, by each one's own clock", queue.expire(mixed, function(item)
  return timebase.age(item, clock_set, 40)
end), 0)
same("expire: both stay", {#mixed, mixed[1].text, mixed[2].text}, {2, "of boot 1", "of boot 2"})

timebase.start("boot-2", 100000, 10)

local day_up = {
  {text = "up for a day", at = 5, boot = "boot-2", up = 1000},
  {text = "just now", at = 5, boot = "boot-2", up = 99000},
}

same("expire: of this boot, a day is a day of uptime", queue.expire(day_up, function(item)
  return timebase.age(item, 7, 10)
end), 1)
same("expire: the one that is left", day_up[1].text, "just now")

timebase.start(nil, nil, 10)
same("timebase: with no boot id every stamp is read by the wall clock", {timebase.stamp(7.5, 20), timebase.age({at = 5, boot = "boot-2", up = 1}, 105, 20)}, {{at = 7}, 100})

local delays = {}

for fails = 1, 7 do
  delays[fails] = queue.retry_delay(fails)
end

same("retry delays", delays, {30, 60, 120, 300, 600, 600, 600})
same("retry: the server's own wait", queue.retry_delay(1, 7), 7)
same("retry: a wait below five seconds is five, so a bad answer cannot make a busy loop", queue.retry_delay(1, 0.4), 5)
same("retry: a fraction counts as a whole second", queue.retry_delay(1, 5.2), 6)
same("retry: a wait is capped at an hour", queue.retry_delay(1, 999999), 3600)

local sent = {}

same("rate: nothing sent yet", queue.rate_wait(sent, 100), 0)
sent = {100}
same("rate: the next one waits for the gap", math.floor(queue.rate_wait(sent, 100.5) * 10 + 0.5), 6)
same("rate: and goes after it", queue.rate_wait(sent, 101.2), 0)

sent = {}

for index = 1, 19 do
  sent[index] = index * 60
end

same("rate: nineteen in an hour are fine", queue.rate_wait(sent, 1200), 0)
sent[20] = 1200
same("rate: the twentieth is the last one of the hour", queue.rate_wait(sent, 1210), 3600 + 60 - 1210)
same("rate: after the hour it may send again", queue.rate_wait(sent, 3661), 0)
same("rate: and forgets the old sends", #sent < 20, true)

-- channels.interpret
local function outcome(kind, run, body)
  run.body = body
  local result = channels.interpret(kind, run)

  return {result.ok == true and "ok" or result.action, result.code, result.wait}
end

same("answer: sent", outcome("telegram", {exit = 0}), {"ok"})
same("answer: no wget script", outcome("telegram", {failed = "not_found"}), {"stop", "no-wget"})
same("answer: stopped by the host", outcome("telegram", {failed = "timeout"}), {"retry", "timeout"})
same("answer: output too big", outcome("telegram", {failed = "output_limit"}), {"retry", "internal"})
same("answer: no usable wget", outcome("telegram", {exit = 91}), {"stop", "no-wget"})
same("answer: no network", outcome("telegram", {exit = 4}), {"retry", "no-network"})
same("answer: certificate", outcome("telegram", {exit = 5}), {"retry", "certificate"})
same("answer: another exit", outcome("telegram", {exit = 3}), {"retry", "internal"})
same("answer: a server error with no status", outcome("telegram", {exit = 8}), {"retry", "internal"})
same("telegram: 429 with a wait", outcome("telegram", {exit = 8, http = 429}, '{"parameters":{"retry_after":12}}'), {"retry", "rate-limited", 12})
same("telegram: 429 without", outcome("telegram", {exit = 8, http = 429}, ""), {"retry", "rate-limited"})
same("telegram: 500", outcome("telegram", {exit = 8, http = 500}), {"retry", "server-error"})
same("telegram: 408", outcome("telegram", {exit = 8, http = 408}), {"retry", "timeout"})
same("telegram: 401", outcome("telegram", {exit = 8, http = 401}), {"stop", "bad-token"})
same("telegram: 404", outcome("telegram", {exit = 8, http = 404}), {"stop", "bad-token"})
same("telegram: 403", outcome("telegram", {exit = 8, http = 403}), {"stop", "chat-forbidden"})
same("telegram: 409 with a webhook", outcome("telegram", {exit = 8, http = 409}, '{"description":"Conflict: can\'t use getUpdates method while webhook is active"}'), {"stop", "webhook-active"})
same("telegram: 409 from another reader", outcome("telegram", {exit = 8, http = 409}, '{"description":"Conflict: terminated by other getUpdates request"}'), {"retry", "bot-busy"})
same("telegram: chat not found", outcome("telegram", {exit = 8, http = 400}, '{"description":"Bad Request: chat not found"}'), {"stop", "chat-not-found"})
same("telegram: another 400", outcome("telegram", {exit = 8, http = 400}, '{"description":"Bad Request: message is too long"}'), {"drop", "rejected"})
for _, http in ipairs({301, 302, 307, 308}) do
  for _, kind in ipairs({"telegram", "ntfy", "webhook"}) do
    same(kind .. ": " .. http .. " is an address to correct, not a message to drop", outcome(kind, {exit = 8, http = http}), {"stop", "redirected"})
  end
end

same("ntfy: 401", outcome("ntfy", {exit = 8, http = 401}), {"stop", "denied"})
same("ntfy: 403", outcome("ntfy", {exit = 8, http = 403}), {"stop", "denied"})
same("ntfy: 404", outcome("ntfy", {exit = 8, http = 404}), {"stop", "not-found"})
same("ntfy: 400", outcome("ntfy", {exit = 8, http = 400}), {"drop", "rejected"})
same("webhook: 410", outcome("webhook", {exit = 8, http = 410}), {"drop", "rejected"})
same("webhook: 400 is no chat", outcome("webhook", {exit = 8, http = 400}, '{"description":"chat not found"}'), {"drop", "rejected"})

same("chats: not JSON", channels.chats_of("<html>"), {})
same("chats: no result", channels.chats_of('{"ok":true}'), {})
same("chats: an update with no chat", channels.chats_of('{"result":[{"update_id":1}]}'), {})

-- messages
same("message: the device and the age", messages.restarted("en", "box", 125), "The device box restarted 2 min ago.")
same("message: under a minute counts as one", messages.restarted("en", "box", 20), "The device box restarted 1 min ago.")
same("message: a restart notice is worded when it is sent", messages.text_of("en", "box", {kind = "restarted", at = 100, up = 40}, 360), "The device box restarted 6 min ago.")
same("message: and never says a negative age", messages.text_of("en", "box", {kind = "restarted", at = 100, up = 0}, -400), "The device box restarted 1 min ago.")
same("message: Russian", messages.test("ru", "box"), "Пробное сообщение с устройства box. Если вы его читаете, канал работает.")
same("message: an unknown language is English", messages.test("de", "box"), messages.test("en", "box"))

local waiting = {}

for index = 1, 6 do
  waiting[index] = {text = "line " .. index, at = -7300 + index}
end

same("summary: the count, the age of the oldest and every text", messages.summary("en", "box", waiting, waited_since(0)), "6 messages were waiting. The oldest waited 2 h.\nline 1\nline 2\nline 3\nline 4\nline 5\nline 6")
waiting[3].text = "two\nlines"
same("summary: a text of several lines is one line", select(2, messages.summary("en", "box", waiting, waited_since(0)):gsub("\n", "\n")), 6)

local long = {}

for index = 1, 20 do
  long[index] = {text = string.format("%02d", index) .. string.rep("x", 298), at = 0}
end

local summary = messages.summary("en", "box", long, waited_since(0))

same("summary: it stays inside its limit", #summary <= queue.SUMMARY_MAX, true)
same("summary: the oldest are left out, and counted", summary:find("older messages did not fit and are not shown", 1, true) ~= nil and summary:find("\n01x", 1, true) == nil, true)
same("summary: the newest is always there", summary:find("\n20x", 1, true) ~= nil, true)
same("summary: what stays is in order", summary:find("\n19x", 1, true) < summary:find("\n20x", 1, true), true)
same("summary: a restart notice in it is worded for now", messages.summary("en", "box", {
  {kind = "restarted", at = 0, up = 30}, {text = "b", at = 1}, {text = "c", at = 2}, {text = "d", at = 3}, {text = "e", at = 4}, {text = "f", at = 5},
}, waited_since(120)), "6 messages were waiting. The oldest waited 2 min.\nThe device box restarted 2 min ago.\nb\nc\nd\ne\nf")

mndw.http("GET", "/run", function()
  return {json = {passed = passed, failures = json.array(failures)}}
end)
