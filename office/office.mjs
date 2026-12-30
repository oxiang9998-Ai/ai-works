/**
 * office.mjs — 多AI工作台·可视化 工位交互组件 (office03, AI工作员-03)
 *
 * Zero-dependency native browser ESM. Pair with office.css (scoped styles).
 *
 *   import { mountOffice } from './office.mjs';
 *   const office = mountOffice(root, { anchors, workers, theme, onSelect });
 *   office.update({ workers, theme });   // partial patch
 *   office.destroy();
 *
 * Options:
 *   anchors   { [deskId]: { x, y } } normalized screen-center coordinates,
 *             origin top-left. Coordinates are used as given (only finite
 *             values are accepted; rendering clamps to the stage).
 *   workers   Array<{ deskId, name, status, task }>.
 *             status: 'idle' | 'working' | 'rest' | 'review' | 'blocked'.
 *             idle/working/rest play the same-named sprite row; review and
 *             blocked play the idle row plus an independent badge.
 *   theme     'day' | 'night' (default 'day').
 *   onSelect  (deskId) => void, called on click and keyboard selection.
 *   backgrounds  Optional { day, night } image URLs.
 *             Default: 'office-day.png' / 'office-night.png'.
 *   spriteUrl Optional function (deskId) => url, or template string with
 *             '{deskId}'. Default: 'assets/{deskId}.png' (1024x768 sheet,
 *             4 cols x 3 rows of 256px frames; rows idle/working/rest,
 *             4-frame loop at 4fps, displayed 128x128 at 1920 stage width,
 *             frame center aligned to the anchor, no extra offset).
 *   reducedMotion  Optional boolean; true freezes sprite animation.
 *             The CSS also honors prefers-reduced-motion on its own.
 *
 * Behavior:
 *   - Desks are bound by deskId and drawn in ascending anchor-y order.
 *   - The stage keeps a 16:9 ratio and scales proportionally; sprite size
 *     is 128/1920 of stage width at every size.
 *   - Click, Enter/Space, or arrow keys select a desk; an overlay shows
 *     name, task and status. Escape closes the overlay.
 *   - Missing sprite or background images degrade to lightweight
 *     placeholders; desks stay clickable.
 *   - Worker text is only ever written via textContent (never innerHTML),
 *     so untrusted names/tasks cannot inject markup.
 *   - Duplicate deskIds keep the first worker; workers without a valid
 *     anchor are skipped.
 *   - update() merges a partial patch and re-renders, preserving the
 *     selection when the desk still exists. destroy() removes the DOM
 *     and listeners; later update()/select() calls are no-ops, and the
 *     same root can be mounted again.
 */

const STATUS_LABELS = {
  idle: '待命',
  working: '工作中',
  rest: '休息',
  review: '待验收',
  blocked: '阻塞',
};

const ROW_BY_STATUS = {
  idle: 'idle',
  working: 'working',
  rest: 'rest',
  review: 'idle',
  blocked: 'idle',
};

const DEFAULT_BACKGROUNDS = { day: 'office-day.png', night: 'office-night.png' };

function cssUrl(url) {
  return `url(${JSON.stringify(String(url))})`;
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

export function mountOffice(root, options = {}) {
  if (!root || typeof root.appendChild !== 'function') {
    throw new TypeError('mountOffice: root must be a DOM element');
  }
  const doc = root.ownerDocument || globalThis.document;

  const state = {
    anchors: options.anchors || {},
    workers: Array.isArray(options.workers) ? options.workers : [],
    theme: options.theme === 'night' ? 'night' : 'day',
    onSelect: typeof options.onSelect === 'function' ? options.onSelect : null,
    backgrounds: { ...DEFAULT_BACKGROUNDS, ...(options.backgrounds || {}) },
    spriteUrl: options.spriteUrl ?? 'assets/{deskId}.png',
    reducedMotion: options.reducedMotion === true,
  };

  let destroyed = false;
  let selectedDeskId = null;
  let deskElements = new Map(); // deskId -> { button, worker }
  const imageState = new Map(); // url -> 'loading' | 'ok' | 'missing'

  const container = doc.createElement('div');
  container.className = 'ai-worker-office';
  const stage = doc.createElement('div');
  stage.className = 'ai-worker-office__stage';
  const overlay = doc.createElement('div');
  overlay.className = 'ai-worker-office__overlay';
  overlay.setAttribute('role', 'status');
  overlay.hidden = true;
  const overlayName = doc.createElement('div');
  overlayName.className = 'ai-worker-office__overlay-name';
  const overlayTask = doc.createElement('div');
  overlayTask.className = 'ai-worker-office__overlay-task';
  const overlayStatus = doc.createElement('div');
  overlayStatus.className = 'ai-worker-office__overlay-status';
  const overlayProgress = doc.createElement('div');
  overlayProgress.className = 'ai-worker-office__overlay-progress';
  const overlayProgressBar = doc.createElement('span');
  overlayProgressBar.className = 'ai-worker-office__overlay-progress-bar';
  const overlayProgressText = doc.createElement('span');
  overlayProgressText.className = 'ai-worker-office__overlay-progress-text';
  overlayProgress.append(overlayProgressBar, overlayProgressText);
  overlay.append(overlayName, overlayTask, overlayStatus, overlayProgress);
  container.appendChild(stage);
  root.appendChild(container);

  function spriteUrlFor(deskId) {
    const source = state.spriteUrl;
    if (typeof source === 'function') return source(deskId);
    if (typeof source === 'string') return source.replaceAll('{deskId}', deskId);
    return '';
  }

  function probeImage(url, onResult) {
    if (!url) {
      onResult('missing');
      return;
    }
    const known = imageState.get(url);
    if (known === 'ok' || known === 'missing') {
      onResult(known);
      return;
    }
    if (typeof Image === 'undefined') {
      onResult('ok'); // Non-browser host: assume the asset exists.
      return;
    }
    if (known === 'loading') {
      // Another desk is already probing this URL; poll via microtask chain
      // is overkill — re-check on next render by leaving state unsettled.
      onResult('loading');
      return;
    }
    imageState.set(url, 'loading');
    const img = new Image();
    img.onload = () => {
      imageState.set(url, 'ok');
      if (!destroyed) render();
    };
    img.onerror = () => {
      imageState.set(url, 'missing');
      if (!destroyed) render();
    };
    img.src = url;
    onResult('loading');
  }

  function validAnchor(deskId) {
    const anchor = state.anchors ? state.anchors[deskId] : null;
    if (!anchor) return null;
    const { x, y } = anchor;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x: clamp01(x), y: clamp01(y) };
  }

  function visibleWorkers() {
    const seen = new Set();
    const list = [];
    for (const worker of state.workers) {
      if (!worker || typeof worker.deskId !== 'string' || seen.has(worker.deskId)) continue;
      const anchor = validAnchor(worker.deskId);
      if (!anchor) continue;
      seen.add(worker.deskId);
      list.push({ worker, anchor });
    }
    list.sort((a, b) => a.anchor.y - b.anchor.y || a.anchor.x - b.anchor.x);
    return list;
  }

  function renderOverlay() {
    const entry = selectedDeskId ? deskElements.get(selectedDeskId) : null;
    if (!entry) {
      overlay.hidden = true;
      return;
    }
    const { worker, anchor } = entry;
    overlayName.textContent = worker.name ? String(worker.name) : worker.deskId;
    overlayTask.textContent = worker.task ? String(worker.task) : '—';
    overlayStatus.textContent =
      `${worker.deskId} · ${STATUS_LABELS[worker.status] || String(worker.status || 'idle')}`;
    const progress = Number.isFinite(worker.progress)
      ? Math.min(100, Math.max(0, Math.round(worker.progress)))
      : null;
    overlayProgress.hidden = progress === null;
    if (progress !== null) {
      overlayProgressBar.style.width = `${progress}%`;
      overlayProgressText.textContent = `进度 ${progress}%`;
    }
    overlay.style.left = `${(anchor.x * 100).toFixed(4)}%`;
    overlay.style.top = `${(anchor.y * 100).toFixed(4)}%`;
    overlay.classList.toggle('is-below', anchor.y < 0.28);
    overlay.classList.toggle('is-left', anchor.x < 0.18);
    overlay.classList.toggle('is-right', anchor.x > 0.82);
    overlay.hidden = false;
  }

  function render() {
    if (destroyed) return;
    container.dataset.theme = state.theme;
    container.classList.toggle('is-reduced-motion', state.reducedMotion);

    // Background may be a fallback chain, e.g. [v2, original]: use the
    // first entry not known missing, probe it, re-render on failure.
    const bgCandidates = [].concat(state.backgrounds[state.theme] || []).filter(Boolean);
    const backgroundUrl = bgCandidates.find((url) => imageState.get(url) !== 'missing') || '';
    stage.style.backgroundImage = backgroundUrl ? cssUrl(backgroundUrl) : '';
    stage.classList.toggle('is-bg-missing', bgCandidates.length > 0 && !backgroundUrl);
    if (backgroundUrl) {
      probeImage(backgroundUrl, (result) => {
        if (result === 'missing' && bgCandidates.length > 1 && !destroyed) render();
        else stage.classList.toggle('is-bg-missing', result === 'missing');
      });
    }

    const entries = visibleWorkers();
    deskElements = new Map();
    const nodes = [];

    entries.forEach(({ worker, anchor }, index) => {
      const status = typeof worker.status === 'string' ? worker.status : 'idle';
      const row = ROW_BY_STATUS[status] || 'idle';

      const button = doc.createElement('button');
      button.type = 'button';
      button.className = 'ai-worker-office__desk';
      button.dataset.deskId = worker.deskId;
      button.dataset.status = status;
      button.style.left = `${(anchor.x * 100).toFixed(4)}%`;
      button.style.top = `${(anchor.y * 100).toFixed(4)}%`;
      button.style.zIndex = String(10 + index);
      button.setAttribute(
        'aria-label',
        `${worker.name ? String(worker.name) : worker.deskId}，${STATUS_LABELS[status] || status}`,
      );
      button.setAttribute('aria-pressed', worker.deskId === selectedDeskId ? 'true' : 'false');
      button.classList.toggle('is-selected', worker.deskId === selectedDeskId);

      const sprite = doc.createElement('span');
      sprite.className = 'ai-worker-office__sprite';
      sprite.dataset.row = row;
      const url = spriteUrlFor(worker.deskId);
      if (url) sprite.style.backgroundImage = cssUrl(url);
      button.appendChild(sprite);

      const placeholder = doc.createElement('span');
      placeholder.className = 'ai-worker-office__placeholder';
      placeholder.textContent = worker.deskId.replace(/^desk0?/, '') || '?';
      placeholder.hidden = true;
      button.appendChild(placeholder);

      probeImage(url, (result) => {
        const missing = result === 'missing';
        button.classList.toggle('is-missing', missing);
        placeholder.hidden = !missing;
        sprite.hidden = missing;
      });

      if (status === 'review' || status === 'blocked' || !STATUS_LABELS[status]) {
        const badge = doc.createElement('span');
        badge.className = `ai-worker-office__badge ai-worker-office__badge--${status === 'blocked' ? 'blocked' : 'review'}`;
        badge.textContent = STATUS_LABELS[status] || status;
        button.appendChild(badge);
      }

      deskElements.set(worker.deskId, { button, worker, anchor });
      nodes.push(button);
    });

    if (selectedDeskId && !deskElements.has(selectedDeskId)) selectedDeskId = null;
    stage.replaceChildren(...nodes, overlay);
    renderOverlay();
  }

  function select(deskId, { focus = false, notify = true } = {}) {
    if (destroyed || !deskElements.has(deskId)) return;
    selectedDeskId = deskId;
    for (const [id, entry] of deskElements) {
      const active = id === deskId;
      entry.button.classList.toggle('is-selected', active);
      entry.button.setAttribute('aria-pressed', active ? 'true' : 'false');
      if (active && focus && typeof entry.button.focus === 'function') entry.button.focus();
    }
    renderOverlay();
    if (notify && state.onSelect) state.onSelect(deskId);
  }

  function deskIdFromEvent(event) {
    let node = event ? event.target : null;
    while (node && node !== stage) {
      if (node.dataset && node.dataset.deskId) return node.dataset.deskId;
      node = node.parentNode;
    }
    return null;
  }

  function onClick(event) {
    const deskId = deskIdFromEvent(event);
    if (deskId) select(deskId);
  }

  function onKeydown(event) {
    if (!event) return;
    if (event.key === 'Escape') {
      selectedDeskId = null;
      for (const entry of deskElements.values()) {
        entry.button.classList.toggle('is-selected', false);
        entry.button.setAttribute('aria-pressed', 'false');
      }
      renderOverlay();
      return;
    }
    const order = [...deskElements.keys()];
    if (!order.length) return;
    const current = deskIdFromEvent(event) || selectedDeskId;
    const index = current ? order.indexOf(current) : -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault?.();
      select(order[(index + 1 + order.length) % order.length], { focus: true });
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault?.();
      select(order[(index - 1 + order.length) % order.length], { focus: true });
    }
    // Enter/Space activate the focused <button> natively and arrive as click.
  }

  stage.addEventListener('click', onClick);
  stage.addEventListener('keydown', onKeydown);
  render();

  return {
    update(patch = {}) {
      if (destroyed || !patch || typeof patch !== 'object') return;
      if ('anchors' in patch) state.anchors = patch.anchors || {};
      if ('workers' in patch) state.workers = Array.isArray(patch.workers) ? patch.workers : [];
      if ('theme' in patch) state.theme = patch.theme === 'night' ? 'night' : 'day';
      if ('onSelect' in patch) {
        state.onSelect = typeof patch.onSelect === 'function' ? patch.onSelect : null;
      }
      if ('backgrounds' in patch) {
        state.backgrounds = { ...DEFAULT_BACKGROUNDS, ...(patch.backgrounds || {}) };
      }
      if ('spriteUrl' in patch) state.spriteUrl = patch.spriteUrl;
      if ('reducedMotion' in patch) state.reducedMotion = patch.reducedMotion === true;
      render();
    },
    select(deskId) {
      select(deskId);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stage.removeEventListener('click', onClick);
      stage.removeEventListener('keydown', onKeydown);
      container.remove();
      deskElements = new Map();
      selectedDeskId = null;
    },
  };
}
