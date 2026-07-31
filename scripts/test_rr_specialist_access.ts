// Test-first for rr_specialist_access.ts (GH #4: one shared VPS+SSH key currently gives the
// dispatcher reach into every expert-* specialist container, undermining the round-robin's
// own independence premise -- see rockinRobinOrchestrator.ts's comments and
// remote_instance_bootstrap.py's build_provision_argv docstring, both already stating that a
// participant must not be able to reach another's content or controls). This module is the
// per-container credential resolution the dispatch scripts need to actually enforce that.
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { resolveSpecialistKey, envVarNameFor } from "./rr_specialist_access.ts";

test("envVarNameFor derives a deterministic, distinct env var name per container", () => {
  assert.equal(envVarNameFor("expert-landlock"), "AKCM_SSH_KEY__EXPERT_LANDLOCK");
  assert.equal(envVarNameFor("expert-seccomp-bpf"), "AKCM_SSH_KEY__EXPERT_SECCOMP_BPF");
  assert.equal(envVarNameFor("rr-accept-ssm-mapper"), "AKCM_SSH_KEY__RR_ACCEPT_SSM_MAPPER");
});

test("envVarNameFor is injective across the real container set -- no two containers collide", () => {
  const containers = [
    "expert-landlock", "expert-seccomp-bpf", "expert-cgroups",
    "expert-capabilities", "expert-lsm", "expert-kernel-lockdown", "rr-accept-ssm-mapper",
  ];
  const names = containers.map(envVarNameFor);
  assert.equal(new Set(names).size, names.length);
});

test("resolveSpecialistKey returns the per-container key when its env var is set", () => {
  const env = { AKCM_SSH_KEY__EXPERT_LANDLOCK: "/keys/landlock.pem" };
  assert.equal(resolveSpecialistKey("expert-landlock", env), "/keys/landlock.pem");
});

test("resolveSpecialistKey refuses a shared fallback -- no cross-container default", () => {
  // The whole point of GH #4: a key configured for one container must never silently cover
  // another. There is no "AKCM_SSH_KEY" catch-all read here, unlike the pre-fix scripts.
  const env = { AKCM_SSH_KEY: "/keys/shared.pem" };
  assert.throws(() => resolveSpecialistKey("expert-landlock", env), /AKCM_SSH_KEY__EXPERT_LANDLOCK/);
});

test("resolveSpecialistKey throws a clear, per-container error when unconfigured", () => {
  assert.throws(
    () => resolveSpecialistKey("expert-cgroups", {}),
    /AKCM_SSH_KEY__EXPERT_CGROUPS must be set.*expert-cgroups/s,
  );
});

test("resolveSpecialistKey never reads a different container's env var", () => {
  const env = { AKCM_SSH_KEY__EXPERT_LANDLOCK: "/keys/landlock.pem" };
  assert.throws(() => resolveSpecialistKey("expert-cgroups", env), /AKCM_SSH_KEY__EXPERT_CGROUPS/);
});
