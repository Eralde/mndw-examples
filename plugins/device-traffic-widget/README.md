# device-traffic-widget

A Svelte 5 widget that charts receive and transmit speed history for one
connected device and remembers the selected device and time range.

## What it uses

- `ctx.device.rci.query(...)` with `extractData: true` for `show.device-list`,
  `show.ip.hotspot.chart`, and `show.clock.date`. Transmit, receive, and sum
  series are merged per MAC address.
- `ctx.timers.createRefreshLoop` to poll chart data every 5 seconds and device
  time every 30 seconds.
- `ctx.storage.instance` for `selected-mac` and `detail`.
- `ctx.overlay.open({kind: 'modal', mount, ...})` plus `layer.setCleanup` for
  the device picker.
- `ctx.tile.setTitle`, `createTranslator` from `@mndw/sdk/svelte`
  (its `formatSpeed` for the chart and the average line), and `getSpeedUpperLimit` from `@mndw/ui`.
- Shared `mndw-bar-chart`, `mndw-select`, `mndw-segmented`, `mndw-button`, and
  `mndw-icon` elements.

## Run it

From the repository root:

```sh
pnpm exec mndw dev plugins/device-traffic-widget --addr <router>
pnpm --filter device-traffic-widget test
```

The widget needs router RCI data. Without `--addr`, the development host uses
stub RCI responses and the chart has little to show.

## Read next

- [RCI API](https://eralde.github.io/mndw/guides/rci-api)
- [Frontend lifecycle](https://eralde.github.io/mndw/guides/frontend-lifecycle)
- [`mndw-bar-chart`](https://eralde.github.io/mndw/ui/bar-chart)
- [All examples](../../README.md)
