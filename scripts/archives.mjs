import {existsSync, mkdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const archiveDir = resolve(root, 'archives');
const plugins = ['ping-widget', 'device-traffic-widget', 'iperf-widget', 'smart-page', 'device-backup'];
const targets = ['aarch64', 'mips', 'mipsel'];

mkdirSync(archiveDir, {recursive: true});

for (const plugin of plugins) {
  for (const target of targets) {
    const archive = resolve(archiveDir, `${plugin}-${target}.zip`);
    const pluginDir = `plugins/${plugin}`;
    const result = spawnSync(
      'pnpm',
      ['exec', 'mndw', 'zip', pluginDir, '--target', target, '--output', archive],
      {cwd: root, stdio: 'inherit'},
    );

    if (result.error !== undefined) {
      throw result.error;
    }

    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }

    if (!existsSync(archive)) {
      throw new Error(`mndw zip did not create ${archive}`);
    }
  }
}
