-- Stands in for the event service of mndw (`mndw.events`), which the host of mndw 0.8 does not have. It has the shape
-- that bus.lua is written against, and it keeps a ring of the events as the service does: a subscription that names an
-- event that is in the ring gets what came after it; one that names an event that is not gets `resync` and then the
-- whole ring, oldest first; one that names nothing gets only what comes. The tests drive it through routes that only
-- the staged copy declares:
--   POST /test/bus/push     {items: [{event}, {resync: true}, {closed: true}]} what `sub:next()` returns, in order;
--                           an event also goes into the ring
--   POST /test/bus/refuse   {codes: ["not_permitted", ...]}: the next subscribes fail with these codes
--   GET  /test/bus/calls    what the plugin asked: {subscriptions: [{topics, after}]}
--   POST /test/bus/reset    forgets all of it
--   POST/GET /test/store/race, /test/store/stale   tests of the writing of the queue (see below)
-- The document stub-ring.json in the plugin's data folder holds the ring (a start of the plugin in the same run of
-- mndwd finds it again) and may be seeded before the first start: {"events": [...], "refuse": ["code", ...]}.
local mndw = require("mndw")

local json = mndw.json

local items = {}
local wake = mndw.event()
local calls = {subscriptions = {}}
local ring = {}
local refusals = {}
local seeded = false

local function seed()
  if seeded then
    return
  end

  seeded = true

  local text = mndw.storage.read("stub-ring.json")
  local document = text and json.decode(text)

  if type(document) == "table" then
    ring = type(document.events) == "table" and document.events or {}
    refusals = type(document.refuse) == "table" and document.refuse or {}
  end
end

local function keep_ring()
  mndw.storage.write("stub-ring.json", json.encode({events = json.array(ring)}))
end

local Sub = {}

Sub.__index = Sub

function Sub:next()
  while #items == 0 do
    -- Like the real call: the end of the plugin's scope ends the wait with `canceled`.
    if wake:wait(3600) == nil then
      return nil, "canceled"
    end
  end

  local item = table.remove(items, 1)

  if item.event ~= nil then
    return item.event
  elseif item.resync then
    return nil, "resync"
  end

  return nil, "closed"
end

mndw.events = {
  subscribe = function(topics, opts)
    seed()
    calls.subscriptions[#calls.subscriptions + 1] = {topics = topics, after = opts and opts.after or json.null}

    if #refusals > 0 then
      return nil, table.remove(refusals, 1)
    end

    local after = opts and opts.after
    local backlog = {}

    if after ~= nil then
      local at

      for index, event in ipairs(ring) do
        if event.id == after then
          at = index
        end
      end

      if at == nil then
        backlog[1] = {resync = true}
        at = 0
      end

      for index = at + 1, #ring do
        backlog[#backlog + 1] = {event = ring[index]}
      end
    end

    items = backlog

    return setmetatable({topics = topics, dropped = {}}, Sub)
  end,
}

local function body_of(request)
  local value = json.decode(request.body or "")

  return type(value) == "table" and value or {}
end

local function in_ring(id)
  for _, event in ipairs(ring) do
    if event.id == id then
      return true
    end
  end

  return false
end

mndw.http("POST", "/test/bus/push", function(request)
  seed()

  for _, item in ipairs(body_of(request).items or {}) do
    items[#items + 1] = item

    -- An id is in the ring once, as in the service; the stream may show an event again after a `resync`.
    if item.event ~= nil and not in_ring(item.event.id) then
      ring[#ring + 1] = item.event
    end
  end

  keep_ring()
  wake:notify()

  return {json = {queued = #items}}
end)

-- Several tasks change the queue of a channel that is not on, mark it and flush it, all at the same time, many rounds:
-- what is on the disk afterwards must be what is in memory. Each task leaves one message at the end.
--   POST /test/store/race   {tasks, rounds}: starts them
--   GET  /test/store/race   {pending, waiting: the texts of the messages in memory}
local race = {pending = 0}

mndw.http("POST", "/test/store/race", function(request)
  local store = require("store")
  local body = body_of(request)
  local rounds = body.rounds or 20

  store.queue.ntfy = {}
  race.pending = body.tasks or 4

  for task = 1, race.pending do
    mndw.spawn(function()
      local items = store.queue.ntfy

      for round = 1, rounds do
        local text = string.format("t%d r%d", task, round)

        items[#items + 1] = {text = text, at = 0}
        store.mark("queue")
        store.flush()

        if round < rounds then
          for index = #items, 1, -1 do
            if items[index].text == text then
              table.remove(items, index)

              break
            end
          end

          store.mark("queue")
          store.flush()
        end
      end

      race.pending = race.pending - 1
    end, {scope = "plugin"})
  end

  return {json = {started = race.pending}}
end)

mndw.http("GET", "/test/store/race", function()
  local store = require("store")
  local waiting = {}

  for _, item in ipairs(store.queue.ntfy) do
    waiting[#waiting + 1] = item.text
  end

  table.sort(waiting)

  return {json = {pending = race.pending, waiting = json.array(waiting)}}
end)

-- A write of the queue that is slow, while the queue changes and is written again: the slow one must not land after the
-- newer one. `start` holds the first write of the queue; `second` empties the queue and flushes again; `release` lets
-- the held write go.
--   POST /test/store/stale  {step = "start" | "second" | "release"}
--   GET  /test/store/stale  {holding}
local stale = {holding = false}
local gate = mndw.event()
local plain_write = mndw.storage.write

mndw.http("POST", "/test/store/stale", function(request)
  local store = require("store")
  local step = body_of(request).step

  if step == "start" then
    mndw.storage.write = function(name, text)
      if name == "queue.json" and not stale.holding then
        stale.holding = true
        gate:wait(30)
      end

      return plain_write(name, text)
    end

    store.queue.ntfy = {{text = "held", at = 0}}
    store.mark("queue")
    mndw.spawn(store.flush, {scope = "plugin"})
  elseif step == "second" then
    store.queue.ntfy = {}
    store.mark("queue")
    mndw.spawn(store.flush, {scope = "plugin"})
  else
    while gate:notify() do
    end
  end

  return {json = {ok = true}}
end)

mndw.http("GET", "/test/store/stale", function()
  return {json = {holding = stale.holding}}
end)

mndw.http("POST", "/test/bus/refuse", function(request)
  refusals = body_of(request).codes or {}

  return {json = {ok = true}}
end)

mndw.http("GET", "/test/bus/calls", function()
  return {json = {subscriptions = json.array(calls.subscriptions)}}
end)

mndw.http("POST", "/test/bus/reset", function()
  items = {}
  calls = {subscriptions = {}}
  ring = {}
  refusals = {}
  keep_ring()

  return {json = {ok = true}}
end)

-- Faults of the storage: `fail` = {name = {true, false, ...}} the next writes of a document in order (true fails,
-- "throw" raises an error); `hold` = {name = {n, ...}}: the n-th write of the document from now waits until it is
-- released (`release` = "name#n"). Writes and removals of a document are counted together.
local fault = {fail = {}, hold = {}, seen = {}, holding = {}}
local fault_gates = {}

local function faulty(real)
  return function(name, text)
    fault.seen[name] = (fault.seen[name] or 0) + 1

    local bad = fault.fail[name] and fault.fail[name][fault.seen[name]]

    local turn = fault.seen[name]
    local mine = name .. "#" .. turn

    for _, number in ipairs(fault.hold[name] or {}) do
      if number == turn then
        fault.holding[mine] = true
        fault_gates[mine] = mndw.event()

        while fault.holding[mine] do
          fault_gates[mine]:wait(30)
        end
      end
    end

    if bad == "throw" then
      error("the write of " .. name .. " threw")
    elseif bad then
      return nil, "limit"
    end

    return real(name, text)
  end
end

mndw.storage.write = faulty(mndw.storage.write)
mndw.storage.remove = faulty(mndw.storage.remove)

mndw.http("POST", "/test/fault", function(request)
  local body = body_of(request)

  if body.release then
    fault.holding[body.release] = nil

    if fault_gates[body.release] then
      fault_gates[body.release]:notify()
    end
  else
    fault.fail = body.fail or {}
    fault.hold = body.hold or {}
    fault.seen = {}
  end

  return {json = {ok = true}}
end)

mndw.http("GET", "/test/fault", function()
  return {json = {holding = fault.holding, seen = fault.seen}}
end)

-- A message that a task decided to queue before the settings of the channel were removed and queues while they are.
mndw.http("POST", "/test/enqueue", function(request)
  local body = body_of(request)

  require("sender").enqueue(body.channel, {text = body.text, at = mndw.time() - 60})

  return {json = {ok = true}}
end)
