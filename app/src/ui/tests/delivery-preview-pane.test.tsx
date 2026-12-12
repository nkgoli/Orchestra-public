// Verifies delivery Preview rendering, resizing, observation, and lifecycle controls.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import type { DeliveryPreviewProjection } from "../../core/delivery-preview.js";
import {
  DeliveryPreviewPane,
  readinessFailureCode,
} from "../DeliveryPreviewPane.js";
import { assertUICase } from "../../tests/scenario-case.js";
import { PreviewDesigns, PreviewInViewContext } from "../point-context.js";

let container: HTMLDivElement;

let root: Root;

let originalBounds: typeof HTMLElement.prototype.getBoundingClientRect;

const ready: DeliveryPreviewProjection = {
  projectId: "project:one",
  state: "ready",
  sessionGeneration: 3,
  descriptor: {
    kind: "staticWeb",
    entryPoint: "index.html",
    outputRevision: "a".repeat(64),
  },
  url:
    "http://127.0.0.1:49152/orchestra-preview/" +
    "abcdefghijklmnopqrstuvwxyzABCDEF/",
  files: ["app.js", "index.html"],
  logs: [{
    sequence: 1,
    observedAt: "2026-07-30T00:00:00.000Z",
    stream: "lifecycle",
    message: "Preview is ready.",
  }],
};

const readyDocumentReadiness = {
  readyState: "complete" as const,
  path: "/orchestra-preview/abcdefghijklmnopqrstuvwxyzABCDEF/",
  bodyChildElementCount: 1,
};

const scenarioFixture0 = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  originalBounds = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = vi.fn(() => ({
    x: 400,
    y: 100,
    top: 100,
    left: 400,
    right: 1000,
    bottom: 700,
    width: 600,
    height: 600,
    toJSON: () => ({}),
  }));
  vi.stubGlobal("ResizeObserver", class {

    /** Registers the element observed by this browser API fixture. */ observe() {}

    /** Releases the fixture observer and its retained targets. */ disconnect() {}

    /** Removes one target from the fixture observer. */ unobserve() {}
  });
  vi.stubGlobal(
    "requestAnimationFrame",
    (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    },
  );
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
};

const scenarioFixture1 = async () => {
  await act(async () => root.unmount());
  container.remove();
  HTMLElement.prototype.getBoundingClientRect = originalBounds;
  vi.useRealTimers();
  vi.unstubAllGlobals();
};

it("UI-157/NFR-MNT-001: delivery-preview-pane scenario", async () => {
  // "ADR-074/128 presentation-only delivery preview pane"
  {
    await assertUICase("preserves stable native Preview failure reasons across Tauri rejection shapes", () => {
        expect(readinessFailureCode("DELIVERY_PREVIEW_READINESS_TIMEOUT")).toBe(
          "DELIVERY_PREVIEW_READINESS_TIMEOUT",
        );
        expect(readinessFailureCode({
          error: { message: "command rejected: DELIVERY_PREVIEW_READINESS_EXECUTION_FAILED" },
        })).toBe("DELIVERY_PREVIEW_READINESS_EXECUTION_FAILED");
        expect(readinessFailureCode({
          message: "invalid args `request`: unknown field `operation`",
        })).toBe("DELIVERY_PREVIEW_READINESS_REQUEST_INVALID");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("waits for the visible document to finish loading", async () => {
        vi.useFakeTimers();
        const client = {
          observe: vi.fn(async () => ready),
          start: vi.fn(async () => ready),
          restart: vi.fn(async () => ready),
          stop: vi.fn(async () => ({ ...ready, state: "stopped" as const, url: undefined })),
        };
        let summaries = 0;
        const webview = {
          open: vi.fn(async () => undefined),
          layout: vi.fn(async () => undefined),
          setShellObscured: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          probeReadiness: vi.fn(async () => ({
            ...readyDocumentReadiness,
            readyState: summaries++ === 0 ? "interactive" as const : "complete" as const,
          })),
        };

        await act(async () => {
          root.render(
            <DeliveryPreviewPane
              projectId="project:one"
              client={client}
              webview={webview}
              onOpenEvidence={vi.fn()}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(webview.probeReadiness).toHaveBeenCalledTimes(1);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(250);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(webview.probeReadiness).toHaveBeenCalledTimes(2);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    for (const [route, matches] of [
      [readyDocumentReadiness.path + "settings/profile", true],
      [readyDocumentReadiness.path.slice(0, -1) + "-other/settings", false],
    ] as const) {
      await assertUICase(matches ? "accepts a nested redirect inside this Preview" : "rejects a lookalike Preview path across successful status polls", async () => {
        vi.useFakeTimers();
        const client = {
          observe: vi.fn(async () => ready),
          start: vi.fn(async () => ready),
          restart: vi.fn(async () => ready),
          stop: vi.fn(async () => ({ ...ready, state: "stopped" as const, url: undefined })),
        };
        const webview = {
          open: vi.fn(async () => undefined),
          layout: vi.fn(async () => undefined),
          setShellObscured: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          probeReadiness: vi.fn(async () => ({ ...readyDocumentReadiness, path: route })),
        };
        const record = vi.fn(async () => ({ diagnosticId: "preview-test" }));
        await act(async () => {
          root.render(<DeliveryPreviewPane projectId="project:one" client={client} webview={webview}
            diagnostics={{ record, reveal: vi.fn(async () => undefined) }} onOpenEvidence={vi.fn()} />);
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(7_000); });
        expect(client.observe.mock.calls.length).toBeGreaterThan(1);
        expect(webview.open).toHaveBeenCalledTimes(1);
        expect(webview.probeReadiness).toHaveBeenCalledTimes(matches ? 1 : 24);
        expect(record).toHaveBeenCalledWith(expect.objectContaining(matches
          ? { code: "APP_DELIVERY_PREVIEW_WEBVIEW_READY" }
          : { code: "APP_DELIVERY_PREVIEW_FAILED", reasonCode: "DELIVERY_PREVIEW_WEBVIEW_DOCUMENT_MISMATCH" }));
        expect(container.querySelector('[role="alert"]') !== null).toBe(!matches);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
    }

    await assertUICase("ADR-074/UI-158: recreates one stalled presentation WebView", async () => {
        vi.useFakeTimers();
        const client = {
          observe: vi.fn(async () => ready),
          start: vi.fn(async () => ready),
          restart: vi.fn(async () => ready),
          stop: vi.fn(async () => ({ ...ready, state: "stopped" as const, url: undefined })),
        };
        let readinessProbes = 0;
        const webview = {
          open: vi.fn(async () => undefined),
          layout: vi.fn(async () => undefined),
          setShellObscured: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          probeReadiness: vi.fn(async () => {
            readinessProbes += 1;
            if (readinessProbes <= 3) {
              throw new Error("DELIVERY_PREVIEW_READINESS_TIMEOUT");
            }
            return readyDocumentReadiness;
          }),
        };
        const diagnosticRecords: Array<{ readonly code: string }> = [];

        await act(async () => {
          root.render(
            <DeliveryPreviewPane
              projectId="project:one"
              client={client}
              webview={webview}
              diagnostics={{
                record: vi.fn(async (event) => {
                  diagnosticRecords.push(event);
                  return { diagnosticId: `diagnostic-${diagnosticRecords.length}` };
                }),
                reveal: vi.fn(async () => undefined),
              }}
              onOpenEvidence={vi.fn()}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(webview.open).toHaveBeenCalledTimes(2);
        expect(webview.close).toHaveBeenCalledTimes(1);
        expect(diagnosticRecords).toEqual(expect.arrayContaining([
          expect.objectContaining({
            code: "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERY_STARTED",
          }),
          expect.objectContaining({
            code: "APP_DELIVERY_PREVIEW_WEBVIEW_RECOVERED",
          }),
          expect.objectContaining({
            code: "APP_DELIVERY_PREVIEW_WEBVIEW_READY",
          }),
        ]));
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("observes absent output without making renderer mount own the process lifecycle", async () => {
        const client = {
          observe: vi.fn(async () => ({
            projectId: "project:one",
            state: "absent" as const,
            sessionGeneration: 0,
            files: [],
            logs: [],
          })),
          start: vi.fn(async () => ready),
          restart: vi.fn(async () => ready),
          stop: vi.fn(async () => ({
            ...ready,
            state: "stopped" as const,
            url: undefined,
          })),
        };
        const webview = {
          open: vi.fn(async () => undefined),
          layout: vi.fn(async () => undefined),
          setShellObscured: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          probeReadiness: vi.fn(async () => readyDocumentReadiness),
        };
        await act(async () => {
          root.render(
            <DeliveryPreviewPane
              projectId="project:one"
              client={client}
              webview={webview}
              onOpenEvidence={vi.fn()}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(client.start).not.toHaveBeenCalled();
        expect(webview.open).not.toHaveBeenCalled();
        expect(container.textContent).toContain("Nothing to preview yet");
        expect(container.textContent).toContain("When the Agent delivers something you can run, it opens here.");
        // Nothing is starting, so nothing spins.
        expect(container.querySelector(".delivery-preview__waiting > span")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("A stopped or failed Preview says what to do and does not spin", async () => {
        const webview = {
          open: vi.fn(async () => undefined),
          layout: vi.fn(async () => undefined),
          setShellObscured: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          probeReadiness: vi.fn(async () => readyDocumentReadiness),
        };
        for (const [state, title, detail] of [
          ["failed", "Preview couldn't start", "Reload to try again, or ask the Agent to check how the app starts."],
          ["stopped", "Stopped", "The preview server has stopped. Reload to start it again."],
        ] as const) {
          const client = {
            observe: vi.fn(async () => ({ ...ready, state, url: undefined })),
            start: vi.fn(async () => ready),
            restart: vi.fn(async () => ready),
            stop: vi.fn(async () => ({ ...ready, state: "stopped" as const, url: undefined })),
          };
          await act(async () => {
            root.render(<DeliveryPreviewPane key={state} projectId="project:one" client={client} webview={webview} onOpenEvidence={vi.fn()} />);
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
          });
          const waiting = container.querySelector<HTMLElement>(".delivery-preview__waiting")!;
          expect(waiting.querySelector("strong")?.textContent).toBe(title);
          expect(waiting.querySelector("p")?.textContent).toBe(detail);
          expect(waiting.querySelector(":scope > span")).toBeNull();
          expect(client.start).not.toHaveBeenCalled();
        }
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("renders browser-style Preview controls and reloads the managed application", async () => {
        const client = {
          observe: vi.fn(async () => ready),
          start: vi.fn(async () => ready),
          restart: vi.fn(async () => ready),
          stop: vi.fn(async () => ({
            ...ready,
            state: "stopped" as const,
            url: undefined,
          })),
        };
        const webview = {
          open: vi.fn(async () => undefined),
          layout: vi.fn(async () => undefined),
          setShellObscured: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          probeReadiness: vi.fn(async () => readyDocumentReadiness),
        };
        await act(async () => {
          root.render(
            <DeliveryPreviewPane
              projectId="project:one"
              client={client}
              webview={webview}
              onOpenEvidence={vi.fn()}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(container.querySelector('[aria-label="Output views"]')).toBeNull();
        expect(container.querySelector(".delivery-preview__header")).toBeNull();
        const address = container.querySelector<HTMLInputElement>(
          '[aria-label="Preview address"]',
        );
        expect(address?.value).toBe("index.html");
        expect(address?.readOnly).toBe(true);
        expect(container.textContent).not.toContain("127.0.0.1");
        const reload = container.querySelector<HTMLButtonElement>(
          '[aria-label="Reload preview"]',
        );
        expect(reload).not.toBeNull();
        await act(async () => reload?.click());

        expect(client.restart).toHaveBeenCalledWith("project:one");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("keeps one native WebView for repeated observations of the same session", async () => {
        vi.useFakeTimers();
        let observation = 0;
        const client = {
          observe: vi.fn(async () => ({
            ...ready,
            logs: [{
              ...ready.logs[0]!,
              message: `Preview observation ${++observation}.`,
            }],
          })),
          start: vi.fn(async () => ready),
          restart: vi.fn(async () => ready),
          stop: vi.fn(async () => ({ ...ready, state: "stopped" as const, url: undefined })),
        };
        const webview = {
          open: vi.fn(async () => undefined),
          layout: vi.fn(async () => undefined),
          setShellObscured: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          probeReadiness: vi.fn(async () => readyDocumentReadiness),
        };

        await act(async () => {
          root.render(
            <DeliveryPreviewPane
              projectId="project:one"
              client={client}
              webview={webview}
              onOpenEvidence={vi.fn()}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_000);
          await Promise.resolve();
        });

        expect(client.observe).toHaveBeenCalledTimes(2);
        expect(webview.open).toHaveBeenCalledTimes(1);
        expect(webview.close).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("repositions the native child when its workspace moves without resizing the host", async () => {
        let hostLeft = 400;
        HTMLElement.prototype.getBoundingClientRect = vi.fn(function (this: HTMLElement) {
          if (this.classList.contains("delivery-preview__webview-host")) {
            return {
              x: hostLeft,
              y: 100,
              top: 100,
              left: hostLeft,
              right: hostLeft + 600,
              bottom: 700,
              width: 600,
              height: 600,
              toJSON: () => ({}),
            } as DOMRect;
          }
          return {
            x: 0,
            y: 0,
            top: 0,
            left: 0,
            right: 1_600,
            bottom: 900,
            width: 1_600,
            height: 900,
            toJSON: () => ({}),
          } as DOMRect;
        });
        const observed: Array<{
          readonly callback: ResizeObserverCallback;
          readonly elements: Set<Element>;
        }> = [];
        vi.stubGlobal("ResizeObserver", class {
          readonly entry: {
            readonly callback: ResizeObserverCallback;
            readonly elements: Set<Element>;
          };

          /** function Object() { [native code] } */ constructor(callback: ResizeObserverCallback) {
            this.entry = { callback, elements: new Set() };
            observed.push(this.entry);
          }

          /** Registers the element observed by this browser API fixture. */ observe(element: Element) {
            this.entry.elements.add(element);
          }

          /** Releases the fixture observer and its retained targets. */ disconnect() {}

          /** Removes one target from the fixture observer. */ unobserve(element: Element) {
            this.entry.elements.delete(element);
          }
        });
        const client = {
          observe: vi.fn(async () => ready),
          start: vi.fn(async () => ready),
          restart: vi.fn(async () => ready),
          stop: vi.fn(async () => ({ ...ready, state: "stopped" as const, url: undefined })),
        };
        const webview = {
          open: vi.fn(async () => undefined),
          layout: vi.fn(async () => undefined),
          setShellObscured: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          probeReadiness: vi.fn(async () => readyDocumentReadiness),
        };

        await act(async () => {
          root.render(
            <div className="factory-workspace">
              <main className="factory-chat" />
              <aside className="workspace-tabs">
                <DeliveryPreviewPane
                  projectId="project:one"
                  client={client}
                  webview={webview}
                  onOpenEvidence={vi.fn()}
                />
              </aside>
            </div>,
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        const workspace = container.querySelector(".factory-workspace")!;
        const workspaceObserver = observed.find(({ elements }) =>
          elements.has(workspace));
        expect(workspaceObserver).toBeDefined();
        expect(webview.open).toHaveBeenCalledWith(expect.objectContaining({
          bounds: expect.objectContaining({ x: 400, width: 600 }),
        }));

        hostLeft = 980;

        act(() => {
          workspaceObserver?.callback([], {} as ResizeObserver);
        });

        expect(webview.layout).toHaveBeenLastCalledWith(expect.objectContaining({
          bounds: expect.objectContaining({ x: 980, width: 600 }),
          visible: true,
        }));
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("hides the native WebView while a dialog obscures it and restores it after", async () => {
        const client = {
          observe: vi.fn(async () => ready),
          start: vi.fn(async () => ready),
          restart: vi.fn(async () => ready),
          stop: vi.fn(async () => ({ ...ready, state: "stopped" as const, url: undefined })),
        };
        const webview = {
          open: vi.fn(async () => undefined),
          layout: vi.fn(async () => undefined),
          setShellObscured: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
          probeReadiness: vi.fn(async () => readyDocumentReadiness),
        };

        const render = (obscured: boolean) =>

          act(async () => {
            root.render(
              <DeliveryPreviewPane
                projectId="project:one"
                client={client}
                webview={webview}
                obscured={obscured}
                onOpenEvidence={vi.fn()}
              />,
            );
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
          });

        await render(true);
        expect(webview.open).not.toHaveBeenCalled();
        await render(false);
        expect(webview.open).toHaveBeenCalledTimes(1);
        await render(true);
        expect(webview.layout).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false }));
        await render(false);
        expect(webview.open).toHaveBeenCalledTimes(1);
        expect(webview.close).not.toHaveBeenCalled();
        expect(webview.layout).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true }));
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  await assertUICase("ADR-498/UI-175: Point hides the live view, draws the page at the path the WebView shows, and reports the pointed element", async () => {
    const created: string[] = [];
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: vi.fn(() => { created.push("blob:page"); return "blob:page"; }),
      revokeObjectURL: vi.fn(),
    }));
    const elements = [
      { path: "main", tag: "main", text: "Settings Save", box: { x: 0, y: 0, width: 600, height: 400 } },
      { path: "main > form > button", tag: "button", text: "Save", label: "Save settings", box: { x: 24, y: 300, width: 120, height: 40 } },
    ];
    const client = {
      observe: vi.fn(async () => ready),
      start: vi.fn(async () => ready),
      restart: vi.fn(async () => ready),
      stop: vi.fn(async () => ({ ...ready, state: "stopped" as const, url: undefined })),
      snapshot: vi.fn(async () => ({ path: "/settings", width: 600, height: 600, image: btoa("\u0089PNG\r\n\u001a\nfake"), elements })),
    };
    const webview = {
      open: vi.fn(async () => undefined),
      layout: vi.fn(async () => undefined),
      setShellObscured: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      probeReadiness: vi.fn(async () => ({ ...readyDocumentReadiness, path: "/orchestra-preview/abcdefghijklmnopqrstuvwxyzABCDEF/settings" })),
    };
    const reported: (import("../../core/project-designs.js").DesignInView | undefined)[] = [];
    await act(async () => {
      root.render(
        <PreviewInViewContext.Provider value={(inView) => { reported.push(inView); }}>
          <DeliveryPreviewPane projectId="project:one" client={client} webview={webview} onOpenEvidence={vi.fn()} />
        </PreviewInViewContext.Provider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const point = container.querySelector<HTMLButtonElement>(".delivery-preview__point");
    expect(point?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      point!.click();
      for (let index = 0; index < 6; index += 1) await Promise.resolve();
    });
    // The native view is hidden, and the page is drawn at the pane's size at the path the WebView shows, capability and all.
    expect(webview.layout).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false }));
    expect(client.snapshot).toHaveBeenCalledWith("project:one",
      { width: 600, height: 600, path: "/orchestra-preview/abcdefghijklmnopqrstuvwxyzABCDEF/settings" }, expect.any(AbortSignal));
    const targets = [...container.querySelectorAll<HTMLButtonElement>(".point-picker__target")];
    expect(targets.map((target) => target.getAttribute("aria-label"))).toEqual(["Main area “Settings Save”", "Button “Save”"]);
    expect(targets.map((target) => target.tabIndex)).toEqual([0, -1]);
    expect(container.querySelector(".point-picker img")?.getAttribute("src")).toBe("blob:page");
    // Pointing at the button names it in the message box; the next message carries the page and the element, never the picture's box.
    await act(async () => { targets[1]!.click(); });
    const inView = reported.at(-1);
    expect(inView?.label).toBe("Preview › /settings › Button “Save”");
    await expect(inView!.prepare()).resolves.toEqual({ preview: { path: "/settings",
      element: { path: "main > form > button", tag: "button", text: "Save", label: "Save settings" } } });
    expect(container.querySelector(".point-picker__hint")?.textContent).toContain("Pointing at Button “Save”");
    // Escape goes back to the live view, which is laid out visible again; the element stays named.
    await act(async () => {
      targets[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await Promise.resolve();
    });
    expect(container.querySelector(".point-picker")).toBeNull();
    expect(webview.layout).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true }));
    expect(reported.at(-1)?.label).toBe("Preview › /settings › Button “Save”");
    // Without a snapshot route, or outside a project workspace, the pane offers no Point.
    await act(async () => {
      root.render(<DeliveryPreviewPane projectId="project:one" client={client} webview={webview} onOpenEvidence={vi.fn()} />);
      await Promise.resolve();
    });
    expect(container.querySelector(".delivery-preview__point")).toBeNull();
    expect(reported.at(-1)).toBeUndefined();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157: select a revision outside the history window without substituting a missing screen", async () => {
    const { PreviewDesignReference } = await import("../PreviewDesignReference.js");
    const screenImage = vi.fn(async () => new Blob(["image"]));
    const load = Object.assign(vi.fn(async (name: string, revision: number) => ({
      name, revision, history: Array.from({ length: 50 }, (_, i) => ({ revision: 150 - i })),
      screens: revision === 150 ? [{ id: "home", title: "Home" }, { id: "details", title: "Details" }]
        : [{ id: "home", title: "Home" }],
    } as unknown as import("../../core/project-designs.js").ProjectDesignView)), { screenImage });
    await act(async () => root.render(<PreviewDesigns.Provider value={{ load, attach: true, designs: [
      { name: "study", title: "Study", revision: 150, screens: 2, savedBy: "human", savedAt: "" },
    ] }}><PreviewDesignReference /></PreviewDesigns.Provider>));
    const choose = async (screen: string) => act(async () => {
      const picker = container.querySelectorAll("select")[2]!;
      picker.value = screen;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await choose("details");
    const input = container.querySelector("input")!;
    const open = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    for (const value of ["0", "151", "1.3", "100"]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(open.disabled).toBe(value !== "100");
    }
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => open.click());
    expect(load).toHaveBeenLastCalledWith("study", 100, expect.any(AbortSignal));
    expect(container.textContent).toContain("Choose another screen");
    expect(screenImage).not.toHaveBeenCalledWith("study", 100, expect.any(String), expect.any(AbortSignal));
    await choose("home");
    expect(screenImage).toHaveBeenLastCalledWith("study", 100, "home", expect.any(AbortSignal));
    expect(container.textContent).toContain("Design · revision 100");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("UI-157: review captures only on request, flattens edits locally and compares a pinned saved design", async () => {
    await import("../PreviewReview.js");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = {
      observe: vi.fn(async () => ready), start: vi.fn(async () => ready), restart: vi.fn(async () => ready),
      stop: vi.fn(async () => ({ ...ready, state: "stopped" as const, url: undefined })), snapshot: vi.fn(),
    };
    const webview = {
      open: vi.fn(async () => undefined), layout: vi.fn(async () => undefined),
      setShellObscured: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
      capture: vi.fn().mockResolvedValueOnce(new Uint8Array([1, 2, 3]).buffer).mockRejectedValue(new Error("unavailable")),
      probeReadiness: vi.fn(async () => readyDocumentReadiness),
    };
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 600, height: 400, close })));
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: vi.fn(() => "blob:design"), revokeObjectURL: vi.fn(),
    }));
    const context = { clearRect: vi.fn(), drawImage: vi.fn(), fillRect: vi.fn(), strokeRect: vi.fn() };
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const encode = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => callback(new Blob(["clean"])));
    const reported = vi.fn();
    const screenImage = vi.fn(async () => new Blob(["design"]));
    const load = Object.assign(vi.fn(async (name: string, revision: number) => ({
      name, revision, screens: [{ id: "home", title: "Home" }, { id: "cart", title: "Cart" }],
      history: [{ revision: 4 }, { revision: 3 }],
    } as unknown as import("../../core/project-designs.js").ProjectDesignView)), { screenImage });
    const button = (name: string) => Array.from(container.querySelectorAll("button")).find((b) => b.textContent === name)!;
    const click = async (name: string) => { await act(async () => { button(name).click(); }); };
    const render = (obscured: boolean) => act(async () => {
        root.render(<PreviewInViewContext.Provider value={reported}>
          <PreviewDesigns.Provider value={{ load, attach: true, designs: [
            { name: "shop", title: "Shop", revision: 4, screens: 2, savedBy: "human", savedAt: "" },
          ] }}>
            <DeliveryPreviewPane projectId="project:one" client={client} webview={webview} obscured={obscured} onOpenEvidence={vi.fn()} />
          </PreviewDesigns.Provider>
        </PreviewInViewContext.Provider>);
      });
    try {
      await render(false);
      expect(webview.capture).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
      await click("Annotate");
      expect(webview.capture).toHaveBeenCalledWith({ projectId: "project:one", sessionGeneration: 3 });
      expect(client.snapshot).not.toHaveBeenCalled();
      expect(webview.layout).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false }));
      expect(container.textContent).toContain("Visible Preview");
      expect(encode).not.toHaveBeenCalled();
      await click("Compare design");
      expect(screenImage).toHaveBeenCalledWith("shop", 4, "home", expect.any(AbortSignal));
      for (const [index, value] of [[1, "3"], [2, "cart"]] as const) {
        await act(async () => {
          const select = container.querySelectorAll("select")[index]!;
          select.value = value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
      }
      expect(screenImage).toHaveBeenLastCalledWith("shop", 3, "cart", expect.any(AbortSignal));
      expect(container.textContent).toContain("Design · revision 3");
      const canvas = container.querySelector("canvas")!;
      const mark = async (name: string) => {
        await click(name);
        for (const key of ["Enter", "ArrowRight", "ArrowDown", "Enter"]) {
          await act(async () => { canvas.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
        }
      };
      await mark("Redact");
      expect(context.fillRect).toHaveBeenCalledWith(0, 0, 10, 10);
      await mark("Crop");
      expect([canvas.width, canvas.height]).toEqual([10, 10]);
      expect(encode).not.toHaveBeenCalled();
      await click("Attach to chat");
      expect(encode).toHaveBeenCalledOnce();
      const staged = reported.mock.calls.at(-1)![0];
      expect((await staged.prepare()).frame.size).toBe(5);
      await render(true);
      await render(false);
      expect(webview.open).toHaveBeenCalledOnce();
      expect(webview.close).not.toHaveBeenCalled();
      expect(webview.layout).toHaveBeenLastCalledWith(expect.objectContaining({ visible: false }));
      expect(container.querySelector("canvas")).toBe(canvas);
      expect(reported.mock.calls.at(-1)![0]).toBe(staged);
      client.observe.mockRejectedValueOnce(new Error("unavailable"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(button("Try again").disabled).toBe(true);
      await click("Try again");
      expect(client.restart).not.toHaveBeenCalled();
      await click("Undo");
      expect([canvas.width, canvas.height]).toEqual([600, 400]);
      expect(await staged.prepare()).toHaveProperty("refused");
      expect(reported).toHaveBeenLastCalledWith(undefined);
      await click("Back to live");
      expect(button("Try again").disabled).toBe(false);
      expect(close).toHaveBeenCalled();
      expect(webview.layout).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true }));
      await click("Annotate");
      expect(container.textContent).toContain("Choose a manual screenshot");
      expect(client.snapshot).not.toHaveBeenCalled();
    } finally { getContext.mockRestore(); encode.mockRestore(); }
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
}, 120_000);
