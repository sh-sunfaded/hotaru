/**
 * hotaru native-host/src/config.ts — 環境変数とトークンの規律（rinka config.ts の小型版）。
 *
 * - HOTARU_* の既知varは8種だけ。未知のHOTARU_*があれば起動拒否（typo・乗取り防止）。
 * - HOTARU_HOST は localhost 系のみ（0.0.0.0 等は拒否。露出は使用時のみかつ自機のみ）。
 * - トークン: HOTARU_TOKEN env（テスト/CLI上書き用）> 0600 のトークンファイル
 *   ~/.config/hotaru/token。権限が緩い（group/otherに読める/書ける）なら起動拒否。
 * - ポート: 1〜65535、または0（ephemeral。テストと ready 報告用）。既定は 8791
 *   （rinka の 8765 と衝突しない。2工具を同時にONにできる）。
 * - HOTARU_CAPTURE_MAX_BYTES: get_capture 応答のvalueバイト上限（host側の唯一の強制点。既定65536）。
 * - HOTARU_MAX_ORIGINS: 拡張側のorigin保持件数（既定100・1〜1000。{t:"cfg"} でaddonへ渡す）。
 * - HOTARU_KEEP_PER_ORIGIN: v0.2.0。拡張側のorigin毎保持件数（既定3・1〜100。{t:"cfg"} でaddonへ渡す）。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export type Config = {
  host: string;
  port: number;
  token: string;
  auditPath: string;
  /** get_capture のvalueバイト上限（host側の唯一の強制点・拡張側の字数上限とは別系統の保険）。 */
  captureMaxBytes: number;
  /** 拡張側のorigin保持件数上限（{t:"cfg"} でaddonへ渡す。addon側で防御クランプ 1〜1000）。 */
  maxOrigins: number;
  /** 拡張側のorigin毎保持件数（v0.2.0。{t:"cfg"} でaddonへ渡す。addon側で防御クランプ 1〜100）。 */
  keepPerOrigin: number;
};

const KNOWN_VARS: ReadonlySet<string> = new Set([
  "HOTARU_TOKEN",
  "HOTARU_TOKEN_PATH",
  "HOTARU_HOST",
  "HOTARU_PORT",
  "HOTARU_AUDIT_PATH",
  "HOTARU_CAPTURE_MAX_BYTES",
  "HOTARU_MAX_ORIGINS",
  "HOTARU_KEEP_PER_ORIGIN",
]);

const LOCALHOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

const MIN_TOKEN_LEN = 32;

const intRange = (name: string, raw: string | undefined, def: number, min: number, max: number): number => {
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`hotaru: ${name} は ${min}〜${max} の整数で指定してください（実測: ${raw}）`);
  }
  return n;
};

/** トークン読み込み: env HOTARU_TOKEN > HOTARU_TOKEN_PATH のファイル > ~/.config/hotaru/token。 */
export const loadToken = (env: Record<string, string | undefined>, homeDir: string): string => {
  const envToken = env.HOTARU_TOKEN;
  if (typeof envToken === "string" && envToken.length > 0) {
    if (envToken.length < MIN_TOKEN_LEN) {
      throw new Error(`hotaru: トークンが短すぎます（${MIN_TOKEN_LEN}字以上）`);
    }
    return envToken;
  }
  const path = env.HOTARU_TOKEN_PATH ?? join(homeDir, ".config", "hotaru", "token");
  if (!existsSync(path)) {
    throw new Error(
      `hotaru: トークンファイルがありません（${path}）。hotaru-host.sh token で生成するか、HOTARU_TOKEN 環境変数を渡してください`,
    );
  }
  const st = statSync(path);
  const badBits = st.mode & 0o177; // group/other の読み書き実行
  if (badBits !== 0) {
    throw new Error(`hotaru: トークンファイルの権限が緩いです（0600にしてください）: ${path}`);
  }
  const token = readFileSync(path, "utf8").trim();
  if (token.length < MIN_TOKEN_LEN) {
    throw new Error(`hotaru: トークンが短すぎます（${MIN_TOKEN_LEN}字以上）: ${path}`);
  }
  return token;
};

export const validateEnvironment = (env: Record<string, string | undefined>, homeDir: string): Config => {
  for (const key of Object.keys(env)) {
    if (key.startsWith("HOTARU_") && !KNOWN_VARS.has(key)) {
      throw new Error(`hotaru: 未知の環境変数です: ${key}（既知は HOTARU_TOKEN, HOTARU_TOKEN_PATH, HOTARU_HOST, HOTARU_PORT, HOTARU_AUDIT_PATH, HOTARU_CAPTURE_MAX_BYTES, HOTARU_MAX_ORIGINS, HOTARU_KEEP_PER_ORIGIN）`);
    }
  }

  const host = env.HOTARU_HOST ?? "127.0.0.1";
  if (!LOCALHOSTS.has(host)) {
    throw new Error(`hotaru: HOTARU_HOST は localhost 系のみです（実測: ${host}）`);
  }

  let port: number;
  if (env.HOTARU_PORT === undefined || env.HOTARU_PORT === "") {
    port = 8791; // rinka(8765) と衝突しない既定
  } else {
    const n = Number(env.HOTARU_PORT);
    // 0 = ephemeral（テスト・ready報告用）。実用は 1〜65535。
    if (!Number.isInteger(n) || (n !== 0 && (n < 1 || n > 65535))) {
      throw new Error(`hotaru: HOTARU_PORT は 0〜65535 の整数で指定してください（実測: ${env.HOTARU_PORT}）`);
    }
    port = n;
  }

  // 既定は ~/.config/hotaru/audit.jsonl（Firefox spawn の working directory が不定なため相対パスは避ける）
  const auditPath = env.HOTARU_AUDIT_PATH ?? join(homeDir, ".config", "hotaru", "audit.jsonl");

  const captureMaxBytes = intRange("HOTARU_CAPTURE_MAX_BYTES", env.HOTARU_CAPTURE_MAX_BYTES, 65536, 1, 1024 * 1024);
  const maxOrigins = intRange("HOTARU_MAX_ORIGINS", env.HOTARU_MAX_ORIGINS, 100, 1, 1000);
  const keepPerOrigin = intRange("HOTARU_KEEP_PER_ORIGIN", env.HOTARU_KEEP_PER_ORIGIN, 3, 1, 100);

  const token = loadToken(env, homeDir);

  return { host, port, token, auditPath, captureMaxBytes, maxOrigins, keepPerOrigin };
};
