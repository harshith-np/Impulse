// Users, organisations, memberships, sessions, invitations and password resets.
import crypto from "node:crypto";
import { promisify } from "node:util";
import type pg from "pg";
import { DomainError } from "./domain/state.js";

export type Role = "owner" | "coach" | "viewer";
export const ROLES: readonly Role[] = ["owner", "coach", "viewer"];

export interface SessionContext {
  userId: string;
  email: string;
  name: string;
  orgId: string | null;
  orgName: string | null;
  role: Role | null;
}

const SESSION_DAYS = 30;
const INVITATION_DAYS = 7;
const RESET_MINUTES = 60;

// ---------- tokens ----------
export const newToken = () => crypto.randomBytes(32).toString("base64url");
export const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
export const normaliseEmail = (email: string) => email.trim().toLowerCase();

// ---------- passwords (scrypt, parameters stored with the hash so they can be raised later) ----------
const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number, opts: crypto.ScryptOptions) => Promise<Buffer>;
const SCRYPT = { N: 2 ** 15, r: 8, p: 3 };

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 32, { ...SCRYPT, maxmem: 128 * 1024 * 1024 });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, N, r, p, salt, hash] = stored.split("$");
  if (scheme !== "scrypt") return false;
  const expected = Buffer.from(hash, "base64");
  const key = await scrypt(password, Buffer.from(salt, "base64"), expected.length, { N: Number(N), r: Number(r), p: Number(p), maxmem: 128 * 1024 * 1024 });
  return crypto.timingSafeEqual(key, expected);
}
// Verified against when the email is unknown, so login takes the same time either way.
const DUMMY_HASH = hashPassword("impulse-dummy-password");

export type Accounts = ReturnType<typeof createAccounts>;

export function createAccounts(pool: pg.Pool) {
  async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function insertUser(c: pg.PoolClient, email: string, name: string, password: string): Promise<string> {
    try {
      const r = await c.query<{ id: string }>("INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id", [email, name, await hashPassword(password)]);
      return r.rows[0].id;
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new DomainError(409, "An account with this email already exists.");
      throw err;
    }
  }

  // Guards the rule that an organisation always keeps at least one owner. Locks the owner rows
  // so two concurrent demotions cannot both pass the check.
  async function assertNotLastOwner(c: pg.PoolClient, orgId: string, userId: string) {
    const owners = await c.query<{ user_id: string }>("SELECT user_id FROM memberships WHERE organisation_id = $1 AND role = 'owner' FOR UPDATE", [orgId]);
    if (owners.rows.length === 1 && owners.rows[0].user_id === userId) {
      throw new DomainError(409, "An organisation must keep at least one owner. Make someone else an owner first.");
    }
  }

  return {
    async audit(orgId: string | null, userId: string | null, action: string, detail?: unknown) {
      await pool.query("INSERT INTO audit_log (organisation_id, user_id, action, detail) VALUES ($1, $2, $3, $4)", [orgId, userId, action, detail === undefined ? null : JSON.stringify(detail)]);
    },

    // ---------- sign-up / login ----------
    signup(input: { email: string; name: string; password: string; organisationName: string }) {
      return tx(async (c) => {
        const userId = await insertUser(c, normaliseEmail(input.email), input.name.trim(), input.password);
        const org = await c.query<{ id: string }>("INSERT INTO organisations (name) VALUES ($1) RETURNING id", [input.organisationName.trim()]);
        await c.query("INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1, $2, 'owner')", [org.rows[0].id, userId]);
        return { userId, orgId: org.rows[0].id };
      });
    },

    async authenticate(email: string, password: string): Promise<{ id: string } | null> {
      const r = await pool.query<{ id: string; password_hash: string }>("SELECT id, password_hash FROM users WHERE email = $1", [normaliseEmail(email)]);
      const user = r.rows[0];
      const ok = await verifyPassword(password, user ? user.password_hash : await DUMMY_HASH);
      return user && ok ? { id: user.id } : null;
    },

    // ---------- sessions ----------
    async createSession(userId: string, orgId?: string | null): Promise<string> {
      let org = orgId ?? null;
      if (!org) {
        const m = await pool.query<{ organisation_id: string }>("SELECT organisation_id FROM memberships WHERE user_id = $1 ORDER BY created_at LIMIT 1", [userId]);
        org = m.rows[0]?.organisation_id ?? null;
      }
      const token = newToken();
      await pool.query(`INSERT INTO sessions (token_hash, user_id, organisation_id, expires_at) VALUES ($1, $2, $3, now() + make_interval(days => $4))`, [hashToken(token), userId, org, SESSION_DAYS]);
      return token;
    },

    async getSession(token: string): Promise<SessionContext | null> {
      const tokenHash = hashToken(token);
      const r = await pool.query<{ user_id: string; email: string; name: string; organisation_id: string | null; org_name: string | null; role: Role | null }>(`
        SELECT s.user_id, u.email, u.name, s.organisation_id, o.name AS org_name, m.role
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        LEFT JOIN memberships m ON m.organisation_id = s.organisation_id AND m.user_id = s.user_id
        LEFT JOIN organisations o ON o.id = m.organisation_id
        WHERE s.token_hash = $1 AND s.expires_at > now()`, [tokenHash]);
      const row = r.rows[0];
      if (!row) return null;
      const base = { userId: row.user_id, email: row.email, name: row.name };
      if (row.role) return { ...base, orgId: row.organisation_id, orgName: row.org_name, role: row.role };
      // The active organisation is gone or the user was removed from it: fall back to another
      // membership if there is one, otherwise the session has no organisation.
      const next = await pool.query<{ organisation_id: string; name: string; role: Role }>(`
        SELECT m.organisation_id, o.name, m.role FROM memberships m JOIN organisations o ON o.id = m.organisation_id
        WHERE m.user_id = $1 ORDER BY m.created_at LIMIT 1`, [row.user_id]);
      const fallback = next.rows[0];
      await pool.query("UPDATE sessions SET organisation_id = $2 WHERE token_hash = $1", [tokenHash, fallback?.organisation_id ?? null]);
      return fallback
        ? { ...base, orgId: fallback.organisation_id, orgName: fallback.name, role: fallback.role }
        : { ...base, orgId: null, orgName: null, role: null };
    },

    async deleteSession(token: string) {
      await pool.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
    },

    async listOrganisations(userId: string) {
      const r = await pool.query<{ id: string; name: string; role: Role }>(`
        SELECT o.id, o.name, m.role FROM memberships m JOIN organisations o ON o.id = m.organisation_id
        WHERE m.user_id = $1 ORDER BY o.name`, [userId]);
      return r.rows;
    },

    async switchOrganisation(token: string, userId: string, orgId: string) {
      const m = await pool.query("SELECT 1 FROM memberships WHERE organisation_id = $1 AND user_id = $2", [orgId, userId]);
      if (!m.rowCount) throw new DomainError(403, "You are not a member of that organisation.");
      await pool.query("UPDATE sessions SET organisation_id = $2 WHERE token_hash = $1", [hashToken(token), orgId]);
    },

    createOrganisation(userId: string, name: string) {
      return tx(async (c) => {
        const org = await c.query<{ id: string }>("INSERT INTO organisations (name) VALUES ($1) RETURNING id", [name.trim()]);
        await c.query("INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1, $2, 'owner')", [org.rows[0].id, userId]);
        return org.rows[0].id;
      });
    },

    // Permanently deletes the organisation and, through foreign keys, all its data, memberships
    // and invitations. Members' accounts remain; their sessions fall back to another organisation.
    async deleteOrganisation(orgId: string) {
      await pool.query("DELETE FROM organisations WHERE id = $1", [orgId]);
    },

    async renameOrganisation(orgId: string, name: string) {
      await pool.query("UPDATE organisations SET name = $2 WHERE id = $1", [orgId, name.trim()]);
    },

    // ---------- password reset ----------
    async createPasswordReset(email: string): Promise<{ token: string; email: string; name: string } | null> {
      const u = await pool.query<{ id: string; email: string; name: string }>("SELECT id, email, name FROM users WHERE email = $1", [normaliseEmail(email)]);
      const user = u.rows[0];
      if (!user) return null;
      const token = newToken();
      await pool.query("INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))", [hashToken(token), user.id, RESET_MINUTES]);
      return { token, email: user.email, name: user.name };
    },

    resetPassword(token: string, password: string): Promise<string | null> {
      return tx(async (c) => {
        const r = await c.query<{ user_id: string }>("UPDATE password_resets SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id", [hashToken(token)]);
        const userId = r.rows[0]?.user_id;
        if (!userId) return null;
        await c.query("UPDATE users SET password_hash = $2 WHERE id = $1", [userId, await hashPassword(password)]);
        // A reset signs the account out everywhere.
        await c.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
        return userId;
      });
    },

    // ---------- members & invitations ----------
    async members(orgId: string) {
      const r = await pool.query<{ userId: string; name: string; email: string; role: Role }>(`
        SELECT u.id AS "userId", u.name, u.email, m.role FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.organisation_id = $1 ORDER BY m.created_at`, [orgId]);
      return r.rows;
    },

    async pendingInvitations(orgId: string) {
      const r = await pool.query<{ id: string; email: string; role: Role; expiresAt: Date }>(`
        SELECT id, email, role, expires_at AS "expiresAt" FROM invitations
        WHERE organisation_id = $1 AND accepted_at IS NULL AND expires_at > now() ORDER BY created_at`, [orgId]);
      return r.rows;
    },

    async invite(orgId: string, email: string, role: Role, invitedBy: string) {
      const address = normaliseEmail(email);
      const existing = await pool.query("SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.organisation_id = $1 AND u.email = $2", [orgId, address]);
      if (existing.rowCount) throw new DomainError(409, "That person is already a member.");
      const token = newToken();
      // A fresh invitation replaces any earlier pending one for the same address.
      await pool.query("DELETE FROM invitations WHERE organisation_id = $1 AND email = $2 AND accepted_at IS NULL", [orgId, address]);
      const r = await pool.query<{ id: string }>(`
        INSERT INTO invitations (organisation_id, email, role, token_hash, invited_by, expires_at)
        VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) RETURNING id`, [orgId, address, role, hashToken(token), invitedBy, INVITATION_DAYS]);
      return { id: r.rows[0].id, token, email: address };
    },

    async revokeInvitation(orgId: string, id: string) {
      const r = await pool.query("DELETE FROM invitations WHERE organisation_id = $1 AND id = $2 AND accepted_at IS NULL", [orgId, id]);
      if (!r.rowCount) throw new DomainError(404, "Invitation not found.");
    },

    async lookupInvitation(token: string) {
      const r = await pool.query<{ email: string; role: Role; organisationName: string; accountExists: boolean }>(`
        SELECT i.email, i.role, o.name AS "organisationName",
               EXISTS (SELECT 1 FROM users u WHERE u.email = i.email) AS "accountExists"
        FROM invitations i JOIN organisations o ON o.id = i.organisation_id
        WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.expires_at > now()`, [hashToken(token)]);
      return r.rows[0] ?? null;
    },

    // Joins the invited address to the organisation. A new person supplies a name and password;
    // someone who already has an account must prove it with their existing password.
    acceptInvitation(token: string, input: { name?: string; password: string }) {
      return tx(async (c) => {
        const inv = await c.query<{ id: string; organisation_id: string; email: string; role: Role }>(`
          SELECT id, organisation_id, email, role FROM invitations
          WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > now() FOR UPDATE`, [hashToken(token)]);
        const invitation = inv.rows[0];
        if (!invitation) throw new DomainError(404, "This invitation is no longer valid. Ask for a new one.");
        const u = await c.query<{ id: string; password_hash: string }>("SELECT id, password_hash FROM users WHERE email = $1", [invitation.email]);
        let userId: string;
        if (u.rows[0]) {
          if (!(await verifyPassword(input.password, u.rows[0].password_hash))) throw new DomainError(401, "Incorrect password for the existing account.");
          userId = u.rows[0].id;
        } else {
          if (!input.name?.trim()) throw new DomainError(400, "Name is required.");
          userId = await insertUser(c, invitation.email, input.name.trim(), input.password);
        }
        await c.query("INSERT INTO memberships (organisation_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (organisation_id, user_id) DO NOTHING", [invitation.organisation_id, userId, invitation.role]);
        await c.query("UPDATE invitations SET accepted_at = now() WHERE id = $1", [invitation.id]);
        return { userId, orgId: invitation.organisation_id, role: invitation.role };
      });
    },

    setRole(orgId: string, userId: string, role: Role) {
      return tx(async (c) => {
        if (role !== "owner") await assertNotLastOwner(c, orgId, userId);
        const r = await c.query("UPDATE memberships SET role = $3 WHERE organisation_id = $1 AND user_id = $2", [orgId, userId, role]);
        if (!r.rowCount) throw new DomainError(404, "Member not found.");
      });
    },

    removeMember(orgId: string, userId: string) {
      return tx(async (c) => {
        await assertNotLastOwner(c, orgId, userId);
        const r = await c.query("DELETE FROM memberships WHERE organisation_id = $1 AND user_id = $2", [orgId, userId]);
        if (!r.rowCount) throw new DomainError(404, "Member not found.");
      });
    },
  };
}
