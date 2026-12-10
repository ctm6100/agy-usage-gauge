import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function build() {
  const [templateHtml, stylesCss, bundleResult] = await Promise.all([
    fs.readFile(path.join(rootDir, 'src/ui/template.html'), 'utf8'),
    fs.readFile(path.join(rootDir, 'src/ui/styles.css'), 'utf8'),
    esbuild.build({
      entryPoints: [path.join(rootDir, 'src/ui/app.ts')],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      minify: true,
      write: false,
    }),
  ]);

  const jsCode = bundleResult.outputFiles[0].text;
  const safeCss = stylesCss.replace(/<\/style/gi, '<\\/style');
  const safeJs = jsCode.replace(/<\/script/gi, '<\\/script');
  const html = templateHtml
    .replace('<!-- INLINE_STYLE -->', () => `<style>\n${safeCss}\n</style>`)
    .replace('<!-- INLINE_SCRIPT -->', () => `<script>\n${safeJs}\n</script>`);

  if (html.includes('<!-- INLINE_STYLE -->') || html.includes('<!-- INLINE_SCRIPT -->')) {
    throw new Error('Failed to inline style or script into template.html');
  }
  // Validate inline script parses cleanly as JS
  new Function(safeJs);

  const distDir = path.join(rootDir, 'dist');
  await fs.mkdir(distDir, { recursive: true });
  const outPath = path.join(distDir, 'app.html');
  await fs.writeFile(outPath, html, 'utf8');

  const stat = await fs.stat(outPath);
  const kb = (stat.size / 1024).toFixed(1);
  console.log(`Built ${outPath} (${kb} KiB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
