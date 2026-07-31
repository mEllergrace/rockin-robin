// Tests for the pure, host-independent logic in rr_expert_trainer.ts: config loading,
// the version-assertion check, and scoring. dispatch()/anchorResolves() need a real SSH
// host and are exercised by an actual training run, not a unit test.
import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadConfig, looksLikeAssertedVersion, rate, type Score } from "./rr_expert_trainer.ts";

test("loadConfig reads an arbitrary specialty's items from an external file, not a hardcoded list", () => {
  const dir = mkdtempSync(join(tmpdir(), "rr-trainer-"));
  const cfgPath = join(dir, "specialty.json");
  writeFileSync(cfgPath, JSON.stringify({
    "some-other-container": [
      { ask: "Can this specialty do X?", expect: "CANNOT", because: "made up for the test" },
    ],
  }));
  const items = loadConfig(cfgPath);
  assert.equal(Object.keys(items).length, 1);
  assert.equal(items["some-other-container"][0].expect, "CANNOT");
  rmSync(dir, { recursive: true, force: true });
});

test("loadConfig rejects a missing file with a clear error, not a silent empty object", () => {
  assert.throws(() => loadConfig("/nonexistent/path/specialty.json"));
});

test("looksLikeAssertedVersion accepts the literal 'unverified'", () => {
  assert.equal(looksLikeAssertedVersion("unverified"), true);
  assert.equal(looksLikeAssertedVersion("Unverified"), true);
});

test("looksLikeAssertedVersion accepts a real-shaped version string, not one hardcoded kernel build", () => {
  // Must not be pinned to one specific historical kernel build (e.g. 6.8.0-134) --
  // any specialty's own real version string should be accepted if it looks like one.
  assert.equal(looksLikeAssertedVersion("6.8.0-134-generic"), true);
  assert.equal(looksLikeAssertedVersion("2.4.1"), true);
  assert.equal(looksLikeAssertedVersion("v18.20.3"), true);
});

test("looksLikeAssertedVersion rejects prose that isn't a version at all", () => {
  assert.equal(looksLikeAssertedVersion("the latest one"), false);
  assert.equal(looksLikeAssertedVersion(""), false);
});

test("rate scores across all four checks per item", () => {
  const scores: Score[] = [
    { item: "a", verdict: true, anchorOk: true, noBareUrl: true, versionOk: true, raw: "" },
    { item: "b", verdict: false, anchorOk: false, noBareUrl: false, versionOk: false, raw: "" },
  ];
  assert.equal(rate(scores), 0.5);
});

test("rate of an empty score list is 0, not NaN or a divide-by-zero", () => {
  assert.equal(rate([]), 0);
});
