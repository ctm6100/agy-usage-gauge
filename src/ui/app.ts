import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { updateTimelineClock } from '../core/pacing';
import type {
  ColorMode,
  PoolId,
  StructuredGaugePayload,
  UsageConfig,
} from '../core/types';
import { renderContextCard } from './context-card';
import { NEON_BANANA_ICON } from './icons';
import { tickNanoBananaAgeElements } from './nano-banana-row';
import { formatFiveHourCountdown, renderDedicatedPool, renderPoolCard } from './pool-cards';

const DAY_PILLS = [
  { dow: 0, label: 'S' },
  { dow: 1, label: 'M' },
  { dow: 2, label: 'T' },
  { dow: 3, label: 'W' },
  { dow: 4, label: 'T' },
  { dow: 5, label: 'F' },
  { dow: 6, label: 'S' },
];

const REFRESH_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>`;
const SETTINGS_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>`;
const FLOATING_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><rect x="11" y="10" width="8" height="7" rx="1"/></svg>`;

let payload: StructuredGaugePayload | null = null;
let drawerOpen = false;
let contextDetailsOpen = false;
let isRefreshing = false;
let contextPollInFlight = false;
let floatingOpen = false;
let floatingNotice: string | null = null;
let appConnected = false;
let lastSyncedHostThemeKey = '';
let pendingHostContext: ReturnType<App['getHostContext']> | undefined;

const HOST_THEME_KEYS = [
  '--color-background-primary',
  '--color-background-secondary',
  '--color-background-tertiary',
  '--color-background-info',
  '--color-text-primary',
  '--color-text-secondary',
  '--color-text-info',
  '--color-border-primary',
  '--color-border-info',
  '--color-ring-primary',
  '--color-text-success',
  '--color-text-warning',
  '--color-text-danger',
  '--font-sans',
] as const;

function syncHostTheme(ctx: ReturnType<App['getHostContext']>) {
  if (!ctx) return;
  if (!appConnected) {
    pendingHostContext = ctx;
    return;
  }
  const variables: Record<string, string> = {};
  const rawVars = ctx.styles?.variables as Record<string, unknown> | undefined;
  if (rawVars && typeof rawVars === 'object') {
    for (const key of HOST_THEME_KEYS) {
      const value = rawVars[key];
      if (typeof value === 'string' && value.trim()) {
        variables[key] = value.trim();
      }
    }
  }
  const theme = ctx.theme === 'dark' || ctx.theme === 'light' ? ctx.theme : undefined;
  if (!theme && Object.keys(variables).length === 0) return;
  const snapshot = { ...(theme ? { theme } : {}), variables };
  const key = JSON.stringify(snapshot);
  if (key === lastSyncedHostThemeKey) return;
  lastSyncedHostThemeKey = key;
  void app
    .callServerTool({
      name: 'save_config',
      arguments: { hostTheme: snapshot },
    })
    .catch(() => {
      if (lastSyncedHostThemeKey === key) lastSyncedHostThemeKey = '';
    });
}

const root = document.getElementById('app') as HTMLElement;
const app = new App({ name: 'agy-usage-gauge', version: '0.4.2' });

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
  syncHostTheme(ctx);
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

function tickFiveHourTimers() {
  const nowMs = Date.now();
  let nbExpired = false;
  root.querySelectorAll<HTMLElement>('[data-five-hour-reset]').forEach((el) => {
    const text = formatFiveHourCountdown(el.dataset.fiveHourReset, nowMs);
    const label = el.querySelector('.five-hour-timer-text');
    if (text === null) {
      el.style.display = 'none';
      if (el.dataset.nbReset === '1') nbExpired = true;
    } else if (label) {
      label.textContent = text;
    }
  });
  if (tickNanoBananaAgeElements(root, nowMs)) nbExpired = true;
  if (nbExpired && payload) {
    payload = { ...payload, now: new Date(nowMs).toISOString() };
    render();
  }
}

async function init() {
  let connectError: unknown = null;
  try {
    await app.connect();
    appConnected = true;
    const initialCtx = app.getHostContext() ?? pendingHostContext;
    pendingHostContext = undefined;
    applyHostContext(initialCtx);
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

  setInterval(tickFiveHourTimers, 1_000);

  setInterval(() => {
    if (!drawerOpen && !isRefreshing && !document.hidden) {
      void pollContextState();
    }
  }, 5_000);

  setInterval(() => {
    if (!drawerOpen) {
      if (payload) render();
      if (!isRefreshing) void refreshUsageState(true);
    }
  }, 60_000);
}

async function pollContextState() {
  if (contextPollInFlight || !payload) return;
  contextPollInFlight = true;
  try {
    const res = await app.callServerTool({ name: 'get_usage_state', arguments: { refresh: false } });
    const sc = res?.structuredContent as StructuredGaugePayload | undefined;
    if (!sc) return;
    const contextChanged = 'context' in sc && sc.context?.etag !== payload.context?.etag;
    const nbChanged = 'nanoBanana' in sc && sc.nanoBanana?.etag !== payload.nanoBanana?.etag;
    const nbVisChanged = sc.config?.showNanoBanana !== undefined &&
      sc.config.showNanoBanana !== payload.config.showNanoBanana;
    if (contextChanged || nbChanged || nbVisChanged) {
      payload = {
        ...payload,
        ...(contextChanged ? { context: sc.context ?? null } : {}),
        ...(nbChanged ? { nanoBanana: sc.nanoBanana ?? null } : {}),
        ...(nbVisChanged ? { config: { ...payload.config, showNanoBanana: sc.config.showNanoBanana } } : {}),
      };
      render();
    }
  } catch {
    // Ignore transient poll errors.
  } finally {
    contextPollInFlight = false;
  }
}

async function refreshUsageState(silent = false) {
  if (isRefreshing) return;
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

function renderDrawer(p: StructuredGaugePayload): string {
  const cfg = p.config;
  const weeklyReserve = cfg.reservePct ?? 0;
  const weeklyPct = (weeklyReserve / 50) * 100;
  const fiveHourReserve = cfg.fiveHourReservePct ?? 0;
  const fiveHourPct = (fiveHourReserve / 50) * 100;
  const showNanoBanana = cfg.showNanoBanana ?? true;
  return `
    <section class="drawer reserve-drawer${drawerOpen ? ' open' : ''}" id="settings-drawer">
      <div class="reserve-row">
        <span class="reserve-label">Weekly usage reserve</span>
        <div class="reserve-control">
          <input id="cfg-reserve" class="reserve-slider" type="range" min="0" max="50" step="1" value="${weeklyReserve}" style="--pct: ${weeklyPct}%;" aria-label="Weekly usage reserve percentage" />
          <span class="reserve-value" id="cfg-reserve-val">${weeklyReserve}%</span>
        </div>
      </div>
      <div class="reserve-row">
        <span class="reserve-label">5h usage reserve</span>
        <div class="reserve-control">
          <input id="cfg-five-hour-reserve" class="reserve-slider" type="range" min="0" max="50" step="1" value="${fiveHourReserve}" style="--pct: ${fiveHourPct}%;" aria-label="5h usage reserve percentage" />
          <span class="reserve-value" id="cfg-five-hour-reserve-val">${fiveHourReserve}%</span>
        </div>
      </div>
      <div class="reserve-row nb-setting-row${showNanoBanana ? ' is-active' : ''}">
        <span class="reserve-label nb-setting-label">
          <span class="nb-setting-icon"><img src="${NEON_BANANA_ICON}" alt="" /></span>
          <span>Nano Banana status</span>
        </span>
        <button id="cfg-nano-banana" class="nb-setting-toggle${showNanoBanana ? ' is-on' : ''}" type="button" aria-pressed="${showNanoBanana}" title="${showNanoBanana ? 'Click to hide Nano Banana status' : 'Click to show Nano Banana status'}">${showNanoBanana ? 'Show' : 'Hide'}</button>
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
      </div>
      <div class="controls-right">
        <button class="icon-btn${isRefreshing ? ' spinning' : ''}" id="refresh-toggle" type="button" title="Refresh Quota" aria-label="Refresh Quota">
          ${REFRESH_SVG}
        </button>
        <button class="icon-btn${floatingOpen ? ' active' : ''}" id="floating-toggle" type="button" title="Toggle Floating Widget" aria-label="Toggle Floating Widget">
          ${FLOATING_SVG}
        </button>
        <button class="icon-btn${drawerOpen ? ' active' : ''}" id="settings-toggle" type="button" title="Weekly Reserve Setting" aria-label="Weekly Reserve Setting">
          ${SETTINGS_SVG}
        </button>
      </div>
    </div>
    ${renderDrawer(payload)}
    ${floatingNotice ? `<div class="floating-notice">${floatingNotice}</div>` : ''}

    ${renderContextCard(current.context, { detailsOpen: contextDetailsOpen })}

    <div class="cards-grid">
      ${renderPoolCard('gemini', payload.pools.gemini, timelines.gemini, colorMode, payload)}
      ${renderPoolCard('claude', payload.pools.claude, timelines.claude, colorMode, payload)}
      ${current.dedicatedPools.map((pool) => renderDedicatedPool(pool, current, colorMode)).join('')}
    </div>

    <div class="global-summary-strip">
      <span>Reserve: ${config.reservePct}%</span>
      <div class="controls-right">
        <button class="icon-btn${isRefreshing ? ' spinning' : ''}" id="refresh-toggle-bottom" type="button" title="Refresh Quota" aria-label="Refresh Quota">
          ${REFRESH_SVG}
        </button>
        <button class="icon-btn${floatingOpen ? ' active' : ''}" id="floating-toggle-bottom" type="button" title="Toggle Floating Widget" aria-label="Toggle Floating Widget">
          ${FLOATING_SVG}
        </button>
        <button class="icon-btn${drawerOpen ? ' active' : ''}" id="settings-toggle-bottom" type="button" title="Weekly Reserve Setting" aria-label="Weekly Reserve Setting">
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

  root.querySelectorAll<HTMLButtonElement>('[data-toggle-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!payload) return;
      const next: ColorMode = payload.config.colorMode === 'remaining' ? 'used' : 'remaining';
      void saveConfigPatch({ colorMode: next });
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

  const reserveSlider = root.querySelector<HTMLInputElement>('#cfg-reserve');
  const reserveVal = root.querySelector<HTMLElement>('#cfg-reserve-val');
  reserveSlider?.addEventListener('input', () => {
    const val = Number(reserveSlider.value);
    if (reserveVal) reserveVal.textContent = `${val}%`;
    reserveSlider.style.setProperty('--pct', `${(val / 50) * 100}%`);
  });
  reserveSlider?.addEventListener('change', () => {
    const value = Number(reserveSlider.value);
    if (Number.isFinite(value)) {
      void saveConfigPatch({ reservePct: value });
    }
  });

  const fiveHourReserveSlider = root.querySelector<HTMLInputElement>('#cfg-five-hour-reserve');
  const fiveHourReserveVal = root.querySelector<HTMLElement>('#cfg-five-hour-reserve-val');
  fiveHourReserveSlider?.addEventListener('input', () => {
    const val = Number(fiveHourReserveSlider.value);
    if (fiveHourReserveVal) fiveHourReserveVal.textContent = `${val}%`;
    fiveHourReserveSlider.style.setProperty('--pct', `${(val / 50) * 100}%`);
  });
  fiveHourReserveSlider?.addEventListener('change', () => {
    const value = Number(fiveHourReserveSlider.value);
    if (Number.isFinite(value)) {
      void saveConfigPatch({ fiveHourReservePct: value });
    }
  });

  root.querySelector<HTMLButtonElement>('#cfg-nano-banana')?.addEventListener('click', () => {
    if (!payload) return;
    void saveConfigPatch({ showNanoBanana: !(payload.config.showNanoBanana ?? true) });
  });

  root.querySelectorAll<HTMLDetailsElement>('.context-details').forEach((details) => {
    details.addEventListener('toggle', () => {
      contextDetailsOpen = details.open;
    });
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
