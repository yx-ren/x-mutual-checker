importScripts('background-scan.js');

// 兜底取关：接口取关失败时，在后台标签页打开对方主页，由 content.js 自动点击“取消关注”
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'unfollowViaTab') {
    unfollowViaTab(msg).then(sendResponse);
    return true;
  }
});

async function unfollowViaTab({ id, screen_name, origin }) {
  const key = 'xmf_tab_' + id;
  await chrome.storage.local.remove(key);
  const base = origin || 'https://x.com';
  const tab = await chrome.tabs.create({
    url: `${base}/${encodeURIComponent(screen_name)}?x_follow_list_unfollow=${encodeURIComponent(id)}`,
    active: false,
  });
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => done({ ok: false, error: '页面操作超时' }), 30000);
    function onChange(changes, area) {
      if (area === 'local' && changes[key] && changes[key].newValue) done(changes[key].newValue);
    }
    function done(r) {
      clearTimeout(timer);
      chrome.storage.onChanged.removeListener(onChange);
      resolve(r);
    }
    chrome.storage.onChanged.addListener(onChange);
  });
  try {
    await chrome.tabs.remove(tab.id);
  } catch {}
  await chrome.storage.local.remove(key);
  return result;
}

function panelUrl(url) {
  const target = new URL(url);
  target.searchParams.set('x_follow_list_open', '1');
  return target.href;
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!/^https:\/\/(x|twitter)\.com\//.test(tab.url || '')) {
    await chrome.tabs.create({ url: panelUrl('https://x.com/home') });
    return;
  }

  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'xFollowListOpen' });
  } catch {
    // 刚安装扩展时，已经打开的 X 标签页还没有加载页面脚本。
    await chrome.tabs.update(tab.id, { url: panelUrl(tab.url) });
  }
});
