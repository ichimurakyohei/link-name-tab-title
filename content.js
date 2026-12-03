// Content Script
//  1) すべてのページ・フレーム: リンクのクリックを拾い、リンクのテキストと遷移先URLを Service Worker に送る
//  2) トップフレーム: このタブに付けるタイトルがあれば適用し、ページ側が document.title を書き換えても戻す
(() => {
  'use strict';

  const MAX_RAW_LENGTH = 300;          // 送るテキストの上限（最終的な文字数制限は Service Worker 側で設定値に従う）
  const MAX_CORRECTIONS_PER_SEC = 30;  // ページ側と書き換え合いになったときの上限（超えたら1秒休む）

  const clean = (s) => (typeof s === 'string' ? s : '').replace(/\s+/g, ' ').trim();

  function send(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => undefined);
    } catch {
      // 拡張機能を再読み込みした直後など（古い content script からは送れない）
      return Promise.resolve(undefined);
    }
  }

  // ========== 1) リンクのクリックを記録 ==========

  function resolveHref(el) {
    const raw = el.href;
    if (typeof raw === 'string') return raw || null; // <a>/<area>（href 属性が無ければ ''）
    // SVG の <a>
    const value = raw?.baseVal || el.getAttribute('href') || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
    if (!value) return null;
    try {
      return new URL(value, document.baseURI).href;
    } catch {
      return null;
    }
  }

  function findAnchor(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    for (const node of path) {
      if (!(node instanceof Element)) continue;
      if (node.localName === 'a' || node.localName === 'area') {
        const href = resolveHref(node);
        if (href) return { el: node, href };
      }
    }
    return null;
  }

  function textOfIds(ids) {
    return clean(
      String(ids ?? '')
        .split(/\s+/)
        .map((id) => (id ? document.getElementById(id)?.textContent : ''))
        .join(' ')
    );
  }

  /** リンクの表示名。テキストが無ければ aria-label・title・画像の alt の順に探し、どれも無ければ ''（＝元のタイトルのまま）。 */
  function linkText(el) {
    const candidates = [
      () => el.innerText,
      () => el.textContent,
      () => el.getAttribute('aria-label'),
      () => textOfIds(el.getAttribute('aria-labelledby')),
      () => el.getAttribute('title'),
      () => el.getAttribute('alt'), // <area>
      () => el.querySelector('img[alt]')?.getAttribute('alt'),
      () => el.querySelector('svg title')?.textContent,
    ];
    for (const get of candidates) {
      let t = '';
      try { t = clean(get()); } catch { /* 取れなければ次へ */ }
      if (t) return Array.from(t).slice(0, MAX_RAW_LENGTH).join('');
    }
    return '';
  }

  function onLinkActivate(event) {
    if (event.type === 'click' && event.button !== 0) return;
    if (event.type === 'auxclick' && event.button !== 1) return; // 中クリック
    const hit = findAnchor(event);
    if (!hit) return;
    if (!/^(https?|file|ftp):/i.test(hit.href)) return; // javascript: / mailto: などは対象外
    const text = linkText(hit.el);
    if (!text) return;
    send({ type: 'linkClicked', url: hit.href, text });
  }

  // click: 通常クリック・Ctrl/Cmd+クリック・Shift+クリック / auxclick: 中クリック / contextmenu: 右クリック「新しいタブで開く」用
  for (const type of ['click', 'auxclick', 'contextmenu']) {
    window.addEventListener(type, onLinkActivate, { capture: true, passive: true });
  }

  // ========== 2) タイトルの適用と維持（トップフレームのみ） ==========

  if (window.top !== window) return;

  let forcedTitle = null; // このタブに付けるタイトル
  let pageTitle = null;   // ページ側が付けようとした（最後の）タイトル。解除時に戻す
  let observedHead = null;
  let windowStart = 0;
  let corrections = 0;
  let paused = false;

  const observer = new MutationObserver(() => {
    if (document.head !== observedHead) observe();
    enforce();
  });

  function observe() {
    observer.disconnect();
    observedHead = document.head;
    if (observedHead) {
      // <title> の追加・削除・文字の書き換えを見る
      observer.observe(observedHead, { childList: true, subtree: true, characterData: true });
      // <head> ごと差し替えられたときに気づくため
      if (document.documentElement) observer.observe(document.documentElement, { childList: true });
    } else {
      // document_start 時点ではまだ <head> が無いことがある
      observer.observe(document, { childList: true, subtree: true });
    }
  }

  function enforce() {
    if (!forcedTitle || paused) return;
    const current = document.title;
    if (current === forcedTitle) return;
    if (current) pageTitle = current;
    // <head> も <title> も無い段階では document.title に代入しても反映されない
    if (!document.head && !document.querySelector('title')) return;

    const now = performance.now();
    if (now - windowStart > 1000) {
      windowStart = now;
      corrections = 0;
    }
    if (++corrections > MAX_CORRECTIONS_PER_SEC) {
      // ページ側も監視して書き戻してくる場合、無限ループで固まらないよう少し休む
      paused = true;
      observer.disconnect();
      setTimeout(() => {
        paused = false;
        if (forcedTitle) {
          observe();
          enforce();
        }
      }, 1000);
      return;
    }
    document.title = forcedTitle;
  }

  function apply(title) {
    if (pageTitle === null && document.title && document.title !== title) pageTitle = document.title;
    forcedTitle = title;
    observe();
    enforce();
  }

  function release() {
    if (!forcedTitle) return;
    forcedTitle = null;
    observer.disconnect();
    document.title = pageTitle ?? '';
  }

  async function requestTitle({ releaseIfNone = false } = {}) {
    const res = await send({ type: 'getAssignedTitle' });
    if (res?.title) apply(res.title);
    else if (releaseIfNone) release();
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'applyTitle' && typeof msg.title === 'string') apply(msg.title);
    else if (msg?.type === 'release') release();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !changes.enabled) return;
    if (changes.enabled.newValue === false) release();
    else requestTitle();
  });

  /** ページ内の見出しなどへのジャンプか（そのページに同じ id・name の要素がある） */
  function isInPageAnchor(hash) {
    if (!hash || hash === '#' || /^#top$/i.test(hash)) return true;
    let id = hash.slice(1);
    try { id = decodeURIComponent(id); } catch { /* そのまま使う */ }
    return Boolean(document.getElementById(id) || document.getElementsByName(id).length);
  }

  // # で画面を切り替えるサイト（Gmail の #inbox/… など）で別の画面へ移ったら、リンク名を外してもらう
  window.addEventListener('hashchange', () => {
    if (forcedTitle && !isInPageAnchor(location.hash)) send({ type: 'routeChanged' });
  }, { passive: true });

  // 念のため、節目でも確かめる（MutationObserver が拾えない書き換え方への保険）
  for (const type of ['DOMContentLoaded', 'load', 'popstate', 'hashchange', 'visibilitychange']) {
    window.addEventListener(type, enforce, { passive: true });
  }
  // 戻る/進むのキャッシュ（bfcache）から復元されたときは、付けてよいかを聞き直す
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) requestTitle({ releaseIfNone: true });
  });

  requestTitle();
})();
