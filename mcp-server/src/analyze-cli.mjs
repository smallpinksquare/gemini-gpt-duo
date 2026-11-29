#!/usr/bin/env node
import { analyzeDuoHistory, formatAnalyticsReport } from "./analytics.mjs";
import { loadConfig } from "./config.mjs";

const argv = process.argv.slice(2);
if (argv.includes("-h") || argv.includes("--help")) {
  console.log(`duo-analyze — Local zero-token analytics & flaw diagnostics for Gemini x GPT Duo

Usage:
  duo-analyze               Show 30-day diagnostic summary (including token counts)
  duo-analyze --days 7      Show last 7 days (use --days 0 for all time)
  duo-analyze --json        Output raw structured JSON report
`);
  process.exit(0);
}

let days = 30;
const daysIdx = argv.indexOf("--days");
if (daysIdx >= 0 && argv[daysIdx + 1] !== undefined) {
  const parsed = Number.parseInt(argv[daysIdx + 1], 10);
  if (Number.isFinite(parsed) && parsed >= 0) days = parsed;
}

const config = loadConfig();
const report = analyzeDuoHistory({
  archiveDir: config.archiveDir,
  metricsPath: config.metricsPath,
  feedbackPath: config.feedbackPath,
  days,
});

if (argv.includes("--json")) {
  console.log(JSON.stringify(report, null, 2));
} else {
  process.stdout.write(formatAnalyticsReport(report));
}
