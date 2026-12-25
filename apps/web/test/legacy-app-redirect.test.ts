// @vitest-environment jsdom
import { createElement as h } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "../src/App";

function LocationSpy({ onChange }: { onChange: (path: string) => void }) {
  const loc = useLocation();
  onChange(`${loc.pathname}${loc.search}`);
  return null;
}

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function renderApp(initialEntry: string, publicFeed: boolean) {
  const onPrivateRedirect = vi.fn();
  const seenLocations: string[] = [];
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const url = new URL(String(input), "https://reader.example");
      if (url.pathname === "/api/v1/instance") {
        return Response.json({
          success: true,
          data: {
            name: "LitScout",
            publicFeed,
            language: "en",
            timezone: "UTC",
            topics: ["Vision"],
            keywordOnly: true,
          },
        });
      }
      return Response.json({
        success: true,
        data: { items: [], nextBefore: null },
      });
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    h(
      QueryClientProvider,
      { client },
      h(
        MemoryRouter,
        { initialEntries: [initialEntry] },
        h(LocationSpy, { onChange: (p) => seenLocations.push(p) }),
        h(App, { onPrivateRedirect }),
      ),
    ),
  );
  return { onPrivateRedirect, seenLocations };
}

describe("App legacy hash redirect boundary (H0)", () => {
  it("uses full-document redirect when crossing from /#day=... into /app/* on a private instance", async () => {
    const { onPrivateRedirect } = renderApp(
      "/#day=2026-11-17&paper=2611.00001",
      false,
    );
    await waitFor(() => {
      expect(onPrivateRedirect).toHaveBeenCalledWith(
        "/app/days/2026-11-17?paper=2611.00001",
      );
    });
  });

  it("keeps SPA navigation on public feeds and when already inside /app/", async () => {
    const pub = renderApp("/#day=2026-11-17&paper=2611.00001", true);
    await waitFor(() => {
      expect(pub.seenLocations).toContain(
        "/public/days/2026-11-17?paper=2611.00001",
      );
    });
    expect(pub.onPrivateRedirect).not.toHaveBeenCalled();

    cleanup();
    const priv = renderApp("/app/#day=2026-11-17&paper=2611.00001", false);
    await waitFor(() => {
      expect(priv.seenLocations).toContain(
        "/app/days/2026-11-17?paper=2611.00001",
      );
    });
    expect(priv.onPrivateRedirect).not.toHaveBeenCalled();
  });
});
