# notifier

A page plugin that lets the device send messages to a chat. It has three channels: **Telegram**, **ntfy** and a
**webhook** (an HTTPS address that receives a JSON message). A Lua backend keeps a queue for each channel, sends the
messages one at a time and tries again when a send fails.

This version sends a **test message** (a button on each channel) and, if you leave the
switch on, one message after the device has restarted. Messages about what happens on the device (a port going down,
a new client) are not part of it yet.

## What it does

- Telegram, ntfy and a webhook, each with its own settings. A channel that is not set up has no switch: fill in what
  it needs and Save, and that first save turns it on. After that the switch works at once, without Save or Cancel, and
  leaves what you typed in the fields alone. If the device refuses, the switch goes back and the card says why.
  The page shows that it waits for the device (a busy switch, buttons waiting) only when the device takes more than
  about 0.4 s; a press of Save, Cancel, Test or Find chat while the switch is asked runs once, after the answer.
- Turning a channel off keeps its waiting messages; turning it on sends them. Turning it off and on again also lifts a
  stop (a wrong token, say) and tries again at once, but does not give back the pause between two messages or the
  hourly limit.
- **Find chat** for Telegram: the page asks the bot which chats wrote to it and lets you pick one.
- A test button per channel. It sends one message with the saved settings and says in plain words what went wrong.
- An optional HTTP proxy per channel. A SOCKS proxy does not work with `wget`, and the page says so.
- A channel that is not set up is one line with a **Set up** button; one that is set up is open. The diagnostics card is
  closed until you open it.
- For each channel: the last success, the last error and how many messages wait.
- A diagnostics card: the counters, the `wget` in use and the memory of the backend. It holds no message text.

## What it keeps and what it never shows

Secrets are the Telegram token, the ntfy topic and access token, the webhook address and its secret header. The page
sends a secret to the device and never gets it back: it shows **Set** and a **Change** button. A secret is kept in
`secrets.json` in the plugin's own storage on the device, apart from the settings.

When the address a secret goes to changes (the Telegram API address, the ntfy server, a new webhook address), or the
proxy of the channel changes, the device asks for the secrets of that channel again, so a token does not go to an
address or a proxy that was typed later. The same holds for **Find chat**.

To remove a secret, press **Remove** beside **Change** and then Save: it leaves the device with that save (the settings
and secrets files and the memory of the plugin), and Cancel takes the press back. A channel that is on and needs the
value cannot be saved without it (turn the channel off first, and it can). A channel that lacks a required value
after such a save is "Not set up" again. The page sends the name of the secret to remove: an empty or a
missing value never deletes one. Removing a secret does not make it useless to someone who copied it: revoke a Telegram
token with @BotFather (`/revoke`), and change the ntfy topic or access token and the webhook secret where they were
made, as the plugin cannot do that for you.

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
  waits is therefore timed by the seconds since the device booted, for as long as it is the same boot; the time of the
  clock is used only for a message that waited over a restart. A restart notice tells how long ago the device restarted
  when it is sent, not when it was written.
- The queue is kept on the device's storage while something waits, so a restart does not lose it.

## Needs on the device

`wget` with HTTPS support and CA certificates:

```sh
opkg install wget-ssl ca-bundle
```

The page says so when it cannot find a suitable `wget`. A SOCKS proxy is not supported by `wget`; proxy addresses
must be `http://`.

## Messages

The messages a person receives (the test, the restart notice and the summary) are in the language set on the page,
English or Russian, not in the language of the browser. Their texts are in `i18n/en.json` and `i18n/ru.json` under
`message.` and `unit.`. The backend cannot read those files, so `scripts/sync-texts.mjs` copies them into
`backend/texts.lua`. Run it after changing one of those texts; a test fails until you do.

## Tests

```sh
pnpm --filter notifier test          # the page and the catalogs, then the two below
pnpm --filter notifier test-script   # notify.sh against fake servers on this computer
pnpm --filter notifier test-backend  # the Lua backend, with a clock the tests move
```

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
