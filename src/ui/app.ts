import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import type {
  ColorMode,
  PoolId,
  PoolTimeline,
  StructuredGaugePayload,
  UsageConfig,
} from '../core/types';
import { CLAUDE_ICON, GEMINI_ICON } from './icons';

const DAY_PILLS = [
  { dow: 1, label: 'M' },
  { dow: 2, label: 'T' },
  { dow: 3, label: 'W' },
  { dow: 4, label: 'T' },
  { dow: 5, label: 'F' },
  { dow: 6, label: 'S' },
  { dow: 0, label: 'S' },
];

const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const REFRESH_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>`;
const SETTINGS_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>`;

let payload: StructuredGaugePayload | null = null;
let drawerOpen = false;
let isSaving = false;
let isRefreshing = false;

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
  if (sc && sc.timelines && sc.config) {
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
      const res = await app.callServerTool({ name: 'get_usage_state', arguments: {} });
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

  setInterval(() => {
    if (!isSaving && !isRefreshing && !drawerOpen) {
      void refreshUsageState(true);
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

function renderPoolCard(id: PoolId, { timelines, config, freshBuckets, now }: StructuredGaugePayload): string {
  const timeline = timelines[id];
  const colorMode = config.colorMode;
  const isUsed = colorMode === 'used';
  const icon = id === 'gemini' ? GEMINI_ICON : CLAUDE_ICON;
  const displayName = id === 'gemini' ? 'Gemini' : 'Claude & GPT';
  const captures = timeline.pool.bucketCapturedAt;
  const hasWeekly = !captures || Boolean(captures.weekly);
  const hasFiveHour = !captures || Boolean(captures.fiveHour);
  const weeklyExpired = Date.parse(timeline.pool.resetAt ?? '') <= Date.parse(now);
  const fiveHourExpired = Date.parse(timeline.pool.fiveHourResetAt ?? '') <= Date.parse(now);
  const showPacing = hasWeekly && Boolean(timeline.resetText) && !weeklyExpired;
  const weeklyStatus = captures?.weekly && (!freshBuckets?.[id]?.includes('weekly') || weeklyExpired)
    ? ' · cached' : '';
  const fiveHourStatus = captures?.fiveHour && (!freshBuckets?.[id]?.includes('fiveHour') || fiveHourExpired)
    ? ' · cached' : '';

  const weeklyLeft = Math.max(0, Math.min(100, Math.round(timeline.pool.weeklyLeft)));
  const weeklyPct = isUsed ? 100 - weeklyLeft : weeklyLeft;
  const fiveHourLeft = Math.max(0, Math.min(100, Math.round(timeline.pool.fiveHourLeft)));
  const fiveHourPct = isUsed ? 100 - fiveHourLeft : fiveHourLeft;

  const deltaRounded = Math.round(timeline.delta);
  const deltaSign = deltaRounded >= 0 ? '+' : '';
  const deltaClass = deltaRounded >= 0 ? 'positive' : 'negative';

  const pacePct = isUsed
    ? Math.max(0, Math.min(100, timeline.expectedUsedPct))
    : Math.max(0, Math.min(100, timeline.expectedRemainingPct));

  const clipRight = Math.max(0, Math.min(100, 100 - weeklyPct));
  const fiveHourBarsHtml = isUsed
    ? `
      <div class="five-hour-fill ${id}" style="clip-path: inset(0 0 0 ${fiveHourPct}%);"></div>
      <div class="five-hour-fill used" style="clip-path: inset(0 ${100 - fiveHourPct}% 0 0);"></div>
    `
    : `<div class="five-hour-fill ${id}" style="clip-path: inset(0 ${100 - fiveHourPct}% 0 0 round 9999px);"></div>`;

  const weeklyBarsHtml = isUsed
    ? `
      <div class="week-bar-fill ${id}" style="clip-path: inset(0 0 0 ${weeklyPct}%);"></div>
      <div class="week-bar-fill used" style="clip-path: inset(0 ${clipRight}% 0 0);"></div>
    `
    : `<div class="week-bar-fill ${id}" style="clip-path: inset(0 ${clipRight}% 0 0 round 9999px);"></div>`;

  const dayLabelsHtml = timeline.activeDays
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
              <div class="five-hour-track">
                ${hasFiveHour ? fiveHourBarsHtml : ''}
              </div>
              <span class="five-hour-pct">${hasFiveHour ? `${fiveHourPct}%${fiveHourStatus}` : 'unavailable'}</span>
            </div>
          </div>
        </div>
        <div class="pool-weekly-stat">
          <span class="weekly-pct-num">${hasWeekly ? `${weeklyPct}%` : '—'}</span>
          <span class="weekly-pct-unit">${hasWeekly ? `${isUsed ? 'used' : 'left'}${weeklyStatus}` : 'unavailable'}</span>
        </div>
      </div>

      <div class="weekly-inner-card">
        <div class="weekly-top-row">
          <span class="weekly-cycle-text">Weekly${showPacing ? ` · ${timeline.segmentCount}d (${timeline.cycleRange})` : ''}</span>
          ${showPacing ? `<span class="today-badge ${deltaClass}">Today ${deltaSign}${deltaRounded}%</span>` : ''}
        </div>

        <div class="week-bar-wrap">
          <div class="week-bar-track">
            ${hasWeekly ? weeklyBarsHtml : ''}
          </div>
          ${showPacing ? `<div class="week-bar-dividers">${dividersHtml}</div>
          <div class="pace-tick" style="left: ${pacePct}%;" title="Expected pace: ${Math.round(pacePct)}%"></div>` : ''}
        </div>

        ${showPacing ? `<div class="week-days-row">${dayLabelsHtml}</div>` : ''}

        <div class="weekly-reset-text">${showPacing
          ? `Resets in ${timeline.resetDaysLeft}d ${timeline.resetHoursLeft}h · ${timeline.resetText}`
          : weeklyExpired && hasWeekly ? 'Reset passed · pacing unavailable' : 'Pacing unavailable'}</div>
      </div>
    </article>
  `;
}

function renderDrawer(p: StructuredGaugePayload): string {
  const cfg = p.config;
  const snapshotFields = (prefix: string, timeline: PoolTimeline) => {
    const captures = timeline.pool.bucketCapturedAt;
    const weekly = !captures || captures.weekly;
    const fiveHour = !captures || captures.fiveHour;
    const hasReset = weekly && timeline.resetText;
    return `
      <div class="drawer-grid">
        <div class="field"><label>Weekly Left %</label><input id="${prefix}-weekly" type="number" min="0" max="100" step="any" value="${weekly ? timeline.pool.weeklyLeft : ''}" /></div>
        <div class="field"><label>Reset Days</label><input id="${prefix}-rdays" type="number" min="0" max="7" value="${hasReset ? timeline.resetDaysLeft : ''}" /></div>
        <div class="field"><label>Reset Hours</label><input id="${prefix}-rhours" type="number" min="0" max="23" value="${hasReset ? timeline.resetHoursLeft : ''}" /></div>
        <div class="field"><label>5h Left %</label><input id="${prefix}-5h" type="number" min="0" max="100" step="any" value="${fiveHour ? timeline.pool.fiveHourLeft : ''}" /></div>
      </div>`;
  };

  return `
    <section class="drawer${drawerOpen ? ' open' : ''}" id="settings-drawer">
      <div class="drawer-section-title">Quick Update · Gemini</div>
      ${snapshotFields('g', p.timelines.gemini)}

      <div class="drawer-section-title">Quick Update · Claude &amp; GPT</div>
      ${snapshotFields('c', p.timelines.claude)}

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

  const { config } = payload;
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
        <button class="icon-btn${drawerOpen ? ' active' : ''}" id="settings-toggle" type="button" title="Update Snapshot &amp; Settings" aria-label="Update Snapshot &amp; Settings">
          ${SETTINGS_SVG}
        </button>
      </div>
    </div>

    <div class="cards-grid">
      ${renderPoolCard('gemini', payload)}
      ${renderPoolCard('claude', payload)}
    </div>

    ${renderDrawer(payload)}

    <div class="global-summary-strip">
      <span>Hours: ${formatHour(config.workStartHour)}–${formatHour(config.workEndHour)} · Reserve: ${config.reservePct}%</span>
      <div class="controls-right">
        <button class="icon-btn${isRefreshing ? ' spinning' : ''}" id="refresh-toggle-bottom" type="button" title="Refresh Quota" aria-label="Refresh Quota">
          ${REFRESH_SVG}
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

    const snapshotArgs: Partial<Record<PoolId, Record<string, number>>> = {};
    for (const [pool, prefix] of [['gemini', 'g'], ['claude', 'c']] as const) {
      const fields = [
        ['weeklyLeft', 'weekly'], ['resetDays', 'rdays'],
        ['resetHours', 'rhours'], ['fiveHourLeft', '5h'],
      ].map(([key, suffix]) => ({
        key,
        el: root.querySelector<HTMLInputElement>(`#${prefix}-${suffix}`),
      }));
      if (!fields.some(({ el }) => el && el.value !== el.defaultValue)) continue;
      const values: Record<string, number> = {};
      for (const { key, el } of fields) {
        if (!el) return;
        el.required = true;
        if (!el.reportValidity()) return;
        values[key] = el.valueAsNumber;
      }
      snapshotArgs[pool] = values;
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
      if (Object.keys(snapshotArgs).length) {
        await app.callServerTool({ name: 'update_usage_snapshot', arguments: snapshotArgs });
      }

      const res = await app.callServerTool({
        name: 'save_config',
        arguments: {
          ...payload.config,
          workStartHour,
          workEndHour,
          reservePct,
          holidays,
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

void init();
