-- From an event of the bus to the lines that wait to be sent: whether the person asked for it, whether it is a repeat,
-- and which lines go in one bundle. Pure: the clocks and the counters come in through `env`, so nothing here waits or
-- touches the disk.
--
-- One event, one line. Nothing is remembered about the device: only about what was already told.
--   - Lines that come within 30 seconds of the first one go in one bundle: ten at most, and not more than 3000 bytes,
--     or the message would be too long for a chat. A bundle that would be too big is closed first (`env.flush`).
--   - The same thing happening again to the same subject within 10 minutes is told once. "The same" is the same topic
--     in a row: an extender that went away, came back and went away again is told each time, or the person would
--     think it was back when it was not.
--   - An event of more than a day ago is not told: whatever it said is no news.
--   - The cursor is the id of the last event that is settled: told, or decided not to be. It never passes an event
--     that waits in a bundle, so a restart of the plugin reads that event again.
--   - A loss and its return (of the connection) are not joined here: the queue of each channel does that,
--     when the channel is about to send (queue.join_breaks).
local kinds = require("kinds")
local timebase = require("timebase")

local M = {}

M.WINDOW = 30
M.MAX_LINES = 10
M.MAX_BYTES = 3000
M.REPEAT = 600
-- An event older than this is no news. A time stamped by a clock that has not been set is not a time either.
M.MAX_LAG = 24 * 3600
-- A clock that is a little ahead of the one of mndw is no reason to doubt the time of an event.
local SKEW = 60
local SEEN_MAX = 64
local LAST_MAX = 200

local state

function M.start(saved)
  state = {
    cursor = saved.cursor,
    pending = {},
    bytes = 0,
    opened = nil,
    last = {},
    last_size = 0,
    seen = {},
    seen_order = {},
    seen_id = saved.cursor,
  }

  -- What the cursor names was dealt with, so a service that shows it again is not believed.
  if saved.cursor ~= nil then
    state.seen[saved.cursor] = true
    state.seen_order[1] = saved.cursor
  end
end

function M.cursor()
  return state.cursor
end

function M.pending()
  return #state.pending
end

-- How much the reading remembers: the repeats that are not over and the ids that were seen.
function M.remembered()
  return {repeats = state.last_size, ids = #state.seen_order}
end

-- The lines that wait for their bundle to close.
function M.waiting()
  return state.pending
end

local function remember(id)
  if id == nil then
    return
  end

  state.seen[id] = true
  state.seen_order[#state.seen_order + 1] = id

  if #state.seen_order > SEEN_MAX then
    state.seen[table.remove(state.seen_order, 1)] = nil
  end
end

-- The event is dealt with. The cursor moves to it when nothing before it still waits.
local function settle(id)
  if id == nil then
    return
  end

  state.seen_id = id

  if #state.pending == 0 then
    state.cursor = id
  end
end

-- How long ago the event happened, or nil when its time cannot be right: it is missing, later than now, or stamped by
-- a clock that had not been set.
local function lag_of(event, wall)
  if type(event.ts) ~= "number" or timebase.unset(event.ts / 1000, wall) then
    return nil
  end

  local lag = wall - event.ts / 1000

  if lag < -SKEW then
    return nil
  elseif lag < 0 then
    return 0
  end

  return lag
end

-- Forgets the repeats that are over, so the table cannot grow without end.
local function prune(mono)
  if state.last_size < LAST_MAX then
    return
  end

  for subject, entry in pairs(state.last) do
    if mono - entry.at >= M.REPEAT then
      state.last[subject] = nil
      state.last_size = state.last_size - 1
    end
  end
end

-- About how many bytes a line takes in a message: its texts, and the longest of the texts of a plugin (only one of
-- its languages is shown), and what the words around them take.
local function size_of(entry)
  local size = 120
  local longest = 0

  for name, value in pairs(entry.values or {}) do
    if type(value) == "string" then
      if name == "text" or name == "text_en" or name == "text_ru" then
        longest = math.max(longest, #value)
      else
        size = size + #value
      end
    end
  end

  return size + longest
end

-- What one event of the bus does. `env` gives `kinds` (the settings), `mono`, `wall`, `stamp()`, `count(name)`,
-- `plugin_seen(plugin)`, `plugin_gone(id)`, `network_back()` (a return of the connection came, or of the internet, told
-- or not) and `flush()` (the bundle that waits must go now, to make room). Returns what became of the event, for the
-- tests and the log: `seen`, `old`, `silent`, `unknown`, `off`, `filtered`, `repeat` or `pending`.
local function deal(event, env)
  local id = type(event.id) == "string" and event.id or nil

  if id ~= nil and state.seen[id] then
    return "seen"
  end

  remember(id)

  local lag = lag_of(event, env.wall)

  if lag ~= nil and lag > M.MAX_LAG then
    settle(id)

    return "old"
  end

  if event.topic == "plugin.removed" and type(event.payload) == "table" and type(event.payload.name) == "string" then
    env.plugin_gone(event.payload.name)
  end

  local decision = kinds.classify(event)

  if decision.unknown then
    env.count("unknown")
    settle(id)

    return "unknown"
  elseif decision.silent then
    -- The internet is back: a channel that waits for the network tries now, though nothing is told.
    if event.topic == "wan.internet_restored" then
      env.network_back()
    end

    settle(id)

    return "silent"
  end

  if decision.variant == "wan.connected" then
    env.network_back()
  end

  if decision.plugin ~= nil then
    env.plugin_seen(decision.plugin)
  end

  local setting = env.kinds[decision.kind]

  if not setting.on then
    settle(id)

    return "off"
  elseif decision.level ~= nil and not kinds.notice_allowed(setting, decision) then
    settle(id)

    return "filtered"
  elseif decision.random and not setting.random then
    settle(id)

    return "filtered"
  end

  local subject = decision.kind .. ":" .. decision.subject
  local previous = state.last[subject]

  if previous ~= nil and previous.variant == decision.variant and env.mono - previous.at < M.REPEAT then
    env.count("repeats")
    settle(id)

    return "repeat"
  end

  prune(env.mono)

  if previous == nil then
    state.last_size = state.last_size + 1
  end

  state.last[subject] = {variant = decision.variant, at = env.mono}

  local stamp = env.stamp()
  local entry = {
    key = decision.key,
    values = decision.values,
    aged = decision.aged or nil,
    at = stamp.at,
    boot = stamp.boot,
    up = stamp.up,
    lag = lag or 0,
    subject = decision.subject,
    variant = decision.variant,
    ts = type(event.ts) == "number" and event.ts / 1000 or nil,
  }

  -- The time of this restart cannot be told, so the text does not count from it.
  if lag == nil and decision.key == "message.restarted" then
    entry.key = "message.restarted-plain"
    entry.values = {}
  end

  local size = size_of(entry)

  if #state.pending > 0 and (#state.pending >= M.MAX_LINES or state.bytes + size > M.MAX_BYTES) and env.flush ~= nil then
    env.flush()
  end

  state.pending[#state.pending + 1] = entry
  state.bytes = state.bytes + size

  if #state.pending == 1 then
    state.opened = env.mono
  end

  state.seen_id = id or state.seen_id

  return "pending"
end

-- The event is counted when it is dealt with, not before: whoever sees the count has the cursor and the waiting lines
-- as the event left them.
function M.accept(event, env)
  local outcome = deal(event, env)

  if outcome ~= "seen" then
    env.count("events")
  end

  return outcome
end

-- Seconds until the waiting lines must go, 0 when they must go now, nil when nothing waits.
function M.due(mono)
  if #state.pending == 0 then
    return nil
  elseif #state.pending >= M.MAX_LINES or state.bytes >= M.MAX_BYTES then
    return 0
  end

  return math.max(0, state.opened + M.WINDOW - mono)
end

-- The lines of a bundle that is complete, or nil; `now` takes what waits whether it is complete or not. The cursor
-- moves past everything seen so far.
function M.take(mono, now)
  if #state.pending == 0 or (not now and M.due(mono) ~= 0) then
    return nil
  end

  local lines = state.pending

  state.pending = {}
  state.bytes = 0
  state.opened = nil
  state.cursor = state.seen_id

  return lines
end

return M
