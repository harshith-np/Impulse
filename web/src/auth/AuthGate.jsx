// Everything outside App.jsx: sign-in, sign-up, invitations, password reset, and the account
// menu (organisation switcher, members, sign out). App.jsx itself is mounted untouched.
import { Suspense, lazy, useCallback, useEffect, useState } from "react";
import { api } from "./api.js";
import AccountMenu from "./AccountMenu.jsx";
import { AUTH_CSS } from "./styles.js";

const App = lazy(() => import("../App.jsx"));

function readHashRoute() {
  const m = window.location.hash.match(/^#\/(invite|reset)\/([\w-]+)$/);
  return m ? { kind: m[1], token: m[2] } : null;
}
function clearHash() {
  history.replaceState(null, "", window.location.pathname + window.location.search);
}

export default function AuthGate() {
  const [me, setMe] = useState(undefined); // undefined = loading, null = signed out
  const [route, setRoute] = useState(readHashRoute);
  const [loadError, setLoadError] = useState(null);
  const [conflict, setConflict] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setMe(await api("GET", "/api/auth/me"));
      setLoadError(null);
    } catch (err) {
      if (err.status === 401) setMe(null);
      else setLoadError(err.message || "Cannot reach the server.");
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    const onUnauthorized = () => setMe(null);
    const onHash = () => setRoute(readHashRoute());
    const onConflict = () => setConflict(true);
    window.addEventListener("impulse:conflict", onConflict);
    window.addEventListener("impulse:unauthorized", onUnauthorized);
    window.addEventListener("hashchange", onHash);
    return () => {
      window.removeEventListener("impulse:conflict", onConflict);
      window.removeEventListener("impulse:unauthorized", onUnauthorized);
      window.removeEventListener("hashchange", onHash);
    };
  }, []);

  const finishRoute = async () => { clearHash(); setRoute(null); await refresh(); };

  let screen;
  if (route?.kind === "invite") screen = <AcceptInvite token={route.token} onDone={finishRoute} onCancel={() => { clearHash(); setRoute(null); }} />;
  else if (route?.kind === "reset") screen = <ResetPassword token={route.token} onDone={() => { clearHash(); setRoute(null); setMe(null); }} />;
  else if (loadError) screen = <Card title="Cannot reach Impulse"><p className="ia-note">{loadError}</p><button className="ia-btn" onClick={refresh}>Try again</button></Card>;
  else if (me === undefined) screen = <p className="ia-loading">Loading…</p>;
  else if (me === null) screen = <SignedOut onSignedIn={refresh} />;
  else if (!me.organisation) screen = <CreateOrganisation me={me} onDone={refresh} />;

  if (screen) return <div className="ia-page"><style>{AUTH_CSS}</style><Brand />{screen}</div>;

  return (
    <>
      <style>{AUTH_CSS}</style>
      <Suspense fallback={<div className="ia-page"><p className="ia-loading">Loading…</p></div>}>
        <App />
      </Suspense>
      <AccountMenu me={me} />
      {conflict && <ConflictBar />}
    </>
  );
}

// Shown once the server has refused a save because the data changed underneath this tab. The
// bridge has already stopped saving; the only way forward is to reload onto the latest data.
function ConflictBar() {
  return (
    <div className="ia-conflict" role="alert">
      <div>
        <strong>This data was changed somewhere else.</strong>
        <span>Another person or tab saved changes after you opened this page. Your latest change was not saved, and nothing more will be saved from this tab. Reload to get the current data, then make your change again.</span>
      </div>
      <button className="ia-btn" onClick={() => window.location.reload()}>Reload</button>
    </div>
  );
}

function Brand() {
  return <div className="ia-brand"><span className="ia-brand-name">IMPULSE</span><span className="ia-brand-tag">Team performance</span></div>;
}

function Card({ title, subtitle, children }) {
  return (
    <main className="ia-card">
      <h1>{title}</h1>
      {subtitle && <p className="ia-sub">{subtitle}</p>}
      {children}
    </main>
  );
}

function Field({ label, hint, ...input }) {
  return (
    <label className="ia-field">
      <span>{label}</span>
      <input {...input} />
      {hint && <small>{hint}</small>}
    </label>
  );
}

// Runs an async submit handler, tracking busy state and showing the server's error message.
function useSubmit(action) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const onSubmit = async (event) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try { await action(new FormData(event.currentTarget)); }
    catch (err) { setError(err.message || "Something went wrong."); }
    finally { setBusy(false); }
  };
  return { busy, error, onSubmit };
}

function SignedOut({ onSignedIn }) {
  const [mode, setMode] = useState("login"); // login | signup | forgot
  if (mode === "signup") return <SignUp onSignedIn={onSignedIn} goLogin={() => setMode("login")} />;
  if (mode === "forgot") return <ForgotPassword goLogin={() => setMode("login")} />;
  return <Login onSignedIn={onSignedIn} goSignup={() => setMode("signup")} goForgot={() => setMode("forgot")} />;
}

function Login({ onSignedIn, goSignup, goForgot }) {
  const { busy, error, onSubmit } = useSubmit(async (form) => {
    await api("POST", "/api/auth/login", { email: form.get("email"), password: form.get("password") });
    await onSignedIn();
  });
  return (
    <Card title="Sign in">
      <form onSubmit={onSubmit}>
        <Field label="Email" name="email" type="email" autoComplete="username" required autoFocus />
        <Field label="Password" name="password" type="password" autoComplete="current-password" required />
        {error && <p className="ia-error" role="alert">{error}</p>}
        <button className="ia-btn" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
      <div className="ia-links">
        <button type="button" onClick={goForgot}>Forgot password?</button>
        <button type="button" onClick={goSignup}>Create an account</button>
      </div>
    </Card>
  );
}

function SignUp({ onSignedIn, goLogin }) {
  const { busy, error, onSubmit } = useSubmit(async (form) => {
    await api("POST", "/api/auth/signup", {
      name: form.get("name"), organisationName: form.get("organisationName"),
      email: form.get("email"), password: form.get("password"),
    });
    await onSignedIn();
  });
  return (
    <Card title="Create your account" subtitle="You will be the owner of a new organisation and can invite other coaches.">
      <form onSubmit={onSubmit}>
        <Field label="Your name" name="name" autoComplete="name" required autoFocus />
        <Field label="Organisation" name="organisationName" placeholder="Club, academy or your own name" required />
        <Field label="Email" name="email" type="email" autoComplete="username" required />
        <Field label="Password" name="password" type="password" autoComplete="new-password" minLength={10} required hint="At least 10 characters." />
        {error && <p className="ia-error" role="alert">{error}</p>}
        <button className="ia-btn" disabled={busy}>{busy ? "Creating…" : "Create account"}</button>
      </form>
      <div className="ia-links"><button type="button" onClick={goLogin}>I already have an account</button></div>
    </Card>
  );
}

function ForgotPassword({ goLogin }) {
  const [sent, setSent] = useState(false);
  const { busy, error, onSubmit } = useSubmit(async (form) => {
    await api("POST", "/api/auth/forgot-password", { email: form.get("email") });
    setSent(true);
  });
  return (
    <Card title="Reset password">
      {sent ? (
        <p className="ia-note">If that address has an account, a reset link is on its way. The link works for 60 minutes.</p>
      ) : (
        <form onSubmit={onSubmit}>
          <Field label="Email" name="email" type="email" autoComplete="username" required autoFocus />
          {error && <p className="ia-error" role="alert">{error}</p>}
          <button className="ia-btn" disabled={busy}>{busy ? "Sending…" : "Email me a reset link"}</button>
        </form>
      )}
      <div className="ia-links"><button type="button" onClick={goLogin}>Back to sign in</button></div>
    </Card>
  );
}

function ResetPassword({ token, onDone }) {
  const [done, setDone] = useState(false);
  const { busy, error, onSubmit } = useSubmit(async (form) => {
    await api("POST", "/api/auth/reset-password", { token, password: form.get("password") });
    setDone(true);
  });
  return (
    <Card title="Choose a new password">
      {done ? (
        <>
          <p className="ia-note">Password changed. You have been signed out everywhere.</p>
          <button className="ia-btn" onClick={onDone}>Sign in</button>
        </>
      ) : (
        <form onSubmit={onSubmit}>
          <Field label="New password" name="password" type="password" autoComplete="new-password" minLength={10} required autoFocus hint="At least 10 characters." />
          {error && <p className="ia-error" role="alert">{error}</p>}
          <button className="ia-btn" disabled={busy}>{busy ? "Saving…" : "Set password"}</button>
        </form>
      )}
    </Card>
  );
}

function AcceptInvite({ token, onDone, onCancel }) {
  const [invitation, setInvitation] = useState(undefined);
  const [lookupError, setLookupError] = useState(null);
  useEffect(() => {
    api("POST", "/api/auth/invitation/lookup", { token }).then(setInvitation).catch((err) => setLookupError(err.message));
  }, [token]);
  const { busy, error, onSubmit } = useSubmit(async (form) => {
    await api("POST", "/api/auth/invitation/accept", { token, name: form.get("name") || undefined, password: form.get("password") });
    await onDone();
  });

  if (lookupError) return <Card title="Invitation"><p className="ia-error" role="alert">{lookupError}</p><button className="ia-btn" onClick={onCancel}>Continue</button></Card>;
  if (!invitation) return <p className="ia-loading">Loading…</p>;
  return (
    <Card title={`Join ${invitation.organisationName}`} subtitle={`You were invited as ${invitation.role} (${invitation.email}).`}>
      <form onSubmit={onSubmit}>
        {invitation.accountExists ? (
          <Field label="Your Impulse password" name="password" type="password" autoComplete="current-password" required autoFocus hint="You already have an account with this email." />
        ) : (
          <>
            <Field label="Your name" name="name" autoComplete="name" required autoFocus />
            <Field label="Choose a password" name="password" type="password" autoComplete="new-password" minLength={10} required hint="At least 10 characters." />
          </>
        )}
        {error && <p className="ia-error" role="alert">{error}</p>}
        <button className="ia-btn" disabled={busy}>{busy ? "Joining…" : "Accept invitation"}</button>
      </form>
    </Card>
  );
}

function CreateOrganisation({ me, onDone }) {
  const { busy, error, onSubmit } = useSubmit(async (form) => {
    await api("POST", "/api/org", { name: form.get("name") });
    await onDone();
  });
  const signOut = async () => { await api("POST", "/api/auth/logout"); window.location.reload(); };
  return (
    <Card title="Create an organisation" subtitle={`${me.user.email} does not belong to an organisation. Create one, or ask an owner to invite you.`}>
      <form onSubmit={onSubmit}>
        <Field label="Organisation" name="name" required autoFocus />
        {error && <p className="ia-error" role="alert">{error}</p>}
        <button className="ia-btn" disabled={busy}>{busy ? "Creating…" : "Create organisation"}</button>
      </form>
      <div className="ia-links"><button type="button" onClick={signOut}>Sign out</button></div>
    </Card>
  );
}
