// Privileged host work: reading the WeChat DevTools screenshot that the
// main conversation's capture loop writes to disk every ~2 seconds.
//
// This module runs on the host (not in the action sandbox). The contract
// descriptors are extracted into `@space/privileged` at build time so
// actions.ts can declare and invoke them without importing this file.
//
// NOTE: the definePrivilegedContracts argument is copied verbatim into the
// generated contract module, which only imports `definePrivilegedContracts`
// and `z` — keep the argument self-contained (no references to locals).
//
// The space-local hardlink lives at .harness/live.jpg, NOT the space root:
// the capture loop rewrites it every ~2s, and a root-level live.jpg makes
// every build look stale to the submit gate. If the loop ever recreates
// its output file (new inode), re-link: ln -f <loop output> .harness/live.jpg

import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// The capture loop writes this file. The privileged runner's filesystem is
// masked to the space directory (verified: the original absolute path reads
// as ENOENT from inside, while <spaceDir>/.harness/live.jpg — hardlinked to
// the loop's output — reads fine), so the space-local copy is the primary
// source and the loop's own path is kept as a candidate in case the runner
// is unmasked in production. The freshest readable frame wins.
function candidatePaths(): string[] {
  const rel = join("wechat-devtools-test", "live.jpg");
  const paths = [
    join(process.cwd(), ".harness", "live.jpg"),
    join(process.cwd(), "live.jpg"),
    join("/home/hatch/workspace", rel),
    join(homedir(), "workspace", rel),
    join(process.cwd(), "..", "..", rel),
    join(process.cwd(), rel),
  ];
  return [...new Set(paths)];
}

// A 900x800 JPEG is tens of KB; refuse anything absurdly large so a runaway
// writer can't make every poll ship megabytes.
const MAX_FRAME_BYTES = 4 * 1024 * 1024;

export const liveFrameContracts = definePrivilegedContracts({
  readLiveFrame: {
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      dataUrl: z.string().nullable(),
      updatedAt: z.string().nullable(),
      sizeBytes: z.number().nullable(),
      error: z.string().nullable(),
    }),
    timeoutMs: 5000,
  },
});

type FrameResult = {
  ok: boolean;
  dataUrl: string | null;
  updatedAt: string | null;
  sizeBytes: number | null;
  error: string | null;
};

async function readFrom(path: string): Promise<FrameResult> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error("not a file");
  if (info.size === 0 || info.size > MAX_FRAME_BYTES) {
    return {
      ok: false,
      dataUrl: null,
      updatedAt: info.mtime.toISOString(),
      sizeBytes: info.size,
      error: `截图文件大小异常（${info.size} 字节）`,
    };
  }
  const bytes = await readFile(path);
  // The loop rewrites the file in place; if we caught it mid-write the
  // JPEG may be truncated. The SOI/EOI markers are a cheap sanity check.
  const looksLikeJpeg =
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9;
  if (!looksLikeJpeg) {
    return {
      ok: false,
      dataUrl: null,
      updatedAt: info.mtime.toISOString(),
      sizeBytes: bytes.length,
      error: "截图文件正在写入，稍后重试",
    };
  }
  return {
    ok: true,
    dataUrl: `data:image/jpeg;base64,${bytes.toString("base64")}`,
    updatedAt: info.mtime.toISOString(),
    sizeBytes: bytes.length,
    error: null,
  };
}

export const liveFrameHandlers = definePrivilegedHandlers(liveFrameContracts, {
  async readLiveFrame(): Promise<FrameResult> {
    const failures: string[] = [];
    let softFailure: FrameResult | null = null;
    let freshest: FrameResult | null = null;
    for (const path of candidatePaths()) {
      try {
        const result = await readFrom(path);
        if (result.ok && result.updatedAt) {
          if (!freshest?.updatedAt || Date.parse(result.updatedAt) > Date.parse(freshest.updatedAt)) {
            freshest = result;
          }
        } else {
          // File exists but is mid-write / odd size: remember it, but
          // another candidate might hold a good copy.
          softFailure ??= result;
        }
      } catch (err) {
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? String((err as { code: unknown }).code)
            : err instanceof Error
              ? err.message
              : "unknown";
        failures.push(`${path}: ${code}`);
      }
    }
    if (freshest) return freshest;
    if (softFailure) return softFailure;
    return {
      ok: false,
      dataUrl: null,
      updatedAt: null,
      sizeBytes: null,
      error: `读不到截图文件（${failures.join("；")}）`,
    };
  },
});
