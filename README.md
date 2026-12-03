# Link Name Tab Title

> **開いたタブに、自分がクリックしたリンクの名前を付ける Chrome 拡張機能。**

![Manifest V3](https://img.shields.io/badge/Manifest-V3-4285F4?logo=googlechrome&logoColor=white)
![Chrome 102+](https://img.shields.io/badge/Chrome-102%2B-34A853)
![No dependencies](https://img.shields.io/badge/dependencies-0-success)
![No network](https://img.shields.io/badge/network%20requests-0-success)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

ドキュメントや管理画面でリンクをまとめて新しいタブで開くと、タブがどれも「Dashboard | Example」「Untitled」のような同じ名前になり、どのタブが何だったか分からなくなります。

この拡張機能は、**新しいタブのタイトルを、そのタブを開いたリンクの文字**に置き換えます。

```
Before:  [ Issues · org/repo ] [ Issues · org/repo ] [ Issues · org/repo ]
After :  [ ログインできない…  ] [ 一覧の並び順が…  ] [ CSV 出力の文字化け ]
```

---

## Features

- **すべての開き方に対応**: `target="_blank"`・中クリック・Ctrl/⌘+クリック・Shift+クリック・右クリック「新しいタブで開く」
- **SPA でも維持**: ページ側の JavaScript が `document.title` を書き換えても、すぐにリンク名へ戻します
- **フォールバック**: テキストの無いリンクは `aria-label` → `title` → 画像の `alt` の順に探し、どれも無ければ元のタイトルのままにします
- **長さの上限**: 長いリンク名は設定した文字数（初期値60）で切って「…」を付けます。絵文字や結合文字の途中では切りません
- **ON / OFF とタブ単位の解除**: ポップアップから全体の ON/OFF と、今のタブだけ元に戻す操作ができます
- **軽量**: 依存ライブラリ・ビルド工程なし。外部への通信は一切行いません

## Install

Chrome ウェブストアには公開していません。ソースから読み込みます。

```bash
git clone https://github.com/ichimurakyohei/link-name-tab-title.git
```

1. `chrome://extensions` を開き、右上の **デベロッパーモード** を ON にする
2. **パッケージ化されていない拡張機能を読み込む** で、clone したフォルダを選ぶ

Chrome の再起動は不要です。インストール前から開いていたタブは、再読み込みすると有効になります。

## How it works

クリックの通知とタブの作成は、どちらが先に届くか決まっていません。そこで Service Worker が両方を待ち合わせて突き合わせます。

```mermaid
sequenceDiagram
    autonumber
    participant S as 元のタブ<br/>(content.js)
    participant B as Service Worker<br/>(background.js)
    participant N as 新しいタブ<br/>(content.js)

    S->>B: linkClicked { url, text }
    Note over B: webNavigation.onCreatedNavigationTarget<br/>{ sourceTabId, tabId, url }
    B->>B: 元のタブ ID と URL でクリックを照合
    B->>B: storage.session にタブのタイトルを保存
    N->>B: getAssignedTitle
    B-->>N: { title }
    B--)N: applyTitle（すでに読み込み済みのとき）
    Note over N: MutationObserver で &lt;title&gt; を監視し、<br/>書き換えられたら戻す
```

### 設計で気をつけたこと

| 課題 | 対応 |
|---|---|
| クリックの通知とタブ作成のイベントが届く順序が逆になる | 先に届いた側を最大3秒待たせ、あとから届いた側で照合する |
| 計測用のリダイレクト URL にリンクが書き換えられる（検索結果など） | URL が一致するものを優先し、無ければ3秒以内の直前のクリックを使う |
| Service Worker は止まるとメモリ上の状態を失う | タブのタイトルは `chrome.storage.session` に保存する。ブラウザを閉じれば消える |
| 複数のイベントが同時に保存を読み書きし、更新が失われる | 保存の読み書きを Promise のキューで1件ずつ実行する |
| ページ側も `<title>` を監視して書き戻してくると、無限ループで固まる | 1秒に30回を超えたら監視を1秒止める |
| `document_start` の時点では `<head>` がまだ無い | 最初は `document` 全体を監視し、`<head>` ができたら監視対象を絞る |
| リンク名を付けるのは「開いたページ」だけにしたい | 最初の読み込みとリダイレクト・再読み込みでは維持し、そのタブで別のページへ移ったら外す。SPA の画面遷移も、パス・クエリの変化（`pushState`）と `#` の変化で見分ける。`#` がページ内の要素を指すとき（見出しへのジャンプ）と、読み込み直後2秒の URL の書き換えは同じ画面とみなす |
| Shadow DOM の中のリンクや SVG の `<a>` | `composedPath()` でリンクを探し、`SVGAnimatedString` の href も解決する |

## Permissions

| 権限 | 用途 |
|---|---|
| `webNavigation` | 新しいタブが、どのタブのどの URL から開かれたかを知る |
| `storage` | ON/OFF・最大文字数の設定（`sync`）とタブごとのタイトル（`session`）を保存する |
| content script（`<all_urls>`） | リンクのクリックを拾い、開いたタブのタイトルを書き換える |

`tabs` 権限は使っていないため、閲覧中のタブの URL やタイトルの一覧は読めません。

## Privacy

外部への通信は一切ありません。リンクのテキストと URL は、タブを照合するあいだだけメモリに置き、タブのタイトルはブラウザを閉じると消える `storage.session` にだけ保存します。

## Limitations

- `chrome://`・Chrome ウェブストア・新しいタブページ・PDF ビューア・`view-source:` は、拡張機能がページに入れないためタイトルを変えられません
- `file://` は、拡張機能の詳細画面で「ファイルの URL へのアクセスを許可する」を ON にしたときだけ動きます。シークレットウィンドウも、詳細画面で許可したときだけ動きます
- JavaScript の `window.open()` やボタンで開くタブは、リンクのクリックが無いので名前を付けません
- リンク名は開いた画面だけに付けます。そのタブで別の画面へ移るとその画面のタイトルになり、「戻る」で戻っても本来のタイトルのままです

## Project structure

```
.
├── manifest.json   # Manifest V3
├── background.js   # Service Worker: クリックとタブの照合、タブごとのタイトルの保存
├── content.js      # クリックを拾う（全フレーム）／タイトルを適用・維持する（トップフレーム）
├── popup.html      # 設定のポップアップ
├── popup.css       # ライト・ダーク両対応
└── popup.js
```

## Development

ビルドはありません。ファイルを直したら、`chrome://extensions` で拡張機能を再読み込みし、対象のタブも再読み込みします。

- Service Worker のログ: 拡張機能のカードにある「Service Worker」から DevTools を開く
- content script のログ: ページの DevTools → Console で、実行コンテキストを「Link Name Tab Title」に切り替える

## License

[MIT](./LICENSE)
