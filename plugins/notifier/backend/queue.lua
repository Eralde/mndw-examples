-- The waiting messages of one channel and the limits on sending them. Pure data: nothing here waits or touches the
-- disk, so the sender decides when to save.
local timebase = require("timebase")

local M = {}

M.MAX_ITEMS = 50
M.MAX_AGE = 24 * 3600
-- More than this many waiting messages are sent as one summary.
M.SUMMARY_AFTER = 5
M.PER_HOUR = 20
-- Telegram allows about one message a second to one chat.
M.GAP = 1.1
M.TEXT_MAX = 1000
-- A summary holds several messages, so it may be longer than one.
M.SUMMARY_MAX = 3000
-- A server that asks for a pause shorter than this is still given this much, so a bad answer cannot make a busy loop.
M.MIN_RETRY_AFTER = 5

local RETRY_DELAYS = {30, 60, 120, 300, 600}
local MAX_RETRY_AFTER = 3600

local function cut(text, limit)
  if #text <= limit then
    return text
  end

  local stop = limit

  -- Never end in the middle of a UTF-8 character.
  while stop > 0 and text:byte(stop + 1) >= 128 and text:byte(stop + 1) < 192 do
    stop = stop - 1
  end

  return text:sub(1, stop)
end

M.cut = cut

-- Each channel has lines of its own: a line taken out of the queue of one channel stays in the queues of the others.
local function copied(lines)
  local result = {}

  for index, line in ipairs(lines) do
    result[index] = line
  end

  return result
end

-- Adds a message at the end. A full queue loses its oldest message; the number lost is returned. A message is either
-- a text, or a kind that is worded when it is sent: `restarted` (version 0.1) or `events`, the lines of some events. `at`, `boot` and `up` say when it was queued (see
-- timebase.lua); `up` is also, for a restart notice, how long the device had been up then.
function M.push(items, item)
  local lost = 0

  items[#items + 1] = {
    text = item.text ~= nil and cut(item.text, M.TEXT_MAX) or nil,
    at = item.at,
    kind = item.kind,
    lines = item.lines and copied(item.lines) or nil,
    boot = item.boot,
    up = item.up,
  }

  while #items > M.MAX_ITEMS do
    table.remove(items, 1)
    lost = lost + 1
  end

  return lost
end

-- Removes the messages that waited longer than a day; returns how many. `age_of(item)` says how long one waited.
function M.expire(items, age_of)
  local kept = 0
  local expired = 0

  for index = 1, #items do
    if age_of(items[index]) > M.MAX_AGE then
      expired = expired + 1
    else
      kept = kept + 1
      items[kept] = items[index]
    end
  end

  for index = #items, kept + 1, -1 do
    items[index] = nil
  end

  return expired
end

-- What each return ends.
local ENDS = {["wan.connected"] = "wan.disconnected"}

M.RETURNS = ENDS

-- The nearest loss that `back` ends, looking back from the place `before` in item `last`: the item and the place of
-- its line in it. With no `before` the whole of the last item is looked at.
local function find_loss(items, last, back, before)
  for index = last, 1, -1 do
    local lines = items[index].lines or {}

    for at = (index == last and before ~= nil) and before - 1 or #lines, 1, -1 do
      local line = lines[at]

      if line.subject == back.subject and line.variant == ENDS[back.variant] then
        return index, at
      end
    end
  end

  return nil
end

-- How long a break was: what the device measured, else the difference of the times of the two events. A difference
-- that is negative or more than a day comes from a clock that was set in between, and is no length.
local function length_of(loss, back, wall)
  local length = back.values and back.values.length

  if length == nil and loss.ts ~= nil and back.ts ~= nil and not timebase.unset(loss.ts, wall)
    and not timebase.unset(back.ts, wall) then
    length = back.ts - loss.ts
  end

  if length == nil or length < 0 or length > M.MAX_AGE then
    return nil
  end

  return length
end

-- A loss that still waits when its return waits too is not told: the return says how long it was. A loss that was
-- sent has left the queue, so both are told. Called when the channel is about to send, when nothing of it is on its
-- way. Returns whether something changed.
function M.join_breaks(items, wall)
  local changed = false
  local index = 1

  while index <= #items do
    local item = items[index]
    local at = 1

    while item.lines ~= nil and at <= #item.lines do
      local back = item.lines[at]
      local from, loss_at

      if ENDS[back.variant] ~= nil and not back.joined then
        from, loss_at = find_loss(items, index, back, at)
      end

      if from ~= nil then
        local loss = table.remove(items[from].lines, loss_at)
        local joined = {}

        for name, value in pairs(back) do
          joined[name] = value
        end

        joined.joined = true

        local length = length_of(loss, back, wall)

        joined.values = {interface = back.values.interface, address = back.values.address, length = length}

        if from == index then
          at = at - 1
        elseif #items[from].lines == 0 then
          table.remove(items, from)
          index = index - 1
        end

        item.lines[at] = joined
        changed = true
      end

      at = at + 1
    end

    index = index + 1
  end

  return changed
end

-- Whether a loss in this queue is ended by a return that is still in a bundle that has not closed: the channel waits
-- for that bundle, or it would tell the loss a moment before the return takes it back.
function M.holds(items, open)
  for _, back in ipairs(open) do
    if ENDS[back.variant] ~= nil and find_loss(items, #items, back) ~= nil then
      return true
    end
  end

  return false
end

function M.summarizes(items)
  return #items > M.SUMMARY_AFTER
end

-- How long a retry waits after the `fails`-th failure in a row; a server's own request to wait comes first.
function M.retry_delay(fails, retry_after)
  if retry_after ~= nil and retry_after > 0 then
    return math.max(M.MIN_RETRY_AFTER, math.min(math.ceil(retry_after), MAX_RETRY_AFTER))
  end

  return RETRY_DELAYS[math.min(fails, #RETRY_DELAYS)] or RETRY_DELAYS[#RETRY_DELAYS]
end

-- Seconds until a channel that sent at `sent` may send again: 0 when it may now. Forgets sends older than an hour.
function M.rate_wait(sent, now)
  while #sent > 0 and now - sent[1] >= 3600 do
    table.remove(sent, 1)
  end

  if #sent >= M.PER_HOUR then
    return sent[1] + 3600 - now
  end

  local last = sent[#sent]

  if last ~= nil and now - last < M.GAP then
    return M.GAP - (now - last)
  end

  return 0
end

return M
