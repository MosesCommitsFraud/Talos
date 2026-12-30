// Puts a .br and a .gz file next to every larger text asset of the build. The
// server hands these out (core/compression.py) instead of compressing per request.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const dir = fileURLToPath(new URL('../dist/assets', import.meta.url));
const COMPRESSIBLE = /\.(js|mjs|css|json|svg|wasm|ttf)$/;
let before = 0;
let after = 0;

for (const name of readdirSync(dir)) {
  if (!COMPRESSIBLE.test(name)) continue;
  const file = join(dir, name);
  const source = readFileSync(file);
  if (source.length < 1024) continue;
  // Quality 10 takes a fraction of the time of 11 for about one percent more bytes.
  const br = brotliCompressSync(source, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 10, [constants.BROTLI_PARAM_SIZE_HINT]: source.length },
  });
  const gz = gzipSync(source, { level: 9 });
  if (br.length < source.length) writeFileSync(`${file}.br`, br);
  if (gz.length < source.length) writeFileSync(`${file}.gz`, gz);
  before += source.length;
  after += Math.min(br.length, source.length);
}

const kb = (bytes) => `${Math.round(bytes / 1024)} KB`;
console.log(`compressed assets: ${kb(before)} -> ${kb(after)} (brotli)`);
