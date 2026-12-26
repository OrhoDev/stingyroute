// `stingyroute receipt`: a compact plain-ASCII summary of the running proxy's /api/stats, sized for a screenshot.
import { loadDotEnv } from "./config.js";
import { getHealth } from "./wrapper.js";

const WIDTH = 60;
const LABEL = 30;
const TIMEOUT_MS = 3000;

// Tool and server names come from the client, so anything outside printable ASCII is replaced.
const ascii = (value) => String(value ?? "").replace(/[^\x20-\x7e]+/g, "?");
const clip = (value, max) => (value.length > max ? `${value.slice(0, max - 3)}...` : value);
const num = (value) => Number(value) || 0;
const count = (value) => Math.round(num(value)).toLocaleString("en-US");
const percent = (value) => (Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "-");

function usd(value) {
  const amount = num(value);
  const sign = amount < 0 ? "-" : "";
  const size = Math.abs(amount);
  return `${sign}$${size.toFixed(!size || size >= 1 ? 2 : 4)}`;
}

const line = (label, value) => `${label.padEnd(LABEL)}${String(value).padStart(WIDTH - LABEL)}`;

function wrap(text) {
  const out = [];
  let row = " ";
  for (const word of ascii(text).split(" ")) {
    if (row.length + word.length + 1 > WIDTH && row.trim()) {
      out.push(row);
      row = " ";
    }
    row += ` ${clip(word, WIDTH - 2)}`;
  }
  out.push(row);
  return out;
}

export function renderReceipt(data = {}) {
  const totals = data.totals || {};
  const savings = data.savings || {};
  const rule = "-".repeat(WIDTH);
  const heavy = "=".repeat(WIDTH);
  const out = [heavy, "STINGYROUTE RECEIPT", heavy, "All time"];
  out.push(line("  Paid spend", usd(totals.paidSpendUsd)));
  out.push(line("  Paid spend today", usd(data.today?.paidSpendUsd)));
  out.push(line("  Shadow bill (list price)", usd(savings.shadowBill?.usd ?? totals.shadowBillUsd)));
  out.push(line("  Est. net savings", usd(savings.netSaved?.usd)));
  out.push(line("  Cache hit rate", percent(totals.allCacheHitRate)));
  const subRead = num(totals.claudeSubCacheReadTokens) + num(totals.codexSubCacheReadTokens);
  if (subRead) out.push(line("  Subscription cache reads", `${count(subRead)} tok`));
  out.push(line("  Requests", count(totals.requests)));
  // Claude Code and Codex subscription turns are kept out of `requests`, so they get their own row.
  const subTurns = num(totals.claudeSubRequests) + num(totals.codexSubRequests);
  if (subTurns) out.push(line("  Subscription turns", count(subTurns)));

  out.push(rule, "Since the proxy started");
  const busts = data.cacheBusts || [];
  out.push(line("  Cache busts (recent)", count(busts.length)));
  const top = data.toolCost?.topCalls?.[0];
  if (top) {
    out.push(line("  Top tool call", clip(ascii(top.name), WIDTH - LABEL)));
    out.push(line("", `${usd(top.totalUsd)}, ${count(top.resultTokens)} result tok`));
  } else out.push(line("  Top tool call", "none seen"));

  const guard = (data.agentGuard?.stops || []).length;
  out.push(line("  Guard stops", count(guard)));
  out.push(line("  Loops blocked (all time)", count(totals.loopsBlocked)));
  if (num(totals.compactionLivelocks)) out.push(line("  Compaction loops (all time)", count(totals.compactionLivelocks)));

  const shots = data.computerUse?.totals;
  if (num(shots?.screenshotsSent)) {
    out.push(rule, "Screenshots (estimates)");
    out.push(line("  Sent / unique", `${count(shots.screenshotsSent)} / ${count(shots.uniqueScreenshots)}`));
    // Images of a model with no token formula count as zero, which is not a real 0.0% share.
    const unmeasured = !num(shots.imageTokens) && num(shots.unmeasuredImages) > 0;
    out.push(line("  Image share of input tokens", unmeasured ? "unmeasured" : percent(shots.imageShareOfInputTokens)));
  }

  const bloat = (data.mcp?.findings || []).map((finding) => finding.message);
  if (bloat.length) {
    out.push(rule, "MCP schema warning");
    out.push(...wrap(bloat.find((message) => message.startsWith("MCP server")) || bloat[0]));
  }

  out.push(heavy, "Dollar figures are estimates, not an invoice.");
  return out.join("\n");
}

export async function runReceipt(args = {}) {
  loadDotEnv(process.cwd(), Boolean(args.local));
  const port = args.port ?? (Number(process.env.PORT) || 8787);
  if (!(Number.isInteger(port) && port > 0 && port < 65536)) throw new Error("--port must be a number from 1 to 65535");
  const key = process.env.PROXY_API_KEY || "";
  let res;
  try {
    res = await getHealth(port, {}, TIMEOUT_MS, "/api/stats");
    // Send the key only when asked, so it never reaches another program on the port.
    if (res.status === 401 && key) res = await getHealth(port, { authorization: `Bearer ${key}` }, TIMEOUT_MS, "/api/stats");
  } catch {
    console.error(`StingyRoute is not running on port ${port}. Start it with "stingyroute start", or pass --port.`);
    return 1;
  }
  if (res.status === 401) {
    console.error(`The proxy on port ${port} needs its PROXY_API_KEY. Set it in this shell and retry.`);
    return 1;
  }
  let data = null;
  try {
    data = JSON.parse(res.text);
  } catch {
    // Not JSON, so not StingyRoute.
  }
  if (res.status !== 200 || data?.ok !== true || !data.totals) {
    console.error(`Port ${port} did not answer with StingyRoute stats.`);
    return 1;
  }
  console.log(renderReceipt(data));
  return 0;
}
