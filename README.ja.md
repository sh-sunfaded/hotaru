# hotaru（蛍）

[English](README.md) | 日本語

Firefoxが送るhttp/httpsリクエストをwebRequestの全イベントで追跡し、ヘッダー付きの捕捉を origin 単位でメモリに保持して、Vibe Work（MCP）から2本のREAD工具で読み出すための橋。rinka（燐火）の骨格（extension + native host + HTTP MCP）を小型複製した独立ツールで、rinka本体・rinka repoには触れない。

**なんのために**: ブラウザ経路でしか取れない値（SPAのBearerトークン等）を、devtoolsのネットワークパネルで手コピーしてAIに渡す手順を消すため。ログインしてサイトを操作すれば、Authorization等の要求ヘッダーが自動で捕捉され、`get_capture` 一撃で取り出せる。

## 特長

- **汎用ヘッダー観測**: Authorization限定でなく、リクエストヘッダー全般を「origin毎の直近Nリクエスト（既定3件）」として保持（Cookie・X-Api-Key等も1ヘッダーとして同じ枠）
- **全origin自動捕捉**: http/httpsの全リクエストを観測（watchlist設定なし）
- **メモリのみ**: disk書込は一切なし。browser再起動・拡張の再読込で消える
- **値が会話に出るのは get_capture の応答だけ**: list_captures はヘッダー名と対数まで。監査ログにも origin とヘッダー名と nth のみ（値は絶対に書かない）
- **全イベント診断（v0.2.0）**: onBeforeRequest / onSendHeaders / onResponseStarted / onCompleted / onErrorOccurred を requestId で突合し、「どこまで届いたか」のイベント列を保持する。「preflightしか見えない」等の切分けが list_captures の1撃で読める。preflight（CORSプリフライトOPTIONS）には印を付ける
- **READのみ**: 書込み工具は存在しない（トグルはOFF/ONの2状態）
- 依存ゼロ: Node 22 `--experimental-strip-types`・純標準ライブラリのみ（rinkaと同じ構成）

## 仕組み

rinka と同一構造の小型版。

```
Vibe Work ──HTTPS──> Funnel/relay ──> 127.0.0.1:8791/mcp（host: Node 22）
                                        │  Native Messaging（4byte長前置き+JSON）
                                        ▼
                       Firefox extension（webRequest.onSendHeaders で常時観測）
```

- ツールバーアイコン: OFF = host不在 / ON = `connectNative("hotaru")` でFirefoxがhostをspawn（OFFに戻すとFirefoxがkill）
- 観測はトグルとは独立に常時登録（OFFの間に飛んだリクエストも、ONにしてから読める）
- AMO配布は unlisted。`data_collection_permissions: browsingActivity` を申告済み

## ツール2本（READのみ）

| 工具 | 引数 | 戻り |
| --- | --- | --- |
| `list_captures` | なし | 捕捉済みリクエスト一覧（origin・URL・requestId・method・type・捕捉時刻・ヘッダー観測時刻・preflight印・ヘッダー名列・対数・イベント列。origin毎直近N件・新しい順）。値は出ない |
| `get_capture` | `origin`（scheme://host:port の形）, `name`（ヘッダー名・大小無視照合）, `nth`（既定0=最新・0始まり） | 指定捕捉（origin+nth）から指定ヘッダーの値1つ（捕捉側の実名・preflight印・truncated印付き） |

## セキュリティ設計

rinka 8箇条のうち、この工具に該当する面のみを継承:

1. **露出は使用時だけ**: hostはトグルOFFでプロセス消失。`HOTARU_HOST` は localhost 系のみ
2. **鍵一つ**: Bearer（0600トークンファイル `~/.config/hotaru/token`）。定数時間比較。Origin許可リストはlocalhost系 + chat/vibe.mistral.ai
3. **privateウィンドウは機械的除外**（manifest `incognito: not_allowed`）
4. **監査ログに値を書かない**: `get_capture` は origin とヘッダー名と nth のみ記録。ヘッダー値（Bearer等）は絶対に監査に残らない
5. **メモリのみ**: disk書込なし。上限は origin 100件（`HOTARU_MAX_ORIGINS`）・origin毎3件（`HOTARU_KEEP_PER_ORIGIN`）・1リクエスト40対・1値16384字（超えたら切ってtruncated印）・requestId突合索引500件・イベント列12件
6. **戻り値を信じない**: 値は `<hotaru-capture untrusted="true">` で包装し、包装脱出（閉じタグ混入）はrinka案Bエスケープで防止
7. **既知の露出**: `get_capture` の応答には機微値がそのまま乗り、会話に出る。手コピーと同じ露出度であり、参照渡し連携（会話を通さない受け渡し）は需要ゲート

## 既知の限界

- origin毎に保持するのは**直近Nリクエストのみ**（既定3件・長い履歴ではない）。それ以前のリクエストは破棄される
- 拡張の再読込・browser再起動でメモリは消える（再ログインが必要）
- Service Worker 内の fetch は webRequest で観測できるが、ブラウザ外のプロセスのリクエストは当然捕捉しない
- hotaru自身のhostへのリクエスト（127.0.0.1:8791）も観測対象に入り得る（Bearerが自分のトークンなので実害は無いが、listには出る）

## 環境変数（HOTARU_* は8種のみ。未知のHOTARU_*は起動拒否）

| 変数 | 既定 | 意味 |
| --- | --- | --- |
| `HOTARU_TOKEN` | - | Bearer（テスト/CLI上書き用。普段はトークンファイル） |
| `HOTARU_TOKEN_PATH` | `~/.config/hotaru/token` | 0600トークンファイルの位置 |
| `HOTARU_HOST` | `127.0.0.1` | localhost系のみ |
| `HOTARU_PORT` | `8791` | rinka(8765)と衝突しない。0=ephemeral |
| `HOTARU_AUDIT_PATH` | `~/.config/hotaru/audit.jsonl` | 監査ログ（64KBで1世代ローテーション） |
| `HOTARU_CAPTURE_MAX_BYTES` | `65536` | get_capture応答のvalueバイト上限（host側の唯一の強制点） |
| `HOTARU_MAX_ORIGINS` | `100` | 拡張側のorigin保持件数（1〜1000・{t:"cfg"}でaddonへ渡す） |
| `HOTARU_KEEP_PER_ORIGIN` | `3` | 拡張側のorigin毎保持件数（1〜100・{t:"cfg"}でaddonへ渡す・v0.2.0） |

## セットアップ（Linux・NixOSを想定）

```bash
bash tools/install-host.sh          # ~/.mozilla/native-messaging-hosts/hotaru.json を生成（gecko.idはmanifestから直読み）
node --experimental-strip-types --no-warnings tools/build-xpi.ts   # dist/hotaru-0.2.0.xpi
# AMO(unlisted)で署名 → Firefoxに恒久install
# about:addons → hotaru → 権限 →「すべてのウェブサイトのデータへのアクセス」を許可（恒久install直後の1回だけ）
```

Vibe Work側の登録はrinkaと同じ要領で `http://127.0.0.1:8791/mcp`（Funnel/relay経由ならそのURL）とBearer。

## 接続が切れた時の点検

```bash
bash native-host/install/hotaru-host.sh check            # ローカル
bash native-host/install/hotaru-host.sh check https://<tailnet>.ts.net/mcp   # funnel経由
```

応答コードの読み方はrinkaと同じ: 200/202=host正常（Vibe側登録を見直す）/ 401=トークン不一致 / 403=Origin・funnel経路 / 404=URLが/mcpに届かない / 接続不能=host落ち。

## 開発

```bash
node --experimental-strip-types --no-warnings test/run-tests.ts   # 51テスト
bash tools/ts-style-check.sh                                      # 構文規約（function宣言・interface・any・as断言・Date系直参照・空catchの機械検査）
nix build                                                          # テストをbuildPhaseで走る derivation
```

## ロードマップ

- 参照渡し連携（get_captureの値を会話に出さず別工具へ渡す）: 需要ゲート
- watchlist制（全origin自動でなく限定捕捉）: 需要が出れば設定として審議

## 更新履歴

- v0.2.0（2026-12-02・仕様会議第2回）: 全イベント診断（5イベントrequestId突合・イベント列）・preflight印・origin毎N件保持（`HOTARU_KEEP_PER_ORIGIN`・既定3）・get_capture に nth 追加
- v0.1.0（2026-11-29）: 初版

## ライセンス

Apache-2.0（rinkaと同じ。LICENSEファイル参照）
