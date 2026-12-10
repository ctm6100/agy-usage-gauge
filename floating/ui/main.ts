import type { QuotaWindow } from '../../src/core/quota-buckets.js';
import type {
  ColorMode,
  DedicatedPoolSnapshot,
  PoolId,
  PoolSnapshot,
  PoolTimeline,
  StructuredGaugePayload,
} from '../../src/core/types.js';
import { CLAUDE_ICON, GEMINI_ICON } from '../../src/ui/icons.js';

const PILL_WIDTH = 348;
const PILL_HEIGHT = 48;
const EXPANDED_WIDTH = 360;
const AUTO_REFRESH_MS = 60_000;
const PILL_WINDOW_STORAGE_KEY = 'agy-floating-pill-window';

interface TauriWindowGlobal {
  __TAURI__?: {
    core?: {
      invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
  };
  __TAURI_INTERNALS__?: {
    invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  };
}

function getInvoke() {
  const w = window as unknown as TauriWindowGlobal;
  return w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke ?? null;
}

async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const invoke = getInvoke();
  if (!invoke) {
    throw new Error('Tauri runtime is not available');
  }
  return invoke<T>(cmd, args);
}

type PinMode = 'antigravity' | 'all';
type PillWindow = '5h' | 'weekly';

function loadSavedPillWindow(): PillWindow {
  try {
    const saved = window.localStorage.getItem(PILL_WINDOW_STORAGE_KEY);
    if (saved === '5h' || saved === 'weekly') return saved;
  } catch {
    // Ignore storage errors.
  }
  return 'weekly';
}

function savePillWindow(win: PillWindow) {
  try {
    window.localStorage.setItem(PILL_WINDOW_STORAGE_KEY, win);
  } catch {
    // Ignore storage errors.
  }
}

interface WidgetState {
  expanded: boolean;
  pinMode: PinMode;
  pillWindow: PillWindow;
  loading: boolean;
  error: string | null;
  colorMode: ColorMode | null;
  payload: StructuredGaugePayload | null;
}

const state: WidgetState = {
  expanded: false,
  pinMode: 'antigravity',
  pillWindow: loadSavedPillWindow(),
  loading: true,
  error: null,
  colorMode: null,
  payload: null,
};

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatPillPct(
  pool: PoolSnapshot | undefined,
  pillWindow: PillWindow,
  mode: ColorMode,
): string {
  const raw = pillWindow === '5h' ? pool?.fiveHourLeft : pool?.weeklyLeft;
  if (raw === null || raw === undefined) return '--%';
  const left = Math.max(0, Math.min(100, Math.round(raw)));
  const pct = mode === 'used' ? 100 - left : left;
  return `${pct}%`;
}

function renderPillBar(
  id: PoolId,
  pool: PoolSnapshot | undefined,
  timeline: PoolTimeline | null | undefined,
  pillWindow: PillWindow,
  colorMode: ColorMode,
): string {
  const isUsed = colorMode === 'used';
  const raw = pillWindow === '5h' ? pool?.fiveHourLeft : pool?.weeklyLeft;
  if (raw === null || raw === undefined) {
    return '<div class="pill-bar-track"></div>';
  }

  const left = Math.max(0, Math.min(100, Math.round(raw)));
  const pct = isUsed ? 100 - left : left;

  if (pillWindow === '5h') {
    const fills = isUsed
      ? `<div class="pill-bar-fill ${id}" style="clip-path: inset(0 0 0 ${pct}%);"></div>
         <div class="pill-bar-fill used" style="clip-path: inset(0 ${100 - pct}% 0 0);"></div>`
      : `<div class="pill-bar-fill ${id}" style="clip-path: inset(0 ${100 - pct}% 0 0 round 9999px);"></div>`;
    return `<div class="pill-bar-track">${fills}</div>`;
  }

  if (!timeline) {
    const fills = isUsed
      ? `<div class="pill-bar-fill ${id}" style="clip-path: inset(0 0 0 ${pct}%);"></div>
         <div class="pill-bar-fill used" style="clip-path: inset(0 ${100 - pct}% 0 0);"></div>`
      : `<div class="pill-bar-fill ${id}" style="clip-path: inset(0 ${100 - pct}% 0 0 round 9999px);"></div>`;
    return `<div class="pill-bar-track">${fills}</div>`;
  }

  const resetPosition = Math.max(
    0,
    Math.min(100, isUsed ? timeline.resetPositionPct : 100 - timeline.resetPositionPct),
  );
  const activeStart = isUsed ? 0 : resetPosition;
  const activeEnd = isUsed ? resetPosition : 100;
  const activeWidth = activeEnd - activeStart;
  const quotaBoundary = Math.min(activeEnd, activeStart + (activeWidth * pct) / 100);

  const fills = isUsed
    ? `<div class="pill-bar-fill ${id}" style="clip-path: inset(0 ${100 - resetPosition}% 0 ${quotaBoundary}%);"></div>
       <div class="pill-bar-fill used" style="clip-path: inset(0 ${100 - quotaBoundary}% 0 0);"></div>`
    : `<div class="pill-bar-fill ${id}" style="clip-path: inset(0 ${100 - quotaBoundary}% 0 ${resetPosition}% round 9999px);"></div>`;

  return `
    <div class="pill-bar-track">
      ${fills}
      <div class="pill-bar-reset-tick" style="left: ${resetPosition}%;"></div>
    </div>
  `;
}

function bucketStatus(
  pool: PoolSnapshot | DedicatedPoolSnapshot,
  win: QuotaWindow,
  payload: StructuredGaugePayload,
) {
  const weekly = win === 'weekly';
  const value = weekly ? pool.weeklyLeft : pool.fiveHourLeft;
  if (value === null) return { label: 'Unavailable', expired: false };
  const reset = weekly ? pool.resetAt : pool.fiveHourResetAt;
  const expired = Boolean(reset && Date.parse(reset) <= Date.parse(payload.now));
  const sharedSource =
    pool.id === 'gemini' || pool.id === 'claude' ? payload.poolSources?.[pool.id] : payload.source;
  const live =
    !expired &&
    (payload.freshBuckets?.[pool.id]?.includes(win) ??
      (!pool.bucketCapturedAt && sharedSource === 'live'));
  return { label: live ? 'Live' : 'Cached', expired };
}

function renderPoolCard(
  id: PoolId,
  pool: PoolSnapshot,
  timeline: PoolTimeline | null,
  colorMode: ColorMode,
  payload: StructuredGaugePayload,
): string {
  const isUsed = colorMode === 'used';
  const icon = id === 'gemini' ? GEMINI_ICON : CLAUDE_ICON;
  const displayName = id === 'gemini' ? 'Gemini' : 'Claude & GPT';
  const weekly = bucketStatus(pool, 'weekly', payload);
  const fiveHour = bucketStatus(pool, 'fiveHour', payload);

  if (!timeline || pool.weeklyLeft === null || weekly.expired) {
    const format = (value: number | null) =>
      value === null
        ? 'unavailable'
        : `${Math.round(isUsed ? 100 - value : value)}% ${isUsed ? 'used' : 'left'}`;
    return `
      <article class="pool-card">
        <div class="pool-header">
          <div class="pool-identity">
            <div class="avatar-ring ${id}">
              <img class="avatar-img" src="${icon}" alt="${displayName}" />
            </div>
            <div class="pool-title-col">
              <div class="pool-name">${displayName}</div>
              <div class="pool-fallback">
                <span>Weekly ${format(pool.weeklyLeft)} · ${weekly.label}${weekly.expired ? ' · Reset passed' : ' · Reset unavailable'}</span>
                <span>5h ${format(pool.fiveHourLeft)}${pool.fiveHourLeft === null ? '' : ` · ${fiveHour.label}`}</span>
              </div>
            </div>
          </div>
        </div>
      </article>
    `;
  }

  const weeklyLeft = Math.max(0, Math.min(100, Math.round(pool.weeklyLeft)));
  const weeklyPct = isUsed ? 100 - weeklyLeft : weeklyLeft;
  const fiveHourLeft = Math.max(0, Math.min(100, Math.round(pool.fiveHourLeft ?? 0)));
  const fiveHourPct = isUsed ? 100 - fiveHourLeft : fiveHourLeft;

  const deltaRounded = Math.round(timeline.delta);
  const deltaSign = deltaRounded >= 0 ? '+' : '';
  const deltaClass = deltaRounded >= 0 ? 'positive' : 'negative';

  const todayPosition = isUsed ? timeline.todayPositionPct : 100 - timeline.todayPositionPct;
  const resetPosition = Math.max(
    0,
    Math.min(100, isUsed ? timeline.resetPositionPct : 100 - timeline.resetPositionPct),
  );
  const activeStart = isUsed ? 0 : resetPosition;
  const activeEnd = isUsed ? resetPosition : 100;
  const activeWidth = activeEnd - activeStart;
  const quotaBoundary = Math.min(activeEnd, activeStart + (activeWidth * weeklyPct) / 100);
  const expectedPct = isUsed ? timeline.expectedUsedPct : timeline.expectedRemainingPct;
  const pacePct = Math.min(
    activeEnd,
    activeStart + (activeWidth * Math.max(0, Math.min(100, expectedPct))) / 100,
  );

  const fiveHourBarsHtml = isUsed
    ? `
      <div class="five-hour-fill ${id}" style="clip-path: inset(0 0 0 ${fiveHourPct}%);"></div>
      <div class="five-hour-fill used" style="clip-path: inset(0 ${100 - fiveHourPct}% 0 0);"></div>
    `
    : `<div class="five-hour-fill ${id}" style="clip-path: inset(0 ${100 - fiveHourPct}% 0 0 round 9999px);"></div>`;

  // Strictly clip weekly bar fill inside active window before reset marker
  const weeklyBarsHtml = isUsed
    ? `
      <div class="week-bar-fill ${id}" style="clip-path: inset(0 ${100 - resetPosition}% 0 ${quotaBoundary}%);"></div>
      <div class="week-bar-fill used" style="clip-path: inset(0 ${100 - quotaBoundary}% 0 0);"></div>
    `
    : `<div class="week-bar-fill ${id}" style="clip-path: inset(0 ${100 - quotaBoundary}% 0 ${resetPosition}% round 9999px);"></div>`;

  const dividersHtml = timeline.activeDays.map(() => '<div class="week-bar-seg"></div>').join('');

  return `
    <article class="pool-card">
      <div class="pool-header">
        <div class="pool-identity">
          <div class="avatar-ring ${id}">
            <img class="avatar-img" src="${icon}" alt="${displayName}" />
          </div>
          <div class="pool-title-col">
            <div class="pool-name">${displayName}</div>
            <div class="five-hour-row">
              <span class="five-hour-label">5h</span>
              ${
                pool.fiveHourLeft === null
                  ? '<span class="five-hour-pct">Unavailable</span>'
                  : `<div class="five-hour-track">${fiveHourBarsHtml}</div>
                     <span class="five-hour-pct">${fiveHourPct}%</span>`
              }
            </div>
          </div>
        </div>
        <div class="pool-weekly-stat">
          <span class="weekly-pct-num">${weeklyPct}%</span>
          <span class="weekly-pct-unit">${isUsed ? 'used' : 'left'}</span>
        </div>
      </div>

      <div class="week-bar-wrap">
        <div class="week-bar-track">
          ${weeklyBarsHtml}
        </div>
        <div class="week-bar-dividers">${dividersHtml}</div>
        <div class="pace-tick" style="left: ${pacePct}%;"></div>
        <div class="time-tick today" style="left: ${todayPosition}%;" title="Now ${escapeHtml(timeline.todayText)}"></div>
        <div class="time-tick reset" style="left: ${resetPosition}%;" title="Reset ${escapeHtml(timeline.resetText)}"></div>
      </div>

      <div class="weekly-bottom-row">
        <span class="weekly-reset-text">Resets in ${timeline.resetDaysLeft}d ${timeline.resetHoursLeft}h</span>
        <span class="today-badge ${deltaClass}">Today ${deltaSign}${deltaRounded}%</span>
      </div>
    </article>
  `;
}

function renderDedicatedPool(
  pool: DedicatedPoolSnapshot,
  payload: StructuredGaugePayload,
  colorMode: ColorMode,
): string {
  const name = pool.id === 'argon' ? 'Gemini Argon' : 'Gemini Carbon';
  const format = (value: number | null) =>
    value === null
      ? 'unavailable'
      : `${Math.round((colorMode === 'used' ? 100 - value : value) * 10) / 10}% ${colorMode === 'used' ? 'used' : 'left'}`;
  const weeklyStatus = bucketStatus(pool, 'weekly', payload);
  const fiveHourStatus = bucketStatus(pool, 'fiveHour', payload);
  const reset =
    pool.resetAt && Number.isFinite(Date.parse(pool.resetAt))
      ? ` · ${weeklyStatus.expired ? 'Reset passed' : 'Resets'} ${new Date(pool.resetAt).toLocaleString()}`
      : '';
  return `
    <div class="dedicated-row">
      <div class="dedicated-name">${name}</div>
      <div>Weekly ${format(pool.weeklyLeft)}${escapeHtml(reset)}${pool.weeklyLeft === null ? '' : ` · ${weeklyStatus.label}`}</div>
      <div>5h ${format(pool.fiveHourLeft)}${pool.fiveHourLeft === null ? '' : ` · ${fiveHourStatus.label}`}</div>
    </div>
  `;
}

const CHEVRON_UP_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10l4-4 4 4"/></svg>';
const REFRESH_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.3-3.55"/><path d="M13.5 2.5v2.75h-2.75"/></svg>';
const PIN_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5l4 4-1.7 1.7-1.1-.4-2.5 2.5.4 1.8-1.4 1.4-2.1-2.1-2.6 2.6-.7-.7 2.6-2.6-2.1-2.1 1.4-1.4 1.8.4 2.5-2.5-.4-1.1 1.7-1.7z"/></svg>';
const CLOSE_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
const GRIP_SVG =
  '<svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor"><circle cx="3" cy="3" r="1"/><circle cx="7" cy="3" r="1"/><circle cx="3" cy="7" r="1"/><circle cx="7" cy="7" r="1"/><circle cx="3" cy="11" r="1"/><circle cx="7" cy="11" r="1"/></svg>';

let lastWindowSize: { width: number; height: number } | null = null;
let refreshInFlight = false;

function requestWindowSize(width: number, height: number) {
  if (lastWindowSize && lastWindowSize.width === width && lastWindowSize.height === height) {
    return;
  }
  lastWindowSize = { width, height };
  void invokeTauri('set_widget_size', { width, height }).catch(() => {
    lastWindowSize = null;
  });
}

function syncWindowSize() {
  const shell = document.getElementById('app');
  if (!shell) return;
  if (!state.expanded) {
    requestWindowSize(PILL_WIDTH, PILL_HEIGHT);
    return;
  }
  requestAnimationFrame(() => {
    const height = Math.max(140, Math.min(760, Math.ceil(shell.getBoundingClientRect().height)));
    requestWindowSize(EXPANDED_WIDTH, height);
  });
}

function render() {
  const shell = document.getElementById('app');
  if (!shell) return;

  const colorMode: ColorMode = state.colorMode ?? state.payload?.config.colorMode ?? 'remaining';
  shell.className = `widget-shell ${state.expanded ? 'is-expanded' : 'is-pill'}`;

  const winLabel = state.pillWindow === '5h' ? '5h' : '7d';

  if (!state.expanded) {
    shell.setAttribute('data-tauri-drag-region', '');
    const geminiPool = state.payload?.pools.gemini;
    const claudePool = state.payload?.pools.claude;
    const geminiTimeline = state.payload?.timelines.gemini;
    const claudeTimeline = state.payload?.timelines.claude;
    const geminiPct = formatPillPct(geminiPool, state.pillWindow, colorMode);
    const claudePct = formatPillPct(claudePool, state.pillWindow, colorMode);

    shell.innerHTML = `
      <span class="pill-drag-grip" data-tauri-drag-region title="Drag widget">${GRIP_SVG}</span>
      <button class="pill-summary-btn" id="pill-toggle-btn" title="Expand Usage Gauge">
        <span class="pill-pool">
          <span class="pill-avatar-ring gemini">
            <img class="pill-avatar-img" src="${GEMINI_ICON}" alt="Gemini" />
          </span>
          ${renderPillBar('gemini', geminiPool, geminiTimeline, state.pillWindow, colorMode)}
          <span class="pill-pct">${geminiPct}</span>
        </span>
        <span class="pill-divider"></span>
        <span class="pill-pool">
          <span class="pill-avatar-ring claude">
            <img class="pill-avatar-img" src="${CLAUDE_ICON}" alt="Claude &amp; GPT" />
          </span>
          ${renderPillBar('claude', claudePool, claudeTimeline, state.pillWindow, colorMode)}
          <span class="pill-pct">${claudePct}</span>
        </span>
      </button>
      <div class="pill-actions">
        <button class="pill-win-btn" id="pill-window-btn" title="Pill limit: ${state.pillWindow === '5h' ? '5h' : 'Weekly'} (click to switch)">${winLabel}</button>
        <button class="icon-btn close-btn" id="close-btn" title="Close">${CLOSE_SVG}</button>
      </div>
    `;
  } else {
    shell.removeAttribute('data-tauri-drag-region');
    const sourceLabel = state.payload?.source ?? (state.loading ? 'Loading' : 'Ready');
    const dotClass = state.error
      ? 'is-error'
      : sourceLabel === 'live'
        ? 'is-live'
        : 'is-cached';
    let bodyHtml = '';

    if (state.error && !state.payload) {
      bodyHtml = `<div class="status-message is-error">${escapeHtml(state.error)}</div>`;
    } else if (!state.payload) {
      bodyHtml = `<div class="status-message">Loading quota status…</div>`;
    } else {
      const geminiCard = renderPoolCard(
        'gemini',
        state.payload.pools.gemini,
        state.payload.timelines.gemini,
        colorMode,
        state.payload,
      );
      const claudeCard = renderPoolCard(
        'claude',
        state.payload.pools.claude,
        state.payload.timelines.claude,
        colorMode,
        state.payload,
      );
      const dedicatedHtml = (state.payload.dedicatedPools ?? [])
        .map((pool) => renderDedicatedPool(pool, state.payload!, colorMode))
        .join('');
      const errorNote = state.error
        ? `<div class="status-message is-error">${escapeHtml(state.error)}</div>`
        : '';
      bodyHtml = `<div class="cards-stack">${errorNote}${geminiCard}${claudeCard}${dedicatedHtml}</div>`;
    }

    shell.innerHTML = `
      <header class="expanded-header" data-tauri-drag-region>
        <div class="header-title-wrap">
          <span class="header-grip" data-tauri-drag-region title="Drag widget">${GRIP_SVG}</span>
          <button class="icon-btn" id="collapse-btn" title="Collapse">${CHEVRON_UP_SVG}</button>
          <span class="status-dot ${dotClass}" title="${escapeHtml(sourceLabel)}"></span>
        </div>
        <div class="header-controls">
          <button class="pill-win-btn" id="pill-window-btn" title="Pill limit: ${state.pillWindow === '5h' ? '5h' : 'Weekly'} (click to switch)">${winLabel}</button>
          <div class="segmented-pill" role="group" aria-label="Color mode">
            <button class="segmented-btn${colorMode === 'remaining' ? ' active' : ''}" data-mode="remaining">Remain</button>
            <button class="segmented-btn${colorMode === 'used' ? ' active' : ''}" data-mode="used">Used</button>
          </div>
          <button class="icon-btn${state.loading ? ' spinning' : ''}" id="refresh-btn" title="Refresh">${REFRESH_SVG}</button>
          <button class="pin-mode-btn ${state.pinMode === 'antigravity' ? 'is-antigravity' : 'is-all'}" id="pin-btn" title="${
            state.pinMode === 'antigravity'
              ? 'Floating over Antigravity only — click for All apps'
              : 'Floating over all apps — click for Antigravity only'
          }">${state.pinMode === 'antigravity' ? 'Agy' : 'All'}</button>
          <button class="icon-btn close-btn" id="close-btn" title="Close">${CLOSE_SVG}</button>
        </div>
      </header>
      ${bodyHtml}
    `;
  }

  bindEvents();
  syncWindowSize();
}

function bindEvents() {
  document.getElementById('pill-toggle-btn')?.addEventListener('click', () => {
    state.expanded = true;
    render();
  });

  document.getElementById('collapse-btn')?.addEventListener('click', () => {
    state.expanded = false;
    render();
  });

  document.getElementById('pill-window-btn')?.addEventListener('click', () => {
    state.pillWindow = state.pillWindow === '5h' ? 'weekly' : '5h';
    savePillWindow(state.pillWindow);
    render();
  });

  document.getElementById('refresh-btn')?.addEventListener('click', () => {
    void refresh(true);
  });

  document.getElementById('pin-btn')?.addEventListener('click', () => {
    state.pinMode = state.pinMode === 'antigravity' ? 'all' : 'antigravity';
    void invokeTauri('set_pin_mode', { mode: state.pinMode }).catch(() => {});
    render();
  });

  document.getElementById('close-btn')?.addEventListener('click', () => {
    void invokeTauri('close_widget').catch(() => window.close());
  });

  document.querySelectorAll<HTMLButtonElement>('.segmented-btn[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as ColorMode | undefined;
      if (mode === 'remaining' || mode === 'used') {
        state.colorMode = mode;
        render();
      }
    });
  });
}

async function loadCached() {
  try {
    const payload = await invokeTauri<StructuredGaugePayload>('fetch_usage_payload', { cached: true });
    if (!state.payload) {
      state.payload = payload;
      if (state.colorMode === null) {
        state.colorMode = payload.config.colorMode;
      }
      render();
    }
  } catch {
    // Ignore cached bootstrap errors; background live refresh will report any failure.
  }
}

async function refresh(manual: boolean) {
  if (refreshInFlight) return;
  refreshInFlight = true;

  if (manual || !state.payload) {
    state.loading = true;
    render();
  }

  try {
    const payload = await invokeTauri<StructuredGaugePayload>('fetch_usage_payload', { cached: false });
    state.payload = payload;
    if (state.colorMode === null) {
      state.colorMode = payload.config.colorMode;
    }
    state.error = null;
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    refreshInFlight = false;
    state.loading = false;
    render();
  }
}

render();
void loadCached().then(() => refresh(false));
setInterval(() => {
  void refresh(false);
}, AUTO_REFRESH_MS);
