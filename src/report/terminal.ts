import type { NormalizedSession } from "../adapters/types.js";
import type { AggregateResult, AggregateTurn } from "../aggregate.js";
import type { Attribution } from "../attribute.js";
import type { CacheAnalysis } from "../cost/cache.js";
import type { CostBreakdown } from "../cost/calculator.js";
import { turnsTitle, type Turn } from "../turns.js";
import { advise, type Advice } from "../advise.js";
import { categoryRows } from "../categories.js";
import { subagentLabel, turnLabel } from "../privacy.js";
import { pricingLabel } from "../cost/pricing.js";
import { dailyTrend } from "../trends.js";
import { amount, costShown, tokens as tok } from "../unit.js";
import { bold, dim, paint, palette } from "./theme.js";

/** Short amount for aligned columns: "$1.23" or "1.2 M". */
function usd(n: number): string {
  return amount(n, true);
}

function duration(session: NormalizedSession): string {
  if (!session.startTime || !session.endTime) return "?";
  const ms = Date.parse(session.endTime) - Date.parse(session.startTime);
  const h = Math.floor(ms / 3.6e6);
  const m = Math.round((ms % 3.6e6) / 6e4);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

const RULE = "─".repeat(66);
const BAR_WIDTH = 24;

/** Two-tone bar: colored fill + dim track. Pads to BAR_WIDTH visible chars. */
function bar(fraction: number, color: number): string {
  const fill = Math.max(0, Math.min(BAR_WIDTH, Math.round(fraction * BAR_WIDTH)));
  return paint(color, "█".repeat(fill)) + dim("░".repeat(BAR_WIDTH - fill));
}

function pct(fraction: number): string {
  return `${(fraction * 100).toFixed(0)}%`.padStart(4);
}

function hhmm(ts: string): string {
  const d = new Date(ts);
  return isNaN(d.getTime())
    ? "??:??"
    : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function categoryLines(attr: Attribution, totalUSD: number): string[] {
  const rows = categoryRows(attr);
  const lines = [`  ${bold("Where it went")}`, dim(`  ${RULE}`)];
  for (const { key, label, amountUSD } of rows) {
    const color = palette[key];
    const frac = totalUSD > 0 ? amountUSD / totalUSD : 0;
    lines.push(
      `  ${paint(color, label.padEnd(34))} ${bar(frac, color)} ${pct(frac)}${usd(amountUSD).padStart(9)}`,
    );
  }
  if (rows[0] && rows[0].amountUSD > 0) {
    lines.push(dim(`  Biggest line: ${rows[0].label.toLowerCase()} - ${rows[0].hint}`));
  }
  lines.push(dim(`  ${RULE}`));
  return lines;
}

function turnLines(turns: Turn[], sessionIdOf?: (t: Turn) => string): string[] {
  if (turns.length === 0) return [];
  const title = turnsTitle(turns.length, sessionIdOf !== undefined);
  const lines = [``, `  ${bold(title)}`, dim(`  ${RULE}`)];
  for (const t of turns) {
    const sid = sessionIdOf ? dim(`${sessionIdOf(t)}  `) : "";
    lines.push(
      `  ${bold(usd(t.costUSD).padStart(7))}  ${sid}${hhmm(t.startTime)}  ${turnLabel(t)} ` +
        dim(`(${tok(t.inputGrowthTokens)} in / ${tok(t.outputTokens)} out)`),
    );
  }
  lines.push(dim(`  ${RULE}`));
  return lines;
}

/** Costliest subagent runs across sessions, so a big bill points at the run behind it. */
function subagentLines(result: AggregateResult, limit = 10): string[] {
  if (result.subagentUSD <= 0) return [];
  const n = result.subagents.length;
  const lines = [
    ``,
    `  ${bold("Sub-agents")} ${dim(`${usd(result.subagentUSD)} of the total · ${n} run${n === 1 ? "" : "s"}`)}`,
    dim(`  ${RULE}`),
  ];
  for (const s of result.subagents.slice(0, limit)) {
    lines.push(`  ${bold(usd(s.costUSD).padStart(7))}  ${dim(`${s.sessionId.slice(0, 8)}  `)}${subagentLabel(s)}`);
  }
  if (n > limit) lines.push(dim(`  … ${n - limit} more`));
  lines.push(dim(`  ${RULE}`));
  return lines;
}

function cacheLines(cache: CacheAnalysis): string[] {
  const lines = [``, `  ${bold("Cache efficiency")}`, dim(`  ${RULE}`)];
  const rate = cache.hitRate;
  const rateColor = rate >= 0.8 ? palette.good : rate >= 0.5 ? palette.warn : palette.bad;
  const saved = costShown()
    ? `  ·  saved ≈ ${paint(palette.good, usd(cache.savedUSD))} vs. uncached`
    : "";
  lines.push(`  Cache hit rate: ${paint(rateColor, `${(rate * 100).toFixed(0)}%`)}${saved}`);
  if (cache.invalidations > 0 && !costShown()) {
    lines.push(
      `  Mid-session cache rebuilds after prefix breaks: ${paint(palette.bad, String(cache.invalidations))}`,
    );
  } else if (cache.invalidations > 0) {
    lines.push(
      `  Wasted on cache re-writes after prefix breaks: ${paint(palette.bad, usd(cache.wastedUSD))} ` +
        dim(`(${cache.invalidations} rebuild${cache.invalidations > 1 ? "s" : ""})`),
    );
  } else {
    lines.push(`  No mid-session cache rebuilds detected`);
  }
  lines.push(dim(`  ${RULE}`));
  return lines;
}

function adviceLines(advice: Advice): string[] {
  if (advice.findings.length === 0) return [];
  const lines = [``, `  ${bold("Recommendations")}`, dim(`  ${RULE}`)];
  for (const f of advice.findings) {
    if (f.severity === "warn") {
      lines.push(`  ${paint(palette.warn, "⚠")} ${f.title}`);
    } else {
      lines.push(`  ${paint(palette.good, "✓")} ${f.title}`);
    }
    if (f.detail) lines.push(dim(`    → ${f.detail}`));
  }
  if (costShown() && advice.potentialSavingsUSD >= 0.05) {
    lines.push(dim(`  Potential savings this project: ≈ ${usd(advice.potentialSavingsUSD)}`));
  }
  lines.push(dim(`  ${RULE}`));
  return lines;
}

const SPARKS = "▁▂▃▄▅▆▇█";

function trendLines(buckets: ReturnType<typeof dailyTrend>): string[] {
  const activeDays = buckets.filter((b) => b.sessions > 0).length;
  if (activeDays < 2) return [];
  const max = Math.max(...buckets.map((b) => b.costUSD));
  if (max <= 0) return [];
  const total = buckets.reduce((s, b) => s + b.costUSD, 0);
  const spark = buckets
    .map((b) => SPARKS[Math.min(SPARKS.length - 1, Math.ceil((b.costUSD / max) * (SPARKS.length - 1)))])
    .join("");
  const what = costShown() ? "spend" : "tokens";
  const lines = [``, `  ${bold(`Daily ${what} (last ${buckets.length} days)`)}`, dim(`  ${RULE}`)];
  lines.push(`  ${paint(palette.brand, spark)}   total ${usd(total)}`);
  for (const b of buckets) {
    if (b.sessions === 0) continue;
    const label = new Date(`${b.date}T00:00:00`).toLocaleDateString("en-US", {
      month: "short",
      day: "2-digit",
    });
    const frac = b.costUSD / max;
    const fill = Math.max(1, Math.round(frac * 12));
    const dayBar = paint(palette.brand, "█".repeat(fill)) + dim("░".repeat(12 - fill));
    lines.push(
      `  ${label.padEnd(7)} ${dayBar} ${usd(b.costUSD).padStart(8)} ` +
        dim(`(${b.sessions} session${b.sessions === 1 ? "" : "s"})`),
    );
  }
  lines.push(dim(`  ${RULE}`));
  return lines;
}

/** Server tool call counts + their per-request cost (web fetch is free of charge). */
function serverToolLines(st: { webSearch: number; webFetch: number; costUSD: number }): string[] {
  if (st.webSearch + st.webFetch === 0) return [];
  const parts: string[] = [];
  if (st.webSearch > 0) parts.push(`${st.webSearch} web search${st.webSearch === 1 ? "" : "es"}`);
  if (st.webFetch > 0) parts.push(`${st.webFetch} web fetch${st.webFetch === 1 ? "" : "es"}`);
  if (!costShown()) return [`  Server tools: ${parts.join(", ")}`];
  const note = st.costUSD > 0 ? usd(st.costUSD) : dim("no per-request charge");
  return [`  Server tools: ${parts.join(", ")} - ${note}`];
}

function totalLines(totalUSD: number): string[] {
  const label = costShown() ? "TOTAL ESTIMATED COST" : "TOKENS SENT AND WRITTEN";
  return [`  ${bold(label.padEnd(50))}${bold(paint(palette.brand, amount(totalUSD)))}`];
}

function footer(): string {
  if (!costShown()) {
    return dim(
      "  Token counts from the session logs · file and tool shares are estimates · --cost for API prices",
    );
  }
  return dim(
    `  API-equivalent cost estimate · prices as of ${pricingLabel()} · subscription users pay flat fees`,
  );
}

export function renderReport(
  session: NormalizedSession,
  cost: CostBreakdown,
  attr?: Attribution,
  turns?: Turn[],
  cache?: CacheAnalysis,
): string {
  const lines: string[] = [];
  const shortId = session.sessionId.slice(0, 8);
  lines.push("");
  lines.push(
    `  ${bold(paint(palette.brand, "tokenbill"))} ${dim(`- session ${shortId} · ${duration(session)} · ${session.models.join(", ")}`)}`,
  );
  lines.push("");
  lines.push(...totalLines(cost.totalUSD));
  lines.push("");
  if (attr) {
    lines.push(...categoryLines(attr, cost.totalUSD));
    for (const e of attr.compactionEvents) {
      lines.push(
        `  Context compacted at ${hhmm(e.timestamp)} - ${costShown() ? "cost" : "re-sent"} ${amount(e.costUSD)}, ` +
          `dropped ~${tok(e.droppedTokens)} tokens of history` +
          (e.subagent ? dim(` (sub-agent ${e.subagent})`) : ""),
      );
    }
    if (cache) {
      lines.push(...cacheLines(cache));
      lines.push(
        ...adviceLines(
          advise({
            totalUSD: cost.totalUSD,
            categories: attr,
            cache,
            compactionEventCount: attr.compactionEvents.length,
          }),
        ),
      );
    }
    if (turns && turns.length > 0) lines.push(...turnLines(turns));
    lines.push("");
  }
  lines.push(`  ${bold(`Per model`)} ${dim(`(${cost.requestCount} API requests)`)}`);
  lines.push(dim(`  ${RULE}`));
  for (const m of cost.perModel) {
    const flag =
      m.pricedExactly || !costShown() ? "" : paint(palette.warn, " ~unknown model, sonnet rates");
    lines.push(
      `  ${m.model.padEnd(30)} ${tok(m.input + m.cacheRead + m.cacheWrite).padStart(7)} in ` +
        `${tok(m.output).padStart(7)} out${costShown() ? `  ${usd(m.costUSD).padStart(8)}` : ""}${flag}`,
    );
  }
  lines.push(dim(`  ${RULE}`));
  lines.push(
    dim(
      `  Tokens: ${tok(cost.tokens.input)} uncached in · ${tok(cost.tokens.cacheRead)} cache read · ` +
        `${tok(cost.tokens.cacheWrite)} cache write · ${tok(cost.tokens.output)} out`,
    ),
  );
  if (cost.subagentUSD > 0) {
    lines.push(`  Sub-agents: ${usd(cost.subagentUSD)} of the total`);
  }
  lines.push(...serverToolLines(cost.serverToolUse));
  if (session.skippedLines > 0) {
    lines.push(paint(palette.warn, `  Skipped ${session.skippedLines} malformed log line(s)`));
  }
  for (const w of session.warnings) lines.push(paint(palette.warn, `  warn: ${w}`));
  lines.push("");
  lines.push(footer());
  lines.push("");
  return lines.join("\n");
}

function shortDate(ts: string | undefined): string {
  if (!ts) return "?";
  const d = new Date(ts);
  return isNaN(d.getTime()) ? "?" : d.toISOString().slice(0, 10);
}

export function renderAggregateReport(
  result: AggregateResult,
  projectLabel: string,
  topN: number,
): string {
  const lines: string[] = [];
  const oldest = result.sessions.length ? result.sessions[result.sessions.length - 1].startTime : undefined;
  const newest = result.sessions.length ? result.sessions[0].startTime : undefined;

  lines.push("");
  lines.push(`  ${bold(paint(palette.brand, "tokenbill"))} ${dim(`- ${projectLabel}`)}`);
  lines.push(
    dim(
      `  ${result.sessionCount} session${result.sessionCount === 1 ? "" : "s"}` +
        (oldest && newest ? ` · ${shortDate(oldest)} → ${shortDate(newest)}` : ""),
    ),
  );
  lines.push("");
  lines.push(...totalLines(result.totalUSD));
  lines.push("");

  const attrLike: Attribution = { ...result.categories, compactionEvents: [] };
  lines.push(...categoryLines(attrLike, result.totalUSD));
  if (result.compactionEventCount > 0) {
    lines.push(
      `  ${result.compactionEventCount} context compaction event(s) across all sessions ` +
        dim(`(${usd(result.categories.compactionUSD)} total)`),
    );
  }
  lines.push(...cacheLines(result.cache));
  lines.push(
    ...adviceLines(
      advise({
        totalUSD: result.totalUSD,
        categories: result.categories,
        cache: result.cache,
        compactionEventCount: result.compactionEventCount,
      }),
    ),
  );
  lines.push(...trendLines(dailyTrend(result.sessions)));

  lines.push(...turnLines(result.topTurns, (t) => (t as AggregateTurn).sessionId.slice(0, 8)));
  lines.push(...subagentLines(result));

  lines.push("");
  lines.push(`  ${bold("Per model")}`);
  lines.push(dim(`  ${RULE}`));
  for (const m of result.perModel) {
    lines.push(
      `  ${m.model.padEnd(30)} ${tok(m.input + m.cacheRead + m.cacheWrite).padStart(7)} in ` +
        `${tok(m.output).padStart(7)} out${costShown() ? `  ${usd(m.costUSD).padStart(8)}` : ""}`,
    );
  }
  lines.push(dim(`  ${RULE}`));
  lines.push(...serverToolLines(result.serverToolUse));

  lines.push("");
  lines.push(`  ${bold("Sessions (newest first)")}`);
  lines.push(dim(`  ${RULE}`));
  const maxCost = Math.max(...result.sessions.map((s) => s.costUSD), 0);
  for (const s of result.sessions) {
    const frac = maxCost > 0 ? s.costUSD / maxCost : 0;
    const miniBar = dim("▪".repeat(Math.max(frac > 0 ? 1 : 0, Math.round(frac * 10))).padEnd(10));
    lines.push(
      `  ${usd(s.costUSD).padStart(8)}  ${miniBar}  ${dim(s.sessionId.slice(0, 8))}  ${shortDate(s.startTime)}  ${dim(s.models.join(", "))}`,
    );
  }
  lines.push(dim(`  ${RULE}`));

  lines.push("");
  lines.push(footer());
  lines.push("");
  return lines.join("\n");
}
