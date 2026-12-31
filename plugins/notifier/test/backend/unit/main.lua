-- Takes the place of backend/main.lua in the unit run: it checks the pure modules (rules, queue, channels, messages)
-- inside the real Lua host, because nothing outside the host runs this Lua. GET /run answers with what failed.
local mndw = require("mndw")
local bus = require("bus")
local channels = require("channels")
local intake = require("intake")
local kinds = require("kinds")
local messages = require("messages")
local queue = require("queue")
local rules = require("rules")
local sender = require("sender")
local store = require("store")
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
same("message: a restart notice is worded when it is sent", messages.text_of("en", "box", {kind = "restarted", at = 100, up = 40}, function() return 360 end), "The device box restarted 6 min ago.")
same("message: and never says a negative age", messages.text_of("en", "box", {kind = "restarted", at = 100, up = 0}, function() return -400 end), "The device box restarted 1 min ago.")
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

-- kinds and the wording of one line: what an event is, and what is said of it. The Russian of each is checked in the
-- same row, so a text that is missing in one language shows at once.
local function ev(topic, payload)
  return {id = "id", topic = topic, payload = payload or {}}
end

local function word(language, topic, payload, elapsed)
  local decision = kinds.classify(ev(topic, payload))

  if decision.silent then
    return "silent"
  elseif decision.unknown then
    return "unknown"
  end

  return messages.line(language, "box", decision, elapsed or 0)
end

local function words(topic, payload, english, russian, elapsed)
  same("line: " .. topic .. " " .. json.encode({payload}) .. " (en)", word("en", topic, payload, elapsed), english)
  same("line: " .. topic .. " " .. json.encode({payload}) .. " (ru)", word("ru", topic, payload, elapsed), russian)
end

words("daemon.started", {device_rebooted = true, device_uptime_ms = 125000}, "The device box restarted 2 min ago.", "Устройство box перезагрузилось 2 мин назад.")
words("daemon.started", {device_rebooted = true, device_uptime_ms = 125000}, "The device box restarted 12 min ago.", "Устройство box перезагрузилось 12 мин назад.", 600)
words("daemon.started", {device_rebooted = true}, "The device box restarted.", "Устройство box перезагрузилось.")
words("daemon.started", {version = "0.9.0"}, "silent", "silent")
words("daemon.started", {device_rebooted = false, device_uptime_ms = 5}, "silent", "silent")
words("wan.disconnected", {interface = "ppp0"}, "The connection to the provider is down: ppp0.", "Подключение к провайдеру пропало: ppp0.")
words("wan.disconnected", {interface = "ppp0", label = "Provider"}, "The connection to the provider is down: Provider.", "Подключение к провайдеру пропало: Provider.")
words("wan.disconnected", {}, "The connection to the provider is down.", "Подключение к провайдеру пропало.")
words("wan.connected", {interface = "ppp0", address = "10.0.0.2"}, "The connection to the provider is up: ppp0, address 10.0.0.2.", "Подключение к провайдеру появилось: ppp0, адрес 10.0.0.2.")
words("wan.connected", {interface = "ppp0"}, "The connection to the provider is up: ppp0.", "Подключение к провайдеру появилось: ppp0.")
words("wan.connected", {}, "The connection to the provider is up.", "Подключение к провайдеру появилось.")
words("wan.internet_lost", {}, "silent", "silent")
words("wan.internet_restored", {down_ms = 5000}, "silent", "silent")
words("mws.extender_disconnected", {mac = "aa:bb", name = "Hall"}, "Extender disconnected: Hall.", "Ретранслятор отключён: Hall.")
words("mws.extender_disconnected", {mac = "aa:bb"}, "Extender disconnected: aa:bb.", "Ретранслятор отключён: aa:bb.")
words("mws.extender_disconnected", {mac = "aa:bb", name = "Hall", reason = "restart"}, "silent", "silent")
words("mws.extender_connected", {mac = "aa:bb", name = "Hall"}, "Extender connected: Hall.", "Ретранслятор подключён: Hall.")
words("mws.extender_connected", {mac = "aa:bb", name = "Hall", down_ms = 240000}, "Extender connected: Hall. It was away for 4 min.", "Ретранслятор подключён: Hall. Его не было 4 мин.")
words("mws.extender_connected", {mac = "aa:bb", name = "Hall", down_ms = 240000, rebooted = true}, "Extender restarted: Hall.", "Ретранслятор перезагрузился: Hall.")
words("mws.extender_added", {mac = "aa:bb", name = "Hall"}, "Extender added to the system: Hall.", "Ретранслятор добавлен в систему: Hall.")
words("mws.extender_removed", {mac = "aa:bb"}, "Extender removed from the system: aa:bb.", "Ретранслятор удалён из системы: aa:bb.")
words("mws.extender_added", {}, "unknown", "unknown")
words("storage.low", {path = "/opt", available_bytes = 4404019}, "Little space is left on the device storage (/opt): 4.2 MB free.", "На накопителе устройства (/opt) осталось мало места: свободно 4,2 МБ.")
words("storage.low", {path = "/opt", available_bytes = 4404019, total_bytes = 1395864371}, "Little space is left on the device storage (/opt): 4.2 MB free of 1.3 GB.", "На накопителе устройства (/opt) осталось мало места: свободно 4,2 МБ из 1,3 ГБ.")
words("storage.low", {path = "/opt"}, "Little space is left on the device storage (/opt).", "На накопителе устройства (/opt) осталось мало места.")
words("storage.ok", {path = "/opt", available_bytes = 12582912}, "There is enough space on the device storage (/opt) again: 12.0 MB free.", "На накопителе устройства (/opt) снова достаточно места: свободно 12,0 МБ.")
words("storage.ok", {path = "/opt"}, "There is enough space on the device storage (/opt) again.", "На накопителе устройства (/opt) снова достаточно места.")
words("plugin.stopped", {name = "device-backup", reason = "failed"}, "Plugin stopped after repeated failures: device-backup.", "Плагин остановлен после повторных сбоев: device-backup.")
words("plugin.stopped", {name = "device-backup", label = "Backup", reason = "failed", error = "exit status 1"}, "Plugin stopped after repeated failures: Backup. Last error: exit status 1.", "Плагин остановлен после повторных сбоев: Backup. Последняя ошибка: exit status 1.")
words("plugin.stopped", {name = "device-backup", reason = "disabled"}, "silent", "silent")
words("plugin.stopped", {reason = "failed"}, "unknown", "unknown")
words("daemon.updated", {version = "0.9.0"}, "mndw was updated to 0.9.0.", "mndw обновлена до версии 0.9.0.")
words("daemon.updated", {}, "mndw was updated.", "mndw обновлена.")
words("plugin.notice", {plugin = "device-backup", label = "Backup", key = "k", level = "error", text = "Copy not saved"}, "Backup: Copy not saved", "Backup: Copy not saved")
words("plugin.notice", {plugin = "device-backup", key = "k", level = "error", text = "Copy\nnot saved", texts = {ru = "Копия не сохранена"}}, "device-backup: Copy not saved", "device-backup: Копия не сохранена")
words("plugin.notice", {plugin = "device-backup", key = "k", level = "error"}, "unknown", "unknown")
words("plugin.notice", {plugin = "device-backup", key = "k", level = "loud", text = "x"}, "unknown", "unknown")
words("net.client_new", {mac = "aa:bb", name = "Laptop", ip = "10.0.0.5"}, "New client on the network: Laptop, 10.0.0.5, aa:bb.", "Новый клиент в сети: Laptop, 10.0.0.5, aa:bb.")
words("net.client_new", {mac = "aa:bb", ip = "10.0.0.5"}, "New client on the network: 10.0.0.5, aa:bb.", "Новый клиент в сети: 10.0.0.5, aa:bb.")
words("net.client_new", {mac = "aa:bb", name = "Laptop"}, "New client on the network: Laptop, aa:bb.", "Новый клиент в сети: Laptop, aa:bb.")
words("net.client_new", {mac = "aa:bb"}, "New client on the network: aa:bb.", "Новый клиент в сети: aa:bb.")
words("net.client_new", {name = "Laptop"}, "unknown", "unknown")

-- A name comes from a stranger's device. Every channel sends plain text, so markup is shown as it was written; a line
-- break or a mark that turns the text is a space, so a name cannot start a line of its own; a name is cut at a character.
local function client_text(language, payload)
  return word(language, "net.client_new", payload)
end

same("client name: markup stays as typed", client_text("en", {mac = "aa:bb", name = "<b>Max</b> [x](http://e.test) *a* _b_ `c`", ip = "10.0.0.5"}), "New client on the network: <b>Max</b> [x](http://e.test) *a* _b_ `c`, 10.0.0.5, aa:bb.")
same("client name: a text that looks like a place to fill is not filled", client_text("en", {mac = "aa:bb", name = "{ip} {mac} %1 %%", ip = "10.0.0.5"}), "New client on the network: {ip} {mac} %1 %%, 10.0.0.5, aa:bb.")
same("client name: a line break does not start a line", client_text("en", {mac = "aa:bb", name = "Max\nNew client on the network: evil", ip = "10.0.0.5"}), "New client on the network: Max New client on the network: evil, 10.0.0.5, aa:bb.")
same("client name: control characters and the marks that end a line or turn the text are spaces", client_text("ru", {mac = "aa:bb", name = "A\r\n\t\226\128\168B\226\128\174C\194\133D"}), "Новый клиент в сети: A    B C D, aa:bb.")
same("client name: cut at 100 characters", client_text("en", {mac = "aa:bb", name = string.rep("x", 300)}), "New client on the network: " .. string.rep("x", 100) .. ", aa:bb.")
same("client name: cut at a character, not in the middle of one", client_text("ru", {mac = "aa:bb", name = string.rep("ж", 150)}), "Новый клиент в сети: " .. string.rep("ж", 100) .. ", aa:bb.")
same("client name: a name of nothing but spaces and breaks is no name", client_text("en", {mac = "aa:bb", name = " \n\t ", ip = "10.0.0.5"}), "New client on the network: 10.0.0.5, aa:bb.")
same("client name: the address and the MAC are cleaned too", client_text("en", {mac = "aa:bb\ncc", name = "Max", ip = "10.0.0.5\n9"}), "New client on the network: Max, 10.0.0.5 9, aa:bb cc.")
words("net.dhcp_lease", {hostname = "x"}, "silent", "silent")
words("mws.session_up", {cid = "c", mac = "aa:bb"}, "silent", "silent")
words("plugin.installed", {name = "x", version = "1"}, "silent", "silent")
words("daemon.stopping", {reason = "shutdown"}, "silent", "silent")
words("plugin.something_new", {}, "unknown", "unknown")
words("storage.other", {}, "unknown", "unknown")
same("kinds: no table is an event without a text", kinds.classify("x"), {unknown = true})
same("kinds: no topic is an event without a text", kinds.classify({payload = {}}), {unknown = true})

-- A text never shows the word nil or a hole, whatever the event leaves out.
local holes = 0

for _, topic in ipairs({
  "daemon.started", "daemon.updated", "wan.connected", "wan.disconnected", "mws.extender_connected",
  "mws.extender_disconnected", "mws.extender_added", "mws.extender_removed", "storage.low", "storage.ok",
  "plugin.stopped", "plugin.notice", "net.client_new",
}) do
  for _, payload in ipairs({
    {}, {mac = "m"}, {name = "n", reason = "failed"}, {interface = "i"}, {version = "v", device_rebooted = true},
    {plugin = "p", key = "k", level = "info", text = "t"}, {path = "/opt", available_bytes = 1},
    {mac = "m", ip = "10.0.0.1"},
  }) do
    for _, language in ipairs({"en", "ru"}) do
      local text = word(language, topic, payload)

      if text:find("nil", 1, true) or text:find("{", 1, true) or text:find(", ,", 1, true) or text:find(": %.") then
        holes = holes + 1
      end
    end
  end
end

same("line: no text has a nil, a brace or a hole, whatever the event leaves out", holes, 0)
same("line: a line told five minutes late says so", word("en", "storage.low", {available_bytes = 1048576}, 300), "Little space is left on the device storage (/opt): 1.0 MB free. (5 min ago)")
same("line: and in Russian", word("ru", "mws.extender_connected", {mac = "m", name = "Hall"}, 3700), "Ретранслятор подключён: Hall. (1 ч назад)")
same("line: not when it is a minute late", word("en", "mws.extender_connected", {mac = "m", name = "Hall"}, 119), "Extender connected: Hall.")
same("line: a text that counts its own age never says it twice", word("en", "daemon.started", {device_rebooted = true, device_uptime_ms = 60000}, 900), "The device box restarted 16 min ago.")
same("line: sizes are binary, with the decimal sign of the language", {word("en", "storage.ok", {available_bytes = 500}), word("ru", "storage.ok", {available_bytes = 1536})}, {"There is enough space on the device storage (/opt) again: 500 B free.", "На накопителе устройства (/opt) снова достаточно места: свободно 1,5 КБ."})

local function lines_item(...)
  local lines = {}

  for index, text in ipairs({...}) do
    lines[index] = kinds.classify(ev("mws.extender_added", {mac = "m" .. index, name = text}))
    lines[index].at = 0
  end

  return {kind = "events", at = 0, lines = lines}
end

same("message: an item with lines is one text, a line each", messages.text_of("en", "box", lines_item("A", "B"), function() return 0 end), "Extender added to the system: A.\nExtender added to the system: B.")
same("summary: the lines of an item are lines of the summary", select(2, messages.summary("en", "box", {
  lines_item("A", "B"), {text = "c", at = 0}, {text = "d", at = 0}, {text = "e", at = 0}, {text = "f", at = 0}, {text = "g", at = 0},
}, waited_since(0)):gsub("\n", "\n")), 7)

-- the settings
same("rules: the levels of a notice", {rules.notice_level("all"), rules.notice_level("warning"), rules.notice_level("error"), rules.notice_level("info")}, {"all", "warning", "error"})
same("settings: nothing is on until chosen", store.kinds_of({}).restart.on, false)
same("settings: a stored restart switch of version 0.1 that was on stays on", store.kinds_of({restartNotice = true}).restart.on, true)
same("settings: a stored switch that was off stays off", store.kinds_of({restartNotice = false}).restart.on, false)
same("settings: the old switch is only the restart", {store.kinds_of({restartNotice = true}).storage.on, store.kinds_of({restartNotice = true}).notices.on}, {false, false})
same("settings: kinds that are stored win over the old switch", store.kinds_of({restartNotice = true, kinds = {restart = {on = false}}}).restart.on, false)
same("settings: a kind needs `on` to be exactly true", store.kinds_of({kinds = {storage = {on = "yes"}, extenders = {on = true}}}).storage.on, false)
same("settings: a stored kind is kept", store.kinds_of({kinds = {extenders = {on = true}}}).extenders.on, true)
same("settings: a level that is not one falls back", store.kinds_of({kinds = {notices = {level = "loud"}}}).notices.level, "warning")
same("settings: a level is kept", store.kinds_of({kinds = {notices = {level = "error"}}}).notices.level, "error")
same("settings: only a plugin that was switched off is kept", store.kinds_of({kinds = {notices = {plugins = {a = false, b = true, c = "no"}}}}).notices.plugins, {a = false})
same("settings: the random switch of clients", store.kinds_of({kinds = {clients = {on = true, random = true}}}).clients, {on = true, random = true})
same("settings: a device that never chose has the new clients off", store.kinds_of({}).clients, {on = false, random = false})
same("settings: kinds stored before the new clients existed have them off", store.kinds_of({kinds = {extenders = {on = true}}}).clients, {on = false, random = false})
same("settings: the kind of new clients alone does not turn the random switch on", store.kinds_of({kinds = {clients = {on = true}}}).clients, {on = true, random = false})
same("settings: the random switch needs to be exactly true", store.kinds_of({kinds = {clients = {on = true, random = "yes"}}}).clients, {on = true, random = false})
same("settings: a kind that is not known is dropped", store.kinds_of({kinds = {made_up = {on = true}}}).made_up, nil)

-- intake: the decisions and the bundles
local function everything_on()
  local settings = kinds.defaults()

  for _, id in ipairs(kinds.ORDER) do
    settings[id].on = true
  end

  settings.notices.level = "all"
  settings.clients.random = true

  return settings
end

local seen_counts
local seen_plugins
local gone_plugins
local network_calls
local flushed

local function environment(settings, mono, wall)
  return {
    kinds = settings,
    mono = mono or 0,
    wall = wall or 1000,
    stamp = function()
      return {at = wall or 1000, boot = "run", up = mono or 0}
    end,
    count = function(name)
      seen_counts[name] = (seen_counts[name] or 0) + 1
    end,
    plugin_seen = function(plugin)
      seen_plugins[#seen_plugins + 1] = plugin.id
    end,
    plugin_gone = function(id)
      gone_plugins[#gone_plugins + 1] = id
    end,
    network_back = function()
      network_calls = network_calls + 1
    end,
    flush = function()
      flushed[#flushed + 1] = intake.take(mono or 0, true)
    end,
  }
end

local function start_intake(saved)
  seen_counts = {}
  seen_plugins = {}
  gone_plugins = {}
  network_calls = 0
  flushed = {}
  intake.start(saved or {})
end

local function event(id, topic, payload, ts)
  return {id = id, topic = topic, payload = payload or {}, ts = ts}
end

local added = {mac = "aa:bb", name = "Hall"}

start_intake()
same("intake: a kind that is off is passed over, and the cursor moves", {intake.accept(event("A1", "mws.extender_added", added), environment(kinds.defaults())), intake.cursor()}, {"off", "A1"})
same("intake: a topic with no text is counted and passed over", {intake.accept(event("A2", "plugin.new_thing"), environment(everything_on())), seen_counts.unknown, intake.cursor()}, {"unknown", 1, "A2"})
same("intake: a topic that is known and quiet is passed over, and not counted", {intake.accept(event("A3", "mws.session_up", {cid = "c", mac = "m"}), environment(everything_on())), seen_counts.unknown, intake.cursor()}, {"silent", 1, "A3"})

start_intake()

local on = everything_on()

same("intake: a line waits for its half minute", {intake.accept(event("B1", "mws.extender_added", added), environment(on, 10)), intake.due(10), intake.due(25)}, {"pending", 30, 15})
same("intake: and goes when the half minute is over, not before", {intake.take(39) == nil, #intake.take(40)}, {true, 1})
same("intake: the cursor is the last event once the bundle went", intake.cursor(), "B1")

start_intake()
intake.accept(event("C1", "mws.extender_added", {mac = "m1", name = "One"}), environment(on, 0))
same("intake: an event that comes while a line waits does not move the cursor past it", {intake.accept(event("C2", "mws.session_up", {cid = "c", mac = "m"}), environment(on, 1)), intake.cursor()}, {"silent", nil})
intake.accept(event("C3", "mws.extender_added", {mac = "m3", name = "Three"}), environment(on, 2))
same("intake: lines that come within half a minute are one bundle", #intake.take(30), 2)
same("intake: and the cursor passes everything that was read", intake.cursor(), "C3")

start_intake()

for index = 1, 10 do
  intake.accept(event("D" .. index, "mws.extender_added", {mac = "m" .. index, name = "N" .. index}), environment(on, 1))
end

same("intake: ten lines go at once", {intake.due(1), #intake.take(1)}, {0, 10})

-- Old events, events of a clock that is wrong, and the limits of a bundle.
local wan = {interface = "ppp0", address = "10.0.0.2"}

start_intake()
same("intake: an event of more than a day ago is passed over and not told", {intake.accept(event("O1", "mws.extender_added", added, 1000), environment(on, 0, 1000 + 25 * 3600)), intake.pending(), intake.cursor()}, {"old", 0, "O1"})
same("intake: one of a little less than a day is told", {intake.accept(event("O2", "mws.extender_added", added, 1000), environment(on, 0, 1000 + 23 * 3600)), intake.pending()}, {"pending", 1})

local reboot = {device_rebooted = true, device_uptime_ms = 1000}

local function restart_line(ts, wall)
  start_intake()
  intake.accept(event("O3", "daemon.started", reboot, ts), environment(on, 0, wall))

  return intake.take(30)[1]
end

same("intake: a restart with a time that is right says how long ago, from its uptime", restart_line(700000, 1000).key, "message.restarted")
same("intake: a restart with no time says only that it restarted", {restart_line(nil, 1000).key, next(restart_line(nil, 1000).values)}, {"message.restarted-plain", nil})
same("intake: a restart from the future (a clock that was set) says only that it restarted", restart_line(5000000, 1000).key, "message.restarted-plain")
same("intake: a clock a little ahead is no reason to doubt it", restart_line(1030000, 1000).key, "message.restarted")

start_intake()
for index = 1, 25 do
  intake.accept(event("x" .. index, "mws.extender_added", {mac = "m" .. index, name = "N"}), environment(on, 1))
end
same("intake: ten lines at most in a bundle, also when the events come in one go", {#flushed, #flushed[1], #flushed[2], intake.pending()}, {2, 10, 10, 5})

start_intake()
for index = 1, 5 do
  intake.accept(event("y" .. index, "plugin.notice", {plugin = "p", key = "k" .. index, level = "error", text = string.rep("x", 500)}), environment(on, 1))
end
same("intake: a bundle that would not fit in a message is closed before the line that takes it over 3000 bytes (five notices of 500 characters)", {#flushed, #flushed[1], intake.pending()}, {1, 4, 1})

start_intake()
intake.accept(event("z1", "plugin.notice", {plugin = "p", key = "k", level = "error", text = "a", texts = {en = string.rep("e", 600), ru = string.rep("r", 800)}}), environment(on, 1))
intake.accept(event("z2", "plugin.notice", {plugin = "p", key = "k2", level = "error", text = "b", texts = {en = string.rep("e", 600), ru = string.rep("r", 800)}}), environment(on, 1))
same("intake: only the longest of the texts of a plugin is counted, since a message shows one language", {#flushed, intake.pending()}, {0, 2})

-- What the bus says about the network and about plugins that were removed.
start_intake()
same("intake: the return of the connection is told to the sender", {intake.accept(event("N1", "wan.connected", wan), environment(on)), network_calls}, {"pending", 1})
same("intake: the return of the internet is told to the sender and never told to a person, whatever the settings", {intake.accept(event("N2", "wan.internet_restored", {down_ms = 5000}), environment(on)), network_calls, intake.pending()}, {"silent", 2, 1})
same("intake: the loss of the internet does not wake the sender", {intake.accept(event("N5", "wan.internet_lost", {}), environment(on)), network_calls}, {"silent", 2})
same("intake: also when the kind is off, for a channel waits for the network whether or not the person asked", {intake.accept(event("N3", "wan.connected", wan), environment(kinds.defaults())), network_calls}, {"off", 3})
same("intake: a loss is not a return", {intake.accept(event("N4", "wan.disconnected", wan), environment(on)), network_calls}, {"pending", 3})

start_intake()
same("intake: a plugin that was removed is told to the store, and the event is passed over", {intake.accept(event("P1", "plugin.removed", {name = "gone-plugin"}), environment(on)), gone_plugins}, {"silent", {"gone-plugin"}})

start_intake()
intake.accept(event("E1", "mws.extender_disconnected", added), environment(on, 0))
same("intake: the same thing again within ten minutes is a repeat", {intake.accept(event("E2", "mws.extender_disconnected", added), environment(on, 599)), seen_counts.repeats}, {"repeat", 1})
same("intake: a repeat is no later than ten minutes after the line that was told", intake.accept(event("E3", "mws.extender_disconnected", added), environment(on, 600)), "pending")
same("intake: another extender is not a repeat", intake.accept(event("E4", "mws.extender_disconnected", {mac = "cc:dd"}), environment(on, 601)), "pending")
intake.take(700)
same("intake: another thing between two of the same keeps both", {intake.accept(event("E5", "mws.extender_connected", added), environment(on, 701)), intake.accept(event("E6", "mws.extender_disconnected", added), environment(on, 702))}, {"pending", "pending"})

start_intake()
same("intake: the same event twice is read once", {intake.accept(event("F1", "mws.extender_added", added), environment(on, 0)), intake.accept(event("F1", "mws.extender_added", added), environment(on, 1)), seen_counts.events}, {"pending", "seen", 1})

start_intake()
same("intake: a restart that comes twice (the service shows it again) is told once", {intake.accept(event("R1", "daemon.started", reboot, 999000), environment(on)), intake.accept(event("R1", "daemon.started", reboot, 999000), environment(on)), intake.pending()}, {"pending", "seen", 1})
same("intake: and a restart event never moves the cursor back", {intake.take(100) ~= nil, intake.cursor()}, {true, "R1"})

start_intake()

local notices = everything_on()

notices.notices.level = "warning"
notices.notices.plugins = {muted = false}

local function notice(id, plugin, level)
  return event(id, "plugin.notice", {plugin = plugin, key = id, level = level, text = id})
end

same("intake: a notice below the level is passed over", intake.accept(notice("G1", "p", "info"), environment(notices)), "filtered")
same("intake: a notice at the level is told", intake.accept(notice("G2", "p", "warning"), environment(notices)), "pending")
same("intake: a notice of a plugin that is switched off is passed over", intake.accept(notice("G3", "muted", "error"), environment(notices)), "filtered")
same("intake: every plugin that wrote is noted, whatever happened to the notice", seen_plugins, {"p", "p", "muted"})
notices.notices.level = "error"
same("intake: the level `error` lets only errors through", {intake.accept(notice("G4", "p", "warning"), environment(notices)), intake.accept(notice("G5", "p", "error"), environment(notices))}, {"filtered", "pending"})
notices.notices.on = false
same("intake: a notice with the kind off is passed over, but its plugin is noted", {intake.accept(notice("G6", "q", "error"), environment(notices)), seen_plugins[#seen_plugins]}, {"off", "q"})

start_intake()

local clients = everything_on()

clients.clients.random = false
same("intake: a client with a random address is passed over when the person did not ask for those", {intake.accept(event("H1", "net.client_new", {mac = "m", random_mac = true}), environment(clients)), intake.accept(event("H2", "net.client_new", {mac = "n", random_mac = false}), environment(clients))}, {"filtered", "pending"})

-- What the reading remembers is limited, so it cannot grow without end.
start_intake()
for index = 1, 70 do
  intake.accept(event("S" .. index, "mws.extender_added", {mac = "m" .. index, name = "N"}), environment(on, 1))
end
same("intake: 64 ids that were seen are remembered, and no more", intake.remembered().ids, 64)
same("intake: one of the 64 last is not read again", intake.accept(event("S70", "mws.extender_added", added), environment(on, 1)), "seen")
same("intake: one that is further back is", intake.accept(event("S1", "mws.extender_added", {mac = "m1", name = "N"}), environment(on, 1)) ~= "seen", true)

start_intake()
for index = 1, 250 do
  intake.accept(event("T" .. index, "mws.extender_added", {mac = "t" .. index, name = "N"}), environment(on, 0))
end
same("intake: the repeats that are not over are kept", intake.remembered().repeats, 250)
intake.accept(event("T251", "mws.extender_added", {mac = "t251", name = "N"}), environment(on, 601))
same("intake: and the ones that are over are forgotten, when there are many", intake.remembered().repeats, 1)

-- The plugins that wrote are listed, fifty at most.
local saved_state, saved_mark = store.state, store.mark

store.state = {noticePlugins = {}}
store.mark = function() end
for index = 1, 50 do
  store.note_plugin({id = "plugin-" .. index, label = "P" .. index})
end
same("store: a plugin that wrote is listed", store.state.noticePlugins["plugin-1"].label, "P1")
same("store: the 51st is not listed, and a listed one still can change its name", {store.note_plugin({id = "plugin-51", label = "P51"}), store.state.noticePlugins["plugin-51"] ~= nil, store.note_plugin({id = "plugin-1", label = "Renamed"})}, {false, false, true})
store.forget_plugin("plugin-2")
same("store: a plugin that was removed leaves the list and its place is free", {store.state.noticePlugins["plugin-2"] ~= nil, store.note_plugin({id = "plugin-51", label = "P51"})}, {false, true})
store.state, store.mark = saved_state, saved_mark

-- The queue is written before the state: a stop between the two leaves a message that is told twice, not one that
-- is lost.
do
  local written = {}
  local original = mndw.storage.write
  local old_state, old_queue = store.state, store.queue

  store.state = {channels = {}, counters = {}, noticePlugins = {}}
  store.queue = {telegram = {{text = "x", at = 0}}, ntfy = {}, webhook = {}}
  mndw.storage.write = function(name, text)
    written[#written + 1] = name

    return true
  end
  store.mark("state")
  store.mark("queue")
  store.flush()
  mndw.storage.write = original

  local order = {}

  for index, name in ipairs(written) do
    order[name] = index
  end

  same("store: the queue is written before the state", order["queue.json"] ~= nil and order["state.json"] ~= nil and order["queue.json"] < order["state.json"], true)

  -- A write that fails (the disk is full for a moment): the state is not written without the queue, both stay marked,
  -- and the next flush writes them.
  written = {}
  mndw.storage.write = function(name, text)
    written[#written + 1] = name

    if name == "queue.json" and #written == 1 then
      return nil, "no-space"
    end

    return true
  end
  store.mark("state")
  store.mark("queue")
  store.flush()
  same("store: a queue that could not be written keeps the state from being written", written, {"queue.json"})
  store.flush()
  same("store: and the next flush tries both again, the queue first", written, {"queue.json", "queue.json", "state.json"})

  written = {}
  store.flush()
  same("store: what was written is not written again", written, {})

  -- A state that could not be written stays marked by itself.
  mndw.storage.write = function(name, text)
    written[#written + 1] = name

    if name == "state.json" and #written == 1 then
      return nil, "no-space"
    end

    return true
  end
  store.mark("state")
  store.flush()
  store.flush()
  same("store: a state that could not be written is tried again, once", written, {"state.json", "state.json"})
  mndw.storage.write = original
  store.state, store.queue = old_state, old_queue
end

start_intake({cursor = "C1"})
same("intake: the event that the saved cursor names counts as seen when the service shows it again", intake.accept(event("C1", "mws.extender_added", added), environment(on, 0)), "seen")

-- how late a line is: the time of the event against the clock now
local function lag_of(ts, wall)
  start_intake()
  intake.accept(event("L1", "mws.extender_added", added, ts), environment(on, 0, wall))

  return intake.take(30)[1].lag
end

same("intake: the lag is the time since the event", lag_of(700000, 1000), 300)
same("intake: an event of a little ahead has no lag", lag_of(1030000, 1000), 0)
same("intake: an event of the future has no lag", lag_of(2000000, 1000), 0)
same("intake: an event with no time has no lag", lag_of(nil, 1000), 0)
same("intake: an event of an unset clock, read when the clock is set, is told with no age and not dropped as old", lag_of(40000, 1800000000), 0)
same("intake: an event of 1970 is still counted from the clock while the clock is unset too", lag_of(700000, 1000), 300)

local clock_set = 1800000000

start_intake()
same("intake: an event stamped by an unset clock is told, not dropped as old", intake.accept(event("U1", "mws.extender_added", added, 40000), environment(on, 0, clock_set)), "pending")
same("intake: and a day-old event of a set clock is dropped", intake.accept(event("U2", "mws.extender_added", {mac = "u2", name = "N"}, (clock_set - 2 * 86400) * 1000), environment(on, 0, clock_set)), "old")
same("intake: a restart stamped by an unset clock says only that it restarted", restart_line(40000, clock_set).key, "message.restarted-plain")

-- The queue of a channel pairs a loss with its return.
local function loss(variant, subject, ts, extra)
  local line = {key = "x", values = extra or {}, at = 0, subject = subject, variant = variant, ts = ts}

  return line
end

local function message(...)
  return {kind = "events", at = 0, lines = {...}}
end

local down = loss("wan.disconnected", "ppp0", 100, {interface = "ppp0"})
local other = {key = "message.extender-added", values = {name = "Hall"}, at = 0, subject = "aa", variant = "mws.extender_added", ts = 101}
local up = loss("wan.connected", "ppp0", 104, {interface = "ppp0", address = "10.0.0.2"})
local queued = {message(down, other, up)}

same("queue: a loss that waits with its return is taken away, and the other lines stay", {queue.join_breaks(queued, 0), #queued[1].lines, queued[1].lines[1].variant, queued[1].lines[2].joined, queued[1].lines[2].values.length}, {true, 2, "mws.extender_added", true, 4})

queued = {message(down, other), message(up)}
queue.join_breaks(queued, 0)
same("queue: a loss in an earlier message is found, and the message goes when it is empty", {#queued, #queued[1].lines, queued[1].lines[1].variant}, {2, 1, "mws.extender_added"})

queued = {message(other), message(loss("wan.disconnected", "ppp0", 100), loss("wan.connected", "ppp0", 104, {}))}
queue.join_breaks(queued, 0)
queued = {message(up)}
same("queue: a loss that was sent has left the queue, so its return is told as it is", {queue.join_breaks(queued, 0), queued[1].lines[1].joined}, {false, nil})

queued = {message(down, up, loss("wan.disconnected", "ppp0", 200), loss("wan.connected", "ppp0", 207, {}))}
queue.join_breaks(queued, 0)
same("queue: each return takes the nearest loss before it", {#queued[1].lines, queued[1].lines[1].values.length, queued[1].lines[2].values.length}, {2, 4, 7})
queued = {message(loss("wan.disconnected", "ppp0", 100), loss("wan.disconnected", "ppp0", 110), loss("wan.connected", "ppp0", 120, {}))}
queue.join_breaks(queued, 0)
same("queue: with two losses waiting, a return takes the nearest, and the older one stays", {#queued[1].lines, queued[1].lines[1].ts, queued[1].lines[2].values.length}, {2, 100, 10})

same("queue: and what was joined is not joined again", {queue.join_breaks(queued, 0), #queued[1].lines}, {false, 2})

queued = {message(down, loss("wan.connected", "eth3", 104, {}))}
same("queue: the return of another connection is not its return", {queue.join_breaks(queued, 0), #queued[1].lines}, {false, 2})

local function length_between(loss_ts, return_ts, measured)
  local list = {message(loss("wan.disconnected", "ppp0", loss_ts), loss("wan.connected", "ppp0", return_ts, {length = measured}))}

  queue.join_breaks(list, 0)

  return list[1].lines[1].values.length
end

-- A stamp of a clock that had not been set gives no length once the clock is set; while it is unset too, it does.
local SET = 1800000000
local function length_at(wall, loss_ts, return_ts)
  local list = {message(loss("wan.disconnected", "ppp0", loss_ts), loss("wan.connected", "ppp0", return_ts, {}))}

  queue.join_breaks(list, wall)

  return list[1].lines[1].values.length
end

same("queue: two stamps of 1970 read when the clock is set give no length", length_at(SET, 100, 130), nil)
same("queue: a stamp of 1970 and one of today give no length", length_at(SET, 100, SET - 5), nil)
same("queue: two stamps of today give the length", length_at(SET, SET - 40, SET - 10), 30)
same("queue: two stamps of 1970 read while the clock is unset too give the length", length_at(500, 100, 130), 30)

same("queue: the length of a break is what the device measured", length_between(100, 130, 12), 12)
same("queue: or the difference of the times of the events", length_between(100, 130, nil), 30)
same("queue: a clock that was set in between gives no length: the difference is negative", length_between(100, 50, nil), nil)
same("queue: or more than a day", length_between(100, 100 + 25 * 3600, nil), nil)
same("queue: or a return with no time", length_between(100, nil, nil), nil)

-- Each channel has lines of its own.
local first, second = {}, {}
local pushed = message(down, up)

queue.push(first, pushed)
queue.push(second, pushed)
queue.join_breaks(first, 0)
same("queue: what is taken out of the queue of one channel stays in the queue of another", {#first[1].lines, #second[1].lines}, {1, 2})

same("queue: a channel waits for a return that is still in its bundle", {queue.holds({message(down)}, {up}), queue.holds({message(other)}, {up}), queue.holds({message(down)}, {down}), queue.holds({message(down)}, {})}, {true, false, false, false})

-- What a return says when it took its loss away.
local function told(language, line_values, variant, key)
  return messages.line(language, "box", {key = key, values = line_values, joined = true, variant = variant, at = 0}, 0)
end

local interface_up = {interface = "ppp0", address = "10.0.0.2"}

same("messages: a break of 4 seconds is one line (en)", told("en", {interface = "ppp0", address = "10.0.0.2", length = 4}, "wan.connected", "message.connection-up"), "The connection to the provider was down for 4 s and is back: ppp0.")
same("messages: and in Russian", told("ru", {interface = "ppp0", address = "10.0.0.2", length = 4}, "wan.connected", "message.connection-up"), "Подключение к провайдеру пропадало на 4 с и снова есть: ppp0.")
same("messages: a break shorter than a second is one second, never none", told("en", {interface = "ppp0", length = 0.2}, "wan.connected", "message.connection-up-plain"), "The connection to the provider was down for 1 s and is back: ppp0.")
same("messages: with no name of the connection", told("en", {length = 4}, "wan.connected", "message.connection-up-bare"), "The connection to the provider was down for 4 s and is back.")
same("messages: a break of a minute or more says how long the connection was away (en)", told("en", {interface = "ppp0", address = "10.0.0.2", length = 720}, "wan.connected", "message.connection-up"), "The connection to the provider is up: ppp0, address 10.0.0.2. It was away for 12 min.")
same("messages: and in Russian", told("ru", {interface = "ppp0", address = "10.0.0.2", length = 720}, "wan.connected", "message.connection-up"), "Подключение к провайдеру появилось: ppp0, адрес 10.0.0.2. Его не было 12 мин.")
same("messages: without the address", told("en", {interface = "ppp0", length = 720}, "wan.connected", "message.connection-up-plain"), "The connection to the provider is up: ppp0. It was away for 12 min.")
same("messages: without the address, in Russian", told("ru", {interface = "ppp0", length = 720}, "wan.connected", "message.connection-up-plain"), "Подключение к провайдеру появилось: ppp0. Его не было 12 мин.")
same("messages: without the name", told("en", {length = 720}, "wan.connected", "message.connection-up-bare"), "The connection to the provider is up. It was away for 12 min.")
same("messages: without the name, in Russian", told("ru", {length = 720}, "wan.connected", "message.connection-up-bare"), "Подключение к провайдеру появилось. Его не было 12 мин.")
same("messages: a return with no length is told as it is", told("en", {interface = "ppp0", address = "10.0.0.2"}, "wan.connected", "message.connection-up"), "The connection to the provider is up: ppp0, address 10.0.0.2.")
-- The duration of a line that no return took away is told in seconds when it is short, and a length under a second is a second.
same("messages: a length under a second, as it is, is a second", messages.line("en", "box", {key = "message.extender-connected-after", values = {name = "Hall", length = 0.2}, at = 0}, 0), "Extender connected: Hall. It was away for 1 s.")
same("messages: a short length is told in seconds", messages.line("en", "box", {key = "message.extender-connected-after", values = {name = "Hall", length = 5}, at = 0}, 0), "Extender connected: Hall. It was away for 5 s.")

local function wording(variant, subject, key, values)
  return {key = key, values = values or {}, at = 0, subject = subject, variant = variant}
end

-- A summary that must leave lines out leaves the messages of plugins out first.
local crowd = {}

crowd[1] = message(wording("storage.low", "/opt", "message.storage-low-plain", {path = "/opt"}))

for index = 1, 40 do
  crowd[#crowd + 1] = message({key = "message.notice", values = {plugin = "loud", text = "failure number " .. index .. string.rep(" and so on", 10)}, at = 0, subject = "loud:" .. index, variant = "t" .. index})
end

local crowded = messages.summary("en", "box", crowd, function() return 0 end)

same("summary: the line about the storage is kept when the messages of a plugin do not all fit", crowded:find("Little space is left", 1, true) ~= nil, true)
same("summary: and what was left out is counted", crowded:find("older messages did not fit", 1, true) ~= nil, true)
same("summary: and it fits", #crowded <= queue.SUMMARY_MAX, true)

-- A notice is cut at its limit in characters, and what turns a line or the direction of a text is a space.
local russian = kinds.classify(event("n", "plugin.notice", {plugin = "p", key = "k", level = "error", text = string.rep("я", 500)}))

same("kinds: a notice of 500 characters, the limit of the contract, is whole", #russian.values.text, 1000)
same("kinds: one of 501 is cut to 500 characters, not in the middle of one", #kinds.classify(event("n", "plugin.notice", {plugin = "p", key = "k", level = "error", text = string.rep("я", 501)})).values.text, 1000)
same("kinds: a name is cut at 100 characters", #kinds.classify(event("n", "mws.extender_added", {mac = "m", name = string.rep("я", 150)})).values.name, 200)
same("kinds: U+2028, U+202E and U+0085 in a name are spaces", kinds.classify(event("n", "mws.extender_added", {mac = "m", name = "A\226\128\168B\226\128\174C\194\133D"})).values.name, "A B C D")
same("kinds: the marks that turn the direction of the text are spaces too", kinds.classify(event("n", "mws.extender_added", {mac = "m", name = "A\226\128\142B\226\129\166C"})).values.name, "A B C")

local named = kinds.classify(event("n", "wan.connected", {interface = "ppp0", label = "Provider", address = "1"}))
local unnamed = kinds.classify(event("n", "wan.connected", {interface = "ppp0", address = "1"}))

same("kinds: what a loss and its return are about is the interface, and not its name", {named.subject, unnamed.subject}, {"ppp0", "ppp0"})

-- bus: every wait of the reading says when the scope of the plugin has ended, and the loops end on it. A loop that went
-- on would subscribe and pause again without ever waiting, so the fakes fail after a few rounds.
local function read_bus(events, wait)
  local real_events, real_event, real_log = mndw.events, mndw.event, mndw.log
  local subscribes, pauses = 0, 0
  local handlers = {
    cursor = function() return nil end,
    on_event = function() end,
    on_resync = function() end,
    flush = function() end,
  }

  mndw.log = function() end
  mndw.event = function()
    return {
      wait = function()
        pauses = pauses + 1

        if pauses > 5 then
          error("the reading went on after the scope ended")
        end

        return wait(pauses)
      end,
    }
  end
  mndw.events = events and {
    subscribe = function()
      subscribes = subscribes + 1

      if subscribes > 5 then
        error("the reading went on after the scope ended")
      end

      return events(subscribes)
    end,
  } or nil

  local ok, err = pcall(bus.run, handlers)

  mndw.events, mndw.event, mndw.log = real_events, real_event, real_log

  return {ok = ok, err = ok and "" or tostring(err), subscribes = subscribes, pauses = pauses, status = bus.status()}
end

local canceled = function() return nil, "canceled" end
local closing = {next = function() return nil, "closed" end}
local ended = {next = canceled}
local timed_out = function() return false end

local gone = read_bus(function() return closing end, canceled)

same("bus: the pause after a closed subscription ends with the scope", {gone.ok, gone.subscribes, gone.pauses}, {true, 1, 1})

local refused = read_bus(function() return nil, "limit" end, canceled)

same("bus: the pause after a refusal ends with the scope", {refused.ok, refused.subscribes, refused.pauses}, {true, 1, 1})

local waited = read_bus(function() return ended end, timed_out)

same("bus: a wait for an event that the scope ended ends the reading, with no pause", {waited.ok, waited.subscribes, waited.pauses}, {true, 1, 0})

local again = read_bus(function(round) if round == 1 then return closing end return ended end, timed_out)

same("bus: a pause that ran out is followed by a new subscription", {again.ok, again.subscribes, again.pauses}, {true, 2, 1})

local absent = read_bus(nil, canceled)

same("bus: no events service in the manifest is said, and nothing is read", {absent.ok, absent.status, absent.subscribes}, {true, "no-service", 0})

-- sender: removing the settings of a channel
local running = sender.runtime.ntfy

running.fails = 3
running.certificate_fails = 2
running.next_at = 500
running.stopped = "bad-token"
running.sent = {1, 2}

local epoch = running.epoch
local restore = sender.forget("ntfy")

same(
  "sender: removing a channel clears its pause, its stop and its record of what it sent",
  {running.fails, running.certificate_fails, running.next_at, #running.sent, running.stopped == nil},
  {0, 0, 0, 0, true}
)
same("sender: removing a channel ends the meaning of the calls that were asked before", running.epoch, epoch + 1)

restore()

same(
  "sender: a removal that could not be written gives all of it back",
  {running.fails, running.certificate_fails, running.next_at, #running.sent, running.stopped, running.epoch},
  {3, 2, 500, 2, "bad-token", epoch}
)

running.fails = 0
running.certificate_fails = 0
running.next_at = 0
running.stopped = nil
running.sent = {}

mndw.http("GET", "/run", function()
  return {json = {passed = passed, failures = json.array(failures)}}
end)
