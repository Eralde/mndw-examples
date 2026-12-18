import {readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, relative, resolve, sep} from 'node:path';

const packageNames = [
  '@mndw/mndwd-darwin-arm64',
  '@mndw/mndwd-darwin-x64',
  '@mndw/mndwd-linux-x64',
  '@mndw/mndwd-linux-arm64',
  '@mndw/mndwd-win32-x64',
  '@mndw/palette-core',
  '@mndw/sdk',
  '@mndw/ui',
  '@mndw/ui-svelte',
  '@mndw/ui-vue',
  '@mndw/ui-angular',
  '@mndw/cli',
];

const tarballDirectory = process.argv[2];

if (tarballDirectory === undefined) {
  throw new Error('Usage: node scripts/write-mndw-overrides.mjs <tarball-directory> [package.json]');
}

const packageJsonPath = resolve(process.argv[3] ?? 'package.json');
const resolvedTarballDirectory = resolve(tarballDirectory);
const tarballFiles = readdirSync(resolvedTarballDirectory);
const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
const pnpm = packageJson.pnpm ?? {};
const overrides = pnpm.overrides ?? {};

for (const packageName of packageNames) {
  const fileStem = `${packageName.replace(/^@/, '').replaceAll('/', '-')}-`;
  const descendantStems = packageNames
    .filter((name) => name.startsWith(`${packageName}-`))
    .map((name) => `${name.replace(/^@/, '').replaceAll('/', '-')}-`);
  const matchingFiles = tarballFiles.filter((file) => {
    return (
      file.startsWith(fileStem) &&
      file.endsWith('.tgz') &&
      !descendantStems.some((descendantStem) => file.startsWith(descendantStem))
    );
  });

  if (matchingFiles.length !== 1) {
    throw new Error(`Expected one npm tarball for ${packageName}, found ${matchingFiles.length}`);
  }

  const tarballPath = relative(dirname(packageJsonPath), resolve(resolvedTarballDirectory, matchingFiles[0]))
    .split(sep)
    .join('/');
  const filePath = tarballPath.startsWith('../') || tarballPath.startsWith('/') ? tarballPath : `./${tarballPath}`;

  overrides[packageName] = `file:${filePath}`;
}

packageJson.pnpm = {...pnpm, overrides};
writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);
