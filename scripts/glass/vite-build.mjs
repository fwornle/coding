// scripts/glass/vite-build.mjs — one glass UI build, reporting what went into it.
//
// Usage: node vite-build.mjs <vite package dir> <config> <outDir> <sources.json>
//
// Runs `vite build` the way the CLI would (cwd is the build dir, the config file's
// own settings win), with one extra Rollup plugin that writes every module the
// bundle was made from to <sources.json> as absolute paths. extract.mjs turns those
// into the coding paths whose commits count for the release notes: a glass UI
// compiles shared dashboard files from outside its config dir, and swaps others
// for stand-ins, so neither the config dir nor the whole app says what ships.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [viteDir, config, outDir, sourcesOut] = process.argv.slice(2);
if (!sourcesOut) {
  process.stderr.write('usage: vite-build.mjs <vite package dir> <config> <outDir> <sources.json>\n');
  process.exit(2);
}
const pkg = JSON.parse(fs.readFileSync(path.join(viteDir, 'package.json'), 'utf8'));
const entry = pkg.exports?.['.']?.import?.default || pkg.exports?.['.']?.import || pkg.module || pkg.main;
const { build } = await import(pathToFileURL(path.join(viteDir, typeof entry === 'string' ? entry : 'dist/node/index.js')).href);

const recordSources = {
  name: 'glass-record-sources',
  generateBundle() {
    const ids = [...this.getModuleIds()]
      .map((id) => id.split('?')[0])
      .filter((id) => id && !id.startsWith('\0') && path.isAbsolute(id) && !id.split(path.sep).includes('node_modules'));
    fs.writeFileSync(sourcesOut, JSON.stringify([...new Set(ids)].sort()) + '\n');
  },
};

await build({
  configFile: path.resolve(config),
  logLevel: 'error',
  build: { outDir: path.resolve(outDir), emptyOutDir: true },
  plugins: [recordSources],
});
