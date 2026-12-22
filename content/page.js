// Runs in the MAIN world inside Birdhouse iframes (compose, messages, fallback frames)
// before X's scripts load. Normal X tabs and the deck root exit on line 1.
if (window !== window.top && window.name.startsWith('bh:')) {
  (() => {
    const getRoot = () => document.documentElement;
    let ctx = {};
    try { ctx = JSON.parse(window.name.slice(3)); } catch { /* ignore */ }
    const isTimeline = ctx.role === 'column' || ctx.role === 'preview';
    const isMessages = ctx.type === 'messages';

    // 1. Suppress X stealing focus onto the first tweet during programmatic refreshes.
    const origFocus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (...args) {
      if (getRoot()?.hasAttribute('data-bh-quiet') && this.matches('[data-href]')) return;
      return origFocus.apply(this, args);
    };

    // 2. Cap ResourceTiming buffer so long-lived frames do not leak entry objects.
    try {
      performance.setResourceTimingBufferSize(30);
      performance.addEventListener('resourcetimingbufferfull', () => performance.clearResourceTimings());
    } catch { /* unsupported */ }

    // 3. Virtual visibility + requestAnimationFrame parking when occluded/hidden.
    let bhHidden = false;
    const hiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    const visDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
    try {
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => bhHidden || (hiddenDesc ? hiddenDesc.get.call(document) : false),
      });
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => (bhHidden ? 'hidden' : (visDesc ? visDesc.get.call(document) : 'visible')),
      });
    } catch { /* non-configurable */ }

    const origRAF = window.requestAnimationFrame.bind(window);
    const origCancelRAF = window.cancelAnimationFrame.bind(window);
    const parkedRafs = new Map();
    let nextRafId = 1_000_000;
    window.requestAnimationFrame = (cb) => {
      if (!bhHidden) return origRAF(cb);
      const id = ++nextRafId;
      parkedRafs.set(id, cb);
      return id;
    };
    window.cancelAnimationFrame = (id) => {
      if (parkedRafs.delete(id)) return;
      origCancelRAF(id);
    };
    document.addEventListener('bh:vis', () => {
      const next = Boolean(getRoot()?.hasAttribute('data-bh-hidden'));
      if (next === bhHidden) return;
      bhHidden = next;
      document.dispatchEvent(new Event('visibilitychange'));
      if (!bhHidden && parkedRafs.size) {
        const queued = [...parkedRafs.values()];
        parkedRafs.clear();
        for (const cb of queued) origRAF(cb);
      }
    });

    // 4. Drop fire-and-forget telemetry, Sentry, Spaces/Fleets, and hidden chrome noise.
    const DROP_RX = /(?:^https?:\/\/(?:[^/]*\.sentry\.io|analytics\.(?:x|twitter)\.com|ads-api\.(?:x|twitter)\.com)\/|\/(?:i\/api\/)?1\.1\/(?:jot\/|graphql\/ces\/p2|promoted_content\/log|telemetry\/)|\/fleets\/v1\/|\/grokTabEducationQuery\b)/i;
    const DROP_SSE = !isMessages ? /\/live_pipeline\/events\b/i : null;
    const isDropNormal = (url) => typeof url === 'string' && DROP_RX.test(url);
    const isDropSse = (url) => typeof url === 'string' && Boolean(DROP_SSE && DROP_SSE.test(url));

    if (navigator.sendBeacon) {
      const origBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = (url, data) => (isDropNormal(String(url)) || isDropSse(String(url)) ? true : origBeacon(url, data));
    }
    if (window.fetch) {
      const origFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url || '';
        if (isDropNormal(url)) {
          return Promise.resolve(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
        }
        if (isDropSse(url)) {
          // Keep SSE streams open and idle until aborted instead of returning immediate 200 EOF
          // (which causes streaming clients to reconnect in a tight loop).
          const signal = init?.signal || (input instanceof Request ? input.signal : undefined);
          return new Promise((_, reject) => {
            const abort = () => reject(new DOMException('Aborted', 'AbortError'));
            if (signal?.aborted) { abort(); return; }
            signal?.addEventListener('abort', abort, { once: true });
          });
        }
        return origFetch(input, init);
      };
    }
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      if (this._bhMocked) {
        delete this.readyState;
        delete this.status;
        delete this.responseText;
        delete this.response;
        this._bhMocked = false;
      }
      const s = String(url);
      this._bhDrop = isDropNormal(s);
      this._bhDropSse = isDropSse(s);
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      if (this._bhDropSse) return;
      if (this._bhDrop) {
        this._bhMocked = true;
        queueMicrotask(() => {
          const isJson = this.responseType === 'json';
          Object.defineProperties(this, {
            readyState: { value: 4, configurable: true },
            status: { value: 200, configurable: true },
            responseText: { value: '{}', configurable: true },
            response: { value: isJson ? {} : '{}', configurable: true },
          });
          this.dispatchEvent(new Event('readystatechange'));
          this.dispatchEvent(new Event('load'));
          this.dispatchEvent(new Event('loadend'));
        });
        return;
      }
      return origSend.apply(this, args);
    };

    // 5. Downscale oversized media & avatars inside column/preview/lists iframes.
    const slimUrl = (url) => {
      if (typeof url !== 'string' || url.indexOf('twimg.com/') === -1) return url;
      if (/pbs\.twimg\.com\/(?:media|card_img|amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\//.test(url)) {
        const target = getRoot()?.dataset.bhMedia === 'small' ? '360x360' : 'small';
        if (/[?&]name=/.test(url)) {
          return url.replace(/([?&]name=)(?:orig|4096x4096|large|medium)\b/, `$1${target}`);
        }
        if (/:(?:orig|large|medium)$/.test(url)) {
          return url.replace(/:(?:orig|large|medium)$/, `:${target}`);
        }
        return `${url}${url.includes('?') ? '&' : '?'}name=${target}`;
      }
      if (url.indexOf('pbs.twimg.com/profile_images/') !== -1) {
        return url.replace(/_(?:400x400|200x200)(\.[a-z0-9]+(?:\?|$))/i, '_bigger$1');
      }
      return url;
    };
    if (isTimeline || ctx.role === 'lists') {
      const imgSrcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
      if (imgSrcDesc?.set) {
        Object.defineProperty(HTMLImageElement.prototype, 'src', {
          configurable: true,
          get: imgSrcDesc.get,
          set(val) {
            if (!this.hasAttribute('loading')) this.loading = 'lazy';
            if (!this.hasAttribute('decoding')) this.decoding = 'async';
            return imgSrcDesc.set.call(this, slimUrl(val));
          },
        });
      }
    }
    const origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, val) {
      if ((isTimeline || ctx.role === 'lists') && this.tagName === 'IMG' && (name === 'src' || name === 'srcset')) {
        if (!this.hasAttribute('loading')) origSetAttr.call(this, 'loading', 'lazy');
        if (!this.hasAttribute('decoding')) origSetAttr.call(this, 'decoding', 'async');
        val = name === 'src'
          ? slimUrl(String(val))
          : String(val).replace(/https:\/\/pbs\.twimg\.com\/[^\s,]+/g, (u) => slimUrl(u));
      } else if (this.tagName === 'VIDEO' && name === 'autoplay' && getRoot()?.dataset.bhAutoplay !== '1') {
        return;
      }
      return origSetAttr.call(this, name, val);
    };

    // 6. Prevent video preloading & decoder spin-up when autoplay is off.
    let lastGesture = -Infinity;
    addEventListener('pointerdown', (e) => { if (e.isTrusted) lastGesture = performance.now(); }, { capture: true, passive: true });
    addEventListener('keydown', (e) => { if (e.isTrusted) lastGesture = performance.now(); }, { capture: true, passive: true });

    const origCreate = Document.prototype.createElement;
    Document.prototype.createElement = function (tag, opts) {
      const el = origCreate.call(this, tag, opts);
      if (typeof tag === 'string') {
        const t = tag.toLowerCase();
        if (t === 'video' && getRoot()?.dataset.bhAutoplay !== '1') el.preload = 'none';
        else if (t === 'img' && (isTimeline || ctx.role === 'lists')) { el.loading = 'lazy'; el.decoding = 'async'; }
      }
      return el;
    };

    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if (this instanceof HTMLVideoElement && getRoot()?.dataset.bhAutoplay !== '1' && this.muted && performance.now() - lastGesture > 1500) {
        return Promise.reject(new DOMException('Autoplay blocked by Birdhouse', 'AbortError'));
      }
      return origPlay.apply(this, arguments);
    };
  })();
}
