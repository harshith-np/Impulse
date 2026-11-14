// Strips personal data from the database at DATABASE_URL. Used after restoring a production
// backup into UAT (deploy/scripts/seed-uat.sh). Refuses to run in production.
//
//   node dist/scripts/sanitise.js            (inside the app container)
//
// SANITISE_TESTER_PASSWORD, if set, becomes every user's password so testers can sign in as
// user-1@example.test, user-2@example.test, ... with their original roles.
import { openDb } from "../db.js";
import { migrate } from "../migrate.js";
import { sanitiseDatabase } from "../sanitise.js";

const env = process.env.APP_ENV || "local";
if (env === "prod" || env === "production") {
  console.error("Refusing to sanitise: APP_ENV is prod. This permanently rewrites personal data.");
  process.exit(1);
}

const db = openDb();
try {
  await migrate(db.pool);
  const result = await sanitiseDatabase(db, { testerPassword: process.env.SANITISE_TESTER_PASSWORD || undefined });
  console.log(`Sanitised ${result.users} users and ${result.organisations} organisations in ${env}.`);
  if (!process.env.SANITISE_TESTER_PASSWORD) console.log("No SANITISE_TESTER_PASSWORD given: sign-in is disabled for every copied account.");
} finally {
  await db.close();
}
