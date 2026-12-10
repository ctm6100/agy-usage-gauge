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

  const overlayCss = stylesCss.replace(':root', ':host') + `
    :host { position: fixed; z-index: 2147483647; display: block; width: min(360px, calc(100vw - 16px)); color: var(--fg); font: 12px/1.35 var(--app-font-sans); }
    .overlay-container { max-height: var(--overlay-max-height, calc(100vh - 16px)); overflow: auto; padding: 8px; border: 1px solid var(--border); border-radius: 14px; background: var(--bg); box-shadow: 0 12px 40px #0008; }
    .overlay-heading { display: flex; justify-content: space-between; align-items: center; padding: 0 2px 5px; font-weight: 700; }
    .overlay-close { border: 0; background: transparent; color: var(--fg); cursor: pointer; font-size: 20px; }
    .overlay-content { display: flex; flex-direction: column; gap: 6px; }
    .pool-card { padding: 9px; gap: 6px; border-radius: 14px; }
    .avatar-ring { width: 28px; height: 28px; }
    .weekly-pct-num { font-size: 20px; }
    .weekly-inner-card { padding: 8px; gap: 5px; border-radius: 10px; }
    .tl-top-track, .tl-bottom-track { height: 20px; }
    .tl-top-track { margin-bottom: -2px; }
    .tl-bottom-track { margin-top: -1px; }
    .tl-pill { font-size: 9px; padding: 1px 6px; }
    .sync-time { display: none; }
  `;
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src/ui/overlay.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    minify: true,
    outfile: path.join(distDir, 'overlay.js'),
    define: { __GAUGE_OVERLAY_CSS__: JSON.stringify(overlayCss) },
  });

  const stat = await fs.stat(outPath);
  const kb = (stat.size / 1024).toFixed(1);
  console.log(`Built ${outPath} (${kb} KiB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
