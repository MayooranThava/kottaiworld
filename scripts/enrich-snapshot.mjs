#!/usr/bin/env node
/**
 * Pull a collector (or published) snapshot and derive the useful extras
 * Phase A can already compute — without waiting for live player API.
 *
 * Most useful today:
 *   - Ranked holdings (size, density, map pins)
 *   - Growth vs last published snapshot
 *   - Uptime SLA from tick history
 *   - Player-pin stubs at holding centroids (fill nicknames, then sanitize)
 *
 * Usage:
 *   node scripts/enrich-snapshot.mjs
 *   node scripts/enrich-snapshot.mjs apps/web/public/data/snapshot.json
 *   node scripts/enrich-snapshot.mjs --url http://127.0.0.1:4100/api/snapshot
 *   curl -s http://127.0.0.1:4100/api/snapshot | node scripts/enrich-snapshot.mjs
 *   node scripts/enrich-snapshot.mjs --url http://127.0.0.1:4100/api/snapshot \
 *     --baseline apps/web/public/data/snapshot.json -o logs/enrichment.json
 *
 * Env:
 *   COLLECTOR_URL   default http://127.0.0.1:4100  (used with --url /api/snapshot)
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const defaultBaseline = resolve(
  repoRoot,
  "apps/web/public/data/snapshot.json",
);
const defaultOut = resolve(repoRoot, "logs/enrichment.json");

function round(n) {
  return typeof n === "number" && Number.isFinite(n) ? Math.round(n) : 0;
}

function pct(n) {
  return `${(n * 100).toFixed(1)}%`;
}

function parseArgs(argv) {
  const opts = {
    url: null,
    baseline: defaultBaseline,
    out: defaultOut,
    input: null,
    quiet: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url") opts.url = argv[++i];
    else if (a === "--baseline") opts.baseline = resolve(argv[++i]);
    else if (a === "-o" || a === "--out") opts.out = resolve(argv[++i]);
    else if (a === "-q" || a === "--quiet") opts.quiet = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a.startsWith("-")) {
      console.error(`Unknown flag: ${a}`);
      process.exit(2);
    } else positional.push(a);
  }
  if (positional[0]) opts.input = resolve(positional[0]);
  return opts;
}

function holdingLabel(id, index) {
  if (/^base[-_\s]?\d+$/i.test(id)) return `Holding ${index + 1}`;
  return id;
}

function loadJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

async function loadSnapshot(opts) {
  if (opts.url) {
    const res = await fetch(opts.url, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) {
      throw new Error(`Fetch ${opts.url} failed: HTTP ${res.status}`);
    }
    return res.json();
  }
  if (opts.input) return loadJson(opts.input);

  // Prefer stdin when piped; otherwise try collector, then published copy.
  if (!process.stdin.isTTY) {
    const stdin = readFileSync(0, "utf8");
    if (stdin.trim()) return JSON.parse(stdin);
  }

  const collectorBase = process.env.COLLECTOR_URL ?? "http://127.0.0.1:4100";
  const liveUrl = `${collectorBase.replace(/\/$/, "")}/api/snapshot`;
  try {
    const res = await fetch(liveUrl, { signal: AbortSignal.timeout(8_000) });
    if (res.ok) return res.json();
  } catch {
    // fall through to published snapshot
  }

  if (existsSync(defaultBaseline)) {
    console.error(
      `Collector unreachable at ${liveUrl}; using published snapshot.`,
    );
    return loadJson(defaultBaseline);
  }

  throw new Error(
    "No snapshot input. Pass a file, pipe JSON, or start the collector.",
  );
}

function rankHoldings(primary) {
  const bases = Array.isArray(primary?.bases) ? primary.bases : [];
  const pieces = Number(primary?.pieceCount) || 0;
  return [...bases]
    .sort((a, b) => (b.pieceCount ?? 0) - (a.pieceCount ?? 0))
    .map((b, i) => {
      const pieceCount = Number(b.pieceCount) || 0;
      return {
        rank: i + 1,
        id: String(b.id ?? `base-${i + 1}`),
        label: holdingLabel(String(b.id ?? ""), i),
        pieceCount,
        shareOfWorld: pieces > 0 ? pieceCount / pieces : 0,
        centroid: {
          x: round(b.centroid?.x),
          y: round(b.centroid?.y),
          z: round(b.centroid?.z),
        },
      };
    });
}

function uptimeSummary(uptime) {
  const ticks = Array.isArray(uptime?.ticks) ? uptime.ticks : [];
  const counts = { up: 0, down: 0, degraded: 0, pending: 0 };
  for (const t of ticks) {
    const s = counts[t.status] != null ? t.status : "pending";
    counts[s] += 1;
  }
  const known = counts.up + counts.down + counts.degraded;
  const availability = known > 0 ? counts.up / known : null;
  const first = ticks[0]?.atIso ?? null;
  const last = ticks[ticks.length - 1]?.atIso ?? null;
  return {
    windowHours: Number(uptime?.windowHours) || null,
    intervalSec: Number(uptime?.intervalSec) || null,
    tickCount: ticks.length,
    counts,
    availability,
    firstTickIso: first,
    lastTickIso: last,
    processStartedAtIso: uptime?.processStartedAtIso ?? null,
    firstLiveAtIso: uptime?.firstLiveAtIso ?? null,
  };
}

function worldFreshness(worlds, primary) {
  const list = Array.isArray(worlds) ? worlds : [];
  const now = Date.now();
  return list.map((w) => {
    const mtime = w.mtimeIso ? Date.parse(w.mtimeIso) : NaN;
    const ageSec = Number.isFinite(mtime)
      ? Math.max(0, Math.floor((now - mtime) / 1000))
      : null;
    return {
      fileName: w.fileName,
      sizeBytes: Number(w.sizeBytes) || 0,
      mtimeIso: w.mtimeIso ?? null,
      ageSec,
      isPrimary: w.fileName === primary?.fileName,
    };
  });
}

function growthDelta(current, baseline) {
  if (!baseline) {
    return {
      compared: false,
      reason: "No prior snapshot to compare (pass --baseline or publish once)",
    };
  }
  if (!baseline.primary) {
    return { compared: false, reason: "Baseline has no primary world" };
  }
  const cur = current.primary ?? {};
  const base = baseline.primary;
  const curBases = new Map(
    (cur.bases ?? []).map((b) => [String(b.id), Number(b.pieceCount) || 0]),
  );
  const baseBases = new Map(
    (base.bases ?? []).map((b) => [String(b.id), Number(b.pieceCount) || 0]),
  );
  const ids = new Set([...curBases.keys(), ...baseBases.keys()]);
  const perBase = [...ids]
    .map((id) => {
      const before = baseBases.get(id) ?? 0;
      const after = curBases.get(id) ?? 0;
      return { id, before, after, delta: after - before };
    })
    .filter((row) => row.delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

  return {
    compared: true,
    baselineCollectedAtIso: baseline.collectedAtIso ?? null,
    baselinePublishedAtIso: baseline.publishedAtIso ?? null,
    pieceCount: {
      before: Number(base.pieceCount) || 0,
      after: Number(cur.pieceCount) || 0,
      delta: (Number(cur.pieceCount) || 0) - (Number(base.pieceCount) || 0),
    },
    baseCount: {
      before: (base.bases ?? []).length,
      after: (cur.bases ?? []).length,
      delta: (cur.bases ?? []).length - (base.bases ?? []).length,
    },
    blueprintCount: {
      before: Number(base.blueprintCount) || 0,
      after: Number(cur.blueprintCount) || 0,
      delta:
        (Number(cur.blueprintCount) || 0) - (Number(base.blueprintCount) || 0),
    },
    perBase,
  };
}

/** Safe public pins: nickname stubs at holding centroids for the sanitize step. */
function playerPinStubs(holdings, existingPlayers) {
  const existing = Array.isArray(existingPlayers) ? existingPlayers : [];
  if (existing.length > 0) {
    return existing.map((p) => ({
      nickname: String(p.nickname ?? p.name ?? "Player").slice(0, 32),
      x: round(p.x ?? p.centroid?.x),
      y: round(p.y ?? p.centroid?.y),
      source: "snapshot",
    }));
  }
  return holdings.map((h) => ({
    nickname: h.label,
    x: h.centroid.x,
    y: h.centroid.y,
    source: "holding-stub",
    note: "Rename nickname before publishing; coords are holding centroids.",
  }));
}

export function enrichSnapshot(raw, baseline = null) {
  const holdings = rankHoldings(raw.primary);
  const uptime = uptimeSummary(raw.uptime);
  const worlds = worldFreshness(raw.worlds, raw.primary);
  const growth = growthDelta(raw, baseline);
  const blueprints = Array.isArray(raw.primary?.blueprints)
    ? raw.primary.blueprints.map((b) => ({
        classGuid: String(b.classGuid ?? "").slice(0, 12),
        count: Number(b.count) || 0,
        share: Number(b.share) || 0,
      }))
    : [];

  return {
    enrichedAtIso: new Date().toISOString(),
    source: {
      mode: raw.mode ?? null,
      serverName: raw.serverName ?? null,
      configuredWorld: raw.configuredWorld ?? null,
      collectedAtIso: raw.collectedAtIso ?? null,
      publishedAtIso: raw.publishedAtIso ?? null,
      snapshotSource: raw.source ?? "live-or-file",
      upStreakSec:
        typeof raw.upStreakSec === "number" ? raw.upStreakSec : null,
    },
    vitals: {
      pieceCount: Number(raw.primary?.pieceCount) || 0,
      baseCount: holdings.length,
      blueprintCount: Number(raw.primary?.blueprintCount) || 0,
      playerCount: Array.isArray(raw.players) ? raw.players.length : 0,
      saveSizeBytes: Number(raw.primary?.fileSizeBytes) || 0,
      savedAtIso: raw.primary?.savedAtIso ?? null,
    },
    holdings,
    blueprints,
    worlds,
    uptime,
    growth,
    /** Drop into sanitize input as `players` after renaming stubs. */
    suggestedPlayers: playerPinStubs(holdings, raw.players),
    notes: [
      "Live who-is-online needs Phase B (RSDWServerAPI).",
      "suggestedPlayers are holding centroids when the snapshot has no players yet.",
      "Inventory / character sheets are not in the world .sav Pces chunk.",
    ],
  };
}

function formatDuration(sec) {
  if (sec == null || !Number.isFinite(sec)) return "—";
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 48) return `${Math.floor(h / 24)}d ${h % 24}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

function printReport(report) {
  const { source, vitals, holdings, uptime, growth, worlds, blueprints } =
    report;
  const lines = [];
  lines.push(`KottaiWorld enrichment · ${source.serverName ?? "server"}`);
  lines.push(`Collected: ${source.collectedAtIso ?? "—"}`);
  lines.push(
    `Vitals: ${vitals.pieceCount} pieces · ${vitals.baseCount} bases · ${vitals.blueprintCount} blueprints · players ${vitals.playerCount || "—"}`,
  );
  if (uptime.availability != null) {
    lines.push(
      `Uptime (${uptime.tickCount} ticks / ${uptime.windowHours ?? "?"}h): ${pct(uptime.availability)} up · streak ${formatDuration(source.upStreakSec)}`,
    );
  }
  if (growth.compared) {
    const p = growth.pieceCount;
    const b = growth.baseCount;
    lines.push(
      `Growth vs baseline: pieces ${p.delta >= 0 ? "+" : ""}${p.delta} (${p.before}→${p.after}) · bases ${b.delta >= 0 ? "+" : ""}${b.delta}`,
    );
    if (growth.perBase.length) {
      lines.push(
        `  Base deltas: ${growth.perBase
          .slice(0, 5)
          .map((r) => `${r.id} ${r.delta >= 0 ? "+" : ""}${r.delta}`)
          .join(", ")}`,
      );
    }
  } else {
    lines.push(`Growth: ${growth.reason}`);
  }
  lines.push("Holdings (ranked):");
  for (const h of holdings) {
    lines.push(
      `  ${h.rank}. ${h.label.padEnd(12)} ${String(h.pieceCount).padStart(5)} pcs  ${pct(h.shareOfWorld).padStart(6)}  @ ${h.centroid.x}, ${h.centroid.y}`,
    );
  }
  if (blueprints.length) {
    lines.push("Top blueprints:");
    for (const b of blueprints.slice(0, 5)) {
      lines.push(
        `  ${b.classGuid.padEnd(12)} ${String(b.count).padStart(5)}  ${pct(b.share)}`,
      );
    }
  }
  if (worlds.length) {
    lines.push("World saves:");
    for (const w of worlds) {
      const mark = w.isPrimary ? "*" : " ";
      lines.push(
        `  ${mark} ${w.fileName.padEnd(22)} age ${formatDuration(w.ageSec)}`,
      );
    }
  }
  lines.push(
    `Player pins: ${report.suggestedPlayers.length} suggested (rename stubs → feed sanitize as players[])`,
  );
  console.log(lines.join("\n"));
}

function printHelp() {
  console.log(`Usage:
  node scripts/enrich-snapshot.mjs [snapshot.json]
  node scripts/enrich-snapshot.mjs --url http://127.0.0.1:4100/api/snapshot
  curl -s http://127.0.0.1:4100/api/snapshot | node scripts/enrich-snapshot.mjs

Options:
  --url <url>           Fetch snapshot JSON (collector or static)
  --baseline <path>     Prior snapshot for growth deltas (default: published copy)
  -o, --out <path>      Write enrichment JSON (default: logs/enrichment.json)
  -q, --quiet           JSON path only on stdout
  -h, --help            Show help
`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const raw = await loadSnapshot(opts);
  let baseline = null;
  const sameFile =
    opts.input &&
    opts.baseline &&
    resolve(opts.input) === resolve(opts.baseline);
  if (opts.baseline && existsSync(opts.baseline) && !sameFile) {
    try {
      baseline = loadJson(opts.baseline);
    } catch (err) {
      console.error(`Baseline unreadable: ${err.message}`);
    }
  }

  // Same collect → no growth signal (e.g. enriching the published copy alone)
  if (
    baseline &&
    raw.collectedAtIso &&
    baseline.collectedAtIso === raw.collectedAtIso &&
    raw.primary?.pieceCount === baseline.primary?.pieceCount
  ) {
    baseline = null;
  }

  const report = enrichSnapshot(raw, baseline);

  mkdirSync(dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  if (opts.quiet) {
    console.log(opts.out);
  } else {
    printReport(report);
    console.error(`\nWrote ${opts.out}`);
  }
}

const isDirect =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirect) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
