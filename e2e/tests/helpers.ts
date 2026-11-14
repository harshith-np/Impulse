import { expect, type Browser, type Page } from "@playwright/test";
import crypto from "node:crypto";

const MAILPIT = process.env.E2E_MAILPIT_URL || "http://localhost:8125";
export const PASSWORD = "e2e-correct-horse-battery";

export const uniqueEmail = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;

// Fails the test if the page logs a content-security-policy violation: that would mean the
// policy blocks something the app needs.
export function watchForCspViolations(page: Page): string[] {
  const violations: string[] = [];
  page.on("console", (msg) => { if (/Content Security Policy/i.test(msg.text())) violations.push(msg.text()); });
  return violations;
}

export async function expectAppLoaded(page: Page) {
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
}

export async function signUp(page: Page, label: string, organisation = `${label} club`) {
  const email = uniqueEmail(label);
  await page.goto("/");
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Your name").fill(label);
  await page.getByLabel("Organisation").fill(organisation);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expectAppLoaded(page);
  return { email, organisation };
}

export async function logIn(page: Page, email: string, password = PASSWORD) {
  await page.goto("/");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

export const accountButton = (page: Page) => page.locator(".ia-account-btn");

export async function signOut(page: Page) {
  await accountButton(page).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
}

export async function openAthletes(page: Page) {
  await page.getByRole("button", { name: "Athletes", exact: true }).click();
  await expect(page.getByRole("button", { name: "Add Athlete" })).toBeVisible();
}

// Adds an athlete through the app's own screens, exactly as a coach would.
export async function addAthlete(page: Page, name: string) {
  await page.getByRole("button", { name: "Add Athlete" }).click();
  await page.getByRole("button", { name: "Add Individual Athlete" }).click();
  await page.getByPlaceholder("Full name").fill(name);
  await page.getByRole("button", { name: "Save Athlete" }).click();
}

export async function inviteMember(page: Page, email: string, role: "coach" | "viewer" | "owner") {
  await accountButton(page).click();
  await page.getByRole("menuitem", { name: "Members" }).click();
  const dialog = page.getByRole("dialog", { name: "Members" });
  await dialog.getByLabel("Email").fill(email);
  await dialog.getByLabel("Role", { exact: true }).selectOption(role);
  await dialog.getByRole("button", { name: "Send invitation" }).click();
  await expect(dialog.getByRole("status")).toContainText(`Invitation sent to ${email}`);
  await dialog.getByRole("button", { name: "Close" }).click();
}

// Waits for an email to `to` in Mailpit and returns the first app link of the given kind in it.
export async function emailedLink(to: string, kind: "invite" | "reset"): Promise<string> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const search = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`)).json();
    for (const summary of search.messages ?? []) {
      const message = await (await fetch(`${MAILPIT}/api/v1/message/${summary.ID}`)).json();
      const match = String(message.Text).match(new RegExp(`https?://\\S+/#/${kind}/[\\w-]+`));
      if (match) return match[0];
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`No ${kind} email for ${to} arrived in Mailpit.`);
}

// A separate browser profile: its own cookies, i.e. a different person.
export async function newPerson(browser: Browser): Promise<Page> {
  const context = await browser.newContext();
  return context.newPage();
}
