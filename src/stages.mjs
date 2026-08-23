/**
 * Deterministic pipeline stages. The design rule: agents do language and
 * judgment; plain code does math, dedupe, and bookkeeping. Everything in
 * this file is pure code with no LLM involvement, which is exactly why it
 * is unit-testable. The agent steps live in pipeline.mjs.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";

// ---------------------------------------------------------------------------
// Dedupe in the source language. Cross-posted reviews (same review on a cafe
// and a blog) are near-identical in Korean; after translation two LLM calls
// will phrase them differently and the signal is gone.
export function shingles(text, size = 8) {
  const clean = text.replace(/\s+/g, "");
  const set = new Set();
  for (let i = 0; i <= clean.length - size; i++) set.add(clean.slice(i, i + size));
  return set;
}

export function jaccard(a, b) {
  let intersection = 0;
  for (const s of a) if (b.has(s)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

export function dedupe(reviews, threshold = 0.6) {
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
// Deterministic alias match. Korean clinics have many romanizations and
// abbreviations, and most normalization should be a lookup, not a model
// call. The agent is only consulted for names the registry can't solve.
export function aliasMatch(name, registry) {
  const needle = name.toLowerCase().replace(/\s+/g, "");
  for (const clinic of registry) {
    if (clinic.aliases.some((a) => needle.includes(a.toLowerCase().replace(/\s+/g, "")))) return clinic.id;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Idempotent publish. The key is a hash of source URL + raw text, so
// re-running the pipeline (or re-crawling the same page) updates in place
// instead of duplicating. Trust badges are NOT assigned here: verification is
// approval-gated and out of scope for the autonomous path on purpose.
export function publish(records, outPath) {
  const existing = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : {};
  let inserted = 0, unchanged = 0;
  for (const record of records) {
    if (existing[record.review_id]) unchanged++;
    else { existing[record.review_id] = record; inserted++; }
  }
  writeFileSync(outPath, JSON.stringify(existing, null, 2));
  return { inserted, unchanged, total: Object.keys(existing).length };
}
