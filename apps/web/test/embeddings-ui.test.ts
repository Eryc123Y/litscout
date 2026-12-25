// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SearchPapers } from "../src/SearchPapers";
import { Paper } from "../src/Paper";

const basePaper = {
  paperId: "pap_seed",
  title: "Binocular Stereo Depth",
  abstract: "Differentiable stereo matching with epipolar geometry.",
  authors: [{ name: "Ada" }],
  source: "arxiv",
  topics: ["Vision"],
  shortlisted: true,
  summaries: [],
  identifiers: [{ scheme: "arxiv", value: "2612.00001" }],
  links: [],
  venue: null,
  venueKind: "preprint",
  year: 2026,
  publishedOn: null,
  categories: ["cs.CV"],
  hfUpvotes: null,
};

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function wrap(node: ReturnType<typeof createElement>) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return createElement(
    QueryClientProvider,
    { client },
    createElement(MemoryRouter, null, node),
  );
}

describe("opt-in semantic search and similar papers UI hooks", () => {
  it("hides Semantic toggle and Similar papers card when semanticSearch is disabled", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    render(
      wrap(
        createElement(SearchPapers, {
          everyDay: true,
          semanticSearch: false,
        }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /search papers/i }));
    expect(screen.queryByRole("button", { name: /^semantic$/i })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("switches to /api/v1/search/semantic when Semantic toggle is pressed and shows similarity scores", async () => {
    const fetchSpy = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("/api/v1/search/semantic")) {
        return Response.json({
          success: true,
          data: {
            items: [
              {
                paperId: "pap_hit",
                title: "Epipolar Stereo Volume",
                authors: [{ name: "Ada" }],
                authorCount: 1,
                day: "2026-12-20",
                source: "arxiv",
                venue: "CVPR",
                score: 0.87,
                inLibrary: true,
              },
            ],
            modelId: "allenai/specter3-small",
            dims: 256,
            quantType: "float32",
            scanned: 10,
          },
        });
      }
      return Response.json({ success: true, data: { items: [] } });
    });
    vi.stubGlobal("fetch", fetchSpy);

    render(
      wrap(
        createElement(SearchPapers, {
          everyDay: true,
          semanticSearch: true,
        }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /search papers/i }));
    fireEvent.click(screen.getByRole("button", { name: /^semantic$/i }));
    fireEvent.change(screen.getByLabelText("Search titles and summaries"), {
      target: { value: "stereo depth" },
    });

    await waitFor(() => {
      expect(screen.getByText("Epipolar Stereo Volume")).toBeTruthy();
      expect(screen.getByText("87%")).toBeTruthy();
    });
    expect(
      fetchSpy.mock.calls.some(([u]) =>
        String(u).startsWith("/api/v1/search/semantic"),
      ),
    ).toBe(true);
  });

  it("renders Similar papers card on Paper when privateActions and semanticSearch are enabled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/papers/pap_seed/similar")) {
          return Response.json({
            success: true,
            data: {
              seedPaperId: "pap_seed",
              hasEmbedding: true,
              modelId: "allenai/specter3-small",
              dims: 256,
              quantType: "float32",
              items: [
                {
                  paperId: "pap_neighbor",
                  title: "Multi-View Disparity Refinement",
                  authors: [{ name: "Bob" }],
                  authorCount: 1,
                  day: "2026-12-19",
                  source: "arxiv",
                  venue: "ICCV",
                  score: 0.91,
                  inLibrary: false,
                },
              ],
            },
          });
        }
        if (url.includes("/notes")) {
          return Response.json({
            success: true,
            data: { items: [], nextCursor: null },
          });
        }
        return Response.json({ success: true, data: null });
      }),
    );

    render(
      wrap(
        createElement(Paper, {
          paper: basePaper,
          privateActions: true,
          semanticSearch: true,
        }),
      ),
    );

    await waitFor(() => {
      expect(screen.getByText("Similar papers")).toBeTruthy();
      expect(screen.getByText("Multi-View Disparity Refinement")).toBeTruthy();
      expect(screen.getByText("91%")).toBeTruthy();
    });
  });
});
