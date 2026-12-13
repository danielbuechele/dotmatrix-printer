// Single-file build: bundles src/main.ts (and the library in lib/) with
// esbuild, then inlines it into index.html. `npm run dev` (Vite) works without it.
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';

const root = path.dirname(new URL(import.meta.url).pathname);

const result = await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main.ts')],
  bundle: true,
  format: 'iife',
  target: 'es2022',
  write: false,
  legalComments: 'none',
});
const bundle = result.outputFiles[0].text;

const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const tag = /<script type="module" src="\.\/src\/main\.ts"><\/script>/;
if (!tag.test(html)) throw new Error('entry script tag not found in index.html');
const inlined = html.replace(tag, () => `<script>\n${bundle.replace(/<\/script/g, '<\\/script')}</script>`);

const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });
fs.writeFileSync(path.join(dist, 'dotmatrix.html'), inlined);

// Artifact flavour: page content only (the host adds doctype/html/head/body).
const head = inlined.match(/<head>([\s\S]*?)<\/head>/)[1]
  // social-preview tags only make sense on the published site
  .replace(/<!-- social previews[^>]*-->\s*/i, '')
  .replace(/<meta (property="og:|name="twitter:)[^>]*>\s*/gi, '')
  .replace(/<meta charset[^>]*>\s*/i, '')
  .replace(/<meta name="viewport"[^>]*>\s*/i, '');
const body = inlined.match(/<body>([\s\S]*?)<\/body>/)[1];
fs.writeFileSync(path.join(dist, 'artifact.html'), head.trim() + '\n' + body.trim() + '\n');
console.log(`bundled -> dist/dotmatrix.html (${(inlined.length / 1024).toFixed(1)} KB)`);
