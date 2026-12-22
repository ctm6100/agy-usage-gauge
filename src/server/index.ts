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
import { writeHostTheme } from '../core/host-theme.js';
import { HybridLiveProvider } from '../core/live-provider.js';
import { resolveQuotaSource } from '../core/quota-source.js';
import { formatQuotaSummary } from '../core/quota-summary.js';
import { UsageStore } from '../core/store.js';
import { startUsageOverlay } from './usage-overlay.js';
import { toggleFloatingGauge } from './floating-launcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://usage-gauge/app.html';

function resolveAppHtmlPath(): string {
  const envPath = process.env.USAGE_GAUGE_APP_HTML?.trim();
  if (envPath) return envPath;
  return path.resolve(__dirname, '../../app.html');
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
      title: 'Usage Gauge',
      description: 'Open Usage Gauge UI.',
      inputSchema: {},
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
    'save_config',
    {
      title: 'Save Config',
      description: 'Save Usage Gauge settings.',
      inputSchema: {
        workDays: z.array(z.number().int().min(0).max(6)).optional(),
        workStartHour: z.number().int().min(0).max(23).optional(),
        workEndHour: z.number().int().min(1).max(24).optional(),
        prorateToday: z.boolean().optional(),
        colorMode: z.enum(['remaining', 'used']).optional(),
        reservePct: z.number().min(0).max(50).optional(),
        fiveHourReservePct: z.number().min(0).max(50).optional(),
        showNanoBanana: z.boolean().optional(),
        holidays: z.array(z.string()).optional(),
        hostTheme: z
          .object({
            theme: z.enum(['dark', 'light']).optional(),
            variables: z.record(z.string()).optional(),
          })
          .optional(),
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => {
      const now = new Date();
      const { hostTheme, ...configPatch } = args;
      if (hostTheme) {
        writeHostTheme(dataDir, hostTheme);
      }
      const hasConfigPatch = Object.values(configPatch).some((value) => value !== undefined);
      if (hasConfigPatch) {
        provider.saveConfig(configPatch);
      }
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
      description: 'Get quota state.',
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
      title: 'Toggle Floating Gauge',
      description: 'Toggle floating widget.',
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
