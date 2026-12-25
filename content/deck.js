// The deck: replaces x.com/home with a sidebar and a row of lightweight native
// TweetDeck columns powered by BH.api + BH.render, falling back seamlessly to
// optimized X iframes for encrypted Messages, Compose, and interactive X views.
BH.startDeck = async () => {
  // Replace X's page before any of it loads. This has to be document.open() and not
  // window.stop(): after a stop the browser keeps waiting for X's stylesheet and
  // never paints, and it also ignores a later document.open().
  document.open();
  document.write('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Birdhouse</title></head><body></body></html>');
  document.close();
  const root = document.documentElement;
  root.dataset.bh = 'deck';

  const LOOK_EVERY = 30;
  const SPACING = { search: 36, home: 10, user: 8, list: 4, notifications: 2, mentions: 2 };
  const OTHER_SPACING = 120;
  const LIMITED_FOR = 5 * 60 * 1000;
  const RELOAD_AFTER = 5 * 60 * 1000;
  const REVEAL_ANYWAY_AFTER = 9000;
  const REST_AFTER = 20 * 1000;
  const COMPOSE_IDLE_DROP = 4000;
  const MAX_COLUMN_ITEMS = 120;
  const MAX_SEEN_IDS = 1500;
  const MAX_PENDING_ITEMS = 200;
  const BURST = 10;             // this many new Tweets in one look may not be all of them
  const PAGE_END_EVERY = 40;    // how far down the newest known page end may drift
  const INITIAL_RENDER = 20;
  const RENDER_STEP = 20;
  const MAX_DOM_AT_TOP = 36;

  let { settings, columns } = await BH.loadState();
  let myHandle = '';
  let unloading = false;
  addEventListener('pagehide', () => { unloading = true; });
  addEventListener('pageshow', () => { unloading = false; });
  const views = new Map();       // column id -> view
  const frames = new Map();      // iframe element -> { onMessage, timer }
  const frameByWin = new Map();  // contentWindow -> { frame, onMessage }

  // ---------------------------------------------------------------- helpers

  const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (key in node && key !== 'list' && key !== 'form') node[key] = value;
      else node.setAttribute(key, value === true ? '' : value);
    }
    node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return node;
  };
  const iconButton = (icon, label, onclick, extra = {}) =>
    el('button', { type: 'button', title: label, 'aria-label': label, onclick, ...extra }, BH.icon(icon));

  // chrome.storage hands objects back with their keys sorted, so compare without key order.
  const stableJson = (value) => JSON.stringify(value, (_, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));

  let savesInFlight = 0;
  const save = async () => {
    savesInFlight++;
    try {
      await chrome.storage.local.set({ settings, columns });
    } catch (error) {
      console.error('Birdhouse could not save:', error);
      showNotice('Birdhouse was updated. Reload this page to keep your changes.', 'Reload', () => location.reload());
    } finally {
      savesInFlight--;
    }
  };
  const newId = () => crypto.randomUUID().slice(0, 8);
  const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  const columnTitle = (column) => {
    const { type, opts } = column;
    if (type === 'user') return { title: 'User', sub: `@${opts.handle}` };
    if (type === 'search') return { title: 'Search', sub: opts.query };
    if (type === 'list') return { title: opts.name || 'List', sub: opts.name ? 'List' : '' };
    return { title: BH.TYPES[type].label, sub: myHandle && type !== 'trending' ? `@${myHandle}` : '' };
  };

  // ----------------------------------------------------------------- frames

  function makeFrame(ctx, path, title, onMessage) {
    const frame = el('iframe', { title, allow: 'autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture; web-share' });
    // Keep user settings & muted words out of window.name (readable by X's MAIN-world JS);
    // frame.js loads settings/opts privately from chrome.storage.local in the isolated world.
    const safeCtx = { role: ctx.role, type: ctx.type, ...(ctx.id ? { id: ctx.id } : {}) };
    frame.name = `bh:${JSON.stringify(safeCtx)}`;
    frame.src = path;
    frames.set(frame, { onMessage, timer: 0 });
    return frame;
  }
  function trackFrameWindow(frame) {
    const entry = frames.get(frame);
    if (entry && frame.contentWindow) frameByWin.set(frame.contentWindow, { frame, onMessage: entry.onMessage });
  }
  function dropFrame(frame) {
    if (!frame) return;
    const entry = frames.get(frame);
    if (entry?.timer) clearTimeout(entry.timer);
    frames.delete(frame);
    try { if (frame.contentWindow) frameByWin.delete(frame.contentWindow); } catch { /* detached */ }
    // Navigating to about:blank before removal lets Chromium reclaim V8/Blink immediately.
    try { frame.src = 'about:blank'; } catch { /* ignore */ }
    frame.remove();
  }
  const tell = (frame, type, data = {}) => {
    if (!frame?.contentWindow) return;
    frame.contentWindow.postMessage({ bh: 1, type, ...data }, location.origin);
  };
  const setFrameVisible = (frame, visible) => {
    if (!frame) return;
    frame.classList.toggle('is-occluded', !visible);
    tell(frame, 'visibility', { visible });
  };

  addEventListener('message', (event) => {
    if (event.origin !== location.origin || event.data?.bh !== 1) return;
    let entry = frameByWin.get(event.source);
    if (!entry) {
      for (const [frame, info] of frames) {
        if (frame.contentWindow !== event.source) continue;
        entry = { frame, onMessage: info.onMessage };
        frameByWin.set(event.source, entry);
        break;
      }
    }
    if (!entry) return;
    if (event.data.type === 'key') pressKey(event.data.key, entry.frame);
    else entry.onMessage(event.data, entry.frame);
  });

  // Push config diffs directly to live iframes (zero per-iframe storage IPC storms).
  function syncFramesConfig(onlyView = null) {
    const targets = onlyView ? [onlyView] : [...views.values()];
    for (const view of targets) {
      if (view.frame) tell(view.frame, 'config', { settings, opts: view.column.opts });
      for (const p of view.panels) if (p.frame) tell(p.frame, 'config', { settings });
    }
    if (!onlyView && compose.frame) tell(compose.frame, 'config', { settings });
  }

  // Serialized iframe loader (only used for Messages or fallback iframes).
  const queue = [];
  let busy = false;
  async function enqueue(task) {
    queue.push(task);
    if (busy) return;
    busy = true;
    while (queue.length) {
      queue.shift()();
      await new Promise((r) => setTimeout(r, 150));
    }
    busy = false;
  }

  // ---------------------------------------------------------------- columns

  const isNativeColumn = (column) => !settings.useFrames && BH.NATIVE_TYPES.has(column.type) && !views.get(column.id)?.forceIframe;

  function createColumn(column) {
    const type = BH.TYPES[column.type];
    const view = {
      column,
      mode: !settings.useFrames && BH.NATIVE_TYPES.has(column.type) ? 'native' : 'iframe',
      forceIframe: false,
      frame: null,
      loading: null,
      feed: null,
      newBar: null,
      items: [],
      seenIds: new Set(),
      pendingItems: [],
      pendingRestart: false, // pendingItems don't reach down to items, so they replace them
      renderLimit: INITIAL_RENDER,
      renderedIndex: 0,
      topCursor: '',
      bottomCursor: '',
      loadingMore: false,
      fetching: false,
      reqGen: 0,
      loadedOnce: false,
      lastTouch: 0,
      selectedIdx: -1,
      atTop: true,
      waiting: false,
      touched: Date.now(),
      lookAt: 0,
      panels: [],
      strayed: false,
      onScreen: false,
      farSince: 0,
      resting: false,
      navButton: null,
    };

    view.titleText = el('span', { class: 'bh-title-text' });
    view.titleSub = el('span', { class: 'bh-title-sub' });
    view.backButton = iconButton('back', 'Back to column', () => { view.strayed = false; load(view); }, { class: 'bh-head-button', hidden: true });
    view.optionsButton = iconButton('sliders', 'Column options', () => toggleOptions(view), { class: 'bh-head-button', 'aria-expanded': 'false' });
    view.handle = el('span', { class: 'bh-grip', title: 'Drag to move this column', onpointerdown: (e) => startDrag(e, view) });
    view.head = el('header', { class: 'bh-column-head' },
      el('span', { class: 'bh-number', 'aria-hidden': 'true' }),
      view.handle,
      view.backButton,
      el('button', { class: 'bh-title', type: 'button', title: 'Scroll to top', onclick: () => toTop(view) },
        BH.icon(type.icon), view.titleText, view.titleSub),
      view.optionsButton);
    view.options = el('div', { class: 'bh-options', hidden: true });
    view.spinner = el('div', { class: 'bh-spinner', role: 'status', 'aria-label': 'Loading' });
    view.body = el('div', { class: 'bh-column-body' }, view.spinner);
    view.root = el('section', {
      class: 'bh-column', id: `bh-col-${column.id}`, tabIndex: -1,
      dataset: { id: column.id, bhMedia: column.opts.media || 'medium' },
    }, view.head, view.options, view.body);
    views.set(column.id, view);
    paintTitle(view);
    onScreen.observe(view.root);
    nearby.observe(view.root);
    return view;
  }

  function paintTitle(view) {
    const { title, sub } = columnTitle(view.column);
    view.titleText.textContent = title;
    view.titleSub.textContent = sub;
    view.root.setAttribute('aria-label', [title, sub].filter(Boolean).join(' '));
  }

  function makeRenderCallbacks(view) {
    return {
      openPath: (path) => openPanel(view, path),
      openInteractive: (path) => openPanel(view, path, { interactive: true }),
      openPhotos: (data) => openPhotos(data, view),
      openCompose: (replyTo) => openCompose(replyTo),
      openComposeQuote: (tweetUrl) => openCompose('', tweetUrl),
      onDelete: (tweetId) => {
        const rm = (arr) => {
          const i = arr.findIndex((it) => it.id === tweetId);
          if (i > 0) arr[i - 1].cursorAfter ||= arr[i].cursorAfter;
          if (i >= 0) arr.splice(i, 1);
          return i >= 0;
        };
        for (const v of views.values()) {
          if (rm(v.items) && v.renderedIndex > 0) v.renderedIndex--;
          if (rm(v.pendingItems)) {
            updateNewBar(v);
            setState(v, { atTop: v.atTop, waiting: countVisiblePending(v) > 0 });
          }
          if (v !== view && v.feed) {
            v.feed.querySelector(`.bh-tweet[data-id="${CSS.escape(tweetId)}"]`)?.remove();
          }
          for (const p of v.panels) {
            rm(p.items);
            if (v !== view && p.feed) {
              p.feed.querySelector(`.bh-tweet[data-id="${CSS.escape(tweetId)}"]`)?.remove();
            }
          }
        }
      },
      notify: (text) => showNotice(text),
    };
  }

  // ------------------------------------------------ native column rendering

  function ensureFeed(view) {
    if (view.feed) return view.feed;
    view.newBar = el('button', {
      type: 'button', class: 'bh-new-bar', hidden: true,
      onclick: () => flushPending(view, true),
    });
    view.feed = el('div', {
      class: 'bh-feed',
      onpointermove: () => { view.lastTouch = performance.now(); },
      onwheel: () => { view.lastTouch = performance.now(); },
      onscroll: () => onFeedScroll(view),
    }, view.newBar);
    view.body.append(view.feed);
    return view.feed;
  }

  function onFeedScroll(view) {
    if (!view.feed) return;
    const top = view.feed.scrollTop < 30;
    if (top !== view.atTop) {
      setState(view, { atTop: top, waiting: countVisiblePending(view) > 0 });
      if (top && settings.stream && view.pendingItems.length > 0 && String(getSelection()) === '') {
        flushPending(view, false);
      }
    }
    // Progressive render from already-fetched items first, then fetch next page.
    const remaining = view.feed.scrollHeight - view.feed.scrollTop - view.feed.clientHeight;
    if (remaining < 450) {
      if (view.renderedIndex < view.items.length) {
        appendRenderedBatch(view, RENDER_STEP);
      } else if (view.bottomCursor && !view.loadingMore && !view.fetching) {
        loadMoreNative(view);
      }
    }
  }

  function appendRenderedBatch(view, limit) {
    if (!view.feed || view.renderedIndex >= view.items.length) return 0;
    const cb = makeRenderCallbacks(view);
    const exclude = BH.render.parseExclude(view.column.opts);
    const applyTimeline = BH.TWEET_TYPES.has(view.column.type);
    const frag = document.createDocumentFragment();
    let added = 0;
    while (view.renderedIndex < view.items.length && added < limit) {
      const item = view.items[view.renderedIndex++];
      if (!BH.render.matchesFilter(item, view.column.opts, settings, exclude, applyTimeline)) continue;
      const node = BH.render.renderItem(item, cb, settings);
      if (node) { frag.append(node); added++; }
    }
    if (added) {
      view.renderLimit += added;
      view.feed.append(frag);
    }
    return added;
  }

  function renderNativeItems(view, { preserveScroll = false } = {}) {
    const feed = ensureFeed(view);
    const prevScroll = preserveScroll ? feed.scrollTop : 0;
    const targetCount = preserveScroll ? Math.max(INITIAL_RENDER, view.renderLimit) : INITIAL_RENDER;
    view.renderLimit = targetCount;
    view.renderedIndex = 0;

    const cb = makeRenderCallbacks(view);
    const exclude = BH.render.parseExclude(view.column.opts);
    const applyTimeline = BH.TWEET_TYPES.has(view.column.type);

    const frag = document.createDocumentFragment();
    frag.append(view.newBar);

    let count = 0;
    while (view.renderedIndex < view.items.length && count < targetCount) {
      const item = view.items[view.renderedIndex++];
      if (!BH.render.matchesFilter(item, view.column.opts, settings, exclude, applyTimeline)) continue;
      const node = BH.render.renderItem(item, cb, settings);
      if (node) { frag.append(node); count++; }
    }
    if (!count && view.loadedOnce) {
      frag.append(el('div', { class: 'bh-feed-status' },
        el('p', {}, view.items.length ? 'All Tweets are hidden by this column’s filters.' : 'Nothing to show here yet.'),
        el('button', { type: 'button', class: 'bh-link', onclick: () => load(view) }, BH.icon('refresh'), 'Refresh')));
    }
    feed.replaceChildren(frag);
    if (preserveScroll) feed.scrollTop = prevScroll;
    if (view.selectedIdx >= 0) selectItem(view, view.selectedIdx, false);
  }

  function countVisiblePending(view) {
    if (!view.pendingItems.length) return 0;
    const exclude = BH.render.parseExclude(view.column.opts);
    const applyTimeline = BH.TWEET_TYPES.has(view.column.type);
    let n = 0;
    for (const it of view.pendingItems) {
      if (BH.render.matchesFilter(it, view.column.opts, settings, exclude, applyTimeline)) n++;
    }
    return n;
  }

  function updateNewBar(view) {
    if (!view.newBar) return;
    const n = countVisiblePending(view);
    if (n > 0) {
      const w = BH.render.word(n === 1 ? 'tweet' : 'tweets', settings.twitterWords);
      view.newBar.textContent = `Show ${n} new ${w}`;
      view.newBar.hidden = false;
    } else {
      view.newBar.hidden = true;
    }
  }

  function rememberSeen(view, id) {
    if (!id) return;
    view.seenIds.add(id);
    if (view.seenIds.size > MAX_SEEN_IDS) {
      const oldest = view.seenIds.values().next().value;
      view.seenIds.delete(oldest);
    }
  }

  function findInsertIndex(items) {
    const idx = items.findIndex((it) => !it.pinned);
    return idx < 0 ? items.length : idx;
  }

  function prependItemsAtTop(view, added) {
    if (!added.length) return;
    const insertAt = findInsertIndex(view.items);
    view.items.splice(insertAt, 0, ...added);
    view.renderedIndex = Math.min(view.items.length, view.renderedIndex + added.length);

    if (!view.feed) return;
    const exclude = BH.render.parseExclude(view.column.opts);
    const applyTimeline = BH.TWEET_TYPES.has(view.column.type);
    const cb = makeRenderCallbacks(view);
    const frag = document.createDocumentFragment();
    let visibleAdded = 0;
    for (const it of added) {
      if (!BH.render.matchesFilter(it, view.column.opts, settings, exclude, applyTimeline)) continue;
      const node = BH.render.renderItem(it, cb, settings);
      if (node) { frag.append(node); visibleAdded++; }
    }
    if (!visibleAdded) return;

    view.feed.querySelector('.bh-feed-status')?.remove();

    // Anchor after only the pinned tweets that are actually rendered in the DOM.
    let renderedPinned = 0;
    for (let i = 0; i < insertAt; i++) {
      if (BH.render.matchesFilter(view.items[i], view.column.opts, settings, exclude, applyTimeline)) renderedPinned++;
    }
    let anchor = view.newBar;
    for (let i = 0; i < renderedPinned; i++) {
      if (anchor.nextElementSibling?.classList.contains('bh-tweet')) anchor = anchor.nextElementSibling;
    }
    anchor.after(frag);
    if (view.selectedIdx >= renderedPinned) view.selectedIdx += visibleAdded;

    const children = view.feed.children;
    let trimmed = false;
    while (children.length > MAX_DOM_AT_TOP + 1) {
      children[children.length - 1].remove();
      trimmed = true;
    }
    if (trimmed) {
      for (let el = view.feed.lastElementChild; el && el !== view.newBar; el = el.previousElementSibling) {
        const lastId = el.dataset?.id;
        if (!lastId) continue;
        const idx = view.items.findIndex((it) => it.id === lastId);
        if (idx >= 0) { view.renderedIndex = idx + 1; break; }
      }
    }
    view.renderLimit = Math.min(MAX_DOM_AT_TOP, Math.max(INITIAL_RENDER, children.length - 1));
  }

  // X's paging cursors only continue from the end of a page it sent, so the last item of a
  // page keeps the cursor that follows it. Lists are only ever cut there: cutting anywhere
  // else would skip the Tweets between the cut and the next page.
  function cutAtPageEnd(view, list, max, keep = 0) {
    if (list.length <= max) return '';
    let end = -1;
    for (let i = Math.max(0, keep - 1); i < list.length - 1; i++) {
      if (i >= max && end >= 0) break;
      if (list[i].cursorAfter) end = i;
    }
    if (end < 0) return '';
    const removed = list.splice(end + 1);
    // Forget them, so that they can load again. Ranked feeds could move them to the top instead.
    if (usesTopCursor(view.column)) for (const it of removed) view.seenIds.delete(it.id);
    return list[end].cursorAfter;
  }

  function trimItems(view) {
    let keep = 0;
    for (let node = view.feed?.lastElementChild; node && !keep; node = node.previousElementSibling) {
      const id = node.dataset.id;
      if (id) keep = view.items.findIndex((it) => it.id === id) + 1;
    }
    const cursor = cutAtPageEnd(view, view.items, MAX_COLUMN_ITEMS, keep);
    if (!cursor) return;
    view.bottomCursor = cursor;
    view.renderedIndex = Math.min(view.renderedIndex, view.items.length);
  }

  function flushPending(view, scrollToTop = false) {
    if (!view.pendingItems.length) return;
    const added = view.pendingItems.splice(0);
    const restart = view.pendingRestart;
    view.pendingRestart = false;
    updateNewBar(view);
    if (!restart && !scrollToTop && view.atTop && view.feed) {
      setState(view, { atTop: true, waiting: false });
      prependItemsAtTop(view, added);
      trimItems(view);
      return;
    }
    if (restart) {
      view.items = [...view.items.filter((it) => it.pinned), ...added];
      view.bottomCursor = added.at(-1).cursorAfter || '';
      view.seenIds.clear();
      for (const it of view.items) rememberSeen(view, it.id);
      view.selectedIdx = -1;
    } else {
      view.items.splice(findInsertIndex(view.items), 0, ...added);
    }
    const toTop = scrollToTop || restart;
    setState(view, { atTop: toTop || view.atTop, waiting: false });
    renderNativeItems(view, { preserveScroll: !toTop });
    if (view.atTop) trimItems(view);
    if (toTop && view.feed) {
      view.feed.scrollTo({ top: 0, behavior: calm() || !scrollToTop ? 'instant' : 'smooth' });
    }
  }

  async function loadNative(view, { isRefresh = false } = {}) {
    if (view.fetching && !isRefresh) return;
    if (!BH.signedIn() && !['user', 'trending'].includes(view.column.type)) {
      const feed = ensureFeed(view);
      feed.replaceChildren(view.newBar, el('div', { class: 'bh-feed-status' }, el('p', {}, 'Sign in to X to load this column.')));
      view.root.classList.add('is-loaded');
      return;
    }
    const gen = ++view.reqGen;
    view.fetching = true;
    view.loadingMore = false;
    view.mode = 'native';
    if (!view.loadedOnce) view.spinner.classList.add('is-active');
    try {
      const { items, topCursor, bottomCursor } = await BH.api.fetchColumn(view.column.type, view.column.opts);
      if (!views.has(view.column.id) || view.reqGen !== gen) return;
      view.items = [];
      view.seenIds.clear();
      view.pendingItems = [];
      view.pendingRestart = false;
      for (const it of items) {
        if (it.id && view.seenIds.has(it.id)) continue;
        rememberSeen(view, it.id);
        view.items.push(it);
      }
      view.topCursor = topCursor || '';
      view.bottomCursor = bottomCursor;
      if (view.items.length) view.items.at(-1).cursorAfter = bottomCursor;
      view.loadedOnce = true;
      view.touched = Date.now();
      view.lookAt = Date.now() + lookEvery(view.column.type);
      view.root.classList.add('is-loaded');
      view.spinner.classList.remove('is-active');
      updateNewBar(view);
      setState(view, { atTop: true, waiting: false });
      renderNativeItems(view);
      if (isRefresh && view.feed) view.feed.scrollTop = 0;

      // Auto-resolve list title if added via raw list URL without a name.
      if (view.column.type === 'list' && !view.column.opts.name) {
        BH.api.fetchListInfo(view.column.opts.listId).then((info) => {
          if (!info?.name || !views.has(view.column.id) || view.reqGen !== gen) return;
          view.column.opts.name = info.name;
          paintTitle(view);
          renderNav();
          save();
        }).catch(() => {});
      }
    } catch (err) {
      if (unloading || !views.has(view.column.id) || view.reqGen !== gen) return;
      if (err?.rateLimited) {
        limitedUntil.set(view.column.type, Date.now() + LIMITED_FOR);
        if (!view.loadedOnce) {
          const feed = ensureFeed(view);
          feed.replaceChildren(view.newBar, el('div', { class: 'bh-feed-status' },
            el('p', {}, 'X temporarily rate-limited this column. Will retry shortly.'),
            el('button', { type: 'button', class: 'bh-link', onclick: () => load(view) }, BH.icon('refresh'), 'Retry')));
          view.root.classList.add('is-loaded');
        }
      } else {
        // Automatic graceful fallback to optimized X iframe if GraphQL ever fails.
        console.info(`Birdhouse native load fell back to iframe for ${view.column.type}:`, err);
        view.forceIframe = true;
        view.mode = 'iframe';
        view.feed?.remove();
        view.feed = null;
        loadIframe(view);
      }
    } finally {
      if (view.reqGen === gen) {
        view.fetching = false;
        if (view.mode === 'native') view.spinner.classList.remove('is-active');
      }
    }
  }

  async function loadMoreNative(view) {
    if (!view.bottomCursor || view.loadingMore || view.fetching) return;
    const gen = view.reqGen;
    const cursor = view.bottomCursor;
    view.loadingMore = true;
    const footer = el('div', { class: 'bh-feed-more' }, 'Loading…');
    view.feed?.append(footer);
    try {
      const { items, bottomCursor } = await BH.api.fetchColumn(view.column.type, view.column.opts, cursor);
      footer.remove();
      // A list that was cut or replaced in the meantime no longer ends where this page starts.
      if (!views.has(view.column.id) || view.reqGen !== gen || view.bottomCursor !== cursor) return;
      view.bottomCursor = bottomCursor && bottomCursor !== view.bottomCursor ? bottomCursor : '';
      const cb = makeRenderCallbacks(view);
      const exclude = BH.render.parseExclude(view.column.opts);
      const applyTimeline = BH.TWEET_TYPES.has(view.column.type);
      const frag = document.createDocumentFragment();
      let added = 0;
      for (const it of items) {
        if (it.id && view.seenIds.has(it.id)) continue;
        rememberSeen(view, it.id);
        view.items.push(it);
        if (BH.render.matchesFilter(it, view.column.opts, settings, exclude, applyTimeline)) {
          const node = BH.render.renderItem(it, cb, settings);
          if (node) { frag.append(node); added++; }
        }
      }
      if (view.items.length) view.items.at(-1).cursorAfter = view.bottomCursor;
      if (added) {
        view.renderedIndex = view.items.length;
        view.feed?.append(frag);
      }
    } catch (err) {
      footer.remove();
      if (views.has(view.column.id) && view.reqGen === gen && err?.rateLimited) {
        limitedUntil.set(view.column.type, Date.now() + LIMITED_FOR);
      }
    } finally {
      if (view.reqGen === gen) view.loadingMore = false;
    }
  }

  function usesTopCursor(column) {
    const { type, opts } = column;
    if (type === 'trending') return false;
    if (type === 'home' && ((opts.timeline || 'following') === 'for-you' || opts.order === 'popular')) return false;
    if (type === 'search' && opts.top) return false;
    return true;
  }

  // A conversation's place in the timeline is that of its last Tweet.
  const endsEntry = (it) => !it.threadLink || it.threadLink === 'above';

  // The same entry, in the same place in the timeline. Retweets share an id with the original,
  // and conversations and grouped notifications move up when something is added to them.
  const sameEntry = (a, b) => a.id === b.id && a.kind === b.kind && (a.kind === 'notification'
    ? a.timestamp === b.timestamp
    : a.kind === 'tweet' && endsEntry(a) && endsEntry(b) && !a.pinned && !a.isPromoted
      && (a.entryId === b.entryId || (!a.retweetedBy && !b.retweetedBy)));

  // What a new page has to join up with.
  const knownItems = (view) => (view.pendingRestart ? view.pendingItems : [...view.pendingItems, ...view.items]);

  function needsPageEnd(view) {
    const known = knownItems(view);
    const end = known.findIndex((it) => it.cursorAfter);
    return !known.length || (end < 0 ? known.length : end) > PAGE_END_EVERY;
  }

  // Notes where a page ended: at the lowest of its last entries, down to one that is surely in
  // its place. If an entry is missing here, nothing is noted.
  function markPageEnd(view, page) {
    if (!page.bottomCursor) return;
    const known = knownItems(view);
    let end = -1;
    let sure = false;
    for (const it of page.items.toReversed()) {
      if (it.pinned || it.isPromoted || it.kind === 'heading') continue;
      const at = known.findIndex((k) => k.id === it.id);
      if (at < 0) return;
      if (it.retweetedBy && !known[at].retweetedBy) continue; // left out, as the original is here
      end = Math.max(end, at);
      sure ||= sameEntry(known[at], it);
      // The rest of a conversation can be lower down here than its last Tweet, so take all of it.
      if (sure && (!it.threadLink || it.threadLink === 'below')) { known[end].cursorAfter = page.bottomCursor; return; }
    }
  }

  async function lookNative(view) {
    if (view.fetching || !view.loadedOnce || view.panels.length) return;
    if (performance.now() - view.lastTouch < 3000 || String(getSelection()) !== '') {
      view.lookAt = Date.now() + 2500;
      return;
    }
    const gen = view.reqGen;
    const chronological = usesTopCursor(view.column);
    // Looking from the top cursor is a much smaller request, but only a full first page shows
    // whether it joins up with what is here, and where older Tweets continue from.
    let cursor = chronological && !needsPageEnd(view) ? view.topCursor : '';
    view.fetching = true;
    try {
      let page = await BH.api.fetchColumn(view.column.type, view.column.opts, cursor);
      if (!views.has(view.column.id) || view.reqGen !== gen) return;
      if (cursor && page.items.filter((it) => !it.isPromoted && !view.seenIds.has(it.id)).length >= BURST) {
        cursor = '';
        page = await BH.api.fetchColumn(view.column.type, view.column.opts);
        if (!views.has(view.column.id) || view.reqGen !== gen) return;
      }
      const { items, topCursor } = page;
      view.touched = Date.now();
      if (topCursor) view.topCursor = topCursor;

      // Trending reorders as a ranked snapshot rather than prepending.
      if (view.column.type === 'trending') {
        const nextIds = items.map((x) => x.id).join(',');
        const prevIds = view.items.map((x) => x.id).join(',');
        if (items.length && nextIds !== prevIds && view.atTop && settings.stream) {
          view.items = items;
          view.seenIds.clear();
          for (const it of items) rememberSeen(view, it.id);
          renderNativeItems(view);
        }
        return;
      }

      const isNotif = view.column.type === 'notifications' || view.column.type === 'mentions';
      const newestNotifTs = isNotif
        ? (view.items.find((x) => !x.pinned && x.timestamp > 0)?.timestamp || 0)
        : 0;
      const fresh = [];
      const known = knownItems(view);
      const entries = items.filter((it) => it.id && !it.pinned && !it.isPromoted && it.kind !== 'heading');
      const restart = chronological && !cursor && entries.length > 0
        && !entries.some((it) => known.some((k) => sameEntry(k, it)));
      if (restart) {
        const ids = new Set();
        for (const it of items) {
          if (!it.id || it.pinned || ids.has(it.id)) continue;
          ids.add(it.id);
          rememberSeen(view, it.id);
          fresh.push(it);
        }
        fresh.at(-1).cursorAfter = page.bottomCursor;
      }
      let sawExisting = false;
      for (const it of restart ? [] : items) {
        if (!it.id || it.pinned) continue;
        if (it.isPromoted) {
          if (!view.seenIds.has(it.id)) {
            rememberSeen(view, it.id);
            fresh.push(it);
          }
          continue;
        }
        if (view.seenIds.has(it.id)) {
          sawExisting = true;
          // Only stop at a regular, standalone already-seen tweet so repeat ads, retweets of
          // already-seen posts, conversation ancestors, and aggregated notifications never drop
          // newer items below them.
          const canBreak = chronological && !isNotif && !it.retweetedBy && !it.threadLink;
          if (canBreak) break;
          continue;
        }
        if (isNotif && sawExisting && it.timestamp > 0 && newestNotifTs > 0 && it.timestamp < newestNotifTs) {
          continue;
        }
        rememberSeen(view, it.id);
        fresh.push(it);
      }
      if (restart) {
        view.pendingItems = fresh;
        view.pendingRestart = true;
      } else {
        view.pendingItems.unshift(...fresh);
        if (chronological && !cursor) markPageEnd(view, page);
        else if (!chronological && fresh.length) fresh.at(-1).cursorAfter = page.bottomCursor;
      }
      if (!fresh.length) return;
      if (cutAtPageEnd(view, view.pendingItems, MAX_PENDING_ITEMS)) view.pendingRestart = true;

      const hasAudioPlaying = view.feed && [...view.feed.querySelectorAll('video')].some((v) => !v.paused && !v.muted);
      if (settings.stream && view.atTop && !hasAudioPlaying && performance.now() - view.lastTouch >= 3000 && String(getSelection()) === '') {
        flushPending(view, false);
      } else {
        updateNewBar(view);
        setState(view, { atTop: view.atTop, waiting: countVisiblePending(view) > 0 });
      }
    } catch (err) {
      if (!views.has(view.column.id) || view.reqGen !== gen) return;
      if (err?.rateLimited) limitedUntil.set(view.column.type, Date.now() + LIMITED_FOR);
      else if (cursor) view.topCursor = '';
    } finally {
      if (view.reqGen === gen) view.fetching = false;
    }
  }

  // ------------------------------------------------ iframe fallback columns

  const loadSoon = (view) => {
    if (isNativeColumn(view.column)) {
      if (!view.loadedOnce && !view.fetching) loadNative(view);
      return;
    }
    if (view.frame || view.loading) return;
    enqueue(() => { if (views.has(view.column.id) && !view.frame && !view.loading) loadIframe(view); });
  };

  function load(view) {
    if (isNativeColumn(view.column)) loadNative(view, { isRefresh: true });
    else loadIframe(view);
  }

  function applyFrameMode() {
    for (const view of views.values()) {
      if (!BH.NATIVE_TYPES.has(view.column.type)) continue;
      if (!settings.useFrames) view.forceIframe = false;
      const wantNative = isNativeColumn(view.column);
      if (wantNative && view.mode !== 'native') {
        view.reqGen++;
        dropFrame(view.frame);
        dropFrame(view.loading);
        view.frame = null;
        view.loading = null;
        view.resting = false;
        view.mode = 'native';
        view.loadedOnce = false;
        view.fetching = false;
        view.loadingMore = false;
        view.root.classList.remove('is-loaded');
        view.spinner.classList.remove('is-active');
        setState(view, { atTop: true, waiting: false });
        if (view.onScreen) loadNative(view, { isRefresh: true });
      } else if (!wantNative && view.mode !== 'iframe') {
        view.reqGen++;
        view.feed?.remove();
        view.feed = null;
        view.newBar = null;
        view.items = [];
        view.pendingItems = [];
        view.pendingRestart = false;
        view.seenIds.clear();
        view.topCursor = '';
        view.bottomCursor = '';
        view.loadedOnce = false;
        view.fetching = false;
        view.loadingMore = false;
        view.mode = 'iframe';
        view.root.classList.remove('is-loaded');
        view.spinner.classList.remove('is-active');
        setState(view, { atTop: true, waiting: false });
        if (view.onScreen) loadSoon(view);
      }
    }
    if (!settings.useFrames && !myHandle && BH.signedIn()) {
      BH.api.fetchViewer().then((me) => { if (me?.handle) setHandle(me.handle); }).catch(() => {});
    }
  }

  function loadIframe(view) {
    dropFrame(view.loading);
    const { column } = view;
    const path = BH.TYPES[column.type].path(column.opts);
    const base = new URL(path, location.origin).pathname.toLowerCase();
    const { title, sub } = columnTitle(column);
    let firstState = { atTop: true, waiting: false };
    const next = makeFrame({ role: 'column', id: column.id, type: column.type }, path, `${title} ${sub}`.trim(),
      (message, frame) => {
        if (message.type === 'handle') { setHandle(message.handle); return; }
        if (message.type === 'ready') { if (frame === view.loading) reveal(); return; }
        if (message.type === 'state' && frame === view.loading) { firstState = message; return; }
        if (frame !== view.frame) return;
        view.touched = message.type === 'fresh' ? Date.now() : view.touched;
        if (message.type === 'looked') looked(view, message.result);
        else if (message.type === 'can-rest') rest(view);
        else if (message.type === 'limited') limitedUntil.set(column.type, Date.now() + LIMITED_FOR);
        else if (message.type === 'state') setState(view, message);
        else if (message.type === 'path') setStrayed(view, message.path, base);
        else handleFrameRequest(view, message);
      });
    next.classList.add('is-loading');
    view.loading = next;
    view.resting = false;
    view.touched = Date.now();
    view.spinner.classList.add('is-active');
    view.body.append(next);
    trackFrameWindow(next);
    const reveal = () => {
      if (view.loading !== next) return;
      dropFrame(view.frame);
      view.frame = next;
      view.loading = null;
      view.lookAt = Date.now() + lookEvery(column.type);
      next.classList.remove('is-loading');
      view.root.classList.add('is-loaded');
      view.spinner.classList.remove('is-active');
      setStrayed(view, '', base);
      setState(view, firstState);
      setFrameVisible(next, view.onScreen && !view.panels.length && !document.hidden);
      if (document.activeElement === view.root) next.focus({ preventScroll: true });
    };
    const info = frames.get(next);
    if (info) info.timer = setTimeout(reveal, REVEAL_ANYWAY_AFTER);
  }

  // Only load a column once it enters view; put offscreen iframe columns to sleep & rest them.
  const onScreen = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const view = views.get(entry.target.dataset.id);
      if (!view) continue;
      view.onScreen = entry.isIntersecting;
      view.root.classList.toggle('is-on-screen', entry.isIntersecting);
      if (entry.isIntersecting) {
        loadSoon(view);
        const now = Date.now();
        if (view.mode === 'native' && view.loadedOnce && !view.fetching && !view.panels.length
          && !document.hidden && settings.stream
          && now >= view.lookAt && now >= (limitedUntil.get(view.column.type) || 0)) {
          view.lookAt = now + lookEvery(view.column.type);
          lookNative(view);
        }
      }
      if (view.frame) setFrameVisible(view.frame, entry.isIntersecting && !view.panels.length && !document.hidden);
      const topPanel = view.panels.at(-1);
      if (topPanel?.frame) setFrameVisible(topPanel.frame, entry.isIntersecting && !document.hidden);
    }
  });

  const nearby = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const view = views.get(entry.target.dataset.id);
      if (!view) continue;
      view.farSince = entry.isIntersecting ? 0 : Date.now();
      if (entry.isIntersecting && view.resting) loadSoon(view);
    }
  }, { scrollMargin: '0px 160px' });

  const canRest = (view) => view.farSince > 0 && view.frame && !view.loading && view.atTop && !view.panels.length
    && view.options.hidden && view.backButton.hidden && view.column.type !== 'messages'
    && document.activeElement !== view.frame && Date.now() >= (limitedUntil.get(view.column.type) || 0);

  function restFarColumns(now) {
    for (const view of views.values()) {
      if (!canRest(view) || now - view.farSince < REST_AFTER) continue;
      view.farSince = now;
      tell(view.frame, 'rest');
    }
  }
  function rest(view) {
    if (!canRest(view) || !settings.stream) return;
    dropFrame(view.frame);
    view.frame = null;
    view.resting = true;
    view.root.classList.remove('is-loaded');
    setState(view, { atTop: true, waiting: false });
  }

  function setState(view, { atTop, waiting }) {
    view.atTop = atTop;
    view.waiting = waiting;
    const unread = waiting && !(atTop && settings.stream);
    view.root.classList.toggle('has-new', unread);
    view.navButton?.classList.toggle('has-new', unread);
  }

  function setStrayed(view, path, base) {
    const here = path ? new URL(path, location.origin).pathname.toLowerCase() : base;
    const known = here === base || /^\/(?:compose|home|i\/(?:history|chat|bookmarks|lists))/.test(here) || here.startsWith(`${base}/`)
      || (view.column.type === 'trending' && here.startsWith('/explore')) || (view.column.type === 'messages' && here.startsWith('/messages'));
    view.backButton.hidden = known;
  }

  function setHandle(handle) {
    if (!handle || handle === myHandle) return;
    myHandle = handle;
    for (const view of views.values()) paintTitle(view);
    renderNav();
  }

  function toTop(view) {
    if (view.mode === 'native') {
      if (!view.loadedOnce) { load(view); return; }
      if (countVisiblePending(view)) { flushPending(view, true); return; }
      if (view.atTop) load(view);
      else view.feed?.scrollTo({ top: 0, behavior: calm() ? 'instant' : 'smooth' });
      return;
    }
    if (!view.frame) { load(view); return; }
    if (view.atTop && !view.waiting) load(view);
    else tell(view.frame, 'top');
  }

  // ------------------------------------------------- looking for new tweets

  const limitedUntil = new Map();

  const lookEvery = (type) => {
    let sameKind = 0;
    for (const v of views.values()) if (v.column.type === type) sameKind++;
    const base = Math.max(LOOK_EVERY, (SPACING[type] ?? OTHER_SPACING) * Math.max(1, sameKind)) * 1000;
    return Math.round(base * (0.8 + Math.random() * 0.4));
  };

  let tickTimer = 0;
  let lastRelTimeTick = Date.now();
  function refreshTimestamps(now) {
    if (now - lastRelTimeTick < 30_000) return;
    lastRelTimeTick = now;
    for (const el of document.querySelectorAll('.bh-time[data-ts]')) {
      const next = BH.formatRelTime(Number(el.dataset.ts));
      if (next && el.textContent !== next) el.textContent = next;
    }
  }

  function tick() {
    if (document.hidden) return;
    const now = Date.now();
    refreshTimestamps(now);
    if (!settings.stream) return;
    restFarColumns(now);
    let best = null;
    for (const v of views.values()) {
      if (v.column.type === 'messages' || v.panels.length) continue;
      if (v.mode === 'native' && v.pendingItems.length && v.atTop && performance.now() - v.lastTouch >= 3000 && String(getSelection()) === '') {
        const hasAudio = v.feed && [...v.feed.querySelectorAll('video')].some((m) => !m.paused && !m.muted);
        if (!hasAudio) flushPending(v, false);
      }
      if (now < v.lookAt || now < (limitedUntil.get(v.column.type) || 0)) continue;
      if (v.mode === 'native') {
        if (!v.loadedOnce || v.fetching || !v.onScreen) continue;
      } else {
        if (!v.frame || v.loading || !v.atTop || !v.onScreen) continue;
      }
      if (!best || v.lookAt < best.lookAt) best = v;
    }
    if (!best) return;
    best.lookAt = now + lookEvery(best.column.type);
    if (best.mode === 'native') lookNative(best);
    else tell(best.frame, 'look');
  }

  function startScheduler() {
    if (!tickTimer && !document.hidden) tickTimer = setInterval(tick, 1000);
  }
  function stopScheduler() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = 0; }
  }
  startScheduler();

  document.addEventListener('visibilitychange', () => {
    const hidden = document.hidden;
    if (hidden) stopScheduler();
    else { startScheduler(); setTimeout(tick, 150); }
    for (const view of views.values()) {
      if (view.frame) setFrameVisible(view.frame, !hidden && view.onScreen && !view.panels.length);
      const topPanel = view.panels.at(-1);
      if (topPanel?.frame) setFrameVisible(topPanel.frame, !hidden && view.onScreen);
    }
    if (compose.frame) setFrameVisible(compose.frame, !hidden && app.classList.contains('is-composing'));
  });

  function looked(view, result) {
    if (result === 'asked') view.touched = Date.now();
    else if (result === 'later') view.lookAt = Date.now() + 2000;
    else if (Date.now() - view.touched > RELOAD_AFTER && !view.panels.length) {
      enqueue(() => { if (view.frame && !view.loading && views.has(view.column.id)) loadIframe(view); });
    }
  }

  function render() {
    const wanted = new Set(columns.map((c) => c.id));
    for (const [id, view] of views) {
      if (wanted.has(id)) continue;
      onScreen.unobserve(view.root);
      nearby.unobserve(view.root);
      for (const panel of view.panels) dropFrame(panel.frame);
      dropFrame(view.frame);
      dropFrame(view.loading);
      view.root.remove();
      views.delete(id);
    }
    columns.forEach((column, index) => {
      const view = views.get(column.id) || createColumn(column);
      view.column = column;
      view.root.dataset.bhMedia = column.opts.media || 'medium';
      paintTitle(view);
      const at = columnsRow.children[index];
      if (at === view.root) return;
      if (view.root.isConnected && columnsRow.moveBefore) columnsRow.moveBefore(view.root, at || null);
      else columnsRow.insertBefore(view.root, at || null);
    });
    empty.hidden = columns.length > 0;
    renderNav();
  }

  function addColumn(type, opts = {}) {
    const column = { id: newId(), type, opts };
    columns.push(column);
    save();
    render();
    showColumn(column.id);
  }
  function removeColumn(view) {
    const index = columns.findIndex((c) => c.id === view.column.id);
    const [removed] = columns.splice(index, 1);
    save();
    render();
    showNotice(`Removed ${columnTitle(removed).title}.`, 'Undo', () => {
      columns.splice(index, 0, removed);
      save();
      render();
      showColumn(removed.id);
    });
  }
  function moveColumn(view, by) {
    const from = columns.findIndex((c) => c.id === view.column.id);
    const to = Math.max(0, Math.min(columns.length - 1, from + by));
    if (from === to) return;
    columns.splice(to, 0, ...columns.splice(from, 1));
    save();
    render();
    view.root.scrollIntoView({ behavior: calm() ? 'instant' : 'smooth', inline: 'nearest', block: 'nearest' });
  }
  function focusColumn(view) {
    const topPanel = view.panels.at(-1);
    (topPanel?.frame || topPanel?.root || view.frame || view.root).focus({ preventScroll: true });
  }
  function showColumn(id) {
    const view = views.get(id);
    if (!view) return;
    view.root.scrollIntoView({ behavior: calm() ? 'instant' : 'smooth', inline: 'center', block: 'nearest' });
    focusColumn(view);
    view.root.classList.add('is-focused');
    setTimeout(() => view.root.classList.remove('is-focused'), 900);
  }

  // --------------------------------------------------------- column options

  function toggleOptions(view, open = view.options.hidden) {
    for (const other of views.values()) {
      if (other !== view && !other.options.hidden) toggleOptions(other, false);
    }
    view.options.hidden = !open;
    view.optionsButton.setAttribute('aria-expanded', String(open));
    if (!open) return;
    const { column } = view;
    const { opts } = column;
    const index = columns.findIndex((c) => c.id === column.id);
    const set = (key, value, reload = false) => {
      const { opts } = view.column; // a change from another tab may have replaced the column since the panel opened
      if (value === '' || value === false || value === undefined) delete opts[key];
      else opts[key] = value;
      save();
      paintTitle(view);
      view.root.dataset.bhMedia = opts.media || 'medium';
      if (reload) load(view);
      else if (view.mode === 'native' && ['noRetweets', 'mediaOnly', 'exclude'].includes(key)) {
        updateNewBar(view);
        setState(view, { atTop: view.atTop, waiting: countVisiblePending(view) > 0 });
        renderNativeItems(view, { preserveScroll: true });
      } else if (view.frame) {
        syncFramesConfig(view);
      }
    };
    const tweets = BH.TWEET_TYPES.has(column.type);
    const fields = [];
    if (column.type === 'home') {
      fields.push(choice('Timeline', opts.timeline || 'following', [['following', 'Following'], ['for-you', 'For you']], (v) => set('timeline', v, true)));
      fields.push(choice('Following order', opts.order || 'recent', [['recent', 'Latest'], ['popular', 'Popular']], (v) => set('order', v, true)));
    }
    if (column.type === 'user') {
      fields.push(textField('Handle', opts.handle, (v) => { const h = cleanHandle(v); if (h) set('handle', h, true); }));
      fields.push(check('Include replies', Boolean(opts.replies), (v) => set('replies', v, true)));
    }
    if (column.type === 'search') {
      fields.push(textField('Search', opts.query, (v) => { if (v.trim()) set('query', v.trim(), true); }));
      fields.push(choice('Order', opts.top ? 'top' : 'latest', [['latest', 'Latest'], ['top', 'Top']], (v) => set('top', v === 'top', true)));
    }
    if (column.type === 'list') fields.push(textField('Name', opts.name || '', (v) => { set('name', v.trim()); renderNav(); }));
    if (tweets) {
      fields.push(check('Show Retweets', !opts.noRetweets, (v) => set('noRetweets', !v)));
      fields.push(check('Only Tweets with photos or video', Boolean(opts.mediaOnly), (v) => set('mediaOnly', v)));
      fields.push(textField('Hide Tweets containing', opts.exclude || '', (v) => set('exclude', v.trim()), 'word, another word'));
      fields.push(choice('Media size', opts.media || 'medium', [['small', 'Small'], ['medium', 'Medium'], ['large', 'Large'], ['off', 'Off']], (v) => set('media', v)));
    }
    view.options.replaceChildren(...fields, el('div', { class: 'bh-options-actions' },
      iconButton('left', 'Move left', () => { moveColumn(view, -1); toggleOptions(view, true); }, { disabled: index === 0 }),
      iconButton('right', 'Move right', () => { moveColumn(view, 1); toggleOptions(view, true); }, { disabled: index === columns.length - 1 }),
      el('span', { class: 'bh-gap' }),
      el('button', { type: 'button', class: 'bh-link', onclick: () => { toggleOptions(view, false); load(view); } }, BH.icon('refresh'), 'Refresh'),
      el('button', { type: 'button', class: 'bh-link is-danger', onclick: () => removeColumn(view) }, BH.icon('trash'), 'Remove')));
  }

  const cleanHandle = (value) => value.trim().replace(/^(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\//i, '').replace(/^@/, '').match(/^\w{1,15}/)?.[0] || '';

  function choice(label, value, items, onchange) {
    const name = newId();
    return el('fieldset', { class: 'bh-field bh-choice' }, el('legend', {}, label),
      el('div', { class: 'bh-segments' }, items.map(([key, text]) => el('label', {},
        el('input', { type: 'radio', name, value: key, checked: key === value, onchange: () => onchange(key) }), el('span', {}, text)))));
  }
  const check = (label, value, onchange) => el('label', { class: 'bh-field bh-check' },
    el('input', { type: 'checkbox', checked: value, onchange: (e) => onchange(e.target.checked) }), el('span', {}, label));
  const textField = (label, value, onchange, placeholder = '') => el('label', { class: 'bh-field' }, el('span', {}, label),
    el('input', { type: 'text', value, placeholder, spellcheck: false, onchange: (e) => onchange(e.target.value),
      onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); } }));

  // ----------------------------------------- zero-reflow drag to reorder

  function startDrag(event, view) {
    if (event.button) return;
    event.preventDefault();
    const grip = view.handle;
    grip.setPointerCapture(event.pointerId);
    app.classList.add('is-dragging');
    view.root.classList.add('is-dragged');

    const others = columns.map((c) => views.get(c.id).root);
    const box = scroller.getBoundingClientRect();
    let cachedScroll = -1;
    let midpoints = [];
    const refreshMidpoints = () => {
      if (cachedScroll === scroller.scrollLeft) return;
      cachedScroll = scroller.scrollLeft;
      midpoints = others.map((node) => { const r = node.getBoundingClientRect(); return r.left + r.width / 2; });
    };
    refreshMidpoints();

    let target = null;
    let lastX = event.clientX;
    let scrollRaf = 0;

    const updateTarget = () => {
      refreshMidpoints();
      let next = midpoints.findIndex((mid) => lastX < mid);
      if (next < 0) next = others.length;
      if (next === target) return;
      target = next;
      others.forEach((node, i) => {
        node.classList.toggle('drop-before', i === target);
        node.classList.toggle('drop-after', target === others.length && i === others.length - 1);
      });
    };

    const edgeScroll = () => {
      scrollRaf = 0;
      let dx = 0;
      if (lastX > box.right - 60) dx = 16;
      else if (lastX < box.left + 60) dx = -16;
      if (dx) {
        scroller.scrollLeft += dx;
        updateTarget();
        scrollRaf = requestAnimationFrame(edgeScroll);
      }
    };

    const move = (e) => {
      lastX = e.clientX;
      updateTarget();
      if (!scrollRaf && (lastX > box.right - 60 || lastX < box.left + 60)) {
        scrollRaf = requestAnimationFrame(edgeScroll);
      }
    };
    const finish = (e) => {
      if (scrollRaf) cancelAnimationFrame(scrollRaf);
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', finish);
      grip.removeEventListener('pointercancel', finish);
      app.classList.remove('is-dragging');
      for (const node of others) node.classList.remove('is-dragged', 'drop-before', 'drop-after');
      if (e.type !== 'pointerup' || target === null) return;
      const from = columns.findIndex((c) => c.id === view.column.id);
      moveColumn(view, (target > from ? target - 1 : target) - from);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', finish);
    grip.addEventListener('pointercancel', finish);
  }

  // ------------------------------------------- tweets opening over a column

  function handleFrameRequest(view, message) {
    if (message.type === 'open') openPanel(view, message.path);
    else if (message.type === 'photos') openPhotos(message, view);
    else if (message.type === 'compose') openCompose(message.replyTo);
  }

  function classifyDetailPath(path) {
    const url = new URL(path, location.origin);
    const parts = url.pathname.split('/').filter(Boolean);
    const [a, b, c] = parts;
    if (b === 'status' && /^\d+$/.test(c || '') && parts.length === 3) return { kind: 'tweet', tweetId: c };
    if (a === 'i' && b === 'lists' && /^\d+$/.test(c || '') && parts.length === 3) return { kind: 'list', listId: c };
    if (a === 'search' && url.searchParams.get('q')) return { kind: 'search', query: url.searchParams.get('q'), top: url.searchParams.get('f') !== 'live' };
    if (a === 'hashtag' && b) return { kind: 'search', query: `#${decodeURIComponent(b)}`, top: false };
    const about = BH.describePath(path);
    if (about.column?.type === 'user') return { kind: 'user', handle: about.column.opts.handle, replies: Boolean(about.column.opts.replies) };
    return { kind: 'iframe' };
  }

  function openPanel(view, path, { interactive = false } = {}) {
    toggleOptions(view, false);
    BH.render.closeMenu();
    const about = BH.describePath(path);
    const target = (interactive || settings.useFrames) ? { kind: 'iframe' } : classifyDetailPath(path);
    const panel = { path, about, frame: null, feed: null, selectedIdx: -1, items: [], bottomCursor: '', loadingMore: false };
    const close = () => closePanel(view, panel);

    // Sleep underlying live iframe (or hibernate deeper iframe panels > 1 level).
    if (view.frame) setFrameVisible(view.frame, false);
    const prev = view.panels.at(-1);
    if (prev?.frame) setFrameVisible(prev.frame, false);
    if (view.panels.length >= 2) {
      const deep = view.panels[view.panels.length - 2];
      if (deep.frame) { dropFrame(deep.frame); deep.frame = null; deep.hibernated = true; }
    }

    const add = about.column && el('button', {
      type: 'button', class: 'bh-link',
      onclick: () => { close(); addColumn(about.column.type, about.column.opts); },
    }, 'Add column');

    const spinner = el('div', { class: 'bh-spinner is-active', role: 'status', 'aria-label': 'Loading' });
    const body = el('div', { class: 'bh-column-body' }, spinner);
    const titleSpan = el('span', {}, about.title);
    panel.root = el('div', { class: 'bh-panel', role: 'region', 'aria-label': about.title, tabIndex: -1 },
      el('header', { class: 'bh-column-head' },
        el('button', { type: 'button', class: 'bh-back', onclick: close }, BH.icon('back'), titleSpan),
        add,
        el('a', { class: 'bh-head-button', href: path, target: '_blank', rel: 'noopener noreferrer', title: 'Open in a new tab', 'aria-label': 'Open in a new tab' }, BH.icon('exit'))),
      body);

    const mountIframe = () => {
      if (!view.panels.includes(panel)) return;
      panel.root.classList.remove('is-loaded');
      spinner.classList.add('is-active');
      panel.feed?.remove();
      panel.feed = null;
      panel.frame = makeFrame({ role: 'detail', type: 'detail' }, path, about.title, (message) => {
        if (message.type === 'ready') {
          panel.root.classList.add('is-loaded');
          spinner.classList.remove('is-active');
        } else {
          handleFrameRequest(view, message);
        }
      });
      body.append(panel.frame);
      trackFrameWindow(panel.frame);
      setFrameVisible(panel.frame, view.onScreen && !document.hidden && view.panels.at(-1) === panel);
      const info = frames.get(panel.frame);
      if (info) info.timer = setTimeout(() => { panel.root.classList.add('is-loaded'); spinner.classList.remove('is-active'); }, REVEAL_ANYWAY_AFTER);
    };
    panel.mountIframe = mountIframe;

    view.panels.push(panel);
    view.root.append(panel.root);
    panel.root.querySelector('.bh-back').focus({ preventScroll: true });

    if (target.kind === 'iframe') {
      mountIframe();
      return;
    }

    // Native ultra-fast detail panel rendering (0 MB iframe!).
    const feed = el('div', { class: 'bh-feed' });
    panel.feed = feed;
    body.append(feed);
    const cb = makeRenderCallbacks(view);

    const loadNativePanel = async () => {
      try {
        if (target.kind === 'tweet') {
          const { items, bottomCursor } = await BH.api.fetchTweetDetail(target.tweetId);
          if (!view.panels.includes(panel)) return;
          panel.items = items;
          panel.bottomCursor = bottomCursor;
          const frag = document.createDocumentFragment();
          for (const it of items) {
            const node = BH.render.renderItem(it, cb, settings, { isDetail: true });
            if (node) frag.append(node);
          }
          if (!items.length) frag.append(el('div', { class: 'bh-feed-status' }, el('p', {}, 'Tweet unavailable.')));
          feed.replaceChildren(frag);
          feed.querySelector('.bh-tweet.is-focal')?.scrollIntoView({ block: 'nearest' });
        } else if (target.kind === 'user') {
          const [profile, tl] = await Promise.all([
            BH.api.fetchUserProfile(target.handle).catch(() => null),
            BH.api.fetchColumn('user', { handle: target.handle, replies: target.replies }),
          ]);
          if (!view.panels.includes(panel)) return;
          panel.items = tl.items;
          panel.bottomCursor = tl.bottomCursor;
          const frag = document.createDocumentFragment();
          if (profile) frag.append(BH.render.renderProfileHeader(profile, cb));
          for (const it of tl.items) {
            if (it.isPromoted && settings.hideAds) continue;
            const node = BH.render.renderItem(it, cb, settings, { isDetail: true });
            if (node) frag.append(node);
          }
          feed.replaceChildren(frag);
        } else if (target.kind === 'search') {
          const tl = await BH.api.fetchColumn('search', { query: target.query, top: target.top });
          if (!view.panels.includes(panel)) return;
          panel.items = tl.items;
          panel.bottomCursor = tl.bottomCursor;
          const frag = document.createDocumentFragment();
          for (const it of tl.items) {
            if (it.isPromoted && settings.hideAds) continue;
            const node = BH.render.renderItem(it, cb, settings, { isDetail: true });
            if (node) frag.append(node);
          }
          if (!tl.items.length) frag.append(el('div', { class: 'bh-feed-status' }, el('p', {}, 'No results found.')));
          feed.replaceChildren(frag);
        } else if (target.kind === 'list') {
          const [info, tl] = await Promise.all([
            BH.api.fetchListInfo(target.listId).catch(() => null),
            BH.api.fetchColumn('list', { listId: target.listId }),
          ]);
          if (!view.panels.includes(panel)) return;
          if (info?.name) {
            titleSpan.textContent = info.name;
            if (about.column) about.column.opts.name = info.name;
          }
          panel.items = tl.items;
          panel.bottomCursor = tl.bottomCursor;
          const frag = document.createDocumentFragment();
          for (const it of tl.items) {
            if (it.isPromoted && settings.hideAds) continue;
            const node = BH.render.renderItem(it, cb, settings, { isDetail: true });
            if (node) frag.append(node);
          }
          feed.replaceChildren(frag);
        }
        panel.root.classList.add('is-loaded');
        spinner.classList.remove('is-active');
      } catch (err) {
        if (unloading || !view.panels.includes(panel)) return;
        console.info('Native detail panel fell back to iframe:', err);
        mountIframe();
      }
    };

    feed.addEventListener('scroll', async () => {
      if (!panel.bottomCursor || panel.loadingMore) return;
      if (feed.scrollHeight - feed.scrollTop - feed.clientHeight > 450) return;
      panel.loadingMore = true;
      try {
        const tl = target.kind === 'tweet'
          ? await BH.api.fetchTweetDetail(target.tweetId, panel.bottomCursor)
          : target.kind === 'user'
            ? await BH.api.fetchColumn('user', { handle: target.handle, replies: target.replies }, panel.bottomCursor)
            : target.kind === 'search'
              ? await BH.api.fetchColumn('search', { query: target.query, top: target.top }, panel.bottomCursor)
              : await BH.api.fetchColumn('list', { listId: target.listId }, panel.bottomCursor);
        panel.bottomCursor = tl.bottomCursor && tl.bottomCursor !== panel.bottomCursor ? tl.bottomCursor : '';
        const seen = new Set(panel.items.map((x) => x.id));
        const frag = document.createDocumentFragment();
        for (const it of tl.items) {
          if (it.id && seen.has(it.id)) continue;
          if (it.isPromoted && settings.hideAds) continue;
          panel.items.push(it);
          const node = BH.render.renderItem(it, cb, settings, { isDetail: true });
          if (node) frag.append(node);
        }
        feed.append(frag);
      } catch { /* ignore pagination failure */ } finally {
        panel.loadingMore = false;
      }
    }, { passive: true });

    loadNativePanel();
  }

  function closePanel(view, panel = view.panels.at(-1)) {
    const at = view.panels.indexOf(panel);
    if (at < 0) return false;
    for (const gone of view.panels.splice(at)) {
      gone.root.classList.add('is-leaving');
      setTimeout(() => { dropFrame(gone.frame); gone.root.remove(); }, calm() ? 0 : 180);
    }
    const exposed = view.panels.at(-1);
    if (exposed) {
      if (exposed.hibernated) { exposed.hibernated = false; exposed.mountIframe?.(); }
      else if (exposed.frame) setFrameVisible(exposed.frame, view.onScreen && !document.hidden);
    } else if (view.frame) {
      setFrameVisible(view.frame, view.onScreen && !document.hidden);
    }
    focusColumn(view);
    return true;
  }

  // ----------------------------------------------------------- photo viewer

  function openPhotos({ images, index, path }, view) {
    let at = index;
    const img = el('img', { class: 'bh-photo', alt: '', referrerPolicy: 'no-referrer' });
    const count = el('span', { class: 'bh-photo-count' });
    const original = el('a', { class: 'bh-link', target: '_blank', rel: 'noopener noreferrer' }, 'View original');
    const show = (next) => {
      at = (next + images.length) % images.length;
      img.src = images[at].src;
      img.alt = images[at].alt;
      original.href = images[at].src.replace('name=large', 'name=orig');
      count.textContent = images.length > 1 ? `${at + 1} of ${images.length}` : '';
    };
    const many = images.length > 1;
    const dialog = el('dialog', {
      class: 'bh-viewer', 'aria-label': 'Photo',
      onclick: (e) => { if (e.target === dialog || e.target.classList.contains('bh-stage')) dialog.close(); },
      onclose: () => dialog.remove(),
      onkeydown: (e) => { if (many && e.key === 'ArrowLeft') show(at - 1); if (many && e.key === 'ArrowRight') show(at + 1); e.stopPropagation(); },
    },
      iconButton('close', 'Close', () => dialog.close(), { class: 'bh-viewer-close' }),
      el('div', { class: 'bh-stage' },
        many && iconButton('back', 'Previous photo', () => show(at - 1), { class: 'bh-viewer-step' }),
        img,
        many && iconButton('next', 'Next photo', () => show(at + 1), { class: 'bh-viewer-step' })),
      el('footer', {}, count, original,
        el('button', { type: 'button', class: 'bh-link', onclick: () => { dialog.close(); openPanel(view, path); } },
          `View ${BH.render.word('tweet', settings.twitterWords)}`)));
    show(at);
    document.body.append(dialog);
    dialog.showModal();
  }

  // --------------------------------------------------------- compose drawer

  const compose = { frame: null, key: '', ready: false, dropTimer: 0 };

  function scheduleComposeDrop(frame) {
    clearTimeout(compose.dropTimer);
    compose.dropTimer = setTimeout(() => {
      if (frame === compose.frame && !app.classList.contains('is-composing')) {
        dropFrame(frame);
        compose.frame = null;
        compose.key = '';
        compose.ready = false;
      }
    }, COMPOSE_IDLE_DROP);
  }

  function openCompose(replyTo = '', quoteUrl = '') {
    clearTimeout(compose.dropTimer);
    compose.dropTimer = 0;
    const key = replyTo ? `reply:${replyTo}` : quoteUrl ? `quote:${quoteUrl}` : 'new';
    const path = replyTo
      ? `/intent/post?in_reply_to=${replyTo}`
      : quoteUrl
        ? `/intent/post?url=${encodeURIComponent(quoteUrl)}`
        : '/compose/post';
    if (!compose.frame || compose.key !== key) {
      dropFrame(compose.frame);
      compose.key = key;
      compose.ready = false;
      const tw = settings.twitterWords;
      drawerTitle.textContent = replyTo ? 'Reply' : quoteUrl ? BH.render.word('quote', tw) : `New ${BH.render.word('tweet', tw)}`;
      let opened = false;
      compose.frame = makeFrame({ role: 'compose', type: 'compose' }, path, 'Write a Tweet',
        (message, frame) => {
          if (message.type === 'ready') {
            drawer.classList.add('is-loaded');
            drawerSpinner.classList.remove('is-active');
            if (frame === compose.frame) {
              compose.ready = true;
              if (!app.classList.contains('is-composing')) {
                setFrameVisible(frame, false);
                tell(frame, 'check-draft');
              }
            }
          } else if (message.type === 'draft-state' && frame === compose.frame && !app.classList.contains('is-composing')) {
            if (!message.drafting) scheduleComposeDrop(frame);
          } else if (message.type === 'path') {
            const writing = /^\/(?:compose|intent)\//.test(message.path);
            opened ||= writing;
            if (opened && !writing && frame === compose.frame && !/^\/i\/(?:jf|flow)\//.test(message.path)) {
              setTimeout(() => { if (frame === compose.frame) { closeCompose(true); } }, 900);
            }
          }
        });
      drawer.classList.remove('is-loaded');
      drawerSpinner.classList.add('is-active');
      drawerBody.append(compose.frame);
      trackFrameWindow(compose.frame);
      const info = frames.get(compose.frame);
      if (info) info.timer = setTimeout(() => { drawer.classList.add('is-loaded'); drawerSpinner.classList.remove('is-active'); }, REVEAL_ANYWAY_AFTER);
    } else {
      setFrameVisible(compose.frame, true);
    }
    app.classList.add('is-composing');
    drawer.inert = false;
    composeButton.setAttribute('aria-expanded', 'true');
    compose.frame.focus();
  }

  // Closing hides the drawer, sleeps the composer, and frees its ~80 MB iframe if no draft exists.
  function closeCompose(forceDrop = false) {
    app.classList.remove('is-composing');
    drawer.inert = true;
    composeButton.setAttribute('aria-expanded', 'false');
    if (document.activeElement === compose.frame) composeButton.focus();
    if (!compose.frame) return;
    if (forceDrop) {
      clearTimeout(compose.dropTimer);
      dropFrame(compose.frame);
      compose.frame = null;
      compose.key = '';
      compose.ready = false;
      return;
    }
    setFrameVisible(compose.frame, false);
    if (compose.ready) tell(compose.frame, 'check-draft');
    else scheduleComposeDrop(compose.frame);
  }

  // ---------------------------------------------------------------- dialogs

  function openDialog(title, className, ...content) {
    document.querySelector('dialog.bh-modal')?.close();
    const dialog = el('dialog', {
      class: `bh-modal ${className}`, 'aria-label': title,
      onclick: (e) => { if (e.target === dialog) dialog.close(); },
      onclose: () => { for (const frame of dialog.querySelectorAll('iframe')) dropFrame(frame); dialog.remove(); },
      onkeydown: (e) => e.stopPropagation(),
    },
      el('div', { class: 'bh-modal-box' },
        el('header', {}, el('h2', {}, title), iconButton('close', 'Close', () => dialog.close(), { class: 'bh-head-button' })),
        ...content));
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
  }

  // Native instant list picker (~200ms, 0 MB iframe) with automatic iframe fallback.
  async function showLists(box, onpick) {
    if (settings.useFrames) { showListsIframe(box, onpick); return; }
    const spinner = el('div', { class: 'bh-spinner is-active', role: 'status', 'aria-label': 'Loading' });
    box.replaceChildren(spinner);
    try {
      const lists = await BH.api.fetchMyLists();
      if (!box.isConnected) return;
      if (!lists.length) {
        box.replaceChildren(el('div', { class: 'bh-note', role: 'status' },
          el('p', {}, 'You don’t have any lists yet. You can paste a list’s link above.')));
        return;
      }
      const feed = el('div', { class: 'bh-feed' },
        lists.map((l) => el('button', {
          type: 'button', class: 'bh-list-pick',
          onclick: () => onpick({ listId: l.listId, name: l.name }),
        },
          l.banner
            ? el('img', { class: 'bh-list-thumb', src: BH.mediaUrl(l.banner, 'small'), alt: '', loading: 'lazy', referrerPolicy: 'no-referrer' })
            : el('span', { class: 'bh-list-thumb' }, BH.icon('list')),
          el('span', { class: 'bh-list-info' },
            el('span', { class: 'bh-list-name' }, l.name),
            el('span', { class: 'bh-list-sub' }, [l.members, l.ownerHandle && `@${l.ownerHandle}`, l.isPrivate && 'Private'].filter(Boolean).join(' · '))))));
      box.replaceChildren(feed);
    } catch {
      if (!box.isConnected) return;
      showListsIframe(box, onpick);
    }
  }

  function showListsIframe(box, onpick) {
    const addresses = [myHandle && `/${myHandle}/lists`, '/i/lists/add_member'].filter(Boolean);
    const attempt = () => {
      for (const old of box.querySelectorAll('iframe')) dropFrame(old);
      const address = addresses.shift();
      if (!address) {
        box.replaceChildren(el('div', { class: 'bh-note', role: 'status' },
          el('p', {}, 'X couldn’t load your lists. You can still paste a list’s link above.'),
          el('button', { type: 'button', class: 'bh-link', onclick: () => showLists(box, onpick) }, BH.icon('refresh'), 'Try again')));
        return;
      }
      const spinner = el('div', { class: 'bh-spinner is-active', role: 'status', 'aria-label': 'Loading' });
      const frame = makeFrame({ role: 'lists', type: 'lists' }, address, 'Your lists', (message) => {
        if (message.type === 'handle') setHandle(message.handle);
        else if (message.type === 'pick-list') onpick({ listId: message.listId, name: message.name });
        else if (message.type === 'ready') { frame.classList.remove('is-loading'); spinner.remove(); }
      });
      frame.classList.add('is-loading');
      box.replaceChildren(spinner, frame);
      trackFrameWindow(frame);
      const info = frames.get(frame);
      if (info) info.timer = setTimeout(() => { if (frame.isConnected && frame.classList.contains('is-loading')) attempt(); }, REVEAL_ANYWAY_AFTER);
    };
    attempt();
  }

  function openAddColumn(startType = '', startValue = '') {
    const pane = el('div', { class: 'bh-add-pane' });
    const grid = el('div', { class: 'bh-type-grid' }, Object.entries(BH.TYPES).map(([type, info]) =>
      el('button', { type: 'button', class: 'bh-type', dataset: { type }, onclick: () => pick(type) }, BH.icon(info.icon), el('span', {}, info.label))));
    const dialog = openDialog(startType === 'search' ? 'Search' : 'Choose a column type to add', 'bh-add', el('div', { class: 'bh-add-body' }, grid, pane));

    const finish = (type, opts) => { dialog.close(); addColumn(type, opts); };
    const clear = () => { for (const frame of pane.querySelectorAll('iframe')) dropFrame(frame); };

    function pick(type, value = '') {
      const info = BH.TYPES[type];
      if (!info.needs) { finish(type, {}); return; }
      for (const button of grid.children) button.classList.toggle('is-picked', button.dataset.type === type);
      clear();
      const words = {
        handle: ['Add a user', 'NASA', '@handle'],
        query: ['Search Tweets', 'from:nasa filter:images', 'Words, #hashtag, from:user'],
        list: ['Paste a list link, or pick one of yours below', '', 'https://x.com/i/lists/…'],
      }[info.needs];
      const input = el('input', { type: 'text', value, placeholder: words[2], spellcheck: false, autocomplete: 'off', 'aria-label': words[0] });
      const error = el('p', { class: 'bh-error', role: 'alert' });
      const preview = el('div', { class: 'bh-preview' });
      const read = () => {
        const text = input.value.trim();
        if (info.needs === 'handle') return cleanHandle(text) ? { handle: cleanHandle(text) } : null;
        if (info.needs === 'query') return text ? { query: text } : null;
        const listId = text.match(/(\d{5,})/)?.[1];
        return listId ? { listId } : null;
      };
      const problem = { handle: 'Enter a handle, like @nasa.', query: 'Enter something to search for.', list: 'That link has no list number in it. It should look like x.com/i/lists/12345.' }[info.needs];
      const submit = () => { const opts = read(); if (opts) finish(type, opts); else { error.textContent = problem; input.focus(); } };
      const showPreview = async () => {
        const opts = read();
        error.textContent = opts ? '' : problem;
        if (!opts) return;
        for (const frame of preview.querySelectorAll('iframe')) dropFrame(frame);
        const spinner = el('div', { class: 'bh-spinner is-active', role: 'status', 'aria-label': 'Loading' });
        preview.replaceChildren(spinner);
        const mountPreviewIframe = () => {
          if (!preview.isConnected) return;
          const reveal = () => { if (frame.isConnected) { frame.classList.remove('is-loading'); spinner.remove(); } };
          const frame = makeFrame({ role: 'preview', type }, info.path(opts), 'Preview', (m) => { if (m.type === 'ready') reveal(); });
          frame.classList.add('is-loading');
          preview.replaceChildren(spinner, frame);
          trackFrameWindow(frame);
          const finfo = frames.get(frame);
          if (finfo) finfo.timer = setTimeout(reveal, REVEAL_ANYWAY_AFTER);
        };
        if (settings.useFrames) { mountPreviewIframe(); return; }
        try {
          const tl = await BH.api.fetchColumn(type, opts);
          if (!preview.isConnected) return;
          const noopCb = { openPath: () => {}, openPhotos: () => {}, openCompose: () => {}, openInteractive: () => {} };
          const feed = el('div', { class: 'bh-feed' });
          for (const it of tl.items.slice(0, 8)) {
            if (it.isPromoted && settings.hideAds) continue;
            const node = BH.render.renderItem(it, noopCb, settings);
            if (node) feed.append(node);
          }
          if (!feed.childElementCount) feed.append(el('div', { class: 'bh-feed-status' }, el('p', {}, 'No Tweets found.')));
          preview.replaceChildren(feed);
        } catch {
          mountPreviewIframe();
        }
      };
      pane.replaceChildren(
        el('form', { class: 'bh-add-form', onsubmit: (e) => { e.preventDefault(); if (info.needs === 'list') submit(); else showPreview(); } },
          el('label', {}, words[0]), input, error,
          el('div', { class: 'bh-row' },
            info.needs !== 'list' && el('button', { type: 'submit', class: 'bh-button is-quiet' }, 'Preview'),
            el('button', { type: 'button', class: 'bh-button', onclick: submit }, 'Add column'))),
        preview);
      if (info.needs === 'list') showLists(preview, (list) => finish('list', list));
      input.focus();
      if (value) showPreview();
    }
    if (startType) pick(startType, startValue);
  }

  function openSettings() {
    const set = (key, value) => {
      const prev = settings;
      settings = { ...settings, [key]: value };
      save();
      paintSettings();
      syncFramesConfig();
      if (prev.useFrames !== settings.useFrames) applyFrameMode();
      else if (prev.hideAds !== settings.hideAds || prev.twitterWords !== settings.twitterWords) {
        for (const view of views.values()) {
          if (view.mode === 'native' && view.loadedOnce) {
            updateNewBar(view);
            setState(view, { atTop: view.atTop, waiting: countVisiblePending(view) > 0 });
            renderNativeItems(view, { preserveScroll: true });
          }
        }
      }
    };
    const takeover = localStorage.getItem('bh.takeover') !== '0';
    openDialog('Settings', 'bh-settings', el('div', { class: 'bh-settings-body' },
      choice('Theme', settings.theme, [['dark', 'Dark'], ['light', 'Light']], (v) => set('theme', v)),
      choice('Column width', settings.width, [['narrow', 'Narrow'], ['medium', 'Medium'], ['wide', 'Wide']], (v) => set('width', v)),
      choice('Font size', String(settings.fontSize), [['12', 'Smallest'], ['13', 'Small'], ['14', 'Medium'], ['15', 'Large'], ['16', 'Largest']], (v) => set('fontSize', Number(v))),
      check('Stream new Tweets when a column is at the top', settings.stream, (v) => set('stream', v)),
      check('Autoplay videos', settings.autoplay, (v) => set('autoplay', v)),
      check('Hide ads', settings.hideAds, (v) => set('hideAds', v)),
      check('Hide view counts', settings.hideViews, (v) => set('hideViews', v)),
      check('Hide paid blue ticks', settings.hidePaidChecks, (v) => set('hidePaidChecks', v)),
      check('Say Tweet and Retweet', settings.twitterWords, (v) => set('twitterWords', v)),
      check('Use X’s own frames (higher RAM, no direct API calls)', settings.useFrames, (v) => set('useFrames', v)),
      check('Open the deck whenever I go to x.com', takeover, (v) => localStorage.setItem('bh.takeover', v ? '1' : '0'))));
  }

  function openShortcuts() {
    const rows = [['N', 'New Tweet'], ['S', 'Search'], ['A', 'Add column'], ['1 … 9', 'Go to column 1–9'], ['0', 'Go to last column'],
      ['← →', 'Previous or next column'], ['Esc', 'Close a Tweet or the composer'], ['J K', 'Next or previous Tweet'],
      ['Enter', 'Open selected Tweet'], ['L', 'Like selected Tweet'], ['T', 'Retweet selected Tweet'], ['R', 'Reply to selected Tweet'], ['?', 'Show this list']];
    openDialog('Keyboard shortcuts', 'bh-shortcuts', el('dl', {}, rows.map(([key, text]) => el('div', {}, el('dt', {}, key), el('dd', {}, text)))));
  }

  let noticeTimer = 0;
  function showNotice(text, action = '', onclick = null) {
    clearTimeout(noticeTimer);
    document.querySelector('.bh-notice')?.remove();
    const notice = el('div', { class: 'bh-notice', role: 'status' }, el('span', {}, text),
      action && onclick && el('button', { type: 'button', class: 'bh-link', onclick: () => { notice.remove(); onclick(); } }, action));
    document.body.append(notice);
    noticeTimer = setTimeout(() => notice.remove(), 6000);
  }

  // ----------------------------------------- keyboard (deck + native J/K/L/T/R/Enter)

  let current = 0;
  const columnIndexOf = (frame) => columns.findIndex((c) => {
    const view = views.get(c.id);
    return view && (frame ? (view.frame === frame || view.panels.some((p) => p.frame === frame)) : view.root.matches(':focus-within'));
  });

  function activeNativeContainer(view) {
    const topPanel = view?.panels.at(-1);
    if (topPanel) return topPanel.feed ? topPanel : null;
    return view?.mode === 'native' && view.feed ? view : null;
  }

  function selectItem(container, idx, scroll = true) {
    const nodes = container.feed?.querySelectorAll('.bh-tweet');
    if (!nodes?.length) return null;
    for (const prev of container.feed.querySelectorAll('.bh-tweet.is-selected')) prev.classList.remove('is-selected');
    const clamped = Math.max(0, Math.min(nodes.length - 1, idx));
    container.selectedIdx = clamped;
    const node = nodes[clamped];
    node.classList.add('is-selected');
    if (scroll) {
      node.focus({ preventScroll: true });
      node.scrollIntoView({ behavior: calm() ? 'instant' : 'smooth', block: 'nearest' });
    }
    return node;
  }

  function pressKey(key, fromFrame = null) {
    const dialog = document.querySelector('dialog[open]');
    if (dialog) { if (key === 'Escape') dialog.close(); return; }
    const active = columnIndexOf(fromFrame);
    if (active >= 0) current = active;
    const go = (i) => { if (columns[i]) { current = i; showColumn(columns[i].id); } };

    if (key === 'n') openCompose();
    else if (key === 's') openAddColumn('search');
    else if (key === 'a') openAddColumn();
    else if (key === '?') openShortcuts();
    else if (key === '0') go(columns.length - 1);
    else if (/^[1-9]$/.test(key)) go(Number(key) - 1);
    else if (key === 'ArrowRight') go(Math.min(columns.length - 1, current + 1));
    else if (key === 'ArrowLeft') go(Math.max(0, current - 1));
    else if (key === 'Escape') {
      const open = (active >= 0 && views.get(columns[active].id)?.panels.length ? views.get(columns[active].id) : null)
        || [...views.values()].findLast((v) => v.panels.length);
      const options = [...views.values()].find((v) => !v.options.hidden);
      if (options) toggleOptions(options, false);
      else if (app.classList.contains('is-composing')) closeCompose();
      else if (open) closePanel(open);
    } else if (!fromFrame && columns[current]) {
      const view = views.get(columns[current].id);
      const container = activeNativeContainer(view);
      if (!container) return;
      if (key === 'j') selectItem(container, container.selectedIdx + 1);
      else if (key === 'k') selectItem(container, container.selectedIdx <= 0 ? 0 : container.selectedIdx - 1);
      else if (key === 'Enter' || key === 'l' || key === 't' || key === 'r') {
        const node = container.feed.querySelector('.bh-tweet.is-selected')
          || container.feed.querySelector('.bh-tweet.is-focal')
          || selectItem(container, Math.max(0, container.selectedIdx));
        if (!node) return;
        const tweet = node._tweet;
        if (key === 'Enter') { node.click(); return; }
        if (!tweet) return;
        const cb = makeRenderCallbacks(view);
        if (key === 'l') BH.render.toggleLike(tweet, node, cb);
        else if (key === 't') BH.render.toggleRetweet(tweet, node, cb);
        else if (key === 'r') openCompose(tweet.id);
      }
    }
  }

  addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.target.closest?.('input, textarea, select, [contenteditable]')) {
      if (event.key === 'Escape' && !event.isComposing) pressKey('Escape');
      return;
    }
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (/^(?:[nsajkltr?0-9]|Escape|Enter|ArrowLeft|ArrowRight)$/.test(key)) {
      if (key === 'Enter' && event.target.closest?.('button, a')) return;
      event.preventDefault();
      pressKey(key);
    }
  });

  // ----------------------------------------------------------------- layout

  const composeButton = el('button', {
    type: 'button', class: 'bh-compose', title: 'New Tweet (N)', 'aria-label': 'New Tweet', 'aria-expanded': 'false',
    onclick: () => (app.classList.contains('is-composing') ? closeCompose() : openCompose()),
  }, BH.icon('quill'), el('span', { class: 'bh-label' }, 'Tweet'));
  const navList = el('div', { class: 'bh-nav-columns' });
  const navItem = (icon, label, onclick, hint = '') => el('button', { type: 'button', class: 'bh-nav', title: hint ? `${label} (${hint})` : label, 'aria-label': label, onclick },
    BH.icon(icon), el('span', { class: 'bh-label' }, label));
  const expandButton = navItem('expand', 'Collapse', () => { settings = { ...settings, navExpanded: !settings.navExpanded }; save(); paintSettings(); });
  const nav = el('nav', { class: 'bh-sidebar', 'aria-label': 'Deck' },
    composeButton,
    el('button', { type: 'button', class: 'bh-search', title: 'Search (S)', 'aria-label': 'Search', onclick: () => openAddColumn('search') }, BH.icon('search'), el('span', { class: 'bh-label' }, 'Search')),
    navList,
    el('hr'),
    navItem('plus', 'Add column', () => openAddColumn(), 'A'),
    el('span', { class: 'bh-gap' }),
    expandButton,
    navItem('keyboard', 'Shortcuts', openShortcuts, '?'),
    navItem('gear', 'Settings', openSettings),
    navItem('exit', 'Regular X', () => open('/home?deck=0', '_blank', 'noopener,noreferrer')));

  const drawerTitle = el('h2', {}, 'New Tweet');
  const drawerSpinner = el('div', { class: 'bh-spinner' });
  const drawerBody = el('div', { class: 'bh-column-body' }, drawerSpinner);
  const drawer = el('aside', { class: 'bh-drawer', 'aria-label': 'Compose', inert: true },
    el('header', { class: 'bh-column-head' }, drawerTitle, iconButton('close', 'Close', () => closeCompose(), { class: 'bh-head-button' })), drawerBody);

  const columnsRow = el('div', { class: 'bh-columns' });
  const empty = el('div', { class: 'bh-empty', hidden: true }, el('h2', {}, 'No columns yet'),
    el('button', { type: 'button', class: 'bh-button', onclick: () => openAddColumn() }, 'Add a column'));
  const scroller = el('main', { class: 'bh-scroller' }, columnsRow, empty);
  const signIn = !BH.signedIn() && el('div', { class: 'bh-signin', role: 'status' }, 'You’re signed out of X, so most columns can’t load.',
    el('a', { class: 'bh-button', href: '/i/flow/login?redirect_after_login=%2Fhome' }, 'Sign in'));
  const app = el('div', { class: 'bh-app' }, nav, drawer, el('div', { class: 'bh-content' }, signIn, scroller));

  function renderNav() {
    navList.replaceChildren(...columns.map((column, i) => {
      const { title, sub } = columnTitle(column);
      const label = [title, column.type === 'list' ? '' : sub].filter(Boolean).join(' ');
      const button = navItem(BH.TYPES[column.type].icon, label, () => { current = i; showColumn(column.id); }, i < 9 ? String(i + 1) : '');
      button.dataset.id = column.id;
      const view = views.get(column.id);
      if (view) view.navButton = button;
      button.classList.toggle('has-new', Boolean(view?.waiting && !(view.atTop && settings.stream)));
      return button;
    }));
  }

  function paintSettings() {
    root.dataset.bhTheme = settings.theme;
    root.dataset.bhWidth = settings.width;
    root.toggleAttribute('data-bh-no-views', settings.hideViews);
    root.toggleAttribute('data-bh-no-checks', settings.hidePaidChecks);
    root.style.setProperty('--bh-size', `${settings.fontSize}px`);
    app.classList.toggle('is-nav-open', settings.navExpanded);
    expandButton.setAttribute('aria-label', settings.navExpanded ? 'Collapse sidebar' : 'Expand sidebar');
    expandButton.title = settings.navExpanded ? 'Collapse sidebar' : 'Expand sidebar';
    composeButton.querySelector('.bh-label').textContent = BH.render.word('tweet', settings.twitterWords);
    BH.render.setAutoplay(settings.autoplay);
    for (const view of views.values()) setState(view, view);
  }

  // Single storage listener for multi-tab sync (replaces N per-iframe storage listeners).
  chrome.storage.onChanged.addListener((changes, area) => {
    // While a save of ours is on its way, this is an older state that it will replace.
    if (area !== 'local' || savesInFlight) return;
    const nextSettings = changes.settings?.newValue ? { ...BH.DEFAULT_SETTINGS, ...changes.settings.newValue } : settings;
    const nextColumns = Array.isArray(changes.columns?.newValue) ? changes.columns.newValue : columns;
    if (stableJson([nextSettings, nextColumns]) === stableJson([settings, columns])) return;
    if (changes.settings?.newValue) {
      const prev = settings;
      settings = nextSettings;
      paintSettings();
      syncFramesConfig();
      if (prev.useFrames !== settings.useFrames) applyFrameMode();
      else if (prev.hideAds !== settings.hideAds || prev.twitterWords !== settings.twitterWords) {
        for (const view of views.values()) {
          if (view.mode === 'native' && view.loadedOnce) {
            updateNewBar(view);
            setState(view, { atTop: view.atTop, waiting: countVisiblePending(view) > 0 });
            renderNativeItems(view, { preserveScroll: true });
          }
        }
      }
    }
    if (Array.isArray(changes.columns?.newValue)) {
      const prevOpts = new Map(columns.map((c) => [c.id, c.opts || {}]));
      columns = nextColumns;
      render();
      syncFramesConfig();
      const RELOAD_KEYS = ['timeline', 'order', 'handle', 'replies', 'query', 'top', 'listId'];
      const FILTER_KEYS = ['noRetweets', 'mediaOnly', 'exclude'];
      for (const col of columns) {
        const view = views.get(col.id);
        const oldOpts = prevOpts.get(col.id);
        if (!view || !oldOpts || view.mode !== 'native' || !view.loadedOnce) continue;
        const nextOpts = col.opts || {};
        if (RELOAD_KEYS.some((k) => oldOpts[k] !== nextOpts[k])) {
          load(view);
        } else if (FILTER_KEYS.some((k) => oldOpts[k] !== nextOpts[k])) {
          updateNewBar(view);
          setState(view, { atTop: view.atTop, waiting: countVisiblePending(view) > 0 });
          renderNativeItems(view, { preserveScroll: true });
        }
      }
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.bh === 'is-deck') sendResponse({ deck: true });
  });

  document.body.replaceChildren(app);
  paintSettings();
  render();

  // Fetch viewer handle cleanly in the background (~100ms, zero iframe).
  if (BH.signedIn() && !settings.useFrames) {
    BH.api.fetchViewer().then((me) => { if (me?.handle) setHandle(me.handle); }).catch(() => {});
  }
};
