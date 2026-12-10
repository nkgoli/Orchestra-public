/** Native window port fixture exposes observable chrome state and optional delayed/failing handlers. */

import type { WindowChromeAction, WindowChromePort, WindowChromeState } from "../../app/src/shell/ports.js";

/** Deterministic native-window fake, including explicit failure and delayed receipts. */
export class FakeWindowChrome implements WindowChromePort {
  readonly actions: WindowChromeAction[] = [];
  state: WindowChromeState = { supported: true, development: true, decorated: true, maximized: false };
  observationHandler?: () => Promise<WindowChromeState>;
  requestHandler?: (action: WindowChromeAction) => Promise<void>;
  minimized = false;
  hidden = false;

  /** Return copied chrome state or delegate to the scripted observation handler. */
  async observe(): Promise<WindowChromeState> {
    return this.observationHandler === undefined ? { ...this.state } : this.observationHandler();
  }
  /** Record the action and apply its handler or the supported fake window-state transition. */
  async request(action: WindowChromeAction): Promise<void> {
    this.actions.push(action);
    if (this.requestHandler !== undefined) return this.requestHandler(action);
    if (!this.state.supported) throw new Error("WINDOW_CHROME_UNSUPPORTED");
    if (action === "activate" || action === "restore") this.state = { ...this.state, decorated: action === "restore" };
    if (action === "toggleMaximize") this.state = { ...this.state, maximized: !this.state.maximized };
    if (action === "minimize") this.minimized = true;
    if (action === "close") this.hidden = true;
  }
}
