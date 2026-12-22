// Runs inside each X page the deck shows. It restyles the page (with frame.css),
// strips X's own chrome, streams new tweets, and hands clicks to the deck so a
// tweet opens on top of its column and the timeline keeps its place.
//
// ctx = { role: 'column' | 'preview' | 'detail' | 'compose' | 'lists', id, type, opts }
BH.startFrame = (ctx) => {
  const root = document.documentElement;
  const say = (type, data = {}) => window.parent.postMessage({ bh: 1, type, ...data }, location.origin);

  let settings = { ...BH.DEFAULT_SETTINGS };
  let opts = ctx.opts || {};
  const isTimeline = ctx.role === 'column' || ctx.role === 'preview';

  // X's current site first, then the older one that some accounts still get.
  const TWEET = '[role="article"][data-href], [data-testid="tweet"]';
  const NEW_TWEETS = 'button[aria-keyshortcuts="."]';
  const TWEET_TEXT = '[id$="-text"], [data-testid="tweetText"]';

  root.dataset.bh = 'frame';
  root.dataset.bhRole = ctx.role;
  root.dataset.bhType = ctx.type || '';

  // ---------------------------------------------------------------- settings

  function applySettings() {
    root.dataset.bhMedia = opts.media || 'medium';
    root.toggleAttribute('data-bh-no-views', settings.hideViews);
    root.toggleAttribute('data-bh-no-checks', settings.hidePaidChecks);
    root.style.setProperty('--bh-font-size', settings.fontSize);
    if (root.dataset.theme !== settings.theme) root.dataset.theme = settings.theme;
  }
  // X sets its own theme from a cookie. Overriding it here affects the deck only.
  new MutationObserver(() => {
    if (root.dataset.theme !== settings.theme) root.dataset.theme = settings.theme;
  }).observe(root, { attributes: true, attributeFilter: ['data-theme'] });

  async function loadSettings() {
    const state = await BH.loadState();
    settings = state.settings;
    if (ctx.role === 'column') {
      const previous = opts;
      opts = state.columns.find((c) => c.id === ctx.id)?.opts || opts;
      if (ctx.type === 'home' && previous.timeline !== opts.timeline) homeTabDone = false;
      if (ctx.type === 'home' && previous.order !== opts.order) { homeOrderDone = false; homeOrderTries = 0; }
    }
    applySettings();
    schedule();
  }
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local') loadSettings(); });

  // ------------------------------------------------------- strip X's chrome

  // Hides everything above the timeline (tabs, search box, profile banner, list
  // header) by walking up from the first tweet, so no class names are involved.
  function trimAboveTimeline() {
    const main = document.querySelector('main');
    const first = main?.querySelector(TWEET);
    const section = first?.closest('section');
    let list = first?.closest('ul, ol');
    for (let outer = list; outer && section?.contains(outer); outer = outer.parentElement.closest('ul, ol')) list = outer;
    const hide = new Set();
    // Inside the section X keeps invisible markers and its new-posts button, which
    // have to stay. A list's banner is in there too, and that is the part to hide.
    const isBanner = (el) => el.textContent.trim() !== '' && !el.matches('.sr-only, [role="status"], [aria-live]') && !el.querySelector(NEW_TWEETS);
    for (let node = list || section; node && node !== main; node = node.parentElement) {
      const inside = section && node !== section && section.contains(node);
      for (let el = node.previousElementSibling; el; el = el.previousElementSibling) {
        if (el.matches('[role="dialog"], script, style') || el.querySelector('[role="dialog"]')) continue;
        if (!inside || isBanner(el)) hide.add(el);
      }
    }
    for (const el of document.querySelectorAll('[data-bh-trim]')) if (!hide.has(el)) el.removeAttribute('data-bh-trim');
    for (const el of hide) if (!el.hasAttribute('data-bh-trim')) el.setAttribute('data-bh-trim', '');
  }

  // --------------------------------------------------------- home: Following

  let homeTabDone = false;
  let homeOrderDone = false;

  function homeTab() {
    const wanted = opts.timeline || 'following';
    const tab = document.querySelector(`[role="tab"][data-pinned-timeline="${wanted}"]`)
      || document.querySelectorAll('[data-testid="ScrollSnap-List"] [role="tab"]')[wanted === 'following' ? 1 : 0];
    return tab || null;
  }

  // True once the right tab is showing, or once it is clear that X's page has
  // changed and trying again would only keep the column from appearing.
  let homeTabTries = 0;
  function pickHomeTimeline() {
    if (ctx.type !== 'home' || homeTabDone) return true;
    const tab = homeTab();
    if (tab?.getAttribute('aria-selected') === 'true' || homeTabTries >= 12) {
      homeTabDone = true;
      homeTabTries = 0;
      return true;
    }
    if (document.querySelector(TWEET)) homeTabTries += 1;
    if (homeTabTries % 4 === 1) tab?.click();
    return false;
  }

  let homeOrderBusy = false;
  let homeOrderTries = 0;
  const needsHomeOrder = () => ctx.type === 'home' && !homeOrderDone && (opts.timeline || 'following') === 'following';

  // X can sort Following by popularity. TweetDeck was always newest first. The
  // choice lives in a menu on the active tab, and X remembers it, so do it once.
  async function pickHomeOrder() {
    if (!needsHomeOrder() || homeOrderBusy) return;
    const wanted = opts.order || 'recent';
    if (localStorage.getItem('bh.homeOrder') === wanted) { homeOrderDone = true; return; }
    const tab = homeTab();
    const trigger = tab?.matches('[aria-haspopup="menu"]') ? tab : tab?.querySelector('[aria-haspopup="menu"]');
    if (!trigger) {
      homeOrderTries += 1;
      if (homeOrderTries >= 12) homeOrderDone = true;
      return;
    }
    homeOrderBusy = true;
    try {
      trigger.click();
      const items = await waitFor(() => {
        const found = document.querySelectorAll('[role="menu"] [role="menuitemradio"]');
        return found.length === 2 ? found : null;
      }, 1500);
      if (!items) {
        homeOrderTries += 4;
        if (homeOrderTries >= 12) homeOrderDone = true;
        return;
      }
      const item = items[wanted === 'recent' ? 0 : 1];
      if (item.getAttribute('aria-checked') === 'true') {
        item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      } else {
        item.click();
      }
      localStorage.setItem('bh.homeOrder', wanted);
      homeOrderDone = true;
    } finally {
      homeOrderBusy = false;
      if (needsHomeOrder()) schedule();
    }
  }

  const waitFor = async (get, ms) => {
    const until = performance.now() + ms;
    for (;;) {
      const value = get();
      if (value) return value;
      if (performance.now() > until) return null;
      await new Promise((r) => setTimeout(r, 60));
    }
  };

  // ------------------------------------------------------------- filtering

  // X labels each part of a tweet ("…-promoted", "…-social", "…-text"), and draws
  // icons either as <use href="#icon-x"> or data-icon="icon-x".
  const own = (tweet, selector) => [...tweet.querySelectorAll(selector)].find((node) => node.closest(TWEET) === tweet);
  const isAd = (tweet) => Boolean(own(tweet, '[id$="-promoted"]')) || tweet.closest('[data-testid="placementTracking"]') !== null;
  const isRetweet = (tweet) => {
    const social = own(tweet, '[id$="-social"], [data-testid="socialContext"]');
    return Boolean(social) && (social.querySelector('use[href^="#icon-repost"], [data-icon^="icon-repost"]') !== null
      || /reposted|retweeted/i.test(social.textContent));
  };
  const hasMedia = (tweet) => tweet.querySelector('a[href*="/photo/"], a[href*="/video/"], video, [data-testid="tweetPhoto"], [data-testid="videoPlayer"]') !== null;

  function filterTweets() {
    const words = (opts.exclude || '').toLowerCase().split(',').map((w) => w.trim()).filter(Boolean);
    const strict = opts.mediaOnly || opts.noRetweets || words.length > 0;
    // Keeps X from paging endlessly when a filter hides most of what it loads.
    if (root.hasAttribute('data-bh-filtered') !== Boolean(strict)) root.toggleAttribute('data-bh-filtered', Boolean(strict));
    for (const tweet of document.querySelectorAll(TWEET)) {
      const row = tweet.closest('li, [data-testid="cellInnerDiv"]') || tweet;
      let off = settings.hideAds && isAd(tweet);
      if (!off && strict && isTimeline) {
        off = (opts.mediaOnly && !hasMedia(tweet))
          || (opts.noRetweets && isRetweet(tweet));
        if (!off && words.length > 0) {
          const text = tweet.textContent.toLowerCase();
          off = words.some((w) => text.includes(w));
        }
      }
      if (row.hasAttribute('data-bh-off') !== Boolean(off)) row.toggleAttribute('data-bh-off', Boolean(off));
    }
  }

  // --------------------------------------------------------------- wording

  const WORDS = new Map(Object.entries({
    Post: 'Tweet', Posts: 'Tweets', Repost: 'Retweet', Reposts: 'Retweets', 'Undo repost': 'Undo Retweet',
    Quote: 'Quote Tweet', Quotes: 'Quote Tweets', 'Post all': 'Tweet all', 'New post': 'New Tweet',
    'Delete post': 'Delete Tweet', 'Post your reply': 'Tweet your reply', 'Pinned post': 'Pinned Tweet',
    'See new posts': 'See new Tweets', 'You reposted': 'You Retweeted', reposted: 'Retweeted',
    'reposted your post': 'Retweeted your Tweet', 'liked your post': 'liked your Tweet',
  }));

  function reword() {
    if (!settings.twitterWords || !document.body || !(document.documentElement.lang || 'en').startsWith('en')) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue;
      if (text.length > 60 || !/post|quote/i.test(text)) continue;
      const next = WORDS.get(text.trim())
        ?? (/ reposted$/.test(text) ? text.replace(/ reposted$/, ' Retweeted') : null)
        ?? (/^\s*Show [\d,.]+ posts?$/.test(text) ? text.replace(/post(s?)$/, 'Tweet$1') : null)
        ?? (/^\s*[\d,.]+\s?[KMBkmb]? posts?$/.test(text) ? text.replace(/post(s?)$/, 'Tweet$1') : null);
      if (!next) continue;
      // Never touch what people wrote: tweet text, names, bios, or a draft.
      if (node.parentElement.closest(`${TWEET_TEXT}, [id$="-author"], [data-testid="User-Name"], [contenteditable], textarea, script, style`)) continue;
      node.nodeValue = text.replace(text.trim(), next.trim());
    }
  }

  // ------------------------------------------------------------- streaming

  const atTop = () => window.scrollY < 30;
  const dialogOpen = () => document.querySelector('[role="dialog"], [role="menu"]') !== null;
  let lastLoad = 0;
  let newest = '';
  let lastState = '';

  function newTweetsButton() {
    const button = document.querySelector(NEW_TWEETS);
    if (button) return button;
    const cell = document.querySelector('[data-testid="primaryColumn"] [data-testid="cellInnerDiv"]');
    const old = cell?.querySelector('button');
    return old && !cell.querySelector('[data-testid="tweet"], [data-testid="UserCell"]') ? old : null;
  }

  function stream() {
    const button = newTweetsButton();
    if (button && settings.stream && atTop() && !dialogOpen() && performance.now() - lastLoad > 1500) {
      lastLoad = performance.now();
      root.dataset.bhQuiet = '';
      button.click();
    }
    const first = document.querySelector(TWEET);
    const key = first?.dataset.href || first?.querySelector('a[href*="/status/"]')?.getAttribute('href') || '';
    if (key && key !== newest) {
      if (newest) say('fresh');
      newest = key;
    }
    const state = JSON.stringify({ atTop: atTop(), waiting: Boolean(button) });
    if (state !== lastState) {
      lastState = state;
      say('state', JSON.parse(state));
    }
  }

  // ------------------------------------------------- looking for new tweets

  // X's page has the code to look for new tweets by itself, but on Home, lists,
  // searches and profiles it is switched off. Its "." shortcut does look, and puts
  // what it finds at the top. The deck says when, so columns take turns.
  let lastTouch = -Infinity;
  for (const type of ['pointermove', 'pointerdown', 'wheel', 'keydown']) {
    addEventListener(type, (event) => {
      if (!event.isTrusted) return;
      lastTouch = performance.now();
      if (type === 'pointerdown' || type === 'keydown') root.removeAttribute('data-bh-quiet');
    }, { capture: true, passive: true });
  }
  const inUse = () => performance.now() - lastTouch < 3000 || dialogOpen() || String(getSelection()) !== ''
    || [...document.querySelectorAll('video, audio')].some((media) => !media.paused && !media.muted);

  // Whether this page can be unloaded while it is off screen without losing anything.
  const drafting = () => [...document.querySelectorAll('textarea, [contenteditable]:not([contenteditable="false"])')]
    .some((field) => (field.value ?? field.textContent).trim() !== '');
  const canRest = () => atTop() && !inUse() && !drafting() && !document.pictureInPictureElement;

  function look() {
    if (!atTop() || inUse()) { say('looked', { result: 'later' }); return; }
    // X then selects the first tweet, which would take the keyboard away from
    // whatever you are typing in. page.js ignores that while this is set.
    root.dataset.bhQuiet = '';
    // X also notes that you are using the keyboard, and would outline the tweet you
    // last clicked. Put its note back as it was.
    const noted = [root, document.activeElement].filter(Boolean).map((el) => [el, el.getAttribute('data-input-modality')]);
    const key = { key: '.', code: 'Period', bubbles: true, cancelable: true, composed: true };
    const taken = !document.body.dispatchEvent(new KeyboardEvent('keydown', key));
    document.body.dispatchEvent(new KeyboardEvent('keyup', key));
    for (const [el, was] of noted) {
      if (was === null) el.removeAttribute('data-input-modality');
      else el.setAttribute('data-input-modality', was);
    }
    say('looked', { result: taken ? 'asked' : 'cannot' });
  }

  if (ctx.role === 'column') {
    new PerformanceObserver((list) => {
      const limited = list.getEntries().some((entry) => entry.responseStatus === 429
        && /\/graphql\/.*(?:timeline|search)/i.test(entry.name.split('?')[0]));
      if (limited) say('limited');
    }).observe({ type: 'resource' });
  }

  // ------------------------------------------------------------ list picker

  // X marks a list row with data-href and covers it with a link that ignores the
  // mouse. Cells on the older site carry no address at all: there the click goes
  // through and the page moving to the list says which one it was.
  const listIdIn = (href) => BH.internalPath(href || '')?.match(/^\/i\/lists\/(\d+)\/?$/)?.[1];
  const isListRow = (el) => el.matches('[data-testid="listCell"]') || Boolean(listIdIn(el.dataset.href));
  const listRowAt = (el) => {
    const row = el?.closest('[data-href*="/i/lists/"], [data-testid="listCell"]');
    return row && isListRow(row) ? row : null;
  };
  let pickedName = '';

  function pickList(row) {
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    pickedName = '';
    while (!pickedName && walker.nextNode()) pickedName = walker.currentNode.nodeValue.trim();
    const listId = listIdIn(row.dataset.href);
    if (listId) say('pick-list', { listId, name: pickedName });
    return Boolean(listId);
  }

  // X mixes in lists it wants you to follow. Those rows have a "+" button that
  // is not pressed. When a whole block is suggestions, its heading goes as well.
  const isSuggested = (row) => [...row.querySelectorAll('button[aria-pressed="false"]')]
    .some((button) => button.querySelector('use[href^="#icon-plus"], [data-icon^="icon-plus"]'));

  function tidyLists() {
    const main = document.querySelector('main');
    let section = null;
    const sections = [];
    for (const el of main?.querySelectorAll('h2, [data-href*="/i/lists/"], [data-testid="listCell"]') || []) {
      if (el.matches('h2')) {
        // X also has a heading for screen readers only, there before any list is.
        if (el.closest('[data-top-chrome], [data-page-header]') || el.matches('.sr-only')) continue;
        section = { heading: el, rows: 0, suggested: 0 };
        sections.push(section);
      } else if (isListRow(el)) {
        const off = isSuggested(el);
        el.toggleAttribute('data-bh-off', off);
        if (section) { section.rows += 1; section.suggested += off ? 1 : 0; }
      }
    }
    for (const { heading, rows, suggested } of sections) {
      const block = heading.closest('li');
      const whole = block && ![...block.querySelectorAll('[data-href*="/i/lists/"]')].some((el) => isListRow(el) && !isSuggested(el));
      (whole ? block : heading).toggleAttribute('data-bh-off', rows > 0 && rows === suggested);
    }
    return sections.length > 0 || Boolean(main?.querySelector('[data-href*="/i/lists/"]:not([data-bh-off]), [data-testid="listCell"]'));
  }

  // -------------------------------------------------------------- readiness

  let ready = false;
  let settling = false;
  async function reportReady() {
    if (ready || settling) return;
    if (ctx.role === 'lists') {
      if (!tidyLists()) return;
    } else if (isTimeline && BH.TWEET_TYPES.has(ctx.type)) {
      if (!document.querySelector(TWEET) || !pickHomeTimeline()) return;
      settling = true;
      await pickHomeOrder();
      settling = false;
    } else if (!document.querySelector(`main ${TWEET.split(',')[0]}, main article, main li, main [data-testid], main form, [role="dialog"], [data-composer]`)) {
      return;
    }
    ready = true;
    root.dataset.bhReady = '';
    say('ready');
  }

  // Only pages that are always yours: a profile or list shows somebody else's face.
  function reportHandle() {
    if (ctx.role === 'lists') {
      const mine = location.pathname.match(/^\/(\w{1,15})\/lists\/?$/)?.[1];
      if (mine) reportHandle.sent ??= (say('handle', { handle: mine }), true);
      return;
    }
    if (ctx.role !== 'column' || !['home', 'notifications', 'mentions'].includes(ctx.type)) return;
    const mine = document.querySelector('[data-testid="AppTabBar_Profile_Link"]')?.getAttribute('href')?.slice(1)
      || document.querySelector('main [data-top-chrome] .x-avatar img[alt^="@"]')?.alt.slice(1);
    if (mine && /^\w{1,15}$/.test(mine)) { reportHandle.sent ??= (say('handle', { handle: mine }), true); }
  }

  // -------------------------------------------------- one pass, rate limited

  let timer = 0;
  let last = 0;
  function pass() {
    timer = 0;
    last = performance.now();
    if (!document.body) return;
    if (isTimeline && ctx.type === 'home' && pickHomeTimeline() && ready) pickHomeOrder();
    if (isTimeline && BH.TWEET_TYPES.has(ctx.type)) trimAboveTimeline();
    reportHandle();
    filterTweets();
    reword();
    if (isTimeline) stream();
    if (ctx.role === 'lists') tidyLists();
    reportReady();
    if (isTimeline && ctx.type === 'home' && (!homeTabDone || (needsHomeOrder() && !homeOrderBusy))) schedule();
  }
  function schedule() {
    if (!timer) timer = setTimeout(pass, Math.max(0, 200 - (performance.now() - last)));
  }
  new MutationObserver(schedule).observe(root, { childList: true, subtree: true });
  setInterval(schedule, 4000);
  if (isTimeline) {
    let scrollTimer = 0;
    addEventListener('scroll', () => {
      if (!scrollTimer) scrollTimer = setTimeout(() => { scrollTimer = 0; if (document.body) stream(); }, 150);
    }, { passive: true });
  }

  // ------------------------------------------------------------- animations

  // X's loading placeholders shimmer for as long as their picture has not loaded, and
  // pictures further down only load once you get there. A shimmer nobody can see still
  // makes the browser redraw every frame, so hold it until it comes into view.
  const held = new Set();
  function inView(animation) {
    const box = animation.effect?.target?.getBoundingClientRect();
    return !box || (box.bottom > -100 && box.top < window.innerHeight + 100);
  }
  function holdAnimations() {
    for (const animation of held) {
      if (animation.playState !== 'paused') held.delete(animation);
      else if (inView(animation)) { held.delete(animation); animation.play(); }
    }
    for (const animation of document.getAnimations()) {
      // X pauses and restarts its other animations itself, and that would no longer work.
      if (!/skeleton/.test(animation.animationName) || animation.playState !== 'running' || inView(animation)) continue;
      animation.pause();
      held.add(animation);
    }
  }
  let holdTimer = 0;
  const holdSoon = () => { holdTimer ||= setTimeout(() => { holdTimer = 0; holdAnimations(); }, 100); };
  addEventListener('animationstart', holdSoon, true);
  addEventListener('scroll', holdSoon, { capture: true, passive: true });

  // ----------------------------------------------------------------- clicks

  function tweetPath(el) {
    const host = el.closest('[data-href]');
    const href = host?.dataset.href
      || el.closest('[data-testid="tweet"]')?.querySelector('a[href*="/status/"]:has(time)')?.getAttribute('href');
    const path = href && BH.internalPath(href);
    return path?.match(/^\/[^/]+\/status\/\d+/)?.[0] || path || null;
  }

  // Full-size versions of every photo in the same tweet, for the deck's viewer.
  function photosAround(link) {
    const tweet = link.closest(`[id$="-attachments"], ${TWEET}, article`) || document;
    const images = [];
    for (const a of tweet.querySelectorAll('a[href*="/photo/"]')) {
      const photo = photoOf(a);
      if (photo && !images.some((known) => known.src === photo.src)) images.push(photo);
    }
    return { images, index: Math.max(0, images.findIndex((photo) => photo.src === photoOf(link)?.src)) };
  }
  function photoOf(a) {
    // On the current site the link sits on top of the image rather than around it.
    const img = a.querySelector('img') || a.parentElement?.querySelector('img');
    if (!img?.src || !/^https:\/\/pbs\.twimg\.com\//.test(img.src)) return null;
    const url = new URL(img.src);
    if (url.searchParams.has('name')) url.searchParams.set('name', 'large');
    return { src: url.href, alt: img.alt || '' };
  }

  addEventListener('click', (event) => {
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : event.target.parentElement;
    if (!target) return;
    const take = () => { event.preventDefault(); event.stopImmediatePropagation(); };

    if (ctx.role === 'lists') {
      const row = listRowAt(target);
      if (row && !target.closest('button') && pickList(row)) take();
      return;
    }

    const reply = target.closest('[data-engagement-action="reply"], [data-testid="reply"]');
    if (reply && ctx.role !== 'compose') {
      const id = (tweetPath(reply) || location.pathname).match(/\/status\/(\d+)/)?.[1];
      if (id) { take(); say('compose', { replyTo: id }); }
      return;
    }

    const hit = target.closest('a[href], button, input, textarea, select, video, [contenteditable], '
      + '[role="button"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="slider"], [role="dialog"], [data-href], [data-testid="tweet"]');
    if (!hit) return;

    if (hit.matches('a[href]') && !hit.matches('[role="tab"]')) {
      const path = BH.internalPath(hit.href);
      if (path === null) { hit.target = '_blank'; hit.rel = 'noopener'; return; }
      if (hit.closest('[role="dialog"]') || ctx.role === 'compose') return;
      if (ctx.type === 'messages') return;
      take();
      if (/\/photo\/\d+/.test(path)) {
        const media = photosAround(hit);
        if (media.images.length) { say('photos', { ...media, path: path.replace(/\/photo\/\d+.*/, '') }); return; }
      }
      if (/^\/(?:compose|intent)\//.test(path)) { say('compose', {}); return; }
      say('open', { path: path.replace(/\/video\/\d+.*/, '') });
      return;
    }

    if (hit.matches('[data-href], [data-testid="tweet"]')) {
      if (ctx.role === 'compose' || String(getSelection())) return;
      const path = tweetPath(hit);
      if (path) { take(); say('open', { path }); }
    }
  }, true);

  // --------------------------------------------------------------- keyboard

  const DECK_KEYS = new Set(['n', 's', 'a', '?', 'ArrowLeft', 'ArrowRight', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
  addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    const el = event.target instanceof Element ? event.target : null;
    if (el?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="slider"], [role="menu"]')) return;
    if (event.key === 'Escape') {
      if (!dialogOpen()) say('key', { key: 'Escape' });
      return;
    }
    if (ctx.role === 'lists') {
      if (event.key === 'Enter' && el && isListRow(el) && pickList(el)) { event.preventDefault(); event.stopImmediatePropagation(); }
      return;
    }
    if (event.key === 'Enter' && el?.matches('[data-href]') && ctx.role !== 'compose') {
      const path = tweetPath(el);
      if (path) { event.preventDefault(); event.stopImmediatePropagation(); say('open', { path }); }
      return;
    }
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (key === 'r' && ctx.role !== 'compose' && !dialogOpen()) {
      const host = el?.closest('[data-href], [data-testid="tweet"]');
      const id = (host ? tweetPath(host) : (ctx.role === 'detail' ? location.pathname : ''))?.match(/\/status\/(\d+)/)?.[1];
      if (id) { event.preventDefault(); event.stopImmediatePropagation(); say('compose', { replyTo: id }); }
      return;
    }
    if (DECK_KEYS.has(key) && !dialogOpen()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      say('key', { key });
    }
  }, true);

  // ------------------------------------------------------------------ video

  let lastPress = 0;
  addEventListener('pointerdown', () => { lastPress = performance.now(); }, true);
  addEventListener('keydown', (event) => { if (event.isTrusted) lastPress = performance.now(); }, true);
  document.addEventListener('play', (event) => {
    const video = event.target;
    if (settings.autoplay || !(video instanceof HTMLVideoElement) || !video.muted) return;
    if (performance.now() - lastPress > 1500) video.pause();
  }, true);

  // ------------------------------------------------- messages from the deck

  addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== location.origin || event.data?.bh !== 1) return;
    if (event.data.type === 'look') look();
    if (event.data.type === 'rest' && canRest()) say('can-rest');
    if (event.data.type === 'top') {
      newTweetsButton()?.click();
      window.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
    }
  });

  const sayPath = () => {
    const listId = ctx.role === 'lists' && listIdIn(location.href);
    if (listId) say('pick-list', { listId, name: pickedName });
    else say('path', { path: location.pathname + location.search });
  };
  window.navigation?.addEventListener('currententrychange', sayPath);
  sayPath();

  applySettings();
  loadSettings();
};
