// Styles for the auth screens and account menu. Class names are prefixed "ia-" so nothing here
// can collide with App.jsx. Palette and type follow the app: Oswald headings, Inter body,
// charcoal text, orange accent.
export const AUTH_CSS = `
@import url('https://fonts.googleapis.com/css2?family=Oswald:wght@500;600;700&family=Inter:wght@400;500;600;700&display=swap');

.ia-page, .ia-account, .ia-overlay, .ia-conflict { font-family: Inter, system-ui, sans-serif; color: #1E2430; -webkit-font-smoothing: antialiased; }
.ia-page { min-height: 100vh; box-sizing: border-box; padding: 48px 16px; background: #F4F5F7; display: flex; flex-direction: column; align-items: center; gap: 28px; }
.ia-page *, .ia-account *, .ia-overlay * { box-sizing: border-box; }

.ia-brand { display: flex; flex-direction: column; align-items: center; gap: 2px; }
.ia-brand-name { font-family: Oswald, sans-serif; font-weight: 700; font-size: 30px; letter-spacing: 0.08em; }
.ia-brand-tag { font-size: 11px; letter-spacing: 0.22em; text-transform: uppercase; color: #6B7280; }

.ia-card { width: 100%; max-width: 400px; background: #fff; border: 1px solid #E5E7EB; border-radius: 12px; padding: 28px; }
.ia-card h1 { font-family: Oswald, sans-serif; font-weight: 600; font-size: 22px; letter-spacing: 0.02em; margin: 0 0 6px; text-transform: uppercase; text-wrap: balance; }
.ia-sub { margin: 0 0 18px; color: #6B7280; font-size: 14px; line-height: 1.5; }
.ia-card form { display: flex; flex-direction: column; gap: 14px; margin-top: 16px; }

.ia-field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; font-weight: 600; }
.ia-field small { font-weight: 400; color: #6B7280; }
.ia-page input, .ia-overlay input, .ia-overlay select {
  font: inherit; font-weight: 400; font-size: 15px; color: inherit; background: #fff;
  border: 1px solid #D1D5DB; border-radius: 8px; padding: 10px 12px; min-width: 0;
}
.ia-page input:focus-visible, .ia-overlay input:focus-visible, .ia-overlay select:focus-visible,
.ia-btn:focus-visible, .ia-links button:focus-visible, .ia-account button:focus-visible, .ia-overlay button:focus-visible {
  outline: 2px solid #F97316; outline-offset: 2px;
}

.ia-btn { font: inherit; font-weight: 600; font-size: 15px; color: #fff; background: #F97316; border: 0; border-radius: 8px; padding: 11px 16px; cursor: pointer; }
.ia-btn:hover { background: #EA6A0C; }
.ia-btn:disabled { opacity: 0.6; cursor: default; }
.ia-btn-danger { background: #B91C1C; padding: 8px 14px; font-size: 14px; }
.ia-btn-danger:hover { background: #991B1B; }

.ia-links { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; margin-top: 18px; }
.ia-links button { font: inherit; font-size: 13px; color: #C2410C; background: none; border: 0; padding: 4px 0; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }

.ia-error, .ia-notice, .ia-note { font-size: 14px; line-height: 1.5; margin: 0; }
.ia-error { color: #B91C1C; background: #FEF2F2; border: 1px solid #FECACA; border-radius: 8px; padding: 10px 12px; }
.ia-notice { color: #166534; background: #F0FDF4; border: 1px solid #BBF7D0; border-radius: 8px; padding: 10px 12px; }
.ia-note { color: #374151; margin: 12px 0 16px; }
.ia-loading { color: #6B7280; font-size: 14px; }
.ia-hint { color: #6B7280; font-size: 12px; line-height: 1.5; margin: 12px 0 0; }

.ia-role { display: inline-block; font-size: 11px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; border-radius: 999px; padding: 2px 8px; background: #F3F4F6; color: #374151; white-space: nowrap; }
.ia-role-owner { background: #FFF1E6; color: #C2410C; }
.ia-role-viewer { background: #EEF2FF; color: #3730A3; }

/* Stale-data bar, pinned to the top over the app */
.ia-conflict { position: fixed; top: 0; left: 0; right: 0; z-index: 2147483002; box-sizing: border-box; display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: 12px 20px; padding: 12px 16px; background: #FFF7ED; border-bottom: 2px solid #F97316; box-shadow: 0 6px 20px rgba(30, 36, 48, 0.18); font-size: 14px; line-height: 1.45; }
.ia-conflict > div { flex: 1 1 320px; max-width: 760px; display: flex; flex-direction: column; gap: 2px; }
.ia-conflict span { color: #4B5563; }
.ia-conflict .ia-btn { flex: none; padding: 8px 18px; }

/* Account control, bottom-right over the app */
.ia-account { position: fixed; right: 16px; bottom: 16px; z-index: 2147483000; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
.ia-account-btn { display: flex; align-items: center; gap: 8px; max-width: 240px; font: inherit; font-size: 13px; font-weight: 600; color: #1E2430; background: #fff; border: 1px solid #E5E7EB; border-radius: 999px; padding: 5px 12px 5px 5px; cursor: pointer; box-shadow: 0 4px 14px rgba(30, 36, 48, 0.12); }
.ia-account-org { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ia-avatar { flex: none; width: 28px; height: 28px; border-radius: 50%; background: #1E2430; color: #fff; font-size: 11px; display: grid; place-items: center; }
.ia-menu { width: 260px; background: #fff; border: 1px solid #E5E7EB; border-radius: 12px; padding: 6px; box-shadow: 0 12px 32px rgba(30, 36, 48, 0.18); font-size: 14px; }
.ia-menu-head, .ia-menu-org { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; padding: 10px; border-bottom: 1px solid #F0F1F3; overflow-wrap: anywhere; }
.ia-menu-head span { color: #6B7280; font-size: 12px; }
.ia-menu-label { font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: #6B7280; }
.ia-menu-group { display: flex; flex-direction: column; padding: 6px 0; border-bottom: 1px solid #F0F1F3; }
.ia-menu-group:last-of-type { border-bottom: 0; }
.ia-menu-group .ia-menu-label { padding: 4px 10px; }
.ia-menu-group button { font: inherit; text-align: left; color: inherit; background: none; border: 0; border-radius: 6px; padding: 8px 10px; cursor: pointer; }
.ia-menu-group button:hover { background: #F4F5F7; }
.ia-menu .ia-error { margin: 6px; }

/* Members dialog */
.ia-overlay { position: fixed; inset: 0; z-index: 2147483001; background: rgba(30, 36, 48, 0.45); display: grid; place-items: center; padding: 16px; }
.ia-dialog { width: 100%; max-width: 560px; max-height: calc(100vh - 32px); overflow-y: auto; background: #fff; border-radius: 12px; padding: 20px 24px 24px; display: flex; flex-direction: column; gap: 12px; }
.ia-dialog header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.ia-dialog h2 { font-family: Oswald, sans-serif; font-weight: 600; font-size: 20px; text-transform: uppercase; letter-spacing: 0.02em; margin: 0; overflow-wrap: anywhere; }
.ia-dialog h3 { font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: #6B7280; margin: 12px 0 0; }
.ia-close { flex: none; font-size: 24px; line-height: 1; width: 32px; height: 32px; color: #6B7280; background: none; border: 0; border-radius: 6px; cursor: pointer; }
.ia-close:hover { background: #F4F5F7; }
.ia-members { list-style: none; margin: 0; padding: 0; }
.ia-members li { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 10px 0; border-bottom: 1px solid #F0F1F3; }
.ia-members li > div { flex: 1 1 180px; min-width: 0; display: flex; flex-direction: column; gap: 2px; overflow-wrap: anywhere; font-size: 14px; }
.ia-members li > div span { color: #6B7280; font-size: 12px; }
.ia-overlay select { padding: 6px 8px; font-size: 13px; }
.ia-link-danger { font: inherit; font-size: 13px; color: #B91C1C; background: none; border: 0; padding: 4px; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.ia-invite { display: flex; flex-wrap: wrap; gap: 8px; }
.ia-invite input { flex: 1 1 200px; }
.ia-invite .ia-btn { padding: 8px 14px; font-size: 14px; }
`;
