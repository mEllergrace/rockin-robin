"""Test-first for remote_instance_bootstrap.py — projectMan's own tool for
bootstrapping/authenticating a named remote instance (Settings.remoteInstances:
vps + sshKey + container), generalized beyond one-off Rockin-Robin specialist
setup (GH #135/#136) per the owner's direction that this belongs in the
dogfooder itself, not a scratch script.

Core safety property under test: an OAuth authorization code must NEVER be
placed in a subprocess argv list (which would leak into `ps`/`docker top` on
the remote host) -- it only ever travels via subprocess stdin, loaded into a
tmux paste buffer and pasted, never typed as a literal `send-keys` argument.
"""
import subprocess
import unittest

from remote_instance_bootstrap import (
    build_capture_pane_argv,
    build_load_buffer_argv,
    build_paste_and_enter_argv,
    capture_pane,
    send_code,
    verify_marker,
    build_provision_argv,
    build_exists_argv,
    remove_instance,
    verify_removed,
    provision,
    build_status_argv,
    parse_status,
)

VPS = "root@1.2.3.4"
KEY = "~/.ssh/example_key"
CONTAINER = "claude-specialist-seccomp"
CODE = "SOME_SECRET_CODE#state123"


class FakeCompletedProcess:
    def __init__(self, returncode=0, stdout="", stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class TestArgvBuilders(unittest.TestCase):
    def test_capture_pane_argv_targets_the_right_container_and_session(self):
        argv = build_capture_pane_argv(VPS, KEY, CONTAINER, session="main")
        joined = " ".join(argv)
        self.assertIn(CONTAINER, joined)
        self.assertIn("tmux capture-pane -t main -p", joined)
        self.assertIn(KEY, joined)
        self.assertIn(VPS, joined)

    def test_load_buffer_argv_reads_from_stdin_not_argv(self):
        argv = build_load_buffer_argv(VPS, KEY, CONTAINER)
        joined = " ".join(argv)
        self.assertIn("tmux load-buffer -", joined)
        self.assertNotIn(CODE, joined)

    def test_paste_and_enter_argv_never_contains_the_code(self):
        argv = build_paste_and_enter_argv(VPS, KEY, CONTAINER, session="main")
        joined = " ".join(argv)
        self.assertIn("paste-buffer -t main", joined)
        self.assertIn("send-keys -t main", joined)
        self.assertNotIn(CODE, joined)


class TestCapturePane(unittest.TestCase):
    def test_returns_stdout_text(self):
        def fake_runner(argv, input=None, capture_output=True, text=True, timeout=None):
            return FakeCompletedProcess(returncode=0, stdout="Logged in as moonsoup@gmail.com\n")

        text = capture_pane(VPS, KEY, CONTAINER, runner=fake_runner)
        self.assertIn("Logged in", text)

    def test_raises_on_nonzero_exit_with_stderr_context(self):
        def fake_runner(argv, input=None, capture_output=True, text=True, timeout=None):
            return FakeCompletedProcess(returncode=1, stdout="", stderr="no such container")

        with self.assertRaises(RuntimeError) as ctx:
            capture_pane(VPS, KEY, CONTAINER, runner=fake_runner)
        self.assertIn("no such container", str(ctx.exception))


class TestSendCode(unittest.TestCase):
    def test_code_passed_only_via_stdin_input_across_all_three_remote_calls(self):
        captured_inputs = []
        captured_argvs = []

        def fake_runner(argv, input=None, capture_output=True, text=True, timeout=None):
            captured_argvs.append(argv)
            captured_inputs.append(input)
            return FakeCompletedProcess(returncode=0, stdout="")

        result = send_code(VPS, KEY, CONTAINER, CODE, runner=fake_runner)
        self.assertTrue(result.ok)
        # The code must appear in exactly one of the input= payloads (load-buffer's
        # stdin) and in NONE of the argv lists.
        self.assertEqual(sum(1 for i in captured_inputs if i and CODE in i), 1)
        for argv in captured_argvs:
            self.assertNotIn(CODE, " ".join(argv))

    def test_reports_failure_without_leaking_code_on_a_failed_step(self):
        def fake_runner(argv, input=None, capture_output=True, text=True, timeout=None):
            return FakeCompletedProcess(returncode=1, stdout="", stderr="no such session: main")

        result = send_code(VPS, KEY, CONTAINER, CODE, runner=fake_runner)
        self.assertFalse(result.ok)
        self.assertNotIn(CODE, result.message)
        self.assertIn("no such session", result.message)

    def test_timeout_reported_not_raised(self):
        def fake_runner(argv, input=None, capture_output=True, text=True, timeout=None):
            raise subprocess.TimeoutExpired(cmd=argv, timeout=timeout)

        result = send_code(VPS, KEY, CONTAINER, CODE, runner=fake_runner)
        self.assertFalse(result.ok)
        self.assertIn("timed out", result.message.lower())


class TestVerifyMarker(unittest.TestCase):
    def test_ok_when_marker_present_in_pane(self):
        def fake_runner(argv, input=None, capture_output=True, text=True, timeout=None):
            return FakeCompletedProcess(returncode=0, stdout="● SECCOMP_SPECIALIST_AUTH_OK\n")

        result = verify_marker(VPS, KEY, CONTAINER, "SECCOMP_SPECIALIST_AUTH_OK", runner=fake_runner)
        self.assertTrue(result.ok)

    def test_fails_when_marker_absent(self):
        def fake_runner(argv, input=None, capture_output=True, text=True, timeout=None):
            return FakeCompletedProcess(returncode=0, stdout="Failed to authenticate: OAuth session expired\n")

        result = verify_marker(VPS, KEY, CONTAINER, "SECCOMP_SPECIALIST_AUTH_OK", runner=fake_runner)
        self.assertFalse(result.ok)




def _ok_runner(a, **kw):
    return subprocess.CompletedProcess(a, 0, stdout="", stderr="")


class TestProvisionAndTeardown(unittest.TestCase):
    """GH #164: provisioning and REMOVING file-driven instances.

    The removal guard is the reason these tests exist before the code does. This
    VPS hosts six long-running `expert-*` Rockin-Robin specialist containers with
    real work in them. A teardown helper that can be pointed at an arbitrary name
    is one typo away from destroying them, so removal is refused unless the name
    carries the disposable prefix — and that refusal is a tested property, not a
    convention someone has to remember at 2am.
    """

    VPS = "root@1.2.3.4"
    KEY = "/k"

    def test_provision_argv_creates_a_named_container_with_a_workspace_mount(self):
        argv = build_provision_argv(self.VPS, self.KEY, "rr-accept-w1", image="alpine:3", workspace="/srv/rr/w1")
        remote = argv[-1]
        self.assertIn("docker run -d", remote)
        self.assertIn("--name rr-accept-w1", remote)
        self.assertIn("/srv/rr/w1", remote)
        self.assertIn("alpine:3", remote)
        self.assertEqual(argv[0], "ssh")

    def test_exists_argv_matches_the_name_exactly_not_as_a_substring(self):
        """`--filter name=rr-accept-w1` would also match rr-accept-w10. Anchored."""
        argv = build_exists_argv(self.VPS, self.KEY, "rr-accept-w1")
        self.assertIn("^rr-accept-w1$", argv[-1])

    def test_remove_refuses_a_container_without_the_disposable_prefix(self):
        calls = []

        def spy(a, **kw):
            calls.append(a)
            return subprocess.CompletedProcess(a, 0, stdout="", stderr="")

        with self.assertRaises(ValueError) as ctx:
            remove_instance(self.VPS, self.KEY, "expert-seccomp-bpf", runner=spy)
        self.assertIn("expert-seccomp-bpf", str(ctx.exception))
        self.assertEqual(calls, [], "must refuse BEFORE issuing any remote command")

    def test_remove_accepts_a_disposable_instance(self):
        calls = []

        def spy(a, **kw):
            calls.append(a)
            return subprocess.CompletedProcess(a, 0, stdout="", stderr="")

        remove_instance(self.VPS, self.KEY, "rr-accept-w1", runner=spy)
        self.assertTrue(any("docker rm -f rr-accept-w1" in c[-1] for c in calls))

    def test_remove_force_flag_still_cannot_touch_a_protected_name(self):
        """An override exists for genuinely odd names, but it is not a way to
        delete a protected one — otherwise the guard is decorative."""
        with self.assertRaises(ValueError):
            remove_instance(self.VPS, self.KEY, "expert-lsm", allow_any_name=True,
                            runner=_ok_runner)

    def test_verify_removed_is_true_only_when_the_name_is_absent(self):
        def gone(a, **kw):
            return subprocess.CompletedProcess(a, 0, stdout="", stderr="")

        def still_there(a, **kw):
            return subprocess.CompletedProcess(a, 0, stdout="rr-accept-w1\n", stderr="")

        self.assertTrue(verify_removed(self.VPS, self.KEY, "rr-accept-w1", runner=gone))
        self.assertFalse(verify_removed(self.VPS, self.KEY, "rr-accept-w1", runner=still_there))

    def test_verify_removed_does_not_call_a_failed_ssh_a_success(self):
        """An unreachable host must never read as 'confirmed removed' — that would
        certify a teardown that never happened."""

        def broken(a, **kw):
            return subprocess.CompletedProcess(a, 255, stdout="", stderr="ssh: connect timeout")

        with self.assertRaises(RuntimeError):
            verify_removed(self.VPS, self.KEY, "rr-accept-w1", runner=broken)


    def test_provision_stamps_run_provenance_as_a_docker_label(self):
        """A prefix is a convention; a label is evidence.

        Before teardown can ever be automatic, it has to be able to prove a
        container is one THIS run created — not merely one whose name looks
        disposable. Stamped at creation because provenance cannot be retrofitted
        onto containers that already exist.
        """
        remote = build_provision_argv(self.VPS, self.KEY, "rr-accept-w1", image="alpine:3",
                                      workspace="/srv/rr/w1", run_id="run-42")[-1]
        self.assertIn("--label projectman.rr.run=run-42", remote)

    def test_exists_argv_can_filter_by_run_label_for_inventory_diffs(self):
        argv = build_exists_argv(self.VPS, self.KEY, container=None, run_id="run-42")
        self.assertIn("label=projectman.rr.run=run-42", argv[-1])


    def test_provision_FUNCTION_forwards_the_run_label_not_just_the_builder(self):
        """Caught by review, not by the first test: the builder took run_id and
        provision() did not forward it, so every container created through the
        function callers actually use would have been unlabelled — correct-looking
        until an inventory diff needed the provenance. Test the entry point people
        call, not only the helper it calls."""
        seen = []

        def spy(a, **kw):
            seen.append(a[-1])
            return subprocess.CompletedProcess(a, 0, stdout="deadbeef", stderr="")

        provision(self.VPS, self.KEY, "rr-accept-w1", "alpine:3", "/srv/rr/w1",
                  run_id="run-99", runner=spy)
        self.assertIn("--label projectman.rr.run=run-99", seen[0])


    def test_provision_hardens_the_container_by_default(self):
        """Governance (owner, 2026-07-29): a participant must not be able to reach
        another's content or controls. Separate containers are necessary but not
        sufficient — a container with full capabilities and a network is a poor
        boundary. Defaults deny; callers opt back in deliberately."""
        remote = build_provision_argv(self.VPS, self.KEY, "rr-accept-w1", image="alpine:3",
                                      workspace="/srv/rr/w1")[-1]
        self.assertIn("--cap-drop ALL", remote)
        self.assertIn("--security-opt no-new-privileges", remote)
        self.assertIn("--network none", remote)

    def test_network_can_be_re_enabled_for_an_agent_participant(self):
        """A file-driven shell participant needs no network at all. An AGENT-backed
        one must reach the API, so the deny default has to be openable — explicitly,
        per participant, rather than by being on for everyone."""
        remote = build_provision_argv(self.VPS, self.KEY, "rr-accept-w1", image="alpine:3",
                                      workspace="/srv/rr/w1", network=True)[-1]
        self.assertNotIn("--network none", remote)
        self.assertIn("--cap-drop ALL", remote, "opening the network must not also drop the other guards")

    def test_only_the_participants_OWN_workspace_is_mounted(self):
        """The mount is the isolation boundary that actually holds at runtime. If a
        parent directory were mounted, every sibling participant's files would be
        visible inside this container regardless of what validation said."""
        remote = build_provision_argv(self.VPS, self.KEY, "rr-accept-w1", image="alpine:3",
                                      workspace="/srv/rr/run1/w1")[-1]
        self.assertIn("-v /srv/rr/run1/w1:/work", remote)
        self.assertNotIn("-v /srv/rr/run1:/", remote)
        self.assertNotIn("-v /srv:/", remote)


    def test_a_hardened_runtime_can_be_requested_for_untrusted_code(self):
        """GH #176 gap 4: plain containers are below current guidance for running
        agent-GENERATED code (gVisor / Kata / microVM is the 2026 baseline). The
        control plane cannot install a runtime, but it must be able to USE one that
        the host provides, rather than silently running everything on runc."""
        remote = build_provision_argv(self.VPS, self.KEY, "rr-accept-w1", image="alpine:3",
                                      workspace="/srv/rr/w1", runtime="runsc")[-1]
        self.assertIn("--runtime runsc", remote)

    def test_default_runtime_is_unspecified_rather_than_silently_runc(self):
        """Not passing --runtime lets the host default apply. Hardcoding runc would
        override a host that had already been configured to default to gVisor."""
        remote = build_provision_argv(self.VPS, self.KEY, "rr-accept-w1", image="alpine:3",
                                      workspace="/srv/rr/w1")[-1]
        self.assertNotIn("--runtime", remote)

    def test_provision_refuses_to_bake_credentials_into_a_container(self):
        """GH #176 gap 5: least-privilege with short-lived, task-scoped credentials.
        The failure this prevents is the obvious implementation — dropping a
        long-lived OAuth credential into every participant at build time, where it
        outlives the task and survives in the image layer."""
        with self.assertRaises(ValueError) as ctx:
            build_provision_argv(self.VPS, self.KEY, "rr-accept-w1", image="alpine:3",
                                 workspace="/srv/rr/w1", env={"ANTHROPIC_API_KEY": "sk-ant-xxx"})
        self.assertIn("credential", str(ctx.exception).lower())

    def test_non_secret_env_is_still_allowed(self):
        remote = build_provision_argv(self.VPS, self.KEY, "rr-accept-w1", image="alpine:3",
                                      workspace="/srv/rr/w1", env={"RR_ID": "worker-a"})[-1]
        self.assertIn("-e RR_ID=worker-a", remote)

    def test_provisioned_container_never_starts_an_agent(self):
        """Token safety as a tested property, not a promise.

        The owner's standing concern after a week-long token runaway: this must not
        spend agent tokens. A file-driven participant is a workspace plus a
        manifest — if `claude` ever appears in the provisioning command, an
        acceptance run silently starts costing money per pass.
        """
        remote = build_provision_argv(self.VPS, self.KEY, "rr-accept-w1", image="alpine:3", workspace="/srv/rr/w1")[-1]
        self.assertNotIn("claude", remote)
        self.assertIn("sleep infinity", remote)



class TestInstanceStatus(unittest.TestCase):
    """One call that answers "what state is this instance actually in?".

    Written because the same question got hand-rolled as ad-hoc ssh one-liners
    eight times in one session — container present? running? tmux session? CLI
    installed? authenticated? Each answer needed its own remote round trip and none
    of them were reusable. That is rule 1 of the no-noodle discipline failing in
    practice: if you type it twice it is a script, and this got typed eight times.
    """

    VPS = "root@1.2.3.4"
    KEY = "/k"

    def test_status_argv_asks_every_readiness_question_in_ONE_round_trip(self):
        remote = build_status_argv(self.VPS, self.KEY, "c1")[-1]
        # `command -v` rather than `which`: busybox/alpine images do not reliably
        # ship `which`, and a status probe that fails on the very image we use for
        # disposable participants would be worse than useless.
        for probe in ["docker ps", "command -v claude", "tmux ls", ".credentials.json"]:
            self.assertIn(probe, remote, f"status must cover {probe} without a second ssh")

    def test_status_is_read_only(self):
        """A status probe must never mutate the instance it is describing."""
        remote = build_status_argv(self.VPS, self.KEY, "c1")[-1]
        for mutating in ["rm ", "docker rm", "new-session", "send-keys", "kill-session", "install"]:
            self.assertNotIn(mutating, remote, f"status must not {mutating}")

    def test_parse_status_reports_a_fully_ready_instance(self):
        st = parse_status("PRESENT=yes\nRUNNING=yes\nCLI=2.1.220\nSESSION=main\nCREDS=yes\n")
        self.assertTrue(st["present"] and st["running"] and st["authed"] and st["session"])
        self.assertEqual(st["cli"], "2.1.220")
        self.assertEqual(st["ready"], True)

    def test_parse_status_distinguishes_a_bare_container_from_an_authed_one(self):
        """The exact state the six expert-* containers were found in: CLI installed,
        nothing else. Reporting that as merely 'not ready' loses the diagnosis."""
        st = parse_status("PRESENT=yes\nRUNNING=yes\nCLI=2.1.220\nSESSION=none\nCREDS=no\n")
        self.assertFalse(st["authed"])
        self.assertFalse(st["session"])
        self.assertFalse(st["ready"])
        self.assertIn("not authenticated", " ".join(st["blockers"]))
        self.assertIn("no session", " ".join(st["blockers"]))

    def test_parse_status_flags_a_missing_cli_separately_from_missing_auth(self):
        st = parse_status("PRESENT=yes\nRUNNING=yes\nCLI=none\nSESSION=none\nCREDS=no\n")
        self.assertIn("no claude CLI", " ".join(st["blockers"]))

    def test_parse_status_on_an_absent_container_says_so_and_stops(self):
        st = parse_status("PRESENT=no\n")
        self.assertFalse(st["present"])
        self.assertFalse(st["ready"])
        self.assertIn("container does not exist", " ".join(st["blockers"]))


if __name__ == "__main__":
    unittest.main()
