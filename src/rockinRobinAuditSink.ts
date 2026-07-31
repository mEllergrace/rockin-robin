import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { appendAudit, alertsFrom, verifyChain, type Alert, type AuditEntry, type ChainVerdict } from "./rockinRobinAudit.ts";

/**
 * The LOG-03 collector — the piece that turns a library into monitoring.
 *
 * `rockinRobinAudit.ts` could already chain entries and decide what deserves an alert, but
 * nothing kept them: no continuous record existed, and `ls /var/log` on the container host
 * showed no agent-specific logs at all. Classification with nothing collecting is a library,
 * not monitoring.
 *
 * **This is the only module in `src/` that touches the filesystem.** That is deliberate — the
 * chain and alert logic stay pure and independently testable, and all IO risk is confined here.
 *
 * Format is JSON-lines: one entry per line. Chosen so the record is greppable and diffable, and
 * so a crash mid-write damages one line rather than the file — an audit log that can be lost
 * wholesale to a power cut is not much of an audit log.
 */

export interface LoadedLog {
  entries: AuditEntry[];
  chain: ChainVerdict;
  /** True when the last line was partial — a write interrupted by a crash. The intact prefix
   * is still returned, because everything before the tear is still evidence. */
  truncated: boolean;
}

export function loadAuditLog(path: string): LoadedLog {
  if (!existsSync(path)) {
    // A first run is not an error. Reporting one would train people to ignore the log.
    return { entries: [], chain: { intact: true }, truncated: false };
  }
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);

  const entries: AuditEntry[] = [];
  let truncated = false;
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line) as AuditEntry);
    } catch {
      // Only a torn FINAL line is recoverable. A malformed line in the middle means something
      // other than a crash happened, and that is the chain's problem to report, not ours to paper over.
      truncated = true;
      break;
    }
  }
  return { entries, chain: verifyChain(entries), truncated };
}

/**
 * Append one event, chained to whatever is already on disk.
 *
 * **Refuses to append onto a broken chain.** This is the important behaviour: if writing were
 * allowed to continue, new valid-looking entries would pile on top of an edited record and the
 * break would scroll out of view — the tampering would be laundered by the very log meant to
 * reveal it. Better to fail loudly and make someone look.
 */
export function recordEvent(path: string, event: Omit<AuditEntry, "seq" | "prevHash" | "hash">): AuditEntry {
  const { entries, chain, truncated } = loadAuditLog(path);
  if (!chain.intact) {
    throw new Error(
      `refusing to append to a tampered audit log at ${path}: ${chain.reason ?? "chain broken"} ` +
        `(entry ${chain.brokenAt}). Appending would bury the break under new entries. ` +
        `Preserve this file and investigate before recording anything further.`,
    );
  }
  if (truncated) {
    throw new Error(
      `refusing to append to a truncated audit log at ${path}: the final record is partial, ` +
        `so a new entry would chain onto an incomplete predecessor. Repair or archive it first.`,
    );
  }

  const next = appendAudit(entries, event);
  const written = next[next.length - 1];
  mkdirSync(dirname(path), { recursive: true });
  // One whole record per append, newline-terminated, so a reader never observes half an entry.
  appendFileSync(path, JSON.stringify(written) + "\n", "utf8");
  return written;
}

/** Everything a human should look at, including a tamper alert if the file itself is suspect. */
export function pendingAlerts(path: string): Alert[] {
  return alertsFrom(loadAuditLog(path).entries);
}
