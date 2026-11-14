import { randomUUID } from "node:crypto";

export type Rec = Record<string, unknown> & { id?: unknown; createdAt?: unknown; updatedAt?: unknown };

export function nowISO(): string { return new Date().toISOString(); }
export function uid(): string { return randomUUID(); }

// Stamps createdAt only on genuinely new records and always refreshes updatedAt — never
// invents a historical createdAt for a record that is being edited.
export function withTimestamps<T extends Rec>(record: T, isNew: boolean): T {
  const out: Rec = { ...record };
  if (isNew && !out.createdAt) out.createdAt = nowISO();
  out.updatedAt = nowISO();
  return out as T;
}

// Partial-edit-safe merge: incoming fields land ON TOP of the stored record, so fields the
// edit form doesn't expose (status, createdAt, ...) survive. createdAt is pinned explicitly so
// a client can't rewrite history by sending one.
export function mergeRecord(existingList: Rec[], incoming: Rec): { record: Rec; isNew: boolean } {
  const existing = existingList.find((x) => x.id === incoming.id);
  if (existing) {
    const merged: Rec = { ...existing, ...incoming, id: existing.id };
    if (existing.createdAt !== undefined) merged.createdAt = existing.createdAt;
    else delete merged.createdAt;
    return { record: withTimestamps(merged, false), isNew: false };
  }
  return { record: withTimestamps(incoming, true), isNew: true };
}
