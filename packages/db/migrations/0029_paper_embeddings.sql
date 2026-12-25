-- Versioned paper embeddings table for opt-in scientific semantic recall,
-- taste pre-ranking, and library semantic search (Issue #16).
CREATE TABLE paper_embeddings (
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE ON UPDATE CASCADE,
  model_id TEXT NOT NULL,
  dims INTEGER NOT NULL CHECK (dims >= 16 AND dims <= 4096),
  quant_type TEXT NOT NULL CHECK (quant_type IN ('float32', 'int8', 'binary')),
  vector BLOB NOT NULL,
  text_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (paper_id, model_id, dims, quant_type)
);

CREATE INDEX paper_embeddings_model_lookup
  ON paper_embeddings(model_id, dims, quant_type, paper_id);

UPDATE litscout_schema SET version=28;
