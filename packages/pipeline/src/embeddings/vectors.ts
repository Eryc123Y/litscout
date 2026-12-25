/**
 * Compact vector encoding, Matryoshka truncation, normalization, and similarity
 * math for scientific paper embeddings.
 *
 * All binary layouts are deterministic little-endian byte arrays compatible with
 * both better-sqlite3 (`Buffer`/`Uint8Array`) and Cloudflare D1 (`number[]`).
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { QuantType } from "./types";

const textEncoder = new TextEncoder();

/** Normalize `title` and optional `abstract` into the canonical SPECTER3 document text. */
export function normalizePaperText(
  title: string,
  abstract?: string | null,
): string {
  const cleanTitle = title.trim().replace(/\s+/g, " ");
  const cleanAbstract = (abstract ?? "").trim().replace(/\s+/g, " ");
  return cleanAbstract ? `${cleanTitle}\n${cleanAbstract}` : cleanTitle;
}

/** Deterministic SHA-256 hex digest of normalized paper text for idempotent re-embedding. */
export function paperTextHash(title: string, abstract?: string | null): string {
  return bytesToHex(
    sha256(textEncoder.encode(normalizePaperText(title, abstract))),
  );
}

/** Expected byte length for a compact vector blob of `(dims, quantType)`. */
export function expectedByteLength(dims: number, quantType: QuantType): number {
  if (!Number.isInteger(dims) || dims < 1) {
    throw new RangeError(`Invalid vector dimensions: ${dims}`);
  }
  if (quantType === "float32") return dims * 4;
  if (quantType === "int8") return 4 + dims;
  if (dims % 8 !== 0) {
    throw new RangeError(
      `Binary quantization requires dimensions divisible by 8, got ${dims}`,
    );
  }
  return dims / 8;
}

/**
 * Apply optional Matryoshka prefix truncation and L2 unit-normalization.
 * Rejects empty vectors, non-finite values, or target dimensions larger than input.
 */
export function truncateAndNormalize(
  raw: ArrayLike<number>,
  targetDims?: number,
): Float32Array {
  const inputLen = raw.length;
  if (inputLen === 0) throw new RangeError("Embedding vector cannot be empty");
  const dims = targetDims ?? inputLen;
  if (!Number.isInteger(dims) || dims < 1 || dims > inputLen) {
    throw new RangeError(
      `Cannot truncate vector of length ${inputLen} to ${dims} dimensions`,
    );
  }
  const out = new Float32Array(dims);
  let normSq = 0;
  for (let i = 0; i < dims; i++) {
    const value = raw[i]!;
    if (!Number.isFinite(value)) {
      throw new RangeError(`Non-finite embedding value at index ${i}`);
    }
    out[i] = value;
    normSq += value * value;
  }
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < dims; i++) out[i] = out[i]! / norm;
  }
  return out;
}

/**
 * Encode a normalized float32 vector into its compact storage layout:
 * - `float32`: little-endian IEEE 754 float32 (`4 * dims` bytes)
 * - `int8`: 4-byte LE float32 `absMax` scale followed by `dims` signed int8 values
 * - `binary`: 1-bit sign quantization packed MSB-first (`dims / 8` bytes)
 */
export function encodeVector(
  vec: Float32Array,
  quantType: QuantType,
): Uint8Array {
  const dims = vec.length;
  const byteLength = expectedByteLength(dims, quantType);
  const bytes = new Uint8Array(byteLength);
  if (quantType === "float32") {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < dims; i++) view.setFloat32(i * 4, vec[i]!, true);
    return bytes;
  }
  if (quantType === "int8") {
    let absMax = 0;
    for (let i = 0; i < dims; i++) {
      const mag = Math.abs(vec[i]!);
      if (mag > absMax) absMax = mag;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    view.setFloat32(0, absMax, true);
    if (absMax > 0) {
      for (let i = 0; i < dims; i++) {
        const scaled = Math.round((vec[i]! / absMax) * 127);
        const clamped = Math.max(-127, Math.min(127, scaled));
        view.setInt8(4 + i, clamped);
      }
    }
    return bytes;
  }
  // 1-bit sign quantization packed MSB-first so bit 0 is the highest bit of byte 0.
  for (let i = 0; i < dims; i++) {
    if (vec[i]! >= 0) {
      bytes[i >> 3] = bytes[i >> 3]! | (1 << (7 - (i & 7)));
    }
  }
  return bytes;
}

/** Decode stored compact vector bytes back into a unit-normalized Float32Array. */
export function decodeVector(
  bytes: Uint8Array,
  dims: number,
  quantType: QuantType,
): Float32Array {
  const expected = expectedByteLength(dims, quantType);
  if (bytes.byteLength !== expected) {
    throw new RangeError(
      `Expected ${expected} bytes for ${quantType}(${dims}), got ${bytes.byteLength}`,
    );
  }
  const out = new Float32Array(dims);
  if (quantType === "float32") {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < dims; i++) out[i] = view.getFloat32(i * 4, true);
    return out;
  }
  if (quantType === "int8") {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const absMax = view.getFloat32(0, true);
    if (!Number.isFinite(absMax) || absMax === 0) return out;
    let normSq = 0;
    for (let i = 0; i < dims; i++) {
      const value = (view.getInt8(4 + i) / 127) * absMax;
      out[i] = value;
      normSq += value * value;
    }
    const norm = Math.sqrt(normSq);
    if (norm > 0) {
      for (let i = 0; i < dims; i++) out[i] = out[i]! / norm;
    }
    return out;
  }
  const unit = 1 / Math.sqrt(dims);
  for (let i = 0; i < dims; i++) {
    const bit = (bytes[i >> 3]! >> (7 - (i & 7))) & 1;
    out[i] = bit === 1 ? unit : -unit;
  }
  return out;
}

/** Cosine similarity between two equal-length vectors in `[-1, 1]`. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new RangeError(
      `Vector dimension mismatch: ${a.length} vs ${b.length}`,
    );
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA * normB);
  return denom > 0 ? dot / denom : 0;
}

const popcountTable = Uint8Array.from({ length: 256 }, (_, byte) => {
  let n = byte;
  let count = 0;
  while (n > 0) {
    count += n & 1;
    n >>= 1;
  }
  return count;
});

/** Fast Hamming similarity in `[-1, 1]` for packed 1-bit binary embeddings. */
export function hammingSimilarity(
  a: Uint8Array,
  b: Uint8Array,
  dims: number,
): number {
  const expected = expectedByteLength(dims, "binary");
  if (a.byteLength !== expected || b.byteLength !== expected) {
    throw new RangeError(
      `Expected ${expected} binary bytes, got ${a.byteLength} and ${b.byteLength}`,
    );
  }
  let diffBits = 0;
  for (let i = 0; i < expected; i++) {
    diffBits += popcountTable[a[i]! ^ b[i]!]!;
  }
  return 1 - (2 * diffBits) / dims;
}

/** Encode arbitrary bytes to standard base64 safely in Workers and Node. */
export function base64Encode(bytes: Uint8Array): string {
  // Chunk conversion to avoid call-stack limits on large buffers.
  const chunkSize = 8192;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    let part = "";
    for (let j = 0; j < slice.length; j++) {
      part += String.fromCharCode(slice[j]!);
    }
    binary += part;
  }
  return btoa(binary);
}

/** Decode standard base64 string into a Uint8Array. */
export function base64Decode(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Normalize SQLite (`Buffer`/`Uint8Array`), D1 (`number[]`), or base64 blobs
 * into a standalone `Uint8Array`.
 */
export function toUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (Array.isArray(raw)) return Uint8Array.from(raw as number[]);
  if (typeof raw === "string") return base64Decode(raw);
  throw new TypeError("Unsupported embedding blob format");
}
