// The bridge MUST be imported before App so window.storage exists before App's first load effect.
import "./storageBridge.js";
import { createRoot } from "react-dom/client";
import AuthGate from "./auth/AuthGate.jsx";

// AuthGate mounts App.jsx (unmodified) only once someone is signed in to an organisation.
// No <StrictMode>: App.jsx was authored for a single-mount environment, and StrictMode's
// dev-only double effects would double-fire its startup load/migration writes.
createRoot(document.getElementById("root")).render(<AuthGate />);
