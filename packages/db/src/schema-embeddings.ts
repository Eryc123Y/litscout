/**
 * Drizzle schema definition for `paper_embeddings` (migration 0029).
 *
 * Keyed by `(paper_id, model_id, dims, quant_type)` so multiple embedding models,
 * Matryoshka dimensions, or quantization formats can coexist safely for A/B
 * evaluation and zero-downtime migrations.
 */
import { sql } from "drizzle-orm";
import {
  sqliteTable,
  text,
  integer,
  blob,
  primaryKey,
  index,
} from "drizzle-orm/sqlite-core";
import { papers } from "./schema-0";

export const paperEmbeddings = sqliteTable(
  "paper_embeddings",
  {
    paperId: text("paper_id")
      .notNull()
      .references(() => papers.id, {
        onDelete: "cascade",
        onUpdate: "cascade",
      }),
    modelId: text("model_id").notNull(),
    dims: integer("dims").notNull(),
    quantType: text("quant_type").notNull(),
    vector: blob("vector", { mode: "buffer" }).notNull(),
    textHash: text("text_hash").notNull(),
    createdAt: text("created_at")
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`),
  },
  (t) => [
    primaryKey({ columns: [t.paperId, t.modelId, t.dims, t.quantType] }),
    index("paper_embeddings_model_lookup").on(
      t.modelId,
      t.dims,
      t.quantType,
      t.paperId,
    ),
  ],
);
