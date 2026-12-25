import { describe, expect, it } from "vitest";
import {
  mondayOfIsoDay,
  normalizeLegacyPaperId,
  parseLegacyJsonQuery,
  resolveLegacyHash,
  resolveLegacyPathRedirect,
  resolveLegacyTopic,
  shiftIsoDay,
} from "../src/legacy-redirects";

describe("normalizeLegacyPaperId", () => {
  it("normalises arXiv, DOI, OpenReview, URL and internal paper identifiers", () => {
    expect(normalizeLegacyPaperId("2611.00001")).toBe("2611.00001");
    expect(normalizeLegacyPaperId(" 2611.00001v2 ")).toBe("2611.00001");
    expect(normalizeLegacyPaperId("arXiv:2611.00001v3")).toBe("2611.00001");
    expect(normalizeLegacyPaperId("hep-th/9901001v1")).toBe("hep-th/9901001");
    expect(normalizeLegacyPaperId("cs.CV/0102003")).toBe("cs.CV/0102003");
    expect(normalizeLegacyPaperId("arXiv:math.GT/0309136v2")).toBe(
      "math.GT/0309136",
    );
    expect(normalizeLegacyPaperId("https://arxiv.org/abs/2611.00001v2")).toBe(
      "2611.00001",
    );
    expect(
      normalizeLegacyPaperId("https://www.arxiv.org/pdf/2611.00001v3.pdf"),
    ).toBe("2611.00001");
    expect(
      normalizeLegacyPaperId("http://arxiv.org/abs/hep-th/9901001v1"),
    ).toBe("hep-th/9901001");
    expect(normalizeLegacyPaperId("doi:10.1109/tvcg.2026.3747406")).toBe(
      "doi:10.1109/tvcg.2026.3747406",
    );
    expect(normalizeLegacyPaperId("DOI:10.1109/TVCG.2026.3747406")).toBe(
      "doi:10.1109/tvcg.2026.3747406",
    );
    expect(normalizeLegacyPaperId("10.1109/TVCG.2026.3747406")).toBe(
      "doi:10.1109/tvcg.2026.3747406",
    );
    expect(
      normalizeLegacyPaperId("https://doi.org/10.1109/TVCG.2026.3747406"),
    ).toBe("doi:10.1109/tvcg.2026.3747406");
    // OpenReview forum IDs are case-sensitive; only the scheme prefix folds.
    expect(normalizeLegacyPaperId("OpenReview:abcXYZ_12")).toBe(
      "openreview:abcXYZ_12",
    );
    expect(
      normalizeLegacyPaperId(
        "URL:https://proceedings.mlr.press/v235/example24a.html",
      ),
    ).toBe("url:https://proceedings.mlr.press/v235/example24a.html");
    expect(normalizeLegacyPaperId("ACL:2026.acl-long.42")).toBe(
      "acl:2026.acl-long.42",
    );
    expect(normalizeLegacyPaperId("pap_01JABCDEF123")).toBe("pap_01JABCDEF123");
    expect(normalizeLegacyPaperId("unknown-paper-slug")).toBe(
      "unknown-paper-slug",
    );
  });

  it("rejects empty, control-character, non-HTTP URL and path-traversal values", () => {
    for (const invalid of [
      null,
      undefined,
      "",
      "   ",
      "a".repeat(1001),
      "2611.00001\n",
      "2611.00001\\part",
      "pap_../admin",
      "pap_bad/slash",
      "doi:",
      "doi:   ",
      "doi:not-a-doi",
      "doi:10.1109/../secret",
      "10.1109/../secret",
      "arxiv:../secret",
      "openreview:../secret",
      "url:javascript:alert(1)",
      "url:data:text/html,hi",
      "url:ftp://files.example/paper.pdf",
      "url:https://example.org/../admin",
      "../admin",
      "a/./b",
    ])
      expect(normalizeLegacyPaperId(invalid), String(invalid)).toBeNull();
  });
});

describe("ISO week and day helpers", () => {
  it("normalises any day of an ISO week to its Monday and shifts dates in UTC", () => {
    expect(mondayOfIsoDay("2026-11-09")).toBe("2026-11-09");
    expect(mondayOfIsoDay("2026-11-11")).toBe("2026-11-09");
    expect(mondayOfIsoDay("2026-11-15")).toBe("2026-11-09");
    expect(shiftIsoDay("2026-11-09", 7)).toBe("2026-11-16");
    expect(shiftIsoDay("2026-12-28", 7)).toBe("2027-01-04");
  });
});

describe("resolveLegacyTopic", () => {
  const configured = ["2D-to-3D and stereo", "World models"];

  it("drops fixed pseudo-topics unconditionally even without configured topics", () => {
    for (const pseudo of ["all", "ALL", "matches", "Matches", "authors"]) {
      expect(resolveLegacyTopic(pseudo)).toBeNull();
      expect(resolveLegacyTopic(pseudo, [])).toBeNull();
      expect(resolveLegacyTopic(pseudo, configured)).toBeNull();
    }
    expect(resolveLegacyTopic("")).toBeNull();
    expect(resolveLegacyTopic("   ")).toBeNull();
    expect(resolveLegacyTopic(null)).toBeNull();
  });

  it("canonicalises case-insensitive matches and drops retired topic slugs", () => {
    expect(resolveLegacyTopic("2D-to-3D and stereo", configured)).toBe(
      "2D-to-3D and stereo",
    );
    expect(resolveLegacyTopic("2d-to-3d and stereo", configured)).toBe(
      "2D-to-3D and stereo",
    );
    expect(resolveLegacyTopic("WORLD MODELS", configured)).toBe("World models");
    expect(resolveLegacyTopic("Retired topic", configured)).toBeNull();
    // Empty or omitted topic list keeps non-pseudo topics intact.
    expect(resolveLegacyTopic("Vision", [])).toBe("Vision");
    expect(resolveLegacyTopic("Vision")).toBe("Vision");
  });
});

describe("resolveLegacyHash", () => {
  const topics = ["2D-to-3D and stereo", "Continual learning"];

  it.each([
    // Plain day and range links (`summaries/digest.py` and `weekly.py`).
    ["#day=2026-11-17", "/public/days/2026-11-17"],
    ["#?day=2026-11-17", "/public/days/2026-11-17"],
    ["#day=2026-11-17&from=2026-11-10", "/public/days/2026-11-17"],
    ["#day=&from=2026-11-10", "/public/days/2026-11-10"],
    ["#from=2026-11-10", "/public/days/2026-11-10"],
    ["#from=invalid", "/public/today"],
    ["#day=2026-02-30", "/public/today"],
    ["#day=oops", "/public/today"],
    // Topic encoding (`%20` from Python `quote` and `+` from browser `URLSearchParams`).
    [
      "#day=2026-11-17&topic=2D-to-3D%20and%20stereo&paper=2611.00001",
      "/public/days/2026-11-17?topic=2D-to-3D+and+stereo&paper=2611.00001",
    ],
    [
      "#day=2026-11-17&topic=2d-to-3d+and+stereo",
      "/public/days/2026-11-17?topic=2D-to-3D+and+stereo",
    ],
    // Digest, radar, HF popular and weekly links with `topic=all`, plus UI pseudo-topics.
    [
      "#day=2026-11-17&topic=all&paper=2611.00001v2",
      "/public/days/2026-11-17?paper=2611.00001",
    ],
    ["#day=2026-11-17&topic=matches", "/public/days/2026-11-17"],
    ["#day=2026-11-17&topic=authors", "/public/days/2026-11-17"],
    // Unknown or retired topic slug falls back safely to the unfiltered day.
    ["#day=2026-11-17&topic=RetiredSlug", "/public/days/2026-11-17"],
    // Paper identifier schemes: arXiv, old arXiv, DOI, OpenReview, URL, unknown slug, unsafe slug.
    [
      "#day=2026-11-17&paper=arXiv%3Ahep-th%2F9901001v2",
      "/public/days/2026-11-17?paper=hep-th%2F9901001",
    ],
    [
      "#day=2026-11-17&paper=DOI%3A10.1109%2FTVCG.2026.3747406",
      "/public/days/2026-11-17?paper=doi%3A10.1109%2Ftvcg.2026.3747406",
    ],
    [
      "#day=2026-11-17&paper=openreview%3AabcXYZ",
      "/public/days/2026-11-17?paper=openreview%3AabcXYZ",
    ],
    [
      "#day=2026-11-17&paper=url%3Ahttps%3A%2F%2Fexample.org%2Fpaper",
      "/public/days/2026-11-17?paper=url%3Ahttps%3A%2F%2Fexample.org%2Fpaper",
    ],
    [
      "#day=2026-11-17&paper=unknown-paper",
      "/public/days/2026-11-17?paper=unknown-paper",
    ],
    [
      "#day=2026-11-17&paper=url%3Ajavascript%3Aalert(1)",
      "/public/days/2026-11-17",
    ],
    // Venue, type and code refinements.
    [
      "#day=2026-11-17&venue=IEEE+TCSVT",
      "/public/days/2026-11-17?venue=IEEE+TCSVT",
    ],
    [
      "#day=2026-11-17&venue=venue%3ACVPR",
      "/public/days/2026-11-17?venue=CVPR",
    ],
    ["#day=2026-11-17&type=arxiv", "/public/days/2026-11-17?kind=preprint"],
    [
      "#day=2026-11-17&type=conference",
      "/public/days/2026-11-17?kind=conference&top=true",
    ],
    [
      "#day=2026-11-17&type=journal",
      "/public/days/2026-11-17?kind=journal&top=true",
    ],
    ["#day=2026-11-17&code=1", "/public/days/2026-11-17?code=true"],
    ["#code=1", "/public/today?code=true"],
    ["#day=2026-11-17&code=0", "/public/days/2026-11-17"],
    // Unsupported filters (`type=other`, `area`, `free`, `category`) drop cleanly.
    [
      "#day=2026-11-17&type=other&area=Graphics+and+VR&free=1&category=cs.CV",
      "/public/days/2026-11-17",
    ],
    ["#free=1", "/public/today"],
    ["#category=cs.CV", "/public/today"],
    // Weekly venue stream: Monday, mid-week date, invalid week, and open venue paper.
    ["#stream=venues&week=2026-11-09", "/public/days?before=2026-11-16"],
    ["#stream=VENUES&week=2026-11-09", "/public/days?before=2026-11-16"],
    ["#stream=venues&week=2026-11-12", "/public/days?before=2026-11-16"],
    ["#stream=venues&week=bad", "/public/days"],
    ["#stream=venues", "/public/days"],
    [
      "#stream=venues&week=2026-11-09&paper=DOI%3A10.1109%2FTVCG.2026.3747406",
      "/public/papers/doi%3A10.1109%2Ftvcg.2026.3747406",
    ],
    [
      "#stream=venues&week=2026-11-09&paper=url%3Ahttps%3A%2F%2Fexample.org%2F..%2Fadmin",
      "/public/days?before=2026-11-16",
    ],
    // Explicit arXiv stream or unknown stream slug.
    ["#stream=arxiv&day=2026-11-17", "/public/days/2026-11-17"],
    ["#stream=unknown-stream", "/public/today"],
  ])("maps %s to %s on a public feed", (hash, expected) => {
    expect(resolveLegacyHash(hash, true, topics)).toBe(expected);
  });

  it("uses /app on private feeds, drops pseudo-topics with empty topic lists and ignores anchors", () => {
    expect(
      resolveLegacyHash(
        "#day=2026-11-17&topic=all&paper=2611.00001",
        false,
        [],
      ),
    ).toBe("/app/days/2026-11-17?paper=2611.00001");
    expect(
      resolveLegacyHash(
        "#stream=venues&week=2026-11-09&paper=openreview%3AabcXYZ",
        false,
        topics,
      ),
    ).toBe("/app/papers/openreview%3AabcXYZ");
    for (const anchor of ["", "#", "#?", "#main", "#paperList", "#digest"])
      expect(resolveLegacyHash(anchor, true, topics)).toBeNull();
  });
});

describe("parseLegacyJsonQuery", () => {
  it("parses non-empty legacy script queries and chooses the first 3+ code-point keyword", () => {
    expect(
      parseLegacyJsonQuery("?json=cs.CV&keywords=st,stereo,depth"),
    ).toEqual({ keyword: "stereo" });
    expect(parseLegacyJsonQuery("?keywords=ai,三维重建")).toEqual({
      keyword: "三维重建",
    });
    expect(parseLegacyJsonQuery(new URLSearchParams("category=cs.LG"))).toEqual(
      {},
    );
    expect(parseLegacyJsonQuery("?author=Ada")).toEqual({});
    expect(parseLegacyJsonQuery("?json=all")).toEqual({});
    expect(
      parseLegacyJsonQuery(`?json=1&keywords=${"x".repeat(1001)},depth`),
    ).toEqual({ keyword: "depth" });
  });

  it("returns null for empty values or unrelated query strings", () => {
    for (const query of [
      "",
      "?utm=source",
      "?json=",
      "?category=%20",
      "?keywords=,%20",
    ])
      expect(parseLegacyJsonQuery(query), query).toBeNull();
  });
});

describe("resolveLegacyPathRedirect", () => {
  it.each([
    ["https://reader.example/index.html", { status: 301, location: "/" }],
    [
      "https://reader.example/index.html?x=1",
      { status: 301, location: "/?x=1" },
    ],
    ["https://reader.example/index", { status: 301, location: "/" }],
    ["https://reader.example/index/", { status: 301, location: "/" }],
    [
      "https://reader.example/statistic.html",
      { status: 302, location: "/app/trends" },
    ],
    [
      "https://reader.example/statistic",
      { status: 302, location: "/app/trends" },
    ],
    [
      "https://reader.example/statistic/",
      { status: 302, location: "/app/trends" },
    ],
    [
      "https://reader.example/daily-arXiv-ai-enhanced",
      { status: 301, location: "/" },
    ],
    [
      "https://reader.example/daily-arXiv-ai-enhanced/?json=cs.CV",
      { status: 301, location: "/?json=cs.CV" },
    ],
    [
      "https://reader.example/daily-arxiv-ai-enhanced/index.html?x=1",
      { status: 301, location: "/?x=1" },
    ],
    [
      "https://reader.example/daily-arXiv-ai-enhanced//index.html?x=1",
      { status: 301, location: "/?x=1" },
    ],
    [
      "https://reader.example/daily-arXiv-ai-enhanced/statistic.html",
      { status: 302, location: "/app/trends" },
    ],
    [
      "https://reader.example/daily-arXiv-ai-enhanced/unknown-slug",
      { status: 302, location: "/" },
    ],
  ])("maps %s to %o", (href, expected) => {
    expect(resolveLegacyPathRedirect(new URL(href))).toEqual(expected);
  });

  it("redirects opt-in retired hostnames to webUrl and refuses self-loops or disabled routes", () => {
    expect(
      resolveLegacyPathRedirect(
        new URL("https://old-reader.example/app/days/2026-11-17?topic=Vision"),
        {
          webUrl: "https://reader.example/",
          redirectHosts: ["OLD-READER.EXAMPLE"],
        },
      ),
    ).toEqual({
      status: 301,
      location: "https://reader.example/app/days/2026-11-17?topic=Vision",
    });
    // Protocol-relative paths on a retired host still stay on webUrl's origin.
    expect(
      resolveLegacyPathRedirect(
        new URL("https://old-reader.example//evil.example/path"),
        {
          webUrl: "https://reader.example",
          redirectHosts: ["old-reader.example"],
        },
      ),
    ).toEqual({
      status: 301,
      location: "https://reader.example/evil.example/path",
    });
    expect(
      resolveLegacyPathRedirect(
        new URL("https://old-reader.example/\\evil.example/path"),
        {
          webUrl: "https://reader.example",
          redirectHosts: ["old-reader.example"],
        },
      ),
    ).toEqual({
      status: 301,
      location: "https://reader.example/evil.example/path",
    });
    // Self-origin guard prevents redirect loops even if misconfigured at runtime.
    expect(
      resolveLegacyPathRedirect(new URL("https://reader.example/app/today"), {
        webUrl: "https://reader.example",
        redirectHosts: ["reader.example"],
      }),
    ).toBeNull();
    expect(
      resolveLegacyPathRedirect(new URL("https://reader.example/index.html"), {
        enabled: false,
      }),
    ).toBeNull();
    expect(
      resolveLegacyPathRedirect(new URL("https://reader.example/app/today")),
    ).toBeNull();
  });
});
