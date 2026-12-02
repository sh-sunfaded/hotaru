/**
 * hotaru native-host — Firefox (Native Messaging) が spawn する host の入口。
 * rinka index.ts の小型版（mode通知は無い。cfg は保持上限 maxOrigins・keepPerOrigin の2つだけ）。
 *
 * 起動の流れ:
 *   1. validateEnvironment（token 0600 検査・未知env拒否）
 *   2. stdin を createNativeReader でフレーム解釈し createAddonBackend へ
 *      （stdout へはフレームのみを返す）
 *   3. HTTPサーバを 127.0.0.1 で listen
 *   4. listen 後、stdout に {t:"ready", port} をフレーム送信（アドオンがバッジを点灯）
 *   5. {t:"cfg", maxOrigins, keepPerOrigin} を送る（HOTARU_MAX_ORIGINS / HOTARU_KEEP_PER_ORIGIN。アドオン側で防御クランプ）
 *   6. stdin 終端（アドオン切断=Firefoxがkill）または SIGTERM で server.close + exit 0
 *
 * 注意: stdout は Native Messaging 専用。ログは一切 stdout に書かない（stderr のみ）。
 * 構文規約: 決定性のため時刻はここ（合成ルート）で実測時計として注入する。
 *   これが Date 系を直接触る唯一の場所（src内で他は Date.now/new Date を使わない）。
 */

import { validateEnvironment } from "./config.ts";
import { createAddonBackend } from "./backend.ts";
import { createAudit } from "./audit.ts";
import { startServer } from "./http.ts";
import { createNativeReader, encodeNativeFrame } from "./native.ts";

const HOME = process.env.HOME ?? "/home";
let shuttingDown = false;

const main = async (): Promise<void> => {
  const config = validateEnvironment(process.env, HOME);
  const wallClock = (): string => new Date().toISOString(); // 注入される実測時計（境界はこの1箇所）
  const audit = createAudit(config.auditPath, wallClock);

  const send = (o: Record<string, unknown>): void => {
    process.stdout.write(encodeNativeFrame(JSON.stringify(o)));
  };

  const backend = createAddonBackend(send);
  const reader = createNativeReader();

  process.stdin.on("data", (chunk: Buffer) => {
    try {
      const frames = reader.push(chunk);
      for (const f of frames) backend.onMessage(JSON.parse(f));
    } catch (e) {
      console.error("hotaru: stdin フレーム解釈エラー", e);
      process.exit(1);
    }
  });

  const running = await startServer({ config, audit, backend });

  // ==== 準備完了をアドオンに伝える ====
  send({ t: "ready", port: running.port });
  // 拡張側の保持上限を渡す（HOTARU_MAX_ORIGINS / HOTARU_KEEP_PER_ORIGIN。アドオン側で防御クランプ）
  send({ t: "cfg", maxOrigins: config.maxOrigins, keepPerOrigin: config.keepPerOrigin });

  const shutdown = (code: number): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void running.close().finally(() => process.exit(code));
  };

  process.stdin.on("end", () => shutdown(0)); // アドオン切断（OFFトグル）
  process.stdin.on("error", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGINT", () => shutdown(0));
};

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
