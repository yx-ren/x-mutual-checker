// 运行在页面主环境（MAIN world）：
// 1. 快速模式：直接调用 X 网页版的 Following / Followers 接口翻页读取
//    接口编号从页面请求或 X 自己的代码里查找
// 2. 兜底模式：在对应列表页自动滚动，读取 X 自己加载的数据
// 3. 执行已确认的回关和取关
(() => {
  if (window.__xFollowListInjected) return;
  window.__xFollowListInjected = true;

  const SRC_IN = 'x-follow-list-content';
  const SRC_OUT = 'x-follow-list-page';
  // X 网页版公开的 Bearer（所有登录用户通用）；优先使用从页面请求里捕获到的
  const FALLBACK_BEARER =
    'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
  const FALLBACK_QID = 'ath0FIohYC_c3Hj3SsxoCg'; // 2026-10 时的 Following 接口编号，找不到新的时才用
  const LIST_RE = /\/graphql\/([\w-]+)\/(Following|Followers)(?:\?|$)/;
  const operations = Object.fromEntries(['Following', 'Followers'].map((name) => [name, {
    name, pageTpl: null, lists: new Map(), rateLimitedUntil: 0,
  }]));

  let bearer = null;
  let scanning = false;
  let stopFlag = false;
  let scanController;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 扫描里用的等待：点“停止”后 0.1 秒内就能退出
  async function nap(ms) {
    const end = Date.now() + ms;
    while (!stopFlag && Date.now() < end) await sleep(Math.min(100, end - Date.now()));
  }
  const post = (type, data = {}) => window.postMessage({ source: SRC_OUT, type, ...data }, location.origin);
  const getCookie = (k) => (document.cookie.match(new RegExp('(?:^|;\\s*)' + k + '=([^;]+)')) || [])[1];
  const activeViewer = () => getCookie('twid')?.match(/^"?u(?:%3D|=)(\d+)/i)?.[1] ?? null;
  const ACCOUNT_CHANGED = new Error('账号已切换');
  const SCAN_PAGE_CHANGED = new Error('已离开关注者页');
  function checkScanViewer(viewerId) {
    if (activeViewer() !== viewerId) throw ACCOUNT_CHANGED;
  }

  // ---------- 捕获 X 自己的请求（只读，不改） ----------
  function readAuth(h) {
    if (!h) return;
    let v;
    if (h instanceof Headers) v = h.get('authorization');
    else if (Array.isArray(h)) v = (h.find(([k]) => String(k).toLowerCase() === 'authorization') || [])[1];
    else for (const k in h) if (k.toLowerCase() === 'authorization') v = h[k];
    if (v && /^Bearer /i.test(v)) bearer = v;
  }

  const origFetch = window.fetch;
  window.fetch = async function (input, init) {
    let url = '';
    try {
      url = typeof input === 'string' ? input : (input && input.url) || String(input);
      readAuth(init && init.headers);
      if (input instanceof Request) readAuth(input.headers);
    } catch {}
    const res = await origFetch.apply(this, arguments);
    try {
      const operation = operations[url.match(LIST_RE)?.[2]];
      if (operation) {
        operation.pageTpl = url;
        if (res.status === 429) markRateLimited(operation, res.headers.get('x-rate-limit-reset'));
        else res.clone().json().then((d) => handlePage(operation, url, d)).catch(() => {});
      }
    } catch {}
    return res;
  };

  const XO = XMLHttpRequest.prototype.open;
  const XH = XMLHttpRequest.prototype.setRequestHeader;
  const XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) {
    this.__xFollowListUrl = String(u);
    return XO.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (String(k).toLowerCase() === 'authorization' && /^Bearer /i.test(v)) bearer = v;
    return XH.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const url = this.__xFollowListUrl;
    const operation = operations[url?.match(LIST_RE)?.[2]];
    if (operation) {
      operation.pageTpl = url;
      this.addEventListener('load', () => {
        try {
          if (this.status === 429) return markRateLimited(operation, this.getResponseHeader('x-rate-limit-reset'));
          const d = this.responseType === 'json' ? this.response : JSON.parse(this.responseText);
          if (d) handlePage(operation, url, d);
        } catch {}
      });
    }
    return XS.apply(this, arguments);
  };

  function markRateLimited(operation, reset) {
    const t = Number(reset) * 1000;
    operation.rateLimitedUntil = t > Date.now() ? Math.min(t, Date.now() + 15 * 60e3) : Date.now() + 60e3;
  }

  // ---------- 解析 ----------
  function varsOf(url) {
    try {
      return JSON.parse(new URL(url, location.origin).searchParams.get('variables') || '{}');
    } catch {
      return {};
    }
  }

  function collectUsers(o, out) {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) {
      for (const x of o) collectUsers(x, out);
      return;
    }
    if (o.user_results && o.user_results.result) out.push(o.user_results.result);
    for (const k in o) collectUsers(o[k], out);
  }

  function bottomCursor(o) {
    if (!o || typeof o !== 'object') return null;
    if (Array.isArray(o)) {
      for (const x of o) {
        const c = bottomCursor(x);
        if (c) return c;
      }
      return null;
    }
    if (o.cursorType === 'Bottom' && o.value) return o.value;
    for (const k in o) {
      const c = bottomCursor(o[k]);
      if (c) return c;
    }
    return null;
  }

  function norm(r) {
    if (r && r.__typename === 'UserWithVisibilityResults' && r.user) r = r.user;
    if (!r || !r.rest_id) return null;
    const L = r.legacy || {};
    const C = r.core || {};
    const RP = r.relationship_perspectives || {};
    const RC = r.relationship_counts || {};
    let fb = RP.followed_by !== undefined ? RP.followed_by : L.followed_by;
    const following = RP.following ?? L.following;
    // 老版本数据结构里，X 只在“对方关注了你”时才返回 followed_by
    if (fb === undefined && (r.legacy || r.relationship_perspectives)) fb = false;
    const followers = typeof RC.followers === 'number' ? RC.followers : typeof L.followers_count === 'number' ? L.followers_count : null;
    return {
      id: String(r.rest_id),
      screen_name: C.screen_name || L.screen_name || '',
      name: C.name || L.name || '',
      avatar: (r.avatar && r.avatar.image_url) || L.profile_image_url_https || '',
      blue: !!r.is_blue_verified,
      verifiedType: (r.verification && r.verification.verified_type) || L.verified_type || '',
      followers,
      followedBy: fb === undefined || fb === null ? null : !!fb,
      following: typeof following === 'boolean' ? following : null,
      followRequestSent: RP.follow_request_sent ?? L.follow_request_sent,
      // 账号状态：X 给受限账号打的标记（主页会显示「此账号暂时受限」），以及对方当前关注了多少人
      interstitial: (r.profile_metadata && r.profile_metadata.profile_interstitial_type) || '',
      followingCount: typeof RC.following === 'number' ? RC.following : null,
      // 个人简介：悬停卡片里显示，截短一点省存储
      bio: String((r.profile_bio && r.profile_bio.description) || L.description || '').slice(0, 200),
    };
  }

  function setScannedUser(map, user, changes) {
    const wasNonFollowback = map.get(user.id)?.followedBy === false;
    const isNonFollowback = user.followedBy === false;
    map.set(user.id, user);
    if (changes && wasNonFollowback !== isNonFollowback) changes.set(user.id, isNonFollowback);
  }

  function addUsers(map, owner, data, changes) {
    const raw = [];
    collectUsers(data, raw);
    let added = 0;
    let invalid = 0;
    for (const r of raw) {
      const u = norm(r);
      if (!u) {
        invalid++;
        continue;
      }
      if (u.id === owner) continue;
      const prev = map.get(u.id);
      if (!prev) added++;
      setScannedUser(map, prev ? { ...prev, ...u, followedBy: prev.followedBy || u.followedBy } : u, changes);
    }
    return { raw: raw.length, added, invalid };
  }

  function followersPage(data) {
    const result = data?.data?.user?.result;
    const timeline = result?.timeline_v2 ?? result?.timeline;
    const instructions = (timeline?.timeline ?? timeline)?.instructions;
    if (!Array.isArray(instructions) || data.errors?.length) return null;
    const entries = instructions.flatMap((instruction) => [
      ...(instruction.entries || (instruction.entry ? [instruction.entry] : [])),
      ...(instruction.moduleItems || []),
    ]);
    const terminated = instructions.some((instruction) => instruction.type === 'TimelineTerminateTimeline' && instruction.direction === 'Bottom');
    const cursor = bottomCursor(entries);
    const items = [];
    for (const entry of entries) {
      const candidates = entry.content?.items ?? [entry];
      for (const candidate of candidates) {
        const item = (candidate.item ?? candidate.content)?.itemContent ?? candidate.itemContent;
        if (item?.user_results || /(?:^|-)user-/.test(candidate.entryId || '') || item?.itemType === 'TimelineUser')
          items.push(item);
      }
    }
    if (!items.length && !cursor && !terminated) return null;
    return { items, expected: items.length, cursor, terminated };
  }

  function nativeList(operation, owner) {
    if (!operation.lists.has(owner)) {
      operation.lists.set(owner, { users: new Map(), empty: false, seq: 0, generation: 0, started: false, complete: false, cursor: null });
    }
    return operation.lists.get(owner);
  }

  // X 页面自己加载的数据（兜底模式用）
  function handlePage(operation, url, data) {
    const vars = varsOf(url);
    if (!vars.userId) return;
    const owner = String(vars.userId);
    const list = nativeList(operation, owner);
    if (operation.name === 'Followers') {
      const page = followersPage(data);
      if (!page) return;
      if (!vars.cursor) {
        list.users.clear();
        list.generation++;
        list.started = true;
      } else if (vars.cursor !== list.cursor) {
        list.started = false;
      }
      const { raw, invalid } = addUsers(list.users, owner, page.items);
      if (invalid || raw < page.expected) list.started = false;
      list.complete = list.started && (page.terminated || !page.cursor || (!raw && page.cursor === vars.cursor));
      list.cursor = page.cursor;
    } else {
      const { raw } = addUsers(list.users, owner, data);
      list.empty = raw === 0;
    }
    list.seq++;
  }

  // ---------- 找接口编号：X 的代码里写着 queryId:"xxx",operationName:"Following" ----------
  async function discoverQid(op, signal) {
    const queryId = `["']?queryId["']?\\s*:\\s*["']([\\w-]+)["']`;
    const operationName = `["']?operationName["']?\\s*:\\s*["']${op}["']`;
    const qidPattern = new RegExp(`(?:^|[{,])\\s*(?:${queryId}\\s*,\\s*${operationName}|${operationName}\\s*,\\s*${queryId})`);
    const srcs = [...document.scripts].map((s) => s.src).filter((s) => /client-web/.test(s));
    for (const src of srcs) {
      if (signal?.aborted) break;
      try {
        const t = await (await origFetch(src, { signal })).text();
        const m = t.match(qidPattern);
        if (m) return m[1] || m[2];
      } catch {}
    }
    return null;
  }

  async function getQid(operation, fresh, signal) {
    const key = 'x_follow_list_qid_' + operation.name.toLowerCase();
    if (!fresh) {
      if (operation.pageTpl) return operation.pageTpl.match(LIST_RE)[1];
      try {
        const c = localStorage.getItem(key);
        if (c) return c;
      } catch {}
    }
    const q = await discoverQid(operation.name, signal);
    if (q)
      try {
        localStorage.setItem(key, q);
      } catch {}
    return q || (operation.name === 'Following' ? FALLBACK_QID : null);
  }

  function apiHeaders() {
    return {
      authorization: bearer || FALLBACK_BEARER,
      'x-csrf-token': getCookie('ct0') || '',
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-active-user': 'yes',
      'x-twitter-client-language': document.documentElement.lang || 'en',
    };
  }

  // ---------- 快速模式 ----------
  async function fastScan(operation, viewerId, map, progress, signal, expectFollowerUsers) {
    let qid = await getQid(operation, false, signal);
    if (!qid) return { ok: false, err: '找不到 ' + operation.name + ' 接口' };
    let rediscovered = false;
    let features = {};
    const template = operation.pageTpl;
    const templateParams = template ? new URL(template, location.origin).searchParams : new URLSearchParams();
    if (template) {
      try {
        features = JSON.parse(templateParams.get('features') || '{}') || {};
      } catch {}
    }
    const vars = { ...varsOf(template || ''), userId: viewerId, count: 100, includePromotedContent: false };
    const followers = operation.name === 'Followers';
    const visitedCursors = new Set();
    let invalidFollowers = false;
    let cursor = null;
    let errors = 0;
    while (!stopFlag) {
      checkScanViewer(viewerId);
      if (Date.now() < operation.rateLimitedUntil) {
        const s = Math.ceil((operation.rateLimitedUntil - Date.now()) / 1000);
        progress(`被 X 限流，${s} 秒后自动继续…`);
        await nap(2000);
        continue;
      }
      if (cursor) vars.cursor = cursor;
      else delete vars.cursor;
      templateParams.set('variables', JSON.stringify(vars));
      templateParams.set('features', JSON.stringify(features));
      const url = `${location.origin}/i/api/graphql/${qid}/${operation.name}?${templateParams}`;
      let res;
      let data = null;
      const ac = new AbortController();
      const abort = () => ac.abort();
      signal.addEventListener('abort', abort, { once: true });
      const timeout = setTimeout(abort, 20000);
      try {
        res = await origFetch(url, { credentials: 'include', headers: apiHeaders(), signal: ac.signal });
        if (res.status !== 429) data = await res.json();
      } catch {
        if (ac.signal.aborted) res = null;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener('abort', abort);
      }
      checkScanViewer(viewerId);
      if (stopFlag) break;
      if (!res) {
        if (++errors >= 3) return { ok: false, err: '网络请求失败' };
        await nap(1500);
        continue;
      }
      if (res.status === 429) {
        markRateLimited(operation, res.headers.get('x-rate-limit-reset'));
        continue;
      }
      if (!res.ok || !data || !data.data) {
        const msg = (data && data.errors && data.errors[0] && data.errors[0].message) || '';
        // 接口编号过期（X 更新了）：重新找一次
        if ((res.status === 404 || res.status === 400) && !rediscovered) {
          rediscovered = true;
          const freshQid = await getQid(operation, true, signal);
          if (freshQid) {
            qid = freshQid;
            continue;
          }
        }
        // 缺少参数：按 X 的提示补上再试
        const miss = msg.match(/cannot be null:\s*(.+)$/);
        if (miss && errors < 3) {
          errors++;
          miss[1].split(',').forEach((k) => k.trim() && (features[k.trim()] = true));
          continue;
        }
        return { ok: false, err: 'HTTP ' + res.status + (msg ? ' ' + msg.slice(0, 60) : '') };
      }
      errors = 0;
      const page = followers ? followersPage(data) : null;
      if (followers && !page) return { ok: false, err: '无法读取关注者列表' };
      const changes = followers ? null : new Map();
      const { raw, added, invalid } = addUsers(map, viewerId, page ? page.items : data, changes);
      progress('快速读取中…', changes);
      const next = page ? page.cursor : bottomCursor(data);
      if (page) {
        invalidFollowers ||= invalid > 0 || raw < page.expected;
        if (page.terminated || !next || (!raw && next === cursor)) {
          if (invalidFollowers) return { ok: false, err: '有关注者资料无法读取' };
          if (expectFollowerUsers && !map.size) return { ok: false, err: '接口返回空名单，但 X 页面有关注者' };
          return { ok: true, end: true };
        }
        if (next === cursor || visitedCursors.has(next)) return { ok: false, err: '关注者分页停在重复位置' };
        visitedCursors.add(cursor);
      } else if (!raw || !next || next === cursor || !added) {
        return { ok: true, end: true };
      }
      // 不在两页之间加定时等待：标签页在后台时 Chrome 会把定时器拖慢到几十秒一次。
      // 每页请求本身约 0.4 秒，2000 多个关注约 50 次请求，远低于 X 每 15 分钟 500 次的限制
      cursor = next;
    }
    return { ok: true, end: false };
  }

  // ---------- 兜底模式：在对应的列表页自动滚动 ----------
  function renderedFollowerRows() {
    return document.querySelectorAll('main ul li[data-index]:has(a[aria-hidden="true"][href][tabindex="-1"])');
  }

  function renderedFollowerName(row, profileLink, handle) {
    const labels = [...row.querySelectorAll('a[href]')]
      .filter((link) => link.href === profileLink.href && link.getAttribute('aria-hidden') !== 'true')
      .map((link) => link.textContent.trim())
      .filter(Boolean);
    const name = labels[0];
    if (name && (labels.length > 1 || name.toLowerCase() !== '@' + handle.toLowerCase())) return name;
    return handle;
  }

  function readRenderedFollowers(map, byHandle) {
    for (const row of renderedFollowerRows()) {
      const link = row.querySelector('a[aria-hidden="true"][href][tabindex="-1"]');
      const handle = link?.getAttribute('href')?.match(/^\/([a-z0-9_]{1,15})\/?$/i)?.[1];
      if (!handle) continue;
      const key = handle.toLowerCase();
      if (byHandle.has(key)) continue;
      const button = row.querySelector('button[aria-label]');
      const action = button?.getAttribute('aria-label')?.trim() || '';
      const buttonText = button?.textContent.trim() || '';
      const requested = /^(?:Cancel (?:the )?follow request\b|取消[对對]\s*@[a-z0-9_]+\s*的(?:关注请求|關注請求))/i.test(action) ||
        /^(?:Requested|已请求|已請求)$/i.test(buttonText);
      const following = /^(?:Unfollow|取消关注|取消關注)\s+@/i.test(action) || /^(?:Following|正在关注|正在關注)$/i.test(buttonText) ? true
        : /^(?:Follow(?: back)?|关注|關注|回关|回關)\s+@/i.test(action) || /^(?:Follow(?: back)?|关注|關注|回关|回關)$/i.test(buttonText) ? false : null;
      const user = {
        id: 'handle:' + key,
        screen_name: handle,
        name: renderedFollowerName(row, link, handle),
        avatar: row.querySelector('img[src*="profile_images"]')?.src || '',
        followers: null,
        blue: !!row.querySelector('[aria-label="Verified account" i], [aria-label="认证账号"], [aria-label="認證帳號"]'),
        followedBy: true,
        following: requested ? false : following,
        followRequestSent: requested || (following === null ? undefined : false),
      };
      map.set(user.id, user);
      byHandle.add(key);
    }
  }

  async function scrollRenderedFollowers(map, progress, checkContext) {
    const list = renderedFollowerRows()[0]?.closest('ul');
    let scroller = document.scrollingElement || document.documentElement;
    for (let ancestor = list?.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
      if (ancestor.scrollHeight > ancestor.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(ancestor).overflowY)) {
        scroller = ancestor;
        break;
      }
    }
    const seenHandles = new Set([...map.values()].map((u) => u.screen_name.toLowerCase()));
    scroller.scrollTo({ top: 0, behavior: 'instant' });
    await nap(300);
    let idle = 0;
    while (!stopFlag && idle < 4) {
      checkContext();
      const previousCount = map.size;
      readRenderedFollowers(map, seenHandles);
      progress('正在读取 X 页面上的关注者…');
      const previousTop = scroller.scrollTop;
      const bottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
      if (!bottom) scroller.scrollBy({ top: Math.max(100, Math.floor(scroller.clientHeight * 0.65)), behavior: 'instant' });
      await nap(bottom ? 650 : 180);
      idle = previousTop === scroller.scrollTop && map.size === previousCount ? idle + 1 : 0;
    }
    // 网页虚拟列表没有结束游标，保留未读到的历史账号。
    return { endReached: false, rendered: true };
  }

  async function scrollScan(operation, viewerId, map, progress, checkContext) {
    const followers = operation.name === 'Followers';
    const list = nativeList(operation, viewerId);
    const fastIds = new Set(map.keys());
    list.empty = false;
    let last = -1;
    let idle = 0;
    let lastMergedSeq = -1;
    let lastGeneration = list.generation;
    function mergeScrollResults() {
      const changes = followers ? null : new Map();
      if (list.seq === lastMergedSeq) return changes;
      if (lastGeneration !== list.generation) {
        for (const id of map.keys()) if (!fastIds.has(id)) map.delete(id);
        lastGeneration = list.generation;
      }
      for (const [id, u] of list.users) {
        if (!fastIds.has(id)) setScannedUser(map, u, changes);
      }
      lastMergedSeq = list.seq;
      return changes;
    }
    while (!stopFlag) {
      checkContext();
      if (followers && list.complete) {
        progress('滚动读取中…', mergeScrollResults());
        break;
      }
      if (followers && renderedFollowerRows().length)
        return scrollRenderedFollowers(map, progress, checkContext);
      if (Date.now() < operation.rateLimitedUntil) {
        progress('被 X 限流，稍后自动继续…', mergeScrollResults());
        await nap(2000);
        idle = 0;
        continue;
      }
      if (idle > 0 && idle % 3 === 0) {
        window.scrollBy(0, -1200);
        await nap(300);
      }
      const seq = list.seq;
      const se = document.scrollingElement || document.documentElement;
      window.scrollTo(0, se.scrollHeight);
      const end = Date.now() + 2500;
      while (!stopFlag && list.seq === seq && Date.now() < end) await sleep(100);
      await nap(200);
      const n = list.users.size;
      progress('滚动读取中…', mergeScrollResults());
      if (n !== last) {
        last = n;
        idle = 0;
      } else idle++;
      if (list.empty && idle >= 2) break;
      if (idle >= 5) break;
    }
    mergeScrollResults();
    if (followers && list.complete && !stopFlag) {
      // 完整的滚动结果来自同一轮页面请求，直接用它作为本次关注者快照。
      map.clear();
      for (const [id, user] of list.users) map.set(id, user);
    }
    return { endReached: followers ? list.complete : list.empty };
  }

  async function scan({ viewerId, reqId, allowScroll, nativeOnly, listPath, expectTotal, expectFollowerUsers, scanToken, direction }) {
    if (scanning) return post('scanDone', { reqId, error: '已在扫描中' });
    scanning = true;
    stopFlag = false;
    scanController = new AbortController();
    const operation = direction === 'followers' ? operations.Followers : operations.Following;
    const map = new Map();
    const progress = (note, changes) => post('progress', {
      scanToken, count: map.size, total: expectTotal, note,
      nonFollowbackChanges: changes ? [...changes] : [],
    });
    let mode = 'fast';
    let fastErr = null;
    let endReached = false;
    const checkContext = () => {
      checkScanViewer(viewerId);
      if (listPath && location.pathname.replace(/\/$/, '').toLowerCase() !== listPath.toLowerCase())
        throw SCAN_PAGE_CHANGED;
    };
    try {
      checkContext();
      if (allowScroll && (nativeOnly || direction === 'followers' && renderedFollowerRows().length)) {
        mode = 'scroll';
      } else {
        const r = await fastScan(operation, viewerId, map, progress, scanController.signal, expectFollowerUsers);
        checkScanViewer(viewerId);
        if (r.ok) endReached = r.end;
        else {
          fastErr = r.err;
          if (!allowScroll || stopFlag) {
            return post('scanDone', {
              reqId, needScroll: !stopFlag, fastErr, mode, endReached, users: [...map.values()], aborted: stopFlag,
            });
          }
          mode = 'scroll';
        }
      }
      if (mode === 'scroll') {
        progress('正在读取 X 的名单页面…');
        const result = await scrollScan(operation, viewerId, map, progress, checkContext);
        endReached = result.endReached;
        if (result.rendered) mode = 'rendered';
      }
      checkContext();
      post('scanDone', { reqId, users: [...map.values()], mode, fastErr, endReached: endReached && !stopFlag, aborted: stopFlag });
    } catch (err) {
      if (err === ACCOUNT_CHANGED) return post('scanDone', { reqId, accountChanged: true });
      if (err === SCAN_PAGE_CHANGED)
        return post('scanDone', { reqId, users: [...map.values()], mode, pageChanged: true, endReached: false, aborted: true });
      post('scanDone', { reqId, users: [...map.values()], mode, fastErr, endReached: false, aborted: stopFlag, error: '读取列表失败' });
    } finally {
      scanning = false;
      scanController = null;
    }
  }

  // ---------- 取关与回关 ----------
  async function requestFriendship(operation, target, signal) {
    const res = await origFetch(`${location.origin}/i/api/1.1/friendships/${operation}.json`, {
      method: 'POST',
      credentials: 'include',
      headers: { ...apiHeaders(), 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(target).toString(),
      signal,
    });
    const body = await res.json().catch(() => null);
    return { res, body };
  }

  async function unfollow(id) {
    const ct0 = getCookie('ct0');
    if (!ct0) return { ok: false, error: '未登录（缺少 ct0）' };
    try {
      const { res, body } = await requestFriendship('destroy', { user_id: id });
      if (res.ok && body && (body.id_str === id || body.screen_name)) return { ok: true };
      const msg = body && body.errors && body.errors[0] && body.errors[0].message;
      return { ok: false, status: res.status, error: msg || 'HTTP ' + res.status };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  async function follow(id, screenName, viewerId) {
    if (!viewerId || activeViewer() !== viewerId) return { accountChanged: true };
    if (!getCookie('ct0')) return { ok: false, status: 401, error: 'X 登录状态已失效' };
    const byId = /^\d+$/.test(id);
    if (byId ? id === viewerId : !/^[a-z0-9_]{1,15}$/i.test(screenName) || id !== `handle:${screenName.toLowerCase()}`)
      return { ok: false, error: '无法确认所选账号' };
    const target = byId ? { user_id: id } : { screen_name: screenName };
    const matches = (userId, handle) => typeof userId === 'string' && /^\d+$/.test(userId) &&
      (byId ? userId === id : typeof handle === 'string' && handle.toLowerCase() === screenName.toLowerCase());
    try {
      const { res, body } = await requestFriendship('create', target, AbortSignal.timeout(20000));
      if (activeViewer() !== viewerId) return { accountChanged: true };
      const error = body?.errors?.[0];
      if (!res.ok || error) {
        const status = error?.code === 88 || error?.code === 161 ? 429 : res.status;
        return { ok: false, status, error: error?.message || `HTTP ${status}` };
      }
      const followedBy = typeof body?.followed_by === 'boolean' ? body.followed_by : undefined;
      if (matches(body?.id_str, body?.screen_name)) {
        // 请求已被接受时，关系字段可能仍是旧值。受保护账号需要对方批准。
        const requested = body.following !== true && (body.follow_request_sent === true || body.protected === true);
        if (body.following === true || requested || body.protected === false)
          return { ok: true, id: body.id_str, requested, followedBy };
      }

      // 关系不明确时只读取资料核对，避免重复提交关注请求。
      const profile = await userProfile(screenName, AbortSignal.timeout(8000));
      if (activeViewer() !== viewerId) return { accountChanged: true };
      const user = profile.user;
      if (user && matches(user.id, user.screen_name)) {
        const requested = user.following !== true && user.followRequestSent === true;
        if (user.following === true || requested) return { ok: true, id: user.id, requested };
      }
      return { ok: false, unconfirmed: true };
    } catch (e) {
      if (activeViewer() !== viewerId) return { accountChanged: true };
      return e.name === 'TimeoutError' ? { ok: false, unconfirmed: true } : { ok: false, error: '无法完成 X 回关请求' };
    }
  }

  // ---------- 悬停卡片：没存简介的账号，读一次他的资料（和打开 X 个人主页时用同一个接口） ----------
  const PROFILE_QID_KEY = 'x_follow_list_qid_userbyscreenname';
  async function profileQid(fresh, signal) {
    if (!fresh)
      try {
        const c = localStorage.getItem(PROFILE_QID_KEY);
        if (c) return c;
      } catch {}
    const q = await discoverQid('UserByScreenName', signal);
    if (q)
      try {
        localStorage.setItem(PROFILE_QID_KEY, q);
      } catch {}
    return q;
  }
  async function userProfile(screenName, signal) {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const qid = await profileQid(attempt > 0, signal);
        if (!qid) return { ok: false, error: '找不到资料接口' };
        const url =
          location.origin + '/i/api/graphql/' + qid + '/UserByScreenName?variables=' +
          encodeURIComponent(JSON.stringify({ screen_name: screenName })) + '&features=%7B%7D';
        const res = await origFetch(url, { credentials: 'include', headers: apiHeaders(), signal, cache: signal ? 'no-store' : 'default' });
        if (res.status === 400 || res.status === 404) continue; // 接口编号过期，重新找一次
        if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
        const j = await res.json();
        const u = norm(j && j.data && j.data.user && j.data.user.result);
        return u ? { ok: true, user: u } : { ok: false, error: '没有资料' };
      }
      return { ok: false, error: '资料接口不可用' };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  // ---------- 悬停卡片：你关注的人里有谁关注了他（和 X 自己的悬停卡片用同一个接口） ----------
  async function knownFollowers(id) {
    try {
      const qs = new URLSearchParams({ include_ext_is_blue_verified: 1, skip_status: 1, cursor: -1, user_id: id, count: 3, with_total_count: true });
      const res = await origFetch(location.origin + '/i/api/1.1/friends/following/list.json?' + qs, {
        credentials: 'include',
        headers: apiHeaders(),
      });
      if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
      const j = await res.json();
      return {
        ok: true,
        total: typeof j.total_count === 'number' ? j.total_count : (j.users || []).length,
        users: (j.users || []).slice(0, 3).map((u) => ({ name: u.name, screen_name: u.screen_name, avatar: u.profile_image_url_https })),
      };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.source !== SRC_IN) return;
    const d = e.data;
    if (d.type === 'scan') scan({ ...d, viewerId: String(d.viewerId) });
    else if (d.type === 'stopScan') {
      stopFlag = true;
      scanController?.abort();
    }
    else if (d.type === 'unfollow') unfollow(String(d.id)).then((r) => post('unfollowResult', { reqId: d.reqId, ...r }));
    else if (d.type === 'follow') follow(String(d.id), String(d.screenName), d.viewerId).then((r) => post('followResult', { reqId: d.reqId, ...r }));
    else if (d.type === 'userProfile') userProfile(String(d.screenName)).then((r) => post('userProfileResult', { reqId: d.reqId, ...r }));
    else if (d.type === 'knownFollowers') knownFollowers(String(d.id)).then((r) => post('knownFollowersResult', { reqId: d.reqId, ...r }));
  });
})();
