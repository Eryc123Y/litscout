import {
  afterEach,
  beforeEach,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import {
  classifyError,
  logToolError,
  logToolWarning,
  metadataWarning,
  paperRef,
} from "../src/diagnostics";

const secrets = [
  "Bearer " + "lsk_" + "Y".repeat(52),
  "Cookie: sid=SYNTHETICCOOKIE",
  ["mysql", "://root:hunter2", "@", "db.internal/litscout"].join(""),
  "Confidential Synthetic Paper Title",
  "SYNTHETICDOISECRET",
];

let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function hostile(message: string) {
  const error = new Error(message);
  error.name = secrets.join(" ");
  return error;
}
const output = () => JSON.stringify(warn.mock.calls);

it("never writes an error name, message or hostile ref to either log level", () => {
  const error = hostile(secrets.join(" "));
  const ref = paperRef("10.5555/" + secrets[4]);
  logToolError("save_paper", "tool_call", error, ref);
  expect(
    logToolWarning("save_paper", "upsert_resolved_paper", error, ref),
  ).toBe("UNKNOWN_ERROR");
  expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
    {
      level: "error",
      message: "Tool failed",
      context: {
        tool: "save_paper",
        step: "tool_call",
        class: "UNKNOWN_ERROR",
        ref: "doi:redacted",
      },
    },
    {
      level: "warn",
      message: "Tool step failed",
      context: {
        tool: "save_paper",
        step: "upsert_resolved_paper",
        class: "UNKNOWN_ERROR",
        ref: "doi:redacted",
      },
    },
  ]);
  for (const secret of secrets) expect(output()).not.toContain(secret);
  expect(metadataWarning("UNKNOWN_ERROR")).not.toMatch(/lsk_|sid=|hunter2/);
});

it("classifies by pattern into a fixed set and maps the rest to UNKNOWN_ERROR", () => {
  expect(classifyError(new Error("IDENTITY_CONFLICT"))).toBe(
    "IDENTITY_CONFLICT",
  );
  expect(
    classifyError(
      Object.assign(new Error("bad input " + secrets[3]), { name: "ZodError" }),
    ),
  ).toBe("VALIDATION_ERROR");
  expect(classifyError(new Error("D1_ERROR: " + secrets[0]))).toBe(
    "SQLITE_ERROR",
  );
  expect(classifyError(new TypeError("fetch failed " + secrets[2]))).toBe(
    "NETWORK_ERROR",
  );
  expect(classifyError(hostile(secrets[1]!))).toBe("UNKNOWN_ERROR");
  expect(classifyError("a thrown string " + secrets[0])).toBe("UNKNOWN_ERROR");
  expect(classifyError(undefined)).toBe("UNKNOWN_ERROR");
});

it("only lets internal ids and numeric arXiv ids through as a ref", () => {
  expect(paperRef("pap_01M9WZMDN1ZY0JR99BZQDY1YBS")).toBe(
    "pap_01M9WZMDN1ZY0JR99BZQDY1YBS",
  );
  expect(paperRef("2612.21621")).toBe("2612.21621");
  expect(paperRef("2612.21621v2")).toBe("2612.21621v2");
  expect(paperRef("arXiv:2612.21621")).toBe("arXiv:2612.21621");
  expect(paperRef("10.5555/" + secrets[4])).toBe("doi:redacted");
  for (const text of [
    "https://example.org/?t=" + secrets[0],
    "pap_x y",
    "pap_x\n" + secrets[1],
    "2612.21621 " + secrets[3],
    "arxiv:2612.21621",
    "",
    undefined,
  ])
    expect(paperRef(text)).toBeUndefined();
});
