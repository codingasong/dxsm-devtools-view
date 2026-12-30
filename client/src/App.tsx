// 近实时画面查看器：每 2 秒轮询 get_frame，显示微信开发者工具的最新截图。
// 画面来自本机截屏循环写入的文件（或 update_frame 推送的帧）；没有画面时
// 显示诚实的空状态，绝不用示例图冒充。
//
// 截屏是整个虚拟桌面，IDE 窗口只占中间一块、四周大片纯黑。显示前先用
// canvas 在缩小图上检测非黑区域并裁掉黑边，让画面铺满宽度；支持双击 /
// 双指缩放拖动看细节，轮询换帧不重置缩放状态。

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";

type Frame = ApiResponse<typeof api, "get_frame">;

const POLL_MS = 2000;
const STALE_AFTER_MS = 10_000;
const MIN_SCALE = 1;
const MAX_SCALE = 5;
const DOUBLE_TAP_SCALE = 2.5;

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  return d.toLocaleTimeString("zh-CN", { hour12: false });
}

function formatAge(updatedAt: string, nowMs: number): string {
  const ageMs = nowMs - Date.parse(updatedAt);
  if (!Number.isFinite(ageMs) || ageMs < 0) return "刚刚";
  const seconds = Math.floor(ageMs / 1000);
  if (seconds < 2) return "刚刚";
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  return `${Math.floor(minutes / 60)} 小时前`;
}

type DisplayFrame = {
  src: string;
  width: number;
  height: number;
  /** Object URL we created for the cropped frame; revoke when replaced. */
  blobUrl: string | null;
};

/**
 * Crop the pure-black border off a frame. Detection runs on a 180px-wide
 * sample (cheap); the crop itself is one full-res canvas draw + JPEG encode
 * per 2s frame. Any failure (tainted canvas, no content, crop ≈ whole
 * frame) falls back to the original image untouched.
 */
async function cropBlackBorders(imageUrl: string): Promise<DisplayFrame> {
  const img = new Image();
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("frame load failed"));
    img.src = imageUrl;
  });
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const original: DisplayFrame = { src: imageUrl, width: w || 900, height: h || 800, blobUrl: null };
  if (!w || !h) return original;

  try {
    const sampleW = 180;
    const sampleH = Math.max(1, Math.round((sampleW * h) / w));
    const sample = document.createElement("canvas");
    sample.width = sampleW;
    sample.height = sampleH;
    const sctx = sample.getContext("2d", { willReadFrequently: true });
    if (!sctx) return original;
    sctx.drawImage(img, 0, 0, sampleW, sampleH);
    const pixels = sctx.getImageData(0, 0, sampleW, sampleH).data;

    let minX = sampleW;
    let minY = sampleH;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < sampleH; y++) {
      for (let x = 0; x < sampleW; x++) {
        const i = (y * sampleW + x) * 4;
        const r = pixels[i] ?? 0;
        const g = pixels[i + 1] ?? 0;
        const b = pixels[i + 2] ?? 0;
        if (r > 28 || g > 28 || b > 28) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return original; // all black — nothing to crop to

    // Small margin so window edges/shadows are not clipped.
    minX = Math.max(0, minX - 2);
    minY = Math.max(0, minY - 2);
    maxX = Math.min(sampleW - 1, maxX + 2);
    maxY = Math.min(sampleH - 1, maxY + 2);

    const sx = Math.floor((minX / sampleW) * w);
    const sy = Math.floor((minY / sampleH) * h);
    const sw = Math.ceil(((maxX - minX + 1) / sampleW) * w);
    const sh = Math.ceil(((maxY - minY + 1) / sampleH) * h);
    // Degenerate sliver or essentially the whole frame: keep original.
    if (sw < w * 0.08 || sh < h * 0.08) return original;
    if (sw >= w * 0.97 && sh >= h * 0.97) return original;

    const canvas = document.createElement("canvas");
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext("2d");
    if (!ctx) return original;
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", 0.88),
    );
    if (!blob) return original;
    const blobUrl = URL.createObjectURL(blob);
    return { src: blobUrl, width: sw, height: sh, blobUrl };
  } catch {
    return original;
  }
}

type View = { scale: number; tx: number; ty: number };
const IDENTITY_VIEW: View = { scale: 1, tx: 0, ty: 0 };

export function App() {
  const [paused, setPaused] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [display, setDisplay] = useState<DisplayFrame | null>(null);
  const [view, setView] = useState<View>(IDENTITY_VIEW);
  const stageRef = useRef<HTMLDivElement>(null);
  const displayRef = useRef<DisplayFrame | null>(null);
  const viewRef = useRef<View>(IDENTITY_VIEW);
  const processedUrlRef = useRef<string | null>(null);

  const frame = useQuery({
    queryKey: ["frame"],
    queryFn: () => api.get_frame({}),
    refetchInterval: paused ? false : POLL_MS,
    refetchIntervalInBackground: false,
  });

  // 1s tick so “x 秒前” and the stale warning stay honest between polls.
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const data: Frame | undefined = frame.data;
  const imageUrl = data?.available ? data.imageUrl : null;
  const hasImage = imageUrl !== null;

  // Crop black borders off each new frame. The previous frame stays on
  // screen until the cropped one is ready, and the zoom view is untouched.
  useEffect(() => {
    if (!imageUrl) {
      processedUrlRef.current = null;
      if (displayRef.current?.blobUrl) URL.revokeObjectURL(displayRef.current.blobUrl);
      displayRef.current = null;
      setDisplay(null);
      return;
    }
    if (processedUrlRef.current === imageUrl) return;
    processedUrlRef.current = imageUrl;
    let cancelled = false;
    void cropBlackBorders(imageUrl)
      .catch(() => null)
      .then((next) => {
        if (cancelled || !next) {
          if (next?.blobUrl) URL.revokeObjectURL(next.blobUrl);
          return;
        }
        const prev = displayRef.current;
        displayRef.current = next;
        setDisplay(next);
        if (prev?.blobUrl && prev.blobUrl !== next.blobUrl) {
          URL.revokeObjectURL(prev.blobUrl);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [imageUrl]);

  const updatedAt = data?.updatedAt ?? null;
  const ageMs = updatedAt ? nowMs - Date.parse(updatedAt) : null;
  const stale = ageMs !== null && ageMs > STALE_AFTER_MS;
  const live = !paused && data?.available === true && !stale;

  const statusText = paused
    ? "已暂停"
    : frame.isPending
      ? "连接中…"
      : data?.available
        ? stale
          ? "画面停滞"
          : "直播中"
        : "无信号";

  const dotClass = paused
    ? "bg-[var(--dim)]"
    : live
      ? "bg-[var(--accent)] motion-safe:animate-pulse"
      : stale && data?.available
        ? "bg-[var(--warn)]"
        : "bg-[var(--dim)]";

  const toggleFullscreen = () => {
    const el = stageRef.current;
    if (!el) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void el.requestFullscreen?.().catch(() => {});
    }
  };

  // --- Zoom / pan -----------------------------------------------------------
  const applyView = (next: View) => {
    const stage = stageRef.current;
    const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, next.scale));
    if (scale <= 1.01 || !stage) {
      viewRef.current = IDENTITY_VIEW;
      setView(IDENTITY_VIEW);
      return;
    }
    const maxTx = ((scale - 1) * stage.clientWidth) / 2;
    const maxTy = ((scale - 1) * stage.clientHeight) / 2;
    const clamped: View = {
      scale,
      tx: Math.min(maxTx, Math.max(-maxTx, next.tx)),
      ty: Math.min(maxTy, Math.max(-maxTy, next.ty)),
    };
    viewRef.current = clamped;
    setView(clamped);
  };

  /** Zoom to `scale` keeping the content under stage-relative point (mx,my) fixed. */
  const zoomAt = (scale: number, mx: number, my: number) => {
    const cur = viewRef.current;
    const ratio = scale / cur.scale;
    applyView({
      scale,
      tx: mx - ratio * (mx - cur.tx),
      ty: my - ratio * (my - cur.ty),
    });
  };

  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const gestureRef = useRef<{
    mode: "pan" | "pinch";
    startX: number;
    startY: number;
    startView: View;
    startDist: number;
    startMidX: number;
    startMidY: number;
    moved: boolean;
    downTime: number;
  } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);

  const stagePoint = (clientX: number, clientY: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: clientX - rect.left - rect.width / 2,
      y: clientY - rect.top - rect.height / 2,
    };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!hasImage) return;
    stageRef.current?.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pointers = [...pointersRef.current.values()];
    if (pointers.length === 2) {
      const [a, b] = pointers as [{ x: number; y: number }, { x: number; y: number }];
      const mid = stagePoint((a.x + b.x) / 2, (a.y + b.y) / 2);
      gestureRef.current = {
        mode: "pinch",
        startX: e.clientX,
        startY: e.clientY,
        startView: viewRef.current,
        startDist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        startMidX: mid.x,
        startMidY: mid.y,
        moved: true,
        downTime: performance.now(),
      };
    } else if (pointers.length === 1) {
      gestureRef.current = {
        mode: "pan",
        startX: e.clientX,
        startY: e.clientY,
        startView: viewRef.current,
        startDist: 0,
        startMidX: 0,
        startMidY: 0,
        moved: false,
        downTime: performance.now(),
      };
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const gesture = gestureRef.current;
    if (!gesture) return;
    const pointers = [...pointersRef.current.values()];

    if (gesture.mode === "pinch" && pointers.length >= 2) {
      const [a, b] = pointers as [{ x: number; y: number }, { x: number; y: number }];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const mid = stagePoint((a.x + b.x) / 2, (a.y + b.y) / 2);
      const scale = gesture.startView.scale * (dist / gesture.startDist);
      const ratio = scale / gesture.startView.scale;
      applyView({
        scale,
        tx: mid.x - ratio * (gesture.startMidX - gesture.startView.tx),
        ty: mid.y - ratio * (gesture.startMidY - gesture.startView.ty),
      });
      return;
    }

    if (gesture.mode === "pan") {
      const dx = e.clientX - gesture.startX;
      const dy = e.clientY - gesture.startY;
      if (Math.hypot(dx, dy) > 6) gesture.moved = true;
      if (gesture.moved && gesture.startView.scale > 1) {
        applyView({
          scale: gesture.startView.scale,
          tx: gesture.startView.tx + dx,
          ty: gesture.startView.ty + dy,
        });
      }
    }
  };

  const onPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    const wasTracked = pointersRef.current.delete(e.pointerId);
    const gesture = gestureRef.current;
    if (!wasTracked || !gesture) return;

    const remaining = [...pointersRef.current.values()];
    if (remaining.length === 1) {
      // Pinch ended with one finger left: re-anchor pan so it doesn't jump.
      const [p] = remaining as [{ x: number; y: number }];
      gestureRef.current = {
        mode: "pan",
        startX: p.x,
        startY: p.y,
        startView: viewRef.current,
        startDist: 0,
        startMidX: 0,
        startMidY: 0,
        moved: true,
        downTime: performance.now(),
      };
      return;
    }
    if (remaining.length > 0) return;
    gestureRef.current = null;

    // Double-tap toggles zoom at the tap point.
    const isTap =
      gesture.mode === "pan" && !gesture.moved && performance.now() - gesture.downTime < 300;
    if (!isTap) return;
    const now = performance.now();
    const last = lastTapRef.current;
    if (
      last &&
      now - last.time < 350 &&
      Math.hypot(e.clientX - last.x, e.clientY - last.y) < 48
    ) {
      lastTapRef.current = null;
      if (viewRef.current.scale > 1.05) {
        applyView(IDENTITY_VIEW);
      } else {
        const p = stagePoint(e.clientX, e.clientY);
        zoomAt(DOUBLE_TAP_SCALE, p.x, p.y);
      }
    } else {
      lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };
    }
  };

  // Desktop wheel zoom (non-passive so the page doesn't scroll instead).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      if (!processedUrlRef.current) return;
      e.preventDefault();
      const rect = stage.getBoundingClientRect();
      const mx = e.clientX - rect.left - rect.width / 2;
      const my = e.clientY - rect.top - rect.height / 2;
      const cur = viewRef.current;
      const scale = cur.scale * Math.exp(-e.deltaY * 0.0015);
      const ratio = scale / cur.scale;
      applyView({ scale, tx: mx - ratio * (mx - cur.tx), ty: my - ratio * (my - cur.ty) });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
    // applyView only touches refs/setState; bind once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const zoomed = view.scale > 1.01;
  const aspectRatio = display ? `${display.width} / ${display.height}` : "9 / 8";

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <header className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--bg)]/95 pt-safe backdrop-blur">
        <div className="mx-auto flex max-w-[1100px] items-center gap-2 px-4 py-3">
          <div
            className="flex min-w-0 flex-1 items-center gap-2"
            role="status"
            aria-label={`状态：${statusText}`}
          >
            <span
              className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${dotClass}`}
              aria-hidden="true"
            />
            <span className="shrink-0 text-base font-semibold whitespace-nowrap">{statusText}</span>
            <span className="truncate text-sm text-[var(--dim)]">开发者工具</span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              aria-label={paused ? "继续刷新画面" : "暂停刷新画面"}
              onClick={() => {
                setPaused((p) => !p);
                if (paused) void frame.refetch();
              }}
              className="h-9 w-[52px] shrink-0 rounded-lg bg-[var(--surface-2)] text-center text-sm font-medium whitespace-nowrap active:opacity-70"
            >
              {paused ? "继续" : "暂停"}
            </button>
            <button
              type="button"
              aria-label="立即刷新画面"
              onClick={() => void frame.refetch()}
              disabled={frame.isFetching}
              className="h-9 w-[76px] shrink-0 rounded-lg bg-[var(--surface-2)] text-center text-sm font-medium whitespace-nowrap active:opacity-70 disabled:opacity-40"
            >
              {frame.isFetching ? "刷新中…" : "立即刷新"}
            </button>
            <button
              type="button"
              aria-label="全屏查看画面"
              onClick={toggleFullscreen}
              className="h-9 w-[52px] shrink-0 rounded-lg bg-[var(--surface-2)] text-center text-sm font-medium whitespace-nowrap active:opacity-70"
            >
              全屏
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1100px] pb-safe sm:px-4 sm:pt-4">
        <div
          ref={stageRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          style={{ aspectRatio }}
          className="relative max-h-[calc(100dvh-200px)] min-h-[200px] w-full touch-none overflow-hidden bg-black select-none sm:rounded-[var(--radius)] [&:fullscreen]:h-full [&:fullscreen]:max-h-none"
        >
          {hasImage ? (
            <div
              className="absolute inset-0 will-change-transform"
              style={{
                transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.scale})`,
              }}
            >
              <img
                src={display?.src ?? imageUrl ?? undefined}
                alt="微信开发者工具当前画面"
                className="h-full w-full object-contain"
                draggable={false}
              />
            </div>
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
              {frame.isPending ? (
                <p className="text-base text-[var(--dim)]">正在连接画面…</p>
              ) : frame.isError ? (
                <>
                  <p className="text-lg font-medium">连接失败</p>
                  <p className="max-w-md text-sm text-[var(--dim)]">
                    {frame.error instanceof Error ? frame.error.message : "无法获取画面，请重试。"}
                  </p>
                  <button
                    type="button"
                    aria-label="重试连接画面"
                    onClick={() => void frame.refetch()}
                    className="rounded-lg bg-[var(--accent)] px-5 text-sm font-semibold text-[var(--on-accent)] active:opacity-80"
                  >
                    重试
                  </button>
                </>
              ) : (
                <>
                  <p className="text-lg font-medium">暂无画面</p>
                  <p className="max-w-md text-sm text-[var(--dim)]">
                    {data?.error ?? "还没有收到截图。"}
                    截屏循环启动后，画面会自动出现在这里。
                  </p>
                </>
              )}
            </div>
          )}

          {paused && data?.available ? (
            <div className="absolute top-3 left-3 rounded-md bg-black/70 px-2.5 py-1 font-mono text-xs text-white">
              已暂停 · 停留在 {updatedAt ? formatClock(updatedAt) : "--:--:--"}
            </div>
          ) : null}

          {hasImage && !zoomed ? (
            <div className="pointer-events-none absolute bottom-3 left-3 rounded-md bg-black/60 px-2.5 py-1 text-xs text-white/85">
              双击放大 · 双指缩放
            </div>
          ) : null}

          {hasImage ? (
            <div
              className="absolute right-3 bottom-3 flex items-center overflow-hidden rounded-lg bg-black/70 text-white"
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                aria-label="缩小画面"
                onClick={() => zoomAt(viewRef.current.scale / 1.4, 0, 0)}
                className="h-9 w-9 text-base active:opacity-70"
              >
                −
              </button>
              <button
                type="button"
                aria-label="复位画面缩放"
                onClick={() => applyView(IDENTITY_VIEW)}
                className="h-9 w-14 text-center font-mono text-xs whitespace-nowrap tabular-nums active:opacity-70"
              >
                {Math.round(view.scale * 100)}%
              </button>
              <button
                type="button"
                aria-label="放大画面"
                onClick={() => zoomAt(viewRef.current.scale * 1.4, 0, 0)}
                className="h-9 w-9 text-base active:opacity-70"
              >
                +
              </button>
            </div>
          ) : null}
        </div>

        <div className="px-4 sm:px-0">
          <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 py-4 font-mono text-sm">
            <span>
              <span className="text-[var(--dim)]">最后更新 </span>
              {updatedAt ? (
                <>
                  {formatClock(updatedAt)}
                  <span className={stale ? "text-[var(--warn)]" : "text-[var(--dim)]"}>
                    {" "}
                    （{formatAge(updatedAt, nowMs)}）
                  </span>
                </>
              ) : (
                "—"
              )}
            </span>
            <span className="text-[var(--dim)]">画面延迟约 2 秒</span>
            <span className="text-[var(--dim)]">
              来源：
              {data?.source === "file"
                ? "本机截屏文件"
                : data?.source === "push"
                  ? "推送帧"
                  : "—"}
            </span>
            {data?.sizeBytes ? (
              <span className="text-[var(--dim)]">{(data.sizeBytes / 1024).toFixed(0)} KB/帧</span>
            ) : null}
          </div>

          {stale && data?.available && !paused ? (
            <p role="alert" className="pb-4 text-sm text-[var(--warn)]">
              画面最后更新于{formatAge(updatedAt ?? "", nowMs)}，之后没有新帧，截屏循环或开发者工具可能已停止；窗口会继续自动重试。
            </p>
          ) : null}
          {data?.available && data.error ? (
            <p className="pb-4 text-sm text-[var(--dim)]">本机截屏文件读取异常（{data.error}），当前显示推送帧。</p>
          ) : null}
        </div>
      </main>
    </div>
  );
}
