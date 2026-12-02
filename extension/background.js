/**
 * hotaru — background.js（event page）。2状態トグル（OFF→ON→OFF。書込み状態は無い）。
 *
 * トグル = プロセス管理（rinka と同じ仕組み）:
 *   OFF → ON : browser.runtime.connectNative("hotaru") → Firefoxがhostをspawn →
 *              hostがHTTPを開き {t:"ready", port} を返す → バッジ ON
 *   ON → OFF : port.disconnect() → Firefoxがhostをkill
 *
 * 観測（このアドオンの本体・v0.2.0 全イベント診断）:
 *   browser.webRequest の5イベント（onBeforeRequest / onSendHeaders / onResponseStarted /
 *   onCompleted / onErrorOccurred）を top-level で登録（filter: http/https全origin・
 *   仕様会議第1回・会議決定3「全origin自動捕捉」）。リクエストを requestId で突合し、
 *   「どこまで届いたか」のイベント列を記録する（診断。onSendHeadersだけしか出ない現象の切分け用）:
 *   - ヘッダーは onSendHeaders で観測。それ以前のイベントでも記録は作る（ヘッダー無し・fail-openな記録生成）
 *   - preflight（CORSプリフライト OPTIONS）は method か Access-Control-Request-Method で印を付ける
 *   - origin毎に「直近Nリクエスト分」（既定3件。HOTARU_KEEP_PER_ORIGIN で host → {t:"cfg"} が上書き。
 *     防御クランプ 1〜100）をメモリに保持する（v0.1.0の「直近1件」から拡張）
 *   - disk書込は一切しない（家規: メモリのみ。browser再起動・拡張再読込で消える）
 *   - 保持上限: origin 100件（超えたら最も捕捉時刻が古いものから消す。HOTARU_MAX_ORIGINS。防御クランプ 1〜1000）
 *   - 1リクエストあたり上位40対（超分は頭から切る。valueは1件16384字で切る＋truncated印）
 *   - requestId突合索引は500件上限（超えたら古いものから破棄）。イベント列は1記録12件上限
 *   - Cookie も Authorization も「ヘッダー1つ」として同じ枠で保持する（汎用観測・会議決定1）。
 *     値が表に出るのは get_capture を撃った時だけ（list_captures は名前と長さまで）
 *
 * host ←→ addon プロトコル:
 *   host→addon: {t:"req", id, cmd, args} / {t:"ready", port} / {t:"cfg", maxOrigins, keepPerOrigin}
 *   addon→host: {t:"resp", id, ok:bool, result|error}
 *
 * cmd 2本（READのみ）:
 *   captures/list → {captures: [{origin, url, requestId, method, type, capturedAt, sentAt,
 *                   preflight, headerNames, pairCount, events}]}（値は出さない。新しい順）
 *   captures/get  → {origin, url, capturedAt, requestId, method, preflight, name, value,
 *                   truncated}（args: origin・name・nth。nth既定0=最新。古い方へ0始まり）
 *
 * privateウィンドウは manifest の incognito:"not_allowed" により機械的に不可視
 * （rinka 家規4と同形。privateウィンドウのリクエストは観測されない）。
 *
 * 構文規約: このファイルはbrowser API上で動く古典script（TypeScriptではない）。
 * 純関数は guards.js（hotaruGuards）に置き、Node側テストで検査する。
 */

let port = null; // browser.runtime.Port
let live = false;
let captures = new Map(); // origin(正規化済み) -> [記録, ...]（新しい順・keepPerOrigin上限）
let maxOrigins = 100; // hostから {t:"cfg"} で上書きされる（HOTARU_MAX_ORIGINS。防御クランプ 1〜1000）
let keepPerOrigin = 3; // hostから {t:"cfg"} で上書きされる（HOTARU_KEEP_PER_ORIGIN。防御クランプ 1〜100）

const MAX_PAIRS = 40; // 1リクエストの保持対数上限（Firefoxの実際のリクエストは概ね15〜25対）
const MAX_VALUE_CHARS = 16384; // 1valueの保持字数上限（Bearer等の実用寸法を余裕で含む）
const MAX_REQ_INDEX = 500; // requestId突合索引の件数上限（メモリ防衛。超えたら古いものから破棄）
const MAX_EVENTS = 12; // 1記録のイベント列上限（webRequestの1リクエストは通常6イベント未満）

/** requestId -> 記録 の突合索引（イベント列の追記先を引く。挿入順で古いものから破棄）。 */
let reqIndex = new Map();

/** 記録をorigin毎の最大件数に収める（超えたらcapturedAtが最も古いものから消す）。 */
function evictOld() {
  while (captures.size > maxOrigins) {
    let oldestKey = null;
    let oldestAt = null;
    for (const [k, recs] of captures) {
      const last = recs.length > 0 ? recs[recs.length - 1] : null;
      if (last === null) {
        captures.delete(k); // 空配列（起こしないがfail-safe）
        oldestKey = null;
        break;
      }
      if (oldestAt === null || last.capturedAt < oldestAt) {
        oldestAt = last.capturedAt;
        oldestKey = k;
      }
    }
    if (oldestKey === null) break;
    captures.delete(oldestKey);
  }
}

/** requestId索引を上限に収める（Mapは挿入順に走査できるので先頭=最古を消す）。 */
function evictReqIndex() {
  while (reqIndex.size > MAX_REQ_INDEX) {
    const first = reqIndex.keys().next();
    if (first.done === true) break; // 空Map（fail-safe）
    reqIndex.delete(first.value);
  }
}

/** details.timeStamp をISO文字列へ（無ければ実測時計）。 */
function tsOf(details) {
  return typeof details.timeStamp === "number"
    ? new Date(details.timeStamp).toISOString()
    : new Date().toISOString();
}

/** url を2048字に収める（記録のurl欄の上限）。 */
function urlOf(details) {
  const raw = typeof details.url === "string" ? details.url : String(details.url ?? "");
  return raw.length <= 2048 ? raw : raw.slice(0, 2048);
}

/**
 * 1リクエストの記録を引く（無ければ作る）。全イベントの共通入口。
 * onBeforeRequest が最先行だが、onSendHeaders が先に来たリクエストもここで記録生成する
 * （ヘッダー無し記録のfail-openな生成は診断の主眼: 「onBeforeRequestだけしか出ない」
 * 「onSendHeadersまで出てonCompletedが出ない」等の切分けがlist_capturesのevents欄で読める）。
 * status（onResponseStarted/onCompleted）とnote（onErrorOccurredのerror文言）は
 * このイベント1件にのみ付く（イベント上限超で落ちた場合は付かない）。
 */
function recordEvent(details, eventName, status, note) {
  const origin = hotaruGuards.originOf(details.url ?? "");
  if (origin === null) return null; // http(s)以外（内部ページ等）は捕捉しない
  const requestId = typeof details.requestId === "string" ? details.requestId : String(details.requestId ?? "");
  let rec = reqIndex.get(requestId);
  if (rec === undefined) {
    rec = {
      origin: origin,
      url: urlOf(details),
      requestId: requestId,
      method: typeof details.method === "string" ? details.method : "",
      type: typeof details.type === "string" ? details.type : "",
      capturedAt: tsOf(details), // 最初のイベント時刻（記録の代表時刻）
      sentAt: null, // onSendHeaders到達時刻（ヘッダー観測が無ければnullのまま）
      preflight: false,
      pairs: [],
      events: [],
    };
    reqIndex.set(requestId, rec);
    evictReqIndex();
    let recs = captures.get(origin);
    if (recs === undefined) {
      recs = [];
      captures.set(origin, recs);
    }
    recs.unshift(rec); // 新しい順
    while (recs.length > keepPerOrigin) recs.pop(); // 古い方から破棄
    evictOld();
  }
  if (rec.events.length < MAX_EVENTS) {
    const ev = { event: eventName, ts: tsOf(details) };
    if (typeof status === "number") ev.status = status;
    if (typeof note === "string") ev.note = note;
    rec.events.push(ev);
  }
  return rec;
}

/** onBeforeRequest: 全リクエストの入口（ヘッダーはまだ無い）。 */
function onBefore(details) {
  recordEvent(details, "onBeforeRequest");
}

/** onResponseStarted: 応答ヘッダー受信（statusをイベント列に残す）。 */
function onResponseStarted(details) {
  recordEvent(details, "onResponseStarted", typeof details.statusCode === "number" ? details.statusCode : undefined);
}

/** onCompleted: 完了（statusをイベント列に残す）。 */
function onCompleted(details) {
  recordEvent(details, "onCompleted", typeof details.statusCode === "number" ? details.statusCode : undefined);
}

/** onErrorOccurred: 失敗（error文言をイベント列に残す）。 */
function onErrorOccurred(details) {
  recordEvent(details, "onErrorOccurred", undefined, typeof details.error === "string" ? details.error : undefined);
}

/** webRequest.onSendHeaders の本体。ヘッダー観測とpreflight印（v0.2.0診断の中核）。 */
function captureHeaders(details) {
  const rec = recordEvent(details, "onSendHeaders");
  if (rec === null) return;
  const rawPairs = Array.isArray(details.requestHeaders) ? details.requestHeaders : [];
  const pairs = [];
  let preflight = typeof details.method === "string" && details.method.toUpperCase() === "OPTIONS";
  for (const h of rawPairs) {
    if (typeof h.name !== "string" || h.name.length === 0) continue;
    if (typeof h.value !== "string") continue; // binaryHeader等のvalue無し対は対象外
    if (h.name.toLowerCase() === "access-control-request-method") preflight = true;
    if (pairs.length >= MAX_PAIRS) continue; // 上位40対まで（preflight判定は全対で行う）
    const truncated = h.value.length > MAX_VALUE_CHARS;
    pairs.push({
      name: h.name,
      value: truncated ? h.value.slice(0, MAX_VALUE_CHARS) : h.value,
      truncated: truncated,
    });
  }
  rec.sentAt = tsOf(details);
  rec.preflight = preflight;
  rec.pairs = pairs;
}

// ---- cmdハンドラ（READ系2本。値が応答に乗るのは captures/get だけ） ----

async function handleReq(m) {
  const { cmd, args } = m;

  if (cmd === "captures/list") {
    const out = [];
    for (const recs of captures.values()) {
      for (const rec of recs) {
        out.push({
          origin: rec.origin,
          url: rec.url,
          requestId: rec.requestId,
          method: rec.method,
          type: rec.type,
          capturedAt: rec.capturedAt,
          sentAt: rec.sentAt,
          preflight: rec.preflight === true,
          headerNames: rec.pairs.map((p) => p.name),
          pairCount: rec.pairs.length,
          events: rec.events,
        });
      }
    }
    // 新しい順（呼び出し側で扱いやすいように。件数はmaxOrigins×keepPerOrigin上限内）
    out.sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : a.capturedAt > b.capturedAt ? -1 : 0));
    return { captures: out };
  }

  if (cmd === "captures/get") {
    const origin = hotaruGuards.requireCaptureOrigin(args.origin);
    const name = hotaruGuards.requireHeaderName(args.name);
    const nth = hotaruGuards.requireNth(args.nth);
    const recs = captures.get(origin);
    if (recs === undefined || recs.length === 0) {
      throw new Error(
        "このoriginの捕捉はまだメモリにありません: " + origin +
        "。Firefoxでそのサイトを開く・操作してリクエストを飛ばしてから撃ち直してください（browser再起動・拡張再読込でメモリは消えます）"
      );
    }
    if (nth >= recs.length) {
      throw new Error(
        "このoriginの捕捉は" + recs.length + "件です（nthは0〜" + (recs.length - 1) + "。0=最新）。list_captures で件数と時刻を確認してください"
      );
    }
    const rec = recs[nth];
    if (rec.pairs.length === 0) {
      throw new Error(
        "このリクエスト（nth=" + nth + "・" + rec.capturedAt + "）にはヘッダー観測がありません（onSendHeaders未到達）。" +
        "events欄（list_captures）でどこまで届いたか確認してください"
      );
    }
    const pair = rec.pairs.find((p) => hotaruGuards.sameHeaderName(p.name, name));
    if (pair === undefined) {
      throw new Error(
        "このリクエスト（nth=" + nth + "・" + rec.capturedAt + "）にヘッダー " + name + " がありません。list_captures の headerNames で実在を確認してください"
      );
    }
    return {
      origin: rec.origin,
      url: rec.url,
      capturedAt: rec.capturedAt,
      requestId: rec.requestId,
      method: rec.method,
      preflight: rec.preflight === true,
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
    // hostからの保持上限設定（host側で検査済み。ここでも防御クランプ）
    if (typeof m.maxOrigins === "number" && Number.isInteger(m.maxOrigins) && m.maxOrigins >= 1 && m.maxOrigins <= 1000) {
      maxOrigins = m.maxOrigins;
      evictOld(); // 縮小が来た場合同時に収める
    }
    if (typeof m.keepPerOrigin === "number" && Number.isInteger(m.keepPerOrigin) && m.keepPerOrigin >= 1 && m.keepPerOrigin <= 100) {
      keepPerOrigin = m.keepPerOrigin;
      for (const recs of captures.values()) {
        while (recs.length > keepPerOrigin) recs.pop(); // 縮小が来た場合同時に収める
      }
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
// 5イベントともに同じfilter（http/https全origin）。ヘッダーが読めるのはonSendHeadersのみ。
const HOTARU_FILTER = { urls: ["http://*/*", "https://*/*"] };
browser.webRequest.onBeforeRequest.addListener(onBefore, HOTARU_FILTER);
browser.webRequest.onSendHeaders.addListener(captureHeaders, HOTARU_FILTER, ["requestHeaders"]);
browser.webRequest.onResponseStarted.addListener(onResponseStarted, HOTARU_FILTER);
browser.webRequest.onCompleted.addListener(onCompleted, HOTARU_FILTER);
browser.webRequest.onErrorOccurred.addListener(onErrorOccurred, HOTARU_FILTER);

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
