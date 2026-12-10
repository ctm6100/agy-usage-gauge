import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { updateTimelineClock } from '../core/pacing';
import type {
  ColorMode,
  PoolId,
  StructuredGaugePayload,
  UsageConfig,
} from '../core/types';
import { renderDedicatedPool, renderPoolCard } from './pool-cards';

const DAY_PILLS = [
  { dow: 1, label: 'M' },
  { dow: 2, label: 'T' },
  { dow: 3, label: 'W' },
  { dow: 4, label: 'T' },
  { dow: 5, label: 'F' },
  { dow: 6, label: 'S' },
  { dow: 0, label: 'S' },
];

const REFRESH_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>`;
const SETTINGS_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>`;
const FLOATING_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><rect x="11" y="10" width="8" height="7" rx="1"/></svg>`;

let payload: StructuredGaugePayload | null = null;
let drawerOpen = false;
let isSaving = false;
let isRefreshing = false;
let floatingOpen = false;
let floatingNotice: string | null = null;

const root = document.getElementById('app') as HTMLElement;
const app = new App({ name: 'agy-usage-gauge', version: '0.1.0' });

function applyHostContext(ctx: ReturnType<App['getHostContext']>) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  const hasMaxHeight = Boolean(
    ctx.containerDimensions && 'maxHeight' in ctx.containerDimensions && ctx.containerDimensions.maxHeight
  );
  root.classList.toggle('is-inline', hasMaxHeight);
}

// Register handlers BEFORE calling app.connect()
app.ontoolinput = () => {
  // No-op; we wait for toolresult
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent as StructuredGaugePayload | undefined;
  if (!payload && sc && sc.timelines && sc.config) {
    payload = sc;
    render();
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function init() {
  let connectError: unknown = null;
  try {
    await app.connect();
    applyHostContext(app.getHostContext());
  } catch (err) {
    connectError = err;
    console.error('Failed to connect MCP App:', err);
  }

  // Fallback: if no toolresult arrived yet, try fetching state
  if (!payload) {
    try {
      const res = await app.callServerTool({ name: 'get_usage_state', arguments: { refresh: false } });
      const sc = res?.structuredContent as StructuredGaugePayload | undefined;
      if (sc && sc.timelines && sc.config) {
        payload = sc;
        render();
      }
    } catch (err) {
      if (!connectError) connectError = err;
    }
  }

  if (!payload && connectError) {
    root.innerHTML = `<div class="loading-state">Failed to connect to Usage Gauge server.</div>`;
  }

  if (payload) void refreshUsageState(true);
  void syncFloatingStatus('status');

  setInterval(() => {
    if (!isSaving && !drawerOpen) {
      if (payload) render();
      if (!isRefreshing) void refreshUsageState(true);
    }
  }, 60_000);
}

async function refreshUsageState(silent = false) {
  if (isRefreshing || isSaving) return;
  isRefreshing = true;
  if (!silent) render();
  try {
    const res = await app.callServerTool({ name: 'get_usage_state', arguments: {} });
    const sc = res?.structuredContent as StructuredGaugePayload | undefined;
    if (sc && sc.timelines && sc.config) {
      payload = sc;
    }
  } catch (err) {
    console.error('Failed to refresh usage state:', err);
  } finally {
    isRefreshing = false;
    render();
  }
}

async function saveConfigPatch(patch: Partial<UsageConfig>) {
  if (!payload) return;
  const nextConfig: UsageConfig = { ...payload.config, ...patch };
  payload = { ...payload, config: nextConfig };
  render();
  try {
    const res = await app.callServerTool({
      name: 'save_config',
      arguments: nextConfig as unknown as Record<string, unknown>,
    });
    const sc = res?.structuredContent as StructuredGaugePayload | undefined;
    if (sc && sc.timelines && sc.config) {
      payload = sc;
      render();
    }
  } catch (err) {
    console.error('Failed to save config:', err);
  }
}

function formatHour(h: number): string {
  return `${String(h).padStart(2, '0')}:00`;
}

function renderDrawer(p: StructuredGaugePayload): string {
  const cfg = p.config;
  const snapshotFields = (prefix: string, id: PoolId) => {
    const pool = p.pools[id];
    const timeline = p.timelines[id];
    return `
      <div class="drawer-grid">
        <div class="field"><label>Weekly Left %</label><input id="${prefix}-weekly" type="number" min="0" max="100" step="any" value="${pool.weeklyLeft ?? ''}" /></div>
        <div class="field"><label>Reset Days</label><input id="${prefix}-rdays" type="number" min="0" max="7" value="${timeline?.resetDaysLeft ?? ''}" /></div>
        <div class="field"><label>Reset Hours</label><input id="${prefix}-rhours" type="number" min="0" max="23" value="${timeline?.resetHoursLeft ?? ''}" /></div>
        <div class="field"><label>5h Left %</label><input id="${prefix}-5h" type="number" min="0" max="100" step="any" value="${pool.fiveHourLeft ?? ''}" /></div>
      </div>`;
  };

  return `
    <section class="drawer${drawerOpen ? ' open' : ''}" id="settings-drawer">
      <div class="drawer-section-title">Quick Update · Gemini</div>
      ${snapshotFields('g', 'gemini')}

      <div class="drawer-section-title">Quick Update · Claude &amp; GPT</div>
      ${snapshotFields('c', 'claude')}

      <div class="drawer-section-title">Schedule &amp; Reserve</div>
      <div class="drawer-grid">
        <div class="field"><label>Work Start (0-23)</label><input id="cfg-start" type="number" min="0" max="23" value="${cfg.workStartHour}" /></div>
        <div class="field"><label>Work End (1-24)</label><input id="cfg-end" type="number" min="1" max="24" value="${cfg.workEndHour}" /></div>
        <div class="field"><label>Reserve %</label><input id="cfg-reserve" type="number" min="0" max="50" value="${cfg.reservePct}" /></div>
        <div class="field"><label>Holidays (YYYY-MM-DD, ...)</label><input id="cfg-holidays" type="text" value="${cfg.holidays.join(', ')}" /></div>
      </div>

      <div class="drawer-actions">
        <button class="btn-secondary" id="drawer-cancel" type="button">Cancel</button>
        <button class="btn-primary" id="drawer-save" type="button" ${isSaving ? 'disabled' : ''}>${isSaving ? 'Saving…' : 'Save'}</button>
      </div>
    </section>
  `;
}

function render() {
  if (!payload) {
    root.innerHTML = `<div class="loading-state">Loading usage gauge…</div>`;
    return;
  }

  payload = updateTimelineClock(payload);
  const current = payload;
  const { config, timelines } = current;
  const colorMode = config.colorMode;

  const workDayPillsHtml = DAY_PILLS.map((d) => {
    const active = config.workDays.includes(d.dow);
    return `<button class="day-pill${active ? ' active' : ''}" data-dow="${d.dow}" type="button">${d.label}</button>`;
  }).join('');

  root.innerHTML = `
    <div class="controls-bar">
      <div class="controls-left">
        <div class="segmented-pill" role="group" aria-label="Color Mode">
          <button class="segmented-btn${colorMode === 'remaining' ? ' active' : ''}" data-mode="remaining" type="button">Remain</button>
          <button class="segmented-btn${colorMode === 'used' ? ' active' : ''}" data-mode="used" type="button">Used</button>
        </div>
        <div class="workdays-group" role="group" aria-label="Work Days">
          ${workDayPillsHtml}
        </div>
        <button class="prorate-pill${config.prorateToday ? ' active' : ''}" id="prorate-toggle" type="button">
          ${config.prorateToday ? 'Pro-rate' : 'Full'}
        </button>
      </div>
      <div class="controls-right">
        <button class="icon-btn${isRefreshing ? ' spinning' : ''}" id="refresh-toggle" type="button" title="Refresh Quota" aria-label="Refresh Quota">
          ${REFRESH_SVG}
        </button>
        <button class="icon-btn${floatingOpen ? ' active' : ''}" id="floating-toggle" type="button" title="Toggle Floating Widget" aria-label="Toggle Floating Widget">
          ${FLOATING_SVG}
        </button>
        <button class="icon-btn${drawerOpen ? ' active' : ''}" id="settings-toggle" type="button" title="Update Snapshot &amp; Settings" aria-label="Update Snapshot &amp; Settings">
          ${SETTINGS_SVG}
        </button>
      </div>
    </div>
    ${floatingNotice ? `<div class="floating-notice">${floatingNotice}</div>` : ''}

    <div class="cards-grid">
      ${renderPoolCard('gemini', payload.pools.gemini, timelines.gemini, colorMode, payload)}
      ${renderPoolCard('claude', payload.pools.claude, timelines.claude, colorMode, payload)}
      ${current.dedicatedPools.map((pool) => renderDedicatedPool(pool, current, colorMode)).join('')}
    </div>

    ${renderDrawer(payload)}

    <div class="global-summary-strip">
      <span>Hours: ${formatHour(config.workStartHour)}–${formatHour(config.workEndHour)} · Reserve: ${config.reservePct}%</span>
      <div class="controls-right">
        <button class="icon-btn${isRefreshing ? ' spinning' : ''}" id="refresh-toggle-bottom" type="button" title="Refresh Quota" aria-label="Refresh Quota">
          ${REFRESH_SVG}
        </button>
        <button class="icon-btn${floatingOpen ? ' active' : ''}" id="floating-toggle-bottom" type="button" title="Toggle Floating Widget" aria-label="Toggle Floating Widget">
          ${FLOATING_SVG}
        </button>
        <button class="icon-btn${drawerOpen ? ' active' : ''}" id="settings-toggle-bottom" type="button" title="Update Snapshot &amp; Settings" aria-label="Update Snapshot &amp; Settings">
          ${SETTINGS_SVG}
        </button>
      </div>
    </div>
  `;

  bindEvents();
}

function bindEvents() {
  root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as ColorMode;
      if (payload && mode !== payload.config.colorMode) {
        void saveConfigPatch({ colorMode: mode });
      }
    });
  });

  root.querySelectorAll<HTMLButtonElement>('[data-dow]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!payload) return;
      const dow = Number(btn.dataset.dow);
      const exists = payload.config.workDays.includes(dow);
      const next = exists
        ? payload.config.workDays.filter((d) => d !== dow)
        : [...payload.config.workDays, dow].sort((a, b) => a - b);
      if (next.length === 0) return;
      void saveConfigPatch({ workDays: next });
    });
  });

  root.querySelector('#prorate-toggle')?.addEventListener('click', () => {
    if (!payload) return;
    void saveConfigPatch({ prorateToday: !payload.config.prorateToday });
  });

  const toggleDrawer = () => {
    drawerOpen = !drawerOpen;
    render();
  };
  const triggerRefresh = () => {
    void refreshUsageState(false);
  };
  root.querySelector('#refresh-toggle')?.addEventListener('click', triggerRefresh);
  root.querySelector('#refresh-toggle-bottom')?.addEventListener('click', triggerRefresh);
  const triggerFloating = () => {
    void syncFloatingStatus('toggle');
  };
  root.querySelector('#floating-toggle')?.addEventListener('click', triggerFloating);
  root.querySelector('#floating-toggle-bottom')?.addEventListener('click', triggerFloating);
  root.querySelector('#settings-toggle')?.addEventListener('click', toggleDrawer);
  root.querySelector('#settings-toggle-bottom')?.addEventListener('click', toggleDrawer);
  root.querySelector('#drawer-cancel')?.addEventListener('click', () => {
    drawerOpen = false;
    render();
  });

  root.querySelector('#drawer-save')?.addEventListener('click', async () => {
    if (!payload || isSaving) return;

    const num = (id: string, fallback: number) => {
      const el = root.querySelector<HTMLInputElement>(`#${id}`);
      const v = el ? Number(el.value) : NaN;
      return Number.isFinite(v) ? v : fallback;
    };
    const str = (id: string) => {
      const el = root.querySelector<HTMLInputElement>(`#${id}`);
      return el ? el.value : '';
    };

    const snapshot = (prefix: string) => {
      const inputs = ['weekly', 'rdays', 'rhours', '5h'].map((suffix) =>
        root.querySelector<HTMLInputElement>(`#${prefix}-${suffix}`)!);
      if (!inputs.some((input) => input.value !== input.defaultValue)) return undefined;
      if (inputs.some((input) => input.value.trim() === '' || !input.validity.valid)) {
        throw new Error('Fill in all four valid values for each changed snapshot.');
      }
      const [weeklyLeft, resetDays, resetHours, fiveHourLeft] = inputs.map((input) => Number(input.value));
      return { weeklyLeft, resetDays, resetHours, fiveHourLeft };
    };
    let gemini: ReturnType<typeof snapshot>;
    let claude: ReturnType<typeof snapshot>;
    try {
      gemini = snapshot('g');
      claude = snapshot('c');
    } catch (error) {
      window.alert((error as Error).message);
      return;
    }

    const workStartHour = num('cfg-start', payload.config.workStartHour);
    const workEndHour = num('cfg-end', payload.config.workEndHour);
    const reservePct = num('cfg-reserve', payload.config.reservePct);
    const holidays = str('cfg-holidays')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    isSaving = true;
    render();

    try {
      const res = await app.callServerTool({
        name: 'save_config',
        arguments: {
          ...payload.config,
          workStartHour,
          workEndHour,
          reservePct,
          holidays,
          ...(gemini ? { gemini } : {}),
          ...(claude ? { claude } : {}),
        },
      });

      const sc = res?.structuredContent as StructuredGaugePayload | undefined;
      if (sc && sc.timelines && sc.config) {
        payload = sc;
      }
      drawerOpen = false;
    } catch (err) {
      console.error('Failed to save drawer updates:', err);
    } finally {
      isSaving = false;
      render();
    }
  });
}

async function syncFloatingStatus(action: 'status' | 'toggle' = 'status') {
  try {
    const res = await app.callServerTool({
      name: 'toggle_floating_gauge',
      arguments: { action },
    });
    const sc = res?.structuredContent as
      | { open?: boolean; available?: boolean; message?: string }
      | undefined;
    if (sc) {
      floatingOpen = Boolean(sc.open);
      floatingNotice = sc.available === false
        ? (sc.message ?? 'Floating Tauri app is not built yet. Install Rust and run npm run build:floating.')
        : null;
      if (payload) render();
    }
  } catch {
    // Ignore when host does not support floating widget tool
  }
}

void init();
