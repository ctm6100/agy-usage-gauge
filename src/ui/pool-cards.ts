import type { QuotaWindow } from '../core/quota-buckets.js';
import type { ColorMode, DedicatedPoolSnapshot, PoolId, PoolSnapshot, PoolTimeline, StructuredGaugePayload } from '../core/types.js';
import { CLAUDE_ICON, GEMINI_ICON } from './icons.js';
import { renderNanoBananaFooter } from './nano-banana-row.js';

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
type QuotaStatus = Pick<StructuredGaugePayload, 'now' | 'source' | 'poolSources' | 'freshBuckets' | 'nanoBanana'> & {
  config?: Partial<Pick<StructuredGaugePayload['config'], 'reservePct' | 'fiveHourReservePct' | 'showNanoBanana'>>;
};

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
  const hasTimeline = Boolean(timeline && pool.weeklyLeft !== null && !weekly.expired);
  const hasWeeklyPct = pool.weeklyLeft !== null && !weekly.expired;
  const weeklyLeft = pool.weeklyLeft === null ? 0 : Math.max(0, Math.min(100, Math.round(pool.weeklyLeft)));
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

  let weeklyInnerHtml: string;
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

    const displayDays = timeline.activeDays;
    const dayLabelsHtml = displayDays
      .map((d) => {
        const short = DAY_SHORT[d.dow] ?? '';
        return `<span class="week-day-label${d.isToday ? ' is-today' : ''}">${short}</span>`;
      })
      .join('');

    const dividersHtml = timeline.activeDays
      .map(() => `<div class="week-bar-seg"></div>`)
      .join('');

    weeklyInnerHtml = `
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
          ${weeklyReserveTickHtml}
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

    weeklyInnerHtml = `
      <div class="weekly-inner-card">
        <div class="week-bar-wrap">
          <div class="week-bar-track">
            ${weeklyBarsHtml}
          </div>
          ${weeklyReserveTickHtml}
        </div>
        <div class="weekly-bottom-row">
          <span class="weekly-reset-text">${statusText}</span>
          <span class="today-badge ${badgeClass}">${badgeText}</span>
        </div>
      </div>
    `;
  } else {
    const statusText = weekly.expired ? 'Reset passed · Refresh to sync' : 'Weekly quota unavailable';
    weeklyInnerHtml = `
      <div class="weekly-inner-card">
        <div class="week-bar-wrap">
          <div class="week-bar-track"></div>
        </div>
        <div class="weekly-bottom-row">
          <span class="weekly-reset-text">${statusText}</span>
          <span class="today-badge negative">${weekly.label}</span>
        </div>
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
              ${pool.fiveHourLeft === null
                ? `<span class="five-hour-pct">Unavailable</span><span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`
                : fiveHourExhausted
                  ? `<div class="five-hour-track is-exhausted"></div>
                     <span class="five-hour-pct is-muted">—</span>
                     <span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`
                  : `<div class="five-hour-track">${fiveHourBarsHtml}</div>
                     <span class="five-hour-pct${fiveHourCritical ? ' is-critical' : ''}" title="${fiveHour.label}${fiveHour.time}">${fiveHourPct}%${fiveHour.label === 'Cached' ? ' · Cached' : ''}</span>
                     ${renderFiveHourTimer(fiveHourLeft >= 100 ? undefined : pool.fiveHourResetAt)}`}
            </div>
          </div>
        </div>
        <button type="button" class="pool-weekly-stat" data-toggle-mode title="Click to toggle Remain / Used" aria-label="Click to toggle Remain / Used">
          <span class="weekly-pct-num${weeklyCritical ? ' is-critical' : ''}">${pool.weeklyLeft === null ? '—' : `${weeklyPct}%`}</span>
          <span class="weekly-pct-unit">${pool.weeklyLeft === null ? 'n/a' : (isUsed ? 'used' : 'left')}</span>
        </button>
      </div>

      ${weeklyInnerHtml}
      ${id === 'gemini' && payload.config?.showNanoBanana !== false ? renderNanoBananaFooter(payload.nanoBanana, Date.parse(payload.now) || Date.now()) : ''}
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

