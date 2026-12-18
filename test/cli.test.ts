import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Same approach as budget.test.ts: run tsx's entry point under the current node.
const require_ = createRequire(import.meta.url);
const TSX_CLI = path.join(path.dirname(require_.resolve("tsx/package.json")), "dist/cli.mjs");

function run(args: string[]) {
  const r = spawnSync(process.execPath, [TSX_CLI, "src/cli.ts", ...args], {
    encoding: "utf8",
    input: "",
  });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

describe("cli basics", () => {
  it.each(["--version", "-v"])("%s prints the package version", (flag) => {
    const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
    const r = run([flag]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(version);
  });

  it("keeps the unknown option error short and points to --help", () => {
    const r = run(["--bogus"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("Unknown option: --bogus");
    expect(r.stderr).toContain("--help");
    expect(r.stderr).not.toContain("Usage:");
  });

  it("shows help for the statusline command", () => {
    const r = run(["statusline", "--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage: tokenbill");
  });

  it("titles a single turn in the singular", () => {
    const r = run(["fixtures/basic.jsonl", "--top", "1", "--no-color"]);
    expect(r.stdout).toContain("Largest turn\n");
    expect(r.stdout).toContain("+1 more tool ");
  });
}, 60_000);
