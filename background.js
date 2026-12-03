// Service Worker: リンクのクリック記録と「新しいタブの作成」を突き合わせ、
// タブごとに付けるタイトルを決めて保持する。

const DEFAULTS = Object.freeze({ enabled: true, maxLength: 60 });

const CLICK_TTL_MS = 15_000;  // クリック記録を有効とみなす時間
const LOOSE_MATCH_MS = 3_000; // URL が一致しなくても「直前のクリック」とみなす時間（リダイレクト用URLへの書き換え対策）
const PENDING_TTL_MS = 3_000; // クリック記録より先にタブが作られたとき、記録の到着を待つ時間
const SPA_REDIRECT_MS = 2_000; // 読み込み直後の URL の書き換え（SPA のリダイレクト）は、別の画面への移動とみなさない
const STORAGE_KEY = 'tabTitles';

/** sourceTabId -> [{ url, normUrl, text, time }] */
const recentClicks = new Map();
/** クリック記録待ちの新しいタブ [{ sourceTabId, tabId, normUrl, time }] */
let pendingTargets = [];

// ---------- 設定・保存 ----------

async function getSettings() {
  return chrome.storage.sync.get(DEFAULTS);
}

// タブごとのタイトルは storage.session に置く（Service Worker が止まっても消えず、ブラウザ終了で消える）。
// 読み書きが並行して上書きし合わないよう、直列に実行する。
let queue = Promise.resolve();
function withEntries(fn) {
  const run = queue.then(async () => {
    const { [STORAGE_KEY]: entries = {} } = await chrome.storage.session.get(STORAGE_KEY);
    const result = await fn(entries);
    await chrome.storage.session.set({ [STORAGE_KEY]: entries });
    return result;
  });
  queue = run.catch(() => {});
  return run;
}

// ---------- ユーティリティ ----------

/** 画面を見分けるための URL（# は無視する。# で画面を切り替えるサイトは content script が知らせる） */
function screenOf(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname + u.search;
  } catch {
    return url;
  }
}

function normalizeUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return url;
  }
}

/** 空白を整え、上限を超えたら末尾を「…」にする。空なら null。 */
function formatTitle(raw, maxLength) {
  const chars = Array.from(String(raw ?? '').replace(/\s+/g, ' ').trim());
  if (chars.length === 0) return null;
  const limit = Math.max(1, Number(maxLength) || DEFAULTS.maxLength);
  if (chars.length <= limit) return chars.join('');
  return chars.slice(0, Math.max(1, limit - 1)).join('').trimEnd() + '…';
}

function freshClicks(sourceTabId, now) {
  const list = (recentClicks.get(sourceTabId) ?? []).filter((c) => now - c.time <= CLICK_TTL_MS);
  if (list.length) recentClicks.set(sourceTabId, list);
  else recentClicks.delete(sourceTabId);
  return list;
}

/** 新しいタブの URL に対応するクリック記録を取り出す（取り出した記録は消費する）。 */
function takeClick(sourceTabId, url) {
  const now = Date.now();
  const list = freshClicks(sourceTabId, now);
  const target = normalizeUrl(url);

  let idx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].normUrl === target) { idx = i; break; }
  }
  if (idx < 0 && list.length && now - list[list.length - 1].time <= LOOSE_MATCH_MS) {
    idx = list.length - 1;
  }
  if (idx < 0) return null;
  const [click] = list.splice(idx, 1);
  return click;
}

async function assignTitle(tabId, rawText, settings) {
  const title = formatTitle(rawText, settings.maxLength);
  if (!title) {
    // 付ける名前が無い → 元のタイトルのまま
    await withEntries((e) => { if (e[tabId] && !e[tabId].title) delete e[tabId]; });
    return;
  }
  await withEntries((e) => {
    e[tabId] = { commits: 0, ...e[tabId], title };
  });
  // 新しいタブの content script がすでに動いていれば即反映（まだなら content script 側から取りに来る）
  chrome.tabs.sendMessage(tabId, { type: 'applyTitle', title }, { frameId: 0 }).catch(() => {});
}

function dropExpiredPending() {
  const now = Date.now();
  const expired = pendingTargets.filter((p) => now - p.time > PENDING_TTL_MS);
  pendingTargets = pendingTargets.filter((p) => now - p.time <= PENDING_TTL_MS);
  if (expired.length) {
    withEntries((e) => {
      for (const p of expired) if (e[p.tabId] && !e[p.tabId].title) delete e[p.tabId];
    });
  }
}

// ---------- 新しいタブの作成 ----------
// target="_blank"・中クリック・Ctrl/Cmd+クリック・右クリック「新しいタブで開く」のどれでも発火する。

chrome.webNavigation.onCreatedNavigationTarget.addListener(async (d) => {
  // 先に枠だけ作り、最初のページ読み込み（commit）を数えられるようにする
  const placeholder = withEntries((e) => { e[d.tabId] = { title: null, commits: 0 }; });
  const settings = await getSettings();
  await placeholder;
  if (!settings.enabled) {
    await withEntries((e) => { delete e[d.tabId]; });
    return;
  }

  const click = takeClick(d.sourceTabId, d.url);
  if (click) {
    await assignTitle(d.tabId, click.text, settings);
    return;
  }
  // クリックの通知がまだ届いていない → 少し待つ
  pendingTargets.push({ sourceTabId: d.sourceTabId, tabId: d.tabId, normUrl: normalizeUrl(d.url), time: Date.now() });
  setTimeout(dropExpiredPending, PENDING_TTL_MS + 100);
});

async function handleLinkClicked(msg, sender) {
  const tabId = sender.tab?.id;
  if (tabId == null || typeof msg.url !== 'string' || typeof msg.text !== 'string') return;

  const now = Date.now();
  const normUrl = normalizeUrl(msg.url);
  const list = freshClicks(tabId, now);
  list.push({ url: msg.url, normUrl, text: msg.text, time: now });
  recentClicks.set(tabId, list.slice(-20));

  // 先に作られて待っているタブがあれば割り当てる
  const candidates = pendingTargets.filter((p) => p.sourceTabId === tabId && now - p.time <= PENDING_TTL_MS);
  if (!candidates.length) return;
  const target = candidates.find((p) => p.normUrl === normUrl) ?? candidates[candidates.length - 1];
  pendingTargets = pendingTargets.filter((p) => p !== target);
  takeClick(tabId, msg.url); // この記録は消費済みにする

  const settings = await getSettings();
  if (settings.enabled) await assignTitle(target.tabId, msg.text, settings);
}

// ---------- タブのその後 ----------

// 最初のページ（とそのリダイレクト・再読み込み）だけにタイトルを付け、
// そのタブで別の画面へ移ったら外す（外したあとに「戻る」で戻っても、本来のタイトルのまま）。
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId !== 0) return;
  withEntries((e) => {
    const entry = e[d.tabId];
    if (!entry) return;
    const q = d.transitionQualifiers ?? [];
    const keep =
      entry.commits === 0 ||
      d.transitionType === 'reload' ||
      q.includes('client_redirect') ||
      q.includes('server_redirect');
    if (keep) {
      entry.commits += 1;
      entry.screen = screenOf(d.url);
      entry.committedAt = Date.now();
    } else {
      delete e[d.tabId];
    }
  });
});

/**
 * SPA の画面遷移でリンク名を外す。screen が null のときは、content script が「別の画面へ移った」と判断した（# による画面の切り替え）。
 * 読み込み直後の URL の書き換え（SPA のリダイレクト）は、別の画面への移動とみなさない。
 */
async function releaseOnScreenChange(tabId, screen) {
  const released = await withEntries((e) => {
    const entry = e[tabId];
    if (!entry) return false;
    if (Date.now() - (entry.committedAt ?? 0) <= SPA_REDIRECT_MS || (screen && !entry.screen)) {
      if (screen) entry.screen = screen;
      return false;
    }
    if (screen && screen === entry.screen) return false;
    delete e[tabId];
    return true;
  });
  if (released) chrome.tabs.sendMessage(tabId, { type: 'release' }, { frameId: 0 }).catch(() => {});
}

// pushState による画面遷移（GitHub など）では onCommitted が来ないので、パスかクエリが変わったら外す
chrome.webNavigation.onHistoryStateUpdated.addListener((d) => {
  if (d.frameId === 0) releaseOnScreenChange(d.tabId, screenOf(d.url));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  recentClicks.delete(tabId);
  pendingTargets = pendingTargets.filter((p) => p.tabId !== tabId && p.sourceTabId !== tabId);
  withEntries((e) => { delete e[tabId]; });
});

// プリレンダー等でタブが差し替わったとき
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  withEntries((e) => {
    if (e[removedTabId]) {
      e[addedTabId] = e[removedTabId];
      delete e[removedTabId];
    }
  });
});

// ---------- メッセージ ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg?.type) {
    case 'linkClicked':
      handleLinkClicked(msg, sender);
      return false;

    case 'getAssignedTitle': {
      // 新しいタブの content script（トップフレーム）から
      const tabId = sender.tab?.id;
      if (tabId == null) { sendResponse(null); return false; }
      (async () => {
        const settings = await getSettings();
        if (!settings.enabled) return null;
        const entry = await withEntries((e) => e[tabId]);
        return entry?.title ? { title: entry.title } : null;
      })().then(sendResponse, () => sendResponse(null));
      return true;
    }

    case 'routeChanged': // content script から（# による画面の切り替え）
      if (sender.tab?.id != null && sender.frameId === 0) releaseOnScreenChange(sender.tab.id, null);
      return false;

    case 'getTabStatus': // ポップアップから
      withEntries((e) => e[msg.tabId])
        .then((entry) => sendResponse(entry?.title ? { title: entry.title } : null), () => sendResponse(null));
      return true;

    case 'releaseTab': // ポップアップから「このタブを元に戻す」
      withEntries((e) => { delete e[msg.tabId]; })
        .then(() => chrome.tabs.sendMessage(msg.tabId, { type: 'release' }, { frameId: 0 }).catch(() => {}))
        .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
      return true;

    default:
      return false;
  }
});
