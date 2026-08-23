# gbg-review-pipeline

A multi-step agentic review syndication pipeline for Gangnam Beauty Guide. One command ingests raw Korean clinic reviews and publishes normalized, translated, deduplicated English records with full provenance.

## Pipeline

```
ingest (code) -> dedupe in Korean (code) -> translate+extract (AGENT 1, schema-validated)
  -> clinic normalization (AGENT 2, registry-constrained) -> idempotent publish (code)
```

Design rules: agents do language and judgment, plain code does math and bookkeeping. Dedupe runs in the source language before translation (cross-posted reviews are near-identical in Korean; after translation the signal is gone). Every agent output is schema-validated with one corrective retry. The normalization agent cannot invent clinic ids: outputs are checked against the registry, and unknowns become explicit new-clinic proposals. Publishing is idempotent, keyed by a hash of source URL plus raw text, so re-crawls update instead of duplicating. Trust badges are deliberately not assigned here: verification is approval-gated and outside the autonomous path.

## Run

```
OPENROUTER_API_KEY=... node src/pipeline.mjs
```

Sample data in `data/raw_reviews.json` (six Korean reviews including one cross-posted duplicate and one that names no clinic), output in `out/reviews.json`.

Zero dependencies. Node 18+.

## Layout and tests

`src/stages.mjs` holds the deterministic stages (shingle dedupe, alias matching, idempotent publish). Because the design keeps math and bookkeeping out of the agent steps, all of it is unit-testable: `npm test` runs the node:test suite, and CI runs it on every push and PR. `src/pipeline.mjs` holds the agent calls, schema validation, and orchestration.

Origin: this started as a timed take-home assessment and has since been extended (extracted stages, test suite, CI).
