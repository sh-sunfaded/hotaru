/**
 * hotaru native-host/src/types.ts — 型の中心。構文規約: const アロー関数と type 中心
 * （function宣言・interface不使用・as断言不使用・any禁止・Date.now禁止・空catch禁止）。
 *
 * Backend = 「Firefoxの捕捉メモリから情報を引けるもの」の抽象（AddonBackendのみ）。
 * 形状ガードは「応答の形が不正ならfail-closed（寛容に解釈しない）」の実行側。
 * as断言の代わりにここで絞り込んだ型だけを下流に流す（rinka types.ts と同じ規約）。
 */

/** list_captures の1件（値は絶対に乗らない。headerNames は捕捉側の実名のまま）。 */
export type CaptureSummary = {
  origin: string;
  url: string;
  capturedAt: string; // ISO 8601
  headerNames: string[];
  pairCount: number;
};

/** get_capture の応答（valueが会話に出るのはこの工具だけ。包装は tools.ts の wrapUntrusted）。 */
export type CaptureValue = {
  origin: string;
  url: string;
  capturedAt: string; // ISO 8601
  name: string; // 捕捉側の実名（HTTP/2の小文字等そのまま）
  value: string;
  truncated: boolean;
};

export type Backend = {
  /** 捕捉済みorigin一覧（新しい順。値は出さない）。 */
  listCaptures: () => Promise<{ captures: CaptureSummary[] }>;
  /** origin + ヘッダー名で最新の捕捉値を返す（大小無視照合はaddon側）。 */
  getCapture: (origin: string, name: string) => Promise<CaptureValue>;
};

// ---- 形状ガード（as断言の代替。全下流はこれで絞り込んだ型だけを使う） ----

/** JSONオブジェクト（配列は含めない）。未知の応答はまずこれで受ける。 */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** CaptureSummary は5欄とも検査（fail-closed。応答は信頼しない）。 */
export const isCaptureSummary = (v: unknown): v is CaptureSummary =>
  isRecord(v) &&
  typeof v.origin === "string" &&
  typeof v.url === "string" &&
  typeof v.capturedAt === "string" &&
  Array.isArray(v.headerNames) &&
  v.headerNames.every((n) => typeof n === "string") &&
  typeof v.pairCount === "number";

/** CaptureValue は6欄とも検査（fail-closed）。 */
export const isCaptureValue = (v: unknown): v is CaptureValue =>
  isRecord(v) &&
  typeof v.origin === "string" &&
  typeof v.url === "string" &&
  typeof v.capturedAt === "string" &&
  typeof v.name === "string" &&
  typeof v.value === "string" &&
  typeof v.truncated === "boolean";
