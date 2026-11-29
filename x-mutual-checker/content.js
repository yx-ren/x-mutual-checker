// 运行在扩展隔离环境：界面面板、历史记录（chrome.storage）、与 inject.js 通信
(() => {
  if (window.top !== window) return;

  const SRC_IN = 'x-follow-list-content';
  const SRC_OUT = 'x-follow-list-page';
  const OPEN_PARAM = 'x_follow_list_open';
  const FOLLOWER_SCAN_KEY = 'x_follow_list_foreground_scan';
  const BACKGROUND_SCAN_TIMEOUT = 180000;
  const DELAY_MIN = 3000; // 批量操作间隔（毫秒）
  const DELAY_MAX = 7000;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 兜底取关的后台标签页：自动点“正在关注 → 取消关注”
  const params = new URLSearchParams(location.search);
  let workerJob = null;
  const autoId = params.get('x_follow_list_unfollow');
  if (autoId) {
    autoUnfollow(autoId);
    return;
  }

  // ---------- 工具 ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) {
      if (c == null || c === false) continue;
      el.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  const fmtNum = (n) => (n >= 1e4 ? (n / 1e4).toFixed(1) + '万' : String(n || 0));
  const fmtDate = (t) => {
    const d = new Date(t);
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };

  function getViewerId() {
    return document.cookie.match(/(?:^|;\s*)twid="?u(?:%3D|=)(\d+)/i)?.[1] ?? null;
  }
  function getMyHandle() {
    const profile = document.querySelector(
      'a[data-testid="AppTabBar_Profile_Link"], nav a:is([aria-label="Profile" i], [aria-label="个人资料"], [aria-label="個人資料"])'
    );
    const href = profile?.getAttribute('href');
    if (href) {
      const url = new URL(href, location.origin);
      if (url.origin === location.origin) return url.pathname.match(/^\/([a-z0-9_]+)\/?$/i)?.[1] ?? null;
    }
    if (document.querySelector('main [data-testid="editProfileButton"], main a[href="/settings/profile"]'))
      return location.pathname.match(/^\/([a-z0-9_]+)\/?$/i)?.[1] ?? null;
    return null;
  }

  function followerScanPath() {
    const handle = getMyHandle();
    return handle ? `/${handle}/followers` : null;
  }

  function isOnListPage(path) {
    return !!path && location.pathname.replace(/\/$/, '').toLowerCase() === path.toLowerCase();
  }

  async function waitFor(sel, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const el = document.querySelector(sel);
      if (el) return el;
      await sleep(250);
    }
    return null;
  }

  async function autoUnfollow(id) {
    const key = 'xmf_tab_' + id;
    let result;
    try {
      const btn = await waitFor(`[data-testid="${id}-unfollow"]`, 15000);
      if (!btn) {
        result = document.querySelector(`[data-testid="${id}-follow"]`)
          ? { ok: true, note: '本来就没关注' }
          : { ok: false, error: '找不到“正在关注”按钮' };
      } else {
        btn.click();
        const confirmBtn = await waitFor('[data-testid="confirmationSheetConfirm"]', 5000);
        if (confirmBtn) confirmBtn.click();
        const done = await waitFor(`[data-testid="${id}-follow"]`, 8000);
        result = done ? { ok: true } : { ok: false, error: '点击后未生效' };
      }
    } catch (e) {
      result = { ok: false, error: String(e) };
    }
    chrome.storage.local.set({ [key]: result });
  }

  // ---------- 与页面脚本通信 ----------
  const pending = new Map();
  let seq = 0;
  function callPage(type, data = {}) {
    return new Promise((resolve) => {
      const reqId = ++seq;
      pending.set(reqId, resolve);
      window.postMessage({ source: SRC_IN, type, reqId, ...data }, location.origin);
    });
  }
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.source !== SRC_OUT) return;
    const d = e.data;
    if (d.reqId && pending.has(d.reqId)) {
      pending.get(d.reqId)(d);
      pending.delete(d.reqId);
    } else if (d.type === 'progress') {
      if (workerJob) {
        chrome.runtime.sendMessage({ type: 'xmfBackgroundScanProgress', job: workerJob, progress: d }).catch(() => {});
      } else {
        onScanProgress(d);
      }
    }
  });

  // ---------- 存储 ----------
  let viewerId = null;
  const skey = (id = viewerId) => 'xmf_' + id;
  const blueKey = (id = viewerId) => `${skey(id)}_nfb_only_blue`;
  async function load(id = viewerId) {
    const key = skey(id);
    const r = await chrome.storage.local.get(key);
    const st = Object.assign(
      {
        mutual: {}, unfollowers: {}, ignored: {}, counts: {},
        followingAccounts: null, followingAccountsComplete: false, followerAccounts: null,
        followingFirstSeen: {}, followerFirstSeen: {},
        nonFollowback: [], nonFollowbackObservations: {}, scans: null,
        lastCount: 0, unknown: 0,
      },
      r[key] || {}
    );
    if (!st.scans) {
      st.scans = {};
      for (const direction of ['following', 'followers']) {
        const outcome = st.scanRound?.[direction];
        if (outcome || st.lastCompleteScanAt) {
          st.scans[direction] = {
            at: st.scanRound?.at, outcome, completeAt: st.lastCompleteScanAt || 0,
          };
        }
      }
    }
    if (Array.isArray(st.relationships)) {
      projectRelationships(st);
    } else if (st.followingAccounts || st.nonFollowback.length) {
      // 老版本可能只存了未回关名单，也可能在部分扫描时漏掉名单里的旧记录。
      const following = new Map((st.followingAccounts || []).map((u) => [u.id, u]));
      for (const user of st.nonFollowback) {
        const saved = following.get(user.id);
        if (!saved || saved.followedBy !== true)
          following.set(user.id, { ...user, ...saved, followedBy: false });
      }
      st.followingAccounts = [...following.values()];
      st.nonFollowback = st.followingAccounts.filter((u) => u.followedBy === false);
    }
    if (!st.followerNamesNormalized) {
      // 1.9.6 的原生扫描把整行文字存成了显示名。
      for (const user of st.followerAccounts || []) {
        const handle = user.screen_name;
        if (!/^[a-z0-9_]+$/i.test(handle || '') || typeof user.name !== 'string') continue;
        const suffix = new RegExp(
          `@${handle}\\s*(?:(?:关注了你|關注了你)\\s*(?:回关|回關|取消关注|取消關注|正在关注|正在關注)|Follows you\\s*(?:Follow back|Following|Unfollow))`,
          'i'
        ).exec(user.name);
        if (suffix) user.name = user.name.slice(0, suffix.index).trim() || handle;
      }
      st.followerNamesNormalized = true;
    }
    return st;
  }
  function fixZeroCounts(st) {
    for (const list of [st.nonFollowback, Object.values(st.unfollowers)]) {
      if (list.length < 5 || list.some((u) => u.followers > 0)) continue;
      // 旧记录可能用 0 表示缺失。带简介字段的扫描记录会用 null 表示缺失。
      for (const u of list) {
        if (u.followers === 0 && u.bio === undefined) u.followers = null;
      }
    }
    return st;
  }
  function projectRelationships(st) {
    const following = [];
    const followers = [];
    for (const { followingOrder, followerOrder, ...user } of st.relationships) {
      if (followingOrder !== undefined)
        following[followingOrder] = { ...user, firstSeenAt: st.followingFirstSeen[user.id] ?? null };
      if (followerOrder !== undefined)
        followers[followerOrder] = { ...user, followedBy: true, firstSeenAt: st.followerFirstSeen[user.id] ?? null };
    }
    st.followingAccounts = st.hasFollowingList ? following.filter(Boolean) : null;
    st.followerAccounts = st.hasFollowerList ? followers.filter(Boolean) : null;
    st.nonFollowback = (st.followingAccounts || []).filter((user) => user.followedBy === false);
  }

  function storeRelationships(st) {
    const {
      followingAccounts, followerAccounts, nonFollowback, lastScanAt, followerLastScanAt,
      lastCompleteScanAt, scanRound, ...stored
    } = st;
    const rows = new Map();
    const followingIds = new Map();
    for (const [order, { firstSeenAt, ...user }] of (followingAccounts || []).entries()) {
      if (user.screen_name && !user.id.startsWith('handle:'))
        followingIds.set(user.screen_name.toLowerCase(), user.id);
      if (firstSeenAt != null) stored.followingFirstSeen[user.id] ??= firstSeenAt;
      rows.set(user.id, { ...user, followingOrder: order });
    }
    let followerOrder = 0;
    for (const { firstSeenAt, ...user } of followerAccounts || []) {
      const id = user.id.startsWith('handle:')
        ? followingIds.get(user.screen_name?.toLowerCase()) ?? user.id
        : user.id;
      const saved = rows.get(id);
      if (saved?.followerOrder !== undefined) continue;
      if (firstSeenAt != null) stored.followerFirstSeen[id] ??= firstSeenAt;
      rows.set(id, {
        ...user, ...saved, id, followerOrder: followerOrder++,
        followers: saved?.followers ?? user.followers,
        following: user.following,
        followRequestSent: user.followRequestSent,
      });
    }
    stored.relationships = [...rows.values()];
    stored.hasFollowingList = followingAccounts !== null;
    stored.hasFollowerList = followerAccounts !== null;
    return stored;
  }

  async function changeAccountState(id, update) {
    const change = async () => {
      if (id !== getViewerId()) return null;
      const st = await load(id);
      if (id !== getViewerId() || update(st) === false) return null;
      const stored = storeRelationships(st);
      await chrome.storage.local.set({ [skey(id)]: stored });
      const projected = { ...stored };
      projectRelationships(projected);
      if (id === viewerId && id === getViewerId()) S.st = projected;
      return projected;
    };
    return navigator.locks ? navigator.locks.request(skey(id), change) : change();
  }

  function withRelationshipWork(id, mode, run, busyMessage) {
    if (!navigator.locks) return run();
    return navigator.locks.request(`${skey(id)}_work`, { mode, ifAvailable: true },
      (lock) => lock ? run() : setProg(busyMessage));
  }

  // ---------- 状态 ----------
  const TAB_NAMES = { nfb: '未回关我', followback: '待我回关' };
  const scanDirection = () => S.tab === 'nfb' ? 'following' : 'followers';
  const S = {
    st: null,
    tab: 'nfb',
    onlyBlue: false,
    sort: 'fans-asc',
    q: '',
    sel: new Set(),
    rowStatus: {},
    scanning: false,
    bulk: false,
    stopBulk: false,
  };

  async function syncViewer() {
    const id = getViewerId();
    if (id && id === viewerId) return true;
    if (!id || S.scanning || S.bulk) return false;
    const key = blueKey(id);
    const [stored, preferences] = await Promise.all([load(id), chrome.storage.local.get(key)]);
    if (id !== getViewerId() || S.scanning || S.bulk) return false;
    if (id === viewerId) return true;
    viewerId = id;
    S.st = fixZeroCounts(stored);
    S.onlyBlue = preferences[key] === true;
    S.sel.clear();
    S.rowStatus = {};
    hideCard(true);
    resetPaging();
    setProg(scanSummary(S.st.scans[scanDirection()]));
    render();
    return true;
  }

  // ---------- 界面 ----------
  const R = {};
  const ref = (name, el) => (R[name] = el);

  const root = h(
    'div',
    { id: 'x-follow-list-root' },
    ref(
      'panel',
      h(
        'div',
        { class: 'xmf-panel', hidden: true },
        h(
          'div',
          { class: 'xmf-head' },
          h('div', { class: 'xmf-heading' }, h('h2', { class: 'xmf-title' }, 'X 关注清单'), ref('sub', h('div', { class: 'xmf-sub' }))),
          h(
            'div', { class: 'xmf-head-actions' },
            ref('scanBtn', h('button', { class: 'xmf-btn pri', onclick: () => startScan() }, '开始扫描')),
            ref('stopBtn', h('button', { class: 'xmf-btn danger', hidden: true, onclick: () => stopScan() }, '停止扫描')),
            h('button', { class: 'xmf-x', title: '关闭', 'aria-label': '关闭关注清单', onclick: () => togglePanel(false) }, '×')
          )
        ),
        ref('scanNotice', h(
          'div',
          { class: 'xmf-bar', 'aria-live': 'polite', hidden: true },
          ref('prog', h('span', { class: 'xmf-prog' }))
        )),
        ref(
          'pwrap',
          h(
            'div',
            { class: 'xmf-pwrap', hidden: true },
            ref('pbar', h('div', { class: 'xmf-pbar' }, ref('pfill', h('div', { class: 'xmf-pfill' })))),
            ref('ptext', h('div', { class: 'xmf-ptext' })),
            ref('scanCounts', h('div', {
              class: 'xmf-ptext xmf-scan-counts', title: '本次新发现与扫描前保存的未回关名单比较',
            }))
          )
        ),
        h(
          'nav',
          { class: 'xmf-tabs', 'aria-label': '名单视图' },
          Object.entries(TAB_NAMES).map(([tab, label]) => ref(`tab_${tab}`, h(
            'button', { 'aria-pressed': 'false', onclick: () => setTab(tab) },
            h('span', null, `${label} `), ref(`count_${tab}`, h('b'))
          )))
        ),
        h(
          'div',
          { class: 'xmf-tools' },
          h(
            'label',
            null,
            ref('blue', h('input', {
              type: 'checkbox',
              onchange: async (e) => {
                S.onlyBlue = e.target.checked;
                resetPaging();
                render();
                try {
                  await chrome.storage.local.set({ [blueKey()]: S.onlyBlue });
                } catch {
                  setProg('筛选已生效，未能保存「仅蓝 V」设置');
                }
              },
            })),
            ' 仅蓝 V'
          ),
          ref('query', h('input', {
            class: 'xmf-q',
            placeholder: '搜索 @用户名', 'aria-label': '搜索用户名',
            autocomplete: 'off', spellcheck: 'false',
            oninput: (e) => {
              S.q = e.target.value.trim().replace(/^@/, '').toLowerCase();
              resetPaging();
              render();
            },
          })),
          ref('sort', h('select', {
            class: 'xmf-sort', 'aria-label': '排序',
            onchange: (e) => {
              S.sort = e.target.value;
              resetPaging();
              render();
            },
          },
          h('option', { value: 'fans-asc' }, '粉丝从少到多'),
          h('option', { value: 'fans-desc' }, '粉丝从多到少'),
          h('option', { value: 'seen-desc' }, '首次记录从晚到早'),
          h('option', { value: 'seen-asc' }, '首次记录从早到晚')))
        ),
        ref('hint', h('div', { class: 'xmf-hint' })),
        ref('quickSelect', h(
          'div',
          { class: 'xmf-quick-select', role: 'group', 'aria-label': '快捷勾选' },
          [10, 30, 50].map((limit) => h('button', {
            class: 'xmf-btn sm',
            onclick: () => selectFirstAccounts(limit),
          }, `选前 ${limit} 人`)),
          ref('resetSelection', h('button', {
            class: 'xmf-btn sm',
            onclick: () => {
              S.sel.clear();
              render();
            },
          }, '重置')),
          h('form', {
            class: 'xmf-custom-select',
            onsubmit: (e) => {
              e.preventDefault();
              selectFirstAccounts(R.customCount.valueAsNumber);
            },
          },
          ref('customCount', h('input', {
            class: 'xmf-count', type: 'number', inputmode: 'numeric',
            min: 1, step: 1, required: true,
            placeholder: '自定义', 'aria-label': '自定义勾选人数',
          })),
          h('button', { class: 'xmf-btn sm', type: 'submit' }, '勾选'))
        )),
        ref('list', h('div', { class: 'xmf-list' })),
        ref('foot', h(
          'div',
          { class: 'xmf-foot', hidden: true },
          ref('selN', h('span', { class: 'xmf-seln' })),
          h('div', { class: 'xmf-sp' }),
          ref('bulkBtn', h('button', { class: 'xmf-btn', onclick: () => bulkChange(), hidden: true }))
        ))
      )
    )
  );

  // ---------- 右下角浮窗：图标按钮 + 未读角标 + 扫描进度环，可上下拖动 ----------
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs, ...kids) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
    kids.forEach((c) => el.append(c));
    return el;
  }
  const RING_R = 25;
  const RING_C = 2 * Math.PI * RING_R;

  function buildDock() {
    const icon = svg(
      'svg',
      { class: 'xmf-ico', viewBox: '0 0 24 24', width: '22', height: '22', 'aria-hidden': 'true' },
      svg('path', { d: 'm3 12 4 4 6-8m3 2h5m-7 6h7' })
    );
    R.ringFg = svg('circle', { class: 'xmf-ring-fg', cx: '28', cy: '28', r: String(RING_R) });
    const ring = svg(
      'svg',
      { class: 'xmf-ring', viewBox: '0 0 56 56', 'aria-hidden': 'true' },
      svg('circle', { class: 'xmf-ring-bg', cx: '28', cy: '28', r: String(RING_R) }),
      R.ringFg
    );
    R.ringFg.style.strokeDasharray = RING_C;
    R.ringFg.style.strokeDashoffset = RING_C;
    R.fabPct = h('span', { class: 'xmf-fab-pct' });
    R.fabBadge = h('span', { class: 'xmf-fab-badge', hidden: true });
    R.fabTip = h('span', { class: 'xmf-fab-tip' }, 'X 关注清单');
    R.fab = h('button', { class: 'xmf-fab', 'aria-label': '打开 X 关注清单' }, ring, icon, R.fabPct);
    R.dock = h('div', { class: 'xmf-dock' }, R.fabTip, R.fab, R.fabBadge);
    bindDrag();
    return R.dock;
  }

  // 拖动：按住上下拖，松开记住位置；没拖动就当作点击
  const DOCK = { y: null };
  function placeDock(y) {
    const max = window.innerHeight - 56 - 12;
    DOCK.y = Math.max(12, Math.min(max, y == null ? window.innerHeight - 56 - 96 : y));
    R.dock.style.top = DOCK.y + 'px';
    placePanel();
  }
  function placePanel() {
    if (!R.panel || R.panel.hidden) return;
    const ph = R.panel.offsetHeight || 600;
    const dockY = DOCK.y == null ? window.innerHeight - 56 - 96 : DOCK.y;
    const top = Math.max(12, Math.min(window.innerHeight - ph - 12, dockY + 56 - ph));
    R.panel.style.top = top + 'px';
  }
  function bindDrag() {
    let start = null;
    R.fab.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      start = { y: e.clientY, top: DOCK.y, moved: false };
      R.fab.setPointerCapture(e.pointerId);
    });
    R.fab.addEventListener('pointermove', (e) => {
      if (!start) return;
      const dy = e.clientY - start.y;
      if (!start.moved && Math.abs(dy) < 5) return;
      start.moved = true;
      R.dock.classList.add('dragging');
      placeDock(start.top + dy);
    });
    R.fab.addEventListener('pointerup', () => {
      if (!start) return;
      const moved = start.moved;
      start = null;
      R.dock.classList.remove('dragging');
      if (moved) {
        try {
          chrome.storage.local.set({ xmf_dock_y: DOCK.y / window.innerHeight });
        } catch {}
      } else togglePanel();
    });
    R.fab.addEventListener('pointercancel', () => {
      start = null;
      R.dock.classList.remove('dragging');
    });
    window.addEventListener('resize', () => placeDock(DOCK.y));
  }

  // 角标：取关了我的人数（只算没忽略的）
  function updateBadge() {
    if (!R.fabBadge || !S.st) return;
    const n = Object.values(S.st.unfollowers).filter((u) => !S.st.ignored[u.id] && isReal(u)).length;
    R.fabBadge.hidden = !n || S.scanning;
    R.fabBadge.textContent = n > 99 ? '99+' : String(n);
    R.fabTip.textContent = S.scanning ? '扫描中…' : n ? `${n} 个人取关了你` : 'X 关注清单';
  }

  // 扫描时：按钮外圈显示进度，中间显示百分比
  function setFabProgress(pct, count) {
    const busy = pct != null || count != null;
    R.dock.classList.toggle('busy', busy);
    R.dock.classList.toggle('indet', busy && pct == null);
    R.ringFg.style.strokeDashoffset = pct == null ? RING_C * 0.75 : RING_C * (1 - pct / 100);
    R.fabPct.textContent = !busy ? '' : pct != null ? pct + '%' : String(count || 0);
    updateBadge();
  }

  // 跟随 X 的主题。页面刚加载时 body 背景还是透明的，不能拿来判断，
  // 依次看：body 背景 → X 声明的 theme-color → 系统深色设置
  function toRgb(c) {
    if (!c) return null;
    if (c[0] === '#') {
      const hex = c.length === 4 ? c.replace(/\w/g, (x) => x + x).slice(1) : c.slice(1, 7);
      const n = parseInt(hex, 16);
      return isNaN(n) ? null : [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    const m = c.match(/[\d.]+/g);
    if (!m || m.length < 3) return null;
    if (m.length >= 4 && +m[3] < 0.5) return null; // 透明，不算数
    return m.slice(0, 3).map(Number);
  }
  let themeRaf = 0;
  const scheduleTheme = () => {
    if (themeRaf) return;
    themeRaf = requestAnimationFrame(() => {
      themeRaf = 0;
      applyTheme();
    });
  };
  function isDarkPage() {
    const meta = document.querySelector('meta[name="theme-color"]');
    for (const c of [getComputedStyle(document.body).backgroundColor, meta && meta.content]) {
      const rgb = toRgb(c);
      if (rgb) return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] < 128;
    }
    return matchMedia('(prefers-color-scheme: dark)').matches;
  }
  function applyTheme() {
    root.classList.toggle('xmf-dark', isDarkPage());
  }
  // X 设置背景色、或你在 X 里切换主题时，跟着更新
  new MutationObserver(scheduleTheme).observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
  new MutationObserver(scheduleTheme).observe(document.head, { subtree: true, attributes: true, attributeFilter: ['content'] });

  root.prepend(buildDock());

  function setProg(t) {
    const status = t || '';
    if (R.prog.textContent !== status) R.prog.textContent = status;
    R.scanNotice.hidden = !status;
  }

  async function togglePanel(force) {
    const show = force === undefined ? R.panel.hidden : force;
    if (show && !(await syncViewer())) return;
    R.panel.hidden = !show;
    if (!show && R.card) hideCard(true);
    R.dock.classList.toggle('open', show);
    if (show) {
      CNT.stopped = false;
      applyTheme();
      render();
      placePanel();
    }
  }

  function setTab(t) {
    if (S.tab === t || S.bulk) return;
    S.tab = t;
    hideCard(true);
    S.sel.clear();
    S.rowStatus = {};
    if (!S.scanning && !S.bulk) setProg(scanSummary(S.st.scans[scanDirection()]));
    resetPaging();
    render();
  }

  // 取关列表里区分：真的取关 / 账号异常（被 X 限制、或对方清空了关注）
  const RESTRICTED_TYPES = ['fake_account', 'timeout'];
  function accountState(u) {
    if (RESTRICTED_TYPES.includes(u.interstitial)) return 'restricted';
    if (u.followingCount === 0) return 'cleared';
    return 'real';
  }
  const isReal = (u) => accountState(u) === 'real';

  function accountList(tab) {
    const st = S.st;
    if (tab === 'followback') return pendingFollowbacks(st);
    return st.nonFollowback.filter((u) => !st.ignored[u.id]);
  }

  function pendingFollowbacks(st) {
    const following = st.followingAccounts || [];
    const followingIds = new Set(following.map((u) => u.id));
    const followingHandles = new Set(following.map((u) => u.screen_name?.toLowerCase()));
    return (st.followerAccounts || []).filter((u) =>
      /^[a-z0-9_]+$/i.test(u.screen_name || '') && !followingIds.has(u.id) &&
      !(u.id.startsWith('handle:') && followingHandles.has(u.screen_name.toLowerCase())) &&
      u.following !== true && !u.followRequestSent && (u.following === false || st.followingAccountsComplete));
  }

  function nonFollowbackDuration(id) {
    const record = S.st.nonFollowbackObservations[id];
    return record ? Math.max(0, record.lastAt - record.firstAt) : null;
  }

  function currentList(accounts) {
    const list = accounts.filter((u) =>
      (!S.onlyBlue || u.blue) && (!S.q || u.screen_name?.toLowerCase().includes(S.q)));
    const value = S.sort.startsWith('seen-') ? (u) => u.firstSeenAt || null : (u) => u.followers;
    const direction = S.sort.endsWith('-desc') ? -1 : 1;
    return list.sort((a, b) => {
      const aValue = value(a);
      const bValue = value(b);
      const aKnown = Number.isFinite(aValue);
      const bKnown = Number.isFinite(bValue);
      if (aKnown && bKnown) return direction * (aValue - bValue);
      return Number(bKnown) - Number(aKnown);
    });
  }

  // 列表只渲染前 PAGE 行，点“显示更多”再加，避免几千行一起渲染吃内存
  const PAGE = 100;
  const rowMeta = new Map(); // 用户id -> 粉丝数那一行的元素，补查到粉丝数时只改这一处

  function resetPaging() {
    S.limit = PAGE;
    R.list.scrollTop = 0;
  }

  function render() {
    updateBadge();
    if (!S.st || R.panel.hidden) return;
    const st = S.st;
    const nfb = S.tab === 'nfb';
    const lastScanAt = st.scans[scanDirection()]?.completeAt;
    R.sub.textContent = lastScanAt ? `上次完整扫描 ${fmtDate(lastScanAt).slice(5)}` : '尚未完整扫描';
    R.scanBtn.textContent = nfb || isOnListPage(followerScanPath()) ? '开始扫描' : '打开关注者页扫描';
    R.scanBtn.title = nfb ? '只读取我关注的账号' : '在当前标签页滚动读取关注者';
    R.scanBtn.disabled = S.bulk;
    for (const tab of Object.keys(TAB_NAMES)) {
      const active = S.tab === tab;
      R[`tab_${tab}`].classList.toggle('on', active);
      R[`tab_${tab}`].setAttribute('aria-pressed', String(active));
      R[`tab_${tab}`].disabled = S.bulk;
    }
    const accounts = accountList(S.tab);
    R.count_nfb.textContent = (nfb ? accounts : accountList('nfb')).length;
    R.count_followback.textContent = st.followerAccounts
      ? (S.tab === 'followback' ? accounts : pendingFollowbacks(st)).length : '';
    R.blue.checked = S.onlyBlue;
    const hint = S.tab === 'followback' && st.followerAccounts && !st.followingAccountsComplete
      ? '这里只显示回关状态已确认的账号。'
      : nfb && st.lastCount && st.unknown > st.lastCount * 0.5 ? '部分账号的回关状态无法确认。' : '';
    R.hint.textContent = hint;
    R.hint.hidden = !hint;

    const list = currentList(accounts);
    S.list = list;
    const ids = new Set(accounts.map((u) => u.id));
    for (const id of S.sel) if (!ids.has(id)) S.sel.delete(id);

    const shown = list.slice(0, S.limit || PAGE);
    rowMeta.clear();
    const observed = nfb ? st.followingAccounts : st.followerAccounts;
    const emptyText = !observed ? `扫描后查看${TAB_NAMES[S.tab]}名单`
      : S.tab === 'followback' ? '没有符合条件的待我回关账号'
      : '没有符合条件的账号';
    const kids = shown.length
      ? shown.map(row)
      : [h('div', { class: 'xmf-empty' }, emptyText)];
    if (list.length > shown.length)
      kids.push(
        h(
          'button',
          {
            class: 'xmf-more',
            onclick: () => {
              S.limit = (S.limit || PAGE) + PAGE;
              render();
            },
          },
          `显示更多（还有 ${list.length - shown.length} 个）`
        )
      );
    const top = R.list.scrollTop;
    R.list.replaceChildren(...kids);
    R.list.scrollTop = top;
    updateFoot();
  }

  function updateFoot() {
    const nfb = S.tab === 'nfb';
    const action = nfb ? '取关' : '回关';
    const selected = S.sel.size;
    const hidden = selected - (S.list || []).filter((u) => S.sel.has(u.id)).length;
    const quickDisabled = S.bulk || !S.list?.length;
    R.customCount.disabled = quickDisabled;
    for (const button of R.quickSelect.querySelectorAll('button')) button.disabled = quickDisabled;
    R.resetSelection.disabled = S.bulk || !selected;
    R.selN.textContent = selected ? `已选 ${selected}${hidden > 0 ? ` · 筛选外 ${hidden}` : ''}` : '';
    R.bulkBtn.hidden = !selected && !S.bulk;
    R.bulkBtn.disabled = S.scanning || (S.bulk && S.stopBulk);
    R.bulkBtn.textContent = S.bulk ? (S.stopBulk ? '正在停止…' : `停止${action}`) : action;
    R.bulkBtn.classList.toggle('pri', !nfb && !S.bulk);
    R.bulkBtn.classList.toggle('danger', nfb || S.bulk);
    R.foot.hidden = R.bulkBtn.hidden;
  }

  function metaText(u) {
    const parts = [
      u.followers != null ? fmtNum(u.followers) + ' 粉丝' : '粉丝数未知',
    ];
    if (S.tab === 'nfb') {
      const duration = nonFollowbackDuration(u.id);
      if (Number.isFinite(duration)) parts.push(formatNonFollowbackDuration(duration));
    }
    if (u.firstSeenAt && (S.tab !== 'nfb' || S.sort.startsWith('seen-'))) {
      const first = new Date(u.firstSeenAt);
      const year = first.getFullYear() === new Date().getFullYear() ? '' : `${first.getFullYear()} 年 `;
      parts.push(`首次记录 ${year}${first.getMonth() + 1} 月 ${first.getDate()} 日`);
    }
    return parts.join(' · ');
  }

  function formatNonFollowbackDuration(ms) {
    const seconds = Math.floor(ms / 1000);
    if (seconds >= 86400) return `未回关 ${Math.floor(seconds / 86400)} 天`;
    if (seconds >= 3600) return `未回关 ${Math.floor(seconds / 3600)} 小时`;
    if (seconds >= 60) return `未回关 ${Math.floor(seconds / 60)} 分钟`;
    if (seconds > 0) return `未回关 ${seconds} 秒`;
    return '刚发现未回关';
  }

  function stateTag(u) {
    if (S.tab !== 'nfb' || !(S.st.mutual[u.id] || S.st.unfollowers[u.id])) return null;
    const st = accountState(u);
    if (st === 'restricted')
      return h('span', { class: 'xmf-tag warn', title: 'X 已限制该账号，主页会显示「此账号暂时受限」' }, '账号受限');
    if (st === 'cleared') return h('span', { class: 'xmf-tag', title: '对方现在不关注任何人，可能是账号被处理或清空了关注' }, '关注数为 0');
    return h('span', { class: 'xmf-chip' }, '曾互关');
  }

  function row(u) {
    const status = S.rowStatus[u.id];
    const meta = h('span', null, metaText(u));
    rowMeta.set(u.id, { el: meta, u });
    return h(
      'div',
      { class: 'xmf-row' },
      h('input', {
        type: 'checkbox',
        value: u.id,
        'aria-label': `勾选 @${u.screen_name}`,
        checked: S.sel.has(u.id),
        disabled: S.bulk,
        onchange: (e) => {
          e.target.checked ? S.sel.add(u.id) : S.sel.delete(u.id);
          updateFoot();
        },
      }),
      h('img', { class: 'xmf-av', 'data-uid': u.id, src: u.avatar || null, width: 32, height: 32, loading: 'lazy', decoding: 'async', alt: '' }),
      h(
        'div',
        { class: 'xmf-info' },
        h(
          'div',
          { class: 'xmf-name' },
          h('span', { class: 'xmf-nm', 'data-uid': u.id }, u.name || u.screen_name),
          u.blue ? h('span', { class: 'xmf-badge' + (u.verifiedType === 'Business' ? ' gold' : ''), title: '已认证' }, '✓') : null,
          h('a', { class: 'xmf-handle', 'data-uid': u.id, href: '/' + u.screen_name, target: '_blank', rel: 'noopener' }, '@' + u.screen_name),
          stateTag(u)
        ),
        h(
          'div',
          { class: 'xmf-meta' },
          meta,
          status ? h('span', { class: 'xmf-rs' + (status.err ? ' err' : '') }, ' · ' + status.text) : null
        )
      )
    );
  }

  // ---------- 悬停卡片：鼠标停在头像 / 名字 / @用户名上，弹出和 X 一样的个人信息小卡片 ----------
  const HOVER = { timer: 0, hideTimer: 0, uid: null };
  const fmtFull = (n) => (typeof n === 'number' ? n.toLocaleString('en-US') : '—');
  function bigAvatar(url) {
    return (url || '').replace(/_(normal|bigger|mini)\.(\w+)$/, '_200x200.$2');
  }
  // 你关注的人里有谁关注了他：每个账号只查一次，结果存在内存里
  const KNOWN = new Map();
  function knownLine(k) {
    const names = k.users.map((x) => x.name || '@' + x.screen_name);
    if (!k.total) return '没有你关注的人关注此账号';
    if (k.total === 1) return `${names[0]} 关注了此账号`;
    if (k.total === 2) return `${names[0]} 和 ${names[1]} 关注了此账号`;
    if (k.total === 3 && names.length === 3) return `${names[0]}、${names[1]} 和 ${names[2]} 关注了此账号`;
    return `${names.slice(0, 2).join('、')} 和你关注的另外 ${(k.total - Math.min(2, names.length)).toLocaleString('en-US')} 人关注了此账号`;
  }
  function fillKnown(box, k) {
    if (!k || !k.ok) return box.remove();
    box.replaceChildren(
      ...[
        k.users.length ? h('span', { class: 'xmf-hc-kav' }, k.users.map((x) => h('img', { src: x.avatar || '', alt: '' }))) : null,
        h('span', { class: 'xmf-hc-ktxt' }, knownLine(k)),
      ].filter(Boolean)
    );
    box.classList.remove('loading');
  }
  function loadKnown(u, box) {
    if (u.id.startsWith('handle:')) return box.remove();
    const key = `${viewerId}/${u.id}`;
    const hit = KNOWN.get(key);
    if (hit && !(hit instanceof Promise)) return fillKnown(box, hit);
    const p = hit || callPage('knownFollowers', { id: u.id });
    KNOWN.set(key, p);
    p.then((k) => {
      KNOWN.set(key, k.ok ? k : undefined);
      if (box.isConnected) fillKnown(box, k);
    });
  }
  // 简介：以前的扫描没存简介，悬停时读一次他的资料补上，顺便更新粉丝数，存回本地
  const PROFILE = new Map();
  let profileSaveTimer = 0;
  const pendingProfiles = new Map();

  function updateStoredProfile(st, id, fields) {
    for (const user of [st.unfollowers[id], st.followingAccounts?.find((u) => u.id === id), st.followerAccounts?.find((u) => u.id === id)])
      if (user) Object.assign(user, fields);
  }

  function loadProfile(u) {
    if (u.bio !== undefined || PROFILE.has(u.id)) return;
    const p = callPage('userProfile', { screenName: u.screen_name });
    const id = viewerId;
    PROFILE.set(u.id, p);
    p.then((r) => {
      if (viewerId !== id) {
        PROFILE.delete(u.id);
        return;
      }
      if (!r.ok) return;
      const f = r.user;
      const fields = { bio: f.bio || '' };
      if (f.followers != null) fields.followers = f.followers;
      if (f.followingCount != null) fields.followingCount = f.followingCount;
      if (f.avatar) fields.avatar = f.avatar;
      Object.assign(u, fields);
      updateStoredProfile(S.st, u.id, fields);
      pendingProfiles.set(u.id, { viewerId: id, fields });
      clearTimeout(profileSaveTimer);
      profileSaveTimer = setTimeout(() => {
        const profiles = [...pendingProfiles];
        pendingProfiles.clear();
        if (!S.scanning && viewerId === id) {
          changeAccountState(id, (st) => {
            for (const [userId, profile] of profiles)
              if (profile.viewerId === id) updateStoredProfile(st, userId, profile.fields);
          }).catch(() => {});
        }
      }, 2000);
      if (HOVER.uid === u.id && !R.card.hidden && HOVER.anchor && HOVER.anchor.isConnected) showCard(HOVER.anchor, u);
    });
  }
  function cardFor(u) {
    const url = '/' + u.screen_name;
    const st = accountState(u);
    const known = h('div', { class: 'xmf-hc-known loading' });
    loadKnown(u, known);
    return [
      h(
        'div',
        { class: 'xmf-hc-top' },
        h('a', { href: url, target: '_blank', rel: 'noopener' }, h('img', { src: bigAvatar(u.avatar), alt: '' }))
      ),
      h(
        'div',
        { class: 'xmf-hc-name' },
        h('a', { href: url, target: '_blank', rel: 'noopener' }, u.name || u.screen_name),
        u.blue ? h('span', { class: 'xmf-badge' + (u.verifiedType === 'Business' ? ' gold' : '') }, '✓') : null
      ),
      h(
        'div',
        { class: 'xmf-hc-handle' },
        h('a', { href: url, target: '_blank', rel: 'noopener' }, '@' + u.screen_name),
        u.followedBy ? h('span', { class: 'xmf-hc-fy' }, '关注了你') : null,
        st === 'restricted' ? h('span', { class: 'xmf-tag warn' }, '账号受限') : null
      ),
      u.bio ? h('div', { class: 'xmf-hc-bio' }, u.bio) : null,
      h(
        'div',
        { class: 'xmf-hc-counts' },
        h('a', { href: url + '/following', target: '_blank', rel: 'noopener' }, h('b', null, fmtFull(u.followingCount)), ' 正在关注'),
        h('a', { href: url + '/verified_followers', target: '_blank', rel: 'noopener' }, h('b', null, fmtFull(u.followers)), ' 关注者')
      ),
      known,
      h('a', { class: 'xmf-hc-profile', href: url, target: '_blank', rel: 'noopener' }, '查看个人资料'),
    ];
  }
  function placeCard(anchor) {
    const a = anchor.getBoundingClientRect();
    const c = R.card;
    const w = c.offsetWidth;
    const ch = c.offsetHeight;
    let left = Math.max(8, Math.min(window.innerWidth - w - 8, a.left - 12));
    let top = a.bottom + 8;
    if (top + ch > window.innerHeight - 8) top = Math.max(8, a.top - ch - 8);
    c.style.left = left + 'px';
    c.style.top = top + 'px';
  }
  function showCard(anchor, u) {
    clearTimeout(HOVER.hideTimer);
    HOVER.uid = u.id;
    HOVER.anchor = anchor;
    loadProfile(u);
    R.card.replaceChildren(...cardFor(u).filter(Boolean));
    R.card.hidden = false;
    placeCard(anchor);
  }
  function hideCard(now) {
    clearTimeout(HOVER.timer);
    clearTimeout(HOVER.hideTimer);
    const go = () => {
      R.card.hidden = true;
      HOVER.uid = null;
    };
    if (now) go();
    else HOVER.hideTimer = setTimeout(go, 250);
  }
  R.card = h('div', { class: 'xmf-hcard', hidden: true });
  R.card.addEventListener('mouseenter', () => clearTimeout(HOVER.hideTimer));
  R.card.addEventListener('mouseleave', () => hideCard());
  root.append(R.card);
  R.list.addEventListener('mouseover', (e) => {
    const t = e.target.closest && e.target.closest('[data-uid]');
    if (!t || t.contains(e.relatedTarget)) return;
    const m = rowMeta.get(t.dataset.uid);
    if (!m) return;
    clearTimeout(HOVER.timer);
    clearTimeout(HOVER.hideTimer);
    if (HOVER.uid === m.u.id && !R.card.hidden) return;
    HOVER.timer = setTimeout(() => showCard(t, m.u), 400);
  });
  R.list.addEventListener('mouseout', (e) => {
    const t = e.target.closest && e.target.closest('[data-uid]');
    if (!t || t.contains(e.relatedTarget)) return;
    hideCard();
  });
  R.list.addEventListener('scroll', () => hideCard(true), { passive: true });

  function selectFirstAccounts(limit) {
    if (S.bulk || !Number.isSafeInteger(limit) || limit < 1) return;
    S.sel = new Set((S.list || []).slice(0, limit).map((u) => u.id));
    R.list.scrollTop = 0;
    render();
  }

  function selectedAccounts() {
    const byId = new Map(accountList(S.tab).map((u) => [u.id, u]));
    return [...S.sel].map((id) => byId.get(id)).filter(Boolean);
  }

  // ---------- 粉丝数缓存：扫描时读到的粉丝数保存 7 天，下次兜底模式缺数据时直接用 ----------
  const COUNT_TTL = 7 * 24 * 3600e3;
  const CNT = { stopped: false };

  function applyCountCache(st, users) {
    const now = Date.now();
    for (const id in st.counts) if (now - st.counts[id][1] > COUNT_TTL) delete st.counts[id];
    for (const u of users) {
      if (u.followers != null) st.counts[u.id] = [u.followers, now];
      else if (st.counts[u.id]) u.followers = st.counts[u.id][0];
    }
  }

  // ---------- 扫描 ----------
  const SC = { token: 0, t0: 0, timer: 0, count: 0, total: 0, note: '' };

  function fmtDur(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s >= 60 ? `${Math.floor(s / 60)}分${String(s % 60).padStart(2, '0')}秒` : `${s}秒`;
  }

  // 进度条 + 悬浮按钮上的百分比
  function drawProgress() {
    if (!S.scanning || !SC.direction) return;
    const { count, total, t0 } = SC;
    const el = Date.now() - t0;
    const pct = total ? Math.min(99, Math.floor((count / total) * 100)) : 0;
    R.pfill.style.width = total ? pct + '%' : '';
    R.pbar.classList.toggle('indet', !total);
    let txt = total ? `已读取 ${count} / ${total}（${pct}%）` : `已读取 ${count} 个`;
    txt += ` · 用时 ${fmtDur(el)}`;
    if (total && count > 20 && count < total) txt += ` · 预计还要 ${fmtDur((el / count) * (total - count))}`;
    R.ptext.textContent = txt;
    R.scanCounts.hidden = SC.direction === 'followers';
    if (!R.scanCounts.hidden) R.scanCounts.textContent = `已确认未回关 ${SC.confirmed.size} 人 · 本次新发现 ${SC.newCount} 人`;
    setFabProgress(total ? pct : null, count);
    if (SC.note) setProg(SC.note);
  }

  function onScanProgress(d) {
    if (!S.scanning || d.scanToken !== SC.token) return;
    SC.count = d.count || 0;
    if (d.total) SC.total = d.total;
    if (!SC.stopping) SC.note = d.note || '';
    for (const change of Array.isArray(d.nonFollowbackChanges) ? d.nonFollowbackChanges : []) {
      if (!Array.isArray(change)) continue;
      const [id, confirmed] = change;
      if (typeof id !== 'string' || typeof confirmed !== 'boolean' || S.st.ignored[id] || SC.confirmed.has(id) === confirmed) continue;
      if (confirmed) SC.confirmed.add(id);
      else SC.confirmed.delete(id);
      if (!SC.previous.has(id)) SC.newCount += confirmed ? 1 : -1;
    }
    drawProgress();
  }

  function setScanningUI(on) {
    S.scanning = on;
    R.scanBtn.hidden = on;
    R.stopBtn.hidden = !on;
    R.stopBtn.disabled = false;
    R.stopBtn.textContent = '停止扫描';
    R.pwrap.hidden = !on;
    root.classList.toggle('xmf-busy', on);
    render();
    clearInterval(SC.timer);
    if (on) SC.timer = setInterval(drawProgress, 1000);
    else setFabProgress(null, null);
  }

  function scanSummary(scan) {
    const outcome = scan?.outcome;
    if (!outcome) return '';
    const count = outcome.count ? ` · 已保存 ${outcome.count} 人` : '';
    if (outcome.state === 'complete') return `扫描完成 · 已读取 ${outcome.count} 人`;
    return `${scan.stopped ? '已停止扫描' : '扫描未完成'}${count}${outcome.reason ? `（${outcome.reason}）` : ''}`;
  }

  function stopBackgroundScan(job, close = false) {
    return chrome.runtime.sendMessage({ type: 'xmfStopBackgroundScan', job, close }).catch(() => {});
  }

  function scanInBackground(target, settings) {
    return new Promise((resolve) => {
      const job = crypto.randomUUID();
      const done = (result) => {
        clearTimeout(timer);
        if (SC.background?.job === job) SC.background = null;
        resolve(result);
      };
      const timer = setTimeout(() => {
        stopBackgroundScan(job, true);
        done({ error: '后台名单页未能及时读完' });
      }, BACKGROUND_SCAN_TIMEOUT);
      SC.background = { job, done };
      chrome.runtime.sendMessage({ type: 'xmfStartBackgroundScan', job, target, ...settings }).then((ack) => {
        if (SC.background?.job !== job) {
          if (ack?.ok) stopBackgroundScan(job, true);
        } else if (!ack?.ok) {
          done({ error: '无法打开后台名单页' });
        } else if (SC.stopping) {
          stopBackgroundScan(job);
        }
      }).catch(() => done({ error: '无法启动后台名单扫描' }));
    });
  }

  async function runScanWorker(settings) {
    let stopping = false;
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type !== 'xmfStopScanWorker' || msg.job !== workerJob) return;
      stopping = true;
      window.postMessage({ source: SRC_IN, type: 'stopScan' }, location.origin);
    });
    for (let i = 0; i < 40 && !getViewerId() && !stopping; i++) await sleep(500);
    const result = stopping || settings.stopping ? { aborted: true, users: [] }
      : getViewerId() !== settings.viewerId ? { accountChanged: true }
      : await callPage('scan', {
        viewerId: settings.viewerId, direction: settings.direction, allowScroll: true, nativeOnly: true,
        expectTotal: settings.expectTotal, scanToken: 1,
      });
    await chrome.runtime.sendMessage({
      type: 'xmfBackgroundScanDone', job: workerJob,
      result: { ...result, visibleUsers: hasVisibleFollowers() },
    });
  }

  function mergeScanResults(initial, fallback) {
    if (fallback.endReached || fallback.accountChanged || !initial.users?.length) return fallback;
    const users = new Map(initial.users.map((user) => [user.id, user]));
    const numericIds = new Map(initial.users.filter((user) => !user.id.startsWith('handle:'))
      .map((user) => [user.screen_name?.toLowerCase(), user.id]));
    for (const user of fallback.users || []) {
      const id = user.id.startsWith('handle:') ? numericIds.get(user.screen_name?.toLowerCase()) ?? user.id : user.id;
      const previous = users.get(id);
      users.set(id, {
        ...previous, ...user, id,
        followers: user.followers ?? previous?.followers,
        following: user.following ?? previous?.following,
        followRequestSent: user.followRequestSent ?? previous?.followRequestSent,
      });
    }
    return { ...fallback, error: null, fastErr: fallback.error || fallback.fastErr, users: [...users.values()] };
  }

  async function startScan(resume = null) {
    if (S.scanning || S.bulk) return;
    if (!(await syncViewer())) {
      if (!S.scanning && !S.bulk) setProg('当前登录账号还未就绪，请刷新 X 页面后再试');
      return;
    }
    if (S.scanning || S.bulk) return;
    const id = viewerId;
    const direction = scanDirection();
    if (resume && (direction !== 'followers' || id !== resume.id || !isOnListPage(resume.target))) return;
    const followerTarget = direction === 'followers' ? resume?.target ?? followerScanPath() : null;
    if (direction === 'followers' && !followerTarget)
      return setProg('暂未识别出你的个人资料入口，等 X 页面加载后再试');
    if (followerTarget && !isOnListPage(followerTarget)) {
      try {
        sessionStorage.setItem(FOLLOWER_SCAN_KEY, JSON.stringify({
          id, target: followerTarget, selection: [...S.sel], sort: S.sort, query: R.query.value,
        }));
        setProg('正在打开关注者页…');
        location.assign(followerTarget);
      } catch {
        setProg('无法打开关注者页，请重试');
      }
      return;
    }
    return withRelationshipWork(id, 'shared', () => scanAccount(id, direction, followerTarget), '这个账号正在执行批量操作');
  }

  async function scanAccount(id, direction, followerTarget) {
    if (S.scanning || S.bulk || !isCurrentViewer(id)) return;
    if (followerTarget && !isOnListPage(followerTarget)) return setProg('请在本人关注者页开始扫描');
    const run = crypto.randomUUID();
    const token = ++SC.token;
    Object.assign(SC, { id, run, t0: Date.now(), stopping: false, note: '', direction: null, background: null });
    setScanningUI(true);
    R.stopBtn.disabled = true;
    try {
      const state = await changeAccountState(id, (st) => {
        st.scans[direction] = { id: run, at: SC.t0, completeAt: st.scans[direction]?.completeAt || 0 };
      });
      if (!state) return;
      const handle = followerTarget ? followerTarget.split('/')[1] : getMyHandle();
      const domTotal = handle ? readRelationshipCount(handle, direction) : 0;
      const expectFollowerUsers = !!followerTarget && (domTotal > 0 || hasVisibleFollowers());
      Object.assign(SC, {
        direction, count: 0, total: domTotal || (followerTarget ? 0 : state.lastCount), confirmed: new Set(),
        newCount: 0, previous: new Set(state.nonFollowback.map((u) => u.id)),
      });
      R.stopBtn.disabled = false;
      setProg(direction === 'following' ? '正在扫描未回关我的账号…' : '正在扫描待我回关的账号…');
      drawProgress();

      let result = await callPage('scan', {
        viewerId: id, direction, allowScroll: !!followerTarget, nativeOnly: !!followerTarget, listPath: followerTarget,
        expectTotal: SC.total, expectFollowerUsers, scanToken: token,
      });
      if (token !== SC.token) return;
      if (direction === 'following' && result.needScroll && handle && !SC.stopping && id === getViewerId()) {
        setProg('正在后台读取 X 名单页…');
        SC.note = '正在后台读取 X 名单页…';
        const fallback = await scanInBackground(`/${handle}/following`, { viewerId: id, direction, expectTotal: SC.total });
        result = mergeScanResults(result, fallback);
      }
      if (token !== SC.token) return;
      if (id !== getViewerId() || result.accountChanged) {
        setScanningUI(false);
        await syncViewer();
        setProg('账号已切换，本次扫描已停止');
        return;
      }
      const outcome = scanOutcome(result, direction,
        expectFollowerUsers || !!result.visibleUsers || !!followerTarget && isOnListPage(followerTarget) && hasVisibleFollowers(), domTotal);
      const updated = await changeAccountState(id, (st) => {
        const scan = st.scans[direction];
        if (scan?.id !== run || token !== SC.token) return false;
        if (outcome.users) {
          if (direction === 'following') applyScan(st, outcome.users, outcome.state === 'complete', scan.at);
          else applyFollowerScan(st, outcome.users, outcome.state === 'complete', scan.at);
        }
        scan.outcome = { state: outcome.state, count: outcome.users?.length || 0, reason: outcome.reason };
        if (SC.stopping || result.aborted) scan.stopped = true;
        if (!scan.stopped && outcome.state === 'complete') scan.completeAt = scan.at;
      });
      if (updated) setProg(scanSummary(updated.scans[scanDirection()]));
      else if (id === getViewerId()) setProg('这个名单已在另一个标签页开始新的扫描');
    } catch {
      setProg('扫描失败，已保存的名单可继续查看');
    } finally {
      if (S.scanning && SC.id === id) setScanningUI(false);
    }
  }

  function readRelationshipCount(handle, direction) {
    const a = document.querySelector(`a[href="/${handle}/${direction}" i]`);
    const m = a && a.textContent.replace(/[,\s]/g, '').match(/^(\d+)/);
    return m ? Number(m[1]) : 0;
  }

  function hasVisibleFollowers() {
    return !!document.querySelector('[data-testid="UserCell"], main li[data-index] a[aria-hidden="true"][href][tabindex="-1"]');
  }

  function scanOutcome(result, direction, expectFollowerUsers, domTotal) {
    const users = Array.isArray(result.users) ? result.users : [];
    const following = direction === 'following';
    const endReached = result.endReached && !result.aborted && !SC.stopping;
    if (result.error) return { state: 'failed', reason: result.error };
    if (!users.length && !result.aborted && (result.visibleUsers || (following ? domTotal > 0 : expectFollowerUsers)))
      return { state: 'failed', reason: 'X 显示有账号，但未读到名单' };
    if (following && users.length >= 20 && !users.some((u) => u.followedBy === true))
      return { state: 'failed', reason: '无法确认回关状态' };
    const reason = result.pageChanged ? '已离开关注者页'
      : result.aborted || SC.stopping ? '已停止'
      : result.needScroll ? '请打开 X 个人资料页后重试'
      : result.mode === 'rendered' ? 'X 网页未确认名单末尾'
      : result.fastErr || '未读到名单末尾';
    if (endReached) return { state: 'complete', users };
    if (users.length) return { state: 'partial', users, reason };
    return { state: 'failed', reason };
  }

  function stopScan() {
    if (!S.scanning) return;
    SC.stopping = true;
    R.stopBtn.disabled = true;
    R.stopBtn.textContent = '正在停止…';
    SC.note = '正在停止，马上保存已读取的部分…';
    setProg(SC.note);
    const { id, run, direction, token, background } = SC;
    if (background) {
      stopBackgroundScan(background.job);
      setTimeout(() => {
        if (SC.background?.job !== background.job) return;
        stopBackgroundScan(background.job, true);
        background.done({ aborted: true, users: [] });
      }, 3000);
      return;
    }
    window.postMessage({ source: SRC_IN, type: 'stopScan' }, location.origin);
    setTimeout(async () => {
      if (!S.scanning || token !== SC.token) return;
      SC.token++;
      try {
        const state = await changeAccountState(id, (st) => {
          const scan = st.scans[direction];
          if (scan?.id !== run) return false;
          scan.stopped = true;
          if (!scan.outcome) scan.outcome = { state: 'failed', count: 0, reason: '已停止' };
        });
        if (state) setProg(scanSummary(state.scans[scanDirection()]));
      } catch {
        setProg('已停止扫描');
      } finally {
        setScanningUI(false);
      }
    }, 3000);
  }

  function mergeAccounts(previous, users, firstSeen, endReached, now) {
    const recorded = new Map((previous || []).map((u) => [u.id, u]));
    const updated = endReached ? new Map() : new Map(recorded);
    for (const u of users) {
      const { id, name, screen_name, avatar, followers, blue, verifiedType, followedBy, following, followingCount, interstitial } = u;
      const previousRecord = recorded.get(id);
      const firstSeenAt = firstSeen[id] ?? previousRecord?.firstSeenAt ?? now;
      firstSeen[id] = firstSeenAt;
      updated.set(id, {
        id, name, screen_name, avatar, followers, blue, verifiedType, followedBy, following, followingCount, interstitial,
        firstSeenAt, bio: previousRecord?.bio,
        followRequestSent: following !== true && (u.followRequestSent ?? previousRecord?.followRequestSent),
      });
    }
    return [...updated.values()];
  }

  function applyFollowerScan(st, users, endReached, now) {
    const oldAccounts = st.followerAccounts || [];
    const followerByHandle = new Map(oldAccounts.map((u) => [u.screen_name?.toLowerCase(), u]));
    const followingByHandle = new Map((st.followingAccounts || []).map((u) => [u.screen_name?.toLowerCase(), u]));
    const replaced = new Map();
    const current = users.map((u) => {
      const handle = u.screen_name?.toLowerCase();
      const saved = followerByHandle.get(handle);
      const fromPage = u.id.startsWith('handle:');
      const id = fromPage ? followingByHandle.get(handle)?.id ?? saved?.id ?? u.id : u.id;
      if (saved?.id.startsWith('handle:') && saved.id !== id) {
        replaced.set(saved.id, id);
        st.followerFirstSeen[id] ??= st.followerFirstSeen[saved.id] ?? saved.firstSeenAt;
      }
      return { ...u, id, followers: u.followers ?? saved?.followers ?? null, followedBy: true };
    });
    const previous = oldAccounts.map((u) => replaced.has(u.id) ? { ...u, id: replaced.get(u.id) } : u);
    st.followerAccounts = mergeAccounts(previous, current, st.followerFirstSeen, endReached, now);
    const confirmed = new Set(current.map((user) => user.id));
    const confirmedHandles = new Set(current.map((user) => user.screen_name?.toLowerCase()).filter(Boolean));
    for (const user of st.followingAccounts || []) {
      const found = confirmed.has(user.id) || confirmedHandles.has(user.screen_name?.toLowerCase());
      if (!found && !endReached) continue;
      user.followedBy = found;
      observeFollowback(st, user, now);
    }
    st.unknown = (st.followingAccounts || []).filter((u) => u.followedBy == null).length;
  }

  function applyScan(st, users, endReached, now) {
    applyCountCache(st, users);
    const cur = new Map(users.map((u) => [u.id, u]));
    if (!endReached) {
      const saved = new Map((st.followingAccounts || []).map((user) => [user.id, user]));
      for (const [id, user] of cur)
        if (user.followedBy == null) cur.set(id, { ...user, followedBy: saved.get(id)?.followedBy ?? null });
    }
    st.followingAccounts = mergeAccounts(st.followingAccounts, cur.values(), st.followingFirstSeen, endReached, now);
    st.followingAccountsComplete = endReached;
    for (const user of users) observeFollowback(st, user, now);
    if (endReached) {
      for (const id of Object.keys(st.unfollowers))
        if (!cur.has(id)) delete st.unfollowers[id];
    }
    st.unknown = st.followingAccounts.filter((u) => u.followedBy == null).length;
    st.lastCount = st.followingAccounts.length;
  }

  function observeFollowback(st, user, now) {
    const { id, followedBy } = user;
    const observations = st.nonFollowbackObservations;
    if (followedBy === true) {
      st.mutual[id] = 1;
      delete st.unfollowers[id];
      delete observations[id];
    } else if (followedBy === false) {
      if (st.mutual[id] || st.unfollowers[id])
        st.unfollowers[id] = { ...user, detectedAt: st.unfollowers[id]?.detectedAt ?? now };
      const previous = observations[id];
      observations[id] = {
        firstAt: previous?.firstAt ?? now,
        lastAt: Math.max(previous?.lastAt ?? now, now),
      };
    }
  }

  // ---------- 取关与回关 ----------
  function isCurrentViewer(id = viewerId) {
    if (id === viewerId && id === getViewerId()) return true;
    setProg('账号已切换，请重新打开清单');
    return false;
  }

  async function doUnfollow(u, owner) {
    let r = await callPage('unfollow', { id: u.id });
    if (!isCurrentViewer(owner)) return { accountChanged: true };
    if (!r.ok) {
      S.rowStatus[u.id] = { text: `接口失败(${r.error})，改用页面方式…` };
      render();
      r = await chrome.runtime
        .sendMessage({ type: 'unfollowViaTab', id: u.id, screen_name: u.screen_name, origin: location.origin })
        .catch((e) => ({ ok: false, error: String(e) }));
    }
    if (!isCurrentViewer(owner)) return { accountChanged: true };
    if (r?.ok) {
      await changeAccountState(owner, (st) => {
        delete st.unfollowers[u.id];
        delete st.mutual[u.id];
        if (st.followingAccounts) st.followingAccounts = st.followingAccounts.filter((x) => x.id !== u.id);
        for (const follower of st.followerAccounts || [])
          if (follower.id === u.id || follower.id.startsWith('handle:') && follower.screen_name?.toLowerCase() === u.screen_name?.toLowerCase())
            follower.following = false;
        st.lastCount = Math.max(0, st.lastCount - 1);
      });
    }
    return r;
  }

  async function doFollow(u, owner) {
    const result = await callPage('follow', { id: u.id, screenName: u.screen_name, viewerId: owner });
    if (result.accountChanged || !isCurrentViewer(owner)) return { accountChanged: true };
    if (!result.ok) return result;

    const updated = await changeAccountState(owner, (st) => {
      const now = Date.now();
      const { id, requested } = result;
      const followedBy = result.followedBy ?? true;
      const sameFollower = (follower) => follower.id === id || follower.id === u.id;
      const followers = st.followerAccounts || [];
      if (followedBy) {
        st.followerFirstSeen[id] ??= st.followerFirstSeen[u.id] ?? u.firstSeenAt ?? now;
        st.followerAccounts = followers.map((follower) => sameFollower(follower)
          ? { ...follower, id, following: !requested, followRequestSent: requested }
          : follower);
      } else {
        st.followerAccounts = followers.filter((follower) => !sameFollower(follower));
      }
      if (requested) return;

      const { firstSeenAt, ...account } = u;
      const following = st.followingAccounts || [];
      const existing = following.find((row) => row.id === id);
      const user = { ...account, ...existing, id, followedBy, following: true, followRequestSent: false };
      st.followingAccounts = existing ? following.map((row) => row.id === id ? user : row) : [user, ...following];
      st.followingFirstSeen[id] ??= now;
      st.lastCount = st.followingAccounts.length;
      st.unknown = st.followingAccounts.filter((row) => row.followedBy == null).length;
      observeFollowback(st, user, now);
    });
    return updated ? result : { accountChanged: true };
  }

  async function bulkChange() {
    if (S.scanning) return;
    if (S.bulk) {
      S.stopBulk = true;
      updateFoot();
      return;
    }
    if (!isCurrentViewer()) return;
    const owner = viewerId;
    const follow = S.tab === 'followback';
    const action = follow ? '回关' : '取关';
    const selected = selectedAccounts();
    if (!selected.length) return setProg(`先勾选要${action}的账号`);
    if (!confirm(`确定${action}选中的 ${selected.length} 个账号？\n每个之间会间隔 ${DELAY_MIN / 1000}-${DELAY_MAX / 1000} 秒，过程中可以随时停止。`)) return;

    S.bulk = true;
    S.stopBulk = false;
    hideCard(true);
    render();
    try {
      await withRelationshipWork(owner, 'exclusive', async () => {
        const st = await load(owner);
        if (!isCurrentViewer(owner)) return;
        S.st = st;
        const candidates = new Map(accountList(S.tab).map((u) => [u.id, u]));
        const list = selected.map((u) => candidates.get(u.id)).filter(Boolean);
        if (!list.length) return setProg('所选账号的状态已更新，请重新勾选');
        await runBulkChange(list, owner, action, follow ? doFollow : doUnfollow);
      }, '这个账号正在另一个标签页扫描或执行批量操作');
    } catch {
      setProg(`${action}已中断，请重新扫描确认最新状态`);
    } finally {
      S.bulk = false;
      render();
    }
  }

  async function runBulkChange(list, owner, action, change) {
    let ok = 0;
    let fail = 0;
    let requested = 0;
    let unconfirmed = 0;
    let consecutiveFailures = 0;
    let reason = '';
    for (let i = 0; i < list.length && !S.stopBulk; i++) {
      if (!isCurrentViewer(owner)) return;
      const u = list[i];
      setProg(`${action}中 ${i + 1}/${list.length} · 成功 ${ok - requested} · 失败 ${fail}`);
      S.rowStatus[u.id] = { text: `${action}中…` };
      render();
      const result = await change(u, owner);
      if (result?.accountChanged) return setProg(`账号已切换，本次${action}已停止`);
      if (result?.ok) {
        ok++;
        consecutiveFailures = 0;
        if (result.requested) requested++;
        S.sel.delete(u.id);
        delete S.rowStatus[u.id];
      } else if (result?.unconfirmed) {
        unconfirmed++;
        consecutiveFailures = 0;
        S.sel.delete(u.id);
        S.rowStatus[u.id] = { text: '待确认，可重新扫描' };
      } else {
        fail++;
        consecutiveFailures++;
        S.rowStatus[u.id] = { text: '失败：' + (result?.error || '未知错误'), err: true };
      }
      render();
      if (result?.status === 429 || result?.status === 401) {
        reason = result.status === 429 ? 'X 已限流' : 'X 登录状态已失效';
        break;
      }
      if (consecutiveFailures >= 3 && ok === 0) {
        reason = '连续失败';
        break;
      }
      if (i < list.length - 1 && !S.stopBulk) await sleep(DELAY_MIN + Math.random() * (DELAY_MAX - DELAY_MIN));
    }
    if (S.stopBulk) reason ||= '手动停止';
    const remaining = list.length - ok - fail - unconfirmed;
    const counts = [`成功 ${ok - requested}`, `失败 ${fail}`];
    if (requested) counts.push(`待对方批准 ${requested}`);
    if (unconfirmed) counts.push(`待确认 ${unconfirmed}`);
    if (remaining) counts.push(`未处理 ${remaining}`);
    setProg(`${action}${reason ? `已停止（${reason}）` : '完成'} · ${counts.join(' · ')}`);
  }

  // ---------- 启动 ----------
  function takeFollowerScanIntent() {
    try {
      const raw = sessionStorage.getItem(FOLLOWER_SCAN_KEY);
      sessionStorage.removeItem(FOLLOWER_SCAN_KEY);
      const intent = JSON.parse(raw);
      if (typeof intent?.target === 'string' && /^\/[a-z0-9_]{1,15}\/followers$/i.test(intent.target)) return intent;
    } catch {}
    return null;
  }

  async function init() {
    const settings = await Promise.resolve().then(() => chrome.runtime.sendMessage({ type: 'xmfBackgroundScanSettings' })).catch(() => null);
    if (settings?.ok && settings.job) {
      workerJob = settings.job;
      await runScanWorker(settings).catch(() => {});
      return;
    }
    const intent = takeFollowerScanIntent();
    for (let i = 0; i < 40 && !getViewerId(); i++) await sleep(500);
    if (!(await syncViewer())) return;

    const openPanel = () => {
      if (!root.isConnected) {
        document.body.append(root);
        chrome.storage.local.get('xmf_dock_y').then(({ xmf_dock_y }) =>
          placeDock(typeof xmf_dock_y === 'number' ? xmf_dock_y * window.innerHeight : null)
        );
      }
      return togglePanel(true);
    };
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (msg?.type === 'xFollowListOpen') {
        openPanel();
        sendResponse({ opened: true });
        return;
      }
      if (!SC.background || msg?.job !== SC.background.job) return;
      if (msg.type === 'xmfBackgroundScanResult') SC.background.done(msg.result);
      else if (msg.type === 'xmfBackgroundScanProgress') onScanProgress({ ...msg.progress, scanToken: SC.token });
    });
    chrome.storage.onChanged?.addListener((changes) => {
      const id = viewerId;
      if (!changes[skey(id)] || id !== getViewerId() || S.scanning || S.bulk) return;
      load(id).then((st) => {
        if (id !== viewerId || id !== getViewerId() || S.scanning || S.bulk) return;
        S.st = st;
        setProg(scanSummary(st.scans[scanDirection()]));
        render();
      }).catch(() => {});
    });

    const url = new URL(location.href);
    if (url.searchParams.has(OPEN_PARAM)) {
      url.searchParams.delete(OPEN_PARAM);
      history.replaceState(history.state, '', url);
      openPanel();
    }
    if (intent?.id === viewerId && isOnListPage(intent.target)) {
      setTab('followback');
      if ([...R.sort.options].some((option) => option.value === intent.sort)) R.sort.value = S.sort = intent.sort;
      if (typeof intent.query === 'string') {
        R.query.value = intent.query;
        S.q = intent.query.trim().replace(/^@/, '').toLowerCase();
      }
      if (Array.isArray(intent.selection)) S.sel = new Set(intent.selection);
      await openPanel();
      await startScan(intent);
    }
  }
  init();
})();
