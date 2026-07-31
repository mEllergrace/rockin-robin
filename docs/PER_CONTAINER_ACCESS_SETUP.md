# Per-container SSH access setup (GH #4)

## Why this exists

The round-robin's own premise, stated in `rockinRobinOrchestrator.ts` and
`remote_instance_bootstrap.py`'s `build_provision_argv` docstring: a participant must not be
able to reach another's content or controls, because if one specialist can reach another's
workspace or process space, independent review is fiction. Per-container hardening
(`--cap-drop ALL`, `--network none`, one workspace mount) enforces that **between**
specialist containers.

It does not enforce it for the **dispatcher**. Every script that talks to the `expert-*`
specialists used to read one shared VPS + one shared SSH key — so whoever held that key
could reach all six specialists, not just whichever one a given dispatch targeted
([moonsoup/rockin-robin#4](https://github.com/moonsoup/rockin-robin/issues/4)).

This doc is the full setup for closing that: **you generate and scope the keys yourself**.
Nothing in this repo ships a working key, a configured VPS, or a container image — those are
real infrastructure that belongs to your own install, not something a public repo can
responsibly include. What's here is the mechanism and the exact steps.

## The two pieces

1. **Client side (already done in this repo):** `scripts/rr_specialist_access.ts` —
   `resolveSpecialistKey(container)` reads a distinct, required env var per container
   (`AKCM_SSH_KEY__EXPERT_LANDLOCK`, `AKCM_SSH_KEY__EXPERT_SECCOMP_BPF`, ...). It never falls
   back to a shared key for any other container. Every dispatch script
   (`rr_aicm_round.ts`, `rr_aicm_batch.ts`, `rr_akcm_round.ts`, `rr_reanchor_citations.ts`,
   and `AKCM-Mappings/tools/dispatch_domain.ts`) already calls this.

2. **Server side (yours to set up):** `scripts/akcm_ssh_restrict.sh` — an `authorized_keys`
   forced command that validates `$SSH_ORIGINAL_COMMAND` references *only* the one container
   that key was issued for, refusing anything that names a different one. A plain fixed
   `command=` string can't do this: the real dispatch scripts send several different command
   shapes to the same container (a dispatch, a citation grep in `rr_reanchor_citations.ts`'s
   `resolves()`, three separate preflight probes in `rr_akcm_round.ts`'s `preflight()`) — one
   static forced command can't serve all of them, so this wrapper validates by container name
   instead of pinning one exact command.

## Setup, step by step

### 1. Generate one keypair per container

Seven keys: the six specialists plus your mapper container.

```bash
for name in expert-landlock expert-seccomp-bpf expert-cgroups expert-capabilities \
            expert-lsm expert-kernel-lockdown rr-accept-ssm-mapper; do
  ssh-keygen -t ed25519 -f ~/.ssh/akcm_${name//-/_} -C "akcm dispatch key: ${name} only" -N ""
done
```

### 2. Install the restriction wrapper on your VPS

Copy `scripts/akcm_ssh_restrict.sh` to the VPS (e.g. `/usr/local/bin/akcm_ssh_restrict.sh`),
executable, owned by root or the account `sshd` runs as.

### 3. Add one `authorized_keys` line per key, each forced to its own container

In the target account's `~/.ssh/authorized_keys` on the VPS:

```
command="/usr/local/bin/akcm_ssh_restrict.sh expert-landlock",restrict,no-pty,no-X11-forwarding,no-agent-forwarding,no-port-forwarding ssh-ed25519 AAAA...landlock-pubkey... akcm-expert-landlock
command="/usr/local/bin/akcm_ssh_restrict.sh expert-seccomp-bpf",restrict,no-pty,no-X11-forwarding,no-agent-forwarding,no-port-forwarding ssh-ed25519 AAAA...seccomp-pubkey... akcm-expert-seccomp-bpf
```
... one line per container, substituting that container's own name (twice — in the
`command=` argument and by using that container's own generated public key) each time.
`restrict` (OpenSSH 7.2+) is the modern one-flag way to disable port/X11/agent forwarding and
pty allocation together; the explicit `no-*` flags are kept alongside it too, for older
`sshd` and because explicit is worth the redundancy here.

**A leaked key still can't reach another container**: the wrapper checks the *content* of
whatever command SSH tries to run, not just whatever the forced command says — so even if
someone strips the `command=` restriction from their own copy of a key line, the actual
`ssh_original_command` a legitimate client sends is still validated against exactly one
container name inside the script itself, as defense in depth.

### 4. Point each env var at its own private key

```bash
export AKCM_SSH_KEY__EXPERT_LANDLOCK=~/.ssh/akcm_expert_landlock
export AKCM_SSH_KEY__EXPERT_SECCOMP_BPF=~/.ssh/akcm_expert_seccomp_bpf
export AKCM_SSH_KEY__EXPERT_CGROUPS=~/.ssh/akcm_expert_cgroups
export AKCM_SSH_KEY__EXPERT_CAPABILITIES=~/.ssh/akcm_expert_capabilities
export AKCM_SSH_KEY__EXPERT_LSM=~/.ssh/akcm_expert_lsm
export AKCM_SSH_KEY__EXPERT_KERNEL_LOCKDOWN=~/.ssh/akcm_expert_kernel_lockdown
export AKCM_SSH_KEY__RR_ACCEPT_SSM_MAPPER=~/.ssh/akcm_rr_accept_ssm_mapper
export AKCM_VPS=root@<your-vps>
```

The exact env var name for any container is `envVarNameFor()` in `rr_specialist_access.ts`:
uppercase the container name, replace `-` with `_`, prefix `AKCM_SSH_KEY__`.

**Recommended: manage these seven keys with a local encrypted secrets vault that supports an
`ssh`-kind secret** (materialize-on-demand, auto-cleaned after use) instead of loose files
sitting in `~/.ssh` indefinitely. The commands below are illustrative of that pattern, not
tied to one specific tool:
```bash
for name in expert_landlock expert_seccomp_bpf expert_cgroups expert_capabilities \
            expert_lsm expert_kernel_lockdown rr_accept_ssm_mapper; do
  secretarius add "AKCM_SSH_KEY__${name^^}" --kind ssh --app akcm --from-file ~/.ssh/akcm_${name}
done
# before a dispatch run:
secretarius export --app akcm --files-dir ~/.akcm-keys      # materializes the 7 key files, 0600, tracked
export AKCM_SSH_KEY__EXPERT_LANDLOCK=~/.akcm-keys/akcm_expert_landlock   # ...one per container
# after:
secretarius export --clean                                   # removes every materialized file
```
This is one option, not the only one — plain files + env vars (step 4 above) work exactly as
well if you'd rather not add Secretarius to your setup. Either way, the seven keys are never
interchangeable and neither approach changes that.

### 5. Verify before trusting it

```bash
bash scripts/test_akcm_ssh_restrict.sh   # 11 assertions, pure logic, no network needed

# then against your real VPS:
ssh -i ~/.ssh/akcm_expert_landlock <your-vps> 'docker exec expert-landlock echo ok'      # should succeed
ssh -i ~/.ssh/akcm_expert_landlock <your-vps> 'docker exec expert-cgroups whoami'        # should be refused
```
The second command should print `refused: command references expert-cgroups, not this
key's container (expert-landlock)` and exit non-zero. If it doesn't, the `authorized_keys`
line for that key isn't wired to the wrapper correctly — stop and fix it before running any
real dispatch.

### 6. Retire the old shared key

Once every container's dedicated key is confirmed working, remove the old shared key's line
from `authorized_keys` entirely, and unset any lingering `AKCM_SSH_KEY` (singular, no
per-container suffix) from your environment — none of the dispatch scripts read it anymore,
but an operator's own shell profile might still export it out of habit.

## A known trade-off, not yet resolved

The forced-command wrapper validates *which container* a command targets — it does not
constrain *what command* runs against that container beyond that. A key still gets full
freedom to run any `docker exec` shape against its one allowed container (dispatch, grep,
preflight probes, or anything else someone points at it). Narrowing further (e.g. an
allowlist of exact command templates per container) is a real next step if that's not tight
enough for your threat model — flagged here as an open question, not solved by this doc.
