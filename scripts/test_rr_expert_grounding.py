#!/usr/bin/env python3
"""Tests for rr_expert_grounding.py — the experts' pinned-source corpus.

Run: python -m pytest scripts/test_rr_expert_grounding.py
 or: python -m unittest scripts.test_rr_expert_grounding

Transport is injected (`runner=`), matching test_remote_instance_bootstrap.py, so every remote
command is asserted on without touching the real host.
"""
from __future__ import annotations

import unittest

from rr_expert_grounding import (
    AUTHORITY_NAME,
    CACHE_DIR,
    CONSOLIDATED_NAME,
    CONTAINERS,
    CORPUS_ANCHOR,
    CORPUS_MOUNT,
    compose_mount_line,
    consolidate_script,
    docker_sh,
    extract_script,
    inventory,
    main,
    missing_peers,
    mount_script,
    parse_listing,
    plan_corpus,
    render_authority,
)

VPS = "root@1.2.3.4"
KEY = "/home/u/.ssh/k"

# expert-cgroups' real observed state: snapshots, but no AUTHORITY.txt and no CONSOLIDATED.md
CGROUPS_REAL = "PINNED.txt cgroup-v2.html cgroups.7.html"
LSM_REAL = "AUTHORITY.txt CONSOLIDATED.md PINNED.txt lsm-development.html lsm.html"


class FakeCompletedProcess:
    def __init__(self, returncode=0, stdout="", stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class TestParseListing(unittest.TestCase):
    def test_classifies_snapshots_derived_and_markers(self):
        st = parse_listing("expert-lsm", "lsm", LSM_REAL)
        self.assertEqual(st.snapshots, ["lsm-development.html", "lsm.html"])
        self.assertEqual(st.derived, [])
        self.assertTrue(st.has_authority)
        self.assertTrue(st.has_consolidated)

    def test_pinned_txt_is_a_marker_not_a_snapshot(self):
        st = parse_listing("expert-cgroups", "cgroups", CGROUPS_REAL)
        self.assertNotIn("PINNED.txt", st.snapshots)
        self.assertEqual(st.snapshots, ["cgroup-v2.html", "cgroups.7.html"])

    def test_stray_derived_note_is_not_counted_as_a_snapshot(self):
        st = parse_listing("expert-lsm", "lsm", "lsm.html notes-on-hooks.md CONSOLIDATED.md")
        self.assertEqual(st.snapshots, ["lsm.html"])
        self.assertEqual(st.derived, ["notes-on-hooks.md"])

    def test_the_real_cgroups_state_is_reported_incomplete(self):
        """The observed inconsistency must be detectable, not silently tolerated."""
        st = parse_listing("expert-cgroups", "cgroups", CGROUPS_REAL)
        self.assertFalse(st.has_authority)
        self.assertFalse(st.complete)

    def test_empty_cache_is_incomplete(self):
        st = parse_listing("rr-accept-ssm-mapper", "mapper", "")
        self.assertEqual(st.snapshots, [])
        self.assertFalse(st.complete)


class TestAuthority(unittest.TestCase):
    def test_states_precedence_for_own_and_peer_sources(self):
        txt = render_authority("lsm", ["landlock", "seccomp"])
        self.assertIn(CACHE_DIR, txt)
        self.assertIn(CORPUS_MOUNT, txt)
        self.assertIn("landlock, seccomp", txt)

    def test_forbids_falling_back_on_recall_when_a_peer_source_is_absent(self):
        txt = " ".join(render_authority("lsm", ["landlock"]).split())
        self.assertIn("do NOT fall back on recall", txt)
        self.assertIn("fabricated citation", txt)

    def test_points_own_primitive_at_the_durable_corpus_not_the_ephemeral_cache(self):
        """Snapshots in .grounding-cache were destroyed by a container recreation; the corpus is a
        host bind mount. AUTHORITY must not send an expert back to the volatile location."""
        txt = render_authority("lsm", ["landlock"])
        self.assertIn(f"{CORPUS_MOUNT}/lsm/*.html", txt)
        self.assertNotIn(f"{CACHE_DIR}/*.html", txt)

    def test_derived_notes_are_declared_superseded(self):
        txt = render_authority("lsm", ["landlock"])
        self.assertIn(CONSOLIDATED_NAME, txt)
        self.assertIn("SUPERSEDED", txt)

    def test_no_peers_is_stated_rather_than_left_blank(self):
        txt = render_authority("lsm", [])
        self.assertIn("corpus not distributed", txt)


class TestConsolidateScript(unittest.TestCase):
    def test_writes_authority_even_with_no_derived_notes(self):
        """The regression guard for the scratch script's early-exit bug.

        The original bailed out before writing AUTHORITY.txt when there was nothing to cat, which
        is why expert-cgroups had snapshots but no precedence file. Writing AUTHORITY.txt must not
        be nested inside the has-notes branch.
        """
        s = consolidate_script("cgroups", ["lsm"])
        self.assertIn(f"cat > {AUTHORITY_NAME}", s)
        # the cat must sit OUTSIDE the `if [ -n "$notes" ]` block
        body = s.split('if [ -n "$notes" ]')[1]
        guarded, _, after_fi = body.partition("\nfi\n")
        self.assertNotIn(f"cat > {AUTHORITY_NAME}", guarded)
        self.assertIn(f"cat > {AUTHORITY_NAME}", after_fi)

    def test_still_cats_and_removes_derived_notes_when_present(self):
        s = consolidate_script("lsm", [])
        self.assertIn(f"mv \"$tmp\" {CONSOLIDATED_NAME}", s)
        self.assertIn("rm -f \"$f\"", s)

    def test_preserves_prior_consolidated_content(self):
        s = consolidate_script("lsm", [])
        self.assertIn(f"tail -n +6 {CONSOLIDATED_NAME}", s)

    def test_heredoc_is_quoted_so_the_authority_text_is_not_shell_expanded(self):
        s = consolidate_script("lsm", ["landlock"])
        self.assertIn("<<'RR_AUTHORITY_EOF'", s)


class TestCorpusPlanning(unittest.TestCase):
    def test_plan_includes_only_pinned_snapshots(self):
        states = [
            parse_listing("expert-lsm", "lsm", "lsm.html notes.md CONSOLIDATED.md AUTHORITY.txt"),
            parse_listing("expert-cgroups", "cgroups", CGROUPS_REAL),
        ]
        corpus = plan_corpus(states)
        self.assertEqual(corpus["lsm"], ["lsm.html"])
        self.assertNotIn("notes.md", corpus["lsm"])
        self.assertEqual(corpus["cgroups"], ["cgroup-v2.html", "cgroups.7.html"])

    def test_derived_notes_are_never_published_to_peers(self):
        """A reviewer must check the source, not another expert's lossy reading of it."""
        states = [parse_listing("expert-lsm", "lsm", "lsm.html opinion.md")]
        self.assertEqual(plan_corpus(states), {"lsm": ["lsm.html"]})

    def test_container_with_no_snapshots_is_omitted(self):
        states = [parse_listing("rr-accept-ssm-mapper", "mapper", "")]
        self.assertEqual(plan_corpus(states), {})

    def test_missing_peers_quantifies_the_cross_review_gap(self):
        states = [
            parse_listing("expert-lsm", "lsm", "lsm.html"),
            parse_listing("expert-landlock", "landlock", "landlock.html"),
        ]
        gap = missing_peers(states, plan_corpus(states))
        self.assertEqual(gap["expert-lsm"], ["landlock"])
        self.assertEqual(gap["expert-landlock"], ["lsm"])


class TestRemoteCommands(unittest.TestCase):
    def test_docker_sh_quotes_the_script_so_ssh_cannot_resplit_it(self):
        cmd = docker_sh("expert-lsm", "ls a b; echo 'x y'")
        self.assertIn("docker exec -u isme expert-lsm sh -lc ", cmd)
        self.assertIn("'ls a b; echo '\"'\"'x y'\"'\"''", cmd)

    def test_docker_sh_targets_isme_not_root(self):
        """Containers run their work as isme; probing as root reads the wrong home directory."""
        self.assertIn("-u isme", docker_sh("expert-lsm", "ls"))

    def test_extract_reads_from_the_owning_container_and_writes_under_its_primitive(self):
        s = extract_script("lsm", "lsm.html", "/root/corpus")
        self.assertIn("mkdir -p /root/corpus/lsm", s)
        self.assertIn(f"docker exec -u isme {CONTAINERS['lsm']} cat", s)
        self.assertIn(f"{CACHE_DIR}/lsm.html", s)
        self.assertIn("/root/corpus/lsm/lsm.html", s)

    def test_extract_verifies_a_nonzero_byte_count(self):
        """A silently-empty extraction would produce a corpus that looks present but proves nothing."""
        self.assertIn("wc -c <", extract_script("lsm", "lsm.html", "/root/corpus"))

    def test_compose_mount_is_read_only(self):
        line = compose_mount_line("/root/corpus")
        self.assertTrue(line.strip().endswith(":ro"), line)
        self.assertIn(CORPUS_MOUNT, line)

    def test_inventory_queries_every_expert_container(self):
        seen = []

        def fake(argv, input=None, capture_output=True, text=True, timeout=None):
            seen.append(argv[-1])
            return FakeCompletedProcess(stdout=LSM_REAL)

        states = inventory(VPS, KEY, runner=fake)
        self.assertEqual(len(states), len(CONTAINERS))
        for container in CONTAINERS.values():
            self.assertTrue(any(container in cmd for cmd in seen), container)


class TestApplyGate(unittest.TestCase):
    def test_consolidate_without_apply_sends_no_mutating_command(self):
        calls = []

        def fake(argv, input=None, capture_output=True, text=True, timeout=None):
            calls.append(argv[-1])
            return FakeCompletedProcess(stdout=CGROUPS_REAL)

        rc = main(["consolidate", "--vps", VPS, "--ssh-key", KEY], runner=fake)
        self.assertEqual(rc, 0)
        self.assertTrue(calls, "inventory should still have run")
        self.assertFalse(
            [c for c in calls if AUTHORITY_NAME in c and "cat >" in c],
            "dry run issued a write",
        )

    def test_build_corpus_without_apply_extracts_nothing(self):
        calls = []

        def fake(argv, input=None, capture_output=True, text=True, timeout=None):
            calls.append(argv[-1])
            return FakeCompletedProcess(stdout=LSM_REAL)

        rc = main(["build-corpus", "--vps", VPS, "--ssh-key", KEY], runner=fake)
        self.assertEqual(rc, 0)
        self.assertFalse([c for c in calls if "mkdir -p" in c], "dry run extracted")

    def test_build_corpus_with_apply_extracts_and_reports_failure(self):
        def fake(argv, input=None, capture_output=True, text=True, timeout=None):
            cmd = argv[-1]
            if "ls /home/isme/.grounding-cache" in cmd:
                return FakeCompletedProcess(stdout="lsm.html")
            return FakeCompletedProcess(returncode=1, stderr="no such container")

        rc = main(["build-corpus", "--vps", VPS, "--ssh-key", KEY, "--apply"], runner=fake)
        self.assertEqual(rc, 1, "a failed extraction must be a nonzero exit")

    def test_build_corpus_treats_zero_bytes_as_failure(self):
        def fake(argv, input=None, capture_output=True, text=True, timeout=None):
            cmd = argv[-1]
            if "ls /home/isme/.grounding-cache" in cmd:
                return FakeCompletedProcess(stdout="lsm.html")
            return FakeCompletedProcess(returncode=0, stdout="0\n")

        rc = main(["build-corpus", "--vps", VPS, "--ssh-key", KEY, "--apply"], runner=fake)
        self.assertEqual(rc, 1, "an empty snapshot was accepted as extracted")

    def test_status_is_always_read_only(self):
        calls = []

        def fake(argv, input=None, capture_output=True, text=True, timeout=None):
            calls.append(argv[-1])
            return FakeCompletedProcess(stdout=LSM_REAL)

        main(["status", "--vps", VPS, "--ssh-key", KEY, "--apply"], runner=fake)
        self.assertTrue(all(c.count("ls ") >= 1 for c in calls))
        self.assertFalse([c for c in calls if "rm -f" in c or "cat >" in c])


class TestMountScript(unittest.TestCase):
    def test_is_idempotent_on_an_already_mounted_expert(self):
        s = mount_script("expert-lsm", "/root/corpus")
        self.assertIn(f"grep -qF -- {CORPUS_MOUNT} docker-compose.yml", s)
        self.assertIn("already-mounted", s)

    def test_greps_use_end_of_options_because_the_anchor_starts_with_a_dash(self):
        """`grep -q -claude-home:...` parses the anchor as FLAGS. Without `--` this silently
        misbehaves, and the anchor check is the only thing standing between a blind sed and a
        corrupted compose file."""
        s = mount_script("expert-lsm", "/root/corpus")
        for line in s.splitlines():
            if line.startswith("grep ") or line.startswith("if grep "):
                self.assertIn(" -- ", line, f"grep without end-of-options: {line}")

    def test_backs_up_compose_without_clobbering_an_existing_backup(self):
        s = mount_script("expert-lsm", "/root/corpus")
        self.assertIn("cp -n docker-compose.yml docker-compose.yml.pre-corpus.bak", s)

    def test_inserts_after_the_unique_service_volume_anchor(self):
        """`volumes:` appears twice in these files; the claude-home line appears once."""
        s = mount_script("expert-lsm", "/root/corpus")
        self.assertIn(CORPUS_ANCHOR, s)
        self.assertIn(f"- /root/corpus:{CORPUS_MOUNT}:ro", s)

    def test_aborts_rather_than_guessing_when_the_anchor_is_absent(self):
        s = mount_script("expert-lsm", "/root/corpus")
        self.assertIn("anchor-missing", s)

    def test_mount_is_read_only_so_no_expert_can_edit_a_peers_evidence(self):
        s = mount_script("expert-lsm", "/root/corpus")
        self.assertIn(f"{CORPUS_MOUNT}:ro", s)

    def test_reverts_on_every_failure_mode(self):
        s = mount_script("expert-lsm", "/root/corpus")
        for mode in ("compose-failed", "state=$st", "corpus-unreadable", "credentials-lost"):
            self.assertIn(mode, s, mode)
        self.assertIn("cp docker-compose.yml.pre-corpus.bak docker-compose.yml", s)

    def test_verifies_credentials_survived_recreation(self):
        """Recreation is only safe because .claude is a named volume — so prove it each time."""
        s = mount_script("expert-lsm", "/root/corpus")
        self.assertIn(".credentials.json", s)

    def test_verifies_peer_snapshots_are_actually_readable_inside_the_container(self):
        s = mount_script("expert-lsm", "/root/corpus")
        self.assertIn(f"ls {CORPUS_MOUNT}/*/*.html", s)

    def test_dry_run_recreates_nothing(self):
        calls = []

        def fake(argv, input=None, capture_output=True, text=True, timeout=None):
            calls.append(argv[-1])
            return FakeCompletedProcess(stdout="ok")

        rc = main(["mount-corpus", "--vps", VPS, "--ssh-key", KEY], runner=fake)
        self.assertEqual(rc, 0)
        self.assertEqual(calls, [], "dry run touched the host")

    def test_a_reverted_expert_is_reported_as_a_failure(self):
        def fake(argv, input=None, capture_output=True, text=True, timeout=None):
            return FakeCompletedProcess(returncode=1, stdout="REVERTED corpus-unreadable")

        rc = main(["mount-corpus", "--vps", VPS, "--ssh-key", KEY, "--apply"], runner=fake)
        self.assertEqual(rc, 1)

    def test_covers_every_expert_container(self):
        seen = []

        def fake(argv, input=None, capture_output=True, text=True, timeout=None):
            seen.append(argv[-1])
            return FakeCompletedProcess(stdout="ok peers_readable=8 creds=yes")

        main(["mount-corpus", "--vps", VPS, "--ssh-key", KEY, "--apply"], runner=fake)
        for container in CONTAINERS.values():
            self.assertTrue(any(f"cd /root/{container}" in c for c in seen), container)


if __name__ == "__main__":
    unittest.main(verbosity=2)
