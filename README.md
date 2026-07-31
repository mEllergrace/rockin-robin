# Rockin-Robin

**Governed, vendor-neutral orchestration for multi-participant agentic workflows.**

Rockin-Robin coordinates specialists, synthesizers, reviewers, scripts, local models,
remote agent CLIs, and human-operated steps through a small set of explicit contracts.
It does not require every participant to use the same model, SDK, session protocol, or
execution environment.

The reusable core provides two related orchestration layers:

1. **A round-robin consensus state machine** for workflows in which independent
   specialists contribute, a mapper synthesizes a candidate result, and specialists
   review that result.
2. **A declarative workflow-block system** for composing bounded working and testing
   loops from inputs, outputs, dependency hooks, gates, stop conditions, and
   escalation rules.

A separate file-driven participant contract lets the host execute those workflows
through almost anything that can read files and write files.

> Rockin-Robin is an orchestration core and evidence model. It is not an LLM SDK,
> chat framework, hosted control plane, or substitute for container and host security.

---

## Why this exists

Most multi-agent systems quietly depend on assumptions that become dangerous as the
workflow grows:

- every participant understands the same tool protocol;
- the orchestrator knows how to launch, resume, poll, and stop every agent;
- reviewers are independent because they have different names;
- an agent may decide for itself that a loop is complete;
- execution logs written by a participant are accepted as proof of execution;
- workflow ordering is written in prose and remembered by the operator;
- failures, unknown states, and missing output are treated as “nothing to do.”

Rockin-Robin turns those assumptions into data structures and validation rules.

A participant can be an agent, a shell script, a local process, a remote container,
or a human-operated adapter. The host is responsible for executing it. Rockin-Robin
is responsible for determining:

- whose turn it is;
- what context that participant is allowed to receive;
- whether a reported transition is authorized;
- whether the workflow has met its stop condition;
- when a stalled or failed participant should be retried or escalated;
- whether the resulting evidence agrees with what the orchestrator actually
  dispatched;
- whether separately declared workflow blocks can be composed without missing
  dependencies, ambiguous producers, or cycles.

---

## Who should use it

Rockin-Robin is intended for teams building workflows where **how work is governed**
matters as much as the work product.

Typical users include:

- agentic-system engineers coordinating multiple specialized participants;
- security and compliance teams that need reviewable execution evidence;
- researchers comparing outputs from different models, accounts, images, or tools;
- platform teams that need model-agnostic workflow definitions;
- developers converting operational loops out of shell scripts, prompt files, and
  session memory into validated declarations;
- projects that require an explicit human escalation path rather than silent retry.

It is probably unnecessary for a single trusted agent performing an isolated task
with no review, composition, or evidence requirements.

---

## Core model 1: specialist → mapper → review

The original Rockin-Robin state machine drives one item through repeating rounds:

```mermaid
flowchart LR
    A[Specialist contributions] --> B[Mapper synthesis]
    B --> C[Specialist review]
    C -->|confirmation threshold met| D[Consensus]
    C -->|threshold not met and rounds remain| A
    C -->|round limit reached| E[Exhausted / unresolved]
```

### Phases

| Phase | Actor | Purpose |
|---|---|---|
| `CONTRIBUTE` | Each specialist, in declared order | State what that specialist's domain can and cannot support |
| `SYNTHESIZE` | Mapper | Combine the contributions into one candidate result |
| `REVIEW` | Each specialist, in declared order | Confirm or request revision, judging the candidate from that specialist's domain |
| `DONE` | None | End as `consensus` or `exhausted` |

The state machine is pure and I/O-free. It does not launch agents. A host asks
`nextParticipant()` whose turn it is, executes that participant through any adapter,
then returns a typed turn to `advanceRockinRobin()`.

### Minimal state-machine example

```ts
import {
  advanceRockinRobin,
  initRockinRobin,
  isDone,
  nextParticipant,
} from "./src/index.ts";

let state = initRockinRobin(
  [
    { id: "network", primitive: "network-policy" },
    { id: "filesystem", primitive: "filesystem-policy" },
    { id: "identity", primitive: "identity-policy" },
  ],
  "control-mapper",
  {
    threshold: 2,
    maxRounds: 3,
  },
);

while (!isDone(state)) {
  const participant = nextParticipant(state);
  if (!participant) break;

  // Your host executes the named participant here.
  // This example substitutes deterministic responses.
  if (participant.phase === "CONTRIBUTE") {
    state = advanceRockinRobin(state, {
      kind: "contribute",
      text: `${participant.id} contribution`,
    });
  } else if (participant.phase === "SYNTHESIZE") {
    state = advanceRockinRobin(state, {
      kind: "synthesize",
      candidate: "candidate produced from all contributions",
    });
  } else {
    state = advanceRockinRobin(state, {
      kind: "review",
      verdict: "confirm",
    });
  }
}

console.log(state.status); // "consensus" or "exhausted"
```

Production callers normally combine this state machine with:

- `buildTurnContext()` to construct the context allowed for the current participant;
- `tickRockinRobin()` to execute one governed turn;
- `rockinRobinSupervisor.ts` to bound infrastructure intervention before human
  escalation.

### Context isolation

The context builder enforces review independence by omission:

- During `CONTRIBUTE`, a specialist receives the item and its own identity, but not
  other specialists' contributions.
- During `SYNTHESIZE`, the mapper receives all current-round contributions.
- During `REVIEW`, a specialist receives the mapper's candidate and its own earlier
  contribution, but not peer contributions or votes already cast.

This prevents the host from accidentally turning independent contributions into a
discussion thread or exposing early votes that could create herd behavior.

### Consensus semantics

The current implementation uses a **fixed confirmation threshold**. Revision votes
remain visible, but they do not veto consensus once the configured confirmation
threshold has been met.

That behavior is intentional and covered by tests, but it is a policy choice—not a
universal definition of consensus. A threshold of two may be suitable for a
three-reviewer panel and unsuitable for a larger panel. Configure the threshold for
your review policy and preserve dissent in the resulting evidence.

---

## Core model 2: declarative workflow blocks

Many operational loops begin life in a prompt file, shell script, runbook, or an
agent's memory. Rockin-Robin can represent those loops as composable blocks.

A block declares:

- whether it performs work or produces findings;
- the inputs it consumes;
- the outputs it produces;
- the dependency hooks it requires;
- the hooks its outputs satisfy;
- precondition gates;
- its stop condition;
- who is allowed to end the loop;
- which conditions escalate and where they escalate.

```ts
import {
  type WorkflowBlock,
  validateComposition,
} from "./src/index.ts";

const deploy: WorkflowBlock = {
  id: "deploy",
  kind: "working",
  purpose: "Deploy the approved build",
  inputs: [{ name: "in/build.json", from: "build" }],
  outputs: [{ name: "out/deploy.json", hook: "deployed" }],
  gates: ["build-approved"],
  loop: {
    until: "deployment reports success",
    endedBy: "condition",
    maxRounds: 1,
  },
  escalation: {
    on: ["failed", "blocked"],
    to: "orchestrator",
  },
};

const verify: WorkflowBlock = {
  id: "live-verify",
  kind: "testing",
  purpose: "Verify the deployed build",
  inputs: [{ name: "in/deploy.json", from: "deploy" }],
  outputs: [{ name: "out/findings.json", hook: "verified" }],
  requires: ["deployed"],
  loop: {
    until: "verification completes",
    endedBy: "condition",
    maxRounds: 1,
  },
  escalation: {
    on: ["failed", "blocked"],
    to: "human",
  },
};

const composition = validateComposition([verify, deploy]);

if (composition.errors.length > 0) {
  throw new Error(composition.errors.join("\n"));
}

console.log(composition.order);
// ["deploy", "live-verify"]
```

Ordering is derived from hooks rather than array position. Composition is refused
before dispatch when it contains:

- duplicate block IDs;
- two blocks claiming to satisfy the same hook;
- a required hook with no producer;
- a block requiring its own output;
- a dependency cycle.

This is the difference between documenting that deployment should occur before live
verification and making any other order invalid.

---

## File-driven participants

The workflow layer separates **what a participant must exchange** from **how that
participant runs**.

The current participant-manifest implementation validates the acceptance convention
of two inputs and two outputs:

```text
in/task.json       task or work request
in/control.json    orchestration instruction and dispatch metadata

out/result.json    work product
out/status.json    state, details, signals, and requested next workflow
```

A participant may be:

- an agentic CLI;
- a local or remote model adapter;
- a shell or Python process;
- a containerized service;
- a test fixture;
- a human-facing tool that writes the expected result files.

The orchestrator does not need to understand the participant's session IDs, internal
retry behavior, model provider, or resume protocol. It validates the manifest,
delivers declared inputs, and reads declared outputs.

The repository includes two acceptance paths:

- `scripts/rr_acceptance_run.ts` uses shell participants to demonstrate the contract
  without agent inference.
- `scripts/rr_agentic_run.ts` performs a real two-agent handoff with bounded turns.

---

## Governance and evidence controls

Rockin-Robin includes several controls that work together. None should be mistaken
for a complete security boundary by itself.

| Control | What it does |
|---|---|
| **Turn-context isolation** | Limits what each participant sees during contribution, synthesis, and review |
| **Participant placement validation** | Refuses duplicate identities, shared containers, shared workspaces, and nested workspaces |
| **Default-deny transitions** | Allows one participant to affect another participant's workflow only when the exact source, destination, and workflow are declared |
| **No self-transition** | Prevents a participant from moving itself into a more capable workflow |
| **Bounded rounds and turns** | Stops non-converging consensus loops and indefinitely heartbeating work from becoming unbounded execution |
| **Infrastructure-only supervision** | Restricts automated intervention to actions such as restart or access repair; it cannot alter the substantive result or vote |
| **Orchestrator-owned dispatch ledger** | Records what the orchestrator sent before the participant runs |
| **Execution reconciliation** | Compares participant reports with the orchestrator's dispatch record and treats disagreement as a finding |
| **Dispatch nonce** | Correlates a participant report with a specific dispatch |
| **Secret references** | Lets a plan identify a credential by name and purpose without placing the credential value in the orchestration data model |
| **Chained audit records** | Makes alteration or deletion of earlier audit entries detectable |

### Important qualifications

- The current dispatch nonce is deterministic and unauthenticated. It is useful for
  correlation and detecting inconsistent history; it is **not** a cryptographic
  authentication token.
- A hash-chained audit log is tamper-evident, not automatically write-protected.
  Durable protection still depends on where the host stores the audit sink.
- Container and workspace checks validate declared placement. Runtime isolation still
  depends on the host correctly provisioning mounts, networks, capabilities, and the
  container runtime.
- Secret references keep values out of the orchestration model. The host-provided
  launcher or secret resolver remains responsible for secure delivery.

---

## Compartmentalized remote access

The repository includes an optional per-container SSH access pattern for remote
specialists.

Instead of using one shared dispatcher key for every participant:

1. generate a different SSH keypair for each container;
2. expose each key to the dispatcher through a container-specific environment
   variable;
3. install a forced-command wrapper on the remote host;
4. restrict each public key to commands referencing only its assigned container;
5. disable forwarding and interactive SSH features;
6. retire the former shared key after verification.

This reduces the effect of a leaked participant key: it should not authorize access
to sibling specialist containers.

See [`docs/PER_CONTAINER_ACCESS_SETUP.md`](docs/PER_CONTAINER_ACCESS_SETUP.md) for the
full setup and its documented limitation: the wrapper constrains **which container**
a key can target, but does not yet provide a narrow allowlist of every command shape
that may run inside that container.

---

## What is reusable core, and what is an example?

The reusable package surface is exported from [`src/index.ts`](src/index.ts):

- state and consensus: `rockinRobin.ts`;
- participant context: `rockinRobinContext.ts`;
- bounded supervision: `rockinRobinSupervisor.ts`;
- one-turn orchestration: `rockinRobinOrchestrator.ts`;
- file workflow and governance utilities: `rockinRobinWorkflow.ts`;
- declarative blocks and composition: `rockinRobinBlocks.ts`;
- host-facing local types: `types.ts`.

The files under `workflows/` are primarily **worked examples extracted from systems
that already used the mechanism**. They include workflows for AKCM mapping,
project-management automation, UI testing, issue handling, deployment, playtesting,
and other projects.

Do not treat the checked-in workflow directory as a canonical standard library.
Use it to see how real loops were represented, then define blocks for your own
system's inputs, outputs, gates, stop conditions, and escalation policy.

---

## Learning and refinement workflows

Rockin-Robin can coordinate learning loops without confusing every form of
“training” with model weight updates.

The checked-in examples distinguish:

- **grounded expert refinement**:
  ingest pinned sources → read against them → prune stale or contradictory material
  → test against an objective standard → repeat within a round limit;
- **weight-based training**:
  export a dataset → train an adapter → benchmark it → retain it only when the
  benchmark improves.

The orchestration mechanism is the same: declare the artifacts, stop condition,
round cap, and escalation path. The participant performing the work may be an
agent, script, training process, or human reviewer.

---

## Project status

Rockin-Robin was extracted from a larger dogfooding system so the orchestration core
could stand independently of its original host.

What is present:

- pure TypeScript orchestration and validation primitives;
- unit tests for the state machine, workflow rules, isolation, reconciliation,
  supervision, and related invariants;
- declarative workflow examples;
- shell and agentic acceptance runners;
- remote-container bootstrap and access-hardening tools;
- audit and AI-CAIQ support material;
- measured dispatch-cost records for project-specific runs.

What a consuming project must provide:

- the executor that launches or contacts each participant;
- storage and transport for declared input and output files;
- participant manifests and workflow definitions;
- container, host, network, and credential infrastructure;
- the human-decision surface used for escalations;
- a consensus policy suitable for the size and independence of its review panel.

---

## Quick start

Run the repository from source:

```bash
git clone https://github.com/mEllergrace/rockin-robin.git
cd rockin-robin

npm test
npm run validate-workflows
```

The package has no runtime package dependencies. The checked-in commands use Node's
built-in test runner and execute the TypeScript source directly.

### Expected workflow validation

`npm run validate-workflows` loads the checked-in blocks, validates each one, resolves
a legal dependency order, and checks selected ordering invariants.

Use that command after adding or changing a block. A composition error is preferable
to discovering a missing dependency or cycle after remote participants have already
started.

---

## Repository guide

| Path | Purpose |
|---|---|
| [`src/`](src/) | Reusable orchestration, context, supervision, workflow, and composition primitives |
| [`test/`](test/) | Unit tests for the core invariants |
| [`workflows/`](workflows/) | Worked examples from systems using Rockin-Robin |
| [`scripts/`](scripts/) | Acceptance runners, validation, expert refinement, mapping dispatch, and infrastructure helpers |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | File-by-file architecture and script inventory |
| [`docs/PER_CONTAINER_ACCESS_SETUP.md`](docs/PER_CONTAINER_ACCESS_SETUP.md) | Per-container SSH key separation and remote restriction setup |
| [`docs/ai-caiq/`](docs/ai-caiq/) | AI-CAIQ self-assessment material and tooling |
| [`docs/spend-ledger.md`](docs/spend-ledger.md) | Recorded costs for measured project-specific dispatches |

---

## Design principles

1. **Participants are replaceable.**  
   The workflow depends on declared inputs and outputs, not a vendor's session API.

2. **Order is enforced, not narrated.**  
   Dependencies resolve from hooks; invalid compositions are refused.

3. **Unknown is not success.**  
   Missing, unrecognized, failed, and blocked states escalate rather than disappearing.

4. **Agents do not end their own loops.**  
   Completion belongs to a declared condition or owner.

5. **The audited party does not own the only evidence.**  
   Participant reports corroborate an orchestrator-owned dispatch ledger.

6. **Independence must be stated.**  
   Separate containers prevent direct reading; reviewer identity records expose shared
   accounts, models, or images that may still correlate failures.

7. **Automation may repair infrastructure, not rewrite judgment.**  
   Restarting a participant and granting required access are different from changing
   a contribution, candidate, or vote.

8. **Bounds are part of correctness.**  
   Every loop and exchange must have a condition, owner, ceiling, or escalation path.

---

## License

MIT.
