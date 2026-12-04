// Copies the one-colour brand icons of @lobehub/icons-static-svg (MIT,
// https://github.com/lobehub/lobe-icons) into public/model-icons/ and writes
// index.json with the available keys. The backend picks a key per model
// (src/model_icons.py); the UI tints the SVG with the text colour. Served by
// Talos itself, so the browser never loads icons from a third party.
//
// Runs before `vite build` and `vite`. Without the package (an old
// node_modules) it writes an empty index and the UI shows its neutral icon.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(web, 'node_modules', '@lobehub', 'icons-static-svg', 'icons');
const target = join(web, 'public', 'model-icons');

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });

// Variants such as qwen-color.svg or claude-text.svg carry fixed colours or a
// wordmark; only the plain one-colour mark fits the 14 px picker icon.
const VARIANT = /-(color|text|brand|brand-color|text-cn|cn)\.svg$/;

let keys = [];
if (existsSync(source)) {
  for (const file of readdirSync(source)) {
    if (!file.endsWith('.svg') || VARIANT.test(file)) continue;
    copyFileSync(join(source, file), join(target, file));
    keys.push(file.slice(0, -4));
  }
  keys.sort();
} else {
  console.warn('copy-model-icons: @lobehub/icons-static-svg not installed, no brand icons');
}
writeFileSync(join(target, 'index.json'), JSON.stringify({ keys }));
console.log(`copy-model-icons: ${keys.length} icons`);
