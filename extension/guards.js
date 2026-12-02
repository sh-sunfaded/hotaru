/**
 * hotaru — guards.js（拡張側ガードの純関数集）。manifest の background.scripts で
 * background.js より先に読み込まれ、globalThis.hotaruGuards へ一括公開する。
 *
 * ここに入るのは外部状態に触らない純関数だけ（決定論があるのでNode側で直接検査できる:
 * test/run-tests.ts が本ファイルを読み込んで検査する。rinka guards.js と同じ設計）。
 * アドオンの状態（port・captures等）はこの関数群の外にある（引数にも渡さない。状態無し純関数のみ）。
 */

var ORIGIN_GUIDE =
  "origin は「scheme://host:port」の形（パス・クエリ無し）で指定してください。例: https://api.example.com";
var HEADER_GUIDE =
  "name は1〜100字のRFC 7230トークン字種（!#$%&'*+.^_`|~ 数字 英字 -）で指定してください";

function msg(e) {
  return e instanceof Error ? e.message : String(e);
}

/** new URL の成否を null で返す判別関数（空catchを書かずにURL検査するための小さな閉包）。 */
function parseUrl(raw) {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** URL文字列のorigin（scheme://host:port）。http(s)以外はnull（opaque originは比較対象にしない）。 */
function originOf(raw) {
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw)) return null;
  const u = parseUrl(raw);
  return u === null ? null : u.origin;
}

/**
 * get_capture の origin引数検査: パス・クエリ・断片を含まない純粋なorigin形であること。
 * new URL は末尾「/」を補うため pathname は「/」と比較する。host大文字・末尾スラッシュは
 * URL正規化で通る（返り値は正規化済みorigin）。1〜2048字。
 */
function requireCaptureOrigin(raw) {
  if (typeof raw !== "string" || raw.length === 0) throw new Error("origin は空でない文字列で指定してください");
  if (raw.length > 2048) throw new Error("origin が長すぎます（2048字上限）");
  const u = parseUrl(raw);
  if (u === null) throw new Error("origin は http:// または https:// で始めてください。" + ORIGIN_GUIDE);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("origin は http:// または https:// で始めてください。" + ORIGIN_GUIDE);
  }
  if (u.pathname !== "/" || u.search !== "" || u.hash !== "") {
    throw new Error("origin にパス・クエリ・断片は含めないでください。" + ORIGIN_GUIDE);
  }
  return u.origin;
}

/** get_capture の name引数検査（RFC 7230トークン字種・1〜100字）。rinka fetchHeaders のname規則と同一形。 */
function requireHeaderName(raw) {
  if (typeof raw !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/.test(raw)) {
    throw new Error(HEADER_GUIDE);
  }
  return raw;
}

var NTH_GUIDE =
  "nth は0〜999の整数で指定してください（既定0=最新。list_captures の捕捉は新しい順で0始まり）";

/** get_capture の nth引数検査（v0.2.0。origin毎の捕捉が複数件になったための選択子）。 */
function requireNth(raw) {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0 || raw > 999) {
    throw new Error(NTH_GUIDE);
  }
  return raw;
}

/** ヘッダー名の大小無視照合（HTTP/2は小文字で来る。捕捉側の実名を尊重しつつ照合は大文字無視）。 */
function sameHeaderName(a, b) {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

globalThis.hotaruGuards = {
  ORIGIN_GUIDE,
  HEADER_GUIDE,
  NTH_GUIDE,
  msg,
  originOf,
  requireCaptureOrigin,
  requireHeaderName,
  requireNth,
  sameHeaderName,
};
