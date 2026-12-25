import type { QuotaWindow } from '../../src/core/quota-buckets.js';
import type {
  ColorMode,
  DedicatedPoolSnapshot,
  HostThemeSnapshot,
  PoolId,
  PoolSnapshot,
  PoolTimeline,
  StructuredGaugePayload,
  UsageConfig,
} from '../../src/core/types.js';
import { renderContextCard } from '../../src/ui/context-card.js';
import { CLAUDE_ICON, GEMINI_ICON, NEON_BANANA_ICON } from '../../src/ui/icons.js';
import { renderNanoBananaFooter, renderNanoBananaPillDot, tickNanoBananaAgeElements } from '../../src/ui/nano-banana-row.js';

const PILL_WIDTH = 348;
const PILL_HEIGHT = 48;
const PILL_COLLAPSE_DELAY_MS = 750;
const PILL_EXPAND_DELAY_MS = 300;
const EXPANDED_WIDTH = 368;
const AUTO_REFRESH_MS = 60_000;
const CONTEXT_POLL_MS = 5_000;
const PILL_WINDOW_STORAGE_KEY = 'agy-floating-pill-window';
const DAY_PILLS = [
  { dow: 0, label: 'S' },
  { dow: 1, label: 'M' },
  { dow: 2, label: 'T' },
  { dow: 3, label: 'W' },
  { dow: 4, label: 'T' },
  { dow: 5, label: 'F' },
  { dow: 6, label: 'S' },
];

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
  pillCompact: boolean;
  pinMode: PinMode;
  pillWindow: PillWindow;
  settingsOpen: boolean;
  contextDetailsOpen: boolean;
  loading: boolean;
  error: string | null;
  colorMode: ColorMode | null;
  payload: StructuredGaugePayload | null;
}

const state: WidgetState = {
  expanded: false,
  pillCompact: false,
  pinMode: 'antigravity',
  pillWindow: loadSavedPillWindow(),
  settingsOpen: false,
  contextDetailsOpen: false,
  loading: true,
  error: null,
  colorMode: null,
  payload: null,
};

let pillHovered = false;
let pillCollapseTimer: number | null = null;
let pillExpandTimer: number | null = null;

function clearPillHoverTimers() {
  if (pillCollapseTimer !== null) {
    window.clearTimeout(pillCollapseTimer);
    pillCollapseTimer = null;
  }
  if (pillExpandTimer !== null) {
    window.clearTimeout(pillExpandTimer);
    pillExpandTimer = null;
  }
}

function applyPillCompactClass(compact: boolean) {
  state.pillCompact = compact;
  const shell = document.getElementById('app');
  if (shell && !state.expanded) {
    shell.classList.toggle('is-pill-compact', compact);
  }
}

function schedulePillCollapse() {
  clearPillHoverTimers();
  if (!state.expanded && !pillHovered && !state.pillCompact) {
    pillCollapseTimer = window.setTimeout(() => {
      pillCollapseTimer = null;
      if (!state.expanded && !pillHovered) {
        applyPillCompactClass(true);
      }
    }, PILL_COLLAPSE_DELAY_MS);
  }
}

function schedulePillExpand() {
  clearPillHoverTimers();
  if (!state.expanded && pillHovered && state.pillCompact) {
    pillExpandTimer = window.setTimeout(() => {
      pillExpandTimer = null;
      if (!state.expanded && pillHovered) {
        applyPillCompactClass(false);
      }
    }, PILL_EXPAND_DELAY_MS);
  }
}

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
  const colorClass = left < 10 ? `${id} is-critical` : id;

  if (pillWindow === '5h') {
    const fills = isUsed
      ? `<div class="pill-bar-fill ${colorClass}" style="clip-path: inset(0 0 0 ${pct}%);"></div>
         <div class="pill-bar-fill used" style="clip-path: inset(0 ${100 - pct}% 0 0);"></div>`
      : `<div class="pill-bar-fill ${colorClass}" style="clip-path: inset(0 ${100 - pct}% 0 0 round 9999px);"></div>`;
    return `<div class="pill-bar-track">${fills}</div>`;
  }

  if (!timeline) {
    const fills = isUsed
      ? `<div class="pill-bar-fill ${colorClass}" style="clip-path: inset(0 0 0 ${pct}%);"></div>
         <div class="pill-bar-fill used" style="clip-path: inset(0 ${100 - pct}% 0 0);"></div>`
      : `<div class="pill-bar-fill ${colorClass}" style="clip-path: inset(0 ${100 - pct}% 0 0 round 9999px);"></div>`;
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
    ? `<div class="pill-bar-fill ${colorClass}" style="clip-path: inset(0 ${100 - resetPosition}% 0 ${quotaBoundary}%);"></div>
       <div class="pill-bar-fill used" style="clip-path: inset(0 ${100 - quotaBoundary}% 0 0);"></div>`
    : `<div class="pill-bar-fill ${colorClass}" style="clip-path: inset(0 ${100 - quotaBoundary}% 0 ${resetPosition}% round 9999px);"></div>`;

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

const CLOCK_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/></svg>';

function formatFiveHourCountdown(resetAt: string | undefined, nowMs = Date.now()): string | null {
  if (!resetAt) return null;
  const targetMs = Date.parse(resetAt);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return null;
  const totalSec = Math.floor((targetMs - nowMs) / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function tickFiveHourTimers() {
  const nowMs = Date.now();
  let nbExpired = false;
  document.querySelectorAll<HTMLElement>('[data-five-hour-reset]').forEach((el) => {
    const text = formatFiveHourCountdown(el.dataset.fiveHourReset, nowMs);
    const label = el.querySelector('.five-hour-timer-text');
    if (text === null) {
      el.style.display = 'none';
      if (el.dataset.nbReset === '1') nbExpired = true;
    } else if (label) {
      label.textContent = text;
    }
  });
  if (tickNanoBananaAgeElements(document, nowMs)) nbExpired = true;
  if (nbExpired && state.payload) {
    state.payload = { ...state.payload, now: new Date(nowMs).toISOString() };
    render();
  }
}

function renderFiveHourTimer(resetAt: string | undefined): string {
  const countdown = formatFiveHourCountdown(resetAt);
  if (!countdown || !resetAt) {
    return `<span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`;
  }
  return `<span class="five-hour-timer" data-five-hour-reset="${escapeHtml(resetAt)}" title="5h limit resets in ${countdown}">${CLOCK_SVG}<span class="five-hour-timer-text">${countdown}</span></span>`;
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

  const hasTimeline = Boolean(timeline && pool.weeklyLeft !== null && !weekly.expired);
  const hasWeeklyPct = pool.weeklyLeft !== null && !weekly.expired;
  const weeklyLeft =
    pool.weeklyLeft === null ? 0 : Math.max(0, Math.min(100, Math.round(pool.weeklyLeft)));
  const weeklyPct = isUsed ? 100 - weeklyLeft : weeklyLeft;
  const weeklyCritical = hasWeeklyPct && weeklyLeft < 10;
  const fiveHourLeft = Math.max(0, Math.min(100, Math.round(pool.fiveHourLeft ?? 0)));
  const fiveHourPct = isUsed ? 100 - fiveHourLeft : fiveHourLeft;
  const fiveHourExhausted = (hasWeeklyPct && weeklyLeft === 0) || pool.fiveHourLeft === 0;
  const fiveHourCritical = !fiveHourExhausted && pool.fiveHourLeft !== null && fiveHourLeft < 10;

  const fiveHourColorClass = fiveHourCritical ? `${id} is-critical` : id;
  const reservePct = Math.max(0, Math.min(50, payload.config?.reservePct ?? 0));
  const fiveHourReservePct = Math.max(0, Math.min(50, payload.config?.fiveHourReservePct ?? 0));
  let fiveHourBarsHtml: string;
  if (isUsed) {
    const reserveBoundary = Math.max(0, 100 - fiveHourReservePct);
    const usableEnd = Math.max(fiveHourPct, reserveBoundary);
    const reserveHtml = fiveHourReservePct > 0
      ? `<div class="five-hour-reserve${fiveHourPct > reserveBoundary ? ' is-breached' : ''}" style="clip-path: inset(0 0 0 ${reserveBoundary}%);" title="5h usage reserve: ${fiveHourReservePct}%"></div>
         <div class="five-hour-reserve-tick" style="left: ${reserveBoundary}%;"></div>`
      : '';
    fiveHourBarsHtml = `
      <div class="five-hour-fill ${fiveHourColorClass}" style="clip-path: inset(0 ${100 - usableEnd}% 0 ${fiveHourPct}%);"></div>
      <div class="five-hour-fill used" style="clip-path: inset(0 ${100 - fiveHourPct}% 0 0);"></div>
      ${reserveHtml}
    `;
  } else {
    const usableLeft = Math.max(0, fiveHourLeft - fiveHourReservePct);
    const reserveHtml = fiveHourReservePct > 0 && fiveHourLeft > 0
      ? `<div class="five-hour-reserve${fiveHourLeft <= fiveHourReservePct ? ' is-breached' : ''}" style="clip-path: inset(0 ${100 - fiveHourLeft}% 0 ${usableLeft}%);" title="5h usage reserve: ${fiveHourReservePct}%"></div>
         ${usableLeft > 0 && usableLeft < fiveHourLeft ? `<div class="five-hour-reserve-tick" style="left: ${usableLeft}%;"></div>` : ''}`
      : '';
    fiveHourBarsHtml = `
      <div class="five-hour-fill ${fiveHourColorClass}" style="clip-path: inset(0 ${100 - usableLeft}% 0 0 round 9999px);"></div>
      ${reserveHtml}
    `;
  }

  const weeklyColorClass = weeklyCritical ? `${id} is-critical` : id;

  let weeklySectionHtml: string;
  if (hasTimeline && timeline) {
    const deltaRounded = Math.round(timeline.delta);
    const deltaSign = deltaRounded >= 0 ? '+' : '';
    const deltaClass = deltaRounded >= 0 ? 'positive' : 'negative';

    const todayPosition = Math.max(0, Math.min(100, timeline.todayPositionPct));
    const resetPosition = Math.max(0, Math.min(100, timeline.resetPositionPct));
    const usedFraction = (100 - weeklyLeft) / 100;
    const usedBoundary = Math.min(resetPosition, resetPosition * usedFraction);
    const dayCount = Math.max(1, timeline.activeDays.length);
    const todayIdx = timeline.activeDays.findIndex((d) => d.isToday);
    const paceBoundary =
      todayIdx >= 0
        ? ((todayIdx + 1) / dayCount) * 100
        : (timeline.activeDays.filter((d) => d.isPast).length / dayCount) * 100;
    const pacePct = Math.min(resetPosition, Math.max(0, paceBoundary));

    const reserveBoundary = Math.max(0, resetPosition * ((100 - reservePct) / 100));
    const usableEnd = Math.max(usedBoundary, reserveBoundary);
    const weeklyReserveHtml = reservePct > 0
      ? `<div class="week-bar-reserve${usedBoundary > reserveBoundary ? ' is-breached' : ''}" style="clip-path: inset(0 ${100 - resetPosition}% 0 ${reserveBoundary}%);" title="Weekly usage reserve: ${reservePct}%"></div>`
      : '';
    const weeklyReserveTickHtml = reservePct > 0
      ? `<div class="reserve-tick" style="left: ${reserveBoundary}%;" title="Weekly reserve (${reservePct}%)"></div>`
      : '';

    // Strictly clip weekly bar fill inside active window before reset marker
    const weeklyBarsHtml = isUsed
      ? `
        <div class="week-bar-fill ${weeklyColorClass}" style="clip-path: inset(0 ${100 - usableEnd}% 0 ${usedBoundary}%);"></div>
        <div class="week-bar-fill used" style="clip-path: inset(0 ${100 - usedBoundary}% 0 0);"></div>
        ${weeklyReserveHtml}
      `
      : `
        <div class="week-bar-fill ${weeklyColorClass}" style="clip-path: inset(0 ${100 - usableEnd}% 0 ${usedBoundary}% round 9999px);"></div>
        ${weeklyReserveHtml}
      `;

    const dividersHtml = timeline.activeDays.map(() => '<div class="week-bar-seg"></div>').join('');

    weeklySectionHtml = `
      <div class="week-bar-wrap">
        <div class="week-bar-track">
          ${weeklyBarsHtml}
        </div>
        <div class="week-bar-dividers">${dividersHtml}</div>
        <div class="pace-tick" style="left: ${pacePct}%;"></div>
        ${weeklyReserveTickHtml}
        <div class="time-tick today" style="left: ${todayPosition}%;" title="Now ${escapeHtml(timeline.todayText)}"></div>
        <div class="time-tick reset" style="left: ${resetPosition}%;" title="Reset ${escapeHtml(timeline.resetText)}"></div>
      </div>

      <div class="weekly-bottom-row">
        <span class="weekly-reset-text">Resets in ${timeline.resetDaysLeft}d ${timeline.resetHoursLeft}h</span>
        <span class="today-badge ${deltaClass}">Today ${deltaSign}${deltaRounded}%</span>
      </div>
    `;
  } else if (hasWeeklyPct) {
    const usedBoundary = 100 - weeklyLeft;
    const reserveBoundary = Math.max(0, 100 - reservePct);
    const usableEnd = Math.max(usedBoundary, reserveBoundary);
    const weeklyReserveHtml = reservePct > 0
      ? `<div class="week-bar-reserve${usedBoundary > reserveBoundary ? ' is-breached' : ''}" style="clip-path: inset(0 0 0 ${reserveBoundary}%);" title="Weekly usage reserve: ${reservePct}%"></div>`
      : '';
    const weeklyReserveTickHtml = reservePct > 0
      ? `<div class="reserve-tick" style="left: ${reserveBoundary}%;" title="Weekly reserve (${reservePct}%)"></div>`
      : '';
    const weeklyBarsHtml = isUsed
      ? `
        <div class="week-bar-fill ${weeklyColorClass}" style="clip-path: inset(0 ${100 - usableEnd}% 0 ${usedBoundary}%);"></div>
        <div class="week-bar-fill used" style="clip-path: inset(0 ${weeklyLeft}% 0 0);"></div>
        ${weeklyReserveHtml}
      `
      : `
        <div class="week-bar-fill ${weeklyColorClass}" style="clip-path: inset(0 ${100 - usableEnd}% 0 ${usedBoundary}% round 9999px);"></div>
        ${weeklyReserveHtml}
      `;
    const statusText = weeklyLeft >= 100 ? 'Ready · starts on first use' : 'Reset time unavailable';
    const badgeClass = weeklyLeft >= 100 ? 'positive' : 'negative';
    const badgeText = weeklyLeft >= 100 ? 'Full' : weekly.label;

    weeklySectionHtml = `
      <div class="week-bar-wrap">
        <div class="week-bar-track">
          ${weeklyBarsHtml}
        </div>
      </div>

      <div class="weekly-bottom-row">
        <span class="weekly-reset-text">${statusText}</span>
        <span class="today-badge ${badgeClass}">${badgeText}</span>
      </div>
    `;
  } else {
    const statusText = weekly.expired ? 'Reset passed · Refresh to sync' : 'Weekly quota unavailable';
    weeklySectionHtml = `
      <div class="week-bar-wrap">
        <div class="week-bar-track"></div>
      </div>

      <div class="weekly-bottom-row">
        <span class="weekly-reset-text">${statusText}</span>
        <span class="today-badge negative">${weekly.label}</span>
      </div>
    `;
  }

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
                  ? `<span class="five-hour-pct">Unavailable</span><span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`
                  : fiveHourExhausted
                    ? `<div class="five-hour-track is-exhausted"></div>
                       <span class="five-hour-pct is-muted">—</span>
                       <span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`
                    : `<div class="five-hour-track">${fiveHourBarsHtml}</div>
                       <span class="five-hour-pct${fiveHourCritical ? ' is-critical' : ''}">${fiveHourPct}%</span>
                       ${renderFiveHourTimer(fiveHourLeft >= 100 ? undefined : pool.fiveHourResetAt)}`
              }
            </div>
          </div>
        </div>
        <button type="button" class="pool-weekly-stat" data-toggle-mode title="Click to toggle Remain / Used" aria-label="Click to toggle Remain / Used">
          <span class="weekly-pct-num${weeklyCritical ? ' is-critical' : ''}">${pool.weeklyLeft === null ? '—' : `${weeklyPct}%`}</span>
          <span class="weekly-pct-unit">${pool.weeklyLeft === null ? 'n/a' : (isUsed ? 'used' : 'left')}</span>
        </button>
      </div>

      ${weeklySectionHtml}
      ${id === 'gemini' && payload.config?.showNanoBanana !== false ? renderNanoBananaFooter(payload.nanoBanana, Date.parse(payload.now) || Date.now(), { showCalls: false }) : ''}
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
const GEAR_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
const PIN_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5l4 4-1.7 1.7-1.1-.4-2.5 2.5.4 1.8-1.4 1.4-2.1-2.1-2.6 2.6-.7-.7 2.6-2.6-2.1-2.1 1.4-1.4 1.8.4 2.5-2.5-.4-1.1 1.7-1.7z"/></svg>';
const CLOSE_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
const GRIP_SVG =
  '<svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor"><circle cx="3" cy="3" r="1"/><circle cx="7" cy="3" r="1"/><circle cx="3" cy="7" r="1"/><circle cx="7" cy="7" r="1"/><circle cx="3" cy="11" r="1"/><circle cx="7" cy="11" r="1"/></svg>';

let lastWindowSize: { width: number; height: number; expanded: boolean } | null = null;
let refreshInFlight = false;
let contextPollInFlight = false;

function requestWindowSize(width: number, height: number, expanded: boolean) {
  if (
    lastWindowSize &&
    lastWindowSize.width === width &&
    lastWindowSize.height === height &&
    lastWindowSize.expanded === expanded
  ) {
    return;
  }
  lastWindowSize = { width, height, expanded };
  void invokeTauri('set_widget_size', { width, height, expanded }).catch(() => {
    lastWindowSize = null;
  });
}

function syncWindowSize() {
  const shell = document.getElementById('app');
  if (!shell) return;
  if (!state.expanded) {
    requestWindowSize(PILL_WIDTH, PILL_HEIGHT, false);
    return;
  }
  requestAnimationFrame(() => {
    const height = Math.max(140, Math.min(900, Math.ceil(shell.getBoundingClientRect().height)));
    requestWindowSize(EXPANDED_WIDTH, height, true);
  });
}

function render() {
  const shell = document.getElementById('app');
  if (!shell) return;

  const colorMode: ColorMode = state.colorMode ?? state.payload?.config.colorMode ?? 'remaining';
  shell.className = state.expanded
    ? 'widget-shell is-expanded'
    : `widget-shell is-pill${state.pillCompact ? ' is-pill-compact' : ''}`;

  const winLabel = state.pillWindow === '5h' ? '5h' : '7d';

  if (!state.expanded) {
    shell.setAttribute('data-tauri-drag-region', '');
    const geminiPool = state.payload?.pools.gemini;
    const claudePool = state.payload?.pools.claude;
    const geminiTimeline = state.payload?.timelines.gemini;
    const claudeTimeline = state.payload?.timelines.claude;
    const geminiPct = formatPillPct(geminiPool, state.pillWindow, colorMode);
    const claudePct = formatPillPct(claudePool, state.pillWindow, colorMode);
    const geminiRaw = state.pillWindow === '5h' ? geminiPool?.fiveHourLeft : geminiPool?.weeklyLeft;
    const claudeRaw = state.pillWindow === '5h' ? claudePool?.fiveHourLeft : claudePool?.weeklyLeft;
    const geminiCrit = geminiRaw !== null && geminiRaw !== undefined && Math.round(geminiRaw) < 10;
    const claudeCrit = claudeRaw !== null && claudeRaw !== undefined && Math.round(claudeRaw) < 10;

    shell.innerHTML = `
      <span class="pill-drag-grip" data-tauri-drag-region title="Drag widget">${GRIP_SVG}</span>
      <button class="pill-summary-btn" id="pill-toggle-btn" title="Expand Usage Gauge">
        <span class="pill-pool">
          <span class="pill-avatar-wrap">
            <span class="pill-avatar-ring gemini">
              <img class="pill-avatar-img" src="${GEMINI_ICON}" alt="Gemini" />
            </span>
            ${state.payload?.config.showNanoBanana !== false ? renderNanoBananaPillDot(state.payload?.nanoBanana) : ''}
          </span>
          ${renderPillBar('gemini', geminiPool, geminiTimeline, state.pillWindow, colorMode)}
          <span class="pill-pct${geminiCrit ? ' is-critical' : ''}">${geminiPct}</span>
        </span>
        <span class="pill-divider"></span>
        <span class="pill-pool">
          <span class="pill-avatar-ring claude">
            <img class="pill-avatar-img" src="${CLAUDE_ICON}" alt="Claude &amp; GPT" />
          </span>
          ${renderPillBar('claude', claudePool, claudeTimeline, state.pillWindow, colorMode)}
          <span class="pill-pct${claudeCrit ? ' is-critical' : ''}">${claudePct}</span>
        </span>
      </button>
      <div class="pill-actions">
        <button class="pill-win-btn" id="pill-window-btn" title="Pill limit: ${state.pillWindow === '5h' ? '5h' : 'Weekly'} (click to switch)">${winLabel}</button>
        <button class="icon-btn close-btn" id="close-btn" title="Close">${CLOSE_SVG}</button>
      </div>
    `;
  } else {
    shell.removeAttribute('data-tauri-drag-region');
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
      const contextCardHtml = renderContextCard(state.payload.context, {
        detailsOpen: state.contextDetailsOpen,
      });
      const errorNote = state.error
        ? `<div class="status-message is-error">${escapeHtml(state.error)}</div>`
        : '';
      bodyHtml = `<div class="cards-stack">${errorNote}${contextCardHtml}${geminiCard}${claudeCard}${dedicatedHtml}</div>`;
    }

    const workDays = state.payload?.config.workDays ?? [1, 2, 3, 4, 5];
    const reservePct = state.payload?.config.reservePct ?? 0;
    const reserveFillPct = (reservePct / 50) * 100;
    const fiveHourReservePct = state.payload?.config.fiveHourReservePct ?? 0;
    const fiveHourReserveFillPct = (fiveHourReservePct / 50) * 100;
    const showNanoBanana = state.payload?.config.showNanoBanana ?? true;
    const workDayPillsHtml = DAY_PILLS.map((d) => {
      const active = workDays.includes(d.dow);
      return `<button class="day-pill${active ? ' active' : ''}" data-dow="${d.dow}" type="button">${d.label}</button>`;
    }).join('');
    const settingsDrawerHtml = state.settingsOpen
      ? `
        <section class="settings-drawer" id="settings-drawer">
          <div class="setting-row">
            <span class="setting-label">Work days</span>
            <div class="workdays-group" role="group" aria-label="Work Days">
              ${workDayPillsHtml}
            </div>
          </div>
          <div class="setting-row">
            <span class="setting-label">Weekly usage reserve</span>
            <div class="reserve-control">
              <input id="cfg-reserve" class="reserve-slider" type="range" min="0" max="50" step="1" value="${reservePct}" style="--pct: ${reserveFillPct}%;" aria-label="Weekly usage reserve percentage" />
              <span class="reserve-value" id="cfg-reserve-val">${reservePct}%</span>
            </div>
          </div>
          <div class="setting-row">
            <span class="setting-label">5h usage reserve</span>
            <div class="reserve-control">
              <input id="cfg-five-hour-reserve" class="reserve-slider" type="range" min="0" max="50" step="1" value="${fiveHourReservePct}" style="--pct: ${fiveHourReserveFillPct}%;" aria-label="5h usage reserve percentage" />
              <span class="reserve-value" id="cfg-five-hour-reserve-val">${fiveHourReservePct}%</span>
            </div>
          </div>
          <div class="setting-row nb-setting-row${showNanoBanana ? ' is-active' : ''}">
            <span class="setting-label nb-setting-label">
              <span class="nb-setting-icon"><img src="${NEON_BANANA_ICON}" alt="" /></span>
              <span>Nano Banana status</span>
            </span>
            <button id="cfg-nano-banana" class="nb-setting-toggle${showNanoBanana ? ' is-on' : ''}" type="button" aria-pressed="${showNanoBanana}" title="${showNanoBanana ? 'Click to hide Nano Banana status' : 'Click to show Nano Banana status'}">${showNanoBanana ? 'Show' : 'Hide'}</button>
          </div>
        </section>
      `
      : '';

    shell.innerHTML = `
      <header class="expanded-header" data-tauri-drag-region>
        <div class="header-left">
          <span class="header-grip" data-tauri-drag-region title="Drag widget">${GRIP_SVG}</span>
          <button class="icon-btn" id="collapse-btn" title="Collapse">${CHEVRON_UP_SVG}</button>
          <div class="segmented-pill" role="group" aria-label="Color mode">
            <button class="segmented-btn${colorMode === 'remaining' ? ' active' : ''}" data-mode="remaining">Remain</button>
            <button class="segmented-btn${colorMode === 'used' ? ' active' : ''}" data-mode="used">Used</button>
          </div>
        </div>
        <div class="header-controls">
          <button class="icon-btn${state.loading ? ' spinning' : ''}" id="refresh-btn" title="Refresh">${REFRESH_SVG}</button>
          <button class="icon-btn${state.settingsOpen ? ' active' : ''}" id="settings-btn" title="Settings">${GEAR_SVG}</button>
          <button class="pin-mode-btn ${state.pinMode === 'antigravity' ? 'is-antigravity' : 'is-all'}" id="pin-btn" title="${
            state.pinMode === 'antigravity'
              ? 'Floating over Antigravity only — click for All apps'
              : 'Floating over all apps — click for Antigravity only'
          }">${PIN_SVG}<span>${state.pinMode === 'antigravity' ? 'Agy' : 'All'}</span></button>
          <button class="icon-btn close-btn" id="close-btn" title="Close">${CLOSE_SVG}</button>
        </div>
      </header>
      ${settingsDrawerHtml}
      ${bodyHtml}
    `;
  }

  bindEvents();
  syncWindowSize();
}

function bindEvents() {
  document.querySelectorAll<HTMLElement>('.pill-drag-grip, .header-grip, .expanded-header').forEach((el) => {
    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (e.target instanceof Element && e.target.closest('button, input')) return;
      e.preventDefault();
      void invokeTauri('start_dragging').catch(() => {});
    });
  });

  document.getElementById('pill-toggle-btn')?.addEventListener('click', () => {
    clearPillHoverTimers();
    state.pillCompact = false;
    state.expanded = true;
    render();
  });

  document.getElementById('collapse-btn')?.addEventListener('click', () => {
    clearPillHoverTimers();
    pillHovered = false;
    state.pillCompact = false;
    state.expanded = false;
    render();
    schedulePillCollapse();
  });

  document.getElementById('pill-window-btn')?.addEventListener('click', () => {
    state.pillWindow = state.pillWindow === '5h' ? 'weekly' : '5h';
    savePillWindow(state.pillWindow);
    render();
  });

  document.getElementById('settings-btn')?.addEventListener('click', () => {
    state.settingsOpen = !state.settingsOpen;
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

  document.querySelectorAll<HTMLButtonElement>('[data-dow]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state.payload) return;
      const dow = Number(btn.dataset.dow);
      const current = state.payload.config.workDays;
      const next = current.includes(dow)
        ? current.filter((d) => d !== dow)
        : [...current, dow].sort((a, b) => a - b);
      if (next.length === 0) return;
      void saveConfigPatch({ workDays: next });
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.segmented-btn[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as ColorMode | undefined;
      if (mode === 'remaining' || mode === 'used') {
        void saveConfigPatch({ colorMode: mode });
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-toggle-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const current = state.colorMode ?? state.payload?.config.colorMode ?? 'remaining';
      const next: ColorMode = current === 'remaining' ? 'used' : 'remaining';
      void saveConfigPatch({ colorMode: next });
    });
  });

  const reserveSlider = document.getElementById('cfg-reserve') as HTMLInputElement | null;
  const reserveVal = document.getElementById('cfg-reserve-val');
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

  const fiveHourReserveSlider = document.getElementById('cfg-five-hour-reserve') as HTMLInputElement | null;
  const fiveHourReserveVal = document.getElementById('cfg-five-hour-reserve-val');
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

  document.getElementById('cfg-nano-banana')?.addEventListener('click', () => {
    void saveConfigPatch({ showNanoBanana: !(state.payload?.config.showNanoBanana ?? true) });
  });

  document.querySelectorAll<HTMLDetailsElement>('.context-details').forEach((details) => {
    details.addEventListener('toggle', () => {
      state.contextDetailsOpen = details.open;
      syncWindowSize();
    });
  });
}

let lastAppliedHostThemeKey = '';
let appliedHostThemeVars: string[] = [];

function applyHostTheme(hostTheme?: HostThemeSnapshot | null): boolean {
  const key = hostTheme
    ? JSON.stringify({ theme: hostTheme.theme ?? null, variables: hostTheme.variables ?? {} })
    : '';
  if (key === lastAppliedHostThemeKey) return false;
  lastAppliedHostThemeKey = key;

  const rootEl = document.documentElement;
  for (const name of appliedHostThemeVars) {
    rootEl.style.removeProperty(name);
  }
  appliedHostThemeVars = [];

  if (!hostTheme) {
    delete rootEl.dataset.hostTheme;
    return true;
  }

  if (hostTheme.theme === 'dark' || hostTheme.theme === 'light') {
    rootEl.dataset.hostTheme = hostTheme.theme;
  } else {
    delete rootEl.dataset.hostTheme;
  }

  for (const [name, value] of Object.entries(hostTheme.variables ?? {})) {
    if (name.startsWith('--') && typeof value === 'string' && value.trim()) {
      rootEl.style.setProperty(name, value.trim());
      appliedHostThemeVars.push(name);
    }
  }
  return true;
}

async function saveConfigPatch(patch: Partial<UsageConfig>) {
  if (patch.colorMode) {
    state.colorMode = patch.colorMode;
  }
  if (state.payload) {
    state.payload = {
      ...state.payload,
      config: { ...state.payload.config, ...patch },
    };
  }
  render();
  try {
    const updated = await invokeTauri<StructuredGaugePayload>('save_usage_config', { patch });
    if (updated && updated.timelines && updated.config) {
      state.payload = updated;
      state.colorMode = updated.config.colorMode;
      applyHostTheme(updated.hostTheme);
      render();
    }
  } catch {
    // Keep optimistic UI state on transient save errors.
  }
}

async function loadCached() {
  try {
    const payload = await invokeTauri<StructuredGaugePayload>('fetch_usage_payload', { cached: true });
    if (!state.payload) {
      state.payload = payload;
      if (state.colorMode === null) {
        state.colorMode = payload.config.colorMode;
      }
      applyHostTheme(payload.hostTheme);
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
    applyHostTheme(payload.hostTheme);
    state.error = null;
  } catch (err) {
    state.error = err instanceof Error ? err.message : String(err);
  } finally {
    refreshInFlight = false;
    state.loading = false;
    render();
  }
}

async function pollContext() {
  if (document.hidden || refreshInFlight || contextPollInFlight || !state.payload) {
    return;
  }
  contextPollInFlight = true;
  try {
    const fresh = await invokeTauri<StructuredGaugePayload>('fetch_usage_payload', { cached: true });
    if (!fresh) return;
    if ('hostTheme' in fresh && applyHostTheme(fresh.hostTheme)) {
      state.payload = { ...state.payload, hostTheme: fresh.hostTheme ?? null };
    }
    const contextChanged = state.expanded && 'context' in fresh && fresh.context?.etag !== state.payload.context?.etag;
    const nbChanged = 'nanoBanana' in fresh && fresh.nanoBanana?.etag !== state.payload.nanoBanana?.etag;
    const nbVisChanged = fresh.config?.showNanoBanana !== undefined &&
      fresh.config.showNanoBanana !== state.payload.config.showNanoBanana;
    if (contextChanged || nbChanged || nbVisChanged) {
      state.payload = {
        ...state.payload,
        ...(contextChanged ? { context: fresh.context ?? null } : {}),
        ...(nbChanged ? { nanoBanana: fresh.nanoBanana ?? null } : {}),
        ...(nbVisChanged ? { config: { ...state.payload.config, showNanoBanana: fresh.config.showNanoBanana } } : {}),
      };
      render();
    }
  } catch {
    // Ignore transient poll errors.
  } finally {
    contextPollInFlight = false;
  }
}

function bindPillHoverListeners() {
  const shell = document.getElementById('app');
  if (shell) {
    shell.addEventListener('mouseenter', () => {
      pillHovered = true;
      if (!state.expanded) schedulePillExpand();
    });
    shell.addEventListener('mouseleave', () => {
      pillHovered = false;
      if (!state.expanded) schedulePillCollapse();
    });
  }
  document.addEventListener('mouseleave', () => {
    if (pillHovered) {
      pillHovered = false;
      if (!state.expanded) schedulePillCollapse();
    }
  });
  window.addEventListener('blur', () => {
    if (pillHovered) {
      pillHovered = false;
      if (!state.expanded) schedulePillCollapse();
    }
  });
}

bindPillHoverListeners();
render();
if (!state.expanded) schedulePillCollapse();
void loadCached().then(() => refresh(false));
setInterval(tickFiveHourTimers, 1_000);
setInterval(() => {
  void pollContext();
}, CONTEXT_POLL_MS);
setInterval(() => {
  void refresh(false);
}, AUTO_REFRESH_MS);
