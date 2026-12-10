import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { resolveDataDir } from '../core/data-dir.js';
import { HybridLiveProvider } from '../core/live-provider.js';
import { createSnapshotFromCountdown } from '../core/pacing.js';
import { resolveQuotaSource } from '../core/quota-source.js';
import { formatQuotaSummary } from '../core/quota-summary.js';
import { UsageStore } from '../core/store.js';
import type { PoolId, PoolSnapshot } from '../core/types.js';
import { startUsageOverlay } from './usage-overlay.js';
import { toggleFloatingGauge } from './floating-launcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://usage-gauge/app.html';

function resolveAppHtmlPath(): string {
  const envPath = process.env.USAGE_GAUGE_APP_HTML?.trim();
  if (envPath) return envPath;
  return path.resolve(__dirname, '../../app.html');
}

const poolInputSchema = z
  .object({
    weeklyLeft: z.number().min(0).max(100),
    resetDays: z.number().min(0),
    resetHours: z.number().min(0),
    fiveHourLeft: z.number().min(0).max(100),
  })
  .optional();

function manualPatch(
  inputs: Partial<Record<PoolId, z.infer<typeof poolInputSchema>>>, now: Date,
): Partial<Record<PoolId, Partial<PoolSnapshot>>> {
  const patch: Partial<Record<PoolId, Partial<PoolSnapshot>>> = {};
  for (const id of ['gemini', 'claude'] as const) {
    const pool = inputs[id];
    if (pool) patch[id] = createSnapshotFromCountdown(
      id, id === 'gemini' ? 'Gemini' : 'Claude & GPT',
      pool.weeklyLeft, pool.resetDays, pool.resetHours, pool.fiveHourLeft, now,
    );
  }
  return patch;
}

async function main(): Promise<void> {
  const source = resolveQuotaSource();
  const dataDir = resolveDataDir(process.argv.slice(2));
  const store = new UsageStore(dataDir);
  const provider = new HybridLiveProvider(store, { source });
  if (process.env.USAGE_GAUGE_VIEW_USAGE_OVERLAY === '1') {
    try {
      const stopOverlay = await startUsageOverlay(provider, path.resolve(__dirname, '../../overlay.js'));
      process.stdin.once('end', stopOverlay);
    } catch (error) {
      console.error(`[agy-usage-gauge] Cannot start View Usage overlay: ${(error as Error).message}`);
    }
  }

  const server = new McpServer({
    name: 'agy-usage-gauge',
    version: '1.0.0',
  });

  registerAppResource(
    server,
    'Usage Gauge',
    APP_URI,
    {
      description: 'Interactive Antigravity Usage Gauge UI',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const htmlPath = resolveAppHtmlPath();
      const html = fs.readFileSync(htmlPath, 'utf8');
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );

  registerAppTool(
    server,
    'open_usage_gauge',
    {
      title: 'Open Usage Gauge',
      description:
        'Open the interactive Usage Gauge UI showing Gemini and Claude & GPT weekly quota pacing, working-day budget, and 5-hour limits.',
      inputSchema: {
        focusPool: z.enum(['all', 'gemini', 'claude']).optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Usage Gauge' },
            { type: 'global', title: 'Usage Gauge' },
          ],
        },
      },
    },
    async () => {
      const supportsUi = Boolean(server.server.getClientCapabilities()?.extensions?.['io.modelcontextprotocol/ui']);
      const payload = supportsUi ? provider.getCachedPayload() : await provider.refreshFromLive();
      return {
        content: [
          {
            type: 'text',
            text: formatQuotaSummary(payload).text,
          },
        ],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'update_usage_snapshot',
    {
      title: 'Update Usage Snapshot',
      description:
        'Update Gemini and/or Claude & GPT usage quota snapshot from View Usage values (weeklyLeft %, resetDays, resetHours, fiveHourLeft %).',
      inputSchema: {
        gemini: poolInputSchema,
        claude: poolInputSchema,
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
      },
    },
    async ({ gemini, claude }) => {
      const now = new Date();
      if (gemini || claude) provider.updateSnapshot(manualPatch({ gemini, claude }, now), now);
      const payload = provider.getCachedPayload(now);
      return {
        content: [
          {
            type: 'text',
            text: formatQuotaSummary(payload).text,
          },
        ],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'save_config',
    {
      title: 'Save Usage Gauge Config',
      description: 'Persist Usage Gauge working-day, reserve, color-mode settings, and optional manual snapshots.',
      inputSchema: {
        workDays: z.array(z.number().int().min(0).max(6)).optional(),
        workStartHour: z.number().int().min(0).max(23).optional(),
        workEndHour: z.number().int().min(1).max(24).optional(),
        prorateToday: z.boolean().optional(),
        colorMode: z.enum(['remaining', 'used']).optional(),
        reservePct: z.number().min(0).max(50).optional(),
        holidays: z.array(z.string()).optional(),
        gemini: poolInputSchema,
        claude: poolInputSchema,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async ({ gemini, claude, ...configPatch }) => {
      const now = new Date();
      if (gemini || claude) provider.updateSnapshot(manualPatch({ gemini, claude }, now), now);
      provider.saveConfig(configPatch);
      const payload = provider.getCachedPayload(now);
      return {
        content: [
          {
            type: 'text',
            text: 'Configuration saved.',
          },
        ],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  registerAppTool(
    server,
    'get_usage_state',
    {
      title: 'Get Usage State',
      description: 'Return the current Usage Gauge state, pacing timelines, and history.',
      inputSchema: { refresh: z.boolean().optional() },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async ({ refresh }) => {
      const payload = refresh === false ? provider.getCachedPayload() : await provider.refreshFromLive();
      return {
        content: [
          {
            type: 'text',
            text: formatQuotaSummary(payload).text,
          },
        ],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );

  const repoRoot = path.resolve(__dirname, '../../..');

  registerAppTool(
    server,
    'toggle_floating_gauge',
    {
      title: 'Toggle Floating Usage Gauge',
      description: 'Open, close, toggle, or check status of the floating Tauri Usage Gauge widget.',
      inputSchema: {
        action: z.enum(['toggle', 'open', 'close', 'status']).optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async ({ action }) => {
      const result = await toggleFloatingGauge({
        dataDir,
        repoRoot,
        action,
      });
      return {
        content: [
          {
            type: 'text',
            text: result.message ?? (result.open ? 'Floating widget is open.' : 'Floating widget is closed.'),
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[agy-usage-gauge] Fatal error:', err);
  process.exit(1);
});
