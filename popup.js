const DEFAULTS = Object.freeze({ enabled: true, maxLength: 60 });
const MIN_LENGTH = 10;
const MAX_LENGTH = 200;

const $ = (id) => document.getElementById(id);

async function showTabStatus(tabId, enabled) {
  const status = $('status');
  const button = $('release');
  const res = await chrome.runtime.sendMessage({ type: 'getTabStatus', tabId }).catch(() => null);
  if (res?.title) {
    status.textContent = enabled ? `「${res.title}」を表示中` : `「${res.title}」（機能OFFのため未適用）`;
    button.hidden = !enabled;
  } else {
    status.textContent = 'リンク名は付いていません';
    button.hidden = true;
  }
}

async function main() {
  const settings = await chrome.storage.sync.get(DEFAULTS);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  $('enabled').checked = settings.enabled;
  $('maxLength').value = settings.maxLength;

  $('enabled').addEventListener('change', async (e) => {
    await chrome.storage.sync.set({ enabled: e.target.checked });
    if (tab?.id != null) showTabStatus(tab.id, e.target.checked);
  });

  $('maxLength').addEventListener('change', async (e) => {
    const n = Math.round(Number(e.target.value));
    const value = Number.isFinite(n) ? Math.min(MAX_LENGTH, Math.max(MIN_LENGTH, n)) : DEFAULTS.maxLength;
    e.target.value = value;
    await chrome.storage.sync.set({ maxLength: value });
  });

  $('release').addEventListener('click', async () => {
    if (tab?.id == null) return;
    await chrome.runtime.sendMessage({ type: 'releaseTab', tabId: tab.id }).catch(() => null);
    showTabStatus(tab.id, $('enabled').checked);
  });

  if (tab?.id != null) showTabStatus(tab.id, settings.enabled);
  else $('status').textContent = 'タブを取得できませんでした';
}

main();
