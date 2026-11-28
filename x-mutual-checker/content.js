// 运行在扩展隔离环境：界面面板、历史记录（chrome.storage）、与 inject.js 通信
(() => {
  if (window.top !== window) return;

  const SRC_IN = 'x-follow-list-content';
  const SRC_OUT = 'x-follow-list-page';
  const OPEN_PARAM = 'x_follow_list_open';
  const AUTO_SCAN_KEY = 'x_follow_list_autoscan';
  const DELAY_MIN = 3000; // 批量取关间隔（毫秒），别调太小，避免被 X 风控
  const DELAY_MAX = 7000;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 兜底取关的后台标签页：自动点“正在关注 → 取消关注”
  const autoId = new URLSearchParams(location.search).get('x_follow_list_unfollow');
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
    const m = document.cookie.match(/(?:^|;\s*)twid=([^;]+)/);
    if (!m) return null;
    const mm = decodeURIComponent(m[1]).match(/u=(\d+)/);
    return mm ? mm[1] : null;
  }
  function getMyHandle() {
    const a = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    return a ? a.getAttribute('href').replace(/^\//, '') : null;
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
      onScanProgress(d);
    }
  });

  // ---------- 存储 ----------
  let viewerId = null;
  const skey = () => 'xmf_' + viewerId;
  const nfbBlueKey = () => `${skey()}_nfb_only_blue`;
  async function load() {
    const r = await chrome.storage.local.get(skey());
    return Object.assign(
      { mutual: {}, unfollowers: {}, ignored: {}, counts: {}, nonFollowback: [], nonFollowbackObservations: {}, lastScanAt: 0, lastCount: 0, unknown: 0 },
      r[skey()] || {}
    );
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
  const save = (st = S.st) => chrome.storage.local.set({ [skey()]: st });

  // ---------- 状态 ----------
  const S = {
    st: null,
    tab: 'unf',
    kind: 'real',
    onlyBlue: { unf: true, nfb: false },
    nfbSort: 'asc',
    q: '',
    sel: new Set(),
    rowStatus: {},
    scanning: false,
    bulk: false,
    stopBulk: false,
  };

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
          h('div', null, h('div', { class: 'xmf-title' }, 'X 关注清单'), ref('sub', h('div', { class: 'xmf-sub' }))),
          h('button', { class: 'xmf-x', title: '关闭', onclick: () => togglePanel(false) }, '×')
        ),
        h(
          'div',
          { class: 'xmf-bar' },
          ref('scanBtn', h('button', { class: 'xmf-btn pri', onclick: () => startScan() }, '开始扫描')),
          ref('stopBtn', h('button', { class: 'xmf-btn danger', hidden: true, onclick: () => stopScan() }, '停止扫描')),
          ref('prog', h('span', { class: 'xmf-prog' }))
        ),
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
          'div',
          { class: 'xmf-tabs' },
          ref('tabUnf', h('button', { class: 'on', onclick: () => setTab('unf') }, '取关了我 ', ref('cUnf', h('b', null, '0')))),
          ref('tabNfb', h('button', { onclick: () => setTab('nfb') }, '未回关 ', ref('cNfb', h('b', null, '0'))))
        ),
        ref(
          'kinds',
          h(
            'div',
            { class: 'xmf-kinds' },
            ref('kindReal', h('button', { class: 'on', onclick: () => setKind('real') }, '真的取关 ', ref('cReal', h('b', null, '0')))),
            ref(
              'kindOdd',
              h(
                'button',
                { onclick: () => setKind('odd'), title: '账号被 X 限制，或对方清空了关注，不是主动取关' },
                '账号异常 ',
                ref('cOdd', h('b', null, '0'))
              )
            )
          )
        ),
        h(
          'div',
          { class: 'xmf-tools' },
          h(
            'label',
            null,
            ref(
              'blue',
              h('input', {
                type: 'checkbox',
                checked: true,
                onchange: async (e) => {
                  const checked = e.target.checked;
                  S.onlyBlue[S.tab] = checked;
                  resetPaging();
                  render();
                  if (S.tab === 'nfb') {
                    try {
                      await chrome.storage.local.set({ [nfbBlueKey()]: checked });
                    } catch {
                      setProg('筛选已生效，未能保存“仅蓝V”设置');
                    }
                  }
                },
              })
            ),
            ' 仅蓝V'
          ),
          h('input', {
            class: 'xmf-q',
            placeholder: '搜索名称 / 用户名',
            oninput: (e) => {
              S.q = e.target.value.trim().toLowerCase();
              resetPaging();
              render();
            },
          }),
          ref(
            'nfbSort',
            h(
              'select',
              {
                class: 'xmf-sort', hidden: true, 'aria-label': '未回关排序',
                onchange: (e) => {
                  S.nfbSort = e.target.value;
                  resetPaging();
                  render();
                },
              },
              h('option', { value: 'asc' }, '粉丝从少到多'),
              h('option', { value: 'desc' }, '粉丝从多到少'),
              h('option', { value: 'time-desc' }, '未回关时长从长到短'),
              h('option', { value: 'time-asc' }, '未回关时长从短到长')
            )
          )
        ),
        ref('hint', h('div', { class: 'xmf-hint' })),
        ref(
          'quickSelect',
          h(
            'div',
            { class: 'xmf-quick-select', hidden: true },
            [10, 30, 50].map((limit) => h(
              'button',
              {
                class: 'xmf-btn sm',
                title: '按当前筛选和排序勾选，跳过缺少当前排序数据的账号',
                onclick: () => selectFirstAccounts(limit),
              },
              `选前 ${limit} 人`
            )),
            h(
              'form',
              {
                class: 'xmf-custom-select',
                onsubmit: (e) => {
                  e.preventDefault();
                  selectFirstAccounts(R.customCount.valueAsNumber);
                },
              },
              ref('customCount', h('input', {
                class: 'xmf-count', type: 'number', inputmode: 'numeric',
                min: 1, max: Number.MAX_SAFE_INTEGER, step: 1, required: true,
                placeholder: '自定义', 'aria-label': '自定义勾选人数',
              })),
              h('button', { class: 'xmf-btn sm', type: 'submit' }, '勾选')
            )
          )
        ),
        ref('list', h('div', { class: 'xmf-list' })),
        h(
          'div',
          { class: 'xmf-foot' },
          h(
            'label',
            null,
            ref('all', h('input', { type: 'checkbox', onchange: (e) => selectAll(e.target.checked) })),
            ' 全选'
          ),
          ref('selN', h('span', { class: 'xmf-seln' })),
          h('div', { class: 'xmf-sp' }),
          h('button', { class: 'xmf-btn', onclick: () => exportCsv() }, '导出CSV'),
          ref('bulkBtn', h('button', { class: 'xmf-btn danger', onclick: () => bulkUnfollow() }, '取关选中'))
        )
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
    R.prog.textContent = t || '';
  }

  function togglePanel(force) {
    const show = force === undefined ? R.panel.hidden : force;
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
    S.tab = t;
    S.sel.clear();
    R.tabUnf.classList.toggle('on', t === 'unf');
    R.tabNfb.classList.toggle('on', t === 'nfb');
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

  function setKind(k) {
    S.kind = k;
    S.sel.clear();
    R.kindReal.classList.toggle('on', k === 'real');
    R.kindOdd.classList.toggle('on', k === 'odd');
    resetPaging();
    render();
  }

  function baseList(tab) {
    const st = S.st;
    const src = tab === 'unf' ? Object.values(st.unfollowers) : st.nonFollowback;
    return src.filter((u) => !st.ignored[u.id] && (!S.onlyBlue[tab] || u.blue));
  }

  function nonFollowbackDuration(id) {
    const record = S.st.nonFollowbackObservations[id];
    return record ? Math.max(0, record.lastAt - record.firstAt) : null;
  }

  function nfbSortValue(u) {
    return S.nfbSort.startsWith('time-') ? nonFollowbackDuration(u.id) : u.followers;
  }

  function currentList() {
    let list = baseList(S.tab);
    if (S.tab === 'unf') list = list.filter((u) => (S.kind === 'odd' ? !isReal(u) : isReal(u)));
    if (S.q)
      list = list.filter(
        (u) => (u.name || '').toLowerCase().includes(S.q) || (u.screen_name || '').toLowerCase().includes(S.q)
      );
    if (S.tab === 'unf') return list.sort((a, b) => (b.detectedAt || 0) - (a.detectedAt || 0));
    const direction = S.nfbSort.endsWith('desc') ? -1 : 1;
    return list.sort((a, b) => {
      const aValue = nfbSortValue(a);
      const bValue = nfbSortValue(b);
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
    const handle = getMyHandle();
    R.sub.textContent =
      (handle ? '@' + handle + ' · ' : '') +
      (st.lastScanAt ? `上次扫描 ${fmtDate(st.lastScanAt)} · 关注 ${st.lastCount}` : '还没扫描过');
    const unfAll = baseList('unf');
    const realN = unfAll.filter(isReal).length;
    R.cUnf.textContent = realN;
    R.cReal.textContent = realN;
    R.cOdd.textContent = unfAll.length - realN;
    R.kinds.hidden = S.tab !== 'unf';
    R.cNfb.textContent = baseList('nfb').length;
    R.blue.checked = S.onlyBlue[S.tab];
    R.nfbSort.hidden = S.tab !== 'nfb';
    R.quickSelect.hidden = S.tab !== 'nfb';

    let hint = '';
    if (S.tab === 'unf') {
      if (!st.lastScanAt) hint = '首次使用：先扫描一次，记录下当前和你互关的人。以后再扫描，就会列出“曾经互关、后来取关了你”的账号。';
      else if (!Object.keys(st.unfollowers).length)
        hint = `已记录 ${Object.keys(st.mutual).length} 个互关账号作为基线。目前没发现取关你的人，隔几天再扫一次。想马上清理可以看“未回关”。`;
      else if (S.kind === 'odd')
        hint =
          '这些账号曾经和你互关，现在不再关注你，但不是主动取关：「账号受限」是被 X 限制了（主页显示「此账号暂时受限」），「关注数为 0」是对方清空了全部关注，通常也是账号出了问题。账号恢复后可能会重新关注你，一般不用急着取关。';
    } else {
      const all = st.nonFollowback.filter((u) => !st.ignored[u.id]);
      hint = `你关注了、但目前没有关注你的账号（包括从来没回关的）：共 ${all.length} 个，其中蓝V ${all.filter((u) => u.blue).length} 个。${S.onlyBlue.nfb ? '当前只显示蓝V，取消勾选“仅蓝V”可看全部。' : ''}`;
    }
    if (st.lastScanAt) hint += ' 结果已保存，打开面板就能看，不用每次都重新扫描。';
    if (st.lastCount && st.unknown > st.lastCount * 0.5)
      hint += ' ⚠ 有大量账号无法判断是否关注你，X 可能改了接口，结果可能不准。';
    R.hint.textContent = hint;
    R.hint.hidden = !hint;

    const list = currentList();
    S.list = list;
    const ids = new Set(list.map((u) => u.id));
    for (const id of [...S.sel]) if (!ids.has(id)) S.sel.delete(id);

    const shown = list.slice(0, S.limit || PAGE);
    S.shown = shown;
    rowMeta.clear();
    const kids = shown.length
      ? shown.map(row)
      : [h('div', { class: 'xmf-empty' }, st.lastScanAt ? '没有符合条件的账号' : '点击“开始扫描”')];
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
    const list = S.list || [];
    R.selN.textContent = S.sel.size ? `已选 ${S.sel.size}` : '';
    R.all.checked = list.length > 0 && S.sel.size === list.length;
    R.all.disabled = S.scanning;
    R.bulkBtn.disabled = S.scanning;
    const disabled = S.bulk || S.scanning || !list.some((u) => Number.isFinite(nfbSortValue(u)));
    for (const button of R.quickSelect.querySelectorAll('button')) button.disabled = disabled;
    R.customCount.disabled = disabled;
  }

  function metaText(u) {
    const parts = [
      u.followers != null ? fmtNum(u.followers) + ' 粉丝' : '粉丝数未知',
    ];
    if (u.detectedAt) parts.push('发现于 ' + fmtDate(u.detectedAt));
    if (S.tab === 'nfb') {
      const duration = nonFollowbackDuration(u.id);
      if (Number.isFinite(duration)) parts.push(formatNonFollowbackDuration(duration));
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
    if (S.tab !== 'unf') return null;
    const st = accountState(u);
    if (st === 'restricted')
      return h('span', { class: 'xmf-tag warn', title: 'X 已限制该账号，主页会显示「此账号暂时受限」' }, '账号受限');
    if (st === 'cleared') return h('span', { class: 'xmf-tag', title: '对方现在不关注任何人，可能是账号被处理或清空了关注' }, '关注数为 0');
    return null;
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
        checked: S.sel.has(u.id),
        disabled: S.scanning,
        onchange: (e) => {
          e.target.checked ? S.sel.add(u.id) : S.sel.delete(u.id);
          updateFoot();
        },
      }),
      h('img', { class: 'xmf-av', 'data-uid': u.id, src: u.avatar || '', loading: 'lazy', decoding: 'async', alt: '' }),
      h(
        'div',
        { class: 'xmf-info' },
        h(
          'div',
          { class: 'xmf-name' },
          h('span', { class: 'xmf-nm', 'data-uid': u.id }, u.name || u.screen_name),
          u.blue ? h('span', { class: 'xmf-badge' + (u.verifiedType === 'Business' ? ' gold' : ''), title: '已认证' }, '✓') : null,
          stateTag(u)
        ),
        h('a', { class: 'xmf-handle', 'data-uid': u.id, href: '/' + u.screen_name, target: '_blank', rel: 'noopener' }, '@' + u.screen_name),
        h(
          'div',
          { class: 'xmf-meta' },
          meta,
          status ? h('span', { class: 'xmf-rs' + (status.err ? ' err' : '') }, ' · ' + status.text) : null
        )
      ),
      h(
        'div',
        { class: 'xmf-acts' },
        h('button', { class: 'xmf-btn sm danger', disabled: S.bulk || S.scanning, onclick: () => unfollowSingle(u) }, '取关'),
        h('button', { class: 'xmf-btn sm', disabled: S.scanning, title: '以后不再显示', onclick: () => ignore(u) }, '忽略')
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
    const hit = KNOWN.get(u.id);
    if (hit && !(hit instanceof Promise)) return fillKnown(box, hit);
    const p = hit || callPage('knownFollowers', { id: u.id });
    KNOWN.set(u.id, p);
    p.then((k) => {
      KNOWN.set(u.id, k.ok ? k : undefined);
      if (box.isConnected) fillKnown(box, k);
    });
  }
  // 简介：以前的扫描没存简介，悬停时读一次他的资料补上，顺便更新粉丝数，存回本地
  const PROFILE = new Map();
  let profileSaveTimer = 0;
  function loadProfile(u) {
    if (u.bio !== undefined || PROFILE.has(u.id)) return;
    const p = callPage('userProfile', { screenName: u.screen_name });
    PROFILE.set(u.id, p);
    p.then((r) => {
      if (!r.ok) return;
      const f = r.user;
      for (const x of [S.st.unfollowers[u.id], ...S.st.nonFollowback.filter((y) => y.id === u.id), u])
        if (x) {
          x.bio = f.bio || '';
          if (f.followers != null) x.followers = f.followers;
          if (f.followingCount != null) x.followingCount = f.followingCount;
          if (f.avatar) x.avatar = f.avatar;
        }
      clearTimeout(profileSaveTimer);
      profileSaveTimer = setTimeout(() => {
        // 扫描保存前仍显示旧名单，资料补查不能把它重新写回存储。
        if (!S.scanning) save();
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
        h('a', { href: url, target: '_blank', rel: 'noopener' }, h('img', { class: 'xmf-hc-av', src: bigAvatar(u.avatar), alt: '' })),
        h(
          'button',
          {
            class: 'xmf-hc-follow',
            disabled: S.bulk,
            onclick: () => {
              hideCard(true);
              unfollowSingle(u);
            },
          },
          h('span', { class: 'on' }, '正在关注'),
          h('span', { class: 'off' }, '取消关注')
        )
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

  function selectAll(on) {
    selectUsers(on ? S.list || currentList() : []);
  }

  function selectFirstAccounts(limit) {
    const users = currentList().filter((u) => Number.isFinite(nfbSortValue(u))).slice(0, limit);
    R.list.scrollTop = 0;
    selectUsers(users);
  }

  function selectUsers(users) {
    S.sel = new Set(users.map((u) => u.id));
    render();
  }

  async function ignore(u) {
    S.st.ignored[u.id] = 1;
    S.sel.delete(u.id);
    await save();
    render();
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
    if (!S.scanning) return;
    const { count, total, t0 } = SC;
    const el = Date.now() - t0;
    const pct = total ? Math.min(99, Math.floor((count / total) * 100)) : 0;
    R.pfill.style.width = total ? pct + '%' : '';
    R.pbar.classList.toggle('indet', !total);
    let txt = total ? `已读取 ${count} / ${total}（${pct}%）` : `已读取 ${count} 个`;
    txt += ` · 用时 ${fmtDur(el)}`;
    if (total && count > 20 && count < total) txt += ` · 预计还要 ${fmtDur((el / count) * (total - count))}`;
    R.ptext.textContent = txt;
    R.scanCounts.textContent = `已确认未回关 ${SC.confirmed.size} 人 · 本次新发现 ${SC.newCount} 人`;
    setFabProgress(total ? pct : null, count);
    if (SC.note) setProg(SC.note);
  }

  function onScanProgress(d) {
    if (!S.scanning || d.scanToken !== SC.token) return;
    SC.count = d.count || 0;
    if (d.total) SC.total = d.total;
    SC.note = d.note || '';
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

  async function startScan() {
    if (S.scanning || S.bulk) return;
    const handle = getMyHandle();
    if (!handle) return setProg('没识别到你的账号，等页面加载完再试');
    const target = '/' + handle + '/following';
    const onFollowingPage = location.pathname.toLowerCase() === target.toLowerCase();
    const token = ++SC.token;
    // 进度条的总数：用上次扫描的关注数估算，在自己主页上能读到准确值
    const domTotal = readFollowingCount(handle);
    Object.assign(SC, {
      t0: Date.now(), count: 0, total: domTotal || S.st.lastCount || 0, note: '',
      confirmed: new Set(), newCount: 0, previous: new Set(S.st.nonFollowback.map((u) => u.id)),
    });
    setScanningUI(true);
    setProg('正在读取关注列表…');
    drawProgress();
    // 快速模式在任何页面都能用；只有快速模式失败时才需要去关注页滚动
    const r = await callPage('scan', { viewerId, allowScroll: onFollowingPage, expectTotal: SC.total, scanToken: token });
    if (token !== SC.token) return; // 已经被强制停止，结果作废
    SC.token++;
    if (r.needScroll) {
      setScanningUI(false);
      sessionStorage.setItem(AUTO_SCAN_KEY, '1');
      setProg('快速模式不可用（' + (r.fastErr || '未知原因') + '），正在打开关注页改用滚动读取…');
      setTimeout(() => (location.href = target), 800);
      return;
    }
    R.stopBtn.disabled = true;
    clearInterval(SC.timer);
    try {
      await finishScan(r, Date.now() - SC.t0);
    } catch {
      setProg('扫描结果保存失败，已保留上次名单');
    } finally {
      setScanningUI(false);
    }
  }

  function readFollowingCount(handle) {
    const a = document.querySelector(`a[href="/${handle}/following" i]`);
    const m = a && a.textContent.replace(/[,\s]/g, '').match(/^(\d+)/);
    return m ? Number(m[1]) : 0;
  }

  async function finishScan(r, elapsed) {
    if (r.error) return setProg(r.error);
    if (r.total) SC.total = r.total;
    const users = r.users || [];
    if (!users.length) return setProg(r.aborted ? '已停止，还没读到数据' : '没抓到关注数据，刷新页面后再试');
    const mutualN = users.filter((u) => u.followedBy === true).length;
    if (users.length >= 20 && mutualN === 0)
      return setProg('读取到的数据里看不出谁关注了你，X 可能改了接口，本次结果未保存，请把这个提示告诉开发者');
    const partial = !!r.aborted;
    const added = await applyScan(users, r.endReached && !partial, partial);
    const nfbN = users.filter((u) => u.followedBy === false).length;
    const modeTxt = r.mode === 'fast' ? '快速模式' : '滚动模式' + (r.fastErr ? '，快速模式不可用：' + r.fastErr : '');
    setProg(
      (partial ? `已停止，已保存读取到的 ${users.length} 个关注` : `扫描完成：关注 ${users.length}`) +
        `（互关 ${mutualN}，未回关 ${nfbN}），新发现 ${added} 个取关你的账号。用时 ${fmtDur(elapsed)}（${modeTxt}）` +
        (!partial && !r.endReached ? '。⚠ 可能没读到底，如果关注数和主页上差很多，请再扫一次' : '')
    );
    window.scrollTo(0, 0);
    if (added) setTab('unf');
  }

  function stopScan() {
    if (!S.scanning) return;
    R.stopBtn.disabled = true;
    R.stopBtn.textContent = '正在停止…';
    SC.note = '正在停止，马上保存已读取的部分…';
    setProg(SC.note);
    window.postMessage({ source: SRC_IN, type: 'stopScan' }, location.origin);
    // 兜底：3 秒还没停下就直接结束界面上的扫描状态
    const token = SC.token;
    setTimeout(() => {
      if (S.scanning && token === SC.token) {
        SC.token++;
        setScanningUI(false);
        setProg('已停止');
      }
    }, 3000);
  }

  async function applyScan(users, endReached, partial) {
    const st = await load();
    const now = Date.now();
    applyCountCache(st, users);
    const cur = new Map(users.map((u) => [u.id, u]));
    let added = 0;

    // 曾经互关、现在仍在我的关注里、但对方已不再关注我 => 取关了我
    for (const id of Object.keys(st.mutual)) {
      const u = cur.get(id);
      if (u && u.followedBy === false && !st.unfollowers[id]) {
        st.unfollowers[id] = { ...u, detectedAt: now };
        added++;
      }
    }
    for (const id of Object.keys(st.unfollowers)) {
      const u = cur.get(id);
      if (u) {
        if (u.followedBy) delete st.unfollowers[id]; // 又关注回来了
        else st.unfollowers[id] = { ...st.unfollowers[id], ...u, detectedAt: st.unfollowers[id].detectedAt };
      } else if (endReached) delete st.unfollowers[id]; // 我已经不关注他了
    }
    const fresh = [];
    const observations = st.nonFollowbackObservations;
    for (const u of cur.values()) {
      if (u.followedBy === true) {
        st.mutual[u.id] = 1;
        delete observations[u.id];
      } else if (u.followedBy === false) {
        const previous = observations[u.id];
        observations[u.id] = {
          firstAt: previous?.firstAt ?? now,
          lastAt: Math.max(previous?.lastAt ?? now, now),
        };
        fresh.push(u);
      }
    }

    // 读到明确关系才更新观察时长。未读到底时，名单也保留未确认的旧记录。
    st.nonFollowback = endReached ? fresh : st.nonFollowback.filter((u) => cur.get(u.id)?.followedBy == null).concat(fresh);
    if (!partial) {
      st.unknown = users.filter((u) => u.followedBy == null).length;
      st.lastScanAt = now;
      st.lastCount = users.length;
    }
    await save(st);
    S.st = st;
    return added;
  }

  // ---------- 取关 ----------
  async function doUnfollow(u) {
    S.rowStatus[u.id] = { text: '取关中…' };
    render();
    let r = await callPage('unfollow', { id: u.id });
    if (!r.ok) {
      S.rowStatus[u.id] = { text: `接口失败(${r.error})，改用页面方式…` };
      render();
      r = await chrome.runtime
        .sendMessage({ type: 'unfollowViaTab', id: u.id, screen_name: u.screen_name, origin: location.origin })
        .catch((e) => ({ ok: false, error: String(e) }));
    }
    if (r && r.ok) {
      const st = S.st;
      delete st.unfollowers[u.id];
      delete st.mutual[u.id];
      st.nonFollowback = st.nonFollowback.filter((x) => x.id !== u.id);
      st.lastCount = Math.max(0, st.lastCount - 1);
      S.sel.delete(u.id);
      delete S.rowStatus[u.id];
      await save();
    } else {
      S.rowStatus[u.id] = { text: '失败：' + ((r && r.error) || '未知错误'), err: true };
    }
    render();
    return !!(r && r.ok);
  }

  async function unfollowSingle(u) {
    if (S.bulk || S.scanning) return;
    if (!confirm(`确定取关 @${u.screen_name}？`)) return;
    await doUnfollow(u);
  }

  async function bulkUnfollow() {
    if (S.scanning) return;
    if (S.bulk) {
      S.stopBulk = true;
      R.bulkBtn.textContent = '正在停止…';
      return;
    }
    const list = currentList().filter((u) => S.sel.has(u.id));
    if (!list.length) return setProg('先勾选要取关的账号');
    if (!confirm(`确定取关选中的 ${list.length} 个账号？\n每个之间会间隔 ${DELAY_MIN / 1000}-${DELAY_MAX / 1000} 秒，过程中可以随时停止。`))
      return;
    S.bulk = true;
    S.stopBulk = false;
    R.bulkBtn.textContent = '停止取关';
    updateFoot();
    let ok = 0;
    let fail = 0;
    for (let i = 0; i < list.length && !S.stopBulk; i++) {
      setProg(`取关中 ${i + 1}/${list.length}（成功 ${ok}，失败 ${fail}）`);
      (await doUnfollow(list[i])) ? ok++ : fail++;
      if (fail >= 3 && ok === 0) {
        setProg('连续失败，已暂停。可能被限流，过一会再试');
        break;
      }
      if (i < list.length - 1 && !S.stopBulk) await sleep(DELAY_MIN + Math.random() * (DELAY_MAX - DELAY_MIN));
    }
    if (!(fail >= 3 && ok === 0)) setProg(`取关完成：成功 ${ok}，失败 ${fail}${S.stopBulk ? '（已手动停止）' : ''}`);
    S.bulk = false;
    R.bulkBtn.textContent = '取关选中';
    render();
  }

  function exportCsv() {
    const list = currentList();
    if (!list.length) return setProg('当前列表为空');
    const STATE_TEXT = { real: '真的取关', restricted: '账号受限', cleared: '关注数为0' };
    const rows = [['名称', '用户名', '主页', '粉丝数', '蓝V', '状态', '发现时间']].concat(
      list.map((u) => [
        u.name,
        '@' + u.screen_name,
        location.origin + '/' + u.screen_name,
        u.followers,
        u.blue ? '是' : '否',
        S.tab === 'unf' ? STATE_TEXT[accountState(u)] : '未回关',
        u.detectedAt ? fmtDate(u.detectedAt) : '',
      ])
    );
    const csv = '﻿' + rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const a = h('a', {
      href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })),
      download: `x-${S.tab === 'unf' ? '取关了我' : '未回关'}-${fmtDate(Date.now()).slice(0, 10)}.csv`,
    });
    document.body.append(a);
    a.click();
    a.remove();
  }

  // ---------- 启动 ----------
  async function init() {
    for (let i = 0; i < 40 && !(viewerId = getViewerId()); i++) await sleep(500);
    if (!viewerId) return; // 未登录
    const key = nfbBlueKey();
    const [stored, preferences] = await Promise.all([load(), chrome.storage.local.get(key)]);
    S.st = fixZeroCounts(stored);
    S.onlyBlue.nfb = preferences[key] === true;

    const openPanel = () => {
      if (!root.isConnected) {
        document.body.append(root);
        chrome.storage.local.get('xmf_dock_y').then(({ xmf_dock_y }) =>
          placeDock(typeof xmf_dock_y === 'number' ? xmf_dock_y * window.innerHeight : null)
        );
      }
      togglePanel(true);
    };
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (msg?.type !== 'xFollowListOpen') return;
      openPanel();
      sendResponse({ opened: true });
    });

    const url = new URL(location.href);
    if (url.searchParams.has(OPEN_PARAM)) {
      url.searchParams.delete(OPEN_PARAM);
      history.replaceState(history.state, '', url);
      openPanel();
    }

    if (sessionStorage.getItem(AUTO_SCAN_KEY)) {
      sessionStorage.removeItem(AUTO_SCAN_KEY);
      openPanel();
      setProg('等待关注列表加载…');
      await waitFor('[data-testid="UserCell"]', 15000);
      await sleep(1000);
      startScan();
    }
  }
  init();
})();
