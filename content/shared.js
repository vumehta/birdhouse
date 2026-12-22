// Shared by the deck page and every column frame. All content scripts of this
// extension run in one isolated world per frame, so BH is invisible to X's code.
globalThis.BH = globalThis.BH || {};

BH.DEFAULT_SETTINGS = {
  theme: 'dark',        // 'dark' | 'light'
  width: 'medium',      // 'narrow' 270 | 'medium' 310 | 'wide' 350
  fontSize: 14,         // 12..16
  stream: true,         // load new tweets while a column is scrolled to the top
  autoplay: false,      // let muted videos start on their own
  hideAds: true,
  hideViews: true,      // view counts arrived in December 2022
  hidePaidChecks: true, // keeps business and government marks
  twitterWords: true,   // Tweet / Retweet instead of Post / Repost
  navExpanded: false,
};

BH.DEFAULT_COLUMNS = [
  { id: 'home', type: 'home', opts: {} },
  { id: 'notifications', type: 'notifications', opts: {} },
  { id: 'mentions', type: 'mentions', opts: {} },
  { id: 'trending', type: 'trending', opts: {} },
];

// Everything the deck knows about each kind of column.
BH.TYPES = {
  home: { label: 'Home', icon: 'home', path: () => '/home' },
  user: { label: 'User', icon: 'user', needs: 'handle', path: (o) => `/${o.handle}${o.replies ? '/with_replies' : ''}` },
  notifications: { label: 'Notifications', icon: 'bell', path: () => '/notifications' },
  search: {
    label: 'Search', icon: 'search', needs: 'query',
    path: (o) => `/search?q=${encodeURIComponent(o.query)}&src=typed_query${o.top ? '' : '&f=live'}`,
  },
  list: { label: 'List', icon: 'list', needs: 'list', path: (o) => `/i/lists/${o.listId}` },
  mentions: { label: 'Mentions', icon: 'at', path: () => '/notifications/mentions' },
  messages: { label: 'Messages', icon: 'mail', path: () => '/messages' },
  trending: { label: 'Trending', icon: 'flame', path: () => '/explore/tabs/trending' },
  likes: { label: 'Likes', icon: 'heart', path: () => '/i/history/likes' },
  bookmarks: { label: 'Bookmarks', icon: 'bookmark', path: () => '/i/bookmarks' },
};

BH.TWEET_TYPES = new Set(['home', 'user', 'search', 'list', 'likes', 'bookmarks', 'mentions']);

BH.signedIn = () => /(?:^|;\s*)twid=/.test(document.cookie);

BH.loadState = async () => {
  const saved = await chrome.storage.local.get(['settings', 'columns']);
  return {
    settings: { ...BH.DEFAULT_SETTINGS, ...(saved.settings || {}) },
    columns: Array.isArray(saved.columns) ? saved.columns : structuredClone(BH.DEFAULT_COLUMNS),
  };
};

// Turns any X link into a clean same-site path, or null if it leaves X.
BH.internalPath = (href) => {
  let url;
  try { url = new URL(href, location.origin); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  if (!/^(?:(?:www|m|mobile)\.)?(?:x|twitter)\.com$/.test(url.hostname)) return null;
  url.searchParams.delete('launch_app_store');
  url.searchParams.delete('ct');
  return url.pathname.replace(/^\/+/, '/') + url.search;
};

// First path segments that are X's own pages and not somebody's handle.
const RESERVED = new Set(['home', 'explore', 'search', 'notifications', 'messages', 'i', 'settings', 'compose',
  'intent', 'hashtag', 'login', 'logout', 'signup', 'tos', 'privacy', 'about', 'jobs', 'download', 'account', 'lists']);

// Describes a path for panel headers, and says which column would show the same thing.
BH.describePath = (path) => {
  const url = new URL(path, location.origin);
  const parts = url.pathname.split('/').filter(Boolean);
  const [a, b, c] = parts;
  if (b === 'status' && /^\d+$/.test(c || '')) return { title: parts.length > 3 ? 'Tweet activity' : 'Tweet', column: null };
  if (a === 'i' && b === 'lists' && /^\d+$/.test(c || '')) {
    return { title: 'List', column: { type: 'list', opts: { listId: c } } };
  }
  if (a === 'search' && url.searchParams.get('q')) {
    const query = url.searchParams.get('q');
    return { title: query, column: { type: 'search', opts: { query } } };
  }
  if (a === 'hashtag' && b) {
    const query = `#${decodeURIComponent(b)}`;
    return { title: query, column: { type: 'search', opts: { query } } };
  }
  if (a && !RESERVED.has(a.toLowerCase()) && /^\w{1,15}$/.test(a)) {
    if (!b || b === 'with_replies') return { title: `@${a}`, column: { type: 'user', opts: { handle: a, ...(b ? { replies: true } : {}) } } };
    return { title: `@${a} ${b.replace(/_/g, ' ')}`, column: null };
  }
  return { title: 'Details', column: null };
};

BH.icon = (name) => {
  const paths = {
    home: '<path d="M4 11 12 4l8 7"/><path d="M6 10v10h12V10"/><circle cx="12" cy="14" r="2.2"/>',
    bell: '<path d="M6 16V10.5a6 6 0 0 1 12 0V16l1.5 2h-15z"/><path d="M10 20.5a2.2 2.2 0 0 0 4 0"/>',
    at: '<circle cx="12" cy="12" r="3.6"/><path d="M15.6 8.4v5a2.4 2.4 0 0 0 4.9 0V12a8.5 8.5 0 1 0-3.6 6.9"/>',
    mail: '<rect x="3.5" y="5.5" width="17" height="13" rx="1.5"/><path d="m4 7 8 6 8-6"/>',
    flame: '<path d="M12 3.5c.6 3.3 5.5 5.6 5.5 10.6a5.5 5.5 0 0 1-11 0c0-2.2 1-3.7 2.2-4.8.2 1.4.8 2.2 1.6 2.6-.2-3.200.2-5.900 1.700-8.400z"/>',
    search: '<circle cx="10.500" cy="10.500" r="6.500"/><path d="m15.500 15.500 5 5"/>',
    list: '<path d="M8.500 6.500h12M8.500 12h12M8.500 17.500h12"/><path d="M4 6.500h.01M4 12h.01M4 17.500h.01" stroke-width="2.600"/>',
    heart: '<path d="M12 20S4 15 4 9.300A4.300 4.300 0 0 1 12 7a4.300 4.300 0 0 1 8 2.300C20 15 12 20 12 20z"/>',
    bookmark: '<path d="M6.500 4h11v16.500L12 16.300l-5.500 4.200z"/>',
    user: '<circle cx="12" cy="8.300" r="4"/><path d="M4.500 20c.7-4 3.600-6 7.500-6s6.800 2 7.500 6"/>',
    plus: '<path d="M12 4.500v15M4.500 12h15"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3.500v2.200M12 18.300v2.200M3.500 12h2.200M18.300 12h2.200M6 6l1.550 1.550M16.450 16.450 18 18M18 6l-1.550 1.550M7.550 16.450 6 18"/><circle cx="12" cy="12" r="6.300"/>',
    sliders: '<path d="M3.500 7h9M17.500 7h3M3.500 16.500h3M11.500 16.500h9"/><circle cx="15" cy="7" r="2.500"/><circle cx="9" cy="16.500" r="2.500"/>',
    expand: '<path d="m5 6 6 6-6 6M12.500 6l6 6-6 6"/>',
    quill: '<path d="M4 20c2-8 6.500-14 16-15.500C19.500 11 16 15.500 8.500 16"/><path d="M4 20c1.800-4 4.500-7 8.500-9.500"/>',
    keyboard: '<rect x="3" y="6" width="18" height="12" rx="1.500"/><path d="M6.500 9.700h.01M10 9.700h.01M13.500 9.700h.01M17 9.700h.01M8 14.300h8" stroke-width="2"/>',
    close: '<path d="m5.500 5.500 13 13M18.500 5.500l-13 13"/>',
    back: '<path d="m14.500 5-7 7 7 7"/>',
    next: '<path d="m9.500 5 7 7-7 7"/>',
    refresh: '<path d="M19.500 12a7.500 7.500 0 1 1-2.300-5.400"/><path d="M19.800 3.500v4.300h-4.300"/>',
    trash: '<path d="M4.500 7h15M9.500 7V4.500h5V7M6.500 7l.8 13h9.400l.8-13M10.300 10.500v6M13.700 10.500v6"/>',
    left: '<path d="M20 12H4.500M10.500 5.500 4 12l6.500 6.500"/>',
    right: '<path d="M4 12h15.500M13.500 5.500 20 12l-6.500 6.500"/>',
    exit: '<path d="M10 4.500H4.500v15H10M9 12h11M15.500 7.500 20 12l-4.500 4.500"/>',
  };
  const box = document.createElement('span');
  box.className = 'bh-icon';
  box.setAttribute('aria-hidden', 'true');
  box.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ''}</svg>`;
  return box;
};
