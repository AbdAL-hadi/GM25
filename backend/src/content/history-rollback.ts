import type { Document } from "mongodb";
import {
  historyHash,
  historyKey,
  historyKinds,
  type HistoryKind,
  type HistoryRows,
} from "./history-data.js";

export type HistoryChange = {
  kind: HistoryKind;
  key: string;
  before: Document | null;
  after: Document | null;
};

export function captureHistoryChanges(before: HistoryRows, after: HistoryRows): HistoryChange[] {
  const changes: HistoryChange[] = [];
  for (const kind of historyKinds) {
    const old = new Map(before[kind].map((row) => [historyKey(kind, row), row]));
    const next = new Map(after[kind].map((row) => [historyKey(kind, row), row]));
    for (const key of new Set([...old.keys(), ...next.keys()])) {
      const previous = old.get(key) ?? null,
        current = next.get(key) ?? null;
      if (historyHash(previous) !== historyHash(current))
        changes.push({ kind, key, before: previous, after: current });
    }
  }
  return changes;
}

// Rehearses guarded replay onto a shadow of the previous store. This is deliberately not a SQL writer.
export function reconcileHistoryChanges(previous: HistoryRows, changes: HistoryChange[]) {
  const indexed = Object.fromEntries(
    historyKinds.map((kind) => [
      kind,
      new Map(previous[kind].map((item) => [historyKey(kind, item), item])),
    ]),
  ) as Record<HistoryKind, Map<string, Document>>;
  const conflicts: { kind: HistoryKind; key: string }[] = [];
  const pending: HistoryChange[] = [];
  let alreadyApplied = 0;
  const seen = new Set<string>();
  for (const change of changes) {
    const { kind, key, before, after } = change;
    const address = `${kind}:${key}`;
    if (
      seen.has(address) ||
      (after && historyKey(kind, after) !== key) ||
      (before && historyKey(kind, before) !== key)
    ) {
      conflicts.push({ kind, key });
      continue;
    }
    seen.add(address);
    const current = indexed[kind].get(key) ?? null;
    if (historyHash(current) === historyHash(after)) alreadyApplied++;
    else if (historyHash(current) === historyHash(before)) pending.push(change);
    else conflicts.push({ kind, key });
  }
  if (conflicts.length) return { rows: previous, applied: 0, alreadyApplied, conflicts };
  for (const { kind, key, after } of pending) {
    if (after) indexed[kind].set(key, after);
    else indexed[kind].delete(key);
  }
  const rows = Object.fromEntries(
    historyKinds.map((kind) => [kind, [...indexed[kind].values()]]),
  ) as HistoryRows;
  return { rows, applied: pending.length, alreadyApplied, conflicts };
}
