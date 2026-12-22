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
