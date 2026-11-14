// Phase 3b: transactional Training Execution <-> Load Monitoring endpoints. Every route that
// touches both trainingExecutions and logs commits them in one SQLite transaction.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db, Store } from "../db.js";
import {
  buildLoadLogFromExecution, deleteTrainingExecutionSafely, enforceMissedUnlink, getLogicalExecutionDeleteSummary,
  isExecutionLoadLinkable, todayDateOnly, upsertAdHocExecution, upsertScheduledExecution, type Execution, type LoadLog,
} from "../domain/executions.js";
import { uid, withTimestamps } from "../domain/records.js";
import { DomainError } from "../domain/state.js";
import { readArray } from "./collections.js";

const DateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Patch = z.record(z.string(), z.any()).refine((p) => typeof p.status === "string", "patch.status is required");

const UpsertBody = z.discriminatedUnion("executionType", [
  z.object({
    executionType: z.literal("scheduled"),
    athleteId: z.string().min(1),
    assignmentId: z.string().min(1),
    date: DateOnly,
    sessionId: z.string().min(1),
    patch: Patch,
    // Only used when no execution exists yet; ignored (snapshot stays frozen) on updates.
    create: z.object({
      programId: z.string().min(1),
      weekNumber: z.number().int().nullable(),
      dayNumber: z.number().int().nullable(),
      sessionNameAtExecution: z.string(),
      prescriptionSnapshot: z.record(z.string(), z.unknown()),
    }).optional(),
  }),
  z.object({
    executionType: z.literal("ad_hoc"),
    existingId: z.string().min(1).nullish(),
    athleteId: z.string().min(1),
    patch: Patch,
    todayDateStr: DateOnly.optional(),
  }),
]);
const IdParams = z.object({ id: z.string().min(1) });
const DeleteQuery = z.object({ deleteLinkedLoad: z.enum(["true", "false"]).default("false") });

const executionsOf = (store: Store) => readArray(store, "trainingExecutions") as Execution[];
const logsOf = (store: Store) => readArray(store, "logs") as LoadLog[];
function requireExecution(executions: Execution[], id: string) {
  const e = executions.find((x) => x.id === id);
  if (!e) throw new DomainError(404, "Execution not found.");
  return e;
}

export async function executionRoutes(app: FastifyInstance, { db }: { db: Db }) {
  app.get("/api/executions", async (request) => db.withOrg(request.orgId, executionsOf));

  app.post("/api/executions/upsert", async (request, reply) => {
    const body = UpsertBody.parse(request.body);
    const result = await db.withOrg(request.orgId, (store) => {
      const executions = executionsOf(store);
      const athletes = readArray(store, "athletes");
      if (!athletes.some((a) => a.id === body.athleteId)) throw new DomainError(422, "Athlete not found.");

      let outcome;
      if (body.executionType === "scheduled") {
        const assignment = readArray(store, "programAssignments").find((a) => a.id === body.assignmentId);
        if (!assignment) throw new DomainError(422, "Program assignment not found.");
        if (body.create && assignment.programId !== body.create.programId) throw new DomainError(422, "programId does not match the assignment's program.");
        outcome = upsertScheduledExecution({ executions, ...body });
      } else {
        outcome = upsertAdHocExecution({
          executions, existingId: body.existingId, athleteId: body.athleteId, athleteExists: true,
          patch: body.patch, todayDateStr: body.todayDateStr || todayDateOnly(),
        });
      }
      if ("error" in outcome) throw new DomainError(422, outcome.error);

      const safe = enforceMissedUnlink(outcome.execution, outcome.executions, logsOf(store));
      store.write("trainingExecutions", safe.executions);
      if (safe.removedLogId) store.write("logs", safe.logs);
      return { execution: safe.execution, created: outcome.created, removedLinkedLoadId: safe.removedLogId };
    });
    return reply.code(result.created ? 201 : 200).send(result);
  });

  // saveExecutionToLoad: creates or refreshes the linked log, and sets the forward link, atomically.
  app.post("/api/executions/:id/link-load", async (request) => {
    const { id } = IdParams.parse(request.params);
    return db.withOrg(request.orgId, (store) => {
      const executions = executionsOf(store);
      const logs = logsOf(store);
      const execution = requireExecution(executions, id);
      const linkability = isExecutionLoadLinkable(execution);
      if (!linkability.valid) throw new DomainError(422, linkability.error!);
      const existingLog = execution.linkedLoadLogId ? logs.find((l) => l.id === execution.linkedLoadLogId) || null : null;
      const logId = existingLog ? existingLog.id : uid();
      const log = buildLoadLogFromExecution(execution, existingLog, logId);
      store.write("logs", existingLog ? logs.map((l) => (l.id === logId ? log : l)) : [log, ...logs]);
      const updated = withTimestamps({ ...execution, linkedLoadLogId: logId }, false);
      store.write("trainingExecutions", executions.map((e) => (e.id === id ? updated : e)));
      return { execution: updated, log };
    });
  });

  // removeExecutionLinkedLoad: deletes the linked log and clears the forward link atomically.
  app.delete("/api/executions/:id/link-load", async (request) => {
    const { id } = IdParams.parse(request.params);
    return db.withOrg(request.orgId, (store) => {
      const executions = executionsOf(store);
      const execution = requireExecution(executions, id);
      const removedLogId = execution.linkedLoadLogId || null;
      if (removedLogId) store.write("logs", logsOf(store).filter((l) => l.id !== removedLogId));
      const updated = withTimestamps({ ...execution, linkedLoadLogId: null }, false);
      store.write("trainingExecutions", executions.map((e) => (e.id === id ? updated : e)));
      return { execution: updated, removedLogId };
    });
  });

  app.get("/api/executions/:id/delete-summary", async (request) => {
    const { id } = IdParams.parse(request.params);
    return db.withOrg(request.orgId, (store) => {
      const executions = executionsOf(store);
      requireExecution(executions, id);
      return getLogicalExecutionDeleteSummary(id, executions, logsOf(store));
    });
  });

  app.delete("/api/executions/:id", async (request) => {
    const { id } = IdParams.parse(request.params);
    const { deleteLinkedLoad } = DeleteQuery.parse(request.query);
    return db.withOrg(request.orgId, (store) => {
      const result = deleteTrainingExecutionSafely(id, deleteLinkedLoad === "true", executionsOf(store), logsOf(store));
      if ("error" in result) throw new DomainError(404, result.error);
      store.write("trainingExecutions", result.executions);
      store.write("logs", result.logs);
      return { ok: true, ...result.summary, linkedLoadsDeleted: deleteLinkedLoad === "true" };
    });
  });
}
