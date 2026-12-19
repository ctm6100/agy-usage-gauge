import type { QuotaWindow } from '../core/quota-buckets.js';
import type { ColorMode, DedicatedPoolSnapshot, PoolId, PoolSnapshot, PoolTimeline, StructuredGaugePayload } from '../core/types.js';
import { CLAUDE_ICON, GEMINI_ICON } from './icons.js';

const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const CLOCK_SVG = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/></svg>`;

export function formatFiveHourCountdown(resetAt: string | undefined, nowMs = Date.now()): string | null {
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

function renderFiveHourTimer(resetAt: string | undefined): string {
  const countdown = formatFiveHourCountdown(resetAt);
  if (!countdown || !resetAt) {
    return `<span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`;
  }
  return `<span class="five-hour-timer" data-five-hour-reset="${resetAt}" title="5h limit resets in ${countdown}">${CLOCK_SVG}<span class="five-hour-timer-text">${countdown}</span></span>`;
}
type QuotaStatus = Pick<StructuredGaugePayload, 'now' | 'source' | 'poolSources' | 'freshBuckets'>;

function bucketStatus(pool: PoolSnapshot | DedicatedPoolSnapshot, window: QuotaWindow, payload: QuotaStatus) {
  const weekly = window === 'weekly';
  const value = weekly ? pool.weeklyLeft : pool.fiveHourLeft;
  if (value === null) return { label: 'Unavailable', time: '', expired: false };
  const reset = weekly ? pool.resetAt : pool.fiveHourResetAt;
  const expired = Boolean(reset && Date.parse(reset) <= Date.parse(payload.now));
  const sharedSource = pool.id === 'gemini' || pool.id === 'claude' ? payload.poolSources?.[pool.id] : payload.source;
  const live = !expired && (payload.freshBuckets?.[pool.id]?.includes(window) ??
    (!pool.bucketCapturedAt && sharedSource === 'live'));
  const capture = pool.bucketCapturedAt?.[window] ?? pool.capturedAt;
  const time = capture ? ` · ${new Date(capture).toLocaleString()}` : '';
  return { label: live ? 'Live' : 'Cached', time, expired };
}

export function renderPoolCard(id: PoolId, pool: PoolSnapshot, timeline: PoolTimeline | null, colorMode: ColorMode, payload: QuotaStatus): string {
  const isUsed = colorMode === 'used';
  const icon = id === 'gemini' ? GEMINI_ICON : CLAUDE_ICON;
  const displayName = id === 'gemini' ? 'Gemini' : 'Claude & GPT';
  const weekly = bucketStatus(pool, 'weekly', payload);
  const fiveHour = bucketStatus(pool, 'fiveHour', payload);
  if (!timeline || pool.weeklyLeft === null || weekly.expired) {
    const format = (value: number | null) => value === null ? 'unavailable' :
      `${Math.round(isUsed ? 100 - value : value)}% ${isUsed ? 'used' : 'left'}`;
    return `<article class="pool-card"><div class="pool-name">${displayName}</div>
      <div>Weekly ${format(pool.weeklyLeft)} · ${weekly.label}${weekly.time}${weekly.expired ? ' · Reset passed' : ' · Reset unavailable'}</div>
      <div>5h ${format(pool.fiveHourLeft)}${pool.fiveHourLeft === null ? '' : ` · ${fiveHour.label}${fiveHour.time}`}</div></article>`;
  }

  const weeklyLeft = Math.max(0, Math.min(100, Math.round(pool.weeklyLeft)));
  const weeklyPct = isUsed ? 100 - weeklyLeft : weeklyLeft;
  const weeklyCritical = weeklyLeft < 10;
  const fiveHourLeft = Math.max(0, Math.min(100, Math.round(pool.fiveHourLeft ?? 0)));
  const fiveHourPct = isUsed ? 100 - fiveHourLeft : fiveHourLeft;
  const fiveHourExhausted = weeklyLeft === 0 || pool.fiveHourLeft === 0;
  const fiveHourCritical = !fiveHourExhausted && pool.fiveHourLeft !== null && fiveHourLeft < 10;

  const deltaRounded = Math.round(timeline.delta);
  const deltaSign = deltaRounded >= 0 ? '+' : '';
  const deltaClass = deltaRounded >= 0 ? 'positive' : 'negative';

  const todayPosition = isUsed ? timeline.todayPositionPct : 100 - timeline.todayPositionPct;
  const resetPosition = Math.max(0, Math.min(100, isUsed ? timeline.resetPositionPct : 100 - timeline.resetPositionPct));
  const activeStart = isUsed ? 0 : resetPosition;
  const activeEnd = isUsed ? resetPosition : 100;
  const activeWidth = activeEnd - activeStart;
  const quotaBoundary = Math.min(activeEnd, activeStart + activeWidth * weeklyPct / 100);
  const expectedPct = isUsed ? timeline.expectedUsedPct : timeline.expectedRemainingPct;
  const pacePct = Math.min(activeEnd, activeStart + activeWidth * Math.max(0, Math.min(100, expectedPct)) / 100);

  const fiveHourColorClass = fiveHourCritical ? `${id} is-critical` : id;
  const fiveHourBarsHtml = isUsed
    ? `
      <div class="five-hour-fill ${fiveHourColorClass}" style="clip-path: inset(0 0 0 ${fiveHourPct}%);"></div>
      <div class="five-hour-fill used" style="clip-path: inset(0 ${100 - fiveHourPct}% 0 0);"></div>
    `
    : `<div class="five-hour-fill ${fiveHourColorClass}" style="clip-path: inset(0 ${100 - fiveHourPct}% 0 0 round 9999px);"></div>`;

  const weeklyColorClass = weeklyCritical ? `${id} is-critical` : id;
  const weeklyBarsHtml = isUsed
    ? `
      <div class="week-bar-fill ${weeklyColorClass}" style="clip-path: inset(0 ${100 - resetPosition}% 0 ${quotaBoundary}%);"></div>
      <div class="week-bar-fill used" style="clip-path: inset(0 ${100 - quotaBoundary}% 0 0);"></div>
    `
    : `<div class="week-bar-fill ${weeklyColorClass}" style="clip-path: inset(0 ${100 - quotaBoundary}% 0 ${resetPosition}% round 9999px);"></div>`;

  const displayDays = isUsed ? timeline.activeDays : [...timeline.activeDays].reverse();
  const dayLabelsHtml = displayDays
    .map((d) => {
      const short = DAY_SHORT[d.dow] ?? '';
      return `<span class="week-day-label${d.isToday ? ' is-today' : ''}">${short}</span>`;
    })
    .join('');

  const dividersHtml = timeline.activeDays
    .map(() => `<div class="week-bar-seg"></div>`)
    .join('');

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
              ${pool.fiveHourLeft === null
                ? `<span class="five-hour-pct">Unavailable</span><span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`
                : fiveHourExhausted
                  ? `<div class="five-hour-track is-exhausted"></div>
                     <span class="five-hour-pct is-muted">—</span>
                     <span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`
                  : `<div class="five-hour-track">${fiveHourBarsHtml}</div>
                     <span class="five-hour-pct${fiveHourCritical ? ' is-critical' : ''}" title="${fiveHour.label}${fiveHour.time}">${fiveHourPct}%${fiveHour.label === 'Cached' ? ' · Cached' : ''}</span>
                     ${renderFiveHourTimer(pool.fiveHourResetAt)}`}
            </div>
          </div>
        </div>
        <button type="button" class="pool-weekly-stat" data-toggle-mode title="Click to toggle Remain / Used" aria-label="Click to toggle Remain / Used">
          <span class="weekly-pct-num${weeklyCritical ? ' is-critical' : ''}">${weeklyPct}%</span>
          <span class="weekly-pct-unit">${isUsed ? 'used' : 'left'}</span>
        </button>
      </div>

      <div class="weekly-inner-card">
        <div class="tl-top-track">
          <span class="tl-pill-anchor" style="left: ${todayPosition}%; transform: translateX(-${todayPosition}%);">
            <span class="tl-pill today"><span class="tl-dot today"></span>Now</span>
          </span>
          <span class="tl-stem-anchor tl-stem today" style="left: ${todayPosition}%;"></span>
        </div>

        <div class="week-bar-wrap">
          <div class="week-bar-track">
            ${weeklyBarsHtml}
          </div>
          <div class="week-bar-dividers">${dividersHtml}</div>
          <div class="pace-tick" style="left: ${pacePct}%;" title="Expected pace: ${Math.round(pacePct)}%"></div>
          <div class="time-tick today" style="left: ${todayPosition}%;" title="Now ${timeline.todayText}"></div>
          <div class="time-tick reset" style="left: ${resetPosition}%;" title="Reset ${timeline.resetText}"></div>
        </div>

        <div class="week-days-row">${dayLabelsHtml}</div>

        <div class="tl-bottom-track">
          <span class="tl-stem-anchor tl-stem reset" style="left: ${resetPosition}%;"></span>
          <span class="tl-pill-anchor" style="left: ${resetPosition}%; transform: translateX(-${resetPosition}%);">
            <span class="tl-pill reset"><span class="tl-dot reset"></span>Reset ${timeline.resetText}</span>
          </span>
        </div>

        <div class="weekly-bottom-row">
          <span class="weekly-reset-text">Resets in ${timeline.resetDaysLeft}d ${timeline.resetHoursLeft}h</span>
          <span class="today-badge ${deltaClass}">Today ${deltaSign}${deltaRounded}%</span>
        </div>
      </div>
    </article>
  `;
}

export function renderDedicatedPool(pool: DedicatedPoolSnapshot, payload: QuotaStatus, colorMode: ColorMode): string {
  const name = pool.id === 'argon' ? 'Gemini Argon' : 'Gemini Carbon';
  const format = (value: number | null) => value === null ? 'unavailable' :
    `${Math.round((colorMode === 'used' ? 100 - value : value) * 10) / 10}% ${colorMode === 'used' ? 'used' : 'left'}`;
  const weekly = format(pool.weeklyLeft);
  const fiveHour = format(pool.fiveHourLeft);
  const weeklyStatus = bucketStatus(pool, 'weekly', payload);
  const fiveHourStatus = bucketStatus(pool, 'fiveHour', payload);
  const reset = pool.resetAt && Number.isFinite(Date.parse(pool.resetAt))
    ? ` · ${weeklyStatus.expired ? 'Reset passed' : 'Resets'} ${new Date(pool.resetAt).toLocaleString()}` : '';
  return `<article class="pool-card"><div class="pool-name">${name}</div>
    <div>Weekly ${weekly}${reset}${pool.weeklyLeft === null ? '' : ` · ${weeklyStatus.label}${weeklyStatus.time}`}</div>
    <div>5h ${fiveHour}${pool.fiveHourLeft === null ? '' : ` · ${fiveHourStatus.label}${fiveHourStatus.time}`}</div></article>`;
}

