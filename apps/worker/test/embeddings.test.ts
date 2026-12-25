import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { databaseHarness } from "@litscout/db/test/harness";
import {
  base64Encode,
  DeterministicMockEmbeddingProvider,
  encodeVector,
  normalizePaperText,
  paperTextHash,
} from "@litscout/pipeline/embeddings/index";
import { app } from "../src/app";
import { registerLibraryTools } from "../src/mcp-library";
import { workerEnv } from "./helpers/worker-env";

const readToken = "lsk_" + "R".repeat(52);
const ingestToken = "lsk_" + "I".repeat(52);
const mockProvider = new DeterministicMockEmbeddingProvider({
  model: "allenai/specter3-small",
  dimensions: 64,
});

async function sha256Hex(value: string) {
  return Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  ).toString("hex");
}

describe("Worker embeddings API and opt-in MCP tools", () => {
  let d1: D1Database;
  let close: () => Promise<void>;
  let baseEnv: ReturnType<typeof workerEnv>["env"];

  beforeAll(async () => {
    const h = await databaseHarness("d1");
    close = h.close;
    d1 = h.db.$client as unknown as D1Database;
    baseEnv = { ...workerEnv().env, LOCAL_DEV: "true", DB: d1 };

    const [readHash, ingestHash] = await Promise.all([
      sha256Hex(readToken),
      sha256Hex(ingestToken),
    ]);

    await d1.batch([
      d1
        .prepare(
          "INSERT INTO api_tokens(id,name,hash,scopes) VALUES ('tok_r','read',?,'[\"read\"]'),('tok_i','ingest',?,'[\"ingest\"]')",
        )
        .bind(readHash, ingestHash),
      d1.prepare(
        "INSERT INTO feed_days(day,status) VALUES ('2026-12-20','final')",
      ),
      d1.prepare(
        `INSERT INTO papers(id,title,title_norm,abstract,authors,venue,venue_kind,source) VALUES
         ('pap_v1','Binocular Stereo Epipolar Depth','binocular stereo epipolar depth','Differentiable stereo matching for 3D depth.','[{"name":"A"}]','CVPR','conference','arxiv'),
         ('pap_v2','Multi-View Stereo Disparity Volume','multi-view stereo disparity volume','Epipolar disparity estimation for binocular cameras.','[{"name":"B"}]','ICCV','conference','arxiv'),
         ('pap_v3','Reinforcement Learning for Chess Openings','reinforcement learning for chess openings','Monte Carlo tree search in board games.','[{"name":"C"}]','ICML','conference','arxiv')`,
      ),
      d1.prepare(
        `INSERT INTO feed_items(day,paper_id,source,rank_in_source,topics,shortlisted) VALUES
         ('2026-12-20','pap_v1','arxiv',1,'["Vision"]',1),
         ('2026-12-20','pap_v2','arxiv',2,'["Vision"]',1),
         ('2026-12-20','pap_v3','arxiv',3,'["RL"]',1)`,
      ),
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await close?.();
  });

  it("keeps embeddings strictly disabled by default on API and MCP", async () => {
    const statusRes = await app.fetch(
      new Request("https://litscout.example/api/v1/embeddings/status", {
        headers: { authorization: `Bearer ${readToken}` },
      }),
      baseEnv,
    );
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      data: { enabled: boolean; totalPapers: number; embeddedCount: number };
    };
    expect(statusBody.data).toMatchObject({
      enabled: false,
      totalPapers: 3,
      embeddedCount: 0,
    });

    const searchRes = await app.fetch(
      new Request(
        "https://litscout.example/api/v1/search/semantic?q=stereo+depth",
        { headers: { authorization: `Bearer ${readToken}` } },
      ),
      baseEnv,
    );
    expect(searchRes.status).toBe(503);
    expect(
      (await searchRes.json()) as { error: { code: string } },
    ).toMatchObject({
      error: { code: "EMBEDDINGS_DISABLED" },
    });

    const instanceRes = await app.fetch(
      new Request("https://litscout.example/api/v1/instance", {
        headers: { authorization: `Bearer ${readToken}` },
      }),
      baseEnv,
    );
    const instanceData = (await instanceRes.json()) as {
      data: { semanticSearch?: boolean };
    };
    expect(instanceData.data.semanticSearch).toBeUndefined();

    // Default MCP server does NOT register semantic tools when disabled.
    const registered: string[] = [];
    const fakeServer = {
      registerTool: (name: string) => {
        registered.push(name);
      },
    };
    registerLibraryTools(
      fakeServer as unknown as Parameters<typeof registerLibraryTools>[0],
      baseEnv,
      { read: true, write: false, identity: "test" },
    );
    expect(registered).not.toContain("semantic_search");
    expect(registered).not.toContain("find_similar_papers");
  });

  it("supports ingest, vector POST search, GET semantic search with mock server, similar lookup, degraded fallback, and MCP tools when enabled", async () => {
    const enabledEnv = {
      ...baseEnv,
      EMBEDDINGS_CONFIG: JSON.stringify({
        enabled: true,
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "allenai/specter3-small",
        dimensions: 64,
        quantization: "float32",
        queryInstruction: "Instruct: Find papers\nQuery: ",
        timeoutMs: 5000,
        maxRetries: 0,
      }),
    };

    // 1. Instance exposes semanticSearch: true when enabled.
    const instRes = await app.fetch(
      new Request("https://litscout.example/api/v1/instance", {
        headers: { authorization: `Bearer ${readToken}` },
      }),
      enabledEnv,
    );
    expect(
      ((await instRes.json()) as { data: { semanticSearch?: boolean } }).data
        .semanticSearch,
    ).toBe(true);

    // 2. List missing embeddings with ingest scope.
    const missingRes = await app.fetch(
      new Request(
        "https://litscout.example/api/v1/ingest/embeddings/missing?modelId=allenai/specter3-small&dims=64&quantType=float32",
        { headers: { authorization: `Bearer ${ingestToken}` } },
      ),
      enabledEnv,
    );
    expect(missingRes.status).toBe(200);
    const missing = (await missingRes.json()) as {
      data: {
        items: { paperId: string; title: string; abstract: string | null }[];
      };
    };
    expect(missing.data.items).toHaveLength(3);

    // 3. Upload embeddings via POST /api/v1/ingest/embeddings.
    const vecs = await mockProvider.embedDocuments(
      missing.data.items.map((p) => normalizePaperText(p.title, p.abstract)),
    );
    const uploadRes = await app.fetch(
      new Request("https://litscout.example/api/v1/ingest/embeddings", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ingestToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          embeddings: missing.data.items.map((p, idx) => ({
            paperId: p.paperId,
            modelId: "allenai/specter3-small",
            dims: 64,
            quantType: "float32",
            vectorBase64: base64Encode(encodeVector(vecs[idx]!, "float32")),
            textHash: paperTextHash(p.title, p.abstract),
          })),
        }),
      }),
      enabledEnv,
    );
    expect(uploadRes.status).toBe(200);
    expect(
      (await uploadRes.json()) as { data: { accepted: number } },
    ).toMatchObject({
      data: { accepted: 3, skipped: 0, invalid: [] },
    });

    // 4. POST /api/v1/search/semantic accepts caller-encoded vector with read scope.
    const [qVec] = await mockProvider.embedQueries([
      "stereo disparity epipolar",
    ]);
    const postSearchRes = await app.fetch(
      new Request("https://litscout.example/api/v1/search/semantic", {
        method: "POST",
        headers: {
          authorization: `Bearer ${readToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ vector: Array.from(qVec!), limit: 2 }),
      }),
      enabledEnv,
    );
    expect(postSearchRes.status).toBe(200);
    const postSearch = (await postSearchRes.json()) as {
      data: { items: { paperId: string }[] };
    };
    expect(postSearch.data.items.map((i) => i.paperId).sort()).toEqual([
      "pap_v1",
      "pap_v2",
    ]);

    // 5. GET /api/v1/papers/:id/similar needs zero external provider calls.
    const simRes = await app.fetch(
      new Request("https://litscout.example/api/v1/papers/pap_v1/similar", {
        headers: { authorization: `Bearer ${readToken}` },
      }),
      enabledEnv,
    );
    expect(simRes.status).toBe(200);
    const simData = (await simRes.json()) as {
      data: { hasEmbedding: boolean; items: { paperId: string }[] };
    };
    expect(simData.data.hasEmbedding).toBe(true);
    expect(simData.data.items[0]!.paperId).toBe("pap_v2");

    // 6. GET /api/v1/search/semantic uses the configured OpenAI endpoint and degrades on 503.
    const fetchSpy = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input: string[] };
        const out = await mockProvider.embedQueries(body.input);
        return Response.json({
          data: out.map((v, index) => ({ index, embedding: Array.from(v) })),
        });
      },
    );
    vi.stubGlobal("fetch", fetchSpy);
    const getSearchRes = await app.fetch(
      new Request(
        "https://litscout.example/api/v1/search/semantic?q=stereo+epipolar+depth",
        { headers: { authorization: `Bearer ${readToken}` } },
      ),
      enabledEnv,
    );
    expect(getSearchRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const getSearch = (await getSearchRes.json()) as {
      data: { items: { paperId: string }[] };
    };
    expect(["pap_v1", "pap_v2"]).toContain(getSearch.data.items[0]!.paperId);

    // Provider outage degrades gracefully without throwing HTTP 500.
    fetchSpy.mockImplementationOnce(
      async () => new Response("down", { status: 503 }),
    );
    const degradedRes = await app.fetch(
      new Request(
        "https://litscout.example/api/v1/search/semantic?q=stereo+epipolar+depth",
        { headers: { authorization: `Bearer ${readToken}` } },
      ),
      enabledEnv,
    );
    expect(degradedRes.status).toBe(200);
    expect(
      (await degradedRes.json()) as { data: { degraded: boolean } },
    ).toMatchObject({
      data: { degraded: true, items: [] },
    });

    // 7. MCP registers and runs semantic_search + find_similar_papers when enabled.
    const handlers = new Map<
      string,
      (args: Record<string, unknown>) => Promise<{
        content: { text: string }[];
        isError?: boolean;
      }>
    >();
    const fakeServer = {
      registerTool: (
        name: string,
        _meta: unknown,
        handler: (args: Record<string, unknown>) => Promise<{
          content: { text: string }[];
          isError?: boolean;
        }>,
      ) => {
        handlers.set(name, handler);
      },
    };
    registerLibraryTools(
      fakeServer as unknown as Parameters<typeof registerLibraryTools>[0],
      enabledEnv,
      { read: true, write: false, identity: "test" },
    );
    expect(handlers.has("semantic_search")).toBe(true);
    expect(handlers.has("find_similar_papers")).toBe(true);

    const mcpSim = await handlers.get("find_similar_papers")!({
      paperId: "pap_v1",
      limit: 5,
    });
    expect(mcpSim.isError).toBeUndefined();
    expect(JSON.parse(mcpSim.content[0]!.text).result.items[0].paperId).toBe(
      "pap_v2",
    );

    const mcpSearch = await handlers.get("semantic_search")!({
      q: "stereo disparity matching",
      limit: 5,
    });
    expect(mcpSearch.isError).toBeUndefined();
    expect(["pap_v1", "pap_v2"]).toContain(
      JSON.parse(mcpSearch.content[0]!.text).result.items[0].paperId,
    );
  });
});
