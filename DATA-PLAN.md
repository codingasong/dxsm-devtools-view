# Data Plan

## Context provenance
- `再给我个可视化窗口 我看看你怎么操作的 / 做一个` (verbatim user request; wants to watch the assistant operate WeChat DevTools)
- Parent follow-up: DevTools runs on Xvfb :99; a screenshot loop writes `/home/hatch/workspace/wechat-devtools-test/live.jpg` (900x800 JPEG) every ~2 seconds. Build a near-real-time viewer: server action reads that file and returns base64 data URL + mtime; frontend polls every 2s, shows last-updated time and “画面延迟约 2 秒”, pause/resume button, adaptive width, dark background. If the server cannot read the absolute path, provide `update_frame` (accept base64, store) + `get_frame` (return latest) and state clearly that the main conversation must push frames. No fake/sample imagery. UI in Simplified Chinese.

## Tested sources
### Local screenshot file `/home/hatch/workspace/wechat-devtools-test/live.jpg`
**Used by**: `getFrame` server action (primary path)
**Test command**: `ls -l .../live.jpg; file .../live.jpg; stat -c '%y %s' .../live.jpg; sleep 3; stat -c '%y %s' .../live.jpg`
**Sample output**: `-rw-rw---- 1 root root 12822 Dec 30 07:16 live.jpg`; `JPEG image data, baseline, precision 8, 900x800`; mtime advanced from `2026-12-30 07:16:25 UTC` to `07:16:28 UTC` within 3s, confirming the loop is live.
**Processing**: Server action reads the fixed absolute path with Node/Bun fs, returns `data:image/jpeg;base64,...` plus mtime ISO string and byte size. No transformation. If read fails (missing/unreadable), fall back to the latest pushed frame (see below) and report `source: "push"`; if neither exists, return an honest empty state — never a placeholder image.

### Push fallback (`updateFrame` / stored latest frame)
**Used by**: `updateFrame` (owner-only write), `getFrame` fallback read
**Test command**: N/A — implemented as insurance; verified during audit by invoking the action in the sandbox if the direct file read fails there.
**Processing**: Accepts base64 JPEG/PNG (size-capped), stores bytes via `ctx.blobs` under a fixed key, records metadata (updated_at, content type) in a single-row DB table. `getFrame` returns its blob URL when the file path is unavailable or older than the pushed frame.

## Long-term data behavior
- **Refresh policy**: Client polls `getFrame` every 2 seconds (paused state stops polling). No cron/schedule; the external screenshot loop is the producer.
- **Growth**: At most one stored fallback frame (overwritten); no history.
- **Ordering**: Single latest frame only.
- **Time semantics**: Frame mtime is an instant; rendered viewer-local (Asia/Shanghai for the user) with relative age ("x 秒前"). Stale warning when frame age > 10s.

## Rejected approaches
- **Tried**: True live streaming (WebRTC/MJPEG server).
  **Why rejected**: No streaming channel exists from the desktop/Xvfb into the artifact; 2s screenshot polling is what the parent specified and matches the producer loop.
- **Tried**: Sample/demo screenshot for the empty state.
  **Why rejected**: Explicitly forbidden — would masquerade as live画面. Empty state is text-only and honest.
