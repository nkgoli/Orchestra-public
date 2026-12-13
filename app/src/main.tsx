/** Initialize appearance and resume presentation before mounting the desktop UI with its native shell ports. */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./ui/App.js";
import { initializeAppearance } from "./ui/appearance.js";
import { ProjectResumeStore } from "./ui/project-resume-store.js";
import { resolveShellPorts } from "./shell/runtime.js";
import { WindowChromeContext } from "./ui/window-chrome-context.js";
import "./ui/orchestra.css";
import "./ui/workspace-appearance.css";
import "./ui/workspace-palettes.css";

const root = document.getElementById("root");
if (root === null) {
  throw new Error("Orchestra root element is missing");
}

// Apply persisted presentation before the first render to avoid a theme or resume-state flash.
initializeAppearance();
new ProjectResumeStore(window.localStorage).beginPresentation();
const shell = resolveShellPorts();

createRoot(root).render(
  <StrictMode>
    <WindowChromeContext value={shell.windowChrome}><App shell={shell} /></WindowChromeContext>
  </StrictMode>,
);
