# mndw examples

Standalone examples for plugins that run on [mndw](https://github.com/Eralde/mndw). This repository targets the released
mndw `0.7.0` packages. Each plugin declares `@mndw/sdk`, `@mndw/ui`, and, where needed, `@mndw/cli` as `^0.7.0`.

Each mndw minor version gets a release of the plugin archives tagged `mndw-<major>.<minor>`: the current one is
`mndw-0.7`, for every mndw `0.7.x` (the first release was `mndw-0.6`). A later release for the same mndw minor adds
`-r2`, `-r3`, ...: `mndw-0.7-r2` rebuilds the
archives after an mndw patch release that fixes SDK code the plugins carry (`@mndw/sdk` is bundled into each archive,
while `@mndw/ui` and the other shared packages come from the router's mndw), or after a fix in the examples
themselves. The tag never names an mndw patch version.

The source snapshot came from [mndw commit `d67b28d2`](https://github.com/Eralde/mndw/commit/d67b28d28b696ef9fd48737682c87f1a4f0bb526).
This is a fresh copy; it does not carry mndw's repository history.

## Plugins

- [`ping-widget`](plugins/ping-widget/README.md): monitors ping statistics for configured hosts.
- [`device-traffic-widget`](plugins/device-traffic-widget/README.md): charts receive and transmit history for a device.
- [`iperf-widget`](plugins/iperf-widget/README.md): runs iperf3 speed tests through a Go service backend.
- [`smart-page`](plugins/smart-page/README.md): discovers disks and reads their S.M.A.R.T. data.

`device-backup-page` comes after the next mndw release. It uses the page leave guard API added after `0.6.1`.

## Try a plugin

Install dependencies with pnpm, validate a plugin, then start it against a router:

```sh
pnpm install
pnpm exec mndw validate plugins/ping-widget
pnpm exec mndw dev plugins/ping-widget --addr <router>
pnpm --filter ping-widget test
```

Build upload archives for all four plugins and all three router architectures with `pnpm archives`. The script writes
the twelve `*-aarch64.zip`, `*-mips.zip`, and `*-mipsel.zip` files under `archives/`.

Use Node.js 22, pnpm 10, and Go 1.26 for development and CI.
