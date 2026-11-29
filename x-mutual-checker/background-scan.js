// 「我关注的」名单页兜底。调用方保留在当前标签页，临时标签页只读 X 网页。
const BG_SCAN_PREFIX = 'xmf_scan_job_';
const workerScanKey = (id) => 'xmf_scan_worker_' + id;

function backgroundJobKey(job) {
  return typeof job === 'string' && /^[a-f0-9-]{36}$/i.test(job) ? BG_SCAN_PREFIX + job : null;
}

async function closeScanTab(scan) {
  try {
    const tab = await chrome.tabs.get(scan.worker);
    const url = tab.pendingUrl || tab.url;
    if (!tab.active && (!url || url === 'about:blank' || url === scan.url))
      await chrome.tabs.remove(scan.worker);
  } catch {}
}

async function finishBackgroundScan(key, scan, result) {
  await chrome.storage.session.remove([key, workerScanKey(scan.worker)]);
  if (result) {
    await chrome.tabs.sendMessage(scan.owner, {
      type: 'xmfBackgroundScanResult', job: scan.job, result,
    }).catch(() => {});
  }
  await closeScanTab(scan);
}

async function startBackgroundScan(key, msg, sender) {
  const origin = new URL(sender.url).origin;
  const { direction } = msg;
  if (!/^https:\/\/(?:x|twitter)\.com$/.test(origin) ||
      direction !== 'following' ||
      !/^\/[a-z0-9_]{1,15}\/following$/i.test(msg.target) ||
      typeof msg.viewerId !== 'string' || !/^\d+$/.test(msg.viewerId)) return { ok: false };

  const url = new URL(msg.target, origin);
  const worker = await chrome.tabs.create({ windowId: sender.tab.windowId, url: 'about:blank', active: false });
  if (!worker?.id) return { ok: false };
  const scan = {
    job: msg.job, owner: sender.tab.id, worker: worker.id, url: url.href,
    settings: {
      viewerId: msg.viewerId, direction,
      expectTotal: Number.isFinite(msg.expectTotal) ? Math.max(0, msg.expectTotal) : 0,
    },
  };
  try {
    await chrome.storage.session.set({ [key]: scan, [workerScanKey(scan.worker)]: key });
    await chrome.tabs.get(scan.owner);
    await chrome.tabs.update(scan.worker, { url: scan.url });
    return { ok: true };
  } catch {
    await finishBackgroundScan(key, scan);
    return { ok: false };
  }
}

async function handleBackgroundScan(msg, sender) {
  if (sender.frameId !== 0 || !sender.tab || !sender.url) return { ok: false };
  if (msg.type === 'xmfBackgroundScanSettings') {
    const workerKey = workerScanKey(sender.tab.id);
    const { [workerKey]: key } = await chrome.storage.session.get(workerKey);
    if (!key) return { ok: false };
    const { [key]: scan } = await chrome.storage.session.get(key);
    if (scan?.worker !== sender.tab.id || sender.url !== scan.url) return { ok: false };
    return { ok: true, job: scan.job, ...scan.settings, stopping: !!scan.stopping };
  }
  const key = backgroundJobKey(msg.job);
  if (!key) return { ok: false };
  if (msg.type === 'xmfStartBackgroundScan') return startBackgroundScan(key, msg, sender);

  const { [key]: scan } = await chrome.storage.session.get(key);
  if (!scan) return { ok: false };
  if (msg.type === 'xmfStopBackgroundScan') {
    if (sender.tab.id !== scan.owner) return { ok: false };
    if (msg.close) {
      await finishBackgroundScan(key, scan);
    } else {
      scan.stopping = true;
      await chrome.storage.session.set({ [key]: scan });
      await chrome.tabs.sendMessage(scan.worker, { type: 'xmfStopScanWorker', job: scan.job }).catch(() => {});
    }
    return { ok: true };
  }
  if (sender.tab.id !== scan.worker || sender.url !== scan.url) return { ok: false };
  if (msg.type === 'xmfBackgroundScanProgress') {
    await chrome.tabs.sendMessage(scan.owner, {
      type: 'xmfBackgroundScanProgress', job: scan.job, progress: msg.progress,
    }).catch(() => {});
  } else if (msg.type === 'xmfBackgroundScanDone') {
    await finishBackgroundScan(key, scan, msg.result);
  }
  return { ok: true };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!['xmfStartBackgroundScan', 'xmfStopBackgroundScan', 'xmfBackgroundScanSettings',
    'xmfBackgroundScanProgress', 'xmfBackgroundScanDone'].includes(msg?.type)) return;
  handleBackgroundScan(msg, sender).then(sendResponse, () => sendResponse({ ok: false }));
  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    const jobs = await chrome.storage.session.get(null);
    for (const [key, scan] of Object.entries(jobs)) {
      if (!key.startsWith(BG_SCAN_PREFIX)) continue;
      if (scan.owner === tabId) await finishBackgroundScan(key, scan);
      else if (scan.worker === tabId)
        await finishBackgroundScan(key, scan, { error: '扫描使用的 X 名单页已关闭' });
    }
  } catch {}
});
