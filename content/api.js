// Self-healing X GraphQL & data client for Birdhouse's native deck.
// Eliminates loading a full 7.5 MB x-web SPA iframe per column by calling X's
// same-session endpoints directly using the user's existing cookies and auto-
// discovering fresh operation IDs from X's own web bundle whenever X deploys.
(() => {
  const PV14 = [
    '__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider',
    '__relay_internal__pv__xclientsfeaturestweetcomponentssupplementaryframeenabledrelayprovider',
    '__relay_internal__pv__replydownvoteenabledrelayprovider',
    '__relay_internal__pv__xclientsfeaturestweetcomponentspostctapostctafetchenabledrelayprovider',
    '__relay_internal__pv__xclientsfeaturestweetcomponentsgrokanalyzepostrelayprovider',
    '__relay_internal__pv__xclientsfeaturestranslationgroktranslatedpostenabledrelayprovider',
    '__relay_internal__pv__xclientsfeaturestranslationnoteautotranslationenabledrelayprovider',
    '__relay_internal__pv__brandpartnerlabelenabledrelayprovider',
    '__relay_internal__pv__brandpartnerreviewenabledrelayprovider',
    '__relay_internal__pv__xclientsfeaturestweetcomponentsmediavideochaptersfetchenabledrelayprovider',
    '__relay_internal__pv__composerv2enabledrelayprovider',
    '__relay_internal__pv__xclientsfeaturestweetliveeventpostcontextliveeventpostcontextenabledrelayprovider',
    '__relay_internal__pv__xclientsfeaturestweetsportspostcontextenabledrelayprovider',
    '__relay_internal__pv__timelineuserbioautotranslationrelayprovider',
  ];
  const PV1 = ['__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider'];
  const PV2_USER = [
    '__relay_internal__pv__xclientsfeaturesappviewercansendmoneyrelayprovider',
    '__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider',
  ];

  // Verified Dec 2026 seed registry so cold boot renders in <300ms without waiting
  // for bundle discovery; rediscover() refreshes automatically on any 404/422.
  const SEED = {
    bearer: 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
    appVersion: '',
    ops: {
      viewerQuery: { id: 'sUuqkmiut_Gy0VhiipdyZw', kind: 'query', pvKeys: PV1 },
      HomeLatestTimelineQuery: { id: 'UkFV2kYvcrFhAeah9E2fPw', kind: 'query', pvKeys: PV14 },
      HomeTimeline: { id: 'Op3Bb4EM5pqh35yHTiqA8g', kind: 'query', pvKeys: PV14 },
      NotificationsTimeline: { id: 'x5V1Pw-bMLJT_rfl7sYFlA', kind: 'query', pvKeys: PV14 },
      SearchByRawQuery: { id: 'AZIldGWKn-iIGwOLVRtzXA', kind: 'query', pvKeys: PV14 },
      ListTimeline: { id: 'DHhyOMEhW8fUbsG9QW7liw', kind: 'query', pvKeys: PV14 },
      ListByIdQuery: { id: 'YXLtVJUGIdz7CgL5rjPsTw', kind: 'query', pvKeys: PV1 },
      listsManagementQuery: { id: 'wHjHeVFZDaqce_ynzddN4g', kind: 'query', pvKeys: PV14 },
      UserByScreenName: { id: 'gFItwaarqCVk6mXBeVywRA', kind: 'query', pvKeys: PV2_USER },
      UserTweets: { id: 'lWu-Q6J0WL1bVACZ7ukD9Q', kind: 'query', pvKeys: PV14 },
      UserRepliesTimeline: { id: 'LnAVLlY_tpsKy0twv8lliQ', kind: 'query', pvKeys: PV14 },
      BookmarkTimeline: { id: 'furak0t1bwbN5eHlsrrytA', kind: 'query', pvKeys: PV14 },
      likesQuery: { id: 'PG_OFjDQPrGcHjph0JBnPA', kind: 'query', pvKeys: PV14 },
      exploreTrendsQuery: { id: 'toVllJBD9P5Y39LToWRiJQ', kind: 'query', pvKeys: PV14 },
      TweetDetail: { id: 'aMV5g7x2zwGvrh_SXnJHgw', kind: 'query', pvKeys: PV14 },
      FavoriteTweet: { id: 'gWHQmsY1Atd_XuOoMR2v5A', kind: 'mutation', pvKeys: [] },
      likeButtonControlUnfavoriteMutation: { id: 'jd_5MSDRzKH4MJ3c4BmrqQ', kind: 'mutation', pvKeys: [] },
      CreateRetweet: { id: 'lBRHQaQKWQwF0eaGzH209w', kind: 'mutation', pvKeys: [] },
      retweetButtonUnretweetMutation: { id: 'TSIYEnua4u_yleM5nrWzFw', kind: 'mutation', pvKeys: [] },
      BookmarkAdd: { id: '9559L3Eb62SZndMSVHIeNw', kind: 'mutation', pvKeys: [] },
      BookmarkDelete: { id: 'jTTS9lZmxUq-eYwmY8pHiA', kind: 'mutation', pvKeys: [] },
      deleteTweetMutation: { id: '6DqoQrCrai4VWFRVzm9pDg', kind: 'mutation', pvKeys: [] },
    },
  };

  const TARGET_OPS = new Set(Object.keys(SEED.ops));
  const CACHE_KEY = 'bh_api_registry_v1';

  let registry = {
    bearer: SEED.bearer,
    appVersion: SEED.appVersion,
    ops: { ...SEED.ops },
  };
  let loadedCache = false;
  let discoverInFlight = null;
  let lastDiscoverAt = 0;

  const cookie = (name) => {
    const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
    return m ? decodeURIComponent(m[1]) : '';
  };
  const viewerId = () => cookie('twid').replace(/^u=/, '');

  const headers = (isJson = true) => {
    const ct0 = cookie('ct0');
    const h = {
      authorization: registry.bearer,
      'x-csrf-token': ct0,
      'x-twitter-active-user': 'yes',
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-client-language': (document.documentElement.lang || 'en').slice(0, 5),
    };
    if (isJson) h['content-type'] = 'application/json';
    return h;
  };

  async function loadCache() {
    if (loadedCache) return;
    loadedCache = true;
    try {
      const saved = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY];
      if (saved?.bearer && saved?.ops) {
        registry = {
          bearer: saved.bearer,
          appVersion: saved.appVersion || '',
          ops: { ...SEED.ops, ...saved.ops },
        };
      }
    } catch { /* storage unavailable */ }
  }

  // Extracts Relay GraphQL operation IDs & providedVariables directly from X's live bundles.
  async function rediscover(force = false) {
    if (discoverInFlight) return discoverInFlight;
    if (!force && Date.now() - lastDiscoverAt < 60_000) return registry;
    discoverInFlight = (async () => {
      try {
        lastDiscoverAt = Date.now();
        const homeHtml = await fetch('/home', { credentials: 'include' }).then((r) => r.text());
        const appVersion = homeHtml.match(/data-app-version="([^"]+)"/)?.[1] || '';
        if (!force && appVersion && appVersion === registry.appVersion) return registry;

        const entryUrl = homeHtml.match(/https:\/\/abs\.twimg\.com\/x-web\/[^"'\s<>]*entry-client-[^"'\s<>]+\.js/)?.[0];
        if (!entryUrl) return registry;
        const base = entryUrl.slice(0, entryUrl.lastIndexOf('/') + 1);
        const entryText = await fetch(entryUrl).then((r) => r.text());

        const startupName = entryText.match(/assets\/startup-[A-Za-z0-9_-]+\.js/)?.[0];
        const dynName = entryText.match(/assets\/startup-dynamic-[A-Za-z0-9_-]+\.js/)?.[0];
        const foundOps = { ...registry.ops };
        let bearer = registry.bearer;

        const rx = /params:\{id:[`"']([A-Za-z0-9_-]{18,35})[`"'],metadata:\{[^}]*\},name:[`"']([A-Za-z0-9_]+)[`"'],operationKind:[`"'](query|mutation)[`"']/g;
        const extractPvKeys = (txt, idx) => {
          const after = txt.slice(idx, idx + 4000);
          const start = after.indexOf('providedVariables:{');
          if (start < 0) return [];
          let depth = 0;
          let end = start + 'providedVariables:'.length;
          for (let i = end; i < after.length; i++) {
            const ch = after[i];
            if (ch === '{') depth++;
            else if (ch === '}' && --depth === 0) { end = i + 1; break; }
          }
          return [...after.slice(start, end).matchAll(/(__relay_internal__pv__[a-zA-Z0-9_]+)/g)].map((k) => k[1]);
        };
        const scanText = (txt) => {
          const b = txt.match(/Bearer\s+[A-Za-z0-9%_-]{40,}/);
          if (b) bearer = b[0];
          for (const m of txt.matchAll(rx)) {
            if (!TARGET_OPS.has(m[2])) continue;
            foundOps[m[2]] = { id: m[1], kind: m[3], pvKeys: extractPvKeys(txt, m.index) };
          }
        };

        const [startupText, dynText] = await Promise.all([
          startupName ? fetch(base + startupName).then((r) => r.text()).catch(() => '') : '',
          dynName ? fetch(base + dynName).then((r) => r.text()).catch(() => '') : '',
        ]);
        scanText(entryText);
        scanText(startupText);
        scanText(dynText);

        // Locate route chunks referenced by our routes in startup-dynamic + startup.
        const chunks = new Set();
        for (const m of dynText.matchAll(/j\([`"']([^`"']+)[`"']\)/g)) {
          if (/^\/(?:home|search|notifications|explore|i\/bookmarks|i\/history\/likes|i\/lists\/\$listId|\$username\/_profile\/?$|\$username\/_profile\/with_replies|\$username\/status\/\$id|\$username\/lists)/.test(m[1])) {
            const ctx = dynText.slice(Math.max(0, m.index - 450), m.index + 350);
            for (const c of ctx.matchAll(/import\([`"']\.\/([A-Za-z0-9_.-]+\.js)[`"']\)/g)) chunks.add('assets/' + c[1]);
          }
        }
        // Also scan top-level imports of entry-client and startup (mutations live in shared chunks).
        for (const txt of [entryText, startupText]) {
          for (const c of txt.matchAll(/(?:from|import\()[`"']\.\/(?:assets\/)?([A-Za-z0-9_.-]+\.js)[`"']/g)) chunks.add('assets/' + c[1]);
        }

        const visited = new Set();
        const foundFresh = new Set();
        const scanChunk = async (f, depth = 0) => {
          if (visited.has(f) || depth > 2 || foundFresh.size >= TARGET_OPS.size) return;
          visited.add(f);
          try {
            const r = await fetch(base + f);
            if (!r.ok) return;
            const txt = await r.text();
            for (const m of txt.matchAll(rx)) {
              if (!TARGET_OPS.has(m[2])) continue;
              foundOps[m[2]] = { id: m[1], kind: m[3], pvKeys: extractPvKeys(txt, m.index) };
              foundFresh.add(m[2]);
            }
            if (depth < 2) {
              const subs = [...txt.matchAll(/(?:from|import\()[`"']\.\/([A-Za-z0-9_.-]+\.js)[`"']/g)].map((x) => 'assets/' + x[1]);
              await Promise.all([...new Set(subs)].slice(0, 12).map((sf) => scanChunk(sf, depth + 1)));
            }
          } catch { /* ignore chunk fetch failure */ }
        };

        const list = [...chunks];
        for (let i = 0; i < list.length; i += 14) {
          await Promise.all(list.slice(i, i + 14).map((f) => scanChunk(f, 0)));
        }

        registry = { bearer, appVersion, ops: foundOps };
        try { await chrome.storage.local.set({ [CACHE_KEY]: registry }); } catch { /* ignore */ }
      } finally {
        discoverInFlight = null;
      }
      return registry;
    })();
    return discoverInFlight;
  }

  function withProvidedVars(op, vars) {
    const out = { ...vars };
    for (const k of op.pvKeys || []) {
      if (!(k in out)) out[k] = k.includes('isloggedin');
    }
    return out;
  }

  async function gql(opName, variables = {}, { method = 'GET', retry = true } = {}) {
    await loadCache();
    const op = registry.ops[opName];
    if (!op?.id) throw new Error(`Unknown operation ${opName}`);
    const vars = withProvidedVars(op, variables);
    const usePost = method === 'POST' || op.kind === 'mutation';
    const url = usePost
      ? `https://api.x.com/graphql/${op.id}/${opName}`
      : `https://api.x.com/graphql/${op.id}/${opName}?variables=${encodeURIComponent(JSON.stringify(vars))}`;

    const res = await fetch(url, {
      method: usePost ? 'POST' : 'GET',
      credentials: 'include',
      headers: headers(true),
      ...(usePost ? { body: JSON.stringify({ variables: vars }) } : {}),
    });

    if (res.status === 429) {
      const err = new Error('Rate limited');
      err.rateLimited = true;
      err.status = 429;
      throw err;
    }

    const json = await res.json().catch(() => null);
    const schemaErr = res.status === 404 || res.status === 422
      || json?.errors?.some((e) => e.code === 'GRAPHQL_VALIDATION_FAILED' || /query/i.test(e.message || ''));

    if (schemaErr && retry) {
      await rediscover(true);
      return gql(opName, variables, { method, retry: false });
    }
    if (!res.ok || !json || (!json.data && json.errors?.length)) {
      const err = new Error(json?.errors?.[0]?.message || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return json.data;
  }

  async function restPost(path, params) {
    await loadCache();
    const res = await fetch(`https://api.x.com${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { ...headers(false), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
    });
    if (res.status === 429) {
      const err = new Error('Rate limited');
      err.rateLimited = true;
      throw err;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json().catch(() => ({}));
  }

  // --------------------------------------------------- data normalization

  const unwrap = (node) => {
    if (!node) return null;
    if (node.__typename === 'TweetWithVisibilityResults') return node.tweet || null;
    if (node.__typename === 'TweetTombstone' || node.__typename === 'TweetUnavailable') return null;
    return node;
  };

  function normalizeUser(raw) {
    const u = raw?.result || raw;
    if (!u || u.__typename === 'UserUnavailable') return null;
    const core = u.core || u.legacy || {};
    const v = u.verification || {};
    const verifiedType = v.verified_type || u.legacy?.verified_type || null;
    const isBlue = Boolean(v.is_blue_verified ?? u.is_blue_verified);
    return {
      id: u.rest_id || '',
      name: core.name || u.legacy?.name || '',
      handle: core.screen_name || u.legacy?.screen_name || '',
      avatar: u.avatar?.image_url || u.legacy?.profile_image_url_https || '',
      banner: u.banner?.image_url || u.legacy?.profile_banner_url || '',
      bio: u.profile_bio?.description ?? u.legacy?.description ?? '',
      location: u.location?.location ?? u.legacy?.location ?? '',
      url: u.legacy?.entities?.url?.urls?.[0]?.expanded_url || u.legacy?.url || '',
      urlDisplay: u.legacy?.entities?.url?.urls?.[0]?.display_url || '',
      followers: u.relationship_counts?.followers ?? u.legacy?.followers_count ?? 0,
      followingCount: u.relationship_counts?.following ?? u.legacy?.friends_count ?? 0,
      tweetsCount: u.tweet_counts?.tweets ?? u.legacy?.statuses_count ?? 0,
      following: Boolean(u.relationship_perspectives?.following ?? u.is_following ?? u.legacy?.following),
      followedBy: Boolean(u.relationship_perspectives?.followed_by ?? u.legacy?.followed_by),
      blocking: Boolean(u.relationship_perspectives?.blocking ?? u.legacy?.blocking),
      muting: Boolean(u.relationship_perspectives?.muting ?? u.legacy?.muting),
      verifiedType, // 'Business' | 'Government' | null
      isPaidBlue: isBlue && !verifiedType,
      isProtected: Boolean(u.privacy?.protected ?? u.legacy?.protected),
      isSquare: u.profile_image_shape === 'Square',
    };
  }

  function pickMp4(variants) {
    if (!Array.isArray(variants)) return '';
    const mp4s = variants
      .filter((v) => v.content_type === 'video/mp4' && v.url)
      .sort((a, b) => (a.bitrate || 0) - (b.bitrate || 0));
    if (!mp4s.length) return '';
    // Pick ~700kbps-1.5Mbps (~480p-720p): crisp in 310px column, fraction of 1080p RAM.
    return (mp4s.find((v) => (v.bitrate || 0) >= 600_000) || mp4s[0]).url;
  }

  function normalizeMedia(raw) {
    const list = raw.media_entities2 || raw.legacy?.extended_entities?.media || raw.legacy?.entities?.media || [];
    const out = [];
    for (const m of list) {
      const url = m.media_url_https || '';
      if (!url) continue;
      const type = m.type === 'animated_gif' ? 'gif' : m.type === 'video' ? 'video' : 'photo';
      const w = m.original_info?.width || m.sizes?.large?.w || 0;
      const h = m.original_info?.height || m.sizes?.large?.h || 0;
      out.push({
        type,
        url,
        width: w,
        height: h,
        alt: m.ext_alt_text || '',
        durationMs: m.video_info?.duration_millis || 0,
        mp4Url: type !== 'photo' ? pickMp4(m.video_info?.variants) : '',
      });
    }
    return out;
  }

  function normalizeCard(card) {
    const legacy = card?.legacy;
    if (!legacy?.binding_values) return null;
    const map = new Map();
    for (const bv of legacy.binding_values) {
      const val = bv.value;
      if (!val) continue;
      map.set(bv.key, val.string_value ?? val.image_value ?? val.boolean_value ?? val.scribe_key);
    }
    const name = legacy.name || '';
    if (/^poll\dchoice/.test(name)) {
      const choices = [];
      let totalVotes = 0;
      for (let i = 1; i <= 4; i++) {
        const label = map.get(`choice${i}_label`);
        if (label === undefined) break;
        const count = Number(map.get(`choice${i}_count`) || 0);
        totalVotes += count;
        choices.push({ label, count });
      }
      return {
        kind: 'poll',
        choices,
        totalVotes,
        finished: map.get('counts_are_final') === true || map.get('counts_are_final') === 'true',
        endTime: map.get('end_datetime_utc') ? Date.parse(map.get('end_datetime_utc')) : 0,
        selected: Number(map.get('selected_choice') || 0),
      };
    }
    const title = map.get('title') || '';
    const description = map.get('description') || '';
    const domain = map.get('vanity_url') || map.get('domain') || '';
    const cardUrl = map.get('card_url') || legacy.url || '';
    const imgObj = map.get('photo_image_full_size_large') || map.get('summary_photo_image_large')
      || map.get('thumbnail_image_large') || map.get('thumbnail_image') || map.get('player_image_large');
    if (!title && !imgObj?.url) return null;
    return {
      kind: 'link',
      title,
      description,
      domain,
      url: cardUrl,
      imageUrl: imgObj?.url || '',
      large: name.includes('large_image') || name.includes('player'),
    };
  }

  function normalizeTweet(rawNode, { isPromoted = false, pinned = false, socialContext = '', isFocal = false, depth = 0 } = {}) {
    let raw = unwrap(rawNode);
    if (!raw) return null;

    let retweetedBy = null;
    const rtRaw = raw.legacy?.retweeted_status_results?.result || raw.retweeted_status_results?.result;
    if (rtRaw) {
      const rtUser = normalizeUser(raw.core?.user_results);
      if (rtUser) retweetedBy = { name: rtUser.name, handle: rtUser.handle };
      raw = unwrap(rtRaw);
      if (!raw) return null;
    }

    const author = normalizeUser(raw.core?.user_results);
    if (!author) return null;

    const details = raw.details || {};
    const legacy = raw.legacy || {};
    const counts = raw.counts || {};
    const perspective = raw.perspective || {};
    const fullText = details.full_text ?? legacy.full_text ?? '';
    const displayRange = details.display_text_range || legacy.display_text_range || null;
    const noteRes = raw.note_tweet?.note_tweet_results?.result;
    const noteText = noteRes?.text || '';
    const noteEntities = noteRes?.entity_set || null;

    const entities = {
      urls: raw.url_entities || legacy.entities?.urls || [],
      mentions: raw.mention_entities || legacy.entities?.user_mentions || [],
      hashtags: details.hashtag_entities || legacy.entities?.hashtags || [],
      cashtags: details.cashtag_entities || legacy.entities?.symbols || [],
    };
    const media = normalizeMedia(raw);
    const quoteRaw = depth < 1 ? (raw.quoted_tweet_results?.result || raw.quoted_status_result?.result) : null;
    const quote = quoteRaw ? normalizeTweet(quoteRaw, { depth: depth + 1 }) : null;
    const card = !media.length ? normalizeCard(raw.card) : null;
    const articleRes = raw.article?.article_results?.result;
    const article = articleRes ? {
      title: articleRes.title || '',
      previewText: articleRes.preview_text || '',
      coverUrl: articleRes.cover_media?.media_info?.original_img_url || '',
    } : null;

    const bw = raw.birdwatch_pivot;
    const birdwatch = bw?.subtitle?.text ? {
      title: bw.shorttitle || bw.title || 'Readers added context',
      text: bw.subtitle.text,
      url: bw.destination_url || '',
    } : null;

    const createdAt = details.created_at_ms
      ? Number(details.created_at_ms)
      : (legacy.created_at ? Date.parse(legacy.created_at) : 0);

    const id = raw.rest_id || legacy.id_str || '';
    const searchParts = [
      author.name, author.handle, noteText || fullText,
      quote?.author?.name, quote?.author?.handle, quote?.text,
      card?.title, card?.description,
    ].filter(Boolean);

    return {
      kind: 'tweet',
      id,
      path: `/${author.handle}/status/${id}`,
      isPromoted,
      pinned,
      retweetedBy,
      socialContext,
      isFocal,
      author,
      createdAt,
      text: fullText,
      displayRange,
      noteText: noteText && noteText.length > fullText.length ? noteText : '',
      noteEntities,
      entities,
      media,
      quote,
      card,
      article,
      birdwatch,
      inReplyTo: legacy.in_reply_to_screen_name || '',
      sensitive: Boolean(legacy.possibly_sensitive),
      counts: {
        reply: Number(counts.reply_count ?? legacy.reply_count ?? 0),
        retweet: Number(counts.retweet_count ?? legacy.retweet_count ?? 0),
        like: Number(counts.favorite_count ?? legacy.favorite_count ?? 0),
        quote: Number(counts.quote_count ?? legacy.quote_count ?? 0),
        bookmark: Number(counts.bookmark_count ?? legacy.bookmark_count ?? 0),
        views: Number(raw.views?.count || 0),
      },
      perspective: {
        favorited: Boolean(perspective.favorited ?? legacy.favorited),
        retweeted: Boolean(perspective.retweeted ?? legacy.retweeted),
        bookmarked: Boolean(perspective.bookmarked ?? legacy.bookmarked),
      },
      hasMedia: media.length > 0 || Boolean(quote?.media?.length),
      _searchText: searchParts.join(' ').toLowerCase(),
    };
  }

  function normalizeNotification(ic, entryId) {
    const tpl = ic.template || {};
    const fromUsers = (tpl.from_users || []).map((u) => normalizeUser(u.id_results || u)).filter(Boolean);
    const targetTweets = (tpl.target_objects || [])
      .map((o) => normalizeTweet(o.tweet_results?.result || o.tweet_results))
      .filter(Boolean);
    const rawUrl = ic.url?.url || '';
    let path = null;
    if (targetTweets[0]) path = targetTweets[0].path;
    else if (rawUrl.startsWith('http')) path = BH.internalPath(rawUrl);
    else if (rawUrl.startsWith('/') && !rawUrl.startsWith('/2/')) path = rawUrl;
    else if (fromUsers[0]) path = `/${fromUsers[0].handle}`;

    return {
      kind: 'notification',
      id: entryId || `notif-${ic.timestamp_ms || Math.random()}`,
      icon: ic.icon || 'bell_icon',
      message: ic.rich_message?.text || '',
      additionalText: tpl.additional_context?.text || '',
      socialContext: ic.social_context?.text || '',
      fromUsers,
      targetTweet: targetTweets[0] || null,
      timestamp: ic.timestamp_ms ? Date.parse(ic.timestamp_ms) || Number(ic.timestamp_ms) : 0,
      path,
      externalUrl: !path && rawUrl.startsWith('http') ? rawUrl : '',
    };
  }

  function parseTrendQuery(urlObj, fallbackName) {
    const raw = urlObj?.url || '';
    if (raw.startsWith('twitter://search')) {
      try {
        const q = new URL(raw.replace('twitter://', 'https://x.com/')).searchParams.get('query');
        if (q) return `/search?q=${encodeURIComponent(q)}&src=trend_click`;
      } catch { /* fallback */ }
    }
    const internal = BH.internalPath(raw);
    if (internal) return internal;
    return fallbackName ? `/search?q=${encodeURIComponent(fallbackName)}&src=trend_click` : null;
  }

  function normalizeTrend(ic, entryId) {
    const promo = ic.promotedMetadata || ic.promoted_metadata;
    const isPromoted = Boolean(promo || /^promoted/i.test(entryId || ''));
    if (ic.__typename === 'TimelineEventSummary') {
      return {
        kind: 'trend',
        id: entryId,
        isPromoted,
        name: ic.title || '',
        domain: promo?.promoted_trend_description || ic.category || 'Event',
        meta: '',
        thumbnail: ic.media?.media_entity?.tweet_results?.result?.media_entities2?.[0]?.media_url_https || '',
        path: parseTrendQuery(ic.url, ic.title),
      };
    }
    return {
      kind: 'trend',
      id: entryId,
      isPromoted,
      name: ic.name || '',
      domain: ic.trend_metadata?.domain_context || ic.social_context?.text || '',
      meta: ic.trend_metadata?.meta_description || '',
      thumbnail: ic.thumbnail_image?.original_img_url || '',
      path: parseTrendQuery(ic.url, ic.name),
    };
  }

  function findTimeline(obj) {
    if (!obj || typeof obj !== 'object') return null;
    if (Array.isArray(obj.instructions)) return obj;
    for (const v of Object.values(obj)) {
      const hit = findTimeline(v);
      if (hit) return hit;
    }
    return null;
  }

  function parseTimeline(data, { focalTweetId = '' } = {}) {
    const timeline = findTimeline(data);
    const items = [];
    let topCursor = '';
    let bottomCursor = '';
    if (!timeline) return { items, topCursor, bottomCursor };

    const pushItemContent = (ic, entryId, extra = {}) => {
      if (!ic) return;
      const t = ic.__typename;
      if (t === 'TimelineTweet' || ic.tweet_results) {
        const promo = ic.promotedMetadata || ic.promoted_metadata;
        const isPromoted = Boolean(promo || entryId?.startsWith('promoted-'));
        const scObj = ic.socialContext || ic.social_context;
        const sc = scObj?.text || '';
        const tw = normalizeTweet(ic.tweet_results?.result || ic.tweet_results, {
          isPromoted,
          pinned: extra.pinned || scObj?.contextType === 'Pin' || scObj?.context_type === 'Pin',
          socialContext: sc,
          isFocal: Boolean(focalTweetId && (ic.tweet_results?.result?.rest_id === focalTweetId || ic.tweet_results?.result?.tweet?.rest_id === focalTweetId)),
        });
        if (tw) {
          tw.entryId = entryId || '';
          if (extra.threadLink) tw.threadLink = extra.threadLink;
          items.push(tw);
        }
      } else if (t === 'TimelineNotification') {
        items.push(normalizeNotification(ic, entryId));
      } else if (t === 'TimelineTrend' || t === 'TimelineEventSummary') {
        items.push(normalizeTrend(ic, entryId));
      } else if (t === 'TimelineTimelineCursor') {
        if (ic.cursor_type === 'Top' || ic.cursorType === 'Top') topCursor = ic.value;
        else if (ic.cursor_type === 'Bottom' || ic.cursorType === 'Bottom') bottomCursor = ic.value;
      }
    };

    for (const inst of timeline.instructions) {
      if (inst.__typename === 'TimelinePinEntry' && inst.entry?.content?.itemContent) {
        pushItemContent(inst.entry.content.itemContent, inst.entry.entry_id || inst.entry.entryId, { pinned: true });
        continue;
      }
      if (inst.__typename === 'TimelineAddToModule' && Array.isArray(inst.moduleItems)) {
        const modId = inst.moduleEntryId || inst.module_entry_id || '';
        const isThread = /conversation|thread/i.test(modId);
        const valid = inst.moduleItems.filter((it) => it.item?.itemContent?.__typename !== 'TimelineTimelineCursor');
        valid.forEach((it, idx) => {
          const link = isThread && valid.length > 1
            ? (idx === 0 ? 'below' : idx === valid.length - 1 ? 'above' : 'both')
            : null;
          pushItemContent(it.item?.itemContent, it.entry_id || it.entryId || `${modId}-${idx}`, { threadLink: link });
        });
        continue;
      }
      const entries = inst.entries || (inst.entry ? [inst.entry] : []);
      for (const entry of entries) {
        const c = entry.content;
        const eid = entry.entry_id || entry.entryId || '';
        if (!c) continue;
        if (c.__typename === 'TimelineTimelineCursor') {
          if (c.cursor_type === 'Top' || c.cursorType === 'Top') topCursor = c.value;
          else if (c.cursor_type === 'Bottom' || c.cursorType === 'Bottom') bottomCursor = c.value;
          continue;
        }
        if (c.__typename === 'TimelineTimelineItem') {
          pushItemContent(c.itemContent, eid);
          continue;
        }
        if (c.__typename === 'TimelineTimelineModule' && Array.isArray(c.items)) {
          // Skip "Who to follow" / suggested user modules inside timelines.
          if (/who-to-follow|who_to_follow|suggest_who_to_follow|list-to-follow/i.test(eid)) continue;
          const isThread = /conversation|thread/i.test(eid) || c.display_type === 'VerticalConversation' || c.displayType === 'VerticalConversation';
          if (c.header?.text && !isThread) {
            items.push({ kind: 'heading', id: `hdr-${eid}`, text: c.header.text });
          }
          const valid = c.items.filter((it) => it.item?.itemContent?.__typename !== 'TimelineTimelineCursor');
          valid.forEach((it, idx) => {
            const link = isThread && valid.length > 1
              ? (idx === 0 ? 'below' : idx === valid.length - 1 ? 'above' : 'both')
              : null;
            pushItemContent(it.item?.itemContent, it.entry_id || it.entryId || `${eid}-${idx}`, { threadLink: link });
          });
        }
      }
    }
    return { items, topCursor, bottomCursor };
  }

  // ------------------------------------------------------- public queries

  async function fetchViewer() {
    const data = await gql('viewerQuery', {});
    return normalizeUser(data?.viewer?.user_results);
  }

  async function fetchColumn(type, opts = {}, cursor = '') {
    const baseVars = { count: 25, ...(cursor ? { cursor } : {}) };
    if (type === 'home') {
      if ((opts.timeline || 'following') === 'for-you') {
        const data = await gql('HomeTimeline', { ...baseVars, seenTweetIds: [] }, { method: 'POST' });
        return parseTimeline(data);
      }
      const data = await gql('HomeLatestTimelineQuery', {
        ...baseVars,
        enableRanking: opts.order === 'popular',
        seenTweetIds: [],
      }, { method: 'POST' });
      return parseTimeline(data);
    }
    if (type === 'notifications') {
      const data = await gql('NotificationsTimeline', { ...baseVars, timelineType: 'All' });
      return parseTimeline(data);
    }
    if (type === 'mentions') {
      const data = await gql('NotificationsTimeline', { ...baseVars, timelineType: 'Mentions' });
      return parseTimeline(data);
    }
    if (type === 'search') {
      const data = await gql('SearchByRawQuery', {
        ...baseVars,
        rawQuery: opts.query,
        product: opts.top ? 'Top' : 'Latest',
        querySource: 'typed_query',
        withMediaGridTweet: false,
      });
      return parseTimeline(data);
    }
    if (type === 'list') {
      const data = await gql('ListTimeline', { ...baseVars, listId: String(opts.listId) });
      return parseTimeline(data);
    }
    if (type === 'user') {
      const op = opts.replies ? 'UserRepliesTimeline' : 'UserTweets';
      const data = await gql(op, { ...baseVars, screenName: opts.handle });
      return parseTimeline(data);
    }
    if (type === 'bookmarks') {
      const data = await gql('BookmarkTimeline', baseVars);
      return parseTimeline(data);
    }
    if (type === 'likes') {
      const uid = viewerId();
      if (!uid) throw new Error('Not signed in');
      const data = await gql('likesQuery', { ...baseVars, userId: uid });
      return parseTimeline(data);
    }
    if (type === 'trending') {
      const data = await gql('exploreTrendsQuery', { ...baseVars, count: 30 });
      return parseTimeline(data);
    }
    throw new Error(`Unsupported native column type: ${type}`);
  }

  async function fetchUserProfile(screenName) {
    const data = await gql('UserByScreenName', { screenName, withIdentity: true });
    return normalizeUser(data?.user_result_by_screen_name);
  }

  async function fetchListInfo(listId) {
    const data = await gql('ListByIdQuery', { listId: String(listId) });
    const l = data?.list_by_rest_id_v2 || data?.list;
    if (!l) return null;
    return { id: l.rest_id || String(listId), name: l.name || '', description: l.description || '' };
  }

  async function fetchTweetDetail(tweetId, cursor = '') {
    const data = await gql('TweetDetail', {
      focalTweetId: String(tweetId),
      withFocalTweet: true,
      withRuxInjections: false,
      rankingMode: 'Relevance',
      includePromotedContent: false,
      withCommunity: true,
      withQuickPromoteEligibilityTweetFields: false,
      withBirdwatchNotes: true,
      withVoice: true,
      ...(cursor ? { cursor } : {}),
    });
    return parseTimeline(data, { focalTweetId: String(tweetId) });
  }

  async function fetchMyLists() {
    const data = await gql('listsManagementQuery', { count: 100 });
    const timeline = findTimeline(data);
    const lists = [];
    const seen = new Set();
    if (!timeline) return lists;
    for (const inst of timeline.instructions) {
      for (const entry of inst.entries || []) {
        const eid = entry.entry_id || entry.entryId || '';
        // Only owned/pinned/subscribed lists; skip X's "Discover new Lists" suggestions.
        if (/list-to-follow|discover|suggested/i.test(eid)) continue;
        const mod = entry.content;
        const rows = mod?.__typename === 'TimelineTimelineModule' ? (mod.items || []) : [{ item: mod }];
        for (const row of rows) {
          const l = row.item?.itemContent?.list;
          if (!l?.rest_id || seen.has(l.rest_id)) continue;
          seen.add(l.rest_id);
          const owner = normalizeUser(l.owner_results);
          lists.push({
            listId: l.rest_id,
            name: l.name || 'List',
            members: l.members_context || '',
            isPrivate: l.accessibility === 'Private',
            ownerHandle: owner?.handle || '',
            banner: l.default_banner_media?.media_info?.original_img_url || l.custom_banner_media?.media_info?.original_img_url || '',
          });
        }
      }
    }
    return lists;
  }

  // ----------------------------------------------------------- mutations

  const like = (tweetId, on) => gql(
    on ? 'FavoriteTweet' : 'likeButtonControlUnfavoriteMutation',
    { tweetId: String(tweetId) },
    { method: 'POST' },
  );
  const retweet = (tweetId, on) => gql(
    on ? 'CreateRetweet' : 'retweetButtonUnretweetMutation',
    { tweetId: String(tweetId) },
    { method: 'POST' },
  );
  const bookmark = (tweetId, on) => gql(
    on ? 'BookmarkAdd' : 'BookmarkDelete',
    { tweetId: String(tweetId) },
    { method: 'POST' },
  );
  const deleteTweet = (tweetId) => gql('deleteTweetMutation', { tweetId: String(tweetId) }, { method: 'POST' });
  const follow = (userId, on) => restPost(on ? '/1.1/friendships/create.json' : '/1.1/friendships/destroy.json', { user_id: String(userId) });
  const muteUser = (userId, on) => restPost(on ? '/1.1/mutes/users/create.json' : '/1.1/mutes/users/destroy.json', { user_id: String(userId) });
  const blockUser = (userId) => restPost('/1.1/blocks/create.json', { user_id: String(userId) });

  BH.NATIVE_TYPES = new Set(['home', 'user', 'notifications', 'search', 'list', 'mentions', 'trending', 'likes', 'bookmarks']);

  BH.api = {
    loadCache,
    rediscover,
    fetchViewer,
    fetchColumn,
    fetchUserProfile,
    fetchListInfo,
    fetchTweetDetail,
    fetchMyLists,
    like,
    retweet,
    bookmark,
    deleteTweet,
    follow,
    muteUser,
    blockUser,
    viewerId,
  };
})();
