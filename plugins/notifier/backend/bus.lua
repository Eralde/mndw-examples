-- The only file that touches the event bus of mndw (`mndw.events`). Everything else gets events through the handlers
-- given to `run`. Notifier only reads: it asks the device nothing, and it never writes to the bus.
--
-- It subscribes after the last event it settled, so what happened while the plugin was away is read first and nothing
-- is told twice. When that event is no longer in the ring of the service, the service says `resync` and then gives all
-- it holds, oldest first: all of it is newer than the cursor. A first start has no cursor and reads what comes. So a
-- restart of the device, an update of mndw and every other event are ordinary events, and the cursor decides which are
-- new.
local mndw = require("mndw")
local kinds = require("kinds")

local M = {}

-- Where the pauses after a refusal go: the first retries come soon, then every ten minutes.
local RETRY = {60, 120, 300, 600}
-- A person who approves the plugin later is waited for.
local NOT_PERMITTED_PAUSE = 600
local CLOSED_PAUSE = 60

local status = "starting"

-- What the page and the diagnostics may say: `starting`, `ok`, `no-service` (the manifest does not list the events
-- service, so `mndw.events` is `nil`), `not-permitted`, `closed`, or the code of a refusal.
function M.status()
  return status
end

-- Waits. It says `false` when the scope of the plugin has ended (the plugin is stopping): a loop that ignores that
-- never waits again and keeps the plugin from stopping.
local function pause(seconds)
  return mndw.event():wait(seconds) ~= nil
end

local function guarded(label, step, ...)
  local ok, result = pcall(step, ...)

  if not ok then
    mndw.log(string.format("bus: %s failed: %s", label, tostring(result):sub(1, 200)))
  end

  return ok, result
end

-- Reads the bus for good. `handlers`:
--   cursor()         the id of the last event that is settled, or nil
--   on_event(event)  one event; an error in it is logged and the next event is read
--   on_resync()      events may be missing
--   flush()          writes what the handlers changed; it waits, so it is called outside the guard
function M.run(handlers)
  local events = mndw.events

  -- A plugin whose manifest lists `"events": 1` always has it (an older mndw does not start such a plugin), so `nil`
  -- means that the manifest does not list it.
  if events == nil then
    status = "no-service"
    mndw.log('bus: the manifest does not list the events service ("events": 1 in hostServices); no events are read')

    return
  end

  local failures = 0

  while true do
    local sub, code = events.subscribe(kinds.TOPICS, {after = handlers.cursor()})

    if sub == nil then
      status = code == "not_permitted" and "not-permitted" or tostring(code)
      failures = failures + 1
      mndw.log("bus: could not subscribe: " .. tostring(code))

      if not pause(code == "not_permitted" and NOT_PERMITTED_PAUSE or RETRY[math.min(failures, #RETRY)]) then
        return
      end
    else
      status = "ok"
      failures = 0

      while true do
        local event, reason = sub:next()

        if event ~= nil then
          guarded("event", handlers.on_event, event)
          handlers.flush()
        elseif reason == "resync" then
          guarded("resync", handlers.on_resync)
          handlers.flush()
        elseif reason == "canceled" then
          return
        else
          status = "closed"
          mndw.log("bus: the subscription was closed")

          if not pause(CLOSED_PAUSE) then
            return
          end

          break
        end
      end
    end
  end
end

return M
