import { beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/db/pool.js";
import { testDb } from "./helpers.js";
import {
  SIMULATED_TURN_USAGE,
  buildScenarioFixture,
  computeCost,
  formatWatchBaselineMarkdown,
  parseWatchBaselineArgs,
  readRecorderJsonl,
  runWatchBaseline,
  summarizeObservedPhase,
  writeWatchBaselineOutput,
  type MeasuredLiveOnly,
  type ObservedBaselineInput,
  type ObservedBaselineSummary,
  type ObservedPhaseInput,
  type ObservedPhaseSummary,
  type ParsedCliArgs,
  type PricingConfig,
  type ReplayMode,
  type RequestBreakdown,
  type ScenarioFixture,
  type ScenarioModeResult,
  type ScenarioName,
  type SpendKind,
  type WatchBaselineOptions,
  type WatchBaselineReport,
} from "../scripts/watch-baseline.js";

describe("proactive watch cost-baseline harness (simulated)", () => {
  let db: Db;
  let report: WatchBaselineReport;

  const findResult = (scenario: ScenarioName, mode: ReplayMode): ScenarioModeResult => {
    const found = report.results.find((r) => r.scenario === scenario && r.mode === mode);
    expect(found).toBeDefined();
    return found!;
  };

  beforeAll(async () => {
    db = await testDb();
    const opts: WatchBaselineOptions = {
      db,
      scenarios: ["quiet", "busy"],
      modes: ["heartbeat", "interval", "webhook"],
      heartbeatMinutes: 60,
    };
    report = await runWatchBaseline(opts);
  });

  it("uses identical America/Toronto Mon 09:00–Fri 17:00 fixtures across modes and labels every block simulated", () => {
    const expectedKind: SpendKind = "simulated";
    expect(report.spendKind).toBe(expectedKind);
    expect(report.timezone).toBe("America/Toronto");
    expect(report.windowStart).toBe("2027-01-11T14:00:00.000Z");
    expect(report.windowEnd).toBe("2027-01-15T22:00:00.000Z");

    expect(report.sections).toHaveLength(1);
    expect(report.sections[0]!.spendKind).toBe("simulated");
    for (const r of report.results) {
      expect(r.spendKind).toBe("simulated");
    }

    for (const scenario of ["quiet", "busy"] as const) {
      const canonical: ScenarioFixture = buildScenarioFixture(scenario);
      expect(report.fixtures[scenario]).toEqual(canonical);
      const digests = report.results.filter((r) => r.scenario === scenario).map((r) => r.fixtureDigest);
      expect(digests).toEqual([canonical.digest, canonical.digest, canonical.digest]);
    }
  });

  it("quiet week wakes once on Friday with zero noise turns, zero duplicates, and fewer provider reads on webhook", () => {
    for (const mode of ["interval", "webhook"] as const) {
      const r = findResult("quiet", mode);
      expect(r.verdict).toBe("pass");
      expect(r.modelRuns).toBe(1);
      expect(r.watchTurnCredits).toBe(1);
      expect(r.tokens).toEqual({
        input: SIMULATED_TURN_USAGE.inputTokens,
        cached: SIMULATED_TURN_USAGE.cachedInputTokens,
        output: SIMULATED_TURN_USAGE.outputTokens,
      });
      expect(r.missedFollowUps).toBe(0);
      expect(r.duplicateOutputs).toBe(0);
      expect(r.outboundSends).toBe(0);
      expect(r.costUsd).toBe("unknown");
      expect(r.costDisplay).toBe("unknown");

      const req = r.requests as RequestBreakdown;
      expect(req.discovery).toBeGreaterThanOrEqual(1);
      expect(req.read).toBeGreaterThanOrEqual(2);
      expect(req.final_check).toBe(1);
      expect(req.total).toBe(req.discovery + req.pagination + req.read + req.retry + req.final_check);
    }

    const intervalReq = findResult("quiet", "interval").requests as RequestBreakdown;
    const webhookReq = findResult("quiet", "webhook").requests as RequestBreakdown;
    expect(webhookReq.total).toBeLessThan(intervalReq.total);
  });

  it("busy week wakes once for Wednesday reply, retires stale Friday draft with zero sends, counts 503 retry + pagination, and counts shared run once", () => {
    for (const mode of ["interval", "webhook"] as const) {
      const r = findResult("busy", mode);
      for (const check of r.checks) {
        expect(check.passed, `${mode} check ${check.name}: ${check.detail}`).toBe(true);
      }
      expect(r.verdict).toBe("pass");

      // 5 watch_work items across 4 watches, with w44a + w44b batched into 1 shared agent_runs row -> 4 distinct model runs.
      expect(r.modelRuns).toBe(4);
      expect(r.watchTurnCredits).toBe(5);
      expect(r.tokens).toEqual({
        input: 4 * SIMULATED_TURN_USAGE.inputTokens,
        cached: 4 * SIMULATED_TURN_USAGE.cachedInputTokens,
        output: 4 * SIMULATED_TURN_USAGE.outputTokens,
      });
      expect(r.missedFollowUps).toBe(0);
      expect(r.duplicateOutputs).toBe(0);
      expect(r.outboundSends).toBe(0);

      const req = r.requests as RequestBreakdown;
      expect(req.discovery).toBeGreaterThanOrEqual(1);
      expect(req.pagination).toBeGreaterThanOrEqual(1);
      expect(req.retry).toBeGreaterThanOrEqual(1);
      expect(req.final_check).toBeGreaterThanOrEqual(4);
      expect(req.total).toBe(req.discovery + req.pagination + req.read + req.retry + req.final_check);
    }

    const webhookLat = findResult("busy", "webhook").latencyMinutes;
    const intervalLat = findResult("busy", "interval").latencyMinutes;
    expect(webhookLat).not.toBe("measured live only");
    expect(intervalLat).not.toBe("measured live only");
    if (webhookLat !== "measured live only" && intervalLat !== "measured live only") {
      expect(webhookLat.mean).toBeLessThan(intervalLat.mean);
    }
  });

  it("heartbeat mode computes 24/7 tick arithmetic and marks provider requests and outcomes measured live only", () => {
    const liveOnly: MeasuredLiveOnly = "measured live only";
    for (const scenario of ["quiet", "busy"] as const) {
      const hb = findResult(scenario, "heartbeat");
      // Mon 09:00 to Fri 17:00 = 104 hours = 104 hourly ticks.
      expect(hb.modelRuns).toBe(104);
      expect(hb.tokens).toEqual({
        input: 104 * SIMULATED_TURN_USAGE.inputTokens,
        cached: 104 * SIMULATED_TURN_USAGE.cachedInputTokens,
        output: 104 * SIMULATED_TURN_USAGE.outputTokens,
      });
      expect(hb.requests).toBe(liveOnly);
      expect(hb.latencyMinutes).toBe(liveOnly);
      expect(hb.missedFollowUps).toBe(liveOnly);
      expect(hb.duplicateOutputs).toBe(liveOnly);
      expect(hb.outboundSends).toBe(liveOnly);
      expect(hb.verdict).toBe(liveOnly);
      expect(hb.costUsd).toBe("unknown");
    }
  });

  it("reports unknown cost without pricing and exact cost + Markdown/JSON files when pricing is supplied", async () => {
    const mdWithoutPricing = formatWatchBaselineMarkdown(report);
    expect(mdWithoutPricing).toContain('spendKind: "simulated"');
    expect(mdWithoutPricing).toContain("| unknown |");
    expect(mdWithoutPricing).toContain("Fixture Timeline: `quiet`");
    expect(mdWithoutPricing).toContain("Fixture Timeline: `busy`");

    const pricing: PricingConfig = {
      model: "synthetic-test-model",
      source: "synthetic-rate-card",
      date: "2026-12-16",
      inputPerMTok: 2.0,
      cachedInputPerMTok: 0.5,
      outputPerMTok: 8.0,
    };

    // 1 turn = (1200 * 2.0 + 600 * 0.5 + 250 * 8.0) / 1_000_000 = (2400 + 300 + 2000) / 1_000_000 = 0.0047 USD
    expect(
      computeCost(
        {
          input: SIMULATED_TURN_USAGE.inputTokens,
          cached: SIMULATED_TURN_USAGE.cachedInputTokens,
          output: SIMULATED_TURN_USAGE.outputTokens,
        },
        pricing,
      ),
    ).toEqual({ costUsd: 0.0047, costDisplay: "$0.004700" });

    const pricedReport = await runWatchBaseline({
      db,
      scenarios: ["quiet"],
      modes: ["heartbeat", "webhook"],
      heartbeatMinutes: 30,
      pricing,
    });
    const pricedWebhook = pricedReport.results.find((r) => r.mode === "webhook")!;
    const pricedHeartbeat = pricedReport.results.find((r) => r.mode === "heartbeat")!;
    expect(pricedWebhook.costUsd).toBe(0.0047);
    expect(pricedWebhook.costDisplay).toBe("$0.004700");
    // 104 hours at 30-min heartbeat = 208 ticks -> 208 * 0.0047 = 0.9776 USD
    expect(pricedHeartbeat.modelRuns).toBe(208);
    expect(pricedHeartbeat.costUsd).toBe(0.9776);
    expect(pricedHeartbeat.costDisplay).toBe("$0.977600");

    const dir = await mkdtemp(join(tmpdir(), "dayline-baseline-out-"));
    try {
      const outFile = join(dir, "baseline-report.md");
      const parsed: ParsedCliArgs = parseWatchBaselineArgs([
        "--scenario",
        "quiet,busy",
        "--mode",
        "heartbeat,interval,webhook",
        "--heartbeat-minutes",
        "60",
        "--pricing-json",
        "rates.json",
        "--out",
        outFile,
      ]);
      expect(parsed).toEqual({
        scenarios: ["quiet", "busy"],
        modes: ["heartbeat", "interval", "webhook"],
        heartbeatMinutes: 60,
        pricingPath: "rates.json",
        outPath: outFile,
      });

      const { markdownPath, jsonPath } = await writeWatchBaselineOutput(pricedReport, outFile);
      const writtenMd = await readFile(markdownPath, "utf8");
      const writtenJson = JSON.parse(await readFile(jsonPath, "utf8")) as WatchBaselineReport;
      expect(writtenMd).toContain("synthetic-test-model");
      expect(writtenMd).toContain("synthetic-rate-card");
      expect(writtenMd).toContain("2026-12-16");
      expect(writtenMd).toContain("$0.004700");
      expect(writtenJson.spendKind).toBe("simulated");
      expect(writtenJson.pricing).toEqual(pricing);

      // Guard against mixing simulated and observed rows in one table.
      expect(() =>
        formatWatchBaselineMarkdown({
          ...pricedReport,
          sections: [
            {
              spendKind: "simulated",
              results: [{ ...pricedWebhook, spendKind: "observed" }],
            },
          ],
        }),
      ).toThrow(/Cannot mix/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("computes observed per-turn x simulated count from recorder JSONL logs, counts null usage, and keeps simulated output unchanged when omitted", async () => {
    // Without observed flags, report has no observed section or observed text.
    expect(report.observed).toBeUndefined();
    expect(report.sections.map((s) => s.spendKind)).toEqual(["simulated"]);
    const simOnlyMd = formatWatchBaselineMarkdown(report);
    expect(simOnlyMd).not.toContain('spendKind: "observed"');
    expect(simOnlyMd).not.toContain("observed per turn x simulated count");

    const dir = await mkdtemp(join(tmpdir(), "dayline-observed-jsonl-"));
    try {
      const hbLogPath = join(dir, "heartbeat.jsonl");
      const wakeLogPath = join(dir, "wake.jsonl");

      // Heartbeat phase: 2 turns across 4 requests (1 GET /v1/models with null usage).
      // Total tokens = 4000 in / 2000 cached / 600 out -> per-turn = 2000 / 1000 / 300.
      const hbLines = [
        JSON.stringify({ ts: "2026-12-16T10:00:00.000Z", method: "GET", path: "/v1/models", model: null, status: 200, durationMs: 12, stream: false, usage: null }),
        JSON.stringify({ ts: "2026-12-16T10:00:01.000Z", method: "POST", path: "/v1/responses", model: "synthetic-model", status: 200, durationMs: 420, stream: true, usage: { inputTokens: 1500, cachedInputTokens: 800, outputTokens: 200 } }),
        JSON.stringify({ ts: "2026-12-16T10:00:02.000Z", method: "POST", path: "/v1/responses", model: "synthetic-model", status: 200, durationMs: 380, stream: true, usage: { inputTokens: 500, cachedInputTokens: 200, outputTokens: 100 } }),
        JSON.stringify({ ts: "2026-12-16T11:00:01.000Z", method: "POST", path: "/v1/responses", model: "synthetic-model", status: 200, durationMs: 510, stream: true, usage: { inputTokens: 2000, cachedInputTokens: 1000, outputTokens: 300 } }),
      ];
      await writeFile(hbLogPath, hbLines.join("\n") + "\n", "utf8");

      // Wake phase: 3 turns across 6 requests (2 with null usage).
      // Total tokens = 2700 in / 1200 cached / 450 out -> per-turn = 900 / 400 / 150.
      const wakeLines = [
        JSON.stringify({ ts: "2026-12-16T12:00:00.000Z", method: "POST", path: "/v1/chat/completions", model: "synthetic-model", status: 200, durationMs: 310, stream: true, usage: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 180 } }),
        JSON.stringify({ ts: "2026-12-16T12:00:01.000Z", method: "POST", path: "/v1/chat/completions", model: "synthetic-model", status: 500, durationMs: 90, stream: false, usage: null }),
        JSON.stringify({ ts: "2026-12-16T12:05:00.000Z", method: "POST", path: "/v1/chat/completions", model: "synthetic-model", status: 200, durationMs: 290, stream: false, usage: { inputTokens: 800, cachedInputTokens: 300, outputTokens: 120 } }),
        JSON.stringify({ ts: "2026-12-16T12:10:00.000Z", method: "GET", path: "/v1/models", model: null, status: 200, durationMs: 8, stream: false, usage: null }),
        JSON.stringify({ ts: "2026-12-16T12:10:01.000Z", method: "POST", path: "/v1/chat/completions", model: "synthetic-model", status: 200, durationMs: 260, stream: true, usage: { inputTokens: 500, cachedInputTokens: 250, outputTokens: 90 } }),
        JSON.stringify({ ts: "2026-12-16T12:10:02.000Z", method: "POST", path: "/v1/chat/completions", model: "synthetic-model", status: 200, durationMs: 210, stream: true, usage: { inputTokens: 400, cachedInputTokens: 150, outputTokens: 60 } }),
      ];
      await writeFile(wakeLogPath, wakeLines.join("\n") + "\n", "utf8");

      const parsedCli = parseWatchBaselineArgs([
        "--scenario",
        "quiet,busy",
        "--mode",
        "heartbeat,webhook",
        "--observed-heartbeat",
        hbLogPath,
        "--heartbeat-turns",
        "2",
        "--observed-wake",
        wakeLogPath,
        "--wake-turns",
        "3",
        "--observed-note",
        "synthetic-model, 2026-12-16, Talon 5.40.1",
      ]);
      expect(parsedCli.heartbeatTurns).toBe(2);
      expect(parsedCli.wakeTurns).toBe(3);
      expect(parsedCli.observedNote).toBe("synthetic-model, 2026-12-16, Talon 5.40.1");
      expect(() => parseWatchBaselineArgs(["--observed-heartbeat", hbLogPath])).toThrow(/must be provided together/);

      const hbPhaseInput: ObservedPhaseInput = { entries: await readRecorderJsonl(hbLogPath), turns: 2 };
      const wakePhaseInput: ObservedPhaseInput = { entries: await readRecorderJsonl(wakeLogPath), turns: 3 };
      const hbSummary: ObservedPhaseSummary = summarizeObservedPhase("heartbeat", hbPhaseInput);
      expect(hbSummary).toEqual({
        phase: "heartbeat",
        turns: 2,
        modelRequests: 4,
        nullUsageRequests: 1,
        totalTokens: { input: 4000, cached: 2000, output: 600 },
        perTurnTokens: { input: 2000, cached: 1000, output: 300 },
      });

      const observedInput: ObservedBaselineInput = {
        heartbeat: hbPhaseInput,
        wake: wakePhaseInput,
        note: "synthetic-model, 2026-12-16, Talon 5.40.1",
      };

      // Unpriced observed run -> cost is "unknown"
      const unpricedObs = await runWatchBaseline({
        db,
        scenarios: ["quiet"],
        modes: ["heartbeat", "webhook"],
        observed: observedInput,
      });
      expect(unpricedObs.observed?.results.every((r) => r.costDisplay === "unknown")).toBe(true);

      // Priced observed run across quiet + busy x heartbeat + webhook
      const pricing: PricingConfig = {
        model: "synthetic-model",
        source: "synthetic-pricing",
        date: "2026-12-16",
        inputPerMTok: 2.0,
        cachedInputPerMTok: 0.5,
        outputPerMTok: 8.0,
      };
      const pricedObs = await runWatchBaseline({
        db,
        scenarios: ["quiet", "busy"],
        modes: ["heartbeat", "webhook"],
        pricing,
        observed: observedInput,
      });

      expect(pricedObs.sections.map((s) => s.spendKind)).toEqual(["simulated", "observed"]);
      const obsBlock: ObservedBaselineSummary = pricedObs.observed!;
      expect(obsBlock.method).toBe("observed per turn x simulated count");
      expect(obsBlock.heartbeat?.nullUsageRequests).toBe(1);
      expect(obsBlock.wake?.nullUsageRequests).toBe(2);

      // Heartbeat per-turn (2000 / 1000 / 300) x 104 ticks = 208000 / 104000 / 31200
      // Cost per heartbeat turn = (2000*2 + 1000*0.5 + 300*8)/1e6 = (4000 + 500 + 2400)/1e6 = 0.0069 -> x 104 = 0.7176 USD
      const obsQuietHb = obsBlock.results.find((r) => r.scenario === "quiet" && r.mode === "heartbeat")!;
      expect(obsQuietHb.spendKind).toBe("observed");
      expect(obsQuietHb.tokens).toEqual({ input: 208000, cached: 104000, output: 31200 });
      expect(obsQuietHb.costUsd).toBe(0.7176);

      // Wake per-turn (900 / 400 / 150):
      // Cost per wake turn = (900*2 + 400*0.5 + 150*8)/1e6 = (1800 + 200 + 1200)/1e6 = 0.0032 USD
      // Quiet webhook = 1 run -> 900 / 400 / 150, $0.003200
      const obsQuietWh = obsBlock.results.find((r) => r.scenario === "quiet" && r.mode === "webhook")!;
      expect(obsQuietWh.tokens).toEqual({ input: 900, cached: 400, output: 150 });
      expect(obsQuietWh.costUsd).toBe(0.0032);

      // Busy webhook = 4 runs -> 3600 / 1600 / 600, 4 * 0.0032 = $0.012800
      const obsBusyWh = obsBlock.results.find((r) => r.scenario === "busy" && r.mode === "webhook")!;
      expect(obsBusyWh.tokens).toEqual({ input: 3600, cached: 1600, output: 600 });
      expect(obsBusyWh.costUsd).toBe(0.0128);

      // Simulated section in the same report retains SIMULATED_TURN_USAGE untouched.
      const simBusyWh = pricedObs.sections[0]!.results.find((r) => r.scenario === "busy" && r.mode === "webhook")!;
      expect(simBusyWh.spendKind).toBe("simulated");
      expect(simBusyWh.tokens).toEqual({
        input: 4 * SIMULATED_TURN_USAGE.inputTokens,
        cached: 4 * SIMULATED_TURN_USAGE.cachedInputTokens,
        output: 4 * SIMULATED_TURN_USAGE.outputTokens,
      });

      const obsMd = formatWatchBaselineMarkdown(pricedObs);
      expect(obsMd).toContain('## Results (`spendKind: "simulated"`)');
      expect(obsMd).toContain('## Results (`spendKind: "observed"`)');
      expect(obsMd).toContain("observed per turn x simulated count");
      expect(obsMd).toContain("synthetic-model, 2026-12-16, Talon 5.40.1");
      expect(obsMd).toContain("1 with null usage");
      expect(obsMd).toContain("2 with null usage");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
