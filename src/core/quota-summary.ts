import { BUCKET_FIELDS, isoTimestamp, POOL_IDS, QUOTA_WINDOWS } from './quota-buckets.js';
import type { StructuredGaugePayload } from './types.js';

export function formatQuotaSummary(payload: StructuredGaugePayload): {
  text: string;
  hasMeasurements: boolean;
} {
  let hasMeasurements = false;
  const now = Date.parse(payload.now);
  const text = [...POOL_IDS.map((id) => payload.pools[id]), ...payload.dedicatedPools].map((pool) => {
    const { id } = pool;
    const timeline = id === 'gemini' || id === 'claude' ? payload.timelines[id] : null;
    const rows = QUOTA_WINDOWS.map((window) => {
      const label = window === 'weekly' ? 'Weekly' : '5-hour';
      const capturedAt = pool.bucketCapturedAt?.[window];
      if (!capturedAt) return `  ${label}: unavailable`;

      hasMeasurements = true;
      const { remaining, reset } = BUCKET_FIELDS[window];
      const resetAt = isoTimestamp(pool[reset]);
      const expired = resetAt !== undefined && Date.parse(resetAt) <= now;
      const fresh = !expired && payload.freshBuckets?.[id]?.includes(window);
      const status = `${fresh ? 'live' : 'cached'}, captured ${capturedAt}`;
      const resetText = resetAt ? `${expired ? 'reset passed' : 'resets'} ${resetAt}` : 'reset unknown';
      let pacing = '';
      if (window === 'weekly' && (id === 'gemini' || id === 'claude')) {
        const deltaValue = timeline?.delta ?? 0;
        const delta = `${deltaValue >= 0 ? '+' : ''}${deltaValue.toFixed(1)}`;
        pacing = timeline && resetAt && !expired
          ? `; safe/workday ${timeline.safePerWorkDay.toFixed(1)}%, today ${timeline.todayBudget.toFixed(1)}%, pace ${delta}%`
          : '; pacing unavailable';
      }
      return `  ${label}: ${pool[remaining]}% left (${status}); ${resetText}${pacing}`;
    });
    const name = { gemini: 'Gemini', claude: 'Claude & GPT', argon: 'Gemini Argon', carbon: 'Gemini Carbon' }[id];
    const lines = [name, ...rows];
    if (id === 'gemini' && payload.config?.showNanoBanana !== false && payload.nanoBanana && (payload.nanoBanana.state !== 'ready' || payload.nanoBanana.recentCalls5h > 0)) {
      const nb = payload.nanoBanana;
      if (nb.state === 'quota_reached') {
        const resetPart = nb.resetAt ? `; resets ${nb.resetAt}` : '';
        lines.push(`  Nano Banana: quota reached (HTTP ${nb.httpStatus ?? 429})${resetPart}`);
      } else if (nb.state === 'server_busy') {
        lines.push(`  Nano Banana: server busy (HTTP ${nb.httpStatus ?? 503}${nb.model ? `, ${nb.model}` : ''})`);
      } else if (nb.state === 'error') {
        lines.push(`  Nano Banana: error (HTTP ${nb.httpStatus ?? 500}${nb.errorCode ? ` ${nb.errorCode}` : ''})`);
      } else if (nb.state === 'blocked') {
        lines.push(`  Nano Banana: safety block${nb.errorCode ? ` (${nb.errorCode})` : ''}`);
      } else {
        lines.push(`  Nano Banana: ready (${nb.recentCalls5h} ${nb.recentCalls5h === 1 ? 'call' : 'calls'} in 5h)`);
      }
    }
    return lines.join('\n');
  }).join('\n');
  return { text, hasMeasurements };
}
