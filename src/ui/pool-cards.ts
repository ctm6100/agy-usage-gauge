import type { ColorMode, DedicatedPoolSnapshot, PoolId, PoolSnapshot, PoolTimeline } from '../core/types.js';
import { CLAUDE_ICON, GEMINI_ICON } from './icons.js';

const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function renderPoolCard(id: PoolId, pool: PoolSnapshot, timeline: PoolTimeline | null, colorMode: ColorMode, source: string): string {
  const isUsed = colorMode === 'used';
  const icon = id === 'gemini' ? GEMINI_ICON : CLAUDE_ICON;
  const displayName = id === 'gemini' ? 'Gemini' : 'Claude & GPT';
  const status = source === 'live' ? 'Live' : source === 'cached' ? 'Cached' : 'Unavailable';
  const captured = pool.capturedAt ? ` · ${new Date(pool.capturedAt).toLocaleString()}` : '';
  if (!timeline || pool.weeklyLeft === null) {
    const format = (value: number | null) => value === null ? 'unavailable' :
      `${Math.round(isUsed ? 100 - value : value)}% ${isUsed ? 'used' : 'left'}`;
    return `<article class="pool-card"><div class="pool-name">${displayName}</div>
      <div>${status}${captured}</div><div>Weekly ${format(pool.weeklyLeft)} · Reset unavailable</div><div>5h ${format(pool.fiveHourLeft)}</div></article>`;
  }

  const weeklyLeft = Math.max(0, Math.min(100, Math.round(pool.weeklyLeft)));
  const weeklyPct = isUsed ? 100 - weeklyLeft : weeklyLeft;
  const fiveHourLeft = Math.max(0, Math.min(100, Math.round(pool.fiveHourLeft ?? 0)));
  const fiveHourPct = isUsed ? 100 - fiveHourLeft : fiveHourLeft;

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

  const fiveHourBarsHtml = isUsed
    ? `
      <div class="five-hour-fill ${id}" style="clip-path: inset(0 0 0 ${fiveHourPct}%);"></div>
      <div class="five-hour-fill used" style="clip-path: inset(0 ${100 - fiveHourPct}% 0 0);"></div>
    `
    : `<div class="five-hour-fill ${id}" style="clip-path: inset(0 ${100 - fiveHourPct}% 0 0 round 9999px);"></div>`;

  const weeklyBarsHtml = isUsed
    ? `
      <div class="week-bar-fill ${id}" style="clip-path: inset(0 ${100 - resetPosition}% 0 ${quotaBoundary}%);"></div>
      <div class="week-bar-fill used" style="clip-path: inset(0 ${100 - quotaBoundary}% 0 0);"></div>
    `
    : `<div class="week-bar-fill ${id}" style="clip-path: inset(0 ${100 - quotaBoundary}% 0 ${resetPosition}% round 9999px);"></div>`;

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
              ${pool.fiveHourLeft === null ? '<span class="five-hour-pct">Unavailable</span>' : `<div class="five-hour-track">
                ${fiveHourBarsHtml}
              </div>
              <span class="five-hour-pct">${fiveHourPct}%</span>`}
            </div>
          </div>
        </div>
        <div class="pool-weekly-stat">
          <span class="weekly-pct-num">${weeklyPct}%</span>
          <span class="weekly-pct-unit">${isUsed ? 'used' : 'left'}</span>
        </div>
      </div>

      <div class="weekly-inner-card">
        <div class="weekly-top-row">
          <span class="weekly-cycle-text" title="${status}${captured}">Weekly · ${timeline.segmentCount}d (${timeline.cycleRange}) · ${status}<span class="sync-time">${captured}</span></span>
          <span class="flow-hint">${isUsed ? 'Time →' : '← Time'}</span>
        </div>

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

export function renderDedicatedPool(pool: DedicatedPoolSnapshot, source: string, colorMode: ColorMode): string {
  const name = pool.id === 'argon' ? 'Gemini Argon' : 'Gemini Carbon';
  const format = (value: number | null) => value === null ? 'unavailable' :
    `${Math.round((colorMode === 'used' ? 100 - value : value) * 10) / 10}% ${colorMode === 'used' ? 'used' : 'left'}`;
  const weekly = format(pool.weeklyLeft);
  const fiveHour = format(pool.fiveHourLeft);
  const reset = pool.resetAt && Number.isFinite(Date.parse(pool.resetAt))
    ? ` · Resets ${new Date(pool.resetAt).toLocaleString()}` : '';
  return `<article class="pool-card"><div class="pool-name">${name}</div>
    <div>${source === 'live' ? 'Live' : 'Cached'}</div>
    <div>Weekly ${weekly}${reset}</div><div>5h ${fiveHour}</div></article>`;
}

