import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openCommand } from "../src/open-file.js";

const require_ = createRequire(import.meta.url);
const TSX_CLI = path.join(path.dirname(require_.resolve("tsx/package.json")), "dist/cli.mjs");

describe("openCommand", () => {
  it("uses the default opener of each system", () => {
    expect(openCommand("/tmp/a b.html", "darwin")).toEqual({ command: "open", args: ["/tmp/a b.html"] });
    expect(openCommand("/tmp/a b.html", "linux")).toEqual({ command: "xdg-open", args: ["/tmp/a b.html"] });
  });

  it("quotes the path for cmd.exe, so an & stays part of it", () => {
    const { args, verbatim } = openCommand("C:\\R&D\\my report.html", "win32");
    expect(args).toEqual(["/d", "/s", "/c", '"start "" "C:\\R&D\\my report.html""']);
    expect(verbatim).toBe(true);
  });
});

describe("--open", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "tokenbill-open-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // PATH holds only the test folder, so no test can open a real browser.
  function run(args: string[]) {
    const r = spawnSync(process.execPath, [TSX_CLI, "src/cli.ts", "fixtures/basic.jsonl", ...args], {
      encoding: "utf8",
      input: "",
      env: { ...process.env, PATH: dir },
    });
    return { code: r.status, stderr: r.stderr ?? "" };
  }

  it("needs --html", () => {
    const r = run(["--open"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("--open needs --html");
  });

  // Windows finds cmd.exe without PATH and would open the report for real.
  it.skipIf(process.platform === "win32")("hands the written report to the opener", async () => {
    const seen = path.join(dir, "seen.txt");
    for (const name of ["open", "xdg-open"]) {
      fs.writeFileSync(path.join(dir, name), `#!/bin/sh\necho "$1" > "${seen}"\n`, { mode: 0o755 });
    }
    const report = path.join(dir, "my report.html");
    const r = run(["--html", report, "--open"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`Wrote ${report}`);
    expect(r.stderr).not.toContain("Could not open");
    // The opener is not waited for, so give it a moment.
    for (let i = 0; i < 100 && !fs.existsSync(seen); i++) await new Promise((done) => setTimeout(done, 50));
    await new Promise((done) => setTimeout(done, 50));
    expect(fs.readFileSync(seen, "utf8").trim()).toBe(report);
  });

  it.skipIf(process.platform === "win32")("still succeeds when there is no opener", () => {
    const report = path.join(dir, "report.html");
    const r = run(["--html", report, "--open"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`Wrote ${report}`);
    expect(r.stderr).toContain("Could not open it");
    expect(fs.existsSync(report)).toBe(true);
  });
}, 60_000);
