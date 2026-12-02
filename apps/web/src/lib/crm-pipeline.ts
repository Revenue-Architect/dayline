/**
 * The CRM pipeline as an OpenUI program over Query("crm_pipeline") (M9, ADR-041/042): shown live on the
 * Deals tab and saved as a dashboard on request. Money is never summed across currencies: one open total per
 * currency, and the stage bar is sized by amount only when there is one currency.
 *
 * Drawn with the identity kit (spec 2026-12-01 §4.4, "CRM, Deals"): a StatStrip led by the open value in the first
 * currency, then its weighted value at the fixed stage odds and deals won with the win rate over 90 days (§3.1) (any other currency in a row of its own under it), the open deals by stage as a StageBar in ink
 * strengths, a chart only when there is more than one currency, and an Attention list of what closes in the next
 * 30 days, each row opening its deal.
 */
export const PIPELINE_PROGRAM = `root = Stack(@Sum(data.stages.count) + data.winRate.won + data.winRate.lost > 0 ? (@Count(data.openTotals) > 1 ? [strip, others, stageCard, chartCard, closingCard] : [strip, stageCard, closingCard]) : [empty])
empty = TextContent("No open deals. Add one with New deal, or ask your agent to find leads.", "small")
data = Query("crm_pipeline", {}, {stages: [], series: [], openTotals: [], weightedTotals: [], winRate: {won: 0, lost: 0, percent: null}, periodDays: 90, wonThisMonth: {count: 0, totals: []}, closingSoon: []})
lead = @First(data.openTotals)
valueStat = Stat("Open value", lead.amount, @Count(data.openTotals) > 1 ? "In " + lead.currency + "; other currencies below" : "Across open deals", "neutral", lead.currency)
openStat = Stat("Open deals", @Sum(data.stages.count), "In the pipeline now")
weighted = @First(data.weightedTotals)
weightedStat = Stat("Weighted", weighted.amount, "At fixed stage odds", "neutral", weighted.currency)
wonStat = Stat("Won in " + data.periodDays + " days", data.winRate.won, data.winRate.percent == null ? "Nothing closed yet" : "Win rate " + data.winRate.percent + "%", data.winRate.won > 0 ? "ok" : "neutral")
stepStat = Stat("No next step", data.noNextStepCount, data.noNextStepCount > 0 ? "Open deals with nothing planned" : @Sum(data.stages.count) > 0 ? "Every open deal has one" : "No open deals", data.noNextStepCount > 0 ? "warn" : @Sum(data.stages.count) > 0 ? "ok" : "neutral")
withValue = data.noNextStepCount == null ? StatStrip(valueStat, [weightedStat, wonStat]) : StatStrip(valueStat, [weightedStat, wonStat, stepStat])
noValue = data.noNextStepCount == null ? StatStrip(openStat, [wonStat]) : StatStrip(openStat, [wonStat, stepStat])
strip = @Count(data.openTotals) > 0 ? withValue : noValue
others = Stats(@Each(@Filter(data.openTotals, "currency", "!=", lead.currency), "t", Stat("Open value", t.amount, "", "info", t.currency)))
stageCard = Card([CardHeader("Open deals by stage"), StageBar(@Each(data.stages, "s", Stage(s.stage == "lead" ? "Lead" : s.stage == "qualified" ? "Qualified" : s.stage == "proposal" ? "Proposal" : "Negotiation", s.count, @Count(data.openTotals) == 1 ? @First(s.totals).amount : "", @Count(data.openTotals) == 1 ? @First(s.totals).currency : "")))])
chartCard = Card([CardHeader("Open value by stage", "One series per currency"), chart])
chart = BarChart(data.stages.stage, @Each(data.series, "s", Series(s.currency, s.values)), "grouped", "Stage", "Open value", 220)
closingCard = Card([CardHeader("Closing in the next 30 days"), closing])
closing = Attention(@Each(data.closingSoon, "d", AttentionItem(d.title, d.companyName == null ? "Closes " + d.expectedClose : d.companyName + " · closes " + d.expectedClose, d.amount, "info", d.ref, d.currency)), "Nothing expected to close in the next 30 days.")`;
