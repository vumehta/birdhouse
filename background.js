// Clicking the toolbar icon opens the deck, or focuses it if it is already open.
const DECK_URL = 'https://x.com/home?deck=1';

chrome.action.onClicked.addListener(async () => {
  try {
    // No "tabs" permission needed: host access to x.com is enough to match these.
    const tabs = await chrome.tabs.query({ url: 'https://x.com/home*' });
    for (const tab of tabs) {
      let reply = null;
      try {
        reply = await chrome.tabs.sendMessage(tab.id, { bh: 'is-deck' }, { frameId: 0 });
      } catch {
        // Tab was open before the extension was installed, so nothing answers.
      }
      if (reply?.deck) {
        await chrome.tabs.update(tab.id, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
        return;
      }
    }
    await chrome.tabs.create({ url: DECK_URL });
  } catch (error) {
    console.error('Birdhouse could not open the deck:', error);
  }
});

// Opens a middle-clicked Tweet/item in a background tab beside the deck (Shift opens active).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.bh !== 'open-tab' || typeof message.url !== 'string' || !/^https?:\/\//.test(message.url)) return;
  const opts = { url: message.url, active: Boolean(message.active) };
  if (sender.tab) {
    if (typeof sender.tab.windowId === 'number') opts.windowId = sender.tab.windowId;
    if (typeof sender.tab.index === 'number') opts.index = sender.tab.index + 1;
    if (typeof sender.tab.id === 'number') opts.openerTabId = sender.tab.id;
  }
  chrome.tabs.create(opts)
    .then(() => sendResponse({ ok: true }))
    .catch((error) => {
      console.error('Birdhouse could not open tab:', error);
      sendResponse({ ok: false });
    });
  return true;
});
