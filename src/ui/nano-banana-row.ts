import type { NanoBananaStatus } from '../core/types.js';
import { BANANA_PHOTO_ICON, NEON_BANANA_ICON } from './icons.js';

const CLOCK_SVG = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/></svg>`;

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatCountdown(resetAt: string | undefined, nowMs: number): string | null {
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

export function formatRelativeAge(isoTimestamp: string | undefined, nowMs = Date.now()): string | null {
  if (!isoTimestamp) return null;
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return null;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  return `${diffHour}h ago`;
}

function resolveEffectiveStatus(
  status: NanoBananaStatus | null | undefined,
  nowMs: number,
): NanoBananaStatus {
  if (!status) {
    return { state: 'ready', recentCalls5h: 0, detail: 'Nano Banana ready', etag: '' };
  }
  if (status.state === 'quota_reached') {
    const resetMs = status.resetAt ? Date.parse(status.resetAt) : NaN;
    if (!Number.isFinite(resetMs) || resetMs <= nowMs) {
      return {
        ...status,
        state: 'ready',
        resetAt: undefined,
        detail: status.recentCalls5h > 0
          ? `Nano Banana ready · ${status.recentCalls5h} image ${status.recentCalls5h === 1 ? 'call' : 'calls'} in last 5h`
          : 'Nano Banana ready',
      };
    }
  }
  return status;
}

export function renderNanoBananaFooter(
  status: NanoBananaStatus | null | undefined,
  nowMs = Date.now(),
  options: { showCalls?: boolean } = {},
): string {
  const effective = resolveEffectiveStatus(status, nowMs);
  const callsHtml = options.showCalls !== false && effective.recentCalls5h > 0
    ? `<span class="nb-calls" title="${effective.recentCalls5h} generated ${effective.recentCalls5h === 1 ? 'image' : 'images'} in the last 5 hours">· ${effective.recentCalls5h} × <img class="nb-call-icon" src="${BANANA_PHOTO_ICON}" alt="banana image" /> (5h)</span>`
    : '';

  let avatarClass = '';
  let pillClass = 'is-ready';
  let badgeLabel = 'Ready';
  let pulseDot = false;
  let metaHtml = '';
  let tooltip = effective.detail || 'Nano Banana ready';

  if (effective.state === 'quota_reached') {
    avatarClass = 'is-error';
    pillClass = 'is-error';
    badgeLabel = 'Quota reached';
    pulseDot = true;
    const countdown = formatCountdown(effective.resetAt, nowMs);
    if (countdown && effective.resetAt) {
      metaHtml = `<span class="nb-meta five-hour-timer" data-five-hour-reset="${escapeHtml(effective.resetAt)}" data-nb-reset="1" title="Resets in ${countdown}">${CLOCK_SVG}<span class="five-hour-timer-text">${countdown}</span></span>`;
      const localReset = new Date(effective.resetAt).toLocaleString();
      tooltip = `${effective.quotaScope === 'baseline' ? 'Baseline quota reached' : 'Image quota exhausted'} (HTTP ${effective.httpStatus ?? 429}) · resets ${localReset}`;
    }
  } else if (effective.state === 'server_busy') {
    avatarClass = 'is-busy';
    pillClass = 'is-warning';
    badgeLabel = `Server busy · ${effective.httpStatus ?? 503}`;
    pulseDot = true;
    const age = formatRelativeAge(effective.lastEventAt, nowMs);
    if (age) metaHtml = `<span class="nb-meta">${escapeHtml(age)}</span>`;
    tooltip = effective.detail || `Google server out of capacity for ${effective.model ?? 'gemini-nano-banana-3'} (not your quota)`;
  } else if (effective.state === 'error') {
    avatarClass = 'is-busy';
    pillClass = 'is-warning';
    const code = effective.httpStatus ?? 500;
    badgeLabel = code === 504 ? 'Timeout · 504' : `Error · ${code}`;
    const age = formatRelativeAge(effective.lastEventAt, nowMs);
    if (age) metaHtml = `<span class="nb-meta">${escapeHtml(age)}</span>`;
    tooltip = effective.detail || `Transient image generation error (HTTP ${code})`;
  } else if (effective.state === 'blocked') {
    avatarClass = 'is-dim';
    pillClass = 'is-muted';
    badgeLabel = 'Safety block';
    const age = formatRelativeAge(effective.lastEventAt, nowMs);
    if (age) metaHtml = `<span class="nb-meta">${escapeHtml(age)}</span>`;
    tooltip = effective.detail || `Last image blocked (${effective.errorCode ?? 'IMAGE_SAFETY'})`;
  }

  const pulseDotHtml = pulseDot ? '<span class="nb-pulse-dot" aria-hidden="true"></span>' : '';

  return `
    <div class="nb-footer">
      <div class="nb-identity">
        <span class="nb-avatar${avatarClass ? ` ${avatarClass}` : ''}" title="Nano Banana">
          <img class="nb-avatar-img" src="${NEON_BANANA_ICON}" alt="Nano Banana" />
        </span>
        <span class="nb-title">Nano Banana</span>
        ${callsHtml}
      </div>
      <div class="nb-status-group">
        ${metaHtml}
        <span class="nb-status-pill ${pillClass}" title="${escapeHtml(tooltip)}">${pulseDotHtml}<span>${escapeHtml(badgeLabel)}</span></span>
      </div>
    </div>
  `;
}

export function renderNanoBananaPillDot(
  status: NanoBananaStatus | null | undefined,
  nowMs = Date.now(),
): string {
  const effective = resolveEffectiveStatus(status, nowMs);
  if (effective.state === 'quota_reached') {
    return '<span class="pill-nb-dot is-error is-pulse" title="Nano Banana: Quota reached"></span>';
  }
  if (effective.state === 'server_busy') {
    return `<span class="pill-nb-dot is-warning is-pulse" title="Nano Banana: Server busy · ${effective.httpStatus ?? 503}"></span>`;
  }
  if (effective.state === 'error') {
    return `<span class="pill-nb-dot is-warning" title="Nano Banana: Error · ${effective.httpStatus ?? 500}"></span>`;
  }
  return '';
}
