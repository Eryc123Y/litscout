# Pluggable Scientific Embedding Layer (Opt-In)

LitScout supports an optional, zero-Python-dependency scientific embedding layer targeting OpenAI-compatible `/v1/embeddings` servers (such as AllenAI's SPECTER3 family served via a local CPU/GPU sidecar or a hosted HTTPS endpoint).

It is **disabled by default** (`embeddings.enabled: false`). Existing keyword/regex topic matching, daily runs, SQLite/D1 databases, and LLM triage continue working with zero regressions when disabled or when an embedding server is unreachable.

## Design Highlights

- **Decoupled HTTP client**: LitScout never bundles Python, PyTorch, or model weights. All embedding inference runs over `POST /v1/embeddings` with configurable batching, timeout, and retry backoff.
- **SPECTER3 asymmetric encoding**:
  - Paper documents are normalized (`title + "\n" + abstract`) and embedded once with **no prompt prefix**.
  - Natural-language search queries prepend `embeddings.queryInstruction`.
  - Paper-to-paper similarity (`similar` / `find_similar_papers`) and taste pre-ranking reuse stored document vectors directly without calling the provider.
- **Compact versioned storage (`paper_embeddings`, migration 0029)**:
  - Primary key `(paper_id, model_id, dims, quant_type)` allows multiple models or Matryoshka dimensions to coexist cleanly during A/B comparisons.
  - Default `256`-dim `float32` (~1 KB/paper; ~100 MB per 100k papers), with optional `int8` (4-byte scale header + 1 byte/dim) and 1-bit `binary` (`dims / 8` bytes/paper) quantization.
  - Content hash `text_hash` (SHA-256 of normalized `title + "\n" + abstract`) makes backfill idempotent and automatically refreshes papers that gain abstracts later.
- **Graceful fallback**: Any provider outage or timeout degrades cleanly to existing keyword/regex matching and LLM triage with a structured warning.

## Configuration (`litscout.config.ts`)

```ts
embeddings: {
  enabled: true,
  // HTTPS anywhere, or HTTP on loopback (127.0.0.1 / localhost / [::1]) only.
  baseUrl: "http://127.0.0.1:8080/v1",
  // Optional env var name holding a bearer token (never store raw secrets in config).
  // apiKeyEnv: "EMBEDDINGS_API_KEY",
  model: "allenai/specter3-small",
  dimensions: 256,
  quantization: "float32", // "float32" | "int8" | "binary"
  batchSize: 32,
  timeoutMs: 15_000,
  maxRetries: 2,
  semanticRecall: {
    enabled: false,
    topK: 25,
    minScore: 0.35,
    maxCandidates: 100,
  },
  tasteRanking: {
    enabled: false,
    linearMinLabeled: 80,
    halfLifeDays: 30,
    l2Lambda: 1.0,
  },
}
```

For remote Worker / own-server deployments using bearer authentication with an HTTPS embedding server, store the token as the Worker secret `EMBEDDINGS_API_KEY` (via `litscout deploy --keys-from-env`, `litscout keys`, or the mode-600 secrets file on an own server).

### Runtime Reachability Note (Cloudflare Workers vs Own Server)

- **Own server (`litscout-server`) or local dev**: Both loopback (`http://127.0.0.1:...`) and public HTTPS endpoints are reachable from the Worker runtime, enabling live query search (`GET /api/v1/search/semantic`, Web UI **Semantic** toggle, MCP `semantic_search`) as well as stored-vector similarity (`Similar papers`, MCP `find_similar_papers`).
- **Cloudflare Workers with a loopback sidecar**: Cloudflare edge cannot dial `127.0.0.1`, so `litscout` automatically keeps stored-vector features active (`Similar papers`, MCP `find_similar_papers`, and CLI `litscout search --semantic`, which embeds locally and posts the vector to `POST /api/v1/search/semantic`) while hiding the unreachable Worker-side `Semantic` Web UI toggle and `semantic_search` MCP tool.
- **Scan window**: Exact vector search scans up to `5,000` embedded papers per request, prioritizing saved library papers first and then the most recently ingested papers so library items never age out of results.

## CLI Workflows

### 1. Check Status and Backfill Stored Papers

```bash
litscout embeddings status
litscout embeddings backfill --dry-run
litscout embeddings backfill --limit 500
litscout embeddings backfill --day 2026-12-25
litscout embeddings backfill --library-only
```

### 2. Semantic Search and Paper-to-Paper Similarity

```bash
litscout search --semantic "differentiable stereo depth estimation with epipolar geometry" --limit 10
litscout search --semantic "monocular depth uncertainty" --library-only
litscout similar pap_01JEXAMPLE --limit 10
```

When `embeddings.enabled` is true on the server, the signed-in Web UI enables a **Semantic** toggle inside the global search dialog (`Cmd/Ctrl+K`) and a **Similar papers** panel on embedded paper records. The MCP server also registers two read-only tools:

- `semantic_search`: natural-language semantic search over stored papers or the library.
- `find_similar_papers`: document-to-document nearest neighbors using stored `paper_embeddings` (zero external inference calls).

### 3. Offline Taste Evaluation (Gate 0 + Candidate D)

`taste export` separates explicit negatives (`skip` and thumbs-down) from unjudged items (`judged: false`), and `taste eval` tracks `To read` Recall@5/10, `Save` Recall@5/10 separately, judged-only `nDCG@10`, and explicit `Skip` false-positive rate in Top 5:

```bash
litscout taste export --days 30 --out taste.jsonl
litscout taste eval --dataset taste.jsonl --embeddings paper-vectors.jsonl --out eval-report.json
```

When `--embeddings` is provided, `taste eval` evaluates Candidate D alongside Baseline A (Signal), Baseline B (TF-IDF), and Candidate C (LLM triage tiers), automatically switching from multi-prototype cosine similarity (`< 80` verified human-labeled items) to time-decayed L2-regularized logistic regression (`>= 80` items).

## Optional Self-Hosted Sidecar Recipe (External Runtime)

Run SPECTER3 in a separate process outside LitScout. Model weights are fetched at runtime from Hugging Face (note: `allenai/specter3-small` and `allenai/specter3-base` are licensed under Apache 2.0) and are never bundled into this repository.

### Option A: Text Embeddings Inference (TEI) Container

```bash
docker run --rm -p 127.0.0.1:8080:80 \
  ghcr.io/huggingface/text-embeddings-inference:cpu-latest \
  --model-id allenai/specter3-small
```

### Option B: Minimal FastAPI + `sentence-transformers` Sidecar

```python
# Run in an isolated Python virtualenv outside the LitScout repository:
#   pip install fastapi uvicorn sentence-transformers
#   uvicorn sidecar:app --host 127.0.0.1 --port 8080
from fastapi import FastAPI
from pydantic import BaseModel
from sentence_transformers import SentenceTransformer

app = FastAPI()
model = SentenceTransformer("allenai/specter3-small")

class EmbedRequest(BaseModel):
    model: str
    input: str | list[str]
    dimensions: int | None = None

@app.post("/v1/embeddings")
def embeddings(req: EmbedRequest):
    texts = [req.input] if isinstance(req.input, str) else req.input
    vecs = model.encode(texts, normalize_embeddings=True)
    if req.dimensions is not None:
        vecs = vecs[:, : req.dimensions]
    return {
        "object": "list",
        "model": req.model,
        "data": [
            {"object": "embedding", "index": i, "embedding": v.tolist()}
            for i, v in enumerate(vecs)
        ],
    }
```
