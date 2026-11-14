import { expect, test } from "@playwright/test";
import {
  PASSWORD, accountButton, addAthlete, emailedLink, expectAppLoaded, inviteMember, logIn, newPerson,
  openAthletes, signOut, signUp, uniqueEmail, watchForCspViolations,
} from "./helpers.js";

test("signed-out visitors see the login screen and the API refuses them", async ({ page, request }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  expect((await request.get("/api/storage/athletes")).status()).toBe(401);
  expect((await request.get("/api/backup/export")).status()).toBe(401);
  expect((await request.get("/healthz")).status()).toBe(200);

  await page.getByLabel("Email").fill(uniqueEmail("nobody"));
  await page.getByLabel("Password").fill("definitely-wrong-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toContainText("Incorrect email or password");
});

test("sign up, add an athlete in the app, and it survives reload and a fresh login", async ({ page }) => {
  const csp = watchForCspViolations(page);
  const { email, organisation } = await signUp(page, "persist");
  await expect(accountButton(page)).toContainText(organisation);

  await openAthletes(page);
  await addAthlete(page, "Persisted Athlete");
  await expect(page.getByText("Persisted Athlete").first()).toBeVisible();

  await page.reload();
  await expectAppLoaded(page);
  await openAthletes(page);
  await expect(page.getByText("Persisted Athlete").first()).toBeVisible();

  await signOut(page);
  await logIn(page, email);
  await expectAppLoaded(page);
  await openAthletes(page);
  await expect(page.getByText("Persisted Athlete").first()).toBeVisible();

  // Nothing was kept in the browser: the data came back from the server.
  const leaked = await page.evaluate(() => Object.keys(window.localStorage).filter((k) => k.startsWith("impulse:v4:")));
  expect(leaked).toEqual([]);
  expect(csp).toEqual([]);
});

test("an invited coach joins by emailed link and shares the organisation's data", async ({ page, browser }) => {
  const { organisation } = await signUp(page, "owner");
  await openAthletes(page);
  await addAthlete(page, "Shared Athlete");
  await expect(page.getByText("Shared Athlete").first()).toBeVisible();

  const coachEmail = uniqueEmail("coach");
  await inviteMember(page, coachEmail, "coach");

  const coach = await newPerson(browser);
  await coach.goto(await emailedLink(coachEmail, "invite"));
  await expect(coach.getByRole("heading", { name: `Join ${organisation}` })).toBeVisible();
  await coach.getByLabel("Your name").fill("Invited Coach");
  await coach.getByLabel("Choose a password").fill(PASSWORD);
  await coach.getByRole("button", { name: "Accept invitation" }).click();
  await expectAppLoaded(coach);
  await expect(accountButton(coach)).toContainText(organisation);
  await openAthletes(coach);
  await expect(coach.getByText("Shared Athlete").first()).toBeVisible();

  // The owner now sees the new member.
  await accountButton(page).click();
  await page.getByRole("menuitem", { name: "Members" }).click();
  await expect(page.getByRole("dialog", { name: "Members" })).toContainText(coachEmail);
});

test("a read-only member can look but the server refuses their changes", async ({ page, browser }) => {
  await signUp(page, "boss");
  const viewerEmail = uniqueEmail("viewer");
  await inviteMember(page, viewerEmail, "viewer");

  const viewer = await newPerson(browser);
  await viewer.goto(await emailedLink(viewerEmail, "invite"));
  await viewer.getByLabel("Your name").fill("Viewer");
  await viewer.getByLabel("Choose a password").fill(PASSWORD);
  await viewer.getByRole("button", { name: "Accept invitation" }).click();
  await expectAppLoaded(viewer);
  await expect(accountButton(viewer)).toContainText("Read-only");

  const write = await viewer.request.put("/api/storage/athletes", { data: { value: "[]" } });
  expect(write.status()).toBe(403);
  // The members dialog offers a read-only member no management controls.
  await accountButton(viewer).click();
  await viewer.getByRole("menuitem", { name: "Members" }).click();
  await expect(viewer.getByRole("dialog", { name: "Members" }).getByRole("button", { name: "Send invitation" })).toHaveCount(0);
});

test("password reset by emailed link", async ({ page }) => {
  const { email } = await signUp(page, "forgetful");
  await signOut(page);

  await page.getByRole("button", { name: "Forgot password?" }).click();
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Email me a reset link" }).click();
  await expect(page.getByText("a reset link is on its way")).toBeVisible();

  const NEW_PASSWORD = "e2e-a-brand-new-password";
  await page.goto(await emailedLink(email, "reset"));
  await page.getByLabel("New password").fill(NEW_PASSWORD);
  await page.getByRole("button", { name: "Set password" }).click();
  await expect(page.getByText("Password changed")).toBeVisible();
  await page.getByRole("button", { name: "Sign in" }).click();

  await logIn(page, email, PASSWORD);
  await expect(page.getByRole("alert")).toContainText("Incorrect email or password");
  await logIn(page, email, NEW_PASSWORD);
  await expectAppLoaded(page);
});

test("when two people edit the same data, the second is told to reload and nothing is lost", async ({ page, browser }) => {
  await signUp(page, "first");
  const coachEmail = uniqueEmail("second");
  await inviteMember(page, coachEmail, "coach");
  const coach = await newPerson(browser);
  await coach.goto(await emailedLink(coachEmail, "invite"));
  await coach.getByLabel("Your name").fill("Second Coach");
  await coach.getByLabel("Choose a password").fill(PASSWORD);
  await coach.getByRole("button", { name: "Accept invitation" }).click();
  await expectAppLoaded(coach);

  // Both have the (empty) roster open. The owner saves first.
  await openAthletes(page);
  await openAthletes(coach);
  await addAthlete(page, "Saved First");
  await expect(page.getByText("Saved First").first()).toBeVisible();
  await expect(page.locator(".ia-conflict")).toHaveCount(0);

  // The coach, still looking at the old roster, saves a different athlete.
  await addAthlete(coach, "Saved Second");
  const bar = coach.locator(".ia-conflict");
  await expect(bar).toContainText("This data was changed somewhere else");

  // The server kept the first save and did not take the stale one.
  const stored = JSON.parse((await (await page.request.get("/api/storage/athletes")).json()).value);
  expect(stored.map((a: { name: string }) => a.name)).toEqual(["Saved First"]);

  // After reloading, the coach is on current data and can save again.
  await bar.getByRole("button", { name: "Reload" }).click();
  await expectAppLoaded(coach);
  await expect(coach.locator(".ia-conflict")).toHaveCount(0);
  await openAthletes(coach);
  await expect(coach.getByText("Saved First").first()).toBeVisible();
  await addAthlete(coach, "Saved Second");
  await expect(coach.getByText("Saved Second").first()).toBeVisible();
  await expect(coach.locator(".ia-conflict")).toHaveCount(0);
});

test("organisations are isolated, and a backup exported from one imports into another", async ({ page, browser }) => {
  await signUp(page, "orga");
  await openAthletes(page);
  await addAthlete(page, "Only In A");
  await expect(page.getByText("Only In A").first()).toBeVisible();

  const other = await newPerson(browser);
  await signUp(other, "orgb");
  await openAthletes(other);
  await expect(other.getByText("Only In A")).toHaveCount(0);
  expect((await other.request.get("/api/storage/athletes")).status()).toBe(404);

  // Export A, import into B: B now has the athlete, and a pre-import recovery snapshot exists.
  const backup = await (await page.request.get("/api/backup/export")).json();
  expect(backup.schemaVersion).toBe(4);
  const imported = await other.request.post("/api/backup/import", { data: backup });
  expect(imported.status()).toBe(200);
  expect((await imported.json()).preImportSnapshot.slotKey).toBe("recoverySnapshot:0");
  await other.reload();
  await expectAppLoaded(other);
  await openAthletes(other);
  await expect(other.getByText("Only In A").first()).toBeVisible();

  // Restoring that snapshot puts B back to its empty state; A is unaffected throughout.
  expect((await other.request.post("/api/snapshots/0/restore")).status()).toBe(200);
  await other.reload();
  await openAthletes(other);
  await expect(other.getByText("Only In A")).toHaveCount(0);
  await page.reload();
  await openAthletes(page);
  await expect(page.getByText("Only In A").first()).toBeVisible();
});

test("an owner can delete their organisation after typing its name", async ({ page }) => {
  const { organisation } = await signUp(page, "leaving");
  await openAthletes(page);
  await addAthlete(page, "Goes Away");
  await expect(page.getByText("Goes Away").first()).toBeVisible();

  await accountButton(page).click();
  await page.getByRole("menuitem", { name: "Members" }).click();
  const dialog = page.getByRole("dialog", { name: "Members" });
  page.once("dialog", (d) => d.accept("not the name"));
  await dialog.getByRole("button", { name: "Delete organisation…" }).click();
  await expect(dialog.getByRole("alert")).toContainText("exact name");

  page.once("dialog", (d) => d.accept(organisation));
  await dialog.getByRole("button", { name: "Delete organisation…" }).click();
  await expect(page.getByRole("heading", { name: "Create an organisation" })).toBeVisible();
  expect((await page.request.get("/api/storage/athletes")).status()).toBe(403);
});
