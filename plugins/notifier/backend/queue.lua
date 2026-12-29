-- The waiting messages of one channel and the limits on sending them. Pure data: nothing here waits or touches the
-- disk, so the sender decides when to save.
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

-- Adds a message at the end. A full queue loses its oldest message; the number lost is returned. A message is either
-- a text, or a kind that is worded when it is sent (`restarted`). `at`, `boot` and `up` say when it was queued (see
-- timebase.lua); `up` is also, for a restart notice, how long the device had been up then.
function M.push(items, item)
  local lost = 0

  items[#items + 1] = {
    text = item.text ~= nil and cut(item.text, M.TEXT_MAX) or nil,
    at = item.at,
    kind = item.kind,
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
