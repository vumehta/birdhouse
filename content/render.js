// Native TweetDeck-style DOM renderer for Birdhouse.
// Renders tweets, notifications, trends, user profiles, lists and threads
// directly inside the single deck document (~25 DOM nodes per tweet, zero
// per-column iframe / React / Vite overhead).
(() => {
  const esc = (s) => String(s ?? '');

  // Shared IntersectionObserver that pauses off-screen muted videos and starts
  // autoplay videos only when visible (and only when settings.autoplay is true).
  let currentAutoplay = false;
  const videoObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const box = entry.target;
      const vid = box.querySelector('video');
      if (entry.isIntersecting) {
        if (currentAutoplay && !vid && box.dataset.mp4) mountVideo(box, true);
        else if (vid && currentAutoplay && vid.muted && vid.paused && !box.dataset.userPaused) {
          vid.play().catch(() => {});
        }
      } else if (vid && !vid.paused && vid.muted) {
        vid.pause();
      }
    }
  }, { rootMargin: '100px 0px' });

  function mountVideo(box, mutedAuto = false) {
    const src = box.dataset.mp4;
    if (!src) return null;
    const isGif = box.dataset.gif === '1';
    const video = document.createElement('video');
    video.className = 'bh-video';
    video.src = src;
    video.poster = box.dataset.poster || '';
    video.playsInline = true;
    video.controls = !isGif;
    video.loop = isGif;
    video.muted = mutedAuto || isGif;
    video.preload = 'metadata';
    video.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isGif) {
        if (video.paused) { delete box.dataset.userPaused; video.play().catch(() => {}); }
        else { box.dataset.userPaused = '1'; video.pause(); }
      }
    });
    box.replaceChildren(video);
    video.play().catch(() => {});
    return video;
  }

  function word(key, tw) {
    if (tw) {
      return {
        tweet: 'Tweet', tweets: 'Tweets', retweet: 'Retweet', retweeted: 'Retweeted',
        undoRetweet: 'Undo Retweet', quote: 'Quote Tweet', pinned: 'Pinned Tweet',
        deleteTweet: 'Delete Tweet', copyLink: 'Copy link to Tweet', openX: 'Open Tweet on X',
      }[key] || key;
    }
    return {
      tweet: 'Post', tweets: 'Posts', retweet: 'Repost', retweeted: 'Reposted',
      undoRetweet: 'Undo Repost', quote: 'Quote', pinned: 'Pinned Post',
      deleteTweet: 'Delete Post', copyLink: 'Copy link to Post', openX: 'Open Post on X',
    }[key] || key;
  }

  const h = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k in node && k !== 'list' && k !== 'form') node[k] = v;
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children) {
      if (c === null || c === undefined || c === false) continue;
      if (Array.isArray(c)) {
        for (const item of c) if (item !== null && item !== undefined && item !== false) node.append(item);
      } else {
        node.append(c);
      }
    }
    return node;
  };

  function decodeHtmlEntities(str) {
    if (!str || str.indexOf('&') === -1) return str;
    return str.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  }

  // Codepoint-accurate entity linker (Twitter indices count Unicode codepoints).
  function renderRichText(rawText, entities, displayRange, cb, hideMediaUrl = false, quoteId = '') {
    const frag = document.createDocumentFragment();
    if (!rawText) return frag;
    const cps = [...rawText];
    const startIdx = Array.isArray(displayRange) ? Math.max(0, displayRange[0]) : 0;
    const endIdx = Array.isArray(displayRange) ? Math.min(cps.length, displayRange[1]) : cps.length;

    const spans = [];
    const urls = entities?.urls || [];
    for (const u of urls) {
      const idx = u.indices || (u.from_index !== undefined ? [u.from_index, u.to_index] : null);
      if (!idx) continue;
      spans.push({ start: idx[0], end: idx[1], type: 'url', data: u });
    }
    for (const m of entities?.mentions || entities?.user_mentions || []) {
      const idx = m.indices || (m.from_index !== undefined ? [m.from_index, m.to_index] : null);
      if (!idx) continue;
      spans.push({ start: idx[0], end: idx[1], type: 'mention', data: m });
    }
    for (const ht of entities?.hashtags || []) {
      const idx = ht.indices || (ht.from_index !== undefined ? [ht.from_index, ht.to_index] : null);
      if (!idx) continue;
      spans.push({ start: idx[0], end: idx[1], type: 'hashtag', data: ht });
    }
    for (const ct of entities?.cashtags || entities?.symbols || []) {
      const idx = ct.indices || (ct.from_index !== undefined ? [ct.from_index, ct.to_index] : null);
      if (!idx) continue;
      spans.push({ start: idx[0], end: idx[1], type: 'cashtag', data: ct });
    }
    spans.sort((a, b) => a.start - b.start);

    let cursor = startIdx;
    const pushText = (from, to) => {
      if (to <= from) return;
      const chunk = decodeHtmlEntities(cps.slice(from, to).join(''));
      if (chunk) frag.append(document.createTextNode(chunk));
    };

    for (const sp of spans) {
      if (sp.end <= cursor || sp.start >= endIdx) continue;
      const s = Math.max(sp.start, cursor);
      const e = Math.min(sp.end, endIdx);
      pushText(cursor, s);
      cursor = e;

      if (sp.type === 'url') {
        const expanded = sp.data.expanded_url || sp.data.url || '';
        const display = sp.data.display_url || expanded;
        const internal = BH.internalPath(expanded);
        // Skip trailing self-quote / media permalink when rendered separately.
        if (hideMediaUrl && /\/(?:photo|video)\/\d+/.test(expanded) && e >= endIdx - 1) continue;
        if (quoteId && internal && internal.split('?')[0].endsWith(`/status/${quoteId}`) && e >= endIdx - 1) continue;
        if (internal) {
          frag.append(h('a', {
            class: 'bh-t-link', href: internal,
            onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); cb.openPath(internal); },
          }, display));
        } else {
          frag.append(h('a', {
            class: 'bh-t-link', href: expanded, target: '_blank', rel: 'noopener noreferrer',
            onclick: (ev) => ev.stopPropagation(),
          }, display));
        }
      } else if (sp.type === 'mention') {
        const handle = sp.data.screen_name || cps.slice(s, e).join('').replace(/^@/, '');
        const p = `/${handle}`;
        frag.append(h('a', {
          class: 'bh-t-link', href: p,
          onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); cb.openPath(p); },
        }, `@${handle}`));
      } else if (sp.type === 'hashtag') {
        const tag = sp.data.text || cps.slice(s, e).join('').replace(/^#/, '');
        const p = `/search?q=${encodeURIComponent('#' + tag)}&src=hashtag_click`;
        frag.append(h('a', {
          class: 'bh-t-link', href: p,
          onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); cb.openPath(p); },
        }, `#${tag}`));
      } else if (sp.type === 'cashtag') {
        const sym = sp.data.text || cps.slice(s, e).join('').replace(/^\$/, '');
        const p = `/search?q=${encodeURIComponent('$' + sym)}&src=cashtag_click`;
        frag.append(h('a', {
          class: 'bh-t-link', href: p,
          onclick: (ev) => { ev.preventDefault(); ev.stopPropagation(); cb.openPath(p); },
        }, `$${sym}`));
      }
    }
    pushText(cursor, endIdx);
    return frag;
  }

  function renderBadge(author) {
    if (!author) return null;
    if (author.verifiedType === 'Business') {
      return h('span', { class: 'bh-badge is-gold', title: 'Verified business' }, BH.icon('verified'));
    }
    if (author.verifiedType === 'Government') {
      return h('span', { class: 'bh-badge is-gov', title: 'Government or multilateral' }, BH.icon('verified'));
    }
    if (author.isPaidBlue) {
      return h('span', { class: 'bh-badge is-blue', title: 'Verified' }, BH.icon('verified'));
    }
    return null;
  }

  function formatDuration(ms) {
    if (!ms) return '';
    const sec = Math.max(1, Math.round(ms / 1000));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function renderMedia(tweet, cb, isDetail = false, isQuote = false) {
    const media = tweet.media;
    if (!media?.length) return null;
    const isPhotoOnly = media.every((m) => m.type === 'photo');
    const photoImages = media
      .filter((m) => m.type === 'photo')
      .map((m) => ({ src: BH.mediaUrl(m.url, 'large'), alt: m.alt || '' }));

    const grid = h('div', {
      class: `bh-media-grid is-n${Math.min(4, media.length)}${isPhotoOnly ? ' is-photo' : ' is-has-video'}${isQuote ? ' is-in-quote' : ''}`,
    });

    media.slice(0, 4).forEach((m, idx) => {
      if (m.type === 'photo') {
        const thumbUrl = BH.mediaUrl(m.url, isDetail ? 'medium' : 'small');
        const img = h('img', {
          src: thumbUrl,
          alt: m.alt || '',
          loading: 'lazy',
          decoding: 'async',
        });
        const cell = h('a', {
          class: 'bh-media-cell',
          href: `${tweet.path}/photo/${idx + 1}`,
          onclick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            const photoIdx = photoImages.findIndex((p) => p.src === BH.mediaUrl(m.url, 'large'));
            cb.openPhotos({ images: photoImages, index: Math.max(0, photoIdx), path: tweet.path });
          },
        }, img, m.alt && h('span', { class: 'bh-alt-pill', title: m.alt }, 'ALT'));
        grid.append(cell);
      } else {
        // Video / GIF: zero <video> element created until user clicks play (or autoplay enters view).
        const posterUrl = BH.mediaUrl(m.url, isDetail ? 'medium' : 'small');
        const pill = m.type === 'gif' ? 'GIF' : formatDuration(m.durationMs);
        const box = h('div', {
          class: 'bh-media-cell bh-video-box',
          dataset: { mp4: m.mp4Url, poster: posterUrl, gif: m.type === 'gif' ? '1' : '0' },
          onclick: (e) => {
            e.stopPropagation();
            if (!box.querySelector('video') && m.mp4Url) mountVideo(box, false);
            else if (!m.mp4Url) cb.openPath(tweet.path);
          },
        },
          h('img', { src: posterUrl, alt: m.alt || 'Video thumbnail', loading: 'lazy', decoding: 'async' }),
          h('button', { type: 'button', class: 'bh-play-btn', 'aria-label': m.type === 'gif' ? 'Play GIF' : 'Play video' }, BH.icon('play')),
          pill && h('span', { class: 'bh-dur-pill' }, pill));
        videoObserver.observe(box);
        grid.append(box);
      }
    });

    return h('div', { class: 'bh-attachments' }, grid);
  }

  const MIDDLE_CLICK_SKIP = 'a[href], button, input, textarea, select, video, audio, [contenteditable]';
  function middleClickHandlers(getTarget) {
    const ignored = (e) => {
      if (e.button !== 1) return true;
      const el = e.target?.closest ? e.target : e.target?.parentElement;
      return Boolean(el?.closest?.(MIDDLE_CLICK_SKIP));
    };
    return {
      onmousedown: (e) => {
        if (ignored(e) || !getTarget()) return;
        e.preventDefault();
        e.stopPropagation();
      },
      onauxclick: (e) => {
        const target = !ignored(e) && getTarget();
        if (!target) return;
        e.preventDefault();
        e.stopPropagation();
        BH.openInNewTab(target, e.shiftKey);
      },
    };
  }

  function renderQuote(quote, cb, settings) {
    if (!quote) return null;
    const author = quote.author;
    const media = renderMedia(quote, cb, false, true);
    return h('div', {
      class: 'bh-quote',
      role: 'link',
      tabIndex: 0,
      onclick: (e) => { e.stopPropagation(); if (!String(getSelection())) cb.openPath(quote.path); },
      onkeydown: (e) => { if (e.key === 'Enter') { e.stopPropagation(); cb.openPath(quote.path); } },
      ...middleClickHandlers(() => quote.path),
    },
      h('div', { class: 'bh-quote-head' },
        h('img', {
          class: `bh-q-avatar${author.isSquare ? ' is-square' : ''}`,
          src: BH.mediaUrl(author.avatar, 'avatar'),
          alt: '',
          loading: 'lazy',
          decoding: 'async',
        }),
        h('span', { class: 'bh-name' }, author.name),
        renderBadge(author),
        h('span', { class: 'bh-handle' }, `@${author.handle}`),
        h('time', { class: 'bh-time', dataset: quote.createdAt ? { ts: String(quote.createdAt) } : undefined, title: quote.createdAt ? new Date(quote.createdAt).toLocaleString() : '' }, BH.formatRelTime(quote.createdAt))),
      quote.text && h('div', { class: 'bh-tweet-text is-quote' }, renderRichText(quote.text, quote.entities, quote.displayRange, cb, Boolean(quote.media?.length))),
      media);
  }

  function renderCard(card, tweet, cb) {
    if (!card) return null;
    if (card.kind === 'poll') {
      const maxVotes = Math.max(1, ...card.choices.map((c) => c.count));
      const rows = card.choices.map((c, idx) => {
        const pct = card.totalVotes > 0 ? Math.round((c.count / card.totalVotes) * 100) : 0;
        const win = card.finished && c.count === maxVotes && c.count > 0;
        return h('div', { class: `bh-poll-row${win ? ' is-win' : ''}${card.selected === idx + 1 ? ' is-picked' : ''}` },
          h('div', { class: 'bh-poll-bar', style: `width:${pct}%` }),
          h('span', { class: 'bh-poll-label' }, c.label),
          h('span', { class: 'bh-poll-pct' }, `${pct}%`));
      });
      const left = card.finished ? 'Final results' : (card.endTime > Date.now() ? `${Math.max(1, Math.ceil((card.endTime - Date.now()) / 3600000))}h left` : 'Final results');
      return h('div', {
        class: 'bh-poll',
        onclick: (e) => { e.stopPropagation(); cb.openInteractive?.(tweet.path); },
        title: card.finished ? 'Poll results' : 'Open interactive view to vote',
      },
        rows,
        h('div', { class: 'bh-poll-meta' }, `${card.totalVotes.toLocaleString()} vote${card.totalVotes === 1 ? '' : 's'} · ${left}`));
    }
    if (card.kind === 'link') {
      const internal = BH.internalPath(card.url);
      const img = card.imageUrl && h('img', {
        class: `bh-card-img${card.large ? ' is-large' : ''}`,
        src: BH.mediaUrl(card.imageUrl, 'small'),
        alt: '',
        loading: 'lazy',
        decoding: 'async',
      });
      return h('a', {
        class: `bh-card${card.large ? ' is-large' : ''}`,
        href: internal || card.url || tweet.path,
        target: internal ? undefined : '_blank',
        rel: internal ? undefined : 'noopener noreferrer',
        onclick: (e) => {
          e.stopPropagation();
          if (internal) { e.preventDefault(); cb.openPath(internal); }
        },
      },
        img,
        h('div', { class: 'bh-card-body' },
          card.domain && h('div', { class: 'bh-card-domain' }, card.domain),
          card.title && h('div', { class: 'bh-card-title' }, card.title),
          card.description && !card.large && h('div', { class: 'bh-card-desc' }, card.description)));
    }
    return null;
  }

  function renderArticle(article, tweet, cb) {
    if (!article?.title) return null;
    return h('div', {
      class: 'bh-card is-large',
      onclick: (e) => { e.stopPropagation(); cb.openInteractive?.(tweet.path); },
    },
      article.coverUrl && h('img', { class: 'bh-card-img is-large', src: BH.mediaUrl(article.coverUrl, 'small'), alt: '', loading: 'lazy', decoding: 'async' }),
      h('div', { class: 'bh-card-body' },
        h('div', { class: 'bh-card-domain' }, 'Article'),
        h('div', { class: 'bh-card-title' }, article.title),
        article.previewText && h('div', { class: 'bh-card-desc' }, article.previewText)));
  }

  function renderBirdwatch(bw) {
    if (!bw?.text) return null;
    return h('div', { class: 'bh-birdwatch', onclick: (e) => e.stopPropagation() },
      h('div', { class: 'bh-birdwatch-head' }, BH.icon('note'), h('span', {}, bw.title)),
      h('p', {}, bw.text));
  }

  // Lightweight shared floating popover (only 1 open at a time in the whole deck).
  // Bound lazily per open menu so listeners are attached after deck.js calls document.open().
  let activeMenu = null;
  let menuAbort = null;
  function closeMenu() {
    if (menuAbort) {
      menuAbort.abort();
      menuAbort = null;
    }
    if (!activeMenu) return;
    activeMenu.remove();
    activeMenu = null;
  }

  function openMenu(anchor, items) {
    closeMenu();
    const menu = h('div', { class: 'bh-popmenu', role: 'menu' },
      items.filter(Boolean).map((it) => h('button', {
        type: 'button',
        class: `bh-popmenu-item${it.danger ? ' is-danger' : ''}`,
        role: 'menuitem',
        onclick: (e) => { e.stopPropagation(); closeMenu(); it.action(); },
      }, it.icon && BH.icon(it.icon), h('span', {}, it.label))));
    document.body.append(menu);
    const r = anchor.getBoundingClientRect();
    const mw = menu.offsetWidth || 180;
    const mh = menu.offsetHeight || 120;
    const left = Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw));
    const top = r.bottom + mh + 8 > window.innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4;
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    activeMenu = menu;
    menuAbort = new AbortController();
    const { signal } = menuAbort;
    document.addEventListener('pointerdown', (e) => {
      if (activeMenu && !activeMenu.contains(e.target)) closeMenu();
    }, { capture: true, signal });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && activeMenu) { e.preventDefault(); e.stopPropagation(); closeMenu(); }
    }, { capture: true, signal });
    document.addEventListener('scroll', (e) => {
      if (activeMenu && !activeMenu.contains(e.target)) closeMenu();
    }, { capture: true, passive: true, signal });
    window.addEventListener('resize', closeMenu, { signal });
  }

  // Optimistic Like / Retweet helpers (also callable by keyboard L / T).
  async function toggleLike(tweet, rootEl, cb) {
    const next = !tweet.perspective.favorited;
    tweet.perspective.favorited = next;
    tweet.counts.like = Math.max(0, tweet.counts.like + (next ? 1 : -1));
    syncActionState(tweet, rootEl);
    try {
      await BH.api.like(tweet.id, next);
    } catch {
      tweet.perspective.favorited = !next;
      tweet.counts.like = Math.max(0, tweet.counts.like + (next ? -1 : 1));
      syncActionState(tweet, rootEl);
      cb.notify?.('Could not update Like.');
    }
  }

  async function toggleRetweet(tweet, rootEl, cb) {
    const next = !tweet.perspective.retweeted;
    tweet.perspective.retweeted = next;
    tweet.counts.retweet = Math.max(0, tweet.counts.retweet + (next ? 1 : -1));
    syncActionState(tweet, rootEl);
    try {
      await BH.api.retweet(tweet.id, next);
    } catch {
      tweet.perspective.retweeted = !next;
      tweet.counts.retweet = Math.max(0, tweet.counts.retweet + (next ? -1 : 1));
      syncActionState(tweet, rootEl);
      cb.notify?.('Could not update Retweet.');
    }
  }

  function syncActionState(tweet, rootEl) {
    if (!rootEl) return;
    const likeBtn = rootEl.querySelector('[data-act="like"]');
    if (likeBtn) {
      likeBtn.classList.toggle('is-active', tweet.perspective.favorited);
      likeBtn.setAttribute('aria-pressed', String(tweet.perspective.favorited));
      likeBtn.firstElementChild?.replaceWith(BH.icon(tweet.perspective.favorited ? 'heartFill' : 'heart'));
      const c = likeBtn.querySelector('.bh-act-count');
      if (c) c.textContent = BH.formatCount(tweet.counts.like);
    }
    const rtBtn = rootEl.querySelector('[data-act="retweet"]');
    if (rtBtn) {
      rtBtn.classList.toggle('is-active', tweet.perspective.retweeted);
      rtBtn.setAttribute('aria-pressed', String(tweet.perspective.retweeted));
      const c = rtBtn.querySelector('.bh-act-count');
      if (c) c.textContent = BH.formatCount(tweet.counts.retweet);
    }
  }

  function renderTweet(tweet, cb, settings, { isDetail = false } = {}) {
    const tw = settings.twitterWords;
    const author = tweet.author;

    let contextEl = null;
    if (tweet.pinned) {
      contextEl = h('div', { class: 'bh-social' }, BH.icon('pin'), h('span', {}, word('pinned', tw)));
    } else if (tweet.retweetedBy) {
      contextEl = h('div', { class: 'bh-social' },
        BH.icon('retweet'),
        h('a', {
          href: `/${tweet.retweetedBy.handle}`,
          onclick: (e) => { e.preventDefault(); e.stopPropagation(); cb.openPath(`/${tweet.retweetedBy.handle}`); },
        }, `${tweet.retweetedBy.name || '@' + tweet.retweetedBy.handle} ${word('retweeted', tw)}`));
    } else if (tweet.socialContext) {
      contextEl = h('div', { class: 'bh-social' }, h('span', {}, tweet.socialContext));
    }

    const quoteId = tweet.quote?.id || '';
    const bodyTextEl = h('div', { class: 'bh-tweet-text' },
      renderRichText(tweet.text, tweet.entities, tweet.displayRange, cb, tweet.hasMedia, quoteId));

    let expandBtn = null;
    if (tweet.noteText) {
      let expanded = isDetail && tweet.isFocal;
      if (expanded) {
        bodyTextEl.replaceChildren(renderRichText(tweet.noteText, tweet.noteEntities || tweet.entities, null, cb, false, quoteId));
      }
      expandBtn = h('button', {
        type: 'button',
        class: 'bh-show-more',
        onclick: (e) => {
          e.stopPropagation();
          expanded = !expanded;
          if (expanded) {
            bodyTextEl.replaceChildren(renderRichText(tweet.noteText, tweet.noteEntities || tweet.entities, null, cb, false, quoteId));
            expandBtn.textContent = 'Show less';
          } else {
            bodyTextEl.replaceChildren(renderRichText(tweet.text, tweet.entities, tweet.displayRange, cb, tweet.hasMedia, quoteId));
            expandBtn.textContent = 'Show more';
          }
        },
      }, expanded ? 'Show less' : 'Show more');
    }

    const myId = BH.api.viewerId();

    const row = h('article', {
      class: `bh-tweet${tweet.isFocal ? ' is-focal' : ''}${tweet.threadLink ? ` is-thread-${tweet.threadLink}` : ''}`,
      tabIndex: -1,
      dataset: { id: tweet.id, path: tweet.path },
      onclick: () => {
        if (String(getSelection())) return;
        if (!tweet.isFocal) cb.openPath(tweet.path);
      },
      ...middleClickHandlers(() => tweet.path),
    });
    row._tweet = tweet;

    const actions = h('div', { class: 'bh-actions' },
      h('button', {
        type: 'button', class: 'bh-act bh-act-reply', 'aria-label': 'Reply', title: 'Reply (R)',
        dataset: { act: 'reply' },
        onclick: (e) => { e.stopPropagation(); cb.openCompose(tweet.id); },
      }, BH.icon('reply'), h('span', { class: 'bh-act-count' }, BH.formatCount(tweet.counts.reply))),

      h('button', {
        type: 'button',
        class: `bh-act bh-act-rt${tweet.perspective.retweeted ? ' is-active' : ''}`,
        'aria-label': word('retweet', tw),
        'aria-pressed': String(tweet.perspective.retweeted),
        title: `${word('retweet', tw)} (T)`,
        dataset: { act: 'retweet' },
        onclick: (e) => {
          e.stopPropagation();
          openMenu(e.currentTarget, [
            {
              icon: 'retweet',
              label: tweet.perspective.retweeted ? word('undoRetweet', tw) : word('retweet', tw),
              action: () => toggleRetweet(tweet, row, cb),
            },
            {
              icon: 'quote',
              label: word('quote', tw),
              action: () => cb.openComposeQuote?.(`https://x.com${tweet.path}`),
            },
          ]);
        },
      }, BH.icon('retweet'), h('span', { class: 'bh-act-count' }, BH.formatCount(tweet.counts.retweet))),

      h('button', {
        type: 'button',
        class: `bh-act bh-act-like${tweet.perspective.favorited ? ' is-active' : ''}`,
        'aria-label': 'Like',
        'aria-pressed': String(tweet.perspective.favorited),
        title: 'Like (L)',
        dataset: { act: 'like' },
        onclick: (e) => { e.stopPropagation(); toggleLike(tweet, row, cb); },
      }, BH.icon(tweet.perspective.favorited ? 'heartFill' : 'heart'), h('span', { class: 'bh-act-count' }, BH.formatCount(tweet.counts.like))),

      tweet.counts.views > 0 && h('span', { class: 'bh-act bh-act-views', title: `${tweet.counts.views.toLocaleString()} views` },
        BH.icon('views'), h('span', { class: 'bh-act-count' }, BH.formatCount(tweet.counts.views))),

      h('button', {
        type: 'button', class: 'bh-act bh-act-more', 'aria-label': 'More', title: 'More',
        onclick: (e) => {
          e.stopPropagation();
          const isMine = myId && author.id === myId;
          openMenu(e.currentTarget, [
            {
              icon: 'link',
              label: word('copyLink', tw),
              action: () => { navigator.clipboard?.writeText(`https://x.com${tweet.path}`); cb.notify?.('Link copied.'); },
            },
            {
              icon: tweet.perspective.bookmarked ? 'bookmarkFill' : 'bookmark',
              label: tweet.perspective.bookmarked ? 'Remove Bookmark' : 'Bookmark',
              action: async () => {
                const next = !tweet.perspective.bookmarked;
                tweet.perspective.bookmarked = next;
                try { await BH.api.bookmark(tweet.id, next); cb.notify?.(next ? 'Added to Bookmarks.' : 'Removed from Bookmarks.'); }
                catch { tweet.perspective.bookmarked = !next; cb.notify?.('Could not update Bookmark.'); }
              },
            },
            {
              icon: 'exit',
              label: word('openX', tw),
              action: () => open(`https://x.com${tweet.path}`, '_blank', 'noopener'),
            },
            {
              icon: 'sliders',
              label: 'Interactive X view',
              action: () => cb.openInteractive?.(tweet.path),
            },
            !isMine && {
              icon: 'close',
              label: `Mute @${author.handle}`,
              action: async () => {
                try { await BH.api.muteUser(author.id, true); cb.notify?.(`Muted @${author.handle}.`); }
                catch { cb.notify?.('Could not mute user.'); }
              },
            },
            !isMine && {
              icon: 'close',
              label: `Block @${author.handle}`,
              danger: true,
              action: async () => {
                try { await BH.api.blockUser(author.id); cb.notify?.(`Blocked @${author.handle}.`); }
                catch { cb.notify?.('Could not block user.'); }
              },
            },
            isMine && {
              icon: 'trash',
              label: word('deleteTweet', tw),
              danger: true,
              action: async () => {
                try {
                  await BH.api.deleteTweet(tweet.id);
                  row.remove();
                  cb.onDelete?.(tweet.id);
                  cb.notify?.(`${word('tweet', tw)} deleted.`);
                } catch { cb.notify?.(`Could not delete ${word('tweet', tw)}.`); }
              },
            },
          ]);
        },
      }, BH.icon('more')));

    const avatarEl = h('a', {
      class: 'bh-avatar-link',
      href: `/${author.handle}`,
      tabIndex: -1,
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); cb.openPath(`/${author.handle}`); },
    }, h('img', {
      class: `bh-avatar${author.isSquare ? ' is-square' : ''}`,
      src: BH.mediaUrl(author.avatar, 'avatar'),
      alt: '',
      loading: 'lazy',
      decoding: 'async',
    }));

    const headEl = h('div', { class: 'bh-tweet-head' },
      h('a', {
        class: 'bh-author',
        href: `/${author.handle}`,
        onclick: (e) => { e.preventDefault(); e.stopPropagation(); cb.openPath(`/${author.handle}`); },
      },
        h('span', { class: 'bh-name' }, author.name || author.handle),
        renderBadge(author),
        author.isProtected && h('span', { class: 'bh-lock', title: 'Protected account' }, BH.icon('lock')),
        h('span', { class: 'bh-handle' }, `@${author.handle}`)),
      h('a', {
        class: 'bh-time',
        href: tweet.path,
        dataset: tweet.createdAt ? { ts: String(tweet.createdAt) } : undefined,
        title: tweet.createdAt ? new Date(tweet.createdAt).toLocaleString() : '',
        onclick: (e) => { e.preventDefault(); e.stopPropagation(); cb.openPath(tweet.path); },
      }, BH.formatRelTime(tweet.createdAt)));

    const replyLine = tweet.inReplyTo && !isDetail && h('div', { class: 'bh-reply-line' },
      'Replying to ',
      h('a', {
        href: `/${tweet.inReplyTo}`,
        onclick: (e) => { e.preventDefault(); e.stopPropagation(); cb.openPath(`/${tweet.inReplyTo}`); },
      }, `@${tweet.inReplyTo}`));

    const focalStats = tweet.isFocal && h('div', { class: 'bh-focal-stats' },
      tweet.createdAt && h('div', { class: 'bh-focal-date' }, new Date(tweet.createdAt).toLocaleString(undefined, { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric', year: 'numeric' })),
      h('div', { class: 'bh-focal-counts' },
        tweet.counts.retweet > 0 && h('span', {}, h('strong', {}, tweet.counts.retweet.toLocaleString()), ` ${word('retweet', tw)}${tweet.counts.retweet === 1 ? '' : 's'}`),
        tweet.counts.quote > 0 && h('span', {}, h('strong', {}, tweet.counts.quote.toLocaleString()), ` ${word('quote', tw)}${tweet.counts.quote === 1 ? '' : 's'}`),
        tweet.counts.like > 0 && h('span', {}, h('strong', {}, tweet.counts.like.toLocaleString()), ` Like${tweet.counts.like === 1 ? '' : 's'}`)));

    const gutter = h('div', { class: 'bh-gutter' }, avatarEl);
    const main = h('div', { class: 'bh-tweet-main' },
      headEl,
      replyLine,
      bodyTextEl,
      expandBtn,
      renderMedia(tweet, cb, isDetail, false),
      renderArticle(tweet.article, tweet, cb),
      renderCard(tweet.card, tweet, cb),
      renderQuote(tweet.quote, cb, settings),
      renderBirdwatch(tweet.birdwatch),
      focalStats,
      actions);

    if (contextEl) row.append(contextEl);
    row.append(h('div', { class: 'bh-tweet-row' }, gutter, main));
    return row;
  }

  function renderNotification(item, cb, settings) {
    const iconMap = {
      heart_icon: ['heartFill', 'is-like'],
      retweet_icon: ['retweet', 'is-rt'],
      person_icon: ['user', 'is-follow'],
      birdwatch_icon: ['note', 'is-note'],
      bell_icon: ['bell', 'is-bell'],
    };
    const [icName, icCls] = iconMap[item.icon] || ['bell', 'is-bell'];
    const avatars = item.fromUsers.slice(0, 6).map((u) => h('a', {
      href: `/${u.handle}`,
      title: `${u.name} (@${u.handle})`,
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); cb.openPath(`/${u.handle}`); },
    }, h('img', { class: 'bh-notif-av', src: BH.mediaUrl(u.avatar, 'avatar'), alt: '', loading: 'lazy', decoding: 'async' })));

    let text = item.message;
    if (settings.twitterWords && text) {
      text = text
        .replace(/\breposted your post\b/gi, 'Retweeted your Tweet')
        .replace(/\bliked your post\b/gi, 'liked your Tweet')
        .replace(/\bNew post notifications\b/gi, 'New Tweet notifications')
        .replace(/\bposts\b/g, 'Tweets')
        .replace(/\bpost\b/g, 'Tweet');
    }

    return h('article', {
      class: 'bh-tweet bh-notif',
      tabIndex: -1,
      dataset: { id: item.id },
      onclick: () => {
        if (String(getSelection())) return;
        if (item.path) cb.openPath(item.path);
        else if (item.externalUrl) open(item.externalUrl, '_blank', 'noopener');
      },
      ...middleClickHandlers(() => item.path || item.externalUrl),
    },
      h('div', { class: 'bh-tweet-row' },
        h('div', { class: `bh-gutter bh-notif-icon ${icCls}` }, BH.icon(icName)),
        h('div', { class: 'bh-tweet-main' },
          avatars.length > 0 && h('div', { class: 'bh-notif-avs' }, avatars),
          h('div', { class: 'bh-notif-head' },
            h('span', { class: 'bh-notif-msg' }, text),
            item.timestamp > 0 && h('time', { class: 'bh-time', dataset: { ts: String(item.timestamp) } }, BH.formatRelTime(item.timestamp))),
          item.additionalText && h('div', { class: 'bh-notif-sub' }, item.additionalText),
          item.targetTweet?.text && h('div', { class: 'bh-notif-sub' }, item.targetTweet.text))));
  }

  function renderTrend(item, cb, settings) {
    let meta = item.meta || '';
    if (settings.twitterWords && meta) meta = meta.replace(/\bposts\b/gi, 'Tweets').replace(/\bpost\b/gi, 'Tweet');
    return h('article', {
      class: 'bh-tweet bh-trend',
      tabIndex: -1,
      dataset: { id: item.id },
      onclick: () => { if (item.path) cb.openPath(item.path); },
      ...middleClickHandlers(() => item.path),
    },
      h('div', { class: 'bh-trend-row' },
        h('div', { class: 'bh-trend-body' },
          item.domain && h('div', { class: 'bh-trend-domain' }, item.domain),
          h('div', { class: 'bh-trend-name' }, item.name),
          meta && h('div', { class: 'bh-trend-meta' }, meta)),
        item.thumbnail && h('img', {
          class: 'bh-trend-thumb',
          src: BH.mediaUrl(item.thumbnail, 'small'),
          alt: '',
          loading: 'lazy',
          decoding: 'async',
        })));
  }

  function renderProfileHeader(user, cb) {
    if (!user) return null;
    const isMe = BH.api.viewerId() && user.id === BH.api.viewerId();
    const followBtn = !isMe && h('button', {
      type: 'button',
      class: `bh-button bh-follow-btn${user.following ? ' is-quiet' : ''}`,
      onclick: async (e) => {
        e.stopPropagation();
        const next = !user.following;
        user.following = next;
        followBtn.textContent = next ? 'Following' : 'Follow';
        followBtn.classList.toggle('is-quiet', next);
        try {
          await BH.api.follow(user.id, next);
        } catch {
          user.following = !next;
          followBtn.textContent = !next ? 'Following' : 'Follow';
          followBtn.classList.toggle('is-quiet', !next);
          cb.notify?.('Could not update follow status.');
        }
      },
    }, user.following ? 'Following' : 'Follow');

    return h('div', { class: 'bh-profile' },
      user.banner && h('img', { class: 'bh-profile-banner', src: `${user.banner}/600x200`, alt: '', loading: 'lazy', decoding: 'async' }),
      h('div', { class: 'bh-profile-body' },
        h('div', { class: 'bh-profile-top' },
          h('img', { class: `bh-profile-av${user.isSquare ? ' is-square' : ''}`, src: BH.mediaUrl(user.avatar, 'avatar'), alt: '' }),
          followBtn),
        h('div', { class: 'bh-profile-name' },
          h('span', { class: 'bh-name' }, user.name || user.handle),
          renderBadge(user),
          user.isProtected && h('span', { class: 'bh-lock' }, BH.icon('lock'))),
        h('div', { class: 'bh-profile-handle' }, `@${user.handle}`, user.followedBy && h('span', { class: 'bh-follows-you' }, 'Follows you')),
        user.bio && h('div', { class: 'bh-profile-bio' }, user.bio),
        (user.location || user.url) && h('div', { class: 'bh-profile-meta' },
          user.location && h('span', {}, user.location),
          user.url && h('a', { href: user.url, target: '_blank', rel: 'noopener noreferrer' }, user.urlDisplay || user.url)),
        h('div', { class: 'bh-profile-counts' },
          h('span', {}, h('strong', {}, BH.formatCount(user.followingCount) || '0'), ' Following'),
          h('span', {}, h('strong', {}, BH.formatCount(user.followers) || '0'), ' Followers'))));
  }

  function renderItem(item, cb, settings, extra = {}) {
    if (item.kind === 'tweet') return renderTweet(item, cb, settings, extra);
    if (item.kind === 'notification') return renderNotification(item, cb, settings);
    if (item.kind === 'trend') return renderTrend(item, cb, settings);
    if (item.kind === 'heading') return h('div', { class: 'bh-section-head', dataset: item.id ? { id: item.id } : undefined }, item.text);
    return null;
  }

  function parseExclude(opts) {
    return (opts?.exclude || '').toLowerCase().split(',').map((w) => w.trim()).filter(Boolean);
  }

  function matchesFilter(item, opts, settings, excludeWords, applyTimelineFilters = true) {
    if (item.isPromoted && settings.hideAds) return false;
    if (!applyTimelineFilters || item.kind !== 'tweet') return true;
    if (opts.noRetweets && item.retweetedBy) return false;
    if (opts.mediaOnly && !item.hasMedia) return false;
    if (excludeWords.length > 0 && excludeWords.some((w) => item._searchText.includes(w))) return false;
    return true;
  }

  function setAutoplay(on) {
    currentAutoplay = Boolean(on);
    if (!currentAutoplay) {
      for (const vid of document.querySelectorAll('.bh-video')) {
        if (vid.muted && !vid.paused) vid.pause();
      }
    }
  }

  BH.render = {
    renderItem,
    renderProfileHeader,
    matchesFilter,
    parseExclude,
    toggleLike,
    toggleRetweet,
    setAutoplay,
    word,
    closeMenu,
  };
})();
