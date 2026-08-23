/**
 * Tests for the deterministic stages. The agent steps are deliberately not
 * tested here: they do language and judgment, and their correctness is
 * enforced at runtime by schema validation. These tests cover the code that
 * does math and bookkeeping, where "correct" has a fixed answer.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shingles, jaccard, dedupe, aliasMatch, publish } from "../src/stages.mjs";

const REGISTRY = [
  { id: "clinic_id_hospital", name: "ID Hospital", aliases: ["아이디병원", "ID성형외과", "아이디성형외과", "id hospital"] },
  { id: "clinic_banobagi", name: "Banobagi Plastic Surgery", aliases: ["바노바기", "바노바기 성형외과", "banobagi"] },
];

test("shingles: whitespace is stripped before shingling", () => {
  const a = shingles("아이디 병원에서 코 재수술 받았어요");
  const b = shingles("아이디병원에서코재수술받았어요");
  assert.deepEqual([...a].sort(), [...b].sort());
});

test("jaccard: identical sets score 1, disjoint sets score 0", () => {
  const a = new Set(["x", "y", "z"]);
  assert.equal(jaccard(a, new Set(["x", "y", "z"])), 1);
  assert.equal(jaccard(a, new Set(["p", "q"])), 0);
});

test("dedupe: a cross-posted near-copy is dropped, a distinct review is kept", () => {
  const base = "아이디병원에서 코 재수술 받았어요. 김민수 원장님이 상담부터 수술까지 직접 해주셨고 6개월 지난 지금 너무 만족합니다. 가격은 450만원이었어요.";
  const crossPost = base.slice(0, -2) + "요."; // repost with a trailing edit
  const other = "바노바기에서 눈매교정 했어요. 상담은 친절했는데 대기가 좀 길었습니다. 가격은 200만원대였고 결과는 보통입니다.";
  const { kept, dropped } = dedupe([
    { url: "https://a/1", text: base },
    { url: "https://b/2", text: crossPost },
    { url: "https://c/3", text: other },
  ]);
  assert.equal(kept.length, 2);
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].url, "https://b/2");
  assert.equal(dropped[0].duplicate_of, "https://a/1");
});

test("dedupe: threshold controls what counts as a duplicate", () => {
  const a = { url: "https://a/1", text: "가나다라마바사아자차카타파하 거너더러머버서어저처커터퍼허" };
  const b = { url: "https://b/2", text: "가나다라마바사아자차카타파하 완전히 다른 후기입니다 별로예요" };
  const strict = dedupe([a, b], 0.99);
  assert.equal(strict.kept.length, 2);
  const loose = dedupe([a, b], 0.1);
  assert.equal(loose.kept.length, 1);
});

test("aliasMatch: resolves Korean aliases and romanizations, rejects unknowns", () => {
  assert.equal(aliasMatch("아이디병원", REGISTRY), "clinic_id_hospital");
  assert.equal(aliasMatch("ID Hospital Gangnam", REGISTRY), "clinic_id_hospital");
  assert.equal(aliasMatch("바노바기 성형외과", REGISTRY), "clinic_banobagi");
  assert.equal(aliasMatch("모름병원", REGISTRY), null);
});

test("publish: re-running the same records updates in place instead of duplicating", () => {
  const dir = mkdtempSync(join(tmpdir(), "pipeline-publish-"));
  const out = join(dir, "reviews.json");
  const records = [
    { review_id: "r1", clinic_id: "clinic_id_hospital", sentiment: "positive" },
    { review_id: "r2", clinic_id: null, sentiment: "mixed" },
  ];
  const first = publish(records, out);
  assert.deepEqual(first, { inserted: 2, unchanged: 0, total: 2 });
  const second = publish(records, out);
  assert.deepEqual(second, { inserted: 0, unchanged: 2, total: 2 });
  const third = publish([...records, { review_id: "r3", clinic_id: null, sentiment: "negative" }], out);
  assert.deepEqual(third, { inserted: 1, unchanged: 2, total: 3 });
});
