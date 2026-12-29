// Writes backend/texts.lua from the catalogs. The messages a person receives are made by the Lua backend, which
// cannot read i18n/*.json, so their texts (the keys that start with `message.` or `unit.`) are copied into a Lua
// module. The catalogs stay the only place to edit them: run this after a change, and the test fails until you do.
//   node scripts/sync-texts.mjs          writes backend/texts.lua
//   node scripts/sync-texts.mjs --check  exits 1 when the file is not what the catalogs say
import {readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BACKEND_PREFIXES = ['message.', 'unit.'];

export const textsOf = (locale) => {
  const catalog = JSON.parse(readFileSync(path.join(root, 'i18n', `${locale}.json`), 'utf8'));

  return Object.fromEntries(
    Object.entries(catalog).filter(([key]) => BACKEND_PREFIXES.some((prefix) => key.startsWith(prefix))),
  );
};

export const luaModule = () => {
  const texts = {en: textsOf('en'), ru: textsOf('ru')};

  return [
    '-- Made by scripts/sync-texts.mjs from i18n/en.json and i18n/ru.json: change the catalogs, not this file.',
    'local mndw = require("mndw")',
    '',
    `return mndw.json.decode([==[${JSON.stringify(texts)}]==])`,
    '',
  ].join('\n');
};

const target = path.join(root, 'backend', 'texts.lua');

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const current = readFileSync(target, 'utf8');

    if (current !== luaModule()) {
      console.error('backend/texts.lua is out of date: run node scripts/sync-texts.mjs');
      process.exit(1);
    }
  } else {
    writeFileSync(target, luaModule());
  }
}
