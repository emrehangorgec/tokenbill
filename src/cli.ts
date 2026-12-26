#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { aggregate } from "./aggregate.js";
import { claudeCodeAdapter } from "./adapters/claude-code.js";
import { attribute } from "./attribute.js";
import { analyzeCache } from "./cost/cache.js";
import { calculate } from "./cost/calculator.js";
import { overridePricing, overrideServerToolPricing } from "./cost/pricing.js";
import {
  allProjectSessionFiles,
  claudeProjectsRoot,
  encodeProjectPath,
  projectName,
  resolveProjectLogDir,
} from "./project-dir.js";
import { svgToPng } from "./card-png.js";
import { openFile } from "./open-file.js";
import { setShowPrompts } from "./privacy.js";
import { cardCaption, cardData, renderCardSvg } from "./report/card.js";
import { renderAggregateHtml, renderHtml } from "./report/html.js";
import { renderAggregateJson, renderJson } from "./report/json.js";
import { renderAggregateMarkdown, renderMarkdown } from "./report/markdown.js";
import { renderAggregateReport, renderReport } from "./report/terminal.js";
import { setColorEnabled } from "./report/theme.js";
import { runStatusline } from "./statusline.js";
import { topTurns } from "./turns.js";
import { setUnit } from "./unit.js";

const HELP = `Usage: tokenbill [options] [session-file.jsonl | project-dir]
       tokenbill card [options] [project-dir]   (shareable PNG of where the context went)
       tokenbill statusline [--cost]   (Claude Code statusLine command, reads JSON on stdin)

With no path argument, analyzes every session in the Claude Code project
matching your current directory (falls back to your single most recent
session anywhere if the current directory isn't a recognized project).
A directory argument (a project's own source folder or its
~/.claude/projects/<encoded> log folder) analyzes every session in it.
A single .jsonl file gives the full detailed report for just that session.

Options:
  --all             analyze sessions across every Claude Code project
                    (cannot be combined with a session or project path)
  --since <date>    include sessions starting on or after YYYY-MM-DD (UTC),
                    or a relative duration: 7d (last 7 days) or 2w (last 2 weeks)
  --until <date>    include sessions starting through the end of YYYY-MM-DD (UTC),
                    or the day resolved from 7d or 2w (same as --since)
  --json            machine-readable output
  --html [file]     write a shareable single-file HTML report
                    (default: tokenbill-report.html)
  --open            open the --html report in your browser once it is written
  --md [file]       GitHub Markdown report, to stdout or a .md file
                    (PR comments, $GITHUB_STEP_SUMMARY)
  --top <n>         number of largest turns to show (default 10)
  --cost            report API-equivalent USD instead of tokens
  --budget <usd>    exit 2 if the estimated cost exceeds this amount (for CI;
                    implies --cost)
  --pricing <file>  JSON file overriding the built-in price table (with --cost)
  --redact          hide your prompt text (turns show tool activity instead)
  --no-color        disable colored output (NO_COLOR env also respected)
  -v, --version     show the installed version
  -h, --help        show this help

Card options:
  --out <file>      output path, .png or .svg (default: tokenbill-card.png)

Exit codes: 0 ok, 1 error, 2 budget exceeded.`;

function findSessionFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => path.join(dir, f));
}

/** No-arg default: newest session file across all projects. */
function newestSessionOverall(): string | undefined {
  const root = claudeProjectsRoot();
  if (!fs.existsSync(root)) return undefined;
  let best: { file: string; mtime: number } | undefined;
  for (const proj of fs.readdirSync(root)) {
    for (const f of findSessionFiles(path.join(root, proj))) {
      const mtime = fs.statSync(f).mtimeMs;
      if (!best || mtime > best.mtime) best = { file: f, mtime };
    }
  }
  return best?.file;
}

type Target =
  | { mode: "single"; file: string }
  | { mode: "aggregate"; files: string[]; label: string };

function resolveTarget(arg: string | undefined, all: boolean): Target {
  if (all) {
    const files = allProjectSessionFiles();
    if (files.length === 0) {
      throw new Error("No Claude Code sessions found under ~/.claude/projects");
    }
    return { mode: "aggregate", files, label: "All projects" };
  }
  if (!arg) {
    const projectDir = resolveProjectLogDir(process.cwd());
    const files = projectDir ? findSessionFiles(projectDir) : [];
    if (projectDir && files.length > 0) {
      return { mode: "aggregate", files, label: projectDir };
    }
    const f = newestSessionOverall();
    if (!f) {
      console.error("No Claude Code sessions found under ~/.claude/projects");
      process.exit(1);
    }
    if (projectDir) {
      console.error(`Note: no sessions in ${projectDir} yet - showing your most recent session overall.\n`);
    } else {
      console.error(
        `Note: ${process.cwd()} isn't a recognized Claude Code project directory - showing your most recent session overall.\n`,
      );
    }
    return { mode: "single", file: f };
  }

  const p = path.resolve(arg);
  if (!fs.existsSync(p)) {
    console.error(`Not found: ${p}`);
    process.exit(1);
  }
  if (fs.statSync(p).isFile()) {
    return { mode: "single", file: p };
  }

  // Directory: try it directly, then try mapping it as a project source dir
  // to its corresponding ~/.claude/projects/<encoded> log directory.
  let files = findSessionFiles(p);
  let label = p;
  if (files.length === 0) {
    const mapped = resolveProjectLogDir(p);
    if (mapped) {
      const mappedFiles = findSessionFiles(mapped);
      if (mappedFiles.length > 0) {
        console.error(`Note: mapped project directory to its Claude Code logs at ${mapped}\n`);
        files = mappedFiles;
        label = mapped;
      }
    }
  }
  if (files.length === 0) {
    console.error(`No .jsonl session files in ${p} (or its mapped Claude Code project log directory)`);
    process.exit(1);
  }
  return { mode: "aggregate", files, label };
}

// --- statusline subcommand ------------------------------------------------
// Claude Code renders ANSI colors in the status line even though stdout is a
// pipe, so colors stay on unless explicitly disabled.
if (process.argv[2] === "statusline") {
  if (process.argv.includes("-h") || process.argv.includes("--help")) {
    console.log(HELP);
    process.exit(0);
  }
  setColorEnabled(!process.env.NO_COLOR && !process.argv.includes("--no-color"));
  if (process.argv.includes("--cost")) setUnit("usd");
  let raw = "";
  try {
    raw = process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8");
  } catch {
    /* no stdin */
  }
  console.log(runStatusline(raw));
  process.exit(0);
}

// --- arg parsing -----------------------------------------------------------
const card = process.argv[2] === "card";
const argv = process.argv.slice(card ? 3 : 2);
let json = false;
let all = false;
let html: string | undefined;
let open = false;
let md: string | true | undefined;
let top = 10;
let budget: number | undefined;
let target: string | undefined;
let since: string | undefined;
let until: string | undefined;
let cardOut = path.resolve("tokenbill-card.png");

/**
 * --pricing accepts either the bare model array (original format) or an object
 * `{ models?: [...], serverTools?: {...} }` so per-request tool prices can be
 * overridden too.
 */
function applyPricingFile(parsed: unknown): void {
  if (Array.isArray(parsed)) {
    overridePricing(parsed);
    return;
  }
  if (parsed && typeof parsed === "object") {
    const o = parsed as { models?: unknown; serverTools?: unknown };
    if (Array.isArray(o.models)) overridePricing(o.models);
    if (o.serverTools && typeof o.serverTools === "object") {
      overrideServerToolPricing(o.serverTools);
    }
    if (!o.models && !o.serverTools) {
      throw new Error("expected an array of model prices, or { models, serverTools }");
    }
    return;
  }
  throw new Error("expected an array of model prices, or { models, serverTools }");
}

/**
 * --since takes an absolute YYYY-MM-DD or a relative duration (`7d`, `2w`).
 * A relative duration resolves to the UTC date `n` units ago, inclusive of
 * today - `7d` covers today and the previous 6 days. Returns undefined for
 * anything invalid, including `0d` and malformed suffixes.
 */
function resolveSince(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const relative = /^([1-9]\d*)([dw])$/.exec(raw);
  if (relative) {
    const days = Number(relative[1]) * (relative[2] === "w" ? 7 : 1);
    const now = new Date();
    const todayUTC = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    // Durations past JavaScript's date range would throw in toISOString.
    const start = new Date(todayUTC - (days - 1) * 864e5);
    return isNaN(start.getTime()) ? undefined : start.toISOString().slice(0, 10);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined;
  const time = Date.parse(`${raw}T00:00:00.000Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === raw ? raw : undefined;
}

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h" || a === "--help") {
    console.log(HELP);
    process.exit(0);
  } else if (a === "-v" || a === "--version") {
    // package.json sits one level above both src/ and dist/.
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    console.log(pkg.version);
    process.exit(0);
  } else if (a === "--json") {
    json = true;
  } else if (a === "--all") {
    all = true;
  } else if (a === "--since" || a === "--until") {
    const raw = argv[++i];
    const resolved = resolveSince(raw);
    if (resolved === undefined) {
      console.error(
        `${a} expects a valid date in YYYY-MM-DD format (UTC), or a relative duration like 7d or 2w`,
      );
      process.exit(1);
    }
    if (a === "--since") since = resolved;
    else until = resolved;
  } else if (a === "--html") {
    html =
      argv[i + 1] && argv[i + 1].endsWith(".html") ? path.resolve(argv[++i]) : path.resolve("tokenbill-report.html");
  } else if (a === "--open") {
    open = true;
  } else if (a === "--md") {
    md = argv[i + 1] && argv[i + 1].endsWith(".md") ? path.resolve(argv[++i]) : true;
  } else if (a === "--redact") {
    setShowPrompts(false);
  } else if (a === "--cost") {
    setUnit("usd");
  } else if (card && a === "--out") {
    const out = argv[++i];
    if (!out || !/\.(png|svg)$/i.test(out)) {
      console.error("--out expects a .png or .svg file path");
      process.exit(1);
    }
    cardOut = path.resolve(out);
  } else if (a === "--no-color") {
    setColorEnabled(false);
  } else if (a === "--top") {
    top = Number(argv[++i]);
    if (!Number.isInteger(top) || top < 1) {
      console.error("--top expects a positive integer");
      process.exit(1);
    }
  } else if (a === "--budget") {
    budget = Number(argv[++i]);
    if (!Number.isFinite(budget) || budget < 0) {
      console.error("--budget expects a non-negative dollar amount");
      process.exit(1);
    }
    // The guard compares dollars, so the report it runs after is in dollars too.
    setUnit("usd");
  } else if (a === "--pricing") {
    const file = argv[++i];
    if (!file || !fs.existsSync(file)) {
      console.error("--pricing expects a JSON file path");
      process.exit(1);
    }
    try {
      // Strip a UTF-8 BOM: Windows editors and PowerShell add one, and
      // JSON.parse rejects it.
      applyPricingFile(JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")));
    } catch (e) {
      console.error(`Invalid pricing file: ${(e as Error).message}`);
      process.exit(1);
    }
  } else if (a.startsWith("-")) {
    console.error(`Unknown option: ${a}\nRun "tokenbill --help" to see every option.`);
    process.exit(1);
  } else {
    target = a;
  }
}

/**
 * Mask the home directory in displayed labels so reports are shareable.
 * Covers both the literal path and its encoded form inside a
 * ~/.claude/projects/<encoded> folder name.
 */
function maskLabel(label: string): string {
  const home = os.homedir();
  let masked = label.startsWith(home) ? `~${label.slice(home.length)}` : label;
  const encodedHome = encodeProjectPath(home);
  while (masked.includes(encodedHome)) masked = masked.replace(encodedHome, "~");
  return masked;
}

if (card && (json || html || md || budget !== undefined)) {
  console.error("card cannot be combined with --json, --html, --md or --budget");
  process.exit(1);
}

if (since && until && until < since) {
  console.error("--until must be on or after --since");
  process.exit(1);
}

function writeCard(result: ReturnType<typeof aggregate>, project: string): void {
  const data = cardData(result, project);
  const svg = renderCardSvg(data);
  let out = cardOut;
  if (out.toLowerCase().endsWith(".png")) {
    const png = svgToPng(svg);
    if (png) {
      fs.writeFileSync(out, png);
    } else {
      out = out.replace(/\.png$/i, ".svg");
      fs.writeFileSync(out, svg);
      console.error("PNG renderer unavailable on this platform - wrote SVG instead.");
    }
  } else {
    fs.writeFileSync(out, svg);
  }
  console.error(`Wrote ${out}\n`);
  console.log(cardCaption(data));
}

if ([json, html, md].filter(Boolean).length > 1) {
  console.error("--json, --html and --md are mutually exclusive");
  process.exit(1);
}

if (open && !html) {
  console.error("--open needs --html");
  process.exit(1);
}

if (all && target !== undefined) {
  console.error("--all cannot be combined with a session or project path");
  process.exit(1);
}

/** Writes the --html report, and opens it with --open. The path is printed either way. */
function emitHtml(file: string, text: string): void {
  fs.writeFileSync(file, text);
  console.error(`Wrote ${file}`);
  if (open) openFile(file, () => console.error("Could not open it: this system has no default opener."));
}

/** --md goes to stdout unless a .md file was named. */
function emitMarkdown(text: string): void {
  if (typeof md === "string") {
    fs.writeFileSync(md, text);
    console.error(`Wrote ${md}`);
  } else {
    console.log(text);
  }
}

let totalUSD = 0;

try {
  const resolved = resolveTarget(target, all);
  // Filter whole sessions by their recorded start, never by file modification time.
  const cutoff = since ? Date.parse(`${since}T00:00:00.000Z`) : undefined;
  const end = until ? Date.parse(`${until}T00:00:00.000Z`) + 864e5 : undefined;
  const matchesWindow = (session: ReturnType<typeof claudeCodeAdapter.parse>): boolean => {
    if (cutoff === undefined && end === undefined) return true;
    if (session.startTime === undefined) return false;
    const start = Date.parse(session.startTime);
    return Number.isFinite(start) && (cutoff === undefined || start >= cutoff) &&
      (end === undefined || start < end);
  };
  const noMatches = () => new Error(since && until
    ? `No sessions starting from ${since} through ${until} (UTC)`
    : until ? `No sessions starting on or before ${until} (UTC)`
    : `No sessions starting on or after ${since} (UTC)`);

  if (resolved.mode === "single") {
    const session = claudeCodeAdapter.parse(resolved.file);
    if (!matchesWindow(session)) throw noMatches();
    const cost = calculate(session);
    const attr = attribute(session);
    const turns = topTurns(session, top);
    const cache = analyzeCache(session);
    totalUSD = cost.totalUSD;
    if (card) {
      writeCard(aggregate([session], top), projectName([session.cwd]) ?? session.sessionId.slice(0, 8));
    } else if (html) {
      emitHtml(html, renderHtml(session, cost, attr, turns, cache));
    } else if (md) {
      emitMarkdown(renderMarkdown(session, cost, attr, turns, cache));
    } else {
      console.log(
        json
          ? renderJson(session, cost, attr, turns, cache)
          : renderReport(session, cost, attr, turns, cache),
      );
    }
  } else {
    const sessions = resolved.files.map((f) => claudeCodeAdapter.parse(f)).filter(matchesWindow);
    if ((since || until) && sessions.length === 0) throw noMatches();
    const result = aggregate(sessions, top);
    const label = all
      ? resolved.label
      : (projectName(sessions.map((s) => s.cwd)) ?? maskLabel(resolved.label));
    totalUSD = result.totalUSD;
    if (card) {
      writeCard(result, all ? "all my projects" : label);
    } else if (html) {
      emitHtml(html, renderAggregateHtml(result, label));
    } else if (md) {
      emitMarkdown(renderAggregateMarkdown(result, label));
    } else {
      console.log(
        json ? renderAggregateJson(result, label) : renderAggregateReport(result, label, top),
      );
    }
  }
} catch (e) {
  console.error(`tokenbill: ${(e as Error).message}`);
  process.exit(1);
}

// Budget guard runs after the report so CI keeps the output and still fails.
if (budget !== undefined && totalUSD > budget) {
  console.error(
    `tokenbill: spend $${totalUSD.toFixed(2)} exceeds budget $${budget.toFixed(2)}`,
  );
  process.exit(2);
}
