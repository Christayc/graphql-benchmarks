#!/usr/bin/env node

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const servers = [
  "apollo",
  "caliban",
  "netflixdgs",
  "gqlgen",
  "tailcall",
  "async_graphql",
  "hasura",
  "graphql_jit",
];

const formattedServerNames = {
  tailcall: "Tailcall",
  gqlgen: "Gqlgen",
  apollo: "Apollo GraphQL",
  netflixdgs: "Netflix DGS",
  caliban: "Caliban",
  async_graphql: "async-graphql",
  hasura: "Hasura",
  graphql_jit: "GraphQL JIT",
};

const fileServiceNames = {
  apollo: "apollo_server",
  netflixdgs: "netflix_dgs",
};

const queryLabels = {
  1: "{ posts { id userId title user { id name email }}}",
  2: "{ posts { title }}",
  3: "{ greet }",
};

function usage() {
  console.error([
    "Usage:",
    "  node analyze.js <24 wrk result files>",
    "  node analyze.js --all",
    "",
    "Options:",
    "  --all           Process all bench1, bench2 and bench3 result files.",
    "  --keep-results  Do not delete input result files after processing.",
  ].join("\n"));
}

function metricFromFile(file, metric) {
  const content = fs.readFileSync(file, "utf8");
  const line = content
    .split(/\r?\n/)
    .find((candidate) => candidate.includes(metric));

  if (!line) {
    throw new Error(`Metric "${metric}" not found in ${file}`);
  }

  const value = Number.parseFloat(line.trim().split(/\s+/)[1].replace(/ms$/, ""));

  if (!Number.isFinite(value)) {
    throw new Error(`Metric "${metric}" in ${file} is not numeric: ${line}`);
  }

  return value;
}

function average(values) {
  if (values.length === 0) {
    throw new Error("Cannot average an empty list");
  }

  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function benchNumberFromFiles(resultFiles) {
  const first = path.basename(resultFiles[0] || "");
  const match = /^bench([123])/.exec(first);
  return match ? Number.parseInt(match[1], 10) : 1;
}

function formatNumber(value) {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function writeGnuplotData(file, averages) {
  const lines = ["Server Value"];
  for (const server of servers) {
    lines.push(`${server} ${averages[server]}`);
  }
  fs.writeFileSync(file, lines.join("\n") + "\n");
}

function generateHistogram({ dataFile, outputFile, title, yLabel }) {
  const script = [
    'set term pngcairo size 1280,720 enhanced font "Courier,12"',
    `set output "${outputFile.replace(/\\/g, "\\\\")}"`,
    "set style data histograms",
    "set style histogram cluster gap 1",
    "set style fill solid border -1",
    "set xtics rotate by -45",
    "set boxwidth 0.9",
    `set title "${title}"`,
    `set ylabel "${yLabel}"`,
    `stats "${dataFile.replace(/\\/g, "\\\\")}" using 2 nooutput`,
    "set yrange [0:STATS_max*1.2]",
    "set key outside right top",
    `plot "${dataFile.replace(/\\/g, "\\\\")}" using 2:xtic(1) title "${yLabel}"`,
  ].join("\n");

  const result = spawnSync("gnuplot", { input: script, encoding: "utf8" });
  if (result.error) {
    console.warn(`Skipping ${outputFile}: ${result.error.message}`);
    return;
  }

  if (result.status !== 0) {
    throw new Error(`gnuplot failed for ${outputFile}: ${result.stderr}`);
  }
}

function buildResultsTable(bench, avgReqSecs, avgLatencies) {
  const sortedServers = [...servers].sort((a, b) => avgReqSecs[b] - avgReqSecs[a]);
  const slowestServer = sortedServers[sortedServers.length - 1];
  const slowestReqSecs = avgReqSecs[slowestServer];

  const lines = [];
  if (bench === 1) {
    lines.push("<!-- PERFORMANCE_RESULTS_START -->");
    lines.push("");
    lines.push("| Query | Server | Requests/sec | Latency (ms) | Relative |");
    lines.push("|-------:|--------:|--------------:|--------------:|---------:|");
  }

  lines.push(`| ${bench} | \`${queryLabels[bench]}\` |`);

  for (const server of sortedServers) {
    const relative = slowestReqSecs === 0 ? 0 : avgReqSecs[server] / slowestReqSecs;
    lines.push(
      `|| [${formattedServerNames[server]}] | \`${formatNumber(avgReqSecs[server])}\` | \`${formatNumber(avgLatencies[server])}\` | \`${relative.toFixed(2)}x\` |`,
    );
  }

  if (bench === 3) {
    lines.push("");
    lines.push("<!-- PERFORMANCE_RESULTS_END -->");
  }

  return lines.join("\n");
}

function replaceReadmeResults(finalResults) {
  const readmePath = "README.md";
  const start = "<!-- PERFORMANCE_RESULTS_START -->";
  const end = "<!-- PERFORMANCE_RESULTS_END -->";
  const readme = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, "utf8") : "";

  if (readme.includes(start) && readme.includes(end)) {
    const pattern = new RegExp(`${start}[\\s\\S]*?${end}`);
    fs.writeFileSync(readmePath, readme.replace(pattern, finalResults), "utf8");
    return;
  }

  fs.writeFileSync(readmePath, `${readme.trimEnd()}\n\n${finalResults}\n`, "utf8");
}

function removeFiles(files) {
  for (const file of files) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  }
}

function analyze(resultFiles, { keepResults = false } = {}) {
  if (resultFiles.length !== servers.length * 3) {
    throw new Error(`Expected ${servers.length * 3} result files, received ${resultFiles.length}`);
  }

  const bench = benchNumberFromFiles(resultFiles);
  const avgReqSecs = {};
  const avgLatencies = {};

  for (const [idx, server] of servers.entries()) {
    const startIdx = idx * 3;
    const files = resultFiles.slice(startIdx, startIdx + 3);

    avgReqSecs[server] = average(files.map((file) => metricFromFile(file, "Requests/sec")));
    avgLatencies[server] = average(files.map((file) => metricFromFile(file, "Latency")));
  }

  fs.mkdirSync("assets", { recursive: true });
  const reqSecData = path.join(os.tmpdir(), `reqSec-${bench}.dat`);
  const latencyData = path.join(os.tmpdir(), `latency-${bench}.dat`);
  writeGnuplotData(reqSecData, avgReqSecs);
  writeGnuplotData(latencyData, avgLatencies);

  generateHistogram({
    dataFile: reqSecData,
    outputFile: path.join("assets", `req_sec_histogram${bench}.png`),
    title: "Requests/Sec",
    yLabel: "Req/Sec",
  });
  generateHistogram({
    dataFile: latencyData,
    outputFile: path.join("assets", `latency_histogram${bench}.png`),
    title: "Latency (in ms)",
    yLabel: "Latency",
  });

  const table = buildResultsTable(bench, avgReqSecs, avgLatencies);
  fs.appendFileSync("results.md", `${table}\n`, "utf8");
  console.log(`resultsTable: ${table}`);

  if (bench === 3) {
    const finalResults = fs.readFileSync("results.md", "utf8").trimEnd();
    console.log(finalResults.replace("<!-- PERFORMANCE_RESULTS_START -->", "").replace("<!-- PERFORMANCE_RESULTS_END -->", "").trim());
    replaceReadmeResults(finalResults);
  }

  if (!keepResults) {
    removeFiles(resultFiles);
  }
}

function filesForBench(bench) {
  const files = [];
  for (const server of servers) {
    const fileService = fileServiceNames[server] || server;
    for (let run = 1; run <= 3; run += 1) {
      files.push(`bench${bench}_result${run}_graphql_${fileService}_run.sh.txt`);
    }
  }
  return files;
}

function main(argv) {
  const keepResults = argv.includes("--keep-results");
  const filteredArgs = argv.filter((arg) => arg !== "--keep-results");

  if (filteredArgs.length === 1 && filteredArgs[0] === "--all") {
    fs.rmSync("results.md", { force: true });
    for (const bench of [1, 2, 3]) {
      console.log(`Processing files for bench${bench}:`);
      analyze(filesForBench(bench), { keepResults });
    }
    return;
  }

  if (filteredArgs.length === 0 || filteredArgs.includes("--help")) {
    usage();
    process.exit(filteredArgs.includes("--help") ? 0 : 1);
  }

  analyze(filteredArgs, { keepResults });
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
