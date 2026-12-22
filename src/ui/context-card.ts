import type { ContextBucketKey, ContextSummary } from '../core/types.js';
import {
  CLAUDE_ICON,
  DEFAULT_MODEL_ICON,
  GEMINI_ARGON_ICON,
  GEMINI_CARBON_ICON,
  GEMINI_HELIUM_ICON,
  GEMINI_HYDROGEN_ICON,
  GEMINI_ICON,
  GEMINI_NEON_ICON,
  GEMINI_NEON_R_ICON,
  GPT_ICON,
} from './icons.js';

const CONTEXT_CATEGORIES: ReadonlyArray<readonly [ContextBucketKey, string]> = [
  ['messages', 'Conversation Messages'],
  ['replies', 'Agent Replies'],
  ['tools', 'Tool Calls'],
  ['system', 'System & Extensions'],
];

const CTX_ICON_SVG =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2"/><rect x="5.5" y="5.5" width="5" height="5" rx="0.8" fill="currentColor" stroke="none"/></svg>';

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function contextTokenCount(value: number, digits = 0): string {
  if (!Number.isFinite(value)) return '—';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(digits || 1)}M`;
  return value >= 1000 ? `${(value / 1000).toFixed(digits)}k` : String(Math.round(value));
}

export interface ContextModelVisual {
  icon: string;
  ring: string;
  glow: string;
  accent: string;
  tone: string;
}

export function getContextModelVisual(context: Pick<ContextSummary, 'model' | 'modelLabel'>): ContextModelVisual {
  const raw = `${context.model ?? ''} ${context.modelLabel ?? ''}`.toLowerCase();

  if (/gemini[\s_-]*4[\s_-]*neon[\s_-]*r\b/.test(raw)) {
    return {
      icon: GEMINI_NEON_R_ICON,
      ring: 'linear-gradient(135deg, #98F5E1, #C4B5FD, #E2E8F0)',
      glow: 'rgba(152, 245, 225, 0.34)',
      accent: '#5eead4',
      tone: 'gemini-4-neon-r',
    };
  }
  if (/\bneon\b/.test(raw)) {
    return {
      icon: GEMINI_NEON_ICON,
      ring: 'linear-gradient(135deg, #60C8FF, #A5F3FC, #FDE68A, #F9A8D4)',
      glow: 'rgba(96, 200, 255, 0.34)',
      accent: '#38bdf8',
      tone: 'neon',
    };
  }
  if (/\bargon\b/.test(raw)) {
    return {
      icon: GEMINI_ARGON_ICON,
      ring: 'linear-gradient(135deg, #7C6CFF, #A78BFA, #60A5FA)',
      glow: 'rgba(124, 108, 255, 0.36)',
      accent: '#a78bfa',
      tone: 'argon',
    };
  }
  if (/\bcarbon\b/.test(raw)) {
    return {
      icon: GEMINI_CARBON_ICON,
      ring: 'linear-gradient(135deg, #CBD5E1, #64748B, #E2E8F0)',
      glow: 'rgba(148, 163, 184, 0.34)',
      accent: '#cbd5e1',
      tone: 'carbon',
    };
  }
  if (/\b(?:hydrogen|hrydogen|hrydon)\b/.test(raw)) {
    return {
      icon: GEMINI_HYDROGEN_ICON,
      ring: 'linear-gradient(135deg, #38BDF8, #93C5FD, #F472B6)',
      glow: 'rgba(56, 189, 248, 0.34)',
      accent: '#60a5fa',
      tone: 'hydrogen',
    };
  }
  if (/\bhelium\b/.test(raw)) {
    return {
      icon: GEMINI_HELIUM_ICON,
      ring: 'linear-gradient(135deg, #7DD3FC, #FDE68A, #FDA4AF)',
      glow: 'rgba(125, 211, 252, 0.36)',
      accent: '#7dd3fc',
      tone: 'helium',
    };
  }
  if (/\b(?:gemini|orchestrator)\b/.test(raw)) {
    return {
      icon: GEMINI_ICON,
      ring: 'linear-gradient(135deg, #4F8CFF, #9B6DFF, #EC6BC9)',
      glow: 'rgba(155, 109, 255, 0.35)',
      accent: '#5b9bff',
      tone: 'gemini',
    };
  }
  if (/\bclaude\b/.test(raw)) {
    return {
      icon: CLAUDE_ICON,
      ring: 'linear-gradient(135deg, #F59E6C, #E8703A, #D95A2B)',
      glow: 'rgba(232, 112, 58, 0.36)',
      accent: '#fb923c',
      tone: 'claude',
    };
  }
  if (/\b(?:gpt|openai)\b/.test(raw)) {
    return {
      icon: GPT_ICON,
      ring: 'linear-gradient(135deg, #F8FAFC, #CBD5E1, #94A3B8)',
      glow: 'rgba(226, 232, 240, 0.34)',
      accent: '#e2e8f0',
      tone: 'gpt',
    };
  }
  return {
    icon: DEFAULT_MODEL_ICON,
    ring: 'linear-gradient(135deg, #3B82F6, #2563EB, #60A5FA)',
    glow: 'rgba(59, 130, 246, 0.36)',
    accent: '#60a5fa',
    tone: 'ds',
  };
}

export function renderContextCard(
  context: ContextSummary | null | undefined,
  options: { detailsOpen?: boolean } = {},
): string {
  if (!context || (!context.available && !context.isEmpty)) return '';

  const visual = getContextModelVisual(context);
  const labelText = context.modelLabel || 'Default model';
  const usedPct = Number.isFinite(context.usedPct) ? Math.max(0, context.usedPct) : 0;
  const isCritical = usedPct >= 90;
  const limitDenom = Math.max(context.contextLimit || 0, context.usedTokens || 0);

  const segmentsHtml = CONTEXT_CATEGORIES.map(([key, caption]) => {
    const bucket = context.buckets?.[key] ?? { tokens: 0, pct: 0 };
    if (bucket.tokens <= 0 || limitDenom <= 0) return '';
    const widthPct = Math.min(100, (bucket.tokens / limitDenom) * 100);
    const title = `${caption}: ${bucket.tokens.toLocaleString()} tokens (${bucket.pct.toFixed(1)}%)`;
    return `<span class="context-bar-seg" data-bucket="${key}" style="width: ${widthPct.toFixed(3)}%;" title="${escapeHtml(title)}"></span>`;
  }).join('');

  const legendHtml = CONTEXT_CATEGORIES.map(([key, caption]) => {
    const bucket = context.buckets?.[key] ?? { tokens: 0, pct: 0 };
    const valueText = contextTokenCount(bucket.tokens, bucket.tokens < 100_000 ? 1 : 0);
    const title = `${caption}: ${bucket.tokens.toLocaleString()} tokens (${bucket.pct.toFixed(1)}%)`;
    return `
      <span class="context-category" data-bucket="${key}" title="${escapeHtml(title)}">
        <span class="context-category-name">${escapeHtml(caption)}</span>
        <strong class="context-category-value">${valueText}</strong>
      </span>
    `;
  }).join('');

  const cacheText = context.isEmpty
    ? '—'
    : `Cache hit ${Math.round(context.cacheHitRate ?? 0)}% (${contextTokenCount(context.cacheReadTokens ?? 0, 0)})`;
  const capacityText = context.isEmpty
    ? `${contextTokenCount(context.contextLimit, 0)} free`
    : context.compactionCount > 0
      ? `Compacted ${context.compactionCount} · Saved ${contextTokenCount(context.compactionSavedTokens, 0)}`
      : `${contextTokenCount(context.freeTokens, 0)} free`;

  const metaParts = [`${context.skillsCount ?? 0} skills · ${context.mcpCount ?? 0} MCP`];
  if (context.sessionCacheRate > 0) {
    metaParts.push(`Session cache ${Math.round(context.sessionCacheRate)}%`);
  }
  if (context.compactionCount > 0) {
    metaParts.push(`${contextTokenCount(context.freeTokens, 0)} free`);
  }

  const topTools = (context.topTools ?? []).slice(0, 5);
  const topToolsSum = topTools.reduce((sum, tool) => sum + tool.tokens, 0);
  const otherToolsTokens = Math.max(0, (context.buckets?.tools?.tokens ?? 0) - topToolsSum);

  const toolsHtml = [
    ...topTools.map(
      (tool) => `
        <li>
          <span title="${escapeHtml(tool.name)}">${escapeHtml(tool.name)}</span>
          <strong title="${tool.tokens.toLocaleString()} tokens">${contextTokenCount(tool.tokens, 1)}</strong>
        </li>
      `,
    ),
    ...(otherToolsTokens > 0
      ? [
          `<li class="context-tools-other">
          <span>Other tools</span>
          <strong title="${otherToolsTokens.toLocaleString()} tokens">${contextTokenCount(otherToolsTokens, 1)}</strong>
        </li>`,
        ]
      : []),
  ].join('');

  return `
    <article class="context-card" aria-label="Active model context usage" style="--model-ring: ${visual.ring}; --model-glow: ${visual.glow}; --model-accent: ${visual.accent};">
      <header class="context-header">
        <div class="context-model-group">
          <div class="context-avatar-ring" data-model-tone="${visual.tone}">
            <img class="avatar-img" src="${visual.icon}" alt="${escapeHtml(labelText)}" />
          </div>
          <span class="context-model-badge" data-model-tone="${visual.tone}" title="${escapeHtml(labelText)}">${escapeHtml(labelText)}</span>
        </div>
        <span class="context-ctx-badge" title="Context window usage">${CTX_ICON_SVG}<span>CTX</span></span>
      </header>

      <div class="context-reading">
        <strong class="context-pct${isCritical ? ' is-critical' : ''}">${usedPct.toFixed(1)}%</strong>
        <span class="context-tokens">${contextTokenCount(context.usedTokens, 1)} / ${contextTokenCount(context.contextLimit, 0)}</span>
      </div>

      <div class="context-bar" aria-hidden="true">${segmentsHtml}</div>

      <div class="context-efficiency">
        <span>${escapeHtml(cacheText)}</span>
        <span>${escapeHtml(capacityText)}</span>
      </div>

      <div class="context-buckets">${legendHtml}</div>

      <details class="context-details"${options.detailsOpen ? ' open' : ''}>
        <summary class="context-details-summary">Details</summary>
        <p class="context-extensions">${escapeHtml(metaParts.join(' · '))}</p>
        ${toolsHtml ? `<ul class="context-tools">${toolsHtml}</ul>` : ''}
      </details>
    </article>
  `;
}
