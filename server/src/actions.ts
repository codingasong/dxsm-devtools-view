// Actions for the DevTools live-view window.
//
// Primary path: `get_frame` reads the screenshot file the capture loop
// writes on this machine (via the privileged `readLiveFrame` contract) and
// returns it as a base64 data URL with its modification time.
//
// Fallback path: if the file can't be read (or a pushed frame is newer),
// `get_frame` returns the latest frame pushed through `update_frame`,
// stored as a blob with metadata in the `pushed_frame` table. When neither
// exists it reports `available: false` — it never fabricates a frame.
//
// The screen being shown is the owner's desktop, so both actions are
// owner-only when a viewer identity is present.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import { liveFrameContracts } from "@space/privileged";
import * as schema from "./schema";

const PUSHED_BLOB_KEY = "pushed-frame/latest";
const MAX_PUSHED_BASE64_CHARS = 6 * 1024 * 1024; // ~4.5 MB decoded

const frameResponse = z.object({
  available: z.boolean(),
  imageUrl: z.string().nullable(),
  updatedAt: z.string().nullable(),
  source: z.enum(["file", "push", "none"]),
  sizeBytes: z.number().nullable(),
  error: z.string().nullable(),
  serverNow: z.string(),
});

type FrameResponse = z.infer<typeof frameResponse>;

function isOwner(ctx: Ctx): boolean {
  // Require a verified owner identity. A missing viewer (signed-out or
  // unauthenticated caller) must never be treated as the owner — this
  // window shows the owner's desktop. The owner's agent/schedule
  // invocations carry a local viewer with isOwner set.
  return ctx.viewer?.isOwner === true;
}

export const Actions = {
  get_frame: defineAction({
    description:
      "Returns the latest WeChat DevTools screenshot frame (base64 data URL from the on-disk capture file, or the latest pushed frame) with its update time.",
    request: z.object({}),
    response: frameResponse,
    privileged: [liveFrameContracts.readLiveFrame],
    async handler(ctx): Promise<FrameResponse> {
      const serverNow = new Date().toISOString();
      if (!isOwner(ctx)) {
        return {
          available: false,
          imageUrl: null,
          updatedAt: null,
          source: "none",
          sizeBytes: null,
          error: "这个窗口只对所有者开放",
          serverNow,
        };
      }

      const db = ctx.db<typeof schema>();
      const [pushed] = await db
        .select()
        .from(schema.pushedFrame)
        .where(eq(schema.pushedFrame.id, 1))
        .limit(1);

      let fileError: string | null = null;
      try {
        const file = await ctx.executePrivileged(liveFrameContracts.readLiveFrame, {});
        if (file.ok && file.dataUrl && file.updatedAt) {
          const fileTime = Date.parse(file.updatedAt);
          const pushedTime = pushed ? pushed.updatedAt.getTime() : null;
          if (pushedTime === null || fileTime >= pushedTime) {
            return {
              available: true,
              imageUrl: file.dataUrl,
              updatedAt: file.updatedAt,
              source: "file",
              sizeBytes: file.sizeBytes,
              error: null,
              serverNow,
            };
          }
          // A pushed frame is newer than the file; fall through to it.
        } else {
          fileError = file.error;
        }
      } catch (err) {
        fileError = err instanceof Error ? err.message : "读取截图文件失败";
      }

      if (pushed) {
        return {
          available: true,
          imageUrl: await ctx.blobs.getUrl(pushed.blobKey),
          updatedAt: pushed.updatedAt.toISOString(),
          source: "push",
          sizeBytes: pushed.sizeBytes,
          error: fileError,
          serverNow,
        };
      }

      return {
        available: false,
        imageUrl: null,
        updatedAt: null,
        source: "none",
        sizeBytes: null,
        error: fileError ?? "暂无画面",
        serverNow,
      };
    },
  }),

  update_frame: defineAction({
    description:
      "Pushes one screenshot frame (base64 JPEG or PNG) as the latest frame; used only when the server cannot read the capture file directly.",
    request: z.object({
      dataBase64: z.string().min(1).max(MAX_PUSHED_BASE64_CHARS),
      contentType: z.enum(["image/jpeg", "image/png"]).default("image/jpeg"),
    }),
    response: z.object({
      ok: z.boolean(),
      updatedAt: z.string().nullable(),
      sizeBytes: z.number().nullable(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      if (!isOwner(ctx)) {
        return { ok: false, updatedAt: null, sizeBytes: null, error: "这个窗口只对所有者开放" };
      }
      // Accept a bare base64 string or a full data URL.
      const base64 = args.dataBase64.replace(/^data:image\/(?:jpeg|png);base64,/, "");
      let bytes: Uint8Array;
      try {
        const binary = atob(base64);
        bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
      } catch {
        return { ok: false, updatedAt: null, sizeBytes: null, error: "base64 解码失败" };
      }
      const isJpeg = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;
      const isPng =
        bytes.length >= 4 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47;
      if (!isJpeg && !isPng) {
        return { ok: false, updatedAt: null, sizeBytes: null, error: "不是有效的 JPEG/PNG 图片" };
      }
      const contentType = isPng ? "image/png" : "image/jpeg";
      const now = new Date();
      await ctx.blobs.put(PUSHED_BLOB_KEY, bytes, { contentType });
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.pushedFrame)
        .values({
          id: 1,
          blobKey: PUSHED_BLOB_KEY,
          contentType,
          sizeBytes: bytes.length,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: schema.pushedFrame.id,
          set: { blobKey: PUSHED_BLOB_KEY, contentType, sizeBytes: bytes.length, updatedAt: now },
        });
      ctx.invalidateQueries();
      return { ok: true, updatedAt: now.toISOString(), sizeBytes: bytes.length, error: null };
    },
  }),
} satisfies ActionsModule;
