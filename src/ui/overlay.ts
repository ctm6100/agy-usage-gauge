import type { ColorMode, StructuredGaugePayload } from '../core/types';
import { updateTimelineClock } from '../core/pacing';
import { renderContextCard } from './context-card';
import { tickNanoBananaAgeElements } from './nano-banana-row';
import { formatFiveHourCountdown, renderDedicatedPool, renderPoolCard } from './pool-cards';

declare const __GAUGE_OVERLAY_CSS__: string;

interface Overlay {
  heartbeat(): { open: boolean; revision: number };
  update(payload: StructuredGaugePayload): void;
  dispose(): void;
}

declare global {
  interface Window { __agyUsageGaugeOverlay?: Overlay }
}

if (!window.__agyUsageGaugeOverlay) {
  let host: HTMLElement | null = null;
  let content: HTMLElement | null = null;
  let latestPayload: StructuredGaugePayload | null = null;
  let visiblePayload: StructuredGaugePayload | null = null;
  let modeOverride: ColorMode | null = null;
  let contextDetailsOpen = false;
  let renderedMinute = -1;
  let anchor: Element | null = null;
  let aboveModelMenu = false;
  let anchorTop = 0;
  let revision = 0;
  let lastHeartbeat = Date.now();
  let clickSequence = 0;

  const close = () => {
    host?.remove();
    host = null;
    content = null;
    visiblePayload = null;
    anchor = null;
  };

  const position = () => {
    if (!host || !anchor) return;
    const anchorRect = anchor.getBoundingClientRect();
    const width = Math.min(360, window.innerWidth - 16);
    let targetRect = anchorRect;
    if (aboveModelMenu) {
      const menuId = anchor.getAttribute('aria-controls');
      const menu = menuId ? document.getElementById(menuId) : null;
      targetRect = menu?.getClientRects().length ? menu.getBoundingClientRect() : anchorRect;
      const available = targetRect.top - 16;
      const sideFits = targetRect.left >= width + 16 || targetRect.right + width + 16 <= window.innerWidth;
      if (available >= 120 || (available >= 48 && !sideFits)) {
        host.style.setProperty('--overlay-max-height', `${available}px`);
        host.style.left = `${Math.max(8, Math.min(targetRect.left, window.innerWidth - width - 8))}px`;
        const height = host.getBoundingClientRect().height;
        host.style.top = `${Math.max(8, targetRect.top - height - 8)}px`;
        return;
      }
    }
    host.style.setProperty('--overlay-max-height', `${Math.max(0, window.innerHeight - 16)}px`);
    const left = targetRect.left >= width + 16 ? targetRect.left - width - 8 : Math.min(targetRect.right + 8, window.innerWidth - width - 8);
    host.style.left = `${Math.max(8, left)}px`;
    const height = host.getBoundingClientRect().height;
    host.style.top = `${Math.max(8, Math.min(aboveModelMenu ? targetRect.top : anchorTop, window.innerHeight - height - 8))}px`;
  };

  const open = (opener: Element, modelMenu: boolean) => {
    close();
    anchor = opener;
    aboveModelMenu = modelMenu;
    host = document.createElement('div');
    host.setAttribute('data-agy-usage-gauge-overlay', '');
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = __GAUGE_OVERLAY_CSS__;
    shadow.append(style);
    const container = document.createElement('div');
    container.className = 'overlay-container';
    const heading = document.createElement('div');
    heading.className = 'overlay-heading';
    heading.textContent = 'Usage Gauge';
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'overlay-close';
    closeButton.textContent = '×';
    closeButton.setAttribute('aria-label', 'Close usage gauge');
    closeButton.addEventListener('click', close);
    heading.append(closeButton);
    content = document.createElement('div');
    content.className = 'overlay-content';
    content.textContent = 'No cached usage available; refreshing…';
    container.append(heading, content);
    shadow.append(container);
    document.body.append(host);
    anchorTop = opener.getBoundingClientRect().top;
    if (latestPayload) {
      visiblePayload = latestPayload;
      render(latestPayload);
    }
    position();
    if (modelMenu) window.requestAnimationFrame(position);
    revision += 1;
  };

  const onClick = (event: MouseEvent) => {
    const path = event.composedPath();
    if (host && path.includes(host)) return;
    const sequence = ++clickSequence;
    const model = path.find((node): node is Element => node instanceof Element &&
      node.getAttribute('aria-label')?.startsWith('Select model, current:') === true &&
      node.getAttribute('aria-haspopup') === 'menu');
    if (model) {
      window.requestAnimationFrame(() => {
        if (sequence !== clickSequence) return;
        if (model.getAttribute('aria-expanded') === 'true') open(model, true);
        else close();
      });
      return;
    }
    const label = path.find((node): node is Element => {
      if (!(node instanceof Element)) return false;
      const label = node.getAttribute('aria-label')?.trim() || node.textContent?.trim();
      return label === 'View Usage';
    });
    const usage = label?.closest('button,[role="button"],[role="menuitem"],[data-radix-collection-item]');
    if (usage) open(usage, false);
    else close();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') { clickSequence += 1; close(); }
  };
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', position);

  const render = (payload: StructuredGaugePayload) => {
    if (!content) return;
    payload = updateTimelineClock(payload);
    renderedMinute = Math.floor(Date.now() / 60_000);
    const mode = modeOverride ?? payload.config.colorMode;
    content.innerHTML = renderContextCard(payload.context, { detailsOpen: contextDetailsOpen }) +
      (['gemini', 'claude'] as const).map((id) =>
        renderPoolCard(id, payload.pools[id], payload.timelines[id], mode, payload),
      ).join('') + payload.dedicatedPools.map((pool) =>
        renderDedicatedPool(pool, payload, mode),
      ).join('');
    content.querySelectorAll<HTMLButtonElement>('[data-toggle-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const current = modeOverride ?? visiblePayload?.config.colorMode ?? 'remaining';
        modeOverride = current === 'remaining' ? 'used' : 'remaining';
        if (visiblePayload) render(visiblePayload);
      });
    });
    content.querySelectorAll<HTMLDetailsElement>('.context-details').forEach((details) => {
      details.addEventListener('toggle', () => {
        contextDetailsOpen = Boolean(details.open);
        position();
      });
    });
    position();
  };

  const countdownTimer = window.setInterval(() => {
    if (!content) return;
    const nowMs = Date.now();
    let nbExpired = false;
    content.querySelectorAll<HTMLElement>('[data-five-hour-reset]').forEach((el) => {
      const text = formatFiveHourCountdown(el.dataset.fiveHourReset, nowMs);
      const label = el.querySelector('.five-hour-timer-text');
      if (text === null) {
        el.style.display = 'none';
        if (el.dataset.nbReset === '1') nbExpired = true;
      } else if (label) label.textContent = text;
    });
    if (tickNanoBananaAgeElements(content, nowMs)) nbExpired = true;
    if (nbExpired && visiblePayload) {
      visiblePayload = { ...visiblePayload, now: new Date(nowMs).toISOString() };
      render(visiblePayload);
    }
  }, 1_000);

  const timer = window.setInterval(() => {
    if (Date.now() - lastHeartbeat > 15_000) window.__agyUsageGaugeOverlay?.dispose();
    else if (visiblePayload && Math.floor(Date.now() / 60_000) !== renderedMinute) render(visiblePayload);
  }, 5_000);
  window.__agyUsageGaugeOverlay = {
    heartbeat: () => {
      lastHeartbeat = Date.now();
      if (aboveModelMenu && (!anchor?.isConnected || anchor.getAttribute('aria-expanded') !== 'true')) close();
      return { open: !!host?.isConnected, revision };
    },
    update: (payload) => {
      latestPayload = {
        ...payload,
        source: payload.source === 'unavailable' ? 'unavailable' : 'cached',
        freshBuckets: undefined,
        poolSources: {
          gemini: payload.pools.gemini.capturedAt ? 'cached' : 'unavailable',
          claude: payload.pools.claude.capturedAt ? 'cached' : 'unavailable',
        },
      };
      if (content) {
        visiblePayload = payload;
        render(payload);
      }
    },
    dispose: () => {
      close();
      window.clearInterval(timer);
      window.clearInterval(countdownTimer);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', position);
      delete window.__agyUsageGaugeOverlay;
    },
  };
}
