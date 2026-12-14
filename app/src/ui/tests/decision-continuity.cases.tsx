/** UI-157: a changing queue must keep typed feedback and keyboard choices with their original decision. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import { assertUICase } from "../../tests/scenario-case.js";
import { parallelWorkPlan } from "../../../../testkit/ui/fake-project-plans.js";
import type { ConnectionBootstrap } from "../../shell/ports.js";
import { ChatActionFlyout } from "../ChatActionFlyout.js";
import DecisionInbox from "../DecisionInbox.js";

let container: HTMLDivElement;
let root: Root;
const before = () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
};
const after = () => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
};

function click(label: string) {
  const button = [...container.querySelectorAll("button")].find(item =>
    item.textContent === label || item.getAttribute("aria-label") === label);
  if (!button) throw new Error("Missing control " + label);
  act(() => button.click());
}

export async function verifyDecisionContinuity() {
  const fixtures = { before: [before], after: [after] };
  await assertUICase("UI-157: keeps feedback by phase and approval when paging or when the original review disappears", () => {
    const plan = parallelWorkPlan();
    const [art, backend] = plan.reviews!;
    const submit = vi.fn().mockResolvedValue(true);
    const display = (reviews: typeof plan.reviews) => act(() => root.render(<ChatActionFlyout agents={[]}
      plan={{ ...plan, review: reviews![0], reviews }} onPlanDecision={submit}
      defaults={[{ kind: "review", id: art!.approvalId, decidesAt: "2026-12-10T19:00:00.000Z" }]} />));
    display(plan.reviews);
    click("Another round…");
    const field = () => container.querySelector("textarea");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), "Change the sky");
      field()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("Approves automatically at");
    click("Next");
    expect(field()).toBeNull();
    click("Previous");
    expect(field()?.value).toBe("Change the sky");
    display([backend!]);
    expect(container.textContent).toContain("Backend");
    expect(field()).toBeNull();
    expect(container.textContent).not.toContain("Send back for another round");
    expect(container.querySelector("details")?.textContent).toContain("Change the sky");
    display([{ ...art!, approvalId: "replacement" }]);
    expect(field()).toBeNull();
    display([{ ...backend!, approvalId: art!.approvalId }]);
    expect(field()).toBeNull();
    display([]);
    expect(container.querySelector("details")?.textContent).toContain("Change the sky");
    click("Discard feedback");
    expect(container.textContent).not.toContain("Change the sky");
    expect(submit).not.toHaveBeenCalled();
  }, fixtures);

  await assertUICase("UI-157: numeric shortcuts require a visible choice and one unmodified press", async () => {
    const answer = vi.fn().mockResolvedValue(true);
    act(() => root.render(<ChatActionFlyout agents={[]} questions={[{ questionId: "q1", messageId: "m1",
      question: "Where?", choices: ["Here", "There"], askedAt: new Date().toISOString() }]} onQuestionAnswer={answer} />));
    const press = async (options: KeyboardEventInit = {}) => act(async () => {
      container.querySelector(".action-flyout__toggle")!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "1", ...options }));
    });
    click("Minimize");
    await press();
    click("Show what waits on you");
    for (const options of [{ repeat: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true }, { isComposing: true }]) {
      await press(options);
    }
    expect(answer).not.toHaveBeenCalled();
    await press();
    expect(answer).toHaveBeenCalledExactlyOnceWith({ questionId: "q1", answer: { kind: "choice", choice: "Here" } });
  }, fixtures);

  await assertUICase("UI-157: Needs you reads new requests while open, rechecks on reconnect and stops on close", async () => {
    vi.useFakeTimers();
    let items: object[] = [];
    const request = vi.fn(async () => Response.json({ projectId: "p", paused: false, items }));
    vi.stubGlobal("fetch", request);
    const bootstrap = { serviceBaseUrl: "http://127.0.0.1:12000", sessionAuthorization: "session" } as ConnectionBootstrap;
    const open = vi.fn();
    await act(async () => root.render(<DecisionInbox bootstrap={bootstrap} projects={[{ id: "p", name: "Album" }]}
      onOpen={open} onClose={vi.fn()} />));
    expect(document.body.textContent).toContain("all caught up");
    items = [{ kind: "question", title: "Which image?", id: "q" }];
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(document.body.textContent).toContain("Which image?");
    items = [];
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(document.body.textContent).not.toContain("Which image?");
    items = [{ kind: "assets", id: "assets", title: "27 drafts ready for review" }];
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    const entry = document.body.querySelector<HTMLButtonElement>(".decision-inbox li button")!;
    expect(entry.textContent).toContain("Asset review");
    expect(entry.textContent).toContain("Waiting for you");
    act(() => entry.click());
    expect(open).toHaveBeenCalledExactlyOnceWith({ projectId: "p", kind: "assets", id: "assets" });
    act(() => root.render(null));
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event("online"));
    expect(request).toHaveBeenCalledTimes(4);
    expect(open).toHaveBeenCalledTimes(1);
  }, fixtures);
}
