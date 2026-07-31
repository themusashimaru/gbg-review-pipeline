/**
 * Gangnam Beauty Guide — review syndication pipeline.
 *
 * Multi-step agentic workflow: two distinct LLM agent steps with
 * deterministic stages between them. The design rule throughout: agents do
 * language and judgment; plain code does math, dedupe, and bookkeeping.
 *
 *   1. ingest      (code)   load raw Korean reviews with provenance
 *   2. dedupe      (code)   near-duplicate detection IN KOREAN, before
 *                           translation destroys the signal
 *   3. translate   (AGENT)  translate + extract structured fields,
 *                           schema-validated with one retry
 *   4. normalize   (AGENT)  resolve clinic names against a canonical
 *                           registry; deterministic alias match first,
 *                           LLM only for what the alias table can't solve
 *   5. publish     (code)   idempotent upsert keyed by content hash
 *
 * Run: OPENROUTER_API_KEY=... node src/pipeline.mjs
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";

const MODEL = "anthropic/claude-sonnet-5";
const API_KEY = process.env.OPENROUTER_API_KEY;
if (!API_KEY) {
  console.error("OPENROUTER_API_KEY is required");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Canonical clinic registry. In production this is a table; the alias list is
// the point: Korean clinics have many romanizations and abbreviations, and
// most normalization should be a lookup, not a model call.
const CLINICS = [
  { id: "clinic_id_hospital", name: "ID Hospital", aliases: ["아이디병원", "ID성형외과", "아이디성형외과", "id hospital"] },
  { id: "clinic_banobagi", name: "Banobagi Plastic Surgery", aliases: ["바노바기", "바노바기 성형외과", "banobagi"] },
];

// ---------------------------------------------------------------------------
// Stage 2: dedupe in the source language. Cross-posted reviews (same review
// on a cafe and a blog) are near-identical in Korean; after translation two
// LLM calls will phrase them differently and the signal is gone.
function shingles(text, size = 8) {
  const clean = text.replace(/\s+/g, "");
  const set = new Set();
  for (let i = 0; i <= clean.length - size; i++) set.add(clean.slice(i, i + size));
  return set;
}

function jaccard(a, b) {
  let intersection = 0;
  for (const s of a) if (b.has(s)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

function dedupe(reviews, threshold = 0.6) {
  const kept = [];
  const dropped = [];
  for (const review of reviews) {
    const sig = shingles(review.text);
    const dupOf = kept.find((k) => jaccard(sig, shingles(k.text)) >= threshold);
    if (dupOf) dropped.push({ url: review.url, duplicate_of: dupOf.url });
    else kept.push(review);
  }
  return { kept, dropped };
}

// ---------------------------------------------------------------------------
// LLM call with schema validation and one retry. An agent step that can't
// prove its output shape is a bug generator, so every response is checked
// before it moves downstream, and the retry tells the model what it got wrong.
async function agent(system, user) {
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    }),
  });
  if (!res.ok) throw new Error(`LLM call failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.choices[0].message.content;
}

function extractJson(text) {
  const match = text.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (!match) throw new Error("no JSON found in model output");
  return JSON.parse(match[0]);
}

async function agentJson(system, user, validate) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const raw = await agent(system, user);
    try {
      const parsed = extractJson(raw);
      const problem = validate(parsed);
      if (problem) throw new Error(problem);
      return parsed;
    } catch (err) {
      if (attempt === 2) throw err;
      user += `\n\nYour previous output was invalid: ${err.message}. Return ONLY corrected JSON.`;
    }
  }
}

// ---------------------------------------------------------------------------
// Stage 3 (AGENT 1): translate + extract. One review per call so a single
// bad output fails alone instead of poisoning a batch.
const TRANSLATE_SYSTEM = `You process Korean cosmetic-surgery reviews for an English-language platform.
Return ONLY a JSON object:
{
  "translation": "faithful English translation, no embellishment",
  "clinic_mentioned": "clinic name exactly as written in the source, in its original script, or null if the review names no clinic",
  "surgeon_mentioned": "name or null",
  "procedure": "short English procedure name",
  "price_krw": number or null,
  "sentiment": "positive" | "mixed" | "negative",
  "red_flags": ["only concerns the REVIEWER expressed: upselling, pressure, long waits. Empty array if none."]
}
Do not invent facts not present in the review.`;

function validateExtraction(x) {
  if (typeof x.translation !== "string" || x.translation.length < 10) return "translation missing";
  if (typeof x.clinic_mentioned !== "string" && x.clinic_mentioned !== null) return "clinic_mentioned must be string or null";
  if (!["positive", "mixed", "negative"].includes(x.sentiment)) return "bad sentiment value";
  if (!Array.isArray(x.red_flags)) return "red_flags must be an array";
  if (x.price_krw !== null && typeof x.price_krw !== "number") return "price_krw must be number or null";
  return null;
}

// ---------------------------------------------------------------------------
// Stage 4 (AGENT 2): clinic normalization. Deterministic alias match first;
// the agent is only consulted for names the registry can't resolve, and it
// must either pick an existing clinic id or explicitly propose a new entry.
// It cannot invent ids: output is checked against the registry.
function aliasMatch(name) {
  const needle = name.toLowerCase().replace(/\s+/g, "");
  for (const clinic of CLINICS) {
    if (clinic.aliases.some((a) => needle.includes(a.toLowerCase().replace(/\s+/g, "")))) return clinic.id;
  }
  return null;
}

const NORMALIZE_SYSTEM = `You resolve Korean clinic name mentions to a canonical registry.
Given a mention and the registry, return ONLY JSON:
{"match": "<registry id>" } if the mention refers to a registered clinic (romanization, abbreviation, or partial name),
or {"match": null, "proposed_name": "English name for a NEW registry entry"} if it is genuinely a different clinic.
Never guess between two plausible clinics: if ambiguous, return {"match": null, "proposed_name": "..."}.`;

async function normalizeClinic(mention) {
  const direct = aliasMatch(mention);
  if (direct) return { clinic_id: direct, method: "alias_table" };
  const result = await agentJson(
    NORMALIZE_SYSTEM,
    `Mention: ${JSON.stringify(mention)}\nRegistry: ${JSON.stringify(CLINICS.map(({ id, name, aliases }) => ({ id, name, aliases })))}`,
    (x) => {
      if (x.match !== null && !CLINICS.some((c) => c.id === x.match)) return `unknown registry id ${x.match}`;
      if (x.match === null && typeof x.proposed_name !== "string") return "proposed_name required when match is null";
      return null;
    }
  );
  if (result.match) return { clinic_id: result.match, method: "agent" };
  return { clinic_id: null, proposed_name: result.proposed_name, method: "agent_new_clinic" };
}

// ---------------------------------------------------------------------------
// Stage 5: idempotent publish. The key is a hash of source URL + raw text, so
// re-running the pipeline (or re-crawling the same page) updates in place
// instead of duplicating. Trust badges are NOT assigned here: verification is
// approval-gated and out of scope for the autonomous path on purpose.
function publish(records, outPath) {
  const existing = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : {};
  let inserted = 0, unchanged = 0;
  for (const record of records) {
    if (existing[record.review_id]) unchanged++;
    else { existing[record.review_id] = record; inserted++; }
  }
  writeFileSync(outPath, JSON.stringify(existing, null, 2));
  return { inserted, unchanged, total: Object.keys(existing).length };
}

// ---------------------------------------------------------------------------
async function main() {
  const raw = JSON.parse(readFileSync(new URL("../data/raw_reviews.json", import.meta.url), "utf8"));
  console.log(`ingest: ${raw.length} raw reviews`);

  const { kept, dropped } = dedupe(raw);
  console.log(`dedupe (korean, pre-translation): kept ${kept.length}, dropped ${dropped.length}`);
  for (const d of dropped) console.log(`  duplicate: ${d.url} ~= ${d.duplicate_of}`);

  const records = [];
  const failed = [];
  for (const review of kept) {
    // One bad review must fail alone, never take the batch down with it.
    let extraction;
    try {
      extraction = await agentJson(TRANSLATE_SYSTEM, review.text, validateExtraction);
    } catch (err) {
      failed.push({ url: review.url, error: err.message });
      console.log(`failed (isolated): ${review.url} -> ${err.message}`);
      continue;
    }
    const clinic = extraction.clinic_mentioned === null
      ? { clinic_id: null, method: "needs_review_no_clinic_named" }
      : await normalizeClinic(extraction.clinic_mentioned);
    const review_id = createHash("sha256").update(review.url + review.text).digest("hex").slice(0, 16);
    records.push({
      review_id,
      clinic_id: clinic.clinic_id,
      clinic_resolution: clinic.method,
      ...(clinic.proposed_name ? { proposed_clinic: clinic.proposed_name } : {}),
      procedure: extraction.procedure,
      surgeon: extraction.surgeon_mentioned,
      sentiment: extraction.sentiment,
      price_krw: extraction.price_krw,
      red_flags: extraction.red_flags,
      translation: extraction.translation,
      provenance: { source: review.source, url: review.url, crawled_at: review.crawled_at, model: MODEL },
    });
    console.log(`processed: ${review.url} -> ${clinic.clinic_id ?? "NEW:" + clinic.proposed_name} [${clinic.method}]`);
  }

  mkdirSync(new URL("../out/", import.meta.url), { recursive: true });
  const outPath = new URL("../out/reviews.json", import.meta.url).pathname;
  const stats = publish(records, outPath);
  console.log(`publish: ${stats.inserted} inserted, ${stats.unchanged} unchanged, ${stats.total} total -> out/reviews.json`);
  if (failed.length) console.log(`failed reviews (retryable, batch unaffected): ${failed.length}`);
}

main().catch((err) => { console.error(err); process.exit(1); });
