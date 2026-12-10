/** UI browser-tab port records requests and invokes optional handlers without creating native webviews. */

import type { BrowserTabWebviewPort } from "../../app/src/shell/ports.js";

type OpenRequest = Parameters<BrowserTabWebviewPort["open"]>[0];
type LayoutRequest = Parameters<BrowserTabWebviewPort["layout"]>[0];

/** UI-159/161: deterministic native-browser fake with scripted delays and failures. */
export class FakeBrowserTabs implements BrowserTabWebviewPort {
  readonly openRequests: OpenRequest[] = [];
  readonly layoutRequests: LayoutRequest[] = [];
  readonly navigations: { readonly tabId: string; readonly url: string }[] = [];
  readonly backRequests: string[] = [];
  readonly forwardRequests: string[] = [];
  readonly reloadRequests: string[] = [];
  readonly closeRequests: string[] = [];
  openHandler?: BrowserTabWebviewPort["open"];
  layoutHandler?: BrowserTabWebviewPort["layout"];
  navigateHandler?: BrowserTabWebviewPort["navigate"];
  backHandler?: BrowserTabWebviewPort["back"];
  forwardHandler?: BrowserTabWebviewPort["forward"];
  reloadHandler?: BrowserTabWebviewPort["reload"];
  closeHandler?: BrowserTabWebviewPort["close"];

  /** Record the original open request and await its optional test handler. */
  async open(request: OpenRequest): Promise<void> {
    this.openRequests.push(request);
    if (this.openHandler !== undefined) return this.openHandler(request);
  }

  /** Record the original layout request and await its optional test handler. */
  async layout(request: LayoutRequest): Promise<void> {
    this.layoutRequests.push(request);
    if (this.layoutHandler !== undefined) return this.layoutHandler(request);
  }

  /** Record the target URL and invoke the configured navigation handler. */
  async navigate(tabId: string, url: string): Promise<void> {
    this.navigations.push({ tabId, url });
    if (this.navigateHandler !== undefined) return this.navigateHandler(tabId, url);
  }

  /** Record back navigation and invoke its optional handler. */
  async back(tabId: string): Promise<void> {
    this.backRequests.push(tabId);
    if (this.backHandler !== undefined) return this.backHandler(tabId);
  }

  /** Record forward navigation and invoke its optional handler. */
  async forward(tabId: string): Promise<void> {
    this.forwardRequests.push(tabId);
    if (this.forwardHandler !== undefined) return this.forwardHandler(tabId);
  }

  /** Record reload and invoke its optional handler. */
  async reload(tabId: string): Promise<void> {
    this.reloadRequests.push(tabId);
    if (this.reloadHandler !== undefined) return this.reloadHandler(tabId);
  }

  /** Record tab closure and invoke its optional handler. */
  async close(tabId: string): Promise<void> {
    this.closeRequests.push(tabId);
    if (this.closeHandler !== undefined) return this.closeHandler(tabId);
  }
}
