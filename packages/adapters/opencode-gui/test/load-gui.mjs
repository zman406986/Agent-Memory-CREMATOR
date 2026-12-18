
// Loads the Psychoscript plugin's files the way the host does: each file in gui/ is CommonJS and
// `@opencode/plugin` and `@opencode/ui` come from the host, so a test hands in stand-ins for them.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const gui = fileURLToPath(new URL('../gui/', import.meta.url));

export function loadGui(entry, standins) {
  const cache = new Map();
  const load = (file) => {
    const known = cache.get(file);
    if (known !== undefined) return known.exports;
    const module = { exports: {} };
    cache.set(file, module);
    const require = (id) => {
      if (id in standins) return standins[id];
      if (!id.startsWith('.')) throw new Error(`no stand-in for ${id}`);
      return load(resolve(dirname(file), id));
    };
    new Function('require', 'module', readFileSync(file, 'utf8'))(require, module);
    return module.exports;
  };
  return load(resolve(gui, entry));
}