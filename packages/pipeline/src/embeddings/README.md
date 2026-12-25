# Scientific Embedding Layer (`packages/pipeline/src/embeddings`)

## Overview & Ownership

Provides the zero-Python, opt-in scientific embedding primitives for LitScout (Issue #16): vector normalization and compact quantization, OpenAI-compatible `/v1/embeddings` HTTP client, Stage 1 hybrid semantic recall, and Stage 2 two-tier semantic taste pre-ranking. Storage belongs in `packages/db/src/embeddings.ts`, HTTP/MCP transport in `apps/worker/src/embeddings-api.ts`, and CLI orchestration in `apps/cli/src/embeddings-command.ts`.

## Layout

- `types.ts`: `EmbeddingProvider`, `QuantType`, and stored record interfaces.
- `vectors.ts`: text normalization, SHA-256 `paperTextHash`, Matryoshka truncation + L2 normalization, `float32`/`int8`/`binary` codecs, cosine/Hamming similarity, and Worker-safe base64 helpers.
- `provider.ts`: `OpenAICompatibleEmbeddingProvider` (batching, retries, timeout, index sorting, secret-safe errors) and `DeterministicMockEmbeddingProvider` for zero-network tests.
- `recall.ts`: `hybridSemanticRecall` (keyword/regex floor UNION semantic top-K with cap and degraded fallback).
- `taste-ranker.ts`: `rankSemanticTaste` (`< 80` judged -> multi-prototype cosine; `>= 80` judged -> time-decayed L2-regularized logistic regression).
- `index.ts`: public re-exports.

## Usage / Entry Points

- Create a provider from config via `createEmbeddingProvider(config.embeddings, { env, fetchImpl })` (returns `null` when `enabled: false`).
- Encode paper documents with `provider.embedDocuments(texts)` (no prompt prefix) and search queries with `provider.embedQueries(queries)` (prepends `queryInstruction`).
- Pack vectors with `encodeVector(vec, quantType)` before DB writes and restore via `decodeVector(toUint8Array(blob), dims, quantType)`.

## Invariants, Config & Gotchas

- Strictly opt-in (`embeddings.enabled: false` by default). Provider timeouts or 5xx responses must degrade gracefully to keyword + LLM flows without aborting daily runs.
- `rankSemanticTaste` throws on temporal leakage (`history.day >= target.day`) and excludes unjudged items (`!isJudgedLabel(label)`) from negative training sets.
- Binary quantization requires `dimensions % 8 === 0`. `int8` prepends a 4-byte little-endian `absMax` float32 scale header (`4 + dims` bytes).

## Verification

```bash
nice -n 10 pnpm test -- packages/pipeline/test/embeddings.test.ts
```
