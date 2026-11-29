/**
 * hotaru — background.js（event page）。2状態トグル（OFF→ON→OFF。書込み状態は無い）。
 *
 * トグル = プロセス管理（rinka と同じ仕組み）:
 *   OFF → ON : browser.runtime.connectNative("hotaru") → Firefoxがhostをspawn →
 *              hostがHTTPを開き {t:"ready", port} を返す → バッジ ON
 *   ON → OFF : port.disconnect() → Firefoxがhostをkill
 *
 * 観測（このアドオンの本体）:
 *   browser.webRequest.onSendHeaders を top-level で登録（filter: http/https全origin・
 *   仕様会議第1回・会議決定3「全origin自動捕捉」）。Firefoxが送るリクエストのヘッダーを
 *   origin単位で「最新1リクエスト分」だけメモリに保持する:
 *   - disk書込は一切しない（家規: メモリのみ。browser再起動・拡張再読込で消える）
 *   - 保持上限: origin 100件（超えたら最も捕捉時刻が古いものから消す。HOTARU_MAX_ORIGINS
 *     で host → {t:"cfg", maxOrigins} が上書きする。防御クランプ 1〜1000）
 *   - 1リクエストあたり上位40対（超分は頭から切る。valueは1件16384字で切る＋truncated印）
 *   - Cookie も Authorization も「ヘッダー1つ」として同じ枠で保持する（汎用観測・会議決定1）。
 *     値が表に出るのは get_capture を撃った時だけ（list_captures は名前と長さまで）
 *
 * host ←→ addon プロトコル:
 *   host→addon: {t:"req", id, cmd, args} / {t:"ready", port} / {t:"cfg", maxOrigins}
 *   addon→host: {t:"resp", id, ok:bool, result|error}
 *
 * cmd 2本（READのみ）:
 *   captures/list → {captures: [{origin, url, capturedAt, headerNames, pairCount}]}（値は出さない）
 *   captures/get → {origin, url, capturedAt, name, value, truncated}（args: origin・name）
 *
 * privateウィンドウは manifest の incognito:"not_allowed" により機械的に不可視
 * （rinka 家規4と同形。privateウィンドウのリクエストは観測されない）。
 *
 * 構文規約: このファイルはbrowser API上で動く古典script（TypeScriptではない）。
 * 純関数は guards.js（hotaruGuards）に置き、Node側テストで検査する。
 */

let port = null; // browser.runtime.Port
let live = false;
let captures = new Map(); // origin(正規化済み) -> {origin, url, capturedAt, pairs:[{name, value, truncated}]}
let maxOrigins = 100; // hostから {t:"cfg"} で上書きされる（HOTARU_MAX_ORIGINS。防御クランプ 1〜1000）

const MAX_PAIRS = 40; // 1リクエストの保持対数上限（Firefoxの実際のリクエストは概ね15〜25対）
const MAX_VALUE_CHARS = 16384; // 1valueの保持字数上限（Bearer等の実用寸法を余裕で含む）

/** 捕捉Recordを最大件数に収める（超えたらcapturedAtが最も古いものから消す）。 */
function evictOld() {
  while (captures.size > maxOrigins) {
    let oldestKey = null;
    let oldestAt = null;
    for (const [k, rec] of captures) {
      if (oldestAt === null || rec.capturedAt < oldestAt) {
        oldestAt = rec.capturedAt;
        oldestKey = k;
      }
    }
    if (oldestKey === null) break; // 空Map（起こしないがfail-safe）
    captures.delete(oldestKey);
  }
}

/** webRequest.onSendHeaders の本体。http/https全originを観測（会議決定3）。 */
function captureHeaders(details) {
  const origin = hotaruGuards.originOf(details.url ?? "");
  if (origin === null) return; // http(s)以外（内部ページ等）は捕捉しない
  const rawPairs = Array.isArray(details.requestHeaders) ? details.requestHeaders : [];
  const pairs = [];
  for (const h of rawPairs) {
    if (pairs.length >= MAX_PAIRS) break; // 上位40対まで
    if (typeof h.name !== "string" || h.name.length === 0) continue;
    if (typeof h.value !== "string") continue; // binaryHeader等のvalue無し対は対象外
    const truncated = h.value.length > MAX_VALUE_CHARS;
    pairs.push({
      name: h.name,
      value: truncated ? h.value.slice(0, MAX_VALUE_CHARS) : h.value,
      truncated: truncated,
    });
  }
  captures.set(origin, {
    origin: origin,
    url: typeof details.url === "string" && details.url.length <= 2048 ? details.url : String(details.url ?? "").slice(0, 2048),
    capturedAt: typeof details.timeStamp === "number" ? new Date(details.timeStamp).toISOString() : new Date().toISOString(),
    pairs: pairs,
  });
  evictOld();
}

// ---- cmdハンドラ（READ系2本。値が応答に乗るのは captures/get だけ） ----

async function handleReq(m) {
  const { cmd, args } = m;

  if (cmd === "captures/list") {
    const out = [];
    for (const rec of captures.values()) {
      out.push({
        origin: rec.origin,
        url: rec.url,
        capturedAt: rec.capturedAt,
        headerNames: rec.pairs.map((p) => p.name),
        pairCount: rec.pairs.length,
      });
    }
    // 新しい順（呼び出し側で扱いやすいように。件数はmaxOrigins上限内）
    out.sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : a.capturedAt > b.capturedAt ? -1 : 0));
    return { captures: out };
  }

  if (cmd === "captures/get") {
    const origin = hotaruGuards.requireCaptureOrigin(args.origin);
    const name = hotaruGuards.requireHeaderName(args.name);
    const rec = captures.get(origin);
    if (rec === undefined) {
      throw new Error(
        "このoriginの捕捉はまだメモリにありません: " + origin +
        "。Firefoxでそのサイトを開く・操作してリクエストを飛ばしてから撃ち直してください（browser再起動・拡張再読込でメモリは消えます）"
      );
    }
    const pair = rec.pairs.find((p) => hotaruGuards.sameHeaderName(p.name, name));
    if (pair === undefined) {
      throw new Error(
        "このoriginの直近リクエスト（" + rec.capturedAt + "）にヘッダー " + name + " がありません。list_captures の headerNames で実在を確認してください"
      );
    }
    return {
      origin: rec.origin,
      url: rec.url,
      capturedAt: rec.capturedAt,
      name: pair.name, // 捕捉側の実名（HTTP/2の小文字等そのまま）
      value: pair.value,
      truncated: pair.truncated === true,
    };
  }

  throw new Error("未知のcmd: " + cmd);
}

// ---- 状態とバッジ ----

function setBadge(on) {
  browser.action.setBadgeText({ text: on ? "ON" : "" });
  if (on) browser.action.setBadgeBackgroundColor({ color: "#3f6212" });
}

function onPortMessage(m) {
  if (!m || typeof m !== "object") return;
  if (m.t === "ready") {
    live = true;
    setBadge(true);
    return;
  }
  if (m.t === "cfg") {
    // hostからの保持上限設定（HOTARU_MAX_ORIGINS。host側で1〜1000に検査済み。防御クランプ）
    if (typeof m.maxOrigins === "number" && Number.isInteger(m.maxOrigins) && m.maxOrigins >= 1 && m.maxOrigins <= 1000) {
      maxOrigins = m.maxOrigins;
      evictOld(); // 縮小が来た場合同時に収める
    }
    return;
  }
  if (m.t === "req") {
    handleReq(m)
      .then((result) => {
        port.postMessage({ t: "resp", id: m.id, ok: true, result: result });
      })
      .catch((e) => {
        port.postMessage({ t: "resp", id: m.id, ok: false, error: hotaruGuards.msg(e) });
      });
  }
}

function onDisconnect() {
  port = null;
  live = false;
  // hostプロセスはFirefoxにkillされる。捕捉メモリは残す（拡張は生きている・家規はdisk書込禁止のみ）
  setBadge(false);
}

// 観測はON/OFFに関係なく常時登録（OFFの間に飛んだリクエストも、ONにしてから読める）。
// event page は top-level listener の存在で存続する（rinkaと同じ実測根拠）。
browser.webRequest.onSendHeaders.addListener(captureHeaders, { urls: ["http://*/*", "https://*/*"] }, ["requestHeaders"]);

browser.action.onClicked.addListener(() => {
  if (port) {
    // ON → OFF: Firefoxがhostプロセスをkillし、HTTPリスナーは消滅する
    port.disconnect();
    onDisconnect();
    return;
  }
  // OFF → ON: Firefoxがnative hostをspawnする
  port = browser.runtime.connectNative("hotaru");
  port.onMessage.addListener(onPortMessage);
  port.onDisconnect.addListener(onDisconnect);
});
