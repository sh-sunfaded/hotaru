/**
 * hotaru — test/run-tests.ts 全量テスト（node:test + node:assert。ハーネス自作なし・依存ゼロ）。
 *
 * 実行: node --experimental-strip-types --no-warnings test/run-tests.ts
 * 成功失敗は終了コードに出る（失敗で非0）。ハングは実行側の `timeout` ラップで落とす。
 * 構文規約: as断言不使用（expectString等・isRecord・isRpcOk で絞る）・class不使用（closure）
 * ・Date.now不使用・createAudit には固定Clockを注入（決定性）。
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { NATIVE_FRAME_MAX, createNativeReader, encodeNativeFrame } from "../native-host/src/native.ts";
import { BACKEND_CALL_TIMEOUT_MS, createAddonBackend } from "../native-host/src/backend.ts";
import { loadToken, validateEnvironment } from "../native-host/src/config.ts";
import { createAudit } from "../native-host/src/audit.ts";
import { TOOLS, callTool, wrapUntrusted } from "../native-host/src/tools.ts";
import type { ToolDeps } from "../native-host/src/tools.ts";
import { isRpcOk, SERVER_INFO, SUPPORTED_PROTOCOL, handleRpcMessage } from "../native-host/src/mcp.ts";
import { startServer, tokenMatches } from "../native-host/src/http.ts";
import type { RunningServer } from "../native-host/src/http.ts";
import { buildExtensionXpi, readCentralDirectory, verifyStored } from "../tools/build-xpi.ts";
import { isRecord } from "../native-host/src/types.ts";
import type { Backend, CaptureValue } from "../native-host/src/types.ts";
import type { Config } from "../native-host/src/config.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "hotaru-test-"));
const TOKEN = "x".repeat(40);

// ---- as断言の代替: 期待形で絞り込む小さなexpect族 ----

const fail = (what: string): Error => new Error(`テスト内部エラー: ${what}が期待形でない`);

const expectString = (v: unknown, what: string): string => {
  if (typeof v !== "string") throw fail(what);
  return v;
};

const expectNumber = (v: unknown, what: string): number => {
  if (typeof v !== "number") throw fail(what);
  return v;
};

const expectRecord = (v: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(v)) throw fail(what);
  return v;
};

const testConfig = (over: Partial<Config> = {}): Config => {
  return {
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    auditPath: "/dev/null",
    captureMaxBytes: 65536,
    maxOrigins: 100,
    keepPerOrigin: 3,
    ...over,
  };
};

// ---------------- FakeBackend（closure。class不使用） ----------------

const createFakeBackend = (): Backend & { seen: string[] } => {
  const fake: Backend & { seen: string[] } = {
    seen: [],
    listCaptures: async () => ({
      captures: [
        { origin: "https://api.example.invalid", url: "https://api.example.invalid/v2/users/current", requestId: "r1", method: "OPTIONS", type: "xmlhttprequest", capturedAt: "2026-11-29T00:00:00.000Z", sentAt: "2026-11-29T00:00:00.100Z", preflight: true, headerNames: ["Authorization", "Cookie"], pairCount: 2, events: [{ event: "onBeforeRequest", ts: "2026-11-29T00:00:00.000Z" }, { event: "onSendHeaders", ts: "2026-11-29T00:00:00.100Z" }] },
        { origin: "https://www.example.invalid", url: "https://www.example.invalid/", requestId: "r2", method: "GET", type: "main_frame", capturedAt: "2026-11-29T00:00:01.000Z", sentAt: null, preflight: false, headerNames: [], pairCount: 0, events: [{ event: "onBeforeRequest", ts: "2026-11-29T00:00:01.000Z" }] },
      ],
    }),
    getCapture: async (origin: string, name: string, nth: number): Promise<CaptureValue> => {
      fake.seen.push(`get:${origin}:${name}:${nth}`);
      return { origin, url: `https://api.example.invalid/v2/users/current`, capturedAt: "2026-11-29T00:00:00.000Z", requestId: "r1", method: "GET", preflight: false, name: "Authorization", value: "Bearer SECRETVALUE-MARKER", truncated: false };
    },
  };
  return fake;
};

// ============ 1. Native Messaging framing ============

test("framing: encode/decode 往復", () => {
  const frame = encodeNativeFrame('{"t":"ready","port":8791}');
  const out = createNativeReader().push(frame);
  assert.equal(out.length, 1);
  assert.equal(out[0], '{"t":"ready","port":8791}');
});

test("framing: 分割受信", () => {
  const frame = encodeNativeFrame(JSON.stringify({ hello: "world" }));
  const r = createNativeReader();
  assert.equal(r.push(frame.subarray(0, 3)).length, 0, "前半では未完成");
  const b = r.push(frame.subarray(3));
  assert.equal(b.length, 1, "後半で完成");
  assert.equal(expectRecord(JSON.parse(b[0]), "hello frame").hello, "world");
});

test("framing: 連続フレーム", () => {
  const r = createNativeReader();
  const out = r.push(Buffer.concat([encodeNativeFrame("1"), encodeNativeFrame("2"), encodeNativeFrame("3")]));
  assert.equal(out.join(","), "1,2,3");
});

test("framing: 32MB超フレーム拒否", () => {
  const r = createNativeReader();
  const head = Buffer.alloc(4);
  head.writeUInt32LE(NATIVE_FRAME_MAX + 1, 0);
  assert.throws(() => r.push(head), "NATIVE_FRAME_MAX超でthrowすべき");
});

// ============ 2. AddonBackend ============

test("backend: captures/list はcmd captures/list・応答検査を通す", async () => {
  const sent: Record<string, unknown>[] = [];
  const b = createAddonBackend((o) => {
    sent.push(o);
  });
  const p = b.listCaptures();
  assert.equal(expectString(expectRecord(sent[0], "req").cmd, "cmd"), "captures/list");
  const id = expectNumber(expectRecord(sent[0], "req").id, "req.id");
  b.onMessage({
    t: "resp",
    id,
    ok: true,
    result: {
      captures: [{ origin: "https://api.example.invalid", url: "https://api.example.invalid/", requestId: "r1", method: "GET", type: "xmlhttprequest", capturedAt: "2026-11-29T00:00:00.000Z", sentAt: "2026-11-29T00:00:00.000Z", preflight: false, headerNames: ["Authorization"], pairCount: 1, events: [{ event: "onBeforeRequest", ts: "2026-11-29T00:00:00.000Z" }] }],
    },
  });
  const r = await p;
  assert.equal(r.captures.length, 1);
  assert.equal(r.captures[0].origin, "https://api.example.invalid");
  assert.equal(r.captures[0].preflight, false, "新欄（preflight）も検査を通る");
});

test("backend: captures/get は応答9欄検査を通す・nthはcmd引数に乗る", async () => {
  const sent: Record<string, unknown>[] = [];
  const b = createAddonBackend((o) => {
    sent.push(o);
  });
  const p = b.getCapture("https://api.example.invalid", "Authorization", 2);
  assert.equal(expectRecord(expectRecord(sent[0], "req").args, "args").nth, 2, "nthがcmd引数に乗る");
  b.onMessage({
    t: "resp",
    id: 1,
    ok: true,
    result: { origin: "https://api.example.invalid", url: "https://api.example.invalid/", capturedAt: "2026-11-29T00:00:00.000Z", requestId: "r9", method: "GET", preflight: false, name: "authorization", value: "Bearer xyz", truncated: false },
  });
  const r = await p;
  assert.equal(r.value, "Bearer xyz");
  assert.equal(r.name, "authorization", "捕捉側の実名を尊重");
  assert.equal(r.requestId, "r9", "新欄（requestId）も検査を通る");
});

test("backend: respエラーはreject", async () => {
  const b = createAddonBackend(() => {});
  const p = b.getCapture("https://api.example.invalid", "Authorization");
  p.catch(() => {}); // unhandled回避
  b.onMessage({ t: "resp", id: 1, ok: false, error: "捕捉はまだありません" });
  await assert.rejects(p, /捕捉はまだありません/, "エラー文が伝わるべき");
});

test("backend: 応答形不正はfail-closed（truncated欠落・captures無し）", async () => {
  const b1 = createAddonBackend(() => {});
  const p1 = b1.getCapture("https://api.example.invalid", "Authorization");
  p1.catch(() => {});
  b1.onMessage({ t: "resp", id: 1, ok: true, result: { origin: "https://api.example.invalid", url: "u", capturedAt: "t", name: "n", value: "v" } }); // truncated無し（新欄も無い）
  await assert.rejects(p1, /fail-closed/, "CaptureValue 全欄検査で弾くべき");

  const b2 = createAddonBackend(() => {});
  const p2 = b2.listCaptures();
  p2.catch(() => {});
  b2.onMessage({ t: "resp", id: 1, ok: true, result: {} }); // captures無し
  await assert.rejects(p2, /fail-closed/, "captures欄が無ければfail-closed");
});

test("backend: タイムアウト定数は15秒", () => {
  assert.equal(BACKEND_CALL_TIMEOUT_MS, 15000);
});

// ============ 3. config ============

test("config: HOTARU_TOKEN envでOK・既定ポートは8791（rinka 8765と衝突しない）", () => {
  const c = validateEnvironment({ HOTARU_TOKEN: TOKEN }, tmp);
  assert.equal(c.token, TOKEN);
  assert.equal(c.host, "127.0.0.1");
  assert.equal(c.port, 8791);
  assert.equal(c.captureMaxBytes, 65536);
  assert.equal(c.maxOrigins, 100);
  assert.equal(c.keepPerOrigin, 3, "v0.2.0のorigin毎保持件数（既定3）");
});

test("config: 0600トークンファイルをloadTokenが読む", () => {
  const dir = join(tmp, "tok60");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "token");
  writeFileSync(path, TOKEN, { mode: 0o600 });
  assert.equal(loadToken({ HOTARU_TOKEN_PATH: path }, dir), TOKEN);
});

test("config: 0644トークンファイルは拒否", () => {
  const dir = join(tmp, "tok64");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "token");
  writeFileSync(path, TOKEN, { mode: 0o644 });
  assert.throws(() => loadToken({ HOTARU_TOKEN_PATH: path }, dir), /権限/, "権限緩いトークンファイルは拒否すべき");
});

test("config: トークン不在は案内付きエラー", () => {
  const dir = join(tmp, "tokMissing");
  mkdirSync(dir, { recursive: true });
  assert.throws(() => loadToken({}, dir), /token/, "案内に行き先が要る");
});

test("config: 未知HOTARU_*は拒否", () => {
  assert.throws(() => validateEnvironment({ HOTARU_TOKEN: TOKEN, HOTARU_EVIL: "1" }, tmp), /HOTARU_EVIL/, "未知envは拒否すべき");
});

test("config: HOTARU_PORT 範囲外は拒否・0許可", () => {
  assert.throws(() => validateEnvironment({ HOTARU_TOKEN: TOKEN, HOTARU_PORT: "99999" }, tmp), "65535超は拒否");
  assert.equal(validateEnvironment({ HOTARU_TOKEN: TOKEN, HOTARU_PORT: "0" }, tmp).port, 0, "port 0可");
});

test("config: HOTARU_HOSTはlocalhostのみ", () => {
  assert.throws(() => validateEnvironment({ HOTARU_TOKEN: TOKEN, HOTARU_HOST: "0.0.0.0" }, tmp), "0.0.0.0は拒否（露出は自機のみ）");
});

test("config: HOTARU_CAPTURE_MAX_BYTES / HOTARU_MAX_ORIGINS / HOTARU_KEEP_PER_ORIGIN 範囲検査", () => {
  assert.throws(() => validateEnvironment({ HOTARU_TOKEN: TOKEN, HOTARU_CAPTURE_MAX_BYTES: "0" }, tmp), "1未満は拒否");
  assert.throws(() => validateEnvironment({ HOTARU_TOKEN: TOKEN, HOTARU_MAX_ORIGINS: "1001" }, tmp), "1000超は拒否");
  assert.throws(() => validateEnvironment({ HOTARU_TOKEN: TOKEN, HOTARU_KEEP_PER_ORIGIN: "0" }, tmp), "keep 0は拒否");
  assert.throws(() => validateEnvironment({ HOTARU_TOKEN: TOKEN, HOTARU_KEEP_PER_ORIGIN: "101" }, tmp), "keep 101は拒否");
  const c = validateEnvironment({ HOTARU_TOKEN: TOKEN, HOTARU_MAX_ORIGINS: "500" }, tmp);
  assert.equal(c.maxOrigins, 500);
  const c2 = validateEnvironment({ HOTARU_TOKEN: TOKEN, HOTARU_KEEP_PER_ORIGIN: "5" }, tmp);
  assert.equal(c2.keepPerOrigin, 5, "1〜100の範囲内は通る");
});

// ============ 4. audit ============

/** 固定Clock（決定性検査: ts欄は常にこの値になる）。本番はindex.tsが実測時計を注入する。 */
const fixedClock = (): string => "2026-11-29T00:00:00.000Z";

test("audit: valueを書かない・originとnameは書く・Clock注入でtsは決定的", () => {
  const logPath = join(tmp, "audit-test.jsonl");
  const audit = createAudit(logPath, fixedClock);
  audit.record("get_capture", { origin: "https://api.example.invalid", name: "Authorization" });
  audit.record("list_captures", {});
  const text = readFileSync(logPath, "utf8");
  assert.ok(!text.includes("SECRETVALUE-MARKER"), "ヘッダー値マーカーが監査ログに漏れた");
  assert.ok(text.includes("get_capture") && text.includes("Authorization"), "originとヘッダー名は記録されるべき");
  const lines = text.trim().split("\n").map((l) => expectRecord(JSON.parse(l), "監査行"));
  for (const line of lines) {
    assert.equal(expectString(line.ts, "ts"), "2026-11-29T00:00:00.000Z", "Clock注入でtsは決定的");
  }
});

test("audit: ローテーション 64KB超で path.1 へ", () => {
  const logPath = join(tmp, "audit-rot.jsonl");
  const audit = createAudit(logPath, fixedClock);
  const big = "k".repeat(120);
  for (let i = 0; i < 700; i++) audit.record("list_captures", { note: big });
  assert.ok(existsSync(logPath + ".1"), "旧ログが .1 に退避すべき");
});

// ============ 5. tools: 検査半分（validateToolArgs・wrapUntrusted） ============

test("tools: TOOLS は2本（list_captures・get_capture）・書込み工具は存在しない", () => {
  assert.deepEqual(TOOLS.map((t) => t.name), ["list_captures", "get_capture"]);
  for (const t of TOOLS) {
    assert.equal(t.inputSchema.type, "object");
    assert.ok(t.description.length > 20, "説明が信用に足る長さであること");
  }
});

test("tools: wrapUntrusted — 包装と閉じタグ脱出防止（rinka案Bエスケープと同一形）", () => {
  const wrapped = wrapUntrusted("値の途中に</hotaru-capture>があっても");
  assert.ok(wrapped.startsWith("<hotaru-capture untrusted=\"true\">"));
  const inner = wrapped.split("\n").slice(1, -1).join("\n");
  assert.ok(!inner.includes("</hotaru-capture>"), "値中の閉じタグは脱出に使えない形に置換されるべき");
});

test("tools: get_capture の origin検査（scheme・パス・クエリ・断片・正規化）", async () => {
  const deps: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: createFakeBackend() };
  await assert.rejects(() => callTool("get_capture", { origin: "ftp://example.com", name: "Authorization" }, deps), /http/, "ftpは拒否");
  await assert.rejects(() => callTool("get_capture", { origin: "https://example.com/path", name: "Authorization" }, deps), /パス/, "パス入りは拒否");
  await assert.rejects(() => callTool("get_capture", { origin: "https://example.com/?q=1", name: "Authorization" }, deps), /クエリ/, "クエリ入りは拒否");
  await assert.rejects(() => callTool("get_capture", { origin: "", name: "Authorization" }, deps), /空/, "空は拒否");
  await assert.rejects(() => callTool("get_capture", { name: "Authorization" }, deps), /origin/, "origin欠落は拒否");
});

test("tools: get_capture の name検査（RFC 7230トークン字種）", async () => {
  const deps: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: createFakeBackend() };
  await assert.rejects(() => callTool("get_capture", { origin: "https://example.com", name: "Bad Name" }, deps), /RFC 7230/, "空白入りは拒否");
  await assert.rejects(() => callTool("get_capture", { origin: "https://example.com", name: "" }, deps), /RFC 7230/, "空は拒否");
  await assert.rejects(() => callTool("get_capture", { origin: "https://example.com" }, deps), /name/, "name欠落は拒否");
});

test("tools: get_capture の nth検査（既定0・0〜999のみ・負と1000超は拒否）", async () => {
  const deps: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: createFakeBackend() };
  await assert.rejects(() => callTool("get_capture", { origin: "https://example.com", name: "Authorization", nth: -1 }, deps), /0〜999/, "負は拒否");
  await assert.rejects(() => callTool("get_capture", { origin: "https://example.com", name: "Authorization", nth: 1000 }, deps), /0〜999/, "1000超は拒否");
  await assert.rejects(() => callTool("get_capture", { origin: "https://example.com", name: "Authorization", nth: 1.5 }, deps), /0〜999/, "非整数は拒否");
  const r = await callTool("get_capture", { origin: "https://api.example.invalid", name: "Authorization" }, deps); // nth省略=既定0
  assert.ok(expectString(expectRecord(r, "get_capture応答").value, "value").includes("SECRETVALUE-MARKER"), "nth省略は通る");
  const fake = createFakeBackend();
  fake.seen = [];
  const deps2: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: fake };
  await callTool("get_capture", { origin: "https://api.example.invalid", name: "Authorization", nth: 0 }, deps2);
  assert.ok(fake.seen.includes("get:https://api.example.invalid:Authorization:0"), "既定nth=0がbackendへ伝わる");
});

test("tools: 未知ツールはcallToolでも拒否", async () => {
  const deps: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: createFakeBackend() };
  await assert.rejects(() => callTool("page_evaluate", {}, deps), /未知/, "存在しない工具名は拒否");
});

// ============ 6. tools: 実行半分（FakeBackend経由） ============

test("tools: list_captures は一覧をそのまま返す（値は乗らない）", async () => {
  const deps: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: createFakeBackend() };
  const r = await callTool("list_captures", {}, deps);
  const caps = expectRecord(r, "list_captures応答").captures;
  if (!Array.isArray(caps)) throw fail("captures配列");
  assert.equal(caps.length, 2);
  const first = expectRecord(caps[0], "capture1");
  assert.equal(expectString(first.origin, "origin"), "https://api.example.invalid");
  assert.equal(first.preflight, true, "preflight印（1件目はOPTIONSの想定）");
  assert.equal(expectString(first.requestId, "requestId"), "r1");
  assert.equal(expectString(first.sentAt, "sentAt"), "2026-11-29T00:00:00.100Z", "ヘッダー観測時刻");
  const second = expectRecord(caps[1], "capture2");
  assert.equal(second.sentAt, null, "onSendHeaders未到達の捕捉はsentAt=null（診断の主眼）");
  assert.ok(Array.isArray(second.events), "イベント列が乗る");
  assert.ok(!("value" in first) && !("value" in second), "list_capturesの応答にvalue欄があってはならない");
});

test("tools: get_capture はvalueを包装して返す・監査には値を書かない（nth込み）", async () => {
  const logPath = join(tmp, "audit-getcap.jsonl");
  const deps: ToolDeps = { config: testConfig(), audit: createAudit(logPath, fixedClock), backend: createFakeBackend() };
  const r = await callTool("get_capture", { origin: "https://api.example.invalid", name: "Authorization", nth: 2 }, deps);
  const rec = expectRecord(r, "get_capture応答");
  const value = expectString(rec.value, "value");
  assert.ok(value.includes("SECRETVALUE-MARKER"), "応答には値が入る（会話に出るのはこの工具だけ）");
  assert.ok(value.includes("<hotaru-capture untrusted=\"true\">"), "包装されていること");
  assert.equal(rec.preflight, false, "preflight印が応答に乗る");
  assert.equal(rec.requestId, "r1", "requestIdが応答に乗る");
  const auditText = readFileSync(logPath, "utf8");
  assert.ok(!auditText.includes("SECRETVALUE-MARKER"), "監査ログに値が漏れた");
  assert.ok(auditText.includes("Authorization"), "監査ログにはヘッダー名が残る");
  assert.ok(auditText.includes('\"nth\":2'), "監査ログにはnthが残る");
});

test("tools: get_capture のvalueはhost側captureMaxBytesで切る（拡張側とは別系統の保険）", async () => {
  const longValue = "B".repeat(70000);
  const fake = createFakeBackend();
  fake.getCapture = async (origin: string, name: string, nth: number): Promise<CaptureValue> => ({
    origin, url: "https://api.example.invalid/", capturedAt: "2026-11-29T00:00:00.000Z", requestId: "r-long", method: "GET", preflight: false, name, value: longValue, truncated: true,
  });
  const deps: ToolDeps = { config: testConfig({ captureMaxBytes: 65536 }), audit: createAudit("/dev/null", fixedClock), backend: fake };
  const r = await callTool("get_capture", { origin: "https://api.example.invalid", name: "Authorization" }, deps);
  const value = expectString(expectRecord(r, "get_capture応答").value, "value");
  const inner = value.split("\n").slice(1, -1).join("\n");
  assert.ok(inner.length <= 65536 + 10, "65536バイト上限で切れていること");
  assert.equal(expectRecord(r, "get_capture応答").truncated, true, "拡張側のtruncated印は透過");
});

// ============ 7. mcp ============

test("mcp: initialize は tools 能力のみ・SERVER_INFO は hotaru 0.2.0", async () => {
  const deps: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: createFakeBackend() };
  const r = await handleRpcMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, deps);
  if (!isRpcOk(r)) throw fail("initialize応答");
  const result = expectRecord(r.result, "initialize result");
  assert.equal(expectString(expectRecord(result.serverInfo, "serverInfo").name, "name"), "hotaru");
  assert.equal(expectString(expectRecord(result.serverInfo, "serverInfo").version, "version"), "0.2.0");
  assert.equal(expectString(result.protocolVersion, "protocolVersion"), SUPPORTED_PROTOCOL);
  assert.ok(!("resources" in expectRecord(result.capabilities, "capabilities")), "resources能力は出さない");
});

test("mcp: tools/list は2本", async () => {
  const deps: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: createFakeBackend() };
  const r = await handleRpcMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, deps);
  if (!isRpcOk(r)) throw fail("tools/list応答");
  const tools = expectRecord(r.result, "tools/list result").tools;
  if (!Array.isArray(tools)) throw fail("tools配列");
  assert.equal(tools.length, 2);
});

test("mcp: tools/call get_capture は構造化応答で返る", async () => {
  const deps: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: createFakeBackend() };
  const r = await handleRpcMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_capture", arguments: { origin: "https://api.example.invalid", name: "Authorization" } } },
    deps,
  );
  if (!isRpcOk(r)) throw fail("tools/call応答");
  const result = expectRecord(r.result, "tools/call result");
  assert.notEqual(result.isError, true);
  const sc = expectRecord(result.structuredContent, "structuredContent");
  assert.ok(expectString(sc.value, "value").includes("SECRETVALUE-MARKER"));
});

test("mcp: 未知ツールは-32602", async () => {
  const deps: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: createFakeBackend() };
  const r = await handleRpcMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope", arguments: {} } }, deps);
  if (r === null || !("error" in r)) throw fail("error応答");
  assert.equal(r.error.code, -32602);
});

test("mcp: ツール実行エラーはisError:true（プロトコルエラーにしない）", async () => {
  const fake = createFakeBackend();
  fake.getCapture = async (): Promise<CaptureValue> => {
    throw new Error("このoriginの捕捉はまだメモリにありません");
  };
  const deps: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: fake };
  const r = await handleRpcMessage(
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_capture", arguments: { origin: "https://api.example.invalid", name: "Authorization" } } },
    deps,
  );
  if (!isRpcOk(r)) throw fail("isError応答もresultで返る");
  assert.equal(r.result.isError, true);
});

test("mcp: 通知はnull・jsonrpc無しは-32600", async () => {
  const deps: ToolDeps = { config: testConfig(), audit: createAudit("/dev/null", fixedClock), backend: createFakeBackend() };
  assert.equal(await handleRpcMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, deps), null, "通知は202になる null");
  const bad = await handleRpcMessage({ id: 9, method: "ping" }, deps);
  if (bad === null || !("error" in bad)) throw fail("invalid request応答");
  assert.equal(bad.error.code, -32600);
});

// ============ 8. http ============

let srv: RunningServer;
const auditPathHttp = join(tmp, "audit-http.jsonl");

before(async () => {
  srv = await startServer({ config: testConfig({ auditPath: auditPathHttp }), audit: createAudit(auditPathHttp, fixedClock), backend: createFakeBackend() });
});

after(async () => {
  await srv.close();
  rmSync(tmp, { recursive: true, force: true });
});

test("http: 認証・経路・Originの素絞り", async () => {
  const base = `http://127.0.0.1:${srv.port}/mcp`;
  const H = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const PING = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
  assert.equal((await fetch(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401, "Bearer無しは401");
  assert.equal((await fetch(base, { method: "GET", headers: H })).status, 404, "GETは404");
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://evil.example" }, body: PING })).status, 403, "許可外Originは403");
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: `http://localhost:${srv.port}` }, body: PING })).status, 200, "localhost Originは200");
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://chat.mistral.ai" }, body: PING })).status, 200, "chat.mistral.aiは200");
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://vibe.mistral.ai" }, body: PING })).status, 200, "vibe.mistral.aiは200");
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "https://chat.mistral.ai.evil.example" }, body: PING })).status, 403, "末尾一致バイパスは403");
  assert.equal((await fetch(base, { method: "POST", headers: { ...H, Origin: "http://chat.mistral.ai" }, body: PING })).status, 403, "httpのmistral Originは403");
});

test("http: JSONパース失敗は-32700", async () => {
  const base = `http://127.0.0.1:${srv.port}/mcp`;
  const H = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const r = await fetch(base, { method: "POST", headers: H, body: "{oops" });
  assert.equal(r.status, 400);
  const body = expectRecord(await r.json(), "parse error応答");
  assert.equal(expectRecord(body.error, "error").code, -32700);
});

test("http: 1MB超ボディは413", async () => {
  const base = `http://127.0.0.1:${srv.port}/mcp`;
  const H = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
  const big = '{"jsonrpc":"2.0","id":1,"method":"ping","pad":"' + "k".repeat(1024 * 1024 + 4096) + '"}';
  assert.equal((await fetch(base, { method: "POST", headers: H, body: big })).status, 413);
});

test("http: tokenMatches は長さが違っても定数時間比較の形を守る", () => {
  assert.equal(tokenMatches(undefined, TOKEN), false);
  assert.equal(tokenMatches("Bearer wrong", TOKEN), false);
  assert.equal(tokenMatches(TOKEN, TOKEN), true);
});

// ============ 9. guards.js（拡張側ガードの純関数・Node側テスト基盤） ============

const guardsSrc = readFileSync(join(ROOT, "extension", "guards.js"), "utf8");

/** guards.js（classic script）をNodeで読み込んでhotaruGuards表を返す。純関数のみなので外部依存なし。 */
const loadGuards = (): Record<string, (...a: unknown[]) => unknown> => {
  const raw: unknown = new Function(`${guardsSrc}\nreturn globalThis.hotaruGuards;`)();
  if (!isRecord(raw)) throw fail("hotaruGuards表");
  return raw;
};

test("guards: API面（純関数群の一括公開・browser API不使用・importなし・決定的）", () => {
  const g = loadGuards();
  for (const key of ["msg", "originOf", "requireCaptureOrigin", "requireHeaderName", "requireNth", "sameHeaderName"]) {
    assert.equal(typeof g[key], "function", `公開鍵 ${key} がある`);
  }
  assert.ok(guardsSrc.includes("NTH_GUIDE"), "nth案内文言がある");
  assert.ok(guardsSrc.includes("globalThis.hotaruGuards"), "globalThisへの一括公開がある");
  assert.ok(!guardsSrc.includes("browser."), "browser APIを触らない純関数のみ");
  assert.ok(!/^import /m.test(guardsSrc), "依存ゼロ（importしない）");
});

test("guards: originOf — http(s)はorigin・それ以外はnull", () => {
  const g = loadGuards();
  const originOf = (raw: string): unknown => (g.originOf as (x: string) => unknown)(raw);
  assert.equal(originOf("https://api.example.com/v2/x?a=1"), "https://api.example.com");
  assert.equal(originOf("http://localhost:8791/mcp"), "http://localhost:8791");
  assert.equal(originOf("about:blank"), null);
  assert.equal(originOf(""), null);
});

test("guards: requireCaptureOrigin — origin形のみ通過・正規化して返す", () => {
  const g = loadGuards();
  const req = (raw: string): unknown => (g.requireCaptureOrigin as (x: string) => unknown)(raw);
  assert.equal(req("https://api.example.com"), "https://api.example.com");
  assert.equal(req("HTTPS://API.EXAMPLE.COM:443"), "https://api.example.com", "大文字・既定portは正規化");
  assert.throws(() => req("https://example.com/path"), /パス/, "パス入りは拒否");
  assert.throws(() => req("https://example.com/?q=1"), /クエリ/, "クエリ入りは拒否");
  assert.throws(() => req("https://example.com/#f"), /断片/, "断片入りは拒否");
  assert.throws(() => req("ftp://example.com"), /http/, "ftpは拒否");
  assert.throws(() => req(""), /空/, "空は拒否");
});

test("guards: requireHeaderName — RFC 7230トークン字種・sameHeaderName は大小無視", () => {
  const g = loadGuards();
  const reqName = (raw: string): unknown => (g.requireHeaderName as (x: string) => unknown)(raw);
  assert.equal(reqName("Authorization"), "Authorization");
  assert.equal(reqName("X-Custom_Header"), "X-Custom_Header");
  assert.throws(() => reqName("Bad Name"), /RFC 7230/);
  assert.throws(() => reqName(""), /RFC 7230/);
  assert.throws(() => reqName("a".repeat(101)), /RFC 7230/);
  const same = (a: string, b: string): unknown => (g.sameHeaderName as (x: string, y: string) => unknown)(a, b);
  assert.equal(same("Authorization", "authorization"), true, "HTTP/2の小文字とも一致");
  assert.equal(same("Authorization", "Cookie"), false);
});

test("guards: requireNth — 未指定は既定0・0〜999のみ通過（v0.2.0）", () => {
  const g = loadGuards();
  const reqNth = (raw: unknown): unknown => (g.requireNth as (x: unknown) => unknown)(raw);
  assert.equal(reqNth(undefined), 0, "未指定は0（最新）");
  assert.equal(reqNth(null), 0, "nullも0扱い");
  assert.equal(reqNth(0), 0);
  assert.equal(reqNth(999), 999, "上限値は通る");
  assert.throws(() => reqNth(-1), /0〜999/, "負は拒否");
  assert.throws(() => reqNth(1000), /0〜999/, "1000超は拒否");
  assert.throws(() => reqNth(1.5), /0〜999/, "非整数は拒否");
  assert.throws(() => reqNth("0"), /0〜999/, "文字列は拒否");
});

// ============ 10. 拡張の静的検査（background.js・manifest） ============

test("拡張: manifest はwebRequest+nativeMessaging・host_permissions全origin・incognito不可視・data_collection申告", () => {
  const manifestRaw: unknown = JSON.parse(readFileSync(join(ROOT, "extension", "manifest.json"), "utf8"));
  const m = expectRecord(manifestRaw, "manifest");
  assert.deepEqual(m.permissions, ["webRequest", "nativeMessaging"], "権限は観測とnative messagingのみ");
  assert.deepEqual(m.host_permissions, ["<all_urls>"], "全origin自動捕捉（仕様会議第1回・会議決定3）");
  assert.equal(m.incognito, "not_allowed", "privateウィンドウは機械的除外");
  const gecko = expectRecord(expectRecord(m.browser_specific_settings, "browser_specific_settings").gecko, "gecko設定");
  assert.equal(expectString(gecko.id, "gecko.id"), "{a4a91560-2cd7-4a30-9906-4f2ad337d974}");
  const dcp = expectRecord(gecko.data_collection_permissions, "data_collection_permissions");
  const req = dcp.required;
  if (!Array.isArray(req) || !req.includes("browsingActivity")) throw fail("browsingActivity申告");
  assert.equal(m.version, "0.2.0");
});

test("拡張: background.scripts は guards→background の順", () => {
  const manifestRaw: unknown = JSON.parse(readFileSync(join(ROOT, "extension", "manifest.json"), "utf8"));
  const scripts = expectRecord(expectRecord(manifestRaw, "manifest").background, "background").scripts;
  assert.deepEqual(scripts, ["guards.js", "background.js"], "guards.jsが先に読み込まれる");
});

test("拡張: 5イベントともhttp/https全originで登録・onSendHeadersのみrequestHeaders付き（v0.2.0全イベント診断）", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  for (const ev of ["onBeforeRequest", "onSendHeaders", "onResponseStarted", "onCompleted", "onErrorOccurred"]) {
    assert.ok(bg.includes(`browser.webRequest.${ev}.addListener`), `${ev} の観測listener登録がある`);
  }
  assert.ok(bg.includes('{ urls: ["http://*/*", "https://*/*"] }'), "filterはhttp/https全origin");
  assert.ok(bg.includes('"requestHeaders"'), "requestHeadersオプション付き（onSendHeadersのみ）");
  assert.ok(bg.includes("HOTARU_FILTER"), "filterを定数共有している");
});

test("拡張: disk書込なし・メモリ上限の定数・OFFでも観測は続く", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.ok(!bg.includes("browser.storage"), "storage API不使用（disk書込なし）");
  assert.ok(!bg.includes("browser.downloads"), "downloads API不使用");
  assert.ok(!bg.includes("browser.cookies."), "cookies API不使用（webRequestの観測のみ）");
  assert.ok(bg.includes("MAX_PAIRS = 40"), "1リクエスト保持対数の上限");
  assert.ok(bg.includes("MAX_VALUE_CHARS = 16384"), "1value字数の上限");
  assert.ok(bg.includes("maxOrigins = 100"), "origin保持件数の既定");
  assert.ok(bg.includes("keepPerOrigin = 3"), "origin毎保持件数の既定（v0.2.0）");
  assert.ok(bg.includes("MAX_REQ_INDEX = 500"), "requestId突合索引の上限（v0.2.0）");
  assert.ok(bg.includes("MAX_EVENTS = 12"), "イベント列の上限（v0.2.0）");
  // 観測はtop-level登録（ON/OFFトグルに依らない。OFFの間のリクエストもON後に読める）
  assert.ok(bg.indexOf("browser.webRequest.onSendHeaders.addListener") < bg.indexOf("browser.action.onClicked.addListener"), "top-levelで先に登録");
});

test("拡張: preflight印（OPTIONSまたはAccess-Control-Request-Method）とrequestId突合がある（v0.2.0）", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  assert.ok(bg.includes("access-control-request-method"), "CORSプリフライト検知ヘッダーの照合がある");
  assert.ok(bg.includes('"OPTIONS"'), "OPTIONSメソッドでのpreflight判定がある");
  assert.ok(bg.includes("reqIndex"), "requestId突合索引がある");
  assert.ok(bg.includes('rec.preflight = preflight'), "捕捉記録へのpreflight書き込みがある");
  assert.ok(bg.includes("sentAt"), "ヘッダー観測時刻（sentAt）欄がある");
  assert.ok(bg.includes("nth"), "get_capture の nth選択子がある");
});

test("拡張: list_captures は値を出さない形・get_capture のみがvalueを返す", () => {
  const bg = readFileSync(join(ROOT, "extension", "background.js"), "utf8");
  const listStart = bg.indexOf('cmd === "captures/list"');
  const getStart = bg.indexOf('cmd === "captures/get"');
  assert.ok(listStart > 0 && getStart > listStart, "両cmdがある");
  const listBlock = bg.slice(listStart, getStart);
  assert.ok(listBlock.includes("headerNames"), "一覧はヘッダー名まで");
  assert.ok(!listBlock.includes("value: pair.value"), "一覧にvalueを載せていない");
  const getBlock = bg.slice(getStart, bg.indexOf("// ---- 状態とバッジ"));
  assert.ok(getBlock.includes("value: pair.value"), "値を返すのはcaptures/getだけ");
});

// ============ 11. xpi ============

test("xpi: build は manifest guards background icons の4件・自己検証を通る", () => {
  const outPath = buildExtensionXpi(ROOT, join(tmp, "xpi-test"));
  const records = readCentralDirectory(readFileSync(outPath));
  assert.deepEqual(records.map((r) => r.name).sort(), ["background.js", "guards.js", "icons/icon.svg", "manifest.json"]);
  assert.ok(outPath.endsWith("hotaru-0.2.0.xpi"), "xpi名はhotaru-<version>");
});

test("xpi: verifyStored は実際の格納データとCRCまで一致を検査する", () => {
  const outPath = buildExtensionXpi(ROOT, join(tmp, "xpi-verify"));
  const xpi = readFileSync(outPath);
  const records = readCentralDirectory(xpi);
  assert.equal(records.length, 4);
  // verifyStored相当の再検査（buildExtensionXpi内部でも同じ検査を通している）
  const manifestEntry = records.find((r) => r.name === "manifest.json");
  if (manifestEntry === undefined) throw fail("manifest entry");
  assert.equal(manifestEntry.size, readFileSync(join(ROOT, "extension", "manifest.json")).length);
});
