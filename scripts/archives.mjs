import {existsSync, mkdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const archiveDir = resolve(root, 'archives');
const plugins = ['ping-widget', 'device-traffic-widget', 'iperf-widget', 'smart-page', 'device-backup'];
// These plugins have a backend that is compiled, so there is one archive for each target.
const targets = ['aarch64', 'mips', 'mipsel'];
// These have no compiled part (the notifier's backend is Lua and a shell script): one archive does for every device.
const plain = ['notifier'];

mkdirSync(archiveDir, {recursive: true});

const zip = (plugin, target, name) => {
  const archive = resolve(archiveDir, name);
  const args = ['exec', 'mndw', 'zip', `plugins/${plugin}`, ...(target === null ? [] : ['--target', target]), '--output', archive];
  const result = spawnSync('pnpm', args, {cwd: root, stdio: 'inherit'});

  if (result.error !== undefined) {
    throw result.error;
  }

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }

  if (!existsSync(archive)) {
    throw new Error(`mndw zip did not create ${archive}`);
  }
};

for (const plugin of plugins) {
  for (const target of targets) {
    zip(plugin, target, `${plugin}-${target}.zip`);
  }
}

for (const plugin of plain) {
  zip(plugin, null, `${plugin}.zip`);
}
