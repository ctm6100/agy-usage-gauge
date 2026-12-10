import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const appHtmlPath = path.join(rootDir, 'dist', 'app.html');

function parsePort() {
  const arg = process.argv.find((a) => a.startsWith('--port='));
  if (arg) {
    const n = Number(arg.slice('--port='.length));
    if (Number.isFinite(n) && n > 0) return n;
  }
  const envPort = Number(process.env.PORT);
  return Number.isFinite(envPort) && envPort > 0 ? envPort : 4173;
}

const PORT = parsePort();

const HARNESS_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AGY Usage Gauge · Preview Harness</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #0b0c0e;
      color: #e5e7eb;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 16px;
      gap: 16px;
    }
    .toolbar {
      display: flex;
      align-items: center;
      gap: 8px;
      background: #16181d;
      border: 1px solid rgba(255,255,255,0.1);
      border-radius: 9999px;
      padding: 4px;
    }
    .toolbar button {
      border: none;
      background: transparent;
      color: #9ca3af;
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      padding: 6px 14px;
      border-radius: 9999px;
      cursor: pointer;
    }
    .toolbar button.active {
      background: #272a34;
      color: #f9fafb;
    }
    .frame-shell {
      border: 1px solid rgba(255,255,255,0.12);
      border-radius: 16px;
      overflow: hidden;
      background: #131417;
      transition: width 0.2s ease;
    }
    iframe {
      display: block;
      width: 100%;
      border: none;
      min-height: 360px;
    }
  </style>
</head>
<body>
  <div class="toolbar" role="group" aria-label="Surface Mode">
    <button type="button" data-surface="global" class="active">Left Sidebar (global)</button>
    <button type="button" data-surface="aux_pane">Side Pane (aux_pane)</button>
    <button type="button" data-surface="inline">Inline in Chat</button>
  </div>

  <div class="frame-shell" id="frame-shell" style="width: 900px;">
    <iframe id="preview-frame" src="/app.html" height="540"></iframe>
  </div>

  <script>
    const SURFACES = {
      global: { width: 900, maxHeight: undefined },
      aux_pane: { width: 380, maxHeight: undefined },
      inline: { width: 680, maxHeight: 450 },
    };

    let currentSurface = 'global';

    const state = {
      config: {
        workDays: [1, 2, 3, 4, 5],
        workStartHour: 9,
        workEndHour: 18,
        reservePct: 10,
        holidays: [],
        prorateToday: true,
        colorMode: 'remaining',
      },
      timelines: {
        gemini: {
          pool: { weeklyLeft: 41, fiveHourLeft: 52 },
          segmentCount: 5,
          cycleRange: 'Mon–Fri',
          delta: 8,
          expectedRemainingPct: 33,
          expectedUsedPct: 67,
          resetDaysLeft: 2,
          resetHoursLeft: 19,
          resetText: 'Fri 18:00',
          activeDays: [
            { dow: 1, isToday: false },
            { dow: 2, isToday: false },
            { dow: 3, isToday: true },
            { dow: 4, isToday: false },
            { dow: 5, isToday: false },
          ],
        },
        claude: {
          pool: { weeklyLeft: 42, fiveHourLeft: 100 },
          segmentCount: 5,
          cycleRange: 'Mon–Fri',
          delta: -4,
          expectedRemainingPct: 46,
          expectedUsedPct: 54,
          resetDaysLeft: 3,
          resetHoursLeft: 22,
          resetText: 'Sat 18:00',
          activeDays: [
            { dow: 1, isToday: false },
            { dow: 2, isToday: false },
            { dow: 3, isToday: true },
            { dow: 4, isToday: false },
            { dow: 5, isToday: false },
          ],
        },
      },
    };

    const frame = document.getElementById('preview-frame');
    const shell = document.getElementById('frame-shell');

    function getHostContext() {
      const dims = currentSurface === 'inline'
        ? { width: SURFACES.inline.width, maxHeight: SURFACES.inline.maxHeight }
        : { width: SURFACES[currentSurface].width };
      return {
        theme: 'dark',
        styles: {
          variables: {
            '--color-background-primary': '#131417',
            '--color-background-secondary': '#1b1d22',
            '--color-background-tertiary': '#23262e',
            '--color-text-primary': '#f3f4f6',
            '--color-text-secondary': '#9ca3af',
            '--color-border-primary': 'rgba(255, 255, 255, 0.1)',
            '--color-text-success': '#34d399',
            '--color-text-warning': '#fbbf24',
          },
        },
        containerDimensions: dims,
      };
    }

    function postToFrame(msg) {
      frame.contentWindow?.postMessage(msg, '*');
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.method === 'ui/initialize') {
        postToFrame({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2026-01-26',
            hostInfo: { name: 'agy-preview-harness', version: '0.1.0' },
            hostCapabilities: { serverTools: {} },
            hostContext: getHostContext(),
          },
        });
        setTimeout(() => {
          postToFrame({
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-result',
            params: { structuredContent: state },
          });
        }, 30);
        return;
      }

      if (msg.method === 'ui/notifications/size-changed' || msg.method === 'ui/size-changed') {
        const h = msg.params?.height;
        if (typeof h === 'number' && h > 0) {
          frame.height = String(Math.ceil(h));
        }
        return;
      }

      if (msg.method === 'tools/call') {
        const name = msg.params?.name;
        const args = msg.params?.arguments || {};
        if (name === 'save_config') {
          state.config = { ...state.config, ...args };
        } else if (name === 'update_usage_snapshot') {
          if (args.gemini) {
            state.timelines.gemini.pool.weeklyLeft = Number(args.gemini.weeklyLeft ?? state.timelines.gemini.pool.weeklyLeft);
            state.timelines.gemini.pool.fiveHourLeft = Number(args.gemini.fiveHourLeft ?? state.timelines.gemini.pool.fiveHourLeft);
            state.timelines.gemini.resetDaysLeft = Number(args.gemini.resetDays ?? state.timelines.gemini.resetDaysLeft);
            state.timelines.gemini.resetHoursLeft = Number(args.gemini.resetHours ?? state.timelines.gemini.resetHoursLeft);
          }
          if (args.claude) {
            state.timelines.claude.pool.weeklyLeft = Number(args.claude.weeklyLeft ?? state.timelines.claude.pool.weeklyLeft);
            state.timelines.claude.pool.fiveHourLeft = Number(args.claude.fiveHourLeft ?? state.timelines.claude.pool.fiveHourLeft);
            state.timelines.claude.resetDaysLeft = Number(args.claude.resetDays ?? state.timelines.claude.resetDaysLeft);
            state.timelines.claude.resetHoursLeft = Number(args.claude.resetHours ?? state.timelines.claude.resetHoursLeft);
          }
        }
        postToFrame({
          jsonrpc: '2.0',
          id: msg.id,
          result: { structuredContent: state },
        });
      }
    });

    document.querySelectorAll('[data-surface]').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentSurface = btn.dataset.surface;
        document.querySelectorAll('[data-surface]').forEach((b) => b.classList.toggle('active', b === btn));
        shell.style.width = SURFACES[currentSurface].width + 'px';
        postToFrame({
          jsonrpc: '2.0',
          method: 'ui/notifications/host-context-changed',
          params: getHostContext(),
        });
      });
    });
  </script>
</body>
</html>
`;

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/app.html') {
    fs.readFile(appHtmlPath, 'utf8', (err, html) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('dist/app.html not found. Run npm run build:ui first.');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(HARNESS_HTML);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Preview server running at http://127.0.0.1:${PORT}`);
});
