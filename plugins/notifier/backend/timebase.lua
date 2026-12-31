-- When things happened, in a way the wall clock cannot spoil. A device without a battery clock starts with a wrong
-- time and gets the right one minutes later, so the clock may jump while a message waits. Seconds since boot never
-- jump. Each stamp keeps both: the wall time (`at`), the id of the boot and the seconds since that boot (`up`).
--   - Of this boot, the age comes from the uptime, whatever the clock says.
--   - Of an earlier boot, the age is the wall time as it was written: nothing can tell better then, and it is not
--     moved, so a stamp made with a right clock stays right.
-- Pure: the sender gives it the facts once, at its start, and the clocks at each call.
local M = {}

local current = {boot = nil, up0 = 0, mono0 = 0}

-- `boot` is the id of this boot and `uptime` the seconds since it, both read at `mono` (the plugin's own clock). With
-- either of them unknown every stamp is read by the wall clock alone.
function M.start(boot, uptime, mono)
  if boot ~= nil and boot ~= "" and uptime ~= nil then
    current = {boot = boot, up0 = uptime, mono0 = mono}
  else
    current = {boot = nil, up0 = 0, mono0 = mono}
  end
end

function M.boot()
  return current.boot
end

-- Seconds since this boot, at `mono`.
function M.uptime(mono)
  return current.up0 + (mono - current.mono0)
end

-- The stamp of a moment that is now.
function M.stamp(wall, mono)
  return {
    at = math.floor(wall),
    boot = current.boot,
    up = current.boot ~= nil and math.floor(M.uptime(mono)) or nil,
  }
end

local function of_this_boot(stamp)
  return current.boot ~= nil and stamp.boot == current.boot and type(stamp.up) == "number"
end

-- How many seconds ago the stamp was made.
function M.age(stamp, wall, mono)
  if of_this_boot(stamp) then
    return M.uptime(mono) - stamp.up
  end

  return wall - stamp.at
end

-- The wall time of the stamp as the clock reads now: what a page may show.
function M.wall_of(stamp, wall, mono)
  return math.floor(wall - M.age(stamp, wall, mono))
end

-- The first second of 2026. A device whose clock has not been set yet stamps its events with 1970 (or the year of the
-- firmware); such a stamp is no time once the clock is set. While the clock is unset too, stamps and clock still agree.
M.MIN_TIME = 1767225600

-- Whether `seconds`, the time of an event, is a stamp of an unset clock that is read when the clock is set.
function M.unset(seconds, wall)
  return wall >= M.MIN_TIME and seconds < M.MIN_TIME
end

return M
