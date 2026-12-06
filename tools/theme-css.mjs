// Builds extension/theme-black-blue.css: the complete token layer of the
// dsh-theme-black-blue client plugin, resolved against the DSH token sheet.
//
//   node tools/theme-css.mjs [--plugin <dir>] [--palette <file>] [--out <file>]
//
// Defaults resolve against your DSH home (`DSH_HOME`, else ~/.dsh). Re-run after
// the theme plugin or the DSH token sheet changes so the panel never drifts from
// the GUI.
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const dshHome = process.env.DSH_HOME?.trim() || resolve(homedir(), '.dsh');
const pluginDir = resolve(arg('plugin', resolve(dshHome, 'plugins/dsh-theme-black-blue')));
const palettePath = resolve(arg('palette', resolve(dshHome, 'plugins/_theme-workshop/palette.json')));
const outPath = resolve(arg('out', resolve(root, 'extension/theme-black-blue.css')));

/** Pull the literal TOKENS map out of the plugin's client bundle. */
function extractTokens(source) {
  const start = source.indexOf('const TOKENS = ');
  if (start === -1) throw new Error('TOKENS table not found in client.js');
  const open = source.indexOf('{', start);
  const close = source.indexOf('\n};', open);
  if (open === -1 || close === -1) throw new Error('TOKENS table is not a plain object literal');
  return JSON.parse(source.slice(open, close + 2));
}

async function readRequiredFile(path, labelName) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(
        `Missing ${labelName} at ${path}.\n`
        + `Pass --plugin <dir> and --palette <file>, or set DSH_HOME to a DSH profile with dsh-theme-black-blue installed.`,
      );
    }
    throw error;
  }
}

const plugin = extractTokens(await readRequiredFile(resolve(pluginDir, 'lib/client.js'), 'theme plugin client.js'));
const palette = JSON.parse(await readRequiredFile(palettePath, 'theme workshop palette.json'));

const label = (key) => key.replace(/^--/, '');

function build(mode, baseline = null) {
  const base = palette[mode] ?? {};
  const keys = new Set([...Object.keys(base), ...Object.keys(plugin)]);
  const rows = new Map();
  for (const key of keys) {
    const value = plugin[key]?.[mode] ?? base[key];
    if (typeof value === 'string' && value.trim()) {
      const trimmed = value.trim();
      // Skip dark tokens whose value already matches :root (light) so static
      // ladder values are not duplicated twice in every dark block.
      if (baseline && baseline.get(key) === trimmed) continue;
      rows.set(key, trimmed);
    }
  }
  // Statics first (the ladder), then aliases, then component-specific tokens.
  const group = (key) =>
    key.startsWith('--dsw-static-') ? 0
      : key.startsWith('--dsw-alias-') ? 1
        : key.startsWith('--dsw-specific-') ? 2
          : key.startsWith('--shiki-') ? 4 : 3;
  return [...rows.entries()].sort((a, b) => group(a[0]) - group(b[0]) || a[0].localeCompare(b[0]));
}

const lightMap = new Map(build('light'));

function block(mode, indent) {
  const pad = ' '.repeat(indent);
  const groups = new Map([
    [0, 'Gradient ladder — stop 00 is a surface, stop 1000 is ink'],
    [1, 'Alias layer'],
    [2, 'Component tokens'],
    [3, 'Elevation and masks'],
    [4, 'Code syntax (shiki)'],
  ]);
  let out = '';
  let current = -1;
  const entries = build(mode, mode === 'dark' ? lightMap : null);
  for (const [key, value] of entries) {
    const group = key.startsWith('--dsw-static-') ? 0
      : key.startsWith('--dsw-alias-') ? 1
        : key.startsWith('--dsw-specific-') ? 2
          : key.startsWith('--shiki-') ? 4 : 3;
    if (group !== current) {
      if (current !== -1) out += '\n';
      out += `${pad}/* ${groups.get(group)} */\n`;
      current = group;
    }
    out += `${pad}${key}: ${value};\n`;
  }
  return out;
}

// The source lives in the user's DSH profile, so the header names it relatively:
// committing an absolute local path would publish the author's folder layout.
const header = `/* dsh-theme-black-blue — complete token layer, generated file.
 *
 * Source: <DSH_HOME>/plugins/dsh-theme-black-blue/lib/client.js
 *         <DSH_HOME>/plugins/_theme-workshop/palette.json
 * Regenerate: node tools/theme-css.mjs
 *
 * Do not hand-edit. Light lives on :root, dark overrides it for both the
 * system preference and an explicit data-theme, so the panel keeps following
 * DSH's Appearance setting exactly like the plugin's overrideTokens() layer.
 */\n`;

const css = `${header}
:root {
  color-scheme: light;
${block('light', 2)}}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
${block('dark', 4)}  }
}

:root[data-theme="dark"] {
  color-scheme: dark;
${block('dark', 2)}}

:root[data-theme="light"] {
  color-scheme: light;
}
`;

await writeFile(outPath, css, 'utf8');
console.log(`wrote ${outPath} (${css.split('\n').length} lines, ${build('light').length} light / ${build('dark').length} dark tokens)`);

// Print the values the panel is about to map onto, for a quick sanity check.
const light = new Map(build('light'));
const dark = new Map(build('dark'));
for (const key of ['--dsw-alias-bg-base', '--dsw-specific-sidebar-fill', '--dsw-alias-bg-layer-2', '--dsw-specific-login-input', '--dsw-alias-label-primary', '--dsw-alias-label-secondary', '--dsw-alias-label-tertiary', '--dsw-alias-button-primary-fill', '--dsw-alias-label-primary-foreground', '--dsw-alias-link', '--shiki-token-keyword']) {
  console.log(`${label(key).padEnd(48)} light=${light.get(key) ?? '-'}  dark=${dark.get(key) ?? '-'}`);
}
