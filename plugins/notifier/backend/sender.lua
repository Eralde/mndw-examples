-- The one task that sends: it takes the next message that is due from any channel, or the next request of the page
-- (a test, a search for Telegram chats), calls notify.sh, and decides from the answer what happens to the message.
-- Only one call runs at a time, so a slow server cannot pile up programs on the device.
--
-- A waiting call cannot run inside pcall, and an error that is not caught ends the task for good. So each round is
-- cut in three: a plan and a settlement, which only compute and are guarded by pcall, and between them the one call
-- that waits. Storage is written outside the guard, from what the settlement marked as changed.
local mndw = require("mndw")
local channels = require("channels")
local intake = require("intake")
local messages = require("messages")
local queue = require("queue")
local store = require("store")
local timebase = require("timebase")

local json = mndw.json

local M = {}

-- notify.sh gives up after 15 s; the host stops it after this long if it does not.
local SCRIPT_TIMEOUT = 25
-- A certificate failing this many times in a row is probably a wrong clock, not a wrong server.
local CERTIFICATE_HINT_AFTER = 3
-- With nothing to wait for, the sender still looks at the queues this often.
local IDLE_WAKE = 600
-- Where a channel waits after a round that failed inside the plugin.
local INTERNAL_PAUSE = 60

local wake = mndw.event()
local jobs = {}
local device = "mndw"
local wget = "none"

-- What each channel is doing now. The times here are on `mndw.now()`, which does not jump when the clock is set.
local runtime = {}

for _, kind in ipairs(channels.ORDER) do
  runtime[kind] = {fails = 0, certificate_fails = 0, next_at = 0, stopped = nil, sent = {}, generation = 0, epoch = 0}
end

M.runtime = runtime

function M.wget()
  return wget
end

-- A person fixed the settings: the channel tries again at once. An answer that was asked for before this is about
-- the old settings (`generation`), so it may not stop the channel or drop a message.
function M.reset(kind)
  local state = runtime[kind]

  state.generation = state.generation + 1
  state.fails = 0
  state.certificate_fails = 0
  state.next_at = 0
  state.stopped = nil
  wake:notify()
end

-- The settings of a channel were removed: its pause, its stop and its record of what it sent go, and so does the
-- meaning of every call that was asked for before this (`epoch`): its answer is dropped without a trace, so a message
-- that was on its way cannot come back into the queue or write a success into the clean state. Returns what puts all
-- of it back, for a removal that could not be written.
function M.forget(kind)
  local state = runtime[kind]
  local was = {
    fails = state.fails,
    certificate_fails = state.certificate_fails,
    next_at = state.next_at,
    stopped = state.stopped,
    sent = state.sent,
    generation = state.generation,
    epoch = state.epoch,
  }

  M.reset(kind)
  state.sent = {}
  state.epoch = was.epoch + 1

  return function()
    for name, value in pairs(was) do
      state[name] = value
    end
  end
end

-- Runs a step that only computes. Returns true and what it returned, or false after logging why it failed (the
-- error text names code and types, not values).
local function try(label, step, ...)
  local ok, first, second = pcall(step, ...)

  if not ok then
    mndw.log(string.format("sender: %s failed: %s", label, tostring(first):sub(1, 200)))

    return false
  end

  return true, first, second
end

-- Runs notify.sh. `request` is {url, body, type, rc}; the result is {exit, http, body} or {failed = <code>}.
local function call(request)
  local result, code = mndw.process.capture({
    path = "./notify.sh",
    timeout = SCRIPT_TIMEOUT,
    max_stdout_bytes = 262144,
    max_stderr_bytes = 256,
    env = {
      NOTIFY_URL = request.url,
      NOTIFY_BODY = request.body,
      NOTIFY_TYPE = request.type,
      NOTIFY_RC = request.rc,
    },
  })

  if result == nil then
    return {failed = code}
  end

  if result.code == nil then
    return {failed = "internal"}
  end

  local http = (result.stderr or ""):match("http (%d%d%d)")

  return {exit = result.code, http = http and tonumber(http) or nil, body = result.stdout}
end

-- What the person sees for an outcome: the reason and the numbers, never an address, a secret or a message.
local function error_record(outcome, run, kind)
  local state = runtime[kind]
  local code = outcome.code

  if code == "certificate" and state.certificate_fails >= CERTIFICATE_HINT_AFTER then
    code = "certificate-time"
  end

  local record = timebase.stamp(mndw.time(), mndw.now())

  record.code = code
  record.http = run.http

  return record
end

local function note_failure(kind, outcome, run)
  local record = error_record(outcome, run, kind)
  local previous = store.state.channels[kind].lastError

  store.state.channels[kind].lastError = record
  store.state.counters.failed = store.state.counters.failed + 1
  mndw.log(string.format(
    "%s: not sent: %s (%s)",
    kind,
    record.code,
    run.failed or (run.http and ("http " .. run.http) or ("exit " .. tostring(run.exit)))
  ))

  -- The same trouble again and again changes nothing that the page shows, so it is not written again.
  if previous == nil or previous.code ~= record.code or previous.http ~= record.http then
    store.mark("state")
  end

  return record
end

local function note_success(kind)
  local state = runtime[kind]

  state.fails = 0
  state.certificate_fails = 0
  state.next_at = 0
  state.stopped = nil
  store.state.channels[kind].lastOk = timebase.stamp(mndw.time(), mndw.now())
  store.mark("state")
end

local function request_for(kind, message)
  return channels.request(kind, store.settings.channels[kind], store.secrets[kind] or {}, message, device)
end

local function enabled(kind)
  return store.settings.channels[kind].enabled and store.configured(kind)
end

M.enabled = enabled

-- The test button: one message right away, outside the queue and its limits.
local function plan_test(job)
  if not store.configured(job.channel) then
    return {refused = {ok = false, code = "not-configured"}}
  end

  local message = {text = messages.test(store.settings.language, device), at = mndw.time()}

  return {
    request = request_for(job.channel, message),
    generation = runtime[job.channel].generation,
    epoch = runtime[job.channel].epoch,
  }
end

local function settle_test(job, run, plan)
  local kind = job.channel
  local outcome = channels.interpret(kind, run)
  local state = runtime[kind]

  -- The settings of the channel were removed while the call waited: the person is told how it went, and the clean
  -- state keeps no trace of it.
  if plan.epoch ~= state.epoch then
    return outcome.ok and {ok = true} or {ok = false, code = outcome.code, http = run.http}
  end

  store.state.counters.tests = store.state.counters.tests + 1
  store.mark("state")

  if outcome.ok then
    note_success(kind)

    return {ok = true}
  end

  -- The settings were saved while the call waited: the answer is about the old ones, so the person is told, and
  -- nothing else is done with it.
  if plan.generation ~= state.generation then
    return {ok = false, code = outcome.code, http = run.http}
  end

  if outcome.code == "certificate" then
    state.certificate_fails = state.certificate_fails + 1
  end

  -- A wrong token fails the queue's messages the same way, so the channel waits for the person.
  if outcome.action == "stop" then
    state.stopped = outcome.code
  end

  return {ok = false, code = note_failure(kind, outcome, run).code, http = run.http}
end

local function plan_chats(job)
  return {request = channels.updates_request(job.api, job.token, job.proxy)}
end

local function settle_chats(_, run)
  local outcome = channels.interpret("telegram", run)

  if outcome.ok then
    return {ok = true, chats = json.array(channels.chats_of(run.body))}
  end

  -- A bot that has a webhook cannot be asked for updates; the channel itself would still work, so this is no reason
  -- to stop anything.
  mndw.log(string.format("telegram: chat search failed: %s", outcome.code))

  return {ok = false, code = outcome.code, http = run.http}
end

local function run_job(job)
  local plan_step = job.kind == "test" and plan_test or plan_chats
  local settle_step = job.kind == "test" and settle_test or settle_chats
  local planned, plan = try("plan of " .. job.kind, plan_step, job)
  local result = {ok = false, code = "internal"}

  if planned and plan.refused ~= nil then
    result = plan.refused
  elseif planned then
    local run = call(plan.request)
    local settled, outcome = try("answer to " .. job.kind, settle_step, job, run, plan)

    result = settled and outcome or result
  end

  store.flush()
  job.result = result
  job.done:notify()
end

-- Asks the sender to do something for the page and waits for the answer. Returns nil when the answer takes too long.
function M.ask(job)
  job.done = mndw.event()
  jobs[#jobs + 1] = job
  wake:notify()

  local finished = job.done:wait(SCRIPT_TIMEOUT * 2 + 5)

  if not finished and job.result == nil then
    job.abandoned = true

    return nil
  end

  return job.result
end

-- The network is back (a return of the connection, or of the internet, was seen): a channel that waits for its next try
-- after a failure for want of it tries now, and does not wait out the pause of a long outage.
function M.network_back()
  for _, kind in ipairs(channels.ORDER) do
    local last = store.state.channels[kind].lastError

    if last ~= nil and last.code == "no-network" and runtime[kind].stopped == nil then
      runtime[kind].next_at = 0
    end
  end

  wake:notify()
end

-- The messages of one channel with the old ones dropped; says whether one can be sent now, or how long to wait.
local function due(kind, wall, mono)
  local items = store.queue[kind]
  local expired = queue.expire(items, function(item)
    return timebase.age(item, wall, mono)
  end)

  if expired > 0 then
    store.state.counters.expired = store.state.counters.expired + expired
    mndw.log(string.format("%s: dropped %d messages older than a day", kind, expired))
    store.mark("queue")
    store.mark("state")
  end

  if #items == 0 or not enabled(kind) then
    return nil
  end

  local state = runtime[kind]

  if state.stopped ~= nil then
    return nil
  end

  local wait = math.max(state.next_at - mono, queue.rate_wait(state.sent, mono))

  -- A loss that is ended by a return still in its bundle is not told yet: the bundle closes, and the two are one.
  if queue.holds(items, intake.waiting()) then
    wait = math.max(wait, intake.due(mono) or 0, 0.1)
  end

  if wait > 0 then
    return nil, wait
  end

  return true
end

local function next_work()
  local wall = mndw.time()
  local mono = mndw.now()
  local soonest = IDLE_WAKE

  for _, kind in ipairs(channels.ORDER) do
    local ready, wait = due(kind, wall, mono)

    if ready then
      return kind, 0
    end

    if wait ~= nil and wait < soonest then
      soonest = wait
    end
  end

  return nil, soonest
end

-- One message from a channel's queue: all of them as a summary when more than five wait, else the oldest.
local function plan_send(kind)
  local items = store.queue[kind]
  local wall = mndw.time()
  local mono = mndw.now()
  local taken = {}
  local message

  local function age_of(item)
    return timebase.age(item, wall, mono)
  end

  if queue.join_breaks(items, wall) then
    store.mark("queue")
  end

  if queue.summarizes(items) then
    for index, item in ipairs(items) do
      taken[index] = item
    end

    message = {text = messages.summary(store.settings.language, device, taken, age_of), at = wall}
  else
    taken[1] = items[1]
    message = {
      text = messages.text_of(store.settings.language, device, items[1], age_of),
      at = timebase.wall_of(items[1], wall, mono),
    }
  end

  return {
    taken = taken,
    -- The table the message was taken from. A removal that fails puts this same table back, so a message that arrived
    -- meanwhile is taken out of it by name and does not go a second time.
    items = items,
    request = request_for(kind, message),
    generation = runtime[kind].generation,
    epoch = runtime[kind].epoch,
  }
end

-- What was sent leaves the queue, found by identity: the queue may have changed while the call waited.
local function remove_taken(items, taken)
  for _, item in ipairs(taken) do
    for index = 1, #items do
      if items[index] == item then
        table.remove(items, index)

        break
      end
    end
  end

  store.mark("queue")
end

local function settle_send(kind, plan, run)
  local state = runtime[kind]
  local outcome = channels.interpret(kind, run)
  local mono = mndw.now()

  -- The settings of the channel were removed while the call waited: whatever the answer is, it belongs to settings that
  -- are gone. The message was taken from a queue that was emptied, so it does not come back, and nothing is noted.
  if plan.epoch ~= state.epoch then
    mndw.log(string.format("%s: an answer to settings that were removed was ignored", kind))

    -- The queue it came from is gone, or comes back if the removal fails: in the second case the message that arrived
    -- must not wait there to be sent again.
    if outcome.ok then
      remove_taken(plan.items, plan.taken)
    end

    return
  end

  -- The settings were saved while the call waited: a failure is about the old ones. The channel is left as the save
  -- made it (ready to try at once), and the message waits for the new settings.
  if not outcome.ok and plan.generation ~= state.generation then
    mndw.log(string.format("%s: an answer to the old settings was ignored (%s)", kind, outcome.code))

    return
  end

  if outcome.ok or outcome.action == "drop" then
    remove_taken(store.queue[kind], plan.taken)

    if #plan.taken > 1 then
      store.state.counters.summaries = store.state.counters.summaries + 1
    end
  end

  if outcome.ok then
    state.sent[#state.sent + 1] = mono
    store.state.counters.sent = store.state.counters.sent + 1
    note_success(kind)

    return
  end

  if outcome.code == "certificate" then
    state.certificate_fails = state.certificate_fails + 1
  else
    state.certificate_fails = 0
  end

  if outcome.action == "drop" then
    store.state.counters.dropped = store.state.counters.dropped + 1
    state.next_at = mono + queue.GAP
  elseif outcome.action == "stop" then
    state.stopped = outcome.code
  else
    state.fails = state.fails + 1
    state.next_at = mono + queue.retry_delay(state.fails, outcome.wait)
  end

  note_failure(kind, outcome, run)
end

local function send_next(kind)
  local planned, plan = try("plan of a send", plan_send, kind)

  if not planned then
    runtime[kind].next_at = mndw.now() + INTERNAL_PAUSE
    store.flush()

    return
  end

  local run = call(plan.request)
  local settled = try("answer to a send", settle_send, kind, plan, run)

  if not settled then
    runtime[kind].next_at = mndw.now() + INTERNAL_PAUSE

    -- The server took the message, so it must not go again every minute because the plugin failed to note it.
    if run.exit == 0 then
      try("keeping a sent message out of the queue", remove_taken, store.queue[kind], plan.taken)
    end
  end

  store.flush()
end

-- Puts a message in a channel's queue: a text, or lines of events that are worded when it is sent.
function M.enqueue(kind, item)
  local lost = queue.push(store.queue[kind], item)

  if lost > 0 then
    store.state.counters.lost = store.state.counters.lost + lost
    mndw.log(string.format("%s: queue full, dropped %d oldest messages", kind, lost))
    store.mark("state")
  end

  store.mark("queue")
  wake:notify()
end

-- The facts notify.sh prints: the device's name and which wget is there.
local function read_facts()
  local result, problem = mndw.process.capture({path = "./notify.sh", args = {"facts"}, timeout = 10})
  local facts = {}

  if result == nil or result.code ~= 0 then
    mndw.log("facts: notify.sh facts failed, code " .. tostring(result and result.code) .. " " .. tostring(problem))

    return facts
  end

  for key, value in result.stdout:gmatch("(%a+)=([^\n]*)") do
    facts[key] = value
  end

  mndw.log("facts: read")

  return facts
end

local function pick_job()
  while #jobs > 0 do
    local job = table.remove(jobs, 1)

    if not job.abandoned then
      return job
    end
  end

  return nil
end

function M.run()
  local facts = read_facts()

  device = (facts.hostname ~= nil and facts.hostname ~= "") and facts.hostname or device
  wget = facts.wget or "none"

  while true do
    local job = pick_job()

    if job ~= nil then
      run_job(job)
    else
      local ok, kind, wait = try("look at the queues", next_work)

      store.flush()

      if not ok then
        wake:wait(INTERNAL_PAUSE)
      elseif kind ~= nil then
        send_next(kind)
      else
        wake:wait(wait)
      end
    end
  end
end

return M
