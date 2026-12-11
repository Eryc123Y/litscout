import { stdout } from "./output";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
export interface RunOptions {
  cwd?: string;
  includeStderr?: boolean;
}
export function cfLine(args: readonly string[]) {
  return ["cf", ...args]
    .map((arg) =>
      /^[\w./:-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'",
    )
    .join(" ");
}
/** cf output is captured, never forwarded (secret upload errors may echo input). */
export function runCf(
  args: readonly string[],
  options?: RunOptions,
): Promise<string> {
  const require = createRequire(import.meta.url);
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        path.join(
          path.dirname(require.resolve("cf/package.json")),
          "bin",
          "cf",
        ),
        ...args,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        env: { ...process.env, CF_SEND_TELEMETRY: "false" },
      },
    );
    let output = "";
    let stderrOutput = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (options?.includeStderr) stderrOutput += String(chunk);
    });
    child.once("error", (error: NodeJS.ErrnoException) =>
      reject(
        Object.assign(new Error("Unable to start cf"), {
          code: error.code,
        }),
      ),
    );
    child.once("close", (code) => {
      if (code === 0) {
        if (options?.includeStderr && stderrOutput) {
          resolve(output ? `${output}\n${stderrOutput}` : stderrOutput);
          return;
        }
        resolve(output);
        return;
      }
      reject(
        Object.assign(
          new Error(
            `cf ${args[0]} failed; check your local authentication and configuration.`,
          ),
          { code },
        ),
      );
    });
  });
}
export async function prompt(
  label: string,
  secret = false,
  writeOutput: (text: string) => void = stdout,
): Promise<string> {
  if (!process.stdin.isTTY)
    throw new Error("An interactive terminal is required for private prompts.");
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, callback) {
      if (!muted) writeOutput(String(chunk));
      callback();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  try {
    writeOutput(`${label}: `);
    muted = secret;
    const answer = await rl.question("");
    muted = false;
    if (secret) writeOutput("\n");
    return answer;
  } finally {
    rl.close();
    output.destroy();
  }
}
