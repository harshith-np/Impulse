// Organisation and member management. All routes need a session; changes need the owner role.
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ROLES, type Accounts, type Role } from "../accounts.js";
import { DomainError } from "../domain/state.js";
import type { Mailer } from "../mail.js";
import { SESSION_COOKIE } from "./auth.js";

const Name = z.string().trim().min(1, "Name is required.").max(100);
const RoleSchema = z.enum(ROLES as [Role, ...Role[]]);
const InviteBody = z.object({ email: z.string().trim().email().max(254), role: RoleSchema });
const RoleBody = z.object({ role: RoleSchema });
const IdParams = z.object({ id: z.string().uuid() });

export async function orgRoutes(app: FastifyInstance, { accounts, mailer, publicUrl }: { accounts: Accounts; mailer: Mailer; publicUrl: string }) {
  // The session is guaranteed by the global guard; these narrow it to "has an organisation" / "is owner".
  const member = (request: FastifyRequest) => {
    const s = request.session!;
    if (!s.orgId || !s.role) throw new DomainError(403, "You do not belong to an organisation yet.");
    return { ...s, orgId: s.orgId, role: s.role };
  };
  const owner = (request: FastifyRequest) => {
    const s = member(request);
    if (s.role !== "owner") throw new DomainError(403, "Only an owner can do this.");
    return s;
  };

  app.get("/api/org", async (request) => {
    const s = member(request);
    return {
      organisation: { id: s.orgId, name: s.orgName },
      role: s.role,
      members: await accounts.members(s.orgId),
      invitations: s.role === "owner" ? await accounts.pendingInvitations(s.orgId) : [],
    };
  });

  // Any signed-in user may start a new organisation; they become its owner and switch to it.
  app.post("/api/org", async (request, reply) => {
    const s = request.session!;
    const { name } = z.object({ name: Name }).parse(request.body);
    const orgId = await accounts.createOrganisation(s.userId, name);
    await accounts.switchOrganisation(request.cookies[SESSION_COOKIE]!, s.userId, orgId);
    await accounts.audit(orgId, s.userId, "organisation_created");
    return reply.code(201).send({ ok: true, organisationId: orgId });
  });

  app.patch("/api/org", async (request) => {
    const s = owner(request);
    const { name } = z.object({ name: Name }).parse(request.body);
    await accounts.renameOrganisation(s.orgId, name);
    return { ok: true };
  });

  // Deletes the organisation and every record in it. The caller must type the organisation's
  // name, so it cannot happen by a stray click or request.
  app.delete("/api/org", async (request) => {
    const s = owner(request);
    const { confirmName } = z.object({ confirmName: z.string() }).parse(request.body ?? {});
    if (confirmName.trim() !== s.orgName) throw new DomainError(400, "Type the organisation's exact name to confirm.");
    await accounts.audit(s.orgId, s.userId, "organisation_deleted", { name: s.orgName });
    await accounts.deleteOrganisation(s.orgId);
    return { ok: true };
  });

  app.post("/api/org/invitations", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    const s = owner(request);
    const body = InviteBody.parse(request.body);
    const invitation = await accounts.invite(s.orgId, body.email, body.role, s.userId);
    await mailer.send({
      to: invitation.email,
      subject: `${s.name} invited you to ${s.orgName} on Impulse`,
      text: `${s.name} invited you to join "${s.orgName}" on Impulse as ${body.role}.\n\nAccept the invitation here (valid for 7 days):\n\n${publicUrl}/#/invite/${invitation.token}`,
    });
    await accounts.audit(s.orgId, s.userId, "member_invited", { email: invitation.email, role: body.role });
    return reply.code(201).send({ ok: true, id: invitation.id });
  });

  app.delete("/api/org/invitations/:id", async (request) => {
    const s = owner(request);
    await accounts.revokeInvitation(s.orgId, IdParams.parse(request.params).id);
    return { ok: true };
  });

  app.patch("/api/org/members/:id", async (request) => {
    const s = owner(request);
    const { id } = IdParams.parse(request.params);
    const { role } = RoleBody.parse(request.body);
    await accounts.setRole(s.orgId, id, role);
    await accounts.audit(s.orgId, s.userId, "member_role_changed", { member: id, role });
    return { ok: true };
  });

  // Owners remove anyone; any member may remove themself (leave). The last owner can do neither.
  app.delete("/api/org/members/:id", async (request) => {
    const s = member(request);
    const { id } = IdParams.parse(request.params);
    if (id !== s.userId && s.role !== "owner") throw new DomainError(403, "Only an owner can do this.");
    await accounts.removeMember(s.orgId, id);
    await accounts.audit(s.orgId, s.userId, "member_removed", { member: id });
    return { ok: true };
  });
}
