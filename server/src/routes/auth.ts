// Sign-up, login, sessions, password reset and invitation acceptance. Everything under
// /api/auth is reachable without a session; handlers that need one check request.session.
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { Accounts } from "../accounts.js";
import { DomainError } from "../domain/state.js";
import type { Mailer } from "../mail.js";

export const SESSION_COOKIE = "impulse_session";
const SESSION_MAX_AGE = 30 * 24 * 60 * 60;

const Email = z.string().trim().email().max(254);
const Password = z.string().min(10, "Password must be at least 10 characters.").max(200);
const Name = z.string().trim().min(1, "Name is required.").max(100);

const SignupBody = z.object({ email: Email, password: Password, name: Name, organisationName: Name });
const LoginBody = z.object({ email: Email, password: z.string().min(1).max(200) });
const SwitchBody = z.object({ organisationId: z.string().uuid() });
const ForgotBody = z.object({ email: Email });
const ResetBody = z.object({ token: z.string().min(20).max(200), password: Password });
const InviteLookupBody = z.object({ token: z.string().min(20).max(200) });
const InviteAcceptBody = z.object({ token: z.string().min(20).max(200), name: Name.optional(), password: z.string().min(1).max(200) });

export interface AuthRouteOptions {
  accounts: Accounts;
  mailer: Mailer;
  publicUrl: string;
  cookieSecure: boolean;
  rateLimitMax: number;
}

export async function authRoutes(app: FastifyInstance, { accounts, mailer, publicUrl, cookieSecure, rateLimitMax }: AuthRouteOptions) {
  // Per-IP limit on every credential-handling route, to slow password guessing and mail abuse.
  const limited = { config: { rateLimit: { max: rateLimitMax, timeWindow: "1 minute" } } };

  const setSession = (reply: FastifyReply, token: string) =>
    reply.setCookie(SESSION_COOKIE, token, { path: "/", httpOnly: true, sameSite: "lax", secure: cookieSecure, maxAge: SESSION_MAX_AGE });
  const clearSession = (reply: FastifyReply) => reply.clearCookie(SESSION_COOKIE, { path: "/" });

  app.post("/api/auth/signup", limited, async (request, reply) => {
    const body = SignupBody.parse(request.body);
    const { userId, orgId } = await accounts.signup(body);
    await accounts.audit(orgId, userId, "signup");
    setSession(reply, await accounts.createSession(userId, orgId));
    return reply.code(201).send({ ok: true });
  });

  app.post("/api/auth/login", limited, async (request, reply) => {
    const body = LoginBody.parse(request.body);
    const user = await accounts.authenticate(body.email, body.password);
    if (!user) {
      await accounts.audit(null, null, "login_failed", { email: body.email.toLowerCase() });
      throw new DomainError(401, "Incorrect email or password.");
    }
    await accounts.audit(null, user.id, "login");
    setSession(reply, await accounts.createSession(user.id));
    return { ok: true };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token) await accounts.deleteSession(token);
    clearSession(reply);
    return { ok: true };
  });

  app.get("/api/auth/me", async (request) => {
    const s = request.session;
    if (!s) throw new DomainError(401, "Not signed in.");
    return {
      user: { id: s.userId, email: s.email, name: s.name },
      organisation: s.orgId ? { id: s.orgId, name: s.orgName } : null,
      role: s.role,
      organisations: await accounts.listOrganisations(s.userId),
    };
  });

  app.post("/api/auth/switch-organisation", async (request) => {
    const s = request.session;
    if (!s) throw new DomainError(401, "Not signed in.");
    const { organisationId } = SwitchBody.parse(request.body);
    await accounts.switchOrganisation(request.cookies[SESSION_COOKIE]!, s.userId, organisationId);
    return { ok: true };
  });

  // Always answers the same way, so the response never reveals whether an address has an account.
  app.post("/api/auth/forgot-password", limited, async (request) => {
    const { email } = ForgotBody.parse(request.body);
    const reset = await accounts.createPasswordReset(email);
    if (reset) {
      await mailer.send({
        to: reset.email,
        subject: "Reset your Impulse password",
        text: `Hi ${reset.name},\n\nUse this link to choose a new password. It works once and expires in 60 minutes.\n\n${publicUrl}/#/reset/${reset.token}\n\nIf you did not ask for this, you can ignore this email.`,
      });
    }
    return { ok: true };
  });

  app.post("/api/auth/reset-password", limited, async (request) => {
    const body = ResetBody.parse(request.body);
    const userId = await accounts.resetPassword(body.token, body.password);
    if (!userId) throw new DomainError(400, "This reset link is no longer valid. Request a new one.");
    await accounts.audit(null, userId, "password_reset");
    return { ok: true };
  });

  app.post("/api/auth/invitation/lookup", limited, async (request) => {
    const { token } = InviteLookupBody.parse(request.body);
    const invitation = await accounts.lookupInvitation(token);
    if (!invitation) throw new DomainError(404, "This invitation is no longer valid. Ask for a new one.");
    return invitation;
  });

  app.post("/api/auth/invitation/accept", limited, async (request, reply) => {
    const body = InviteAcceptBody.parse(request.body);
    const invitation = await accounts.lookupInvitation(body.token);
    if (invitation && !invitation.accountExists) Password.parse(body.password);
    const { userId, orgId, role } = await accounts.acceptInvitation(body.token, body);
    await accounts.audit(orgId, userId, "invitation_accepted", { role });
    setSession(reply, await accounts.createSession(userId, orgId));
    return { ok: true };
  });
}
