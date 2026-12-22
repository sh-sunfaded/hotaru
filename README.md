# hotaru (Firefly)

English | [日本語](README.ja.md)

A bridge that tracks http/https requests sent by Firefox across all webRequest events, keeps captures with headers in memory per origin, and lets Vibe Work (MCP) read them through 2 READ tools. An independent tool that miniaturizes the skeleton of rinka (firefly) (extension + native host + HTTP MCP), without touching the rinka main body or rinka repo.

**Why**: To eliminate the procedure of hand-copying values that can only be obtained via the browser path (such as SPA Bearer tokens) from the devtools network panel and passing them to AI. Just log in and operate the site; request headers such as Authorization are captured automatically and can be pulled out with a single `get_capture`.

## Features

- **Generic header observation**: Not limited to Authorization; all request headers are kept as "the latest N requests per origin (default 3)" (Cookies, X-Api-Key, etc. are treated in the same frame as one header)
- **Automatic capture of all origins**: Observes all http/https requests (no watchlist setting)
- **Memory only**: No disk writes at all. Disappears on browser restart or extension reload
- **Values only appear in the conversation via the get_capture response**: list_captures goes only as far as header names and counts. Audit logs also contain only origin, header name, and nth (values are never written)
- **All-event diagnostics (v0.2.0)**: Correlates onBeforeRequest / onSendHeaders / onResponseStarted / onCompleted / onErrorOccurred by requestId and keeps the event sequence of "how far it arrived". Isolation such as "only visible at preflight" can be read with a single list_captures. preflights (CORS preflight OPTIONS) are marked
- **READ only**: No write tools exist (toggles have only 2 states: OFF/ON)
- Zero dependencies: Node 22 `--experimental-strip-types`, pure standard library only (same composition as rinka)

## How it works

A mini version with the same structure as rinka.

```
Vibe Work ──HTTPS──> Funnel/relay ──> 127.0.0.1:8791/mcp（host: Node 22）
                                        │  Native Messaging（4-byte length prefix + JSON）
                                        ▼
                       Firefox extension（always observing with webRequest.onSendHeaders）
```

- Toolbar icon: OFF = host absent / ON = Firefox spawns the host with `connectNative("hotaru")` (returning to OFF kills the Firefox host)
- Observation is always registered independently of the toggle (requests sent while OFF can be read after turning ON)
- AMO distribution is unlisted. `data_collection_permissions: browsingActivity` has been declared

## 2 tools (READ only)

| Tool | Arguments | Returns |
| --- | --- | --- |
| `list_captures` | none | List of captured requests (origin, URL, requestId, method, type, capture time, header observation time, preflight mark, header name list, count, event sequence. Latest N per origin, newest first). No values |
| `get_capture` | `origin` (in the form scheme://host:port), `name` (header name, case-insensitive match), `nth` (default 0=latest, 0-based) | One value of the specified header from the specified capture (origin+nth), with the real name on the capture side, preflight mark, and truncated mark |

## Security design

Inherits only the aspects of rinka's 8 articles that apply to this tool:

1. **Exposure only in use**: The host process disappears when the toggle is OFF. `HOTARU_HOST` is localhost only
2. **One key**: Bearer (0600 token file `~/.config/hotaru/token`). Constant-time comparison. Origin allowlist is localhost + chat/vibe.mistral.ai
3. **Private windows mechanically excluded** (manifest `incognito: not_allowed`)
4. **No values in audit logs**: `get_capture` records only origin, header name, and nth. Header values (Bearer etc.) never remain in audits
5. **Memory only**: No disk writes. Limits are 100 origins (`HOTARU_MAX_ORIGINS`), 3 per origin (`HOTARU_KEEP_PER_ORIGIN`), 40 pairs per request, 16384 characters per value (truncated with a mark when exceeded), 500 requestId correlation indexes, 12 event sequences
6. **Do not trust return values**: Values are wrapped in `<hotaru-capture untrusted="true">`, and wrapper escape (injected closing tags) is prevented by rinka plan-B escaping
7. **Known exposure**: The `get_capture` response carries sensitive values as-is into the conversation. Same exposure as hand-copying; pass-by-reference integration (handoff without going through the conversation) is behind a demand gate

## Known limitations

- Only the **latest N requests per origin** are kept (default 3, not a long history). Earlier requests are discarded
- Memory disappears on extension reload or browser restart (re-login required)
- Fetches inside Service Workers can be observed by webRequest, but requests from processes outside the browser are of course not captured
- Requests to hotaru's own host (127.0.0.1:8791) can also become observation targets (no real harm since the Bearer is its own token, but they appear in the list)

## Environment variables (only 8 HOTARU_* variables. Unknown HOTARU_* are rejected at startup)

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOTARU_TOKEN` | - | Bearer (for tests/CLI override. Normally the token file) |
| `HOTARU_TOKEN_PATH` | `~/.config/hotaru/token` | Location of the 0600 token file |
| `HOTARU_HOST` | `127.0.0.1` | localhost only |
| `HOTARU_PORT` | `8791` | Does not collide with rinka (8765). 0=ephemeral |
| `HOTARU_AUDIT_PATH` | `~/.config/hotaru/audit.jsonl` | Audit log (rotates one generation at 64KB) |
| `HOTARU_CAPTURE_MAX_BYTES` | `65536` | Value byte limit of the get_capture response (the only enforcement point on the host side) |
| `HOTARU_MAX_ORIGINS` | `100` | Number of origins kept on the extension side (1–1000, passed to the addon as {t:"cfg"}) |
| `HOTARU_KEEP_PER_ORIGIN` | `3` | Number kept per origin on the extension side (1–100, passed to the addon as {t:"cfg"}・v0.2.0) |

## Setup (assuming Linux / NixOS)

```bash
bash tools/install-host.sh          # generate ~/.mozilla/native-messaging-hosts/hotaru.json (gecko.id read directly from the manifest)
node --experimental-strip-types --no-warnings tools/build-xpi.ts   # dist/hotaru-0.2.0.xpi
# sign via AMO (unlisted) → permanent install to Firefox
# about:addons → hotaru → permissions → allow "Access your data for all websites" (only once right after permanent install)
```

Register on the Vibe Work side like rinka: `http://127.0.0.1:8791/mcp` (that URL if via Funnel/relay) and Bearer.

## Checks when the connection drops

```bash
bash native-host/install/hotaru-host.sh check            # local
bash native-host/install/hotaru-host.sh check https://<tailnet>.ts.net/mcp   # via funnel
```

How to read response codes is the same as rinka: 200/202=host normal (review Vibe-side registration) / 401=token mismatch / 403=Origin・funnel path / 404=URL does not reach /mcp / unreachable=host down.

## Development

```bash
node --experimental-strip-types --no-warnings test/run-tests.ts   # 51 tests
bash tools/ts-style-check.sh                                      # syntax conventions (function declarations・interface・any・as assertions・direct Date references・empty catch mechanical checks)
nix build                                                          # derivation that runs tests in buildPhase
```

## Roadmap

- Pass-by-reference integration (passing get_capture values to another tool without bringing them into the conversation): demand gate
- watchlist scheme (limited capture instead of all origins automatically): to be deliberated as a setting if demand arises

## Changelog

- v0.2.0 (2026-12-02・2nd specification meeting): all-event diagnostics (5-event requestId correlation・event sequences)・preflight mark・N-keep per origin (`HOTARU_KEEP_PER_ORIGIN`・default 3)・nth added to get_capture
- v0.1.0 (2026-11-29): first edition

## License

Apache-2.0 (same as rinka. See LICENSE file)
