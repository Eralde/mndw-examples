# mndw examples

Standalone examples for plugins that run on [mndw](https://github.com/Eralde/mndw). This repository targets the released
mndw `0.8.0` packages. Each plugin declares `@mndw/sdk`, `@mndw/ui`, and, where needed, `@mndw/cli` as `^0.8.0`.

Each mndw minor version gets a release of the plugin archives tagged `mndw-<major>.<minor>`: the first release was
`mndw-0.6`. For `0.7.x` the first was `mndw-0.7` and the last one is `mndw-0.7-r2`; for `0.8.x` the first was
`mndw-0.8` and the current one is `mndw-0.8-r2`. A later release for the same mndw minor adds `-r2`, `-r3`, ...: it
rebuilds the archives after an mndw patch release that fixes SDK code the plugins carry (`@mndw/sdk` is bundled into
each archive, while `@mndw/ui` and the other shared packages come from the device's mndw), after a fix in the examples
themselves (`mndw-0.8-r2` fixes `smart-page`), or when the examples gain a plugin (`mndw-0.7-r2` added
`device-backup`). The tag never names an mndw patch version.

These plugins use the 0.8 APIs (`context.tile.setTitle`, the host page frame, `<mndw-spinner>` and
`<mndw-empty-state>`), so they need mndw 0.8 or newer on the device. The `mndw-0.7` and `mndw-0.7-r2` archives stay
the ones for mndw 0.7.

The source snapshot came from [mndw commit `d67b28d2`](https://github.com/Eralde/mndw/commit/d67b28d28b696ef9fd48737682c87f1a4f0bb526);
`device-backup` came later, from [mndw commit `5eb2de6d`](https://github.com/Eralde/mndw/commit/5eb2de6ddb2be44c121cd27397e726e34c2dc953).
This is a fresh copy; it does not carry mndw's repository history.

## Plugins

- [`ping-widget`](plugins/ping-widget/README.md): monitors ping statistics for configured hosts.
- [`device-traffic-widget`](plugins/device-traffic-widget/README.md): charts receive and transmit history for a device.
- [`iperf-widget`](plugins/iperf-widget/README.md): runs iperf3 speed tests through a Go service backend.
- [`smart-page`](plugins/smart-page/README.md): discovers disks and reads their S.M.A.R.T. data.
- [`device-backup`](plugins/device-backup/README.md): saves the device's full backup to a disk on a schedule, sends
  copies to WebDAV or S3, and shows the backup and cloud copy status on a dashboard tile, with the cloud copy status
  in the tile header slot.
- [`notifier`](plugins/notifier/README.md): sends messages from the device to Telegram, ntfy or a webhook, keeps what
  could not be sent and tries again. It has no events yet: it sends a test message and a notice that the device
  restarted.

`device-backup` was `device-backup-page` in the mndw repository. The new name is a new plugin on a device: the data of
`device-backup-page` (its folder under `plugin-data/` on the device, its settings and cloud keys, and the browser
storage) does not carry over. Set the backup up again in `device-backup`, then remove `device-backup-page`.

## Try a plugin

Install dependencies with pnpm, validate a plugin, then start it against a router:

```sh
pnpm install
pnpm exec mndw validate plugins/ping-widget
pnpm exec mndw dev plugins/ping-widget --addr <router>
pnpm --filter ping-widget test
```

Build upload archives with `pnpm archives`. The script writes the fifteen `*-aarch64.zip`, `*-mips.zip`, and
`*-mipsel.zip` files of the five plugins with a compiled backend, and one `notifier.zip` for the plugin whose backend
is a script, under `archives/`.

Use Node.js 22, pnpm 10, and Go 1.26 for development and CI.
