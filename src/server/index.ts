import fs from 'node:fs';
import os from 'node:os';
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
import { HybridLiveProvider } from '../core/live-provider.js';
import { createSnapshotFromCountdown } from '../core/pacing.js';
import { UsageStore } from '../core/store.js';
import type { PoolId, PoolSnapshot, StructuredGaugePayload } from '../core/types.js';
import { startUsageOverlay } from './usage-overlay.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://usage-gauge/app.html';

function resolveDataDir(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data_dir=')) {
      const value = arg.slice('--data_dir='.length).trim();
      if (value) return value;
    } else if (arg === '--data_dir' && i + 1 < argv.length) {
      const value = argv[i + 1].trim();
      if (value) return value;
    }
  }
  const envDir = process.env.USAGE_GAUGE_DATA_DIR?.trim();
  if (envDir) return envDir;
  const pluginData = process.env.PLUGIN_DATA?.trim();
  if (pluginData) return pluginData;
  return path.join(os.homedir(), '.gemini/antigravity/plugin_data/agy-usage-gauge');
}

function resolveAppHtmlPath(): string {
  const envPath = process.env.USAGE_GAUGE_APP_HTML?.trim();
  if (envPath) return envPath;
  return path.resolve(__dirname, '../../app.html');
}

function formatPayloadSummary(payload: StructuredGaugePayload): string {
  const summaries = (['gemini', 'claude'] as const).map((id) => {
    const pool = payload.pools[id];
    const timeline = payload.timelines[id];
    const status = payload.poolSources?.[id] ?? (pool.capturedAt ? 'cached' : 'unavailable');
    const weekly = pool.weeklyLeft === null ? 'unavailable' : `${pool.weeklyLeft}%`;
    const fiveHour = pool.fiveHourLeft === null ? 'unavailable' : `${pool.fiveHourLeft}%`;
    return `${pool.name} (${status}): ${weekly} weekly left, ${fiveHour} 5h left${timeline ? `, resets ${timeline.resetText}, safe/workday ${timeline.safePerWorkDay.toFixed(1)}%` : ''}`;
  });
  for (const pool of payload.dedicatedPools) {
    summaries.push(`${pool.name} (${payload.source === 'live' ? 'live' : 'cached'}): ${pool.weeklyLeft === null ? 'unavailable' : `${pool.weeklyLeft}%`} weekly left, ${pool.fiveHourLeft === null ? 'unavailable' : `${pool.fiveHourLeft}%`} 5h left`);
  }
  return summaries.join('\n');
}

const poolInputSchema = z
  .object({
    weeklyLeft: z.number().min(0).max(100),
    resetDays: z.number().min(0),
    resetHours: z.number().min(0),
    fiveHourLeft: z.number().min(0).max(100),
  })
  .optional();

async function main(): Promise<void> {
  const dataDir = resolveDataDir(process.argv.slice(2));
  const store = new UsageStore(dataDir);
  const provider = new HybridLiveProvider(store);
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
            text: formatPayloadSummary(payload),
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
      if (gemini || claude) {
        const patch: Partial<Record<PoolId, Partial<PoolSnapshot>>> = {};
        if (gemini) {
          patch.gemini = createSnapshotFromCountdown(
            'gemini',
            'Gemini',
            gemini.weeklyLeft,
            gemini.resetDays,
            gemini.resetHours,
            gemini.fiveHourLeft,
            now,
          );
        }
        if (claude) {
          patch.claude = createSnapshotFromCountdown(
            'claude',
            'Claude & GPT',
            claude.weeklyLeft,
            claude.resetDays,
            claude.resetHours,
            claude.fiveHourLeft,
            now,
          );
        }
        provider.updateSnapshot(patch);
      }
      provider.saveConfig(configPatch);
      const payload = provider.getPayload(now);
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
            text: formatPayloadSummary(payload),
          },
        ],
        structuredContent: payload as unknown as Record<string, unknown>,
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
