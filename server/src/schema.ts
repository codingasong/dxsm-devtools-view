// Drizzle schema for this space.
//
// Only one table: metadata for the latest frame pushed through the
// `update_frame` action (the fallback path used when the server cannot read
// the screenshot file on disk directly). The image bytes live in blob
// storage; this row just points at them. At most one row (id = 1).

import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const pushedFrame = sqliteTable("pushed_frame", {
  id: integer("id").primaryKey(),
  blobKey: text("blob_key").notNull(),
  contentType: text("content_type", { enum: ["image/jpeg", "image/png"] }).notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
