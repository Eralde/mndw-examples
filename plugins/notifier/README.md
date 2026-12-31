# notifier

A page plugin that lets the device send messages to a chat. It has three channels: **Telegram**, **ntfy** and a
**webhook** (an HTTPS address that receives a JSON message). A Lua backend keeps a queue for each channel, sends the
messages one at a time and tries again when a send fails.

It tells you what happens on the device, and only what you choose: it reads the events of mndw (its event bus) and
turns the ones you picked into messages. It never asks the device anything itself. **It needs mndw 0.9 or later**:
an older mndw has no event bus and does not start a plugin that asks for it.

## What it does

- Telegram, ntfy and a webhook, each with its own settings, as three rows of one card. A channel that is not set up
  has a **Set up** button in place of the switch: it opens the row. Fill in what the channel needs and Save. Save only
  saves: the channel stays off, the switch appears, and you turn it on. A channel that is set up and off can send a
  test message. The switch works at once, without Save or Cancel, also in a folded row, and leaves what you typed in
  the fields alone. If the device refuses, the switch goes back and the row says why.
  The page shows that it waits for the device (a busy switch, buttons waiting) only when the device takes more than
  about 0.4 s; a press of Save, Cancel, Test or Find chat while the switch is asked runs once, after the answer.
- Turning a channel off keeps its waiting messages; turning it on sends them. Turning it off and on again also lifts a
  stop (a wrong token, say) and tries again at once, but does not give back the pause between two messages or the
  hourly limit.
- **Find chat** for Telegram: the page asks the bot which chats wrote to it and lets you pick one.
- A test button per channel. It sends one message with the saved settings and says in plain words what went wrong.
- An optional HTTP proxy per channel. A SOCKS proxy does not work with `wget`, and the page says so.
- Every row starts folded, and a row opens by itself only for **Set up** and for a field that a save refused. A folded
  row still shows, in one line under its name, the first of these that applies: the switch did not go through, the last
  save was refused, sending is stopped, there are unsaved changes. A badge shows only "Waiting" and "Stopped". What was
  typed stays when a row is folded. The diagnostics card is closed until you open it.
- For each channel: the last success, the last error and how many messages wait.
- A diagnostics card: the counters, the `wget` in use and the memory of the backend. It holds no message text.

## What it tells

Every kind is **off** until you turn it on, on the card "What to tell"; a switch works at once. Each message goes to
every channel that is turned on. With every kind off a channel sends nothing but its test message, and the page says so.

| Kind | What it tells | Needs |
|---|---|---|
| The device restarted | One message after the device started anew, once, however often mndw shows the event again. A restart of mndw alone, with the device still running, is not told. | Nothing. |
| The connection to the provider went down or came back | The connection of the device to the provider (the hook `wan.d`), not a check that sites open. If the connection is up but the provider has no internet, nothing is told. Every break is told, also one of 4 seconds. A break whose loss and return are still in the same message is one line, "was down for 12 s and is back". When the loss is still waiting for a channel (the network was away), that channel gets only the return, with the length: "is up … It was away for 12 min."; a channel that has the loss already gets both. | Nothing. With background access the message names the connection by the description the person gave it; without it, by its interface name (`ppp0`). |
| Extenders | Disconnected, connected, added or removed. An extender counts as disconnected after about two minutes away. | Background access and the extra features of the Wi-Fi system. |
| Little space on the device storage | Below 5 MB free on `/opt`, and when it is enough again. | Nothing. |
| A plugin stopped after repeated failures | mndw restarted the plugin several times and it failed each time. | Nothing. |
| mndw was updated | The new version. | Nothing. |
| Messages from plugins | What a plugin chose to tell you; pick the level (all, warnings and errors, errors only) and the plugins. A plugin is listed after its first message. | Nothing. |
| A new client appeared on the network | A client counts as new when mndw has not seen it for 90 days; the message can take up to 5 minutes. Clients registered on the device are not reported. Several new clients within 30 seconds go in one message. A client with a random address is told only if you turn on "Also clients with a random address", which is always shown and can be pressed only while this kind is on; the choice stays when the kind is turned off. Off by default. | Background access. |

Only the kinds "Extenders" and "A new client appeared on the network" need background access (the setting "Background device access" of mndw itself); the other kinds work without it. The plugin itself asks for no access to the device: its manifest lists only its own program (`exec:./notify.sh`) and the event topics.

Rules that hold for every kind:

- Lines that come within 30 seconds of the first one go in one message, ten lines at most, and a message stays under 3000 bytes, so a chat takes it whole; more lines go in the next message.
- A loss and its return are paired in the queue of each channel: a return takes away the nearest loss of the same connection that still waits, and says how long the break was. A break shorter than a second is told as 1 s.
- The same thing happening again to the same subject within 10 minutes is told once. A different thing in between (an
  extender that went away, came back and went away again) is not a repeat.
- A message that waited for the network ends with "(7 min ago)" once it is over 2 minutes late.
- A topic of mndw that Notifier has no text for is counted in the diagnostics and never sent.
- Where the plugin stopped reading is kept, so after a restart of the plugin it reads on from there. If mndw no longer holds that place, it gives everything it still holds, oldest first, and the plugin tells what is new: a restart of the device is told once. The first time it runs it reads only what comes and tells nothing old.
- An event more than a day old is not told. A time before 2026 is no time (a device whose clock was not set yet): such an event is told with no age (a restart: "The device X restarted.") and gives no length of a break. A return of the connection, or of the internet (`wan.internet_restored`, which is never told), lets a channel that waited for the network try at once.

The plugin asks mndw for the topics `wan`, `mws`, `storage`, `plugin`, `daemon` and `net` (`events:` in the
manifest) and nothing else. The topics `wan.internet_lost` and `wan.internet_restored` come with `wan`: they are known and never told, since the hook of the connection is the more reliable source. Settings of version 0.1 are kept: only a restart notice that was stored as on stays on.

## What it keeps and what it never shows

Secrets are the Telegram token, the ntfy topic and access token, the webhook address and its secret header. The page
sends a secret to the device and never gets it back: it shows **Set** and a **Change** button. A secret is kept in
`secrets.json` in the plugin's own storage on the device, apart from the settings.

When the address a secret goes to changes (the Telegram API address, the ntfy server, a new webhook address), or the
proxy of the channel changes, the device asks for the secrets of that channel again, so a token does not go to an
address or a proxy that was typed later. The same holds for **Find chat**.

A secret the channel can do without (the ntfy access token, the webhook secret header) has a **Remove** button beside
**Change**. Press it and then Save: the secret leaves the device with that save (the settings and secrets files and the
memory of the plugin), and Cancel takes the press back. The page sends the name of the secret to remove: an empty or a
missing value never deletes one. A secret the channel cannot work without (the Telegram token, the ntfy topic, the webhook
address) has only **Change**; to get rid of it, remove the settings of the channel.

### Removing the settings of a channel

**Remove settings** is the red button at the end of the open row of a channel that is set up, or that lacks a value but still holds a secret (an empty chat was saved). It asks first, and the
device does the rest in one request, all of it or none: the channel turns off, every field goes back to what it was
before the channel was set up, all its secrets are deleted from the device, its waiting messages are dropped, the
channel forgets a pause or a stop, and the last message that went out and the last problem are forgotten. A message that
is on its way at that moment may still arrive, but it does not come back into the queue and leaves no result behind.
Other channels are not touched. Afterwards the row is folded and shows **Set up**, as it did when the plugin was new.
If the settings cannot be written on the device, nothing changes (the sender keeps its stop and its pause meanwhile) and the row says that the settings were not removed. The requests that write settings (a save, a kind's switch, Remove settings) take turns, so two of them never undo each other; one that waits more than 5 seconds for its turn is answered "busy" and changes nothing.

Removing the settings does not make a secret useless to someone who copied it: revoke a Telegram token with @BotFather
(`/revoke`), and change the ntfy topic or access token and the webhook secret where they were made, as the plugin
cannot do that for you. The dialog says so for Telegram.

Tokens and message texts are not written to the log, to errors, to the diagnostics, or to the command line of any
process. The backend starts `notify.sh`, which hands the address, the body and the headers to `wget` in files in a
private temporary folder and removes that folder when it ends, also when it is stopped.

## The queue

- One message at a time per channel, at least 1.1 seconds apart.
- A message that could not be sent waits. The next tries come after 30 s, 1, 2, 5 and 10 minutes, then every 10
  minutes. A server that asks to wait (HTTP 429) is waited for as long as it says, but not less than 5 seconds and not
  more than an hour. An address that redirects the request (HTTP 3xx) stops the channel: the messages are kept until
  the address is corrected.
- A channel stops, with the reason on the page, when trying again cannot help: a wrong token, a chat that is not
  found, a bot that was removed from the chat, a webhook that is set on the bot. Fix the setting and save: the waiting
  messages go out.
- A message the server refuses for what it contains is dropped.
- At most 50 messages wait for a channel; when more come, the oldest are dropped. A message older than 24 hours is
  dropped. Both are counted in the diagnostics.
- More than five waiting messages go out as one summary message, so a long outage ends with one message: one line for
  each, the oldest left out first when they do not fit, with a count of those left out.
- A device without a battery clock starts with a wrong time and gets the right one a little later. A message that
  waits is therefore timed by the seconds since the plugin started, for as long as it is the same run; the time of the
  clock is used only for a message that waited over a restart of the plugin. How long ago an event happened is taken
  from the time of the event itself.
- The queue is kept on the device's storage while something waits, so a restart does not lose it.

## Needs on the device

`wget` with HTTPS support and CA certificates:

```sh
opkg install wget-ssl ca-bundle
```

The page says so when it cannot find a suitable `wget`. A SOCKS proxy is not supported by `wget`; proxy addresses
must be `http://`.

## Messages

The messages a person receives (the test, the events and the summary) are in the language set on the page,
English or Russian, not in the language of the browser. Their texts are in `i18n/en.json` and `i18n/ru.json` under
`message.` and `unit.`. The backend cannot read those files, so `scripts/sync-texts.mjs` copies them into
`backend/texts.lua`. Run it after changing one of those texts; a test fails until you do.

## Tests

```sh
pnpm --filter notifier test          # the page and the catalogs, then the two below
pnpm --filter notifier test-script   # notify.sh against fake servers on this computer
pnpm --filter notifier test-backend  # the Lua backend, with a clock the tests move
```

`test-backend` also runs the events against a stub of the event service (`test/backend/stub-events.lua`), because the
test host of mndw 0.8 has no bus. The stub follows the interface `bus.lua` uses: `subscribe` and `next`, with a ring of events like the one of mndw.

`test-backend` runs the backend in a real `mndwd`. It needs the `mndw` command and the daemon that comes with
`@mndw/cli`; set `MNDW_DAEMON_BINARY` to use another daemon. `test-script` needs `wget` (GNU) and `openssl`.
Some of its tests start the daemon with their own launcher (`test/backend/host.js`), which uses internal variables of
mndw to keep the data of a run between two starts. Those variables are not a public interface and may change: do not
copy the launcher into a plugin of yours. A plugin's own tests should use `mndw test-backend`.
To refresh the answers the page tests read (`test/wire/`), run `test-backend` with `UPDATE_GOLDEN=1` and look at the
difference.

## Build

```sh
pnpm exec mndw validate plugins/notifier
pnpm exec mndw pack plugins/notifier
```

The manifest in this folder is the one `mndw` 0.8 accepts. A build for mndw 0.9 adds to it the capability
`events:wan,mws,storage,plugin,daemon,net` and `"events": 1` in `hostServices`; without them the plugin starts but cannot read the
events (`mndw.events` is `nil`), and the diagnostics card says that the manifest does not list the service.
