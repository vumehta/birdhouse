// Decides, before X renders anything, what this document is:
//   - a column inside the deck  -> restyle X (frame.js)
//   - the deck itself           -> replace the page (deck.js)
//   - any other X page          -> leave it alone
(() => {
  // localStorage/sessionStorage and not chrome.storage: this has to be answered
  // synchronously, or X would start drawing its own page first.
  const read = (store, key) => { try { return store.getItem(key); } catch { return null; } };
  const write = (store, key, value) => {
    try { value === null ? store.removeItem(key) : store.setItem(key, value); } catch { /* storage blocked */ }
  };

  if (window !== window.top) {
    let insideDeck = false;
    try { insideDeck = window.top.document.documentElement.dataset.bh === 'deck'; } catch { /* another site */ }
    if (insideDeck && window.name.startsWith('bh:')) BH.startFrame(JSON.parse(window.name.slice(3)));
    return;
  }

  const param = new URLSearchParams(location.search).get('deck');
  if (param === '0') write(sessionStorage, 'bh.classic', '1');
  if (param === '1') write(sessionStorage, 'bh.classic', null);

  const takeover = () => read(localStorage, 'bh.takeover') !== '0' && read(sessionStorage, 'bh.classic') !== '1';
  const path = () => location.pathname.replace(/\/+$/, '') || '/';

  if (path() === '/home' && (param === '1' || (takeover() && BH.signedIn()))) {
    BH.startDeck();
    return;
  }
  if (path() === '/' && takeover() && BH.signedIn()) {
    location.replace('/home');
    return;
  }

  // X moves between pages without reloading, so catch arriving at Home from
  // elsewhere (including straight after signing in).
  window.navigation?.addEventListener('currententrychange', () => {
    if (path() === '/home' && takeover() && BH.signedIn()) location.replace('/home');
  });
})();
