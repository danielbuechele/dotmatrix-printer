// Minimal bundler: takes tsc's ES module output (build/src/**.js), wraps each
// module in its own scope and inlines everything into a single HTML file.
// Used where Vite isn't available; `npm run dev` (Vite) works without it.
import fs from 'node:fs';
import path from 'node:path';

const root = path.dirname(new URL(import.meta.url).pathname);
const buildDir = path.join(root, 'build', 'src');
const entry = path.join(buildDir, 'main.js');

const mods = new Map(); // abs path -> { id, code, deps }
const order = [];

function modId(abs) {
  return '__m_' + path.relative(buildDir, abs).replace(/\.js$/, '').replace(/[^a-zA-Z0-9]/g, '_');
}

function resolve(from, spec) {
  let p = path.resolve(path.dirname(from), spec);
  if (!p.endsWith('.js')) p += '.js';
  return p;
}

function load(abs) {
  if (mods.has(abs)) return;
  let src = fs.readFileSync(abs, 'utf8');
  const deps = [];
  src = src.replace(/^import\s+\{([^}]*)\}\s+from\s+['"](\.[^'"]+)['"];?/gms, (_, names, spec) => {
    const dep = resolve(abs, spec);
    deps.push(dep);
    const binds = names.split(',').map(s => s.trim()).filter(Boolean)
      .map(s => s.replace(/\s+as\s+/, ': '));
    return `const { ${binds.join(', ')} } = ${modId(dep)};`;
  });
  src = src.replace(/^import\s+['"](\.[^'"]+)['"];?/gm, (_, spec) => { deps.push(resolve(abs, spec)); return ''; });
  const exportsList = [];
  src = src.replace(/^export\s+(async\s+function\*?|function\*?|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm, (_, kw, name) => {
    exportsList.push(name);
    return `${kw} ${name}`;
  });
  if (/^export\s/m.test(src)) throw new Error('Unsupported export form in ' + abs);
  mods.set(abs, { id: modId(abs), code: src, deps, exportsList });
  for (const d of deps) load(d);
}

function visit(abs, seen = new Set()) {
  if (seen.has(abs)) return;
  seen.add(abs);
  for (const d of mods.get(abs).deps) visit(d, seen);
  order.push(abs);
}

load(entry);
visit(entry);

let bundle = '(() => {\n"use strict";\n';
for (const abs of order) {
  const m = mods.get(abs);
  bundle += `// ---- ${path.relative(buildDir, abs)}\nconst ${m.id} = (() => {\n${m.code}\nreturn { ${m.exportsList.join(', ')} };\n})();\n`;
}
bundle += '})();\n';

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
console.log(`bundled ${order.length} modules -> dist/dotmatrix.html (${(inlined.length / 1024).toFixed(1)} KB)`);
