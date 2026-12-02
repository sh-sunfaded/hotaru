/**
 * hotaru native-host/src/types.ts — 型の中心。構文規約: const アロー関数と type 中心
 * （function宣言・interface不使用・as断言不使用・any禁止・Date.now禁止・空catch禁止）。
 *
 * Backend = 「Firefoxの捕捉メモリから情報を引けるもの」の抽象（AddonBackendのみ）。
 * 形状ガードは「応答の形が不正ならfail-closed（寛容に解釈しない）」の実行側。
 * as断言の代わりにここで絞り込んだ型だけを下流に流す（rinka types.ts と同じ規約）。
 */

/** 捕捉1件のイベント列（v0.2.0診断。どのwebRequestイベントまで届いたか。statusは応答系のみ、noteはerrorのみ）。 */
export type CaptureEvent = {
  event: string;
  ts: string; // ISO 8601
  status?: number;
  note?: string;
};

/** list_captures の1件（値は絶対に乗らない。headerNames は捕捉側の実名のまま）。
 *  v0.2.0: requestId/method/type/sentAt/preflight/events を追加（全イベント診断・preflight印）。 */
export type CaptureSummary = {
  origin: string;
  url: string;
  requestId: string;
  method: string;
  type: string;
  capturedAt: string; // ISO 8601（最初のイベント時刻）
  sentAt: string | null; // onSendHeaders到達時刻（ヘッダー観測が無ければnull）
  preflight: boolean;
  headerNames: string[];
  pairCount: number;
  events: CaptureEvent[];
};

/** get_capture の応答（valueが会話に出るのはこの工具だけ。包装は tools.ts の wrapUntrusted）。 */
export type CaptureValue = {
  origin: string;
  url: string;
  capturedAt: string; // ISO 8601
  requestId: string;
  method: string;
  preflight: boolean;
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

/** 捕捉1件のイベント（fail-closed。status/noteは任意欄）。 */
export const isCaptureEvent = (v: unknown): v is CaptureEvent =>
  isRecord(v) &&
  typeof v.event === "string" &&
  typeof v.ts === "string" &&
  (v.status === undefined || typeof v.status === "number") &&
  (v.note === undefined || typeof v.note === "string");

/** CaptureSummary は全欄とも検査（fail-closed。応答は信頼しない）。 */
export const isCaptureSummary = (v: unknown): v is CaptureSummary =>
  isRecord(v) &&
  typeof v.origin === "string" &&
  typeof v.url === "string" &&
  typeof v.requestId === "string" &&
  typeof v.method === "string" &&
  typeof v.type === "string" &&
  typeof v.capturedAt === "string" &&
  (typeof v.sentAt === "string" || v.sentAt === null) &&
  typeof v.preflight === "boolean" &&
  Array.isArray(v.headerNames) &&
  v.headerNames.every((n) => typeof n === "string") &&
  typeof v.pairCount === "number" &&
  Array.isArray(v.events) &&
  v.events.every(isCaptureEvent);

/** CaptureValue は全欄とも検査（fail-closed）。 */
export const isCaptureValue = (v: unknown): v is CaptureValue =>
  isRecord(v) &&
  typeof v.origin === "string" &&
  typeof v.url === "string" &&
  typeof v.capturedAt === "string" &&
  typeof v.requestId === "string" &&
  typeof v.method === "string" &&
  typeof v.preflight === "boolean" &&
  typeof v.name === "string" &&
  typeof v.value === "string" &&
  typeof v.truncated === "boolean";
