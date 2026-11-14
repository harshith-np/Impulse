// Training Execution <-> Load Monitoring domain logic, ported from App.jsx. Every function is
// pure over arrays; the routes load the arrays, call these, and persist inside one transaction.
import { nowISO, uid, withTimestamps, type Rec } from "./records.js";

export type Execution = Rec & {
  id: string; athleteId: string; date: string; status?: string; executionType?: string;
  assignmentId?: string | null; sessionId?: string | null; linkedLoadLogId?: string | null;
  sessionRPE?: number | null; durationMinutes?: number | null; prescriptionSnapshot?: unknown;
};
export type LoadLog = Rec & { id: string; trainingExecutionId?: string | null };

export const RECOGNIZED_EXECUTION_STATUSES = ["in_progress", "completed", "partial", "modified", "missed"];
export const NEW_WRITE_EXECUTION_STATUSES = ["in_progress", "completed", "partial", "missed"];
export const VALID_MISSED_REASON_IDS = new Set(["illness", "injury", "travel", "competition", "schedule_conflict", "coach_decision", "personal", "other"]);

export const load = (rpe: unknown, dur: unknown) => (Number(rpe) || 0) * (Number(dur) || 0);

export function buildTrainingExecutionKey(athleteId: unknown, assignmentId: unknown, date: unknown, sessionId: unknown) {
  return `${athleteId}|${assignmentId}|${date}|${sessionId}`;
}
export function getTrainingExecutionType(e: Partial<Execution> | null | undefined) {
  return e?.executionType === "ad_hoc" ? "ad_hoc" : "scheduled";
}
export function buildTrainingExecutionRecordKey(e: Execution) {
  if (getTrainingExecutionType(e) === "ad_hoc") return `ad_hoc|${e.id}`;
  return `scheduled|${buildTrainingExecutionKey(e.athleteId, e.assignmentId, e.date, e.sessionId)}`;
}
export function resolveCanonicalExecution(executions: Execution[], athleteId: string, assignmentId: string, date: string, sessionId: string): Execution | null {
  const key = buildTrainingExecutionKey(athleteId, assignmentId, date, sessionId);
  const candidates = executions.filter((e) => getTrainingExecutionType(e) === "scheduled" && buildTrainingExecutionKey(e.athleteId, e.assignmentId, e.date, e.sessionId) === key);
  if (candidates.length <= 1) return candidates[0] || null;
  return [...candidates].sort((a, b) => {
    const au = String(a.updatedAt || ""), bu = String(b.updatedAt || "");
    if (au !== bu) return au < bu ? 1 : -1;
    return String(a.createdAt || "") < String(b.createdAt || "") ? 1 : -1;
  })[0];
}

export function isMissedReasonValid(r: unknown) { return typeof r === "string" && VALID_MISSED_REASON_IDS.has(r); }
export function isDiscomfortRequiredAndMissing(status: unknown, discomfort: unknown) {
  return (status === "completed" || status === "partial") && discomfort == null;
}
export function isStatusWriteAllowed(patchStatus: unknown, existing: Execution | null) {
  if (typeof patchStatus === "string" && NEW_WRITE_EXECUTION_STATUSES.includes(patchStatus)) return true;
  return !!(existing && existing.status === "modified" && patchStatus === "modified");
}
function isValidOptionalNonNegative(value: unknown) {
  if (value == null || String(value).trim() === "") return true;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0;
}
export function isValidCalendarDateOnlyString(str: unknown) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof str === "string" ? str : "");
  if (!m) return false;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return day <= [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

type Patch = Record<string, any>;
type Fail = { error: string };
type Ok = { execution: Execution; executions: Execution[]; created: boolean };

// Scheduled upsert. Identity and prescriptionSnapshot are NEVER taken from the patch on update —
// the existing record's values are re-asserted, so history can't be rewritten. On create, the
// caller-supplied `create` block (built by the UI's buildPrescriptionSnapshot, which needs the
// program + 1RM resolution engine) is frozen as-is from that moment on.
export function upsertScheduledExecution(args: {
  executions: Execution[]; athleteId: string; assignmentId: string; date: string; sessionId: string; patch: Patch;
  create?: { programId: string; weekNumber: number | null; dayNumber: number | null; sessionNameAtExecution: string; prescriptionSnapshot: unknown };
}): Ok | Fail {
  const { executions, athleteId, assignmentId, date, sessionId, patch, create } = args;
  const existing = resolveCanonicalExecution(executions, athleteId, assignmentId, date, sessionId);
  if (!patch || !isStatusWriteAllowed(patch.status, existing)) return { error: "A valid status is required." };
  const discomfortInput = patch.discomfort !== undefined ? patch.discomfort : (existing ? existing.discomfort : null);
  if (patch.status === "missed") {
    if (!isMissedReasonValid(patch.missedReason)) return { error: "A reason is required to mark this session Missed." };
  } else if (isDiscomfortRequiredAndMissing(patch.status, discomfortInput)) {
    return { error: "Please answer whether there was any discomfort during this session." };
  }
  const pick = (k: string, fallback: unknown) => (patch[k] !== undefined ? patch[k] : existing ? existing[k] : fallback);
  const editable = {
    status: patch.status,
    exerciseExecutions: pick("exerciseExecutions", []),
    coachNotes: pick("coachNotes", ""),
    sessionRPE: pick("sessionRPE", null),
    durationMinutes: pick("durationMinutes", null),
    linkedLoadLogId: existing ? existing.linkedLoadLogId ?? null : null, // links change only via link-load endpoints
    discomfort: patch.status === "missed" ? null : discomfortInput,
    missedReason: patch.status === "missed" ? patch.missedReason : null,
  };
  if (existing) {
    const updated = withTimestamps({
      ...existing, ...editable,
      id: existing.id, athleteId: existing.athleteId, assignmentId: existing.assignmentId, programId: existing.programId,
      date: existing.date, weekNumber: existing.weekNumber, dayNumber: existing.dayNumber,
      sessionId: existing.sessionId, sessionNameAtExecution: existing.sessionNameAtExecution,
      prescriptionSnapshot: existing.prescriptionSnapshot, createdAt: existing.createdAt,
    } as Execution, false);
    return { execution: updated, executions: executions.map((e) => (e.id === existing.id ? updated : e)), created: false };
  }
  if (!create) return { error: "No execution exists for this session yet; a `create` block (programId, weekNumber, dayNumber, sessionNameAtExecution, prescriptionSnapshot) is required." };
  const created = withTimestamps({
    id: uid(), athleteId, assignmentId, programId: create.programId, date,
    weekNumber: create.weekNumber, dayNumber: create.dayNumber, sessionId,
    sessionNameAtExecution: create.sessionNameAtExecution, prescriptionSnapshot: create.prescriptionSnapshot,
    ...editable,
  } as Execution, true);
  return { execution: created, executions: [created, ...executions], created: true };
}

export function upsertAdHocExecution(args: { executions: Execution[]; existingId?: string | null; athleteId: string; athleteExists: boolean; patch: Patch; todayDateStr: string }): Ok | Fail {
  const { executions, existingId, athleteId, athleteExists, patch, todayDateStr } = args;
  let existing: Execution | null = null;
  if (existingId) {
    existing = executions.find((e) => e.id === existingId) || null;
    if (!existing) return { error: "Ad Hoc Training record not found." };
    if (getTrainingExecutionType(existing) !== "ad_hoc") return { error: "Cannot edit a scheduled execution as Ad Hoc Training." };
    if (existing.athleteId !== athleteId) return { error: "Ad Hoc Training athlete cannot be changed." };
  }
  if (!athleteExists) return { error: "Athlete not found." };
  if (!isValidCalendarDateOnlyString(patch.date)) return { error: "A valid date is required." };
  if (todayDateStr && patch.date > todayDateStr) return { error: "Ad Hoc Training date cannot be in the future." };
  if (!patch.sessionNameAtExecution || !String(patch.sessionNameAtExecution).trim()) return { error: "A session name is required." };
  if (!NEW_WRITE_EXECUTION_STATUSES.includes(patch.status)) return { error: "A valid status is required." };
  if (patch.status === "missed") {
    if (!isMissedReasonValid(patch.missedReason)) return { error: "A reason is required to mark this session Missed." };
  } else if (isDiscomfortRequiredAndMissing(patch.status, patch.discomfort)) {
    return { error: "Please answer whether there was any discomfort during this session." };
  }
  if (patch.sessionRPE != null) {
    const n = Number(patch.sessionRPE);
    if (!Number.isFinite(n) || n < 0 || n > 10) return { error: "Session RPE must be between 0 and 10." };
  }
  if (patch.durationMinutes != null) {
    const n = Number(patch.durationMinutes);
    if (!Number.isFinite(n) || n <= 0) return { error: "Duration must be a positive number." };
  }
  for (const ex of patch.exerciseExecutions || []) {
    for (const s of ex.completedSets || []) {
      if (!isValidOptionalNonNegative(s.reps)) return { error: "Reps must be zero or greater." };
      if ("kg" in s && !isValidOptionalNonNegative(s.kg)) return { error: "Load must be zero or greater." };
      if (s.rpe != null && s.rpe !== "") {
        const n = Number(s.rpe);
        if (!Number.isFinite(n) || n < 0 || n > 10) return { error: "Set RPE must be between 0 and 10." };
      }
      if (s.objective && s.objective.type && s.objective.type !== "none" && "value" in s.objective && !isValidOptionalNonNegative(s.objective.value)) {
        return { error: "Objective values must be zero or greater." };
      }
    }
  }
  const missed = patch.status === "missed";
  const editable = {
    status: patch.status,
    sessionNameAtExecution: patch.sessionNameAtExecution,
    date: patch.date,
    exerciseExecutions: missed ? [] : patch.exerciseExecutions || [],
    coachNotes: patch.coachNotes || "",
    sessionRPE: missed ? null : patch.sessionRPE ?? null,
    durationMinutes: missed ? null : patch.durationMinutes ?? null,
    discomfort: missed ? null : patch.discomfort ?? null,
    missedReason: missed ? patch.missedReason : null,
    linkedLoadLogId: existing ? existing.linkedLoadLogId ?? null : null,
  };
  const nulledScheduledFields = { assignmentId: null, programId: null, sessionId: null, weekNumber: null, dayNumber: null, prescriptionSnapshot: null };
  if (existing) {
    const updated = withTimestamps({ ...existing, ...editable, id: existing.id, executionType: "ad_hoc", athleteId: existing.athleteId, createdAt: existing.createdAt, ...nulledScheduledFields } as Execution, false);
    return { execution: updated, executions: executions.map((e) => (e.id === existing!.id ? updated : e)), created: false };
  }
  const created = withTimestamps({ id: uid(), executionType: "ad_hoc", athleteId, ...nulledScheduledFields, ...editable } as Execution, true);
  return { execution: created, executions: [created, ...executions], created: true };
}

// Missed conversion safety: a Missed execution must never keep a linked load. Applied after
// every upsert so status change + unlink commit together.
export function enforceMissedUnlink(execution: Execution, executions: Execution[], logs: LoadLog[]) {
  if (execution.status !== "missed" || !execution.linkedLoadLogId) return { execution, executions, logs, removedLogId: null as string | null };
  const removedLogId = execution.linkedLoadLogId;
  const next = withTimestamps({ ...execution, linkedLoadLogId: null }, false);
  return {
    execution: next,
    executions: executions.map((e) => (e.id === next.id ? next : e)),
    logs: logs.filter((l) => l.id !== removedLogId),
    removedLogId,
  };
}

export function isExecutionLoadLinkable(e: Execution) {
  if (!["completed", "partial", "modified"].includes(String(e.status))) {
    return { valid: false, error: "Only Completed or Partially Completed sessions (or legacy Modified records) can be sent to Load Monitoring." };
  }
  const rpe = e.sessionRPE, duration = e.durationMinutes;
  if (rpe == null || duration == null) return { valid: false, error: "Add Session RPE and duration to create a Load Monitoring entry." };
  if (!(rpe >= 1 && rpe <= 10) || !(duration > 0)) return { valid: false, error: "A Load Monitoring entry requires Session RPE from 1 to 10 and a positive duration." };
  return { valid: true, error: null };
}

export function buildLoadLogFromExecution(e: Execution, existingLog: LoadLog | null, newId: string): LoadLog {
  const base = {
    id: existingLog ? existingLog.id : newId,
    athleteId: e.athleteId, date: e.date, rpe: e.sessionRPE, duration: e.durationMinutes,
    load: load(e.sessionRPE, e.durationMinutes),
    notes: existingLog ? existingLog.notes : (e.sessionNameAtExecution || ""),
    trainingExecutionId: e.id,
  };
  return existingLog
    ? withTimestamps({ ...existingLog, ...base, createdAt: existingLog.createdAt }, false)
    : withTimestamps(base as LoadLog, true);
}

export function getLogicalExecutionDeleteSummary(executionId: string, executions: Execution[], logs: LoadLog[]) {
  const execution = executions.find((e) => e.id === executionId);
  if (!execution) return { candidateCount: 0, candidateIds: [] as string[], linkedLoadIds: [] as string[], linkedLoadCount: 0 };
  const recordKey = buildTrainingExecutionRecordKey(execution);
  const candidateIds = new Set(executions.filter((e) => buildTrainingExecutionRecordKey(e) === recordKey).map((e) => e.id));
  const discovered = new Set<string>();
  executions.forEach((e) => { if (candidateIds.has(e.id) && e.linkedLoadLogId) discovered.add(e.linkedLoadLogId); });
  logs.forEach((l) => { if (l.trainingExecutionId && candidateIds.has(l.trainingExecutionId)) discovered.add(l.id); });
  const linkedLoadIds = [...discovered].filter((id) => logs.some((l) => l.id === id));
  return { candidateCount: candidateIds.size, candidateIds: [...candidateIds], linkedLoadIds, linkedLoadCount: linkedLoadIds.length };
}

// Deletes every raw record sharing the logical identity; linked loads are deleted or, if kept,
// have only their backlink cleared (a load whose backlink is already stale is left untouched).
export function deleteTrainingExecutionSafely(executionId: string, deleteLinkedLoad: boolean, executions: Execution[], logs: LoadLog[]) {
  if (!executions.some((e) => e.id === executionId)) return { error: "Execution not found." } as Fail;
  const summary = getLogicalExecutionDeleteSummary(executionId, executions, logs);
  const candidateIds = new Set(summary.candidateIds);
  const linked = new Set(summary.linkedLoadIds);
  let nextLogs = logs;
  if (linked.size) {
    nextLogs = deleteLinkedLoad
      ? logs.filter((l) => !linked.has(l.id))
      : logs.map((l) => (linked.has(l.id) && l.trainingExecutionId && candidateIds.has(l.trainingExecutionId) ? withTimestamps({ ...l, trainingExecutionId: null }, false) : l));
  }
  return { executions: executions.filter((e) => !candidateIds.has(e.id)), logs: nextLogs, summary };
}

export function todayDateOnly(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
export { nowISO };
