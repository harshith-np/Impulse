// Floating account control shown over App.jsx: who is signed in, which organisation,
// switching, member management (owners) and sign out.
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api.js";

const ROLE_LABEL = { owner: "Owner", coach: "Coach", viewer: "Read-only" };
const initials = (name) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "?";

export default function AccountMenu({ me }) {
  const [open, setOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [error, setError] = useState(null);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);

  // App.jsx keeps its own copy of the data in memory, so changing who or which organisation is
  // signed in always reloads the page rather than swapping state underneath it.
  const run = async (fn) => {
    setError(null);
    try { await fn(); window.location.reload(); } catch (err) { setError(err.message); }
  };
  const switchTo = (id) => run(() => api("POST", "/api/auth/switch-organisation", { organisationId: id }));
  const signOut = () => run(() => api("POST", "/api/auth/logout"));
  const newOrganisation = () => {
    const name = window.prompt("Name of the new organisation");
    if (name?.trim()) run(() => api("POST", "/api/org", { name: name.trim() }));
  };

  const others = me.organisations.filter((o) => o.id !== me.organisation.id);
  return (
    <div className="ia-account" ref={ref}>
      {open && (
        <div className="ia-menu" role="menu">
          <div className="ia-menu-head">
            <strong>{me.user.name}</strong>
            <span>{me.user.email}</span>
          </div>
          <div className="ia-menu-org">
            <span className="ia-menu-label">Organisation</span>
            <strong>{me.organisation.name}</strong>
            <span className={`ia-role ia-role-${me.role}`}>{ROLE_LABEL[me.role]}</span>
          </div>
          {others.length > 0 && (
            <div className="ia-menu-group">
              <span className="ia-menu-label">Switch to</span>
              {others.map((o) => <button key={o.id} role="menuitem" onClick={() => switchTo(o.id)}>{o.name}</button>)}
            </div>
          )}
          <div className="ia-menu-group">
            <button role="menuitem" onClick={() => { setOpen(false); setMembersOpen(true); }}>Members</button>
            <button role="menuitem" onClick={newOrganisation}>New organisation…</button>
            <button role="menuitem" onClick={signOut}>Sign out</button>
          </div>
          {error && <p className="ia-error" role="alert">{error}</p>}
        </div>
      )}
      <button className="ia-account-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)} title={`${me.user.name} · ${me.organisation.name}`}>
        <span className="ia-avatar">{initials(me.user.name)}</span>
        <span className="ia-account-org">{me.organisation.name}</span>
        {me.role === "viewer" && <span className="ia-role ia-role-viewer">Read-only</span>}
      </button>
      {membersOpen && <MembersDialog me={me} onClose={() => setMembersOpen(false)} />}
    </div>
  );
}

function MembersDialog({ me, onClose }) {
  const [org, setOrg] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const isOwner = me.role === "owner";

  const load = useCallback(async () => {
    try { setOrg(await api("GET", "/api/org")); } catch (err) { setError(err.message); }
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const act = async (fn, message) => {
    setError(null); setNotice(null);
    try { await fn(); if (message) setNotice(message); await load(); } catch (err) { setError(err.message); }
  };
  const invite = (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    act(async () => {
      await api("POST", "/api/org/invitations", { email: data.get("email"), role: data.get("role") });
      form.reset();
    }, `Invitation sent to ${data.get("email")}.`);
  };
  // Typing the name is the confirmation, so this cannot happen by a stray click.
  const deleteOrganisation = () => {
    const typed = window.prompt(`This permanently deletes ${me.organisation.name} and every athlete, programme and record in it. Members keep their accounts.

Export a backup first if you may need the data.

Type the organisation name to confirm:`);
    if (typed === null) return;
    act(async () => {
      await api("DELETE", "/api/org", { confirmName: typed });
      window.location.reload();
    });
  };

  const remove = (m) => {
    const self = m.userId === me.user.id;
    if (!window.confirm(self ? `Leave ${me.organisation.name}?` : `Remove ${m.name} from ${me.organisation.name}?`)) return;
    act(async () => {
      await api("DELETE", `/api/org/members/${m.userId}`);
      if (self) window.location.reload();
    });
  };

  return (
    <div className="ia-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="ia-dialog" role="dialog" aria-modal="true" aria-label="Members">
        <header>
          <h2>Members of {me.organisation.name}</h2>
          <button className="ia-close" onClick={onClose} aria-label="Close">×</button>
        </header>
        {error && <p className="ia-error" role="alert">{error}</p>}
        {notice && <p className="ia-notice" role="status">{notice}</p>}
        {!org ? <p className="ia-loading">Loading…</p> : (
          <>
            <ul className="ia-members">
              {org.members.map((m) => (
                <li key={m.userId}>
                  <div><strong>{m.name}{m.userId === me.user.id && " (you)"}</strong><span>{m.email}</span></div>
                  {isOwner ? (
                    <select aria-label={`Role of ${m.name}`} value={m.role} onChange={(e) => act(() => api("PATCH", `/api/org/members/${m.userId}`, { role: e.target.value }))}>
                      <option value="owner">Owner</option><option value="coach">Coach</option><option value="viewer">Read-only</option>
                    </select>
                  ) : <span className={`ia-role ia-role-${m.role}`}>{ROLE_LABEL[m.role]}</span>}
                  {(isOwner || m.userId === me.user.id) && (
                    <button className="ia-link-danger" onClick={() => remove(m)}>{m.userId === me.user.id ? "Leave" : "Remove"}</button>
                  )}
                </li>
              ))}
            </ul>
            {isOwner && (
              <>
                {org.invitations.length > 0 && (
                  <>
                    <h3>Pending invitations</h3>
                    <ul className="ia-members">
                      {org.invitations.map((i) => (
                        <li key={i.id}>
                          <div><strong>{i.email}</strong><span>{ROLE_LABEL[i.role]} · expires {new Date(i.expiresAt).toLocaleDateString()}</span></div>
                          <button className="ia-link-danger" onClick={() => act(() => api("DELETE", `/api/org/invitations/${i.id}`))}>Revoke</button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                <h3>Invite someone</h3>
                <form className="ia-invite" onSubmit={invite}>
                  <input name="email" type="email" placeholder="name@example.com" aria-label="Email" required />
                  <select name="role" aria-label="Role" defaultValue="coach">
                    <option value="coach">Coach</option><option value="viewer">Read-only</option><option value="owner">Owner</option>
                  </select>
                  <button className="ia-btn">Send invitation</button>
                </form>
                <p className="ia-hint">Owners manage members and can import or restore data. Coaches read and edit. Read-only members cannot change anything.</p>
                <h3>Delete organisation</h3>
                <p className="ia-hint">Removes this organisation and all of its data for everyone. This cannot be undone.</p>
                <div><button className="ia-btn ia-btn-danger" onClick={deleteOrganisation}>Delete organisation…</button></div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
