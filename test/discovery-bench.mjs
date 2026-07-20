import { readFileSync } from "node:fs";
import { createServer } from "../dist/server.js";

process.env.NIX_MCP_PROFILE = "operator";
process.env.NIX_MCP_ROOTS = process.cwd();
const runtime = createServer(process.cwd());
const discover = runtime.registry.contracts.find((contract) => contract.id === "discover");
if (!discover) throw new Error("discover tool missing");
const qrels = readFileSync(new URL("./discovery-qrels.jsonl", import.meta.url), "utf8").trim().split("\n").map(JSON.parse);
const baseline = JSON.parse(readFileSync(new URL("./discovery-baseline.json", import.meta.url), "utf8"));
let hits = 0;
let reciprocal = 0;
let distractorWins = 0;
let orderedHits = 0;
let orderedQueries = 0;
const rows = [];
for (const qrel of qrels) {
  const result = await discover.handler({ query: qrel.query, limit: 5 }, { signal: new AbortController().signal });
  const ranked = result.structuredContent.matches.map((match) => match.id);
  const workflow = result.structuredContent.workflow.map((step) => step.tool);
  const rank = ranked.findIndex((id) => qrel.expected.includes(id));
  if (rank >= 0) { hits += 1; reciprocal += 1 / (rank + 1); }
  const bestExpected = Math.min(...qrel.expected.map((id) => ranked.indexOf(id)).filter((index) => index >= 0));
  const bestDistractor = Math.min(...qrel.distractors.map((id) => ranked.indexOf(id)).filter((index) => index >= 0));
  const rejected = !Number.isFinite(bestDistractor) || (Number.isFinite(bestExpected) && bestExpected < bestDistractor);
  if (rejected) distractorWins += 1;
  let ordered;
  if (qrel.sequence) {
    orderedQueries += 1;
    ordered = qrel.sequence.every((tool, index) => workflow[index] === tool);
    if (ordered) orderedHits += 1;
  }
  rows.push({ id: qrel.id, rank: rank < 0 ? null : rank + 1, rejected, ...(ordered === undefined ? {} : { ordered }), ranked, workflow });
}
const scores = { queries: qrels.length, recallAt5: hits / qrels.length, mrr: reciprocal / qrels.length, orderedPrefixAccuracy: orderedQueries ? orderedHits / orderedQueries : 1, distractorRejection: distractorWins / qrels.length };
console.log(JSON.stringify({ scores, rows }, null, 2));
if (scores.recallAt5 < 0.95 || scores.mrr < 0.85 || scores.orderedPrefixAccuracy < 0.9 || scores.distractorRejection < 0.95) throw new Error(`Discovery gates failed: ${JSON.stringify(scores)}`);
for (const metric of ["recallAt5", "mrr", "orderedPrefixAccuracy", "distractorRejection"]) {
  if (scores[metric] + 0.02 < baseline[metric]) throw new Error(`Discovery regression in ${metric}: ${scores[metric]} vs baseline ${baseline[metric]}`);
}
