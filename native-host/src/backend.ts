/**
 * hotaru native-host/src/backend.ts — AddonBackend（Native Messaging port上の相手）。
 * rinka backend.ts の小型版（READ系cmd 2本のみ・mode/mode通知は存在しない）。
 *
 * host→addon: {t:"req", id, cmd, args}
 * addon→host: {t:"resp", id, ok:bool, result|error}
 * - 家規: 要求は15秒で打ち切る（MCP応答を無限吊りにしない）
 * - 家規: 応答の形が不正なら fail-closed（寛容に解釈しない）
 * - 構文規約: クラス不使用。可変状態（pending）はclosureの中に閉じる。
 *   応答欄は as断言でなく形状ガード（types.ts）で絞り込み、不正ならfail-closedで落とす。
 */

import { isCaptureSummary, isCaptureValue, isRecord } from "./types.ts";
import type { Backend, CaptureSummary, CaptureValue } from "./types.ts";

export const BACKEND_CALL_TIMEOUT_MS = 15000;

type Pending = {
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** Backend操作に加えて、index.tsがフレーム解釈後に渡す onMessage だけを公開する。 */
export type AddonBackend = Backend & { onMessage: (o: unknown) => void };

export const createAddonBackend = (send: (o: Record<string, unknown>) => void): AddonBackend => {
  let idSeq = 0;
  const pending = new Map<number, Pending>();

  const call = (cmd: string, args: Record<string, unknown>, failClosed: string): Promise<Record<string, unknown>> => {
    const id = ++idSeq;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(failClosed));
      }, BACKEND_CALL_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      try {
        send({ t: "req", id, cmd, args });
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(`hotaru: アドオンへの送信に失敗: ${e instanceof Error ? e.message : String(e)}`));
      }
    });
  };

  /** 取得系の共通検査: 応答はrecordであること（それ以外はfail-closed）。 */
  const callRecord = (cmd: string, args: Record<string, unknown>, failClosed: string): Promise<Record<string, unknown>> =>
    call(cmd, args, failClosed).then((r) => {
      if (!isRecord(r)) throw new Error(failClosed);
      return r;
    });

  return {
    /** アドオンからの応答1件（index.ts がフレーム解釈して渡す）。 */
    onMessage: (o: unknown): void => {
      if (!isRecord(o)) return;
      if (o.t === "resp" && typeof o.id === "number") {
        const p = pending.get(o.id);
        if (p === undefined) return; // 未知id（二重resp等）は無視
        clearTimeout(p.timer);
        pending.delete(o.id);
        if (o.ok !== true) {
          p.reject(new Error(String(o.error ?? "アドオンがエラーを返しました（詳細なし）")));
          return;
        }
        p.resolve(isRecord(o.result) ? o.result : {});
      }
      // ready / cfg は index.ts 側、他は無視
    },

    listCaptures: async (): Promise<{ captures: CaptureSummary[] }> => {
      const r = await callRecord("captures/list", {}, "hotaru: fail-closed（捕捉一覧を取得できません）");
      const raw = r.captures;
      if (!Array.isArray(raw)) {
        throw new Error("hotaru: fail-closed（捕捉一覧の応答形が不正です）");
      }
      const captures = raw.filter(isCaptureSummary);
      if (captures.length !== raw.length) throw new Error("hotaru: fail-closed（捕捉情報が不正です）");
      return { captures };
    },

    getCapture: async (origin: string, name: string, nth: number): Promise<CaptureValue> => {
      const r = await callRecord("captures/get", { origin, name, nth }, "hotaru: fail-closed（捕捉値を取得できません）");
      if (!isCaptureValue(r)) throw new Error("hotaru: fail-closed（捕捉値の応答形が不正です）");
      return r;
    },
  };
};
