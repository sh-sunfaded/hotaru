#!/usr/bin/env bash
# hotaru tools/install-host.sh — native messaging host の登録を自動化（日常運用の入口）。
#
# 何をするか:
#   ~/.mozilla/native-messaging-hosts/hotaru.json を生成する:
#     - path       = この作業コピーの hotaru-host.sh への絶対path（手書きの /replace/me を廃止）
#     - allowed_extensions = extension/manifest.json の browser_specific_settings.gecko.id と同じ値
#                            （二重管理をやめて常にmanifestが正本。IDをGUID化したことで自動一致が重要）
#   既存の hotaru.json があれば hotaru.json.bak として1世代残す。
#
# 使い方（リポジトリのルートで）:
#   bash tools/install-host.sh
#
# 実行後の確認:
#   - FirefoxでhotaruをONにして接続できればOK。
#   - 事前に1回だけ about:addons → hotaru → 権限 → 「すべてのウェブサイトのデータへの
#     アクセス」を許可する（署名済みxpiを恒久installした直後）。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
LAUNCHER="$ROOT/native-host/install/hotaru-host.sh"
MANIFEST_SRC="$ROOT/native-host/install/hotaru.json"
EXT_MANIFEST="$ROOT/extension/manifest.json"
DEST_DIR="${HOME}/.mozilla/native-messaging-hosts"
DEST="$DEST_DIR/hotaru.json"

# ---- 前提検査 ----
[[ -f "$LAUNCHER" ]] || { echo "NG: launcherが見当たらない: $LAUNCHER" >&2; exit 1; }
if [[ ! -x "$LAUNCHER" ]]; then
  # repo経由のpushはgit modeが常に100644になるため、fresh cloneでは実行bitが欠ける。
  # Firefoxがspawnするのはこの作業コピーそのものなので、ここで self-heal する（冪等）。
  chmod +x "$LAUNCHER"
  [[ -x "$LAUNCHER" ]] || { echo "NG: chmod +x に失敗: $LAUNCHER" >&2; exit 1; }
  echo "launcherに実行bitが無かったので付与しました: $LAUNCHER"
fi
[[ -f "$EXT_MANIFEST" ]] || { echo "NG: extension/manifest.json が無い: $EXT_MANIFEST" >&2; exit 1; }
command -v node >/dev/null || { echo "NG: node が無い（hotaru hostの実行に必要）" >&2; exit 1; }

GECKO_ID="$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const id=m.browser_specific_settings.gecko.id; if(typeof id!=="string"||id.length===0){console.error("manifestにgecko.idが無い");process.exit(1)} console.log(id)' "$EXT_MANIFEST")"

# ---- 生成 ----
mkdir -p "$DEST_DIR"
if [[ -f "$DEST" ]]; then
  cp "$DEST" "$DEST.bak"
  echo "既存の hotaru.json を hotaru.json.bak に退避しました"
fi

node -e '
const fs = require("fs");
const out = {
  name: "hotaru",
  description: "hotaru: 自身のFirefoxをVibe MCPに繋ぐnative host",
  path: process.argv[1],
  type: "stdio",
  allowed_extensions: [process.argv[2]],
};
fs.writeFileSync(process.argv[3], JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
console.log("hotaru.json を書きました:", process.argv[3]);
' "$LAUNCHER" "$GECKO_ID" "$DEST"

# ---- 書いたものを読み返して検査（信頼できない出力を残さない） ----
node -e '
const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const fs = require("fs");
if (j.name !== "hotaru" || j.type !== "stdio" || !Array.isArray(j.allowed_extensions) || !fs.existsSync(j.path)) {
  console.error("NG: 書いたhotaru.jsonの検査に失敗"); process.exit(1);
}
console.log("検査OK: allowed_extensions =", j.allowed_extensions.join(", "));
console.log("path =", j.path);
' "$DEST"

# ---- トークン（無ければ案内だけで終わらない: 生成は1コマンド） ----
TOKEN_PATH="${RINKA_TOKEN_PATH:-$HOME/.config/hotaru/token}"
if [[ ! -f "$TOKEN_PATH" ]]; then
  echo ""
  echo "トークンが無いので生成します: $TOKEN_PATH"
  bash "$LAUNCHER" token
fi

echo ""
echo "完了。次の一手:"
echo "  1. Firefox で署名済みxpiを恒久installしていること（なければ下記README「日常運用」節）"
echo "  2. about:addons → hotaru → 権限 → すべてのウェブサイトのデータへのアクセスを許可（恒久install直後の1回だけ）"
echo "  3. ツールバーアイコンをクリックしてON（既定ポート8791はFunnelが転送）"
