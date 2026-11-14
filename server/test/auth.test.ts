// Real sessions end to end: sign-up, login, roles, invitations, password reset, CSRF.
import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { openDb, type Db } from "../src/db.js";
import type { Mail } from "../src/mail.js";
import { migrate } from "../src/migrate.js";
import { testDatabaseUrl } from "./helpers/db.js";

let db: Db;
let app: FastifyInstance;
let outbox: Mail[];

before(async () => {
  db = openDb(await testDatabaseUrl());
  await migrate(db.pool);
});
after(async () => { await db.close(); });
beforeEach(async () => {
  outbox = [];
  app = await buildApp({ db, logger: false, authRateLimitMax: 1000, publicUrl: "http://app.test", mailer: { async send(m) { outbox.push(m); } } });
});
afterEach(async () => { await app.close(); });

const PASSWORD = "correct-horse-battery";
const uniqueEmail = (label: string) => `${label}-${crypto.randomUUID()}@example.test`;
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => {
  const c = res.cookies.find((x) => x.name === "impulse_session");
  return c ? { impulse_session: c.value } : undefined;
};
const tokenFromMail = (mail: Mail, kind: "invite" | "reset") => mail.text.match(new RegExp(`#/${kind}/([\\w-]+)`))![1];

async function signup(label: string, organisationName = `${label} club`) {
  const email = uniqueEmail(label);
  const res = await app.inject({ method: "POST", url: "/api/auth/signup", payload: { email, password: PASSWORD, name: label, organisationName } });
  assert.equal(res.statusCode, 201, res.body);
  return { email, cookies: cookieOf(res)! };
}
type Cookies = { impulse_session: string };
const call = (cookies: Cookies | undefined, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url, cookies, ...(payload === undefined ? {} : { payload: payload as object }) });
const putKey = (cookies: Cookies | undefined, key: string, value: unknown) => call(cookies, "PUT", `/api/storage/${key}`, { value: JSON.stringify(value) });

// Invites `label` into the owner's organisation and accepts as a brand-new account.
async function inviteAndJoin(owner: Cookies, label: string, role: string) {
  const email = uniqueEmail(label);
  const inv = await call(owner, "POST", "/api/org/invitations", { email, role });
  assert.equal(inv.statusCode, 201, inv.body);
  const token = tokenFromMail(outbox.at(-1)!, "invite");
  const acc = await app.inject({ method: "POST", url: "/api/auth/invitation/accept", payload: { token, name: label, password: PASSWORD } });
  assert.equal(acc.statusCode, 200, acc.body);
  return { email, token, cookies: cookieOf(acc)! };
}

test("every data and organisation route refuses requests without a session", async () => {
  const routes: ["GET" | "POST" | "PUT" | "PATCH" | "DELETE", string][] = [
    ["GET", "/api/storage/athletes"], ["PUT", "/api/storage/athletes"], ["DELETE", "/api/storage/athletes"],
    ["GET", "/api/backup/export"], ["POST", "/api/backup/import"],
    ["GET", "/api/snapshots"], ["POST", "/api/snapshots"], ["GET", "/api/snapshots/0"], ["POST", "/api/snapshots/0/restore"], ["DELETE", "/api/snapshots/0"],
    ["GET", "/api/collections/athletes"], ["POST", "/api/collections/athletes"], ["PATCH", "/api/collections/athletes/x"], ["DELETE", "/api/collections/athletes/x"],
    ["GET", "/api/executions"], ["POST", "/api/executions/upsert"], ["POST", "/api/executions/x/link-load"], ["DELETE", "/api/executions/x"],
    ["GET", "/api/org"], ["POST", "/api/org"], ["POST", "/api/org/invitations"], ["GET", "/api/auth/me"],
  ];
  for (const [method, url] of routes) {
    const res = await app.inject({ method, url, payload: method === "GET" || method === "DELETE" ? undefined : {} });
    assert.equal(res.statusCode, 401, `${method} ${url} -> ${res.statusCode}`);
  }
  // A made-up or expired token is no better than none.
  assert.equal((await call({ impulse_session: "not-a-real-token" }, "GET", "/api/storage/athletes")).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: "/healthz" })).statusCode, 200);
});

test("sign-up creates an owner with an organisation; login and logout work", async () => {
  const a = await signup("alice");
  const setCookie = (await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: a.email, password: PASSWORD } })).headers["set-cookie"] as string;
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);

  const me = (await call(a.cookies, "GET", "/api/auth/me")).json();
  assert.equal(me.user.email, a.email);
  assert.equal(me.role, "owner");
  assert.equal(me.organisation.name, "alice club");

  assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: a.email, password: "wrong-password-123" } })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: uniqueEmail("nobody"), password: PASSWORD } })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/signup", payload: { email: a.email, password: PASSWORD, name: "x", organisationName: "y" } })).statusCode, 409);
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/signup", payload: { email: uniqueEmail("weak"), password: "short", name: "x", organisationName: "y" } })).statusCode, 400);

  // Passwords and session tokens are never stored in the clear.
  const row = (await db.pool.query("SELECT password_hash FROM users WHERE email = $1", [a.email])).rows[0];
  assert.ok(!row.password_hash.includes(PASSWORD));
  assert.equal((await db.pool.query("SELECT 1 FROM sessions WHERE token_hash = $1", [a.cookies.impulse_session])).rowCount, 0);

  await call(a.cookies, "POST", "/api/auth/logout");
  assert.equal((await call(a.cookies, "GET", "/api/auth/me")).statusCode, 401);
});

test("two organisations with real sessions never see each other's data", async () => {
  const a = await signup("orga");
  const b = await signup("orgb");
  await putKey(a.cookies, "athletes", [{ id: "a1", name: "A's athlete" }]);
  assert.equal((await call(b.cookies, "GET", "/api/storage/athletes")).statusCode, 404);
  assert.deepEqual((await call(b.cookies, "GET", "/api/collections/athletes")).json(), []);
  await putKey(b.cookies, "athletes", [{ id: "b1" }]);
  assert.deepEqual(JSON.parse((await call(a.cookies, "GET", "/api/storage/athletes")).json().value), [{ id: "a1", name: "A's athlete" }]);
  // B cannot manage A's members or switch into A's organisation.
  const aOrg = (await call(a.cookies, "GET", "/api/auth/me")).json().organisation.id;
  assert.equal((await call(b.cookies, "POST", "/api/auth/switch-organisation", { organisationId: aOrg })).statusCode, 403);
  const aUser = (await call(a.cookies, "GET", "/api/auth/me")).json().user.id;
  assert.equal((await call(b.cookies, "DELETE", `/api/org/members/${aUser}`)).statusCode, 404);
});

test("roles: viewer is read-only, coach cannot do owner actions, owner can", async () => {
  const owner = await signup("owner");
  await putKey(owner.cookies, "athletes", [{ id: "a1" }]);
  await putKey(owner.cookies, "programs", []);
  await putKey(owner.cookies, "logs", []);
  const coach = await inviteAndJoin(owner.cookies, "coach", "coach");
  const viewer = await inviteAndJoin(owner.cookies, "viewer", "viewer");

  // Everyone in the organisation reads the same data.
  for (const c of [coach, viewer]) assert.equal((await call(c.cookies, "GET", "/api/storage/athletes")).statusCode, 200);

  // Viewer: no writes through any route family.
  assert.equal((await putKey(viewer.cookies, "athletes", [])).statusCode, 403);
  assert.equal((await call(viewer.cookies, "DELETE", "/api/storage/athletes")).statusCode, 403);
  assert.equal((await call(viewer.cookies, "POST", "/api/collections/athletes", { name: "x" })).statusCode, 403);
  assert.equal((await call(viewer.cookies, "POST", "/api/snapshots")).statusCode, 403);
  assert.equal((await call(viewer.cookies, "POST", "/api/executions/upsert", {})).statusCode, 403);
  assert.equal((await call(viewer.cookies, "GET", "/api/backup/export")).statusCode, 200);

  // Coach: normal writes yes; import, restore, snapshot deletion and member management no.
  assert.equal((await putKey(coach.cookies, "sports", [{ id: "s1" }])).statusCode, 200);
  assert.equal((await call(coach.cookies, "POST", "/api/snapshots")).statusCode, 201);
  const backup = { athletes: [], programs: [], logs: [] };
  assert.equal((await call(coach.cookies, "POST", "/api/backup/import", backup)).statusCode, 403);
  assert.equal((await call(coach.cookies, "POST", "/api/snapshots/0/restore")).statusCode, 403);
  assert.equal((await call(coach.cookies, "DELETE", "/api/snapshots/0")).statusCode, 403);
  assert.equal((await call(coach.cookies, "POST", "/api/org/invitations", { email: uniqueEmail("x"), role: "coach" })).statusCode, 403);
  const viewerId = (await call(viewer.cookies, "GET", "/api/auth/me")).json().user.id;
  assert.equal((await call(coach.cookies, "PATCH", `/api/org/members/${viewerId}`, { role: "owner" })).statusCode, 403);
  assert.equal((await call(coach.cookies, "DELETE", `/api/org/members/${viewerId}`)).statusCode, 403);
  assert.deepEqual((await call(coach.cookies, "GET", "/api/org")).json().invitations, []);

  // Owner: all of it, and the actions are audited.
  assert.equal((await call(owner.cookies, "POST", "/api/snapshots/0/restore")).statusCode, 200);
  assert.equal((await call(owner.cookies, "POST", "/api/backup/import", backup)).statusCode, 200);
  assert.equal((await call(owner.cookies, "PATCH", `/api/org/members/${viewerId}`, { role: "coach" })).statusCode, 200);
  assert.equal((await putKey(viewer.cookies, "sports", [])).statusCode, 200); // promoted: takes effect immediately
  const orgId = (await call(owner.cookies, "GET", "/api/auth/me")).json().organisation.id;
  const actions = (await db.pool.query("SELECT action FROM audit_log WHERE organisation_id = $1", [orgId])).rows.map((r) => r.action);
  for (const a of ["signup", "member_invited", "invitation_accepted", "snapshot_restored", "backup_imported", "member_role_changed"]) assert.ok(actions.includes(a), `missing audit: ${a}`);
});

test("members: removal cuts access at once; the last owner cannot leave or be demoted", async () => {
  const owner = await signup("boss");
  const coach = await inviteAndJoin(owner.cookies, "temp", "coach");
  const ownerId = (await call(owner.cookies, "GET", "/api/auth/me")).json().user.id;
  const coachId = (await call(coach.cookies, "GET", "/api/auth/me")).json().user.id;

  assert.equal((await call(owner.cookies, "DELETE", `/api/org/members/${ownerId}`)).statusCode, 409);
  assert.equal((await call(owner.cookies, "PATCH", `/api/org/members/${ownerId}`, { role: "coach" })).statusCode, 409);

  assert.equal((await call(owner.cookies, "DELETE", `/api/org/members/${coachId}`)).statusCode, 200);
  // Same cookie, still signed in, but no organisation any more: data is out of reach.
  const res = await call(coach.cookies, "GET", "/api/storage/athletes");
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().code, "no_organisation");
  assert.equal((await call(coach.cookies, "GET", "/api/auth/me")).json().organisation, null);

  // They can start their own organisation and carry on, isolated from the old one.
  assert.equal((await call(coach.cookies, "POST", "/api/org", { name: "Solo" })).statusCode, 201);
  assert.equal((await call(coach.cookies, "GET", "/api/auth/me")).json().role, "owner");
  assert.equal((await call(coach.cookies, "GET", "/api/storage/athletes")).statusCode, 404);
});

test("invitations: single use, revocable, existing accounts must prove their password", async () => {
  const owner = await signup("inviter");
  const joined = await inviteAndJoin(owner.cookies, "newbie", "coach");
  // Token cannot be replayed.
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/invitation/accept", payload: { token: joined.token, name: "again", password: PASSWORD } })).statusCode, 404);
  assert.equal((await call(owner.cookies, "POST", "/api/org/invitations", { email: joined.email, role: "coach" })).statusCode, 409);

  // Revoked invitation stops working.
  const email = uniqueEmail("revoked");
  const inv = (await call(owner.cookies, "POST", "/api/org/invitations", { email, role: "viewer" })).json();
  const revokedToken = tokenFromMail(outbox.at(-1)!, "invite");
  assert.equal((await call(owner.cookies, "DELETE", `/api/org/invitations/${inv.id}`)).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/invitation/lookup", payload: { token: revokedToken } })).statusCode, 404);

  // Someone with an existing account joins a second organisation and can switch between them.
  const other = await signup("multi");
  await call(owner.cookies, "POST", "/api/org/invitations", { email: other.email, role: "viewer" });
  const token = tokenFromMail(outbox.at(-1)!, "invite");
  const lookup = (await app.inject({ method: "POST", url: "/api/auth/invitation/lookup", payload: { token } })).json();
  assert.equal(lookup.accountExists, true);
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/invitation/accept", payload: { token, password: "not-their-password" } })).statusCode, 401);
  const acc = await app.inject({ method: "POST", url: "/api/auth/invitation/accept", payload: { token, password: PASSWORD } });
  assert.equal(acc.statusCode, 200, acc.body);
  const me = (await call(cookieOf(acc), "GET", "/api/auth/me")).json();
  assert.equal(me.organisations.length, 2);
  assert.equal(me.role, "viewer");
  const own = me.organisations.find((o: { role: string }) => o.role === "owner");
  assert.equal((await call(cookieOf(acc), "POST", "/api/auth/switch-organisation", { organisationId: own.id })).statusCode, 200);
  assert.equal((await call(cookieOf(acc), "GET", "/api/auth/me")).json().role, "owner");
});

test("password reset: emailed link works once and signs out other sessions", async () => {
  const a = await signup("forgetful");
  // Unknown address: same answer, no mail.
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/forgot-password", payload: { email: uniqueEmail("ghost") } })).statusCode, 200);
  assert.equal(outbox.length, 0);

  assert.equal((await app.inject({ method: "POST", url: "/api/auth/forgot-password", payload: { email: a.email } })).statusCode, 200);
  assert.equal(outbox.length, 1);
  assert.match(outbox[0].text, /^.*http:\/\/app\.test\/#\/reset\//m);
  const token = tokenFromMail(outbox[0], "reset");
  const NEW = "a-brand-new-password";
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/reset-password", payload: { token, password: NEW } })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/reset-password", payload: { token, password: NEW } })).statusCode, 400);
  assert.equal((await call(a.cookies, "GET", "/api/auth/me")).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: a.email, password: PASSWORD } })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: a.email, password: NEW } })).statusCode, 200);
});

test("cross-site writes are refused; same-origin writes pass", async () => {
  const a = await signup("csrf");
  const body = { value: "[]" };
  const foreign = await app.inject({ method: "PUT", url: "/api/storage/sports", cookies: a.cookies, headers: { origin: "https://evil.example", host: "app.test" }, payload: body });
  assert.equal(foreign.statusCode, 403);
  const same = await app.inject({ method: "PUT", url: "/api/storage/sports", cookies: a.cookies, headers: { origin: "http://app.test", host: "app.test" }, payload: body });
  assert.equal(same.statusCode, 200);
});

test("login attempts are rate limited per address", async () => {
  const limited = await buildApp({ db, logger: false, authRateLimitMax: 3 });
  try {
    const attempt = () => limited.inject({ method: "POST", url: "/api/auth/login", payload: { email: "nobody@example.test", password: "wrong-password-123" } });
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await attempt()).statusCode);
    assert.deepEqual(codes, [401, 401, 401, 429, 429]);
  } finally {
    await limited.close();
  }
});

test("security headers are set", async () => {
  const res = await app.inject({ method: "GET", url: "/healthz" });
  assert.match(String(res.headers["content-security-policy"]), /default-src 'self'/);
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.match(String(res.headers["content-security-policy"]), /frame-ancestors 'none'/);
});

test("deleting an organisation removes all its data but keeps members' accounts", async () => {
  const owner = await signup("deleter", "Doomed club");
  const coach = await inviteAndJoin(owner.cookies, "bystander", "coach");
  await putKey(owner.cookies, "athletes", [{ id: "a1" }]);
  const orgId = (await call(owner.cookies, "GET", "/api/auth/me")).json().organisation.id;

  assert.equal((await call(coach.cookies, "DELETE", "/api/org", { confirmName: "Doomed club" })).statusCode, 403);
  assert.equal((await call(owner.cookies, "DELETE", "/api/org", { confirmName: "wrong" })).statusCode, 400);
  assert.equal((await call(owner.cookies, "DELETE", "/api/org", { confirmName: "Doomed club" })).statusCode, 200);

  assert.equal((await db.pool.query("SELECT 1 FROM organisations WHERE id = $1", [orgId])).rowCount, 0);
  assert.equal((await db.pool.query("SELECT 1 FROM memberships WHERE organisation_id = $1", [orgId])).rowCount, 0);
  // kv_store rows went with it (checked from inside that organisation's row-level-security scope).
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM kv_store")).rows[0].n, 0);
    await client.query("ROLLBACK");
  } finally { client.release(); }

  // Both people can still sign in; neither has an organisation now.
  for (const c of [owner, coach]) {
    const me = (await call(c.cookies, "GET", "/api/auth/me")).json();
    assert.equal(me.organisation, null);
  }
});
