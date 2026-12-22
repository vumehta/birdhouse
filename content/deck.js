// The deck: replaces x.com/home with a sidebar and a row of columns, each of
// which is a real X page in a same-origin frame using your normal login.
BH.startDeck = async () => {
  // Replace X's page before any of it loads. This has to be document.open() and not
  // window.stop(): after a stop the browser keeps waiting for X's stylesheet and
  // never paints, and it also ignores a later document.open().
  document.open();
  document.write('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Birdhouse</title></head><body></body></html>');
  document.close();
  const root = document.documentElement;
  root.dataset.bh = 'deck';

  // X counts requests per 15 minutes, separately for each kind of column. In
  // December 2026 it allowed 50 for search, 187 for Home, 250 for profiles, 500 for
  // lists and 1500 for notifications. SPACING is the seconds between two requests of
  // one kind, shared by all columns of that kind, and uses about half of those.
  const LOOK_EVERY = 30;
  const SPACING = { search: 36, home: 10, user: 8, list: 4, notifications: 2, mentions: 2 };
  const OTHER_SPACING = 120;
  const LIMITED_FOR = 5 * 60 * 1000;  // how long to leave a kind alone after X says "too many"
  const RELOAD_AFTER = 5 * 60 * 1000; // for pages that cannot look for new tweets
  const REVEAL_ANYWAY_AFTER = 9000;
  const REST_AFTER = 60 * 1000;       // how long a column is far off screen before it is unloaded

  let { settings, columns } = await BH.loadState();
  let myHandle = '';
  const views = new Map();  // column id -> view
  const frames = new Map(); // iframe element -> { onMessage }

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

  const save = async () => {
    try {
      await chrome.storage.local.set({ settings, columns });
    } catch (error) {
      // Happens when the extension was updated or reloaded under an open deck.
      console.error('Birdhouse could not save:', error);
      showNotice('Birdhouse was updated. Reload this page to keep your changes.', 'Reload', () => location.reload());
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
    frame.name = `bh:${JSON.stringify(ctx)}`;
    frame.src = path;
    frames.set(frame, { onMessage });
    return frame;
  }
  function dropFrame(frame) {
    if (!frame) return;
    frames.delete(frame);
    frame.remove();
  }
  const tell = (frame, type) => frame?.contentWindow?.postMessage({ bh: 1, type }, location.origin);

  addEventListener('message', (event) => {
    if (event.origin !== location.origin || event.data?.bh !== 1) return;
    for (const [frame, { onMessage }] of frames) {
      if (frame.contentWindow !== event.source) continue;
      if (event.data.type === 'key') pressKey(event.data.key, frame);
      else onMessage(event.data, frame);
      return;
    }
  });

  // Loading a column costs a full X page, so start them one after another.
  const queue = [];
  let busy = false;
  async function enqueue(task) {
    queue.push(task);
    if (busy) return;
    busy = true;
    while (queue.length) {
      queue.shift()();
      await new Promise((r) => setTimeout(r, 350));
    }
    busy = false;
  }

  // ---------------------------------------------------------------- columns

  function createColumn(column) {
    const type = BH.TYPES[column.type];
    const view = {
      column, frame: null, loading: null, atTop: true, waiting: false, touched: Date.now(), lookAt: 0, panels: [], strayed: false,
      farSince: 0,    // when it went more than a screen away, or 0 while it is near
      resting: false, // unloaded because it was far off screen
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
    view.body = el('div', { class: 'bh-column-body' }, el('div', { class: 'bh-spinner', role: 'status', 'aria-label': 'Loading' }));
    view.root = el('section', { class: 'bh-column', id: `bh-col-${column.id}`, tabIndex: -1, dataset: { id: column.id } },
      view.head, view.options, view.body);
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

  // Only load a column once it is on screen.
  const loadSoon = (view) => {
    if (view.frame || view.loading) return;
    enqueue(() => { if (views.has(view.column.id) && !view.frame && !view.loading) load(view); });
  };
  const onScreen = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const view = views.get(entry.target.dataset.id);
      if (!view) continue;
      view.root.classList.toggle('is-on-screen', entry.isIntersecting);
      if (entry.isIntersecting) loadSoon(view);
    }
  });

  // A loaded column takes about 90 MB, so unload the ones more than a screen away, and
  // load them again when they come closer. The margin has to be scrollMargin: rootMargin
  // does not reach past the edge of the row the columns scroll in.
  const nearby = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const view = views.get(entry.target.dataset.id);
      if (!view) continue;
      view.farSince = entry.isIntersecting ? 0 : Date.now();
      if (entry.isIntersecting && view.resting) loadSoon(view);
    }
  }, { scrollMargin: '0px 100%' });

  // Only a column at the top with nothing going on, which would show its newest tweets
  // anyway. The frame has the last word.
  const canRest = (view) => view.farSince > 0 && view.frame && !view.loading && view.atTop && !view.panels.length
    && view.options.hidden && view.backButton.hidden && view.column.type !== 'messages'
    && document.activeElement !== view.frame && Date.now() >= (limitedUntil.get(view.column.type) || 0);
  function restFarColumns(now) {
    for (const view of views.values()) {
      if (!canRest(view) || now - view.farSince < REST_AFTER) continue;
      view.farSince = now; // if the frame says no, ask again later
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

  // Loads a fresh copy behind the current one and swaps when it has tweets to
  // show, so refreshing never flashes an empty column.
  function load(view) {
    dropFrame(view.loading);
    const { column } = view;
    const path = BH.TYPES[column.type].path(column.opts);
    const base = new URL(path, location.origin).pathname.toLowerCase();
    const { title, sub } = columnTitle(column);
    let firstState = { atTop: true, waiting: false };
    const next = makeFrame({ role: 'column', id: column.id, type: column.type, opts: column.opts }, path, `${title} ${sub}`.trim(),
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
    view.body.append(next);
    const reveal = () => {
      if (view.loading !== next) return;
      dropFrame(view.frame);
      view.frame = next;
      view.loading = null;
      view.lookAt = Date.now() + lookEvery(column.type);
      next.classList.remove('is-loading');
      view.root.classList.add('is-loaded');
      setStrayed(view, '', base);
      setState(view, firstState);
      // You went to this column before it was loaded: give its page the keyboard.
      if (document.activeElement === view.root) next.focus({ preventScroll: true });
    };
    // Sign-in prompts, empty searches and errors never count as "ready".
    setTimeout(reveal, REVEAL_ANYWAY_AFTER);
  }

  function setState(view, { atTop, waiting }) {
    view.atTop = atTop;
    view.waiting = waiting;
    const unread = waiting && !(atTop && settings.stream);
    view.root.classList.toggle('has-new', unread);
    navButton(view.column.id)?.classList.toggle('has-new', unread);
  }

  // If X itself navigates the column somewhere else, offer the way back.
  function setStrayed(view, path, base) {
    const here = path ? new URL(path, location.origin).pathname.toLowerCase() : base;
    const known = here === base || /^\/(?:compose|home|i\/(?:history|chat|bookmarks|lists))/.test(here) || here.startsWith(`${base}/`)
      || (view.column.type === 'trending' && here.startsWith('/explore')) || (view.column.type === 'messages' && here.startsWith('/messages'));
    view.backButton.hidden = known;
  }

  function setHandle(handle) {
    if (handle === myHandle) return;
    myHandle = handle;
    for (const view of views.values()) paintTitle(view);
    renderNav();
  }

  function toTop(view) {
    if (!view.frame) { load(view); return; }
    if (view.atTop && !view.waiting) load(view);
    else tell(view.frame, 'top');
  }

  // ------------------------------------------------- looking for new tweets

  const limitedUntil = new Map(); // column type -> time

  const lookEvery = (type) => {
    const sameKind = [...views.values()].filter((view) => view.column.type === type).length;
    return Math.max(LOOK_EVERY, (SPACING[type] ?? OTHER_SPACING) * sameKind) * 1000;
  };

  // One column at a time, the one that has waited longest first. A column that is
  // scrolled down waits until it is back at the top, so nothing moves while you read.
  setInterval(() => {
    if (document.hidden || !settings.stream) return;
    const now = Date.now();
    restFarColumns(now);
    const [view] = [...views.values()]
      .filter((v) => v.frame && !v.loading && v.atTop && v.column.type !== 'messages'
        && now >= v.lookAt && now >= (limitedUntil.get(v.column.type) || 0))
      .sort((a, b) => a.lookAt - b.lookAt);
    if (!view) return;
    view.lookAt = now + lookEvery(view.column.type);
    tell(view.frame, 'look');
  }, 1000);

  function looked(view, result) {
    if (result === 'asked') view.touched = Date.now();
    else if (result === 'later') view.lookAt = Date.now() + 2000;
    // X has no shortcut on a timeline with nothing in it yet: only a fresh copy helps.
    else if (Date.now() - view.touched > RELOAD_AFTER && !view.panels.length) {
      enqueue(() => { if (view.frame && !view.loading && views.has(view.column.id)) load(view); });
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
      const at = columnsRow.children[index];
      if (at === view.root) return;
      // moveBefore keeps the frame alive; plain insertion would reload the column.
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
    (view.panels.at(-1)?.frame || view.frame || view.root).focus({ preventScroll: true });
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
      if (value === '' || value === false || value === undefined) delete opts[key];
      else opts[key] = value;
      save();
      paintTitle(view);
      if (reload) load(view);
    };
    const tweets = BH.TWEET_TYPES.has(column.type);
    const fields = [];
    if (column.type === 'home') {
      fields.push(choice('Timeline', opts.timeline || 'following', [['following', 'Following'], ['for-you', 'For you']], (v) => set('timeline', v)));
      fields.push(choice('Following order', opts.order || 'recent', [['recent', 'Latest'], ['popular', 'Popular']], (v) => set('order', v)));
    }
    if (column.type === 'user') {
      fields.push(textField('Handle', opts.handle, (v) => { const h = cleanHandle(v); if (h) set('handle', h, true); }));
      fields.push(check('Include replies', Boolean(opts.replies), (v) => set('replies', v, true)));
    }
    if (column.type === 'search') {
      fields.push(textField('Search', opts.query, (v) => { if (v.trim()) set('query', v.trim(), true); }));
      fields.push(choice('Order', opts.top ? 'top' : 'latest', [['latest', 'Latest'], ['top', 'Top']], (v) => set('top', v === 'top', true)));
    }
    if (column.type === 'list') fields.push(textField('Name', opts.name || '', (v) => set('name', v.trim())));
    if (tweets) {
      fields.push(check('Show Retweets', !opts.noRetweets, (v) => set('noRetweets', !v)));
      fields.push(check('Only Tweets with photos or video', Boolean(opts.mediaOnly), (v) => set('mediaOnly', v)));
      fields.push(textField('Hide Tweets containing', opts.exclude || '', (v) => set('exclude', v.trim()), 'word, another word'));
    }
    if (tweets) {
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

  // -------------------------------------------------------- drag to reorder

  function startDrag(event, view) {
    if (event.button) return;
    event.preventDefault();
    const grip = view.handle;
    grip.setPointerCapture(event.pointerId);
    app.classList.add('is-dragging');
    view.root.classList.add('is-dragged');
    let target = null;
    const move = (e) => {
      const box = scroller.getBoundingClientRect();
      if (e.clientX > box.right - 60) scroller.scrollLeft += 16;
      if (e.clientX < box.left + 60) scroller.scrollLeft -= 16;
      const others = columns.map((c) => views.get(c.id).root);
      target = others.findIndex((node) => { const r = node.getBoundingClientRect(); return e.clientX < r.left + r.width / 2; });
      if (target < 0) target = others.length;
      others.forEach((node, i) => {
        node.classList.toggle('drop-before', i === target);
        node.classList.toggle('drop-after', target === others.length && i === others.length - 1);
      });
    };
    const finish = (e) => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', finish);
      grip.removeEventListener('pointercancel', finish);
      app.classList.remove('is-dragging');
      for (const { root: node } of views.values()) node.classList.remove('is-dragged', 'drop-before', 'drop-after');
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

  function openPanel(view, path) {
    toggleOptions(view, false);
    const about = BH.describePath(path);
    const panel = {};
    const close = () => closePanel(view, panel);
    const add = about.column && el('button', { type: 'button', class: 'bh-link', onclick: () => { close(); addColumn(about.column.type, about.column.opts); } }, 'Add column');
    panel.frame = makeFrame({ role: 'detail', type: 'detail' }, path, about.title, (message) => {
      if (message.type === 'ready') panel.root.classList.add('is-loaded');
      else handleFrameRequest(view, message);
    });
    panel.root = el('div', { class: 'bh-panel', role: 'region', 'aria-label': about.title },
      el('header', { class: 'bh-column-head' },
        el('button', { type: 'button', class: 'bh-back', onclick: close }, BH.icon('back'), el('span', {}, about.title)),
        add,
        el('a', { class: 'bh-head-button', href: path, target: '_blank', rel: 'noopener', title: 'Open in a new tab', 'aria-label': 'Open in a new tab' }, BH.icon('exit'))),
      el('div', { class: 'bh-column-body' }, el('div', { class: 'bh-spinner', role: 'status', 'aria-label': 'Loading' }), panel.frame));
    view.panels.push(panel);
    view.root.append(panel.root);
    setTimeout(() => panel.root.classList.add('is-loaded'), REVEAL_ANYWAY_AFTER);
    panel.root.querySelector('.bh-back').focus({ preventScroll: true });
  }

  function closePanel(view, panel = view.panels.at(-1)) {
    const at = view.panels.indexOf(panel);
    if (at < 0) return false;
    for (const gone of view.panels.splice(at)) {
      gone.root.classList.add('is-leaving');
      setTimeout(() => { dropFrame(gone.frame); gone.root.remove(); }, calm() ? 0 : 180);
    }
    focusColumn(view);
    return true;
  }

  // ----------------------------------------------------------- photo viewer

  function openPhotos({ images, index, path }, view) {
    let at = index;
    const img = el('img', { class: 'bh-photo', alt: '' });
    const count = el('span', { class: 'bh-photo-count' });
    const original = el('a', { class: 'bh-link', target: '_blank', rel: 'noopener' }, 'View original');
    const show = (next) => {
      at = (next + images.length) % images.length;
      img.src = images[at].src;
      img.alt = images[at].alt;
      original.href = images[at].src.replace('name=large', 'name=orig');
      count.textContent = images.length > 1 ? `${at + 1} of ${images.length}` : '';
    };
    const many = images.length > 1;
    const dialog = el('dialog', { class: 'bh-viewer', 'aria-label': 'Photo', onclick: (e) => { if (e.target === dialog || e.target.classList.contains('bh-stage')) dialog.close(); },
      onclose: () => dialog.remove(),
      onkeydown: (e) => { if (many && e.key === 'ArrowLeft') show(at - 1); if (many && e.key === 'ArrowRight') show(at + 1); e.stopPropagation(); } },
      iconButton('close', 'Close', () => dialog.close(), { class: 'bh-viewer-close' }),
      el('div', { class: 'bh-stage' },
        many && iconButton('back', 'Previous photo', () => show(at - 1), { class: 'bh-viewer-step' }),
        img,
        many && iconButton('next', 'Next photo', () => show(at + 1), { class: 'bh-viewer-step' })),
      el('footer', {}, count, original,
        el('button', { type: 'button', class: 'bh-link', onclick: () => { dialog.close(); openPanel(view, path); } }, 'View Tweet')));
    show(at);
    document.body.append(dialog);
    dialog.showModal();
  }

  // --------------------------------------------------------- compose drawer

  const compose = { frame: null, key: '' };

  function openCompose(replyTo = '') {
    const key = replyTo || 'new';
    if (!compose.frame || compose.key !== key) {
      dropFrame(compose.frame);
      compose.key = key;
      drawerTitle.textContent = replyTo ? 'Reply' : 'New Tweet';
      let opened = false;
      compose.frame = makeFrame({ role: 'compose', type: 'compose' }, replyTo ? `/intent/post?in_reply_to=${replyTo}` : '/compose/post', 'Write a Tweet',
        (message, frame) => {
          if (message.type === 'ready') drawer.classList.add('is-loaded');
          if (message.type !== 'path') return;
          const writing = /^\/(?:compose|intent)\//.test(message.path);
          opened ||= writing;
          // X leaves the composer once the tweet is sent or discarded.
          if (opened && !writing && frame === compose.frame && !/^\/i\/(?:jf|flow)\//.test(message.path)) {
            setTimeout(() => { if (frame === compose.frame) { closeCompose(); dropFrame(frame); compose.frame = null; } }, 900);
          }
        });
      drawer.classList.remove('is-loaded');
      drawerBody.append(compose.frame);
      setTimeout(() => drawer.classList.add('is-loaded'), REVEAL_ANYWAY_AFTER);
    }
    app.classList.add('is-composing');
    drawer.inert = false;
    composeButton.setAttribute('aria-expanded', 'true');
    compose.frame.focus();
  }
  // Closing only hides the drawer, so an unfinished tweet is still there next time.
  function closeCompose() {
    app.classList.remove('is-composing');
    drawer.inert = true;
    composeButton.setAttribute('aria-expanded', 'false');
    if (document.activeElement === compose.frame) composeButton.focus();
  }

  // ---------------------------------------------------------------- dialogs

  function openDialog(title, className, ...content) {
    document.querySelector('dialog.bh-modal')?.close();
    const dialog = el('dialog', { class: `bh-modal ${className}`, 'aria-label': title,
      onclick: (e) => { if (e.target === dialog) dialog.close(); },
      onclose: () => { for (const frame of dialog.querySelectorAll('iframe')) dropFrame(frame); dialog.remove(); },
      onkeydown: (e) => e.stopPropagation() },
      el('div', { class: 'bh-modal-box' },
        el('header', {}, el('h2', {}, title), iconButton('close', 'Close', () => dialog.close(), { class: 'bh-head-button' })),
        ...content));
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
  }

  // Shows X's own page of your lists. It lives under your handle; when the deck
  // has not seen that yet, /i/lists/add_member makes X forward to the same page.
  function showLists(box, onpick) {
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
      const spinner = el('div', { class: 'bh-spinner', role: 'status', 'aria-label': 'Loading' });
      const frame = makeFrame({ role: 'lists', type: 'lists' }, address, 'Your lists', (message) => {
        if (message.type === 'handle') setHandle(message.handle);
        else if (message.type === 'pick-list') onpick({ listId: message.listId, name: message.name });
        else if (message.type === 'ready') { frame.classList.remove('is-loading'); spinner.remove(); }
      });
      frame.classList.add('is-loading');
      box.replaceChildren(spinner, frame);
      setTimeout(() => { if (frame.isConnected && frame.classList.contains('is-loading')) attempt(); }, REVEAL_ANYWAY_AFTER);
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
      const showPreview = () => {
        const opts = read();
        error.textContent = opts ? '' : problem;
        if (!opts) return;
        for (const frame of preview.querySelectorAll('iframe')) dropFrame(frame);
        const spinner = el('div', { class: 'bh-spinner', role: 'status', 'aria-label': 'Loading' });
        const reveal = () => {
          if (!frame.isConnected) return;
          frame.classList.remove('is-loading');
          spinner.remove();
        };
        const frame = makeFrame({ role: 'preview', type, opts }, info.path(opts), 'Preview', (message) => {
          if (message.type === 'ready') reveal();
        });
        frame.classList.add('is-loading');
        preview.replaceChildren(spinner, frame);
        setTimeout(reveal, REVEAL_ANYWAY_AFTER);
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
    const set = (key, value) => { settings = { ...settings, [key]: value }; save(); paintSettings(); };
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
      check('Say Tweet and Retweet', settings.twitterWords, (v) => { set('twitterWords', v); if (!v) showNotice('Reload to see X’s own wording again.', 'Reload', () => location.reload()); }),
      check('Open the deck whenever I go to x.com', takeover, (v) => localStorage.setItem('bh.takeover', v ? '1' : '0'))));
  }

  function openShortcuts() {
    const rows = [['N', 'New Tweet'], ['S', 'Search'], ['A', 'Add column'], ['1 … 9', 'Go to column 1–9'], ['0', 'Go to last column'],
      ['← →', 'Previous or next column'], ['Esc', 'Close a Tweet or the composer'], ['J K', 'Next or previous Tweet'],
      ['Enter', 'Open selected Tweet'], ['L', 'Like selected Tweet'], ['T', 'Retweet selected Tweet'], ['R', 'Reply to selected Tweet'], ['?', 'Show this list']];
    openDialog('Keyboard shortcuts', 'bh-shortcuts', el('dl', {}, rows.map(([key, text]) => el('div', {}, el('dt', {}, key), el('dd', {}, text)))));
  }

  function showNotice(text, action, onclick) {
    document.querySelector('.bh-notice')?.remove();
    const notice = el('div', { class: 'bh-notice', role: 'status' }, el('span', {}, text),
      el('button', { type: 'button', class: 'bh-link', onclick: () => { notice.remove(); onclick(); } }, action));
    document.body.append(notice);
    setTimeout(() => notice.remove(), 8000);
  }

  // --------------------------------------------------------------- keyboard

  let current = -1;
  const columnIndexOf = (frame) => columns.findIndex((c) => {
    const view = views.get(c.id);
    return view && (frame ? (view.frame === frame || view.panels.some((p) => p.frame === frame)) : view.root.matches(':focus-within'));
  });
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
    }
  }
  addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.target.closest?.('input, textarea, select')) {
      if (event.key === 'Escape' && !event.isComposing) pressKey('Escape');
      return;
    }
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (/^(?:[nsa?0-9]|Escape|ArrowLeft|ArrowRight)$/.test(key)) { event.preventDefault(); pressKey(key); }
  });

  // ----------------------------------------------------------------- layout

  const composeButton = el('button', { type: 'button', class: 'bh-compose', title: 'New Tweet (N)', 'aria-label': 'New Tweet', 'aria-expanded': 'false',
    onclick: () => (app.classList.contains('is-composing') ? closeCompose() : openCompose()) }, BH.icon('quill'), el('span', { class: 'bh-label' }, 'Tweet'));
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
    navItem('exit', 'Regular X', () => open('/home?deck=0', '_blank', 'noopener')));

  const drawerTitle = el('h2', {}, 'New Tweet');
  const drawerBody = el('div', { class: 'bh-column-body' }, el('div', { class: 'bh-spinner' }));
  const drawer = el('aside', { class: 'bh-drawer', 'aria-label': 'Compose', inert: true },
    el('header', { class: 'bh-column-head' }, drawerTitle, iconButton('close', 'Close', closeCompose, { class: 'bh-head-button' })), drawerBody);

  const columnsRow = el('div', { class: 'bh-columns' });
  const empty = el('div', { class: 'bh-empty', hidden: true }, el('h2', {}, 'No columns yet'),
    el('button', { type: 'button', class: 'bh-button', onclick: () => openAddColumn() }, 'Add a column'));
  const scroller = el('main', { class: 'bh-scroller' }, columnsRow, empty);
  const signIn = !BH.signedIn() && el('div', { class: 'bh-signin', role: 'status' }, 'You’re signed out of X, so most columns can’t load.',
    el('a', { class: 'bh-button', href: '/i/flow/login?redirect_after_login=%2Fhome' }, 'Sign in'));
  const app = el('div', { class: 'bh-app' }, nav, drawer, el('div', { class: 'bh-content' }, signIn, scroller));

  const navButton = (id) => navList.querySelector(`[data-id="${CSS.escape(id)}"]`);
  function renderNav() {
    navList.replaceChildren(...columns.map((column, i) => {
      const { title, sub } = columnTitle(column);
      const label = [title, column.type === 'list' ? '' : sub].filter(Boolean).join(' ');
      const button = navItem(BH.TYPES[column.type].icon, label, () => { current = i; showColumn(column.id); }, i < 9 ? String(i + 1) : '');
      button.dataset.id = column.id;
      const view = views.get(column.id);
      button.classList.toggle('has-new', Boolean(view?.waiting && !(view.atTop && settings.stream)));
      return button;
    }));
  }

  function paintSettings() {
    root.dataset.bhTheme = settings.theme;
    root.dataset.bhWidth = settings.width;
    root.style.setProperty('--bh-size', `${settings.fontSize}px`);
    app.classList.toggle('is-nav-open', settings.navExpanded);
    expandButton.setAttribute('aria-label', settings.navExpanded ? 'Collapse sidebar' : 'Expand sidebar');
    expandButton.title = settings.navExpanded ? 'Collapse sidebar' : 'Expand sidebar';
    for (const view of views.values()) setState(view, view);
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.bh === 'is-deck') sendResponse({ deck: true });
  });

  document.body.replaceChildren(app);
  paintSettings();
  render();
};
