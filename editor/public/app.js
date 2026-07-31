// Rockin-Robin workflow viewer -- v1: read-only. Renders the real workflows/*.json blocks
// and the derived edges from the server. Port anchor points are tracked explicitly (not just
// drawn) so a later drag-to-connect interaction can hit-test against them without redoing
// this layout pass.

const SVG_NS = "http://www.w3.org/2000/svg";
const CARD_W = 210;
const ROW_H = 22;
const HEADER_H = 34;
const COL_GAP = 220;
const ROW_GAP = 40;
const PORT_R = 5;

const svg = document.getElementById("canvas");
const statusEl = document.getElementById("status");
const validationEl = document.getElementById("validation");
const detailEl = document.getElementById("detail");

/** block id -> the filename it was loaded from -- needed to POST /api/blocks/:filename. */
let filenameById = new Map();

/** blockId -> { x, y, w, h } card rect, and a flat list of port anchors for hit-testing later. */
const layout = new Map();
const portAnchors = []; // { blockId, dir: "in"|"out", name, hook, x, y }

function el(tag, attrs, children) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs ?? {})) e.setAttribute(k, v);
  for (const c of children ?? []) e.appendChild(c);
  return e;
}
function text(x, y, str, cls) {
  const t = el("text", { x, y, class: cls ?? "" });
  t.textContent = str;
  return t;
}

/** Topological layering by BFS depth from producer edges, so a chain reads left-to-right. */
function computeColumns(blocks, edges) {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const incoming = new Map(blocks.map((b) => [b.id, []]));
  for (const e of edges) incoming.get(e.to)?.push(e.from);

  const depth = new Map();
  function depthOf(id, seen) {
    if (depth.has(id)) return depth.get(id);
    if (seen.has(id)) return 0; // cycle guard -- shouldn't happen post-validation, but the
                                 // viewer must not hang on a bad graph.
    seen.add(id);
    const preds = incoming.get(id) ?? [];
    const d = preds.length ? 1 + Math.max(...preds.map((p) => depthOf(p, seen))) : 0;
    depth.set(id, d);
    return d;
  }
  for (const b of blocks) depthOf(b.id, new Set());

  const columns = new Map(); // depth -> blockId[]
  for (const b of blocks) {
    const d = depth.get(b.id);
    if (!columns.has(d)) columns.set(d, []);
    columns.get(d).push(b.id);
  }
  return columns;
}

/** Which of the known block ids a validateComposition error string is actually about.
 * Errors aren't structured by block id -- they're prose from validateBlock/validateComposition
 * (e.g. `${id}: purpose is required`, `"${id}" requires hook ...`, `hook "x" is satisfied by
 * both "a" and "b"`) -- so this matches on the same quoting/prefix conventions those functions
 * use rather than re-parsing free text. */
function errorBlockIds(errText, ids) {
  return ids.filter((id) => errText.startsWith(`${id}:`) || errText.includes(`"${id}"`));
}

function renderValidation(errors) {
  if (!errors.length) {
    validationEl.hidden = true;
    validationEl.textContent = "";
    return;
  }
  validationEl.hidden = false;
  validationEl.innerHTML = "";
  validationEl.appendChild(text2("div", `${errors.length} validation error${errors.length === 1 ? "" : "s"}`, "validation-title"));
  const list = document.createElement("ul");
  for (const e of errors) {
    const li = document.createElement("li");
    li.textContent = e;
    list.appendChild(li);
  }
  validationEl.appendChild(list);
}
function text2(tag, str, cls) {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = str;
  return e;
}

function render(blocks, edges, validationErrors) {
  svg.innerHTML = "";
  layout.clear();
  portAnchors.length = 0;

  const ids = blocks.map((b) => b.id);
  const invalidIds = new Set(
    (validationErrors ?? []).flatMap((e) => errorBlockIds(e, ids)),
  );
  renderValidation(validationErrors ?? []);

  const defs = el("defs", {}, [
    el("marker", {
      id: "arrow", markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: "auto",
    }, [el("path", { d: "M0,0 L8,4 L0,8 Z", class: "arrowhead" })]),
  ]);
  svg.appendChild(defs);

  const columns = computeColumns(blocks, edges);
  const maxDepth = Math.max(0, ...columns.keys());

  for (let d = 0; d <= maxDepth; d++) {
    const ids = columns.get(d) ?? [];
    ids.forEach((id, row) => {
      const block = blocks.find((b) => b.id === id);
      const h = HEADER_H + Math.max(block.inputs.length, block.outputs.length) * ROW_H + 10;
      const x = 40 + d * (CARD_W + COL_GAP);
      const y = 40 + row * (h + ROW_GAP);
      layout.set(id, { x, y, w: CARD_W, h });
    });
  }

  // orchestrator synthetic node, if anything reads from it
  const needsOrchestrator = blocks.some((b) => b.inputs.some((p) => p.from === "orchestrator"));
  if (needsOrchestrator) {
    layout.set("__orchestrator__", { x: 40, y: 40 + (columns.get(0)?.length ?? 0) * 140 + 20, w: CARD_W, h: 44 });
  }

  // draw blocks
  for (const b of blocks) {
    const L = layout.get(b.id);
    const g = el("g", { class: `block kind-${b.kind}${invalidIds.has(b.id) ? " invalid" : ""}` });
    g.appendChild(el("rect", { x: L.x, y: L.y, width: L.w, height: L.h, rx: 8, class: "card" }));
    g.appendChild(text(L.x + 10, L.y + 20, b.id, "card-title"));
    g.appendChild(text(L.x + L.w - 10, L.y + 20, b.kind, "card-kind"));
    g.addEventListener("click", () => openDetail(b));

    b.inputs.forEach((p, i) => {
      const py = L.y + HEADER_H + i * ROW_H + 8;
      g.appendChild(el("circle", { cx: L.x, cy: py, r: PORT_R, class: "port port-in" }));
      g.appendChild(text(L.x + 10, py + 4, shortName(p.name), "port-label"));
      portAnchors.push({ blockId: b.id, dir: "in", name: p.name, from: p.from, x: L.x, y: py });
    });
    b.outputs.forEach((p, i) => {
      const py = L.y + HEADER_H + i * ROW_H + 8;
      g.appendChild(el("circle", { cx: L.x + L.w, cy: py, r: PORT_R, class: `port port-out${p.hook ? "" : " port-internal"}` }));
      // Hook name is NOT repeated here -- it's already the edge label on the connecting
      // line itself. Showing it twice was exactly what collided with input-row text at
      // the same y-coordinate on the real (long-named) blocks.
      const t = text(L.x + L.w - 10, py + 4, shortName(p.name), "port-label port-label-out");
      g.appendChild(t);
      portAnchors.push({ blockId: b.id, dir: "out", name: p.name, hook: p.hook, x: L.x + L.w, y: py });
    });

    svg.appendChild(g);
  }

  if (needsOrchestrator) {
    const L = layout.get("__orchestrator__");
    const g = el("g", { class: "block orchestrator" });
    g.appendChild(el("rect", { x: L.x, y: L.y, width: L.w, height: L.h, rx: 22, class: "card card-orchestrator" }));
    g.appendChild(text(L.x + L.w / 2, L.y + L.h / 2 + 5, "ORCHESTRATOR", "card-title card-title-center"));
    svg.appendChild(g);
    portAnchors.push({ blockId: "__orchestrator__", dir: "out", name: "orchestrator", x: L.x + L.w, y: L.y + L.h / 2 });
  }

  // draw edges, resolved to the specific port on each side, not just block-to-block
  for (const e of edges) {
    const src = portAnchors.find((p) => p.blockId === e.from && p.dir === "out" && p.hook === e.hook);
    const dst = portAnchors.find((p) => p.blockId === e.to && p.dir === "in" && p.from === e.from);
    if (!src || !dst) continue; // display-only concern; a real gap here is a validation finding, not a viewer crash
    drawEdge(src, dst, e.hook, "hook-edge");
  }
  // dashed edges from the synthetic orchestrator node to every orchestrator-fed input
  if (needsOrchestrator) {
    const orch = portAnchors.find((p) => p.blockId === "__orchestrator__");
    for (const p of portAnchors) {
      if (p.dir === "in" && p.from === "orchestrator") drawEdge(orch, p, "", "orchestrator-edge");
    }
  }

  const validText = validationErrors && validationErrors.length
    ? `${validationErrors.length} validation error${validationErrors.length === 1 ? "" : "s"}`
    : "valid";
  statusEl.textContent = `${blocks.length} blocks · ${edges.length} hook edges · ${validText}`;
}

/** Deterministic small offset so two edges whose curves cross near the same point don't
 * render their labels on top of each other -- a real collision seen with real (not test)
 * data, where crossing "X" patterns between adjacent columns are common. */
function labelJitter(label) {
  let h = 0;
  for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) | 0;
  return (Math.abs(h) % 5) * 12 - 24; // -24..+24px, stable per label text
}

function drawEdge(src, dst, label, cls) {
  const midX = (src.x + dst.x) / 2;
  const d = `M ${src.x},${src.y} C ${midX},${src.y} ${midX},${dst.y} ${dst.x},${dst.y}`;
  svg.appendChild(el("path", { d, class: `edge ${cls}`, "marker-end": "url(#arrow)" }));
  if (label) {
    const midY = (src.y + dst.y) / 2 - 6 + labelJitter(label);
    svg.appendChild(text(midX, midY, label, "edge-label"));
  }
}

function shortName(portName) {
  return portName.replace(/^in\//, "").replace(/^out\//, "").replace(/\.(json|yaml|md)$/, "");
}

function field(labelText, inputEl) {
  const wrap = document.createDocumentFragment();
  const label = document.createElement("label");
  label.textContent = labelText;
  wrap.appendChild(label);
  wrap.appendChild(inputEl);
  return wrap;
}

function portRow(kind, port) {
  const row = document.createElement("div");
  row.className = "port-row";
  row.dataset.role = `${kind}-row`;

  const name = document.createElement("input");
  name.type = "text";
  name.className = "port-name";
  name.placeholder = kind === "input" ? "in/example.json" : "out/example.json";
  name.value = port?.name ?? "";
  row.appendChild(name);

  const second = document.createElement("input");
  second.type = "text";
  second.className = kind === "input" ? "port-from" : "port-hook";
  second.placeholder = kind === "input" ? "from (e.g. orchestrator)" : "hook (blank = internal only)";
  second.value = kind === "input" ? (port?.from ?? "") : (port?.hook ?? "");
  row.appendChild(second);

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "remove";
  remove.textContent = "✕";
  remove.title = `Remove this ${kind}`;
  remove.addEventListener("click", () => row.remove());
  row.appendChild(remove);

  return row;
}

/**
 * Renders the edit form for `block` into the detail panel and wires its Save button to the
 * validated POST /api/blocks/:filename path (task #21). Only the fields exposed here (kind,
 * purpose, inputs, outputs) are editable in this v1 -- requires/gates/loop/escalation and hook
 * renaming are preserved from the original block untouched (hook generation/rename is task #22,
 * the .model field is task #23).
 */
function openDetail(block) {
  detailEl.hidden = false;
  detailEl.innerHTML = "";

  const heading = document.createElement("h2");
  heading.textContent = block.id;
  detailEl.appendChild(heading);

  const kindSelect = document.createElement("select");
  for (const k of ["working", "testing"]) {
    const opt = document.createElement("option");
    opt.value = k;
    opt.textContent = k;
    if (k === block.kind) opt.selected = true;
    kindSelect.appendChild(opt);
  }
  detailEl.appendChild(field("Kind", kindSelect));

  const purposeInput = document.createElement("textarea");
  purposeInput.value = block.purpose ?? "";
  detailEl.appendChild(field("Purpose", purposeInput));

  const inputsLabel = document.createElement("label");
  inputsLabel.textContent = "Inputs";
  detailEl.appendChild(inputsLabel);
  const inputsList = document.createElement("div");
  inputsList.dataset.role = "inputs-list";
  for (const p of block.inputs) inputsList.appendChild(portRow("input", p));
  detailEl.appendChild(inputsList);
  const addInput = document.createElement("button");
  addInput.type = "button";
  addInput.className = "add-port";
  addInput.textContent = "+ add input";
  addInput.addEventListener("click", () => inputsList.appendChild(portRow("input")));
  detailEl.appendChild(addInput);

  const outputsLabel = document.createElement("label");
  outputsLabel.textContent = "Outputs";
  detailEl.appendChild(outputsLabel);
  const outputsList = document.createElement("div");
  outputsList.dataset.role = "outputs-list";
  for (const p of block.outputs) outputsList.appendChild(portRow("output", p));
  detailEl.appendChild(outputsList);
  const addOutput = document.createElement("button");
  addOutput.type = "button";
  addOutput.className = "add-port";
  addOutput.textContent = "+ add output";
  addOutput.addEventListener("click", () => outputsList.appendChild(portRow("output")));
  detailEl.appendChild(addOutput);

  const actions = document.createElement("div");
  actions.className = "row-actions";
  const saveBtn = document.createElement("button");
  saveBtn.className = "primary";
  saveBtn.textContent = "Save";
  const closeBtn = document.createElement("button");
  closeBtn.textContent = "Close";
  closeBtn.addEventListener("click", () => { detailEl.hidden = true; detailEl.innerHTML = ""; });
  actions.appendChild(saveBtn);
  actions.appendChild(closeBtn);
  detailEl.appendChild(actions);

  saveBtn.addEventListener("click", async () => {
    const inputs = [...inputsList.querySelectorAll('[data-role="input-row"]')]
      .map((row) => ({
        name: row.querySelector(".port-name").value.trim(),
        from: row.querySelector(".port-from").value.trim() || undefined,
      }))
      .filter((p) => p.name);
    const outputs = [...outputsList.querySelectorAll('[data-role="output-row"]')]
      .map((row) => ({
        name: row.querySelector(".port-name").value.trim(),
        hook: row.querySelector(".port-hook").value.trim() || null,
      }))
      .filter((p) => p.name);

    const candidate = {
      ...block,
      kind: kindSelect.value,
      purpose: purposeInput.value.trim(),
      inputs,
      outputs,
    };

    const filename = filenameById.get(block.id);
    const res = await fetch(`/api/blocks/${encodeURIComponent(filename)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(candidate),
    });
    const body = await res.json();

    const oldErrors = detailEl.querySelector(".save-errors");
    if (oldErrors) oldErrors.remove();
    const oldOk = detailEl.querySelector(".saved-ok");
    if (oldOk) oldOk.remove();

    if (res.ok) {
      const ok = document.createElement("div");
      ok.className = "saved-ok";
      ok.textContent = "Saved.";
      detailEl.appendChild(ok);
      await refresh();
    } else {
      const box = document.createElement("div");
      box.className = "save-errors";
      box.appendChild(text2("div", `${body.errors.length} validation error${body.errors.length === 1 ? "" : "s"} -- not saved`, ""));
      const list = document.createElement("ul");
      for (const e of body.errors) {
        const li = document.createElement("li");
        li.textContent = e;
        list.appendChild(li);
      }
      box.appendChild(list);
      detailEl.appendChild(box);
    }
  });
}

async function refresh() {
  const [blocksRes, graphRes, validateRes] = await Promise.all([
    fetch("/api/blocks").then((r) => r.json()),
    fetch("/api/graph").then((r) => r.json()),
    fetch("/api/validate").then((r) => r.json()),
  ]);
  filenameById = new Map(blocksRes.map((r) => [r.block.id, r.filename]));
  const blocks = blocksRes.map((r) => r.block);
  render(blocks, graphRes.edges, validateRes.errors);
}

refresh().catch((e) => { statusEl.textContent = `error: ${e.message}`; });
