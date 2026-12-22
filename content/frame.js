// Runs inside X iframes when used (Compose drawer, Messages column, interactive X view,
// or automatic fallback). Restyles the page via frame.css using incremental O(delta)
// DOM processing, zero full-DOM sweeps, and zero forced reflows.
//
// ctx = { role: 'column' | 'preview' | 'detail' | 'compose' | 'lists', id, type, opts, settings }
(() => {
if (window === window.top) return;

BH.startFrame = (ctx) => {
  const root = document.documentElement;
  const say = (type, data = {}) => window.parent.postMessage({ bh: 1, type, ...data }, location.origin);

  let settings = { ...BH.DEFAULT_SETTINGS, ...(ctx.settings || {}) };
  let opts = ctx.opts || {};
  const isTimeline = ctx.role === 'column' || ctx.role === 'preview';
  let isHidden = false;

  const TWEET = '[role="article"][data-href], [data-testid="tweet"]';
  const NEW_TWEETS = 'button[aria-keyshortcuts="."]';
  const TWEET_TEXT = '[id$="-text"], [data-testid="tweetText"]';
  const REWORD_SKIP = `${TWEET_TEXT}, [id$="-author"], [data-testid="User-Name"], [contenteditable], textarea, script, style`;
  const REWORD_QUICK = /post|quote/i;

  root.dataset.bh = 'frame';
  root.dataset.bhRole = ctx.role;
  root.dataset.bhType = ctx.type || '';

  // ---------------------------------------------------------------- settings

  let excludeWords = [];
  let filterEpoch = 1;
  const parseExclude = () => {
    excludeWords = (opts.exclude || '').toLowerCase().split(',').map((w) => w.trim()).filter(Boolean);
  };
  parseExclude();

  function applySettings() {
    root.dataset.bhMedia = opts.media || 'medium';
    root.dataset.bhAutoplay = settings.autoplay ? '1' : '0';
    root.toggleAttribute('data-bh-no-views', settings.hideViews);
    root.toggleAttribute('data-bh-no-checks', settings.hidePaidChecks);
    root.style.setProperty('--bh-font-size', settings.fontSize);
    if (root.dataset.theme !== settings.theme) root.dataset.theme = settings.theme;
  }

  const themeObserver = new MutationObserver(() => {
    if (root.dataset.theme !== settings.theme) root.dataset.theme = settings.theme;
  });
  themeObserver.observe(root, { attributes: true, attributeFilter: ['data-theme'] });

  function updateConfig(nextSettings, nextOpts) {
    const prevSettings = settings;
    const prevOpts = opts;
    if (nextSettings) settings = { ...BH.DEFAULT_SETTINGS, ...nextSettings };
    if (nextOpts) opts = nextOpts;

    if (ctx.type === 'home' && prevOpts.timeline !== opts.timeline) homeTabDone = false;
    if (ctx.type === 'home' && prevOpts.order !== opts.order) { homeOrderDone = false; homeOrderTries = 0; }

    const filterChanged = prevSettings.hideAds !== settings.hideAds
      || prevOpts.mediaOnly !== opts.mediaOnly
      || prevOpts.noRetweets !== opts.noRetweets
      || prevOpts.exclude !== opts.exclude;
    if (filterChanged) {
      parseExclude();
      filterEpoch += 1;
      fullFilterDirty = true;
    }
    if (!prevSettings.twitterWords && settings.twitterWords) fullRewordDirty = true;
    applySettings();
    schedule();
  }

  // ------------------------------------------------------- strip X's chrome

  const trimmedSet = new Set();
  let lastTrimTweet = null;

  function trimAboveTimeline() {
    const main = document.querySelector('main');
    const first = main?.querySelector(TWEET);
    if (!first) return false;
    if (first === lastTrimTweet && first.isConnected) return true;
    lastTrimTweet = first;
    const section = first.closest('section');
    let list = first.closest('ul, ol');
    for (let outer = list; outer && section?.contains(outer); outer = outer.parentElement.closest('ul, ol')) list = outer;
    const hide = new Set();
    const isBanner = (el) => el.textContent.trim() !== '' && !el.matches('.sr-only, [role="status"], [aria-live]') && !el.querySelector(NEW_TWEETS);
    for (let node = list || section; node && node !== main; node = node.parentElement) {
      const inside = section && node !== section && section.contains(node);
      for (let el = node.previousElementSibling; el; el = el.previousElementSibling) {
        if (el.matches('[role="dialog"], script, style') || el.querySelector('[role="dialog"]')) continue;
        if (!inside || isBanner(el)) hide.add(el);
      }
    }
    for (const el of trimmedSet) {
      if (!hide.has(el)) { el.removeAttribute('data-bh-trim'); trimmedSet.delete(el); }
    }
    for (const el of hide) {
      if (!trimmedSet.has(el)) { el.setAttribute('data-bh-trim', ''); trimmedSet.add(el); }
    }
    return true;
  }

  // --------------------------------------------------------- home: Following

  let homeTabDone = false;
  let homeOrderDone = false;
  let homeTabTries = 0;
  let homeOrderBusy = false;
  let homeOrderTries = 0;

  function homeTab() {
    const wanted = opts.timeline || 'following';
    return document.querySelector(`[role="tab"][data-pinned-timeline="${wanted}"]`)
      || document.querySelectorAll('[data-testid="ScrollSnap-List"] [role="tab"]')[wanted === 'following' ? 1 : 0]
      || null;
  }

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

  const needsHomeOrder = () => ctx.type === 'home' && !homeOrderDone && (opts.timeline || 'following') === 'following';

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

  // ------------------------------ incremental stamping (eliminates CSS :has)

  const findOwn = (tweet, selector) => {
    const first = tweet.querySelector(selector);
    if (!first) return null;
    if (first.closest(TWEET) === tweet) return first;
    for (const node of tweet.querySelectorAll(selector)) {
      if (node.closest(TWEET) === tweet) return node;
    }
    return null;
  };

  function stampSubtree(rootEl) {
    if (!(rootEl instanceof Element)) return;
    // Bottom bar parent wrapper
    const bars = rootEl.matches('[data-bottom-bar]') ? [rootEl] : rootEl.querySelectorAll('[data-bottom-bar]');
    for (const bar of bars) {
      if (bar.parentElement?.tagName === 'DIV') bar.parentElement.setAttribute('data-bh-hide', '');
    }
    // Paid verified blue ticks
    const uses = rootEl.matches('use[href^="#icon-verified-premium"]')
      ? [rootEl]
      : rootEl.querySelectorAll('use[href^="#icon-verified-premium"]');
    for (const use of uses) {
      const svg = use.parentElement;
      const btn = svg?.parentElement;
      if (btn?.getAttribute('role') === 'button') {
        btn.setAttribute('data-bh-paid-check', '');
        const wrap = btn.parentElement;
        if (wrap?.tagName === 'DIV' && wrap.childElementCount === 1) wrap.setAttribute('data-bh-paid-check', '');
      }
    }
  }

  function stampTweet(tweet) {
    const parent = tweet.parentElement;
    if (parent?.tagName === 'LI' && !parent.hasAttribute('data-bh-row')) {
      parent.setAttribute('data-bh-row', '');
    }
    const avatarWrap = tweet.querySelector('[data-post-avatar]')?.parentElement;
    if (avatarWrap?.classList.contains('w-10')) avatarWrap.setAttribute('data-bh-avatar-col', '');

    const counts = tweet.querySelector('[id$="-counts"]');
    const bmWrap = counts?.querySelector('[data-engagement-action="bookmark"]')?.parentElement;
    if (bmWrap && bmWrap !== counts && bmWrap.tagName === 'DIV') bmWrap.setAttribute('data-bh-hide', '');

    const postContainer = tweet.querySelector('.\\@container\\/post');
    const lastChild = postContainer?.lastElementChild;
    if (lastChild?.querySelector('[aria-haspopup="menu"]')) lastChild.setAttribute('data-bh-more', '');

    const attachments = tweet.querySelector('[id$="-attachments"]');
    if (attachments) {
      for (const mg of attachments.querySelectorAll('.x-middot-group')) {
        if (mg.querySelector('.x-avatar')) mg.setAttribute('data-bh-quote-meta', '');
      }
      for (const box of attachments.children) {
        if (box.tagName !== 'DIV') continue;
        if (box.querySelector('.x-middot-group')) {
          box.removeAttribute('data-bh-crop');
          box.removeAttribute('data-bh-crop-row');
          continue;
        }
        const hasPhoto = box.querySelector('a[href*="/photo/"]') !== null;
        const hasVideo = box.querySelector('video') !== null;
        if (hasPhoto && !hasVideo) {
          box.dataset.bhCrop = 'photo';
          const isRow = box.querySelector(':scope > .flex-col > [style*="padding-bottom"]') !== null;
          box.toggleAttribute('data-bh-crop-row', isRow);
        } else if (hasPhoto && hasVideo) {
          box.dataset.bhCrop = 'mixed';
          box.removeAttribute('data-bh-crop-row');
        } else if (hasVideo) {
          box.dataset.bhCrop = 'video';
          box.removeAttribute('data-bh-crop-row');
        }
      }
    }
  }

  // ------------------------------------------------------------- filtering

  const filteredEpoch = new WeakMap();
  const isAd = (tweet) => Boolean(findOwn(tweet, '[id$="-promoted"]')) || tweet.closest('[data-testid="placementTracking"]') !== null;
  const isRetweet = (tweet) => {
    const social = findOwn(tweet, '[id$="-social"], [data-testid="socialContext"]');
    return Boolean(social) && (social.querySelector('use[href^="#icon-repost"], [data-icon^="icon-repost"]') !== null
      || /reposted|retweeted/i.test(social.textContent));
  };
  const hasMedia = (tweet) => tweet.querySelector('a[href*="/photo/"], a[href*="/video/"], video, [data-testid="tweetPhoto"], [data-testid="videoPlayer"]') !== null;

  function updateFilteredFlag() {
    const strict = Boolean(opts.mediaOnly || opts.noRetweets || excludeWords.length > 0);
    if (root.hasAttribute('data-bh-filtered') !== strict) root.toggleAttribute('data-bh-filtered', strict);
    return strict;
  }

  function filterOneTweet(tweet, strict, force = false) {
    if (!force && filteredEpoch.get(tweet) === filterEpoch) return;
    filteredEpoch.set(tweet, filterEpoch);
    const row = tweet.closest('li, [data-testid="cellInnerDiv"]') || tweet;
    let off = settings.hideAds && isAd(tweet);
    if (!off && strict && isTimeline) {
      off = (opts.mediaOnly && !hasMedia(tweet)) || (opts.noRetweets && isRetweet(tweet));
      if (!off && excludeWords.length > 0) {
        const text = tweet.textContent.toLowerCase();
        off = excludeWords.some((w) => text.includes(w));
      }
    }
    if (row.hasAttribute('data-bh-off') !== Boolean(off)) row.toggleAttribute('data-bh-off', Boolean(off));
  }

  // --------------------------------------------------------------- wording

  const WORDS = new Map(Object.entries({
    Post: 'Tweet', Posts: 'Tweets', Repost: 'Retweet', Reposts: 'Retweets', 'Undo repost': 'Undo Retweet',
    Quote: 'Quote Tweet', Quotes: 'Quote Tweets', 'Post all': 'Tweet all', 'New post': 'New Tweet',
    'Delete post': 'Delete Tweet', 'Post your reply': 'Tweet your reply', 'Pinned post': 'Pinned Tweet',
    'See new posts': 'See new Tweets', 'You reposted': 'You Retweeted', reposted: 'Retweeted',
    'reposted your post': 'Retweeted your Tweet', 'liked your post': 'liked your Tweet',
  }));

  function rewordTextNode(node) {
    const text = node.nodeValue;
    if (!text || text.length > 60 || !REWORD_QUICK.test(text)) return;
    const trimmed = text.trim();
    const next = WORDS.get(trimmed)
      ?? (/ reposted$/.test(text) ? text.replace(/ reposted$/, ' Retweeted') : null)
      ?? (/^\s*Show [\d,.]+ posts?$/.test(text) ? text.replace(/post(s?)$/, 'Tweet$1') : null)
      ?? (/^\s*[\d,.]+\s?[KMBkmb]? posts?$/.test(text) ? text.replace(/post(s?)$/, 'Tweet$1') : null);
    if (!next) return;
    if (node.parentElement?.closest(REWORD_SKIP)) return;
    node.nodeValue = text.replace(trimmed, next.trim());
  }

  function rewordSubtree(container) {
    if (!settings.twitterWords || !container || !(root.lang || 'en').startsWith('en')) return;
    if (container.nodeType === 3) { rewordTextNode(container); return; }
    if (!(container instanceof Element) || container.matches(REWORD_SKIP) || container.closest(REWORD_SKIP)) return;
    // Prune excluded subtrees in O(1) via FILTER_REJECT instead of visiting every tweet word.
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === 1) {
          return node.matches(REWORD_SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) rewordTextNode(n);
  }

  // ------------------------------------------------------------- streaming

  const atTop = () => window.scrollY < 30;
  const dialogOpen = () => document.querySelector('[role="dialog"], [role="menu"]') !== null;
  let lastLoad = 0;
  let newest = '';
  let lastAtTop = null;
  let lastWaiting = null;

  function newTweetsButton() {
    const button = document.querySelector(NEW_TWEETS);
    if (button) return button;
    const cell = document.querySelector('[data-testid="primaryColumn"] [data-testid="cellInnerDiv"]');
    const old = cell?.querySelector('button');
    return old && !cell.querySelector('[data-testid="tweet"], [data-testid="UserCell"]') ? old : null;
  }

  function reportState(top, waiting) {
    if (top === lastAtTop && waiting === lastWaiting) return;
    lastAtTop = top;
    lastWaiting = waiting;
    say('state', { atTop: top, waiting });
  }

  function stream() {
    const button = newTweetsButton();
    const top = atTop();
    if (button && settings.stream && top && !dialogOpen() && performance.now() - lastLoad > 1500) {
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
    reportState(top, Boolean(button));
  }

  // ------------------------------------------------- looking for new tweets

  let lastTouch = -Infinity;
  for (const type of ['pointermove', 'pointerdown', 'wheel', 'keydown']) {
    addEventListener(type, (event) => {
      if (!event.isTrusted) return;
      lastTouch = performance.now();
      if (type === 'pointerdown' || type === 'keydown') root.removeAttribute('data-bh-quiet');
    }, { capture: true, passive: true });
  }
  const hasPlayingAudio = () => [...document.querySelectorAll('video, audio')].some((m) => !m.paused && !m.muted);
  const inUse = () => performance.now() - lastTouch < 3000 || dialogOpen() || String(getSelection()) !== '' || hasPlayingAudio();
  const drafting = () => [...document.querySelectorAll('textarea, [contenteditable]:not([contenteditable="false"])')]
    .some((field) => (field.value ?? field.textContent).trim() !== '')
    || document.querySelector('[data-testid="attachments"] img, [data-testid="attachments"] video') !== null;
  const canRest = () => atTop() && !inUse() && !drafting() && !document.pictureInPictureElement;

  function look() {
    if (!atTop() || inUse()) { say('looked', { result: 'later' }); return; }
    root.dataset.bhQuiet = '';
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

  let perfObserver = null;
  if (ctx.role === 'column') {
    perfObserver = new PerformanceObserver((list) => {
      const limited = list.getEntries().some((entry) => entry.responseStatus === 429
        && /\/graphql\/.*(?:timeline|search)/i.test(entry.name.split('?')[0]));
      if (limited) say('limited');
    });
    perfObserver.observe({ type: 'resource' });
  }

  // ------------------------------------------------------------ list picker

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

  const isSuggested = (row) => [...row.querySelectorAll('button[aria-pressed="false"]')]
    .some((button) => button.querySelector('use[href^="#icon-plus"], [data-icon^="icon-plus"]'));

  function tidyLists() {
    const main = document.querySelector('main');
    let section = null;
    const sections = [];
    for (const el of main?.querySelectorAll('h2, [data-href*="/i/lists/"], [data-testid="listCell"]') || []) {
      if (el.matches('h2')) {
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
  let handleSent = false;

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

  function reportHandle() {
    if (handleSent) return;
    if (ctx.role === 'lists') {
      const mine = location.pathname.match(/^\/(\w{1,15})\/lists\/?$/)?.[1];
      if (mine) { handleSent = true; say('handle', { handle: mine }); }
      return;
    }
    if (ctx.role !== 'column' || !['home', 'notifications', 'mentions'].includes(ctx.type)) { handleSent = true; return; }
    const mine = document.querySelector('[data-testid="AppTabBar_Profile_Link"]')?.getAttribute('href')?.slice(1)
      || document.querySelector('main [data-top-chrome] .x-avatar img[alt^="@"]')?.alt.slice(1);
    if (mine && /^\w{1,15}$/.test(mine)) { handleSent = true; say('handle', { handle: mine }); }
  }

  // ----------------------------------------------- incremental O(delta) pass

  const dirtyElements = new Set();
  const dirtyTweets = new Set();
  const dirtyText = new Set();
  let fullInitDone = false;
  let fullFilterDirty = false;
  let fullRewordDirty = false;
  let trimDirty = true;
  let listsDirty = true;
  let timer = 0;
  let last = 0;

  function pass() {
    timer = 0;
    if (isHidden || !document.body) return;
    last = performance.now();

    if (isTimeline && ctx.type === 'home' && pickHomeTimeline() && ready) pickHomeOrder();
    if (isTimeline && BH.TWEET_TYPES.has(ctx.type) && (trimDirty || !lastTrimTweet?.isConnected)) {
      if (trimAboveTimeline()) trimDirty = false;
    }
    reportHandle();

    const strict = updateFilteredFlag();
    if (!fullInitDone || fullFilterDirty) {
      fullInitDone = true;
      fullFilterDirty = false;
      stampSubtree(document.body);
      for (const tw of document.querySelectorAll(TWEET)) {
        stampTweet(tw);
        filterOneTweet(tw, strict, true);
      }
      rewordSubtree(document.body);
      fullRewordDirty = false;
    } else {
      for (const el of dirtyElements) {
        if (!el.isConnected) continue;
        stampSubtree(el);
        if (el.matches(TWEET)) {
          stampTweet(el);
          filterOneTweet(el, strict, true);
        } else {
          for (const tw of el.querySelectorAll(TWEET)) {
            stampTweet(tw);
            filterOneTweet(tw, strict, true);
          }
        }
        rewordSubtree(el);
      }
      for (const tw of dirtyTweets) {
        if (!tw.isConnected) continue;
        stampTweet(tw);
        filterOneTweet(tw, strict, true);
      }
      if (fullRewordDirty) {
        fullRewordDirty = false;
        rewordSubtree(document.body);
      } else if (settings.twitterWords) {
        for (const tn of dirtyText) if (tn.isConnected) rewordTextNode(tn);
      }
    }
    dirtyElements.clear();
    dirtyTweets.clear();
    dirtyText.clear();

    if (isTimeline) stream();
    if (ctx.role === 'lists' && listsDirty) { tidyLists(); listsDirty = false; }
    if (!ready) reportReady();
    if (isTimeline && ctx.type === 'home' && (!homeTabDone || (needsHomeOrder() && !homeOrderBusy))) schedule();
  }

  function schedule() {
    if (timer || isHidden) return;
    timer = setTimeout(pass, Math.max(0, 150 - (performance.now() - last)));
  }

  const domObserver = new MutationObserver((records) => {
    let any = false;
    for (const rec of records) {
      if (rec.type === 'characterData') {
        const val = rec.target.nodeValue;
        if (settings.twitterWords && val && val.length <= 60 && REWORD_QUICK.test(val)) {
          dirtyText.add(rec.target);
          any = true;
        }
        continue;
      }
      if (rec.addedNodes.length) {
        any = true;
        for (const node of rec.addedNodes) {
          if (node.nodeType === 1) dirtyElements.add(node);
          else if (node.nodeType === 3 && settings.twitterWords) dirtyText.add(node);
        }
      }
      if (rec.target instanceof Element) {
        const hostTweet = rec.target.closest(TWEET);
        if (hostTweet) { dirtyTweets.add(hostTweet); any = true; }
        else if (rec.target.tagName === 'MAIN' || rec.target.tagName === 'SECTION') trimDirty = true;
      }
      if (ctx.role === 'lists') listsDirty = true;
    }
    if (isHidden && dirtyElements.size > 400) {
      fullFilterDirty = true;
      dirtyElements.clear();
      dirtyTweets.clear();
      dirtyText.clear();
    }
    if (any) schedule();
  });
  domObserver.observe(root, { childList: true, subtree: true, characterData: true });

  if (isTimeline) {
    let scrollTimer = 0;
    addEventListener('scroll', () => {
      if (!scrollTimer) {
        scrollTimer = setTimeout(() => {
          scrollTimer = 0;
          if (!document.body || isHidden) return;
          stream();
        }, 120);
      }
    }, { passive: true });
  }

  // ------------------------------ zero-reflow animation & video visibility

  const animTargets = new WeakMap();
  const animVisible = new WeakMap();
  const observedAnims = new Set();

  function dropAnimTarget(el) {
    animTargets.delete(el);
    observedAnims.delete(el);
    animIO.unobserve(el);
  }

  function pruneDetachedAnims() {
    for (const el of observedAnims) {
      if (!el.isConnected) { dropAnimTarget(el); continue; }
      const anims = animTargets.get(el);
      if (!anims) { dropAnimTarget(el); continue; }
      for (const a of anims) {
        if (a.playState === 'finished' || a.playState === 'idle') anims.delete(a);
      }
      if (!anims.size) dropAnimTarget(el);
    }
  }

  const animIO = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const el = entry.target;
      if (!el.isConnected) { dropAnimTarget(el); continue; }
      const show = entry.isIntersecting && !isHidden;
      animVisible.set(el, entry.isIntersecting);
      const anims = animTargets.get(el);
      if (!anims) continue;
      for (const a of anims) {
        if (a.playState === 'finished' || a.playState === 'idle') { anims.delete(a); continue; }
        if (show) { if (a.playState === 'paused') a.play(); }
        else if (a.playState === 'running') a.pause();
      }
      if (!anims.size) dropAnimTarget(el);
    }
  }, { rootMargin: '100px 0px' });

  addEventListener('animationstart', (event) => {
    if (!/skeleton/i.test(event.animationName) || !(event.target instanceof Element)) return;
    if (observedAnims.size > 40) pruneDetachedAnims();
    const el = event.target;
    let set = animTargets.get(el);
    if (!set) {
      set = new Set();
      animTargets.set(el, set);
      observedAnims.add(el);
      animIO.observe(el);
    }
    for (const a of el.getAnimations()) {
      if (/skeleton/i.test(a.animationName)) {
        set.add(a);
        if (isHidden || animVisible.get(el) === false) a.pause();
      }
    }
  }, true);

  const onAnimDone = (event) => {
    if (!(event.target instanceof Element)) return;
    const el = event.target;
    const anims = animTargets.get(el);
    if (!anims) return;
    for (const a of anims) {
      if (!el.isConnected || a.playState === 'finished' || a.playState === 'idle') anims.delete(a);
    }
    if (!el.isConnected || !anims.size) dropAnimTarget(el);
  };
  addEventListener('animationend', onAnimDone, true);
  addEventListener('animationcancel', onAnimDone, true);

  function setVisibility(visible) {
    if (isHidden === !visible) return;
    if (!visible && hasPlayingAudio()) return; // keep audio playing undisturbed
    isHidden = !visible;
    root.toggleAttribute('data-bh-hidden', isHidden);
    document.dispatchEvent(new Event('bh:vis'));
    for (const el of observedAnims) {
      if (!el.isConnected) { dropAnimTarget(el); continue; }
      const anims = animTargets.get(el);
      if (!anims) { dropAnimTarget(el); continue; }
      for (const a of anims) {
        if (a.playState === 'finished' || a.playState === 'idle') { anims.delete(a); continue; }
        if (isHidden && a.playState === 'running') a.pause();
        else if (!isHidden && animVisible.get(el) !== false && a.playState === 'paused') a.play();
      }
      if (!anims.size) dropAnimTarget(el);
    }
    if (isHidden) {
      for (const v of document.querySelectorAll('video')) {
        if (v.muted && !v.paused) v.pause();
      }
    } else if (dirtyElements.size || dirtyTweets.size || dirtyText.size || fullFilterDirty || !fullInitDone) {
      schedule();
    }
  }

  // ----------------------------------------------------------------- clicks

  function tweetPath(el) {
    const host = el.closest('[data-href]');
    const href = host?.dataset.href
      || el.closest('[data-testid="tweet"]')?.querySelector('a[href*="/status/"]:has(time)')?.getAttribute('href');
    const path = href && BH.internalPath(href);
    return path?.match(/^\/[^/]+\/status\/\d+/)?.[0] || path || null;
  }

  function photoOf(a) {
    const img = a.querySelector('img') || a.parentElement?.querySelector('img');
    if (!img?.src || !/^https:\/\/pbs\.twimg\.com\//.test(img.src)) return null;
    const url = new URL(img.src);
    if (url.searchParams.has('name')) url.searchParams.set('name', 'large');
    return { src: url.href, alt: img.alt || '' };
  }

  function photosAround(link) {
    const tweet = link.closest(`[id$="-attachments"], ${TWEET}, article`) || document;
    const images = [];
    for (const a of tweet.querySelectorAll('a[href*="/photo/"]')) {
      const photo = photoOf(a);
      if (photo && !images.some((known) => known.src === photo.src)) images.push(photo);
    }
    return { images, index: Math.max(0, images.findIndex((photo) => photo.src === photoOf(link)?.src)) };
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
      if (path === null) { hit.target = '_blank'; hit.rel = 'noopener noreferrer'; return; }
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

  // Middle-click on a tweet opens it in a new tab (letting native <a> links open themselves).
  const middleClickTweetPath = (event) => {
    if (event.button !== 1 || ctx.role === 'compose' || ctx.role === 'lists' || ctx.type === 'messages') return null;
    const target = event.target instanceof Element ? event.target : event.target?.parentElement;
    if (!target) return null;
    const hit = target.closest('a[href], button, input, textarea, select, video, audio, [contenteditable], '
      + '[role="button"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="slider"], [role="dialog"], [data-href], [data-testid="tweet"]');
    if (!hit || !hit.matches('[data-href], [data-testid="tweet"]')) return null;
    return tweetPath(hit);
  };
  addEventListener('mousedown', (event) => {
    if (!middleClickTweetPath(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  addEventListener('auxclick', (event) => {
    const path = middleClickTweetPath(event);
    if (!path) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    BH.openInNewTab(path, event.shiftKey);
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

  let lastPress = -Infinity;
  addEventListener('pointerdown', () => { lastPress = performance.now(); }, { capture: true, passive: true });
  addEventListener('keydown', (event) => { if (event.isTrusted) lastPress = performance.now(); }, { capture: true, passive: true });
  document.addEventListener('play', (event) => {
    const video = event.target;
    if (settings.autoplay || !(video instanceof HTMLVideoElement) || !video.muted) return;
    if (performance.now() - lastPress > 1500) video.pause();
  }, true);

  // ------------------------------------------------- messages from the deck

  addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== location.origin || event.data?.bh !== 1) return;
    const msg = event.data;
    if (msg.type === 'look') look();
    else if (msg.type === 'rest' && canRest()) say('can-rest');
    else if (msg.type === 'check-draft') say('draft-state', { drafting: drafting() });
    else if (msg.type === 'visibility') setVisibility(Boolean(msg.visible));
    else if (msg.type === 'config') updateConfig(msg.settings, msg.opts);
    else if (msg.type === 'top') {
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

  // Cleanly tear down observers & timers on unload so Chromium frees V8/Blink immediately.
  addEventListener('pagehide', () => {
    clearTimeout(timer);
    themeObserver.disconnect();
    domObserver.disconnect();
    animIO.disconnect();
    perfObserver?.disconnect();
    dirtyElements.clear();
    dirtyTweets.clear();
    dirtyText.clear();
    trimmedSet.clear();
    observedAnims.clear();
  });

  applySettings();
  if (!ctx.settings) {
    BH.loadState().then((state) => {
      const colOpts = ctx.role === 'column' ? state.columns.find((c) => c.id === ctx.id)?.opts : null;
      updateConfig(state.settings, colOpts || opts);
    }).catch(() => schedule());
  } else {
    schedule();
  }
};

let insideDeck = false;
try { insideDeck = window.top.document.documentElement.dataset.bh === 'deck'; } catch { /* another site */ }
if (insideDeck && window.name.startsWith('bh:')) {
  let ctx = null;
  try { ctx = JSON.parse(window.name.slice(3)); } catch { /* malformed */ }
  if (ctx) BH.startFrame(ctx);
}
})();
