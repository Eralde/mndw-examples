-- Joins the bus to the queues: events come in through `bus.lua`, `intake.lua` decides what each one is, and when a
-- bundle of lines is complete it goes into the queue of every channel that is on. Two tasks: the reader (the bus waits
-- for events) and the one that closes bundles when their half minute is over.
local mndw = require("mndw")
local bus = require("bus")
local intake = require("intake")
local sender = require("sender")
local channels = require("channels")
local store = require("store")
local timebase = require("timebase")

local M = {}

-- The state that may wait is written at most this often.
local LAZY_EVERY = 60

local wake = mndw.event()

local function count(name)
  store.state.counters[name] = (store.state.counters[name] or 0) + 1
  store.touch_state()
end

-- A complete bundle goes into the queue of each channel that is on.
local function deliver(lines)
  local first = lines[1]
  local told = 0

  for _, kind in ipairs(channels.ORDER) do
    if sender.enabled(kind) then
      sender.enqueue(kind, {kind = "events", lines = lines, at = first.at, boot = first.boot, up = first.up})
      told = told + 1
    end
  end

  mndw.log(string.format("events: %d lines for %d channels", #lines, told))

  if intake.cursor() ~= store.state.cursor then
    store.state.cursor = intake.cursor()
    store.mark("state")
  end
end

-- The bundle that waits goes now: a line that comes would make it too long.
local function flush_bundle()
  local lines = intake.take(mndw.now(), true)

  if lines ~= nil then
    deliver(lines)
  end
end

local function environment()
  local wall = mndw.time()
  local mono = mndw.now()

  return {
    kinds = store.settings.kinds,
    mono = mono,
    wall = wall,
    stamp = function()
      return timebase.stamp(wall, mono)
    end,
    count = count,
    plugin_seen = store.note_plugin,
    plugin_gone = store.forget_plugin,
    network_back = sender.network_back,
    flush = flush_bundle,
  }
end

-- What changed in the reading is written when it may wait: how far the bus was read.
local function keep_progress()
  if intake.cursor() ~= store.state.cursor then
    store.state.cursor = intake.cursor()
    store.touch_state()
  end
end

local function on_event(event)
  local outcome = intake.accept(event, environment())

  keep_progress()

  if outcome == "pending" then
    wake:notify()
  end
end

-- The service gives what it holds after this, oldest first; every event of it is newer than the cursor.
local function on_resync()
  mndw.log("bus: the cursor is not in the ring, reading what it holds")
end

local function close_bundle()
  local ok, problem = pcall(function()
    local lines = intake.take(mndw.now())

    if lines ~= nil then
      deliver(lines)
    end
  end)

  if not ok then
    mndw.log("events: closing a bundle failed: " .. tostring(problem):sub(1, 200))
  end

  store.flush()
end

local function close_bundles()
  local written = mndw.now()

  while true do
    local wait = intake.due(mndw.now())

    if wait == nil or wait > 0 then
      wake:wait(math.min(wait or LAZY_EVERY, LAZY_EVERY))
    end

    if intake.due(mndw.now()) == 0 then
      close_bundle()
    end

    if mndw.now() - written >= LAZY_EVERY then
      written = mndw.now()
      store.flush_lazy()
    end
  end
end

-- Reads the bus and closes bundles, for as long as the plugin runs. Returns only when the host has no event service.
function M.run()
  intake.start({cursor = store.state.cursor})

  mndw.spawn(close_bundles, {scope = "plugin"})
  bus.run({
    cursor = intake.cursor,
    on_event = on_event,
    on_resync = on_resync,
    flush = store.flush,
  })
end

M.status = bus.status

return M
