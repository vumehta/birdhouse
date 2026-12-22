// The only file that runs alongside X's own code. After looking for new tweets, X
// moves the keyboard to the first one. Columns look every half minute, so that would
// keep pulling you out of the tweet you are writing. frame.js marks the page while a
// look was its doing and not yours, and only then is the move ignored.
if (window !== window.top && window.name.startsWith('bh:')) {
  const { focus } = HTMLElement.prototype;
  HTMLElement.prototype.focus = function (...args) {
    if (document.documentElement?.hasAttribute('data-bh-quiet') && this.matches('[data-href]')) return;
    focus.apply(this, args);
  };
}
