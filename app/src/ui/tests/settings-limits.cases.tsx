/** ADR-327/P10LIMITS-01: the Limits panel edits Settings limits against the versioned record and reports limits.json; the client parses the shared contract. */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import type { LimitSettingsView } from "@orchestra/schemas/wire/limits";
import { SettingsLimits } from "../SettingsLimits.js";
import { LimitSettingsClient } from "../../client/limit-settings.js";
import { assertUICase } from "../../tests/scenario-case.js";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

/** Creates an isolated Settings limits mount. */
const mount = () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

/** Waits for React unmount cleanup before removing the fixture. */
const unmount = async () => {
  await act(async () => root.unmount());
  container.remove();
};

/** A view with two Settings limits, one limits.json limit and a skipped file entry. */
const view = (version: number, retries: number): LimitSettingsView => ({
  version,
  groups: [{ id: "recovery", label: "Retries and recovery" }, { id: "time", label: "Time limits" }],
  limits: [
    { key: "taskRetries", group: "recovery", label: "Retries of a Task without a result", description: "How many times the Agent may retry.",
      unitLabel: "retries", source: "settings", appliesLabel: "Applies from its next use.", default: 2, minimum: 0, maximum: 10,
      value: retries, changed: retries !== 2 },
    { key: "turnHours", group: "time", label: "Longest agent turn", description: "The longest one turn may run.",
      unitLabel: "hours", source: "settings", appliesLabel: "Applies from the next agent turn.", default: 24, minimum: 1, maximum: 72,
      value: 24, changed: false },
    { key: "toolCallSeconds", group: "time", label: "Tool call timeout", description: "How long one MCP tool call may run.",
      unitLabel: "seconds", source: "file", appliesLabel: "Applies after Orchestra restarts.", default: 120, minimum: 30, maximum: 3600,
      value: 300, changed: true },
  ],
  file: { name: "limits.json", status: "read", rejected: [{ key: "shellCommandSeconds", code: "LIMIT_SET_IN_SETTINGS" },
    { key: "modelIdleSeconds", code: "LIMIT_FORMER_DEFAULT" }],
    template: "{\n  \"toolCallSeconds\": 120,\n  \"executionRequestLimit\": 500\n}\n" },
});

/** Type into a controlled input the way a person does. */
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
  });
};

/** Click a button by its text. */
const click = async (text: string) => {
  const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
  expect(button, text).toBeDefined();
  await act(async () => {
    button!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

/** Exercise the Limits panel and its client inside the existing factory-workspace-settings scenario. */
export async function verifySettingsLimitsContract(): Promise<void> {
  await assertUICase("ADR-334/UI-157: Limits includes total request and rolling-minute settings alongside tokens", async () => {
    const savedView: LimitSettingsView = { ...view(3, 2),
      groups: [...view(3, 2).groups, { id: "context", label: "What agents see" }],
      limits: [...view(3, 2).limits, { key: "executionRequestsPerMinute", group: "context", label: "Model requests per minute",
        description: "A faster run waits for room in any rolling 60 seconds.", source: "settings", appliesLabel: "Applies from the next agent turn.",
        default: 60, minimum: 1, maximum: 10_000, value: 60, changed: false, unitLabel: "requests" }],
    };
    const client = { load: vi.fn(async () => savedView), save: vi.fn(async () => savedView) };
    const settings = { version: 1, taskTokenLimit: 10_000_000, defaultTaskTokenLimit: 10_000_000,
      minimumTaskTokenLimit: 10_000, maximumTaskTokenLimit: 10_000_000_000, cacheReadWeight: 0.1,
      executionRequestLimit: 200, defaultExecutionRequestLimit: 500, minimumExecutionRequestLimit: 1,
      maximumExecutionRequestLimit: 10_000, useDefaultExecutionRequestLimit: false };
    const tokenBudget = { loadSettings: vi.fn(async () => settings), saveSettings: vi.fn(async () => settings) };
    await act(async () => { root.render(<SettingsLimits client={client} tokenBudget={tokenBudget} />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const budget = container.querySelector<HTMLDetailsElement>(".settings-limits__budget")!;
    expect(budget.open, "the separate budget form does not push the editable limits out of view").toBe(false);
    expect(tokenBudget.loadSettings).not.toHaveBeenCalled();
    await act(async () => {
      budget.querySelector("summary")!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(tokenBudget.loadSettings).toHaveBeenCalledTimes(1);
    expect(budget.open).toBe(true);
    expect(container.textContent).toContain("Model requests per execution");
    // P10SETTINGSDESIGN-01: each on/off choice is a switch labelled by its own words.
    expect([...container.querySelectorAll<HTMLInputElement>('section[aria-label="Token budget"] input.settings-switch')]
      .map((input) => input.labels?.[0]?.textContent)).toEqual(["Limit tokens per Task execution",
      "Use limits.json or default for model requests", "Limit model requests per execution"]);
    const total = container.querySelector<HTMLInputElement>('section[aria-label="Token budget"] fieldset input[inputmode=numeric]')!;
    expect(total.value, "the existing human choice remains visible").toBe("200");
    await type(total, "500");
    await act(async () => { container.querySelector('section[aria-label="Token budget"] form')!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(tokenBudget.saveSettings).toHaveBeenCalledWith(1, 10_000_000, 500);
    const rate = container.querySelector<HTMLInputElement>("#limit-executionRequestsPerMinute")!;
    expect(rate.value).toBe("60");
    await type(rate, "90");
    await act(async () => { container.querySelector("form.settings-limits__form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(client.save).toHaveBeenCalledWith(3, { executionRequestsPerMinute: 90 });
    expect(tokenBudget.saveSettings, "saving the rate does not change the token/request choices").toHaveBeenCalledTimes(1);
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-327 edits Settings limits, saves only changed fields and lists limits.json", async () => {
    const client = { load: vi.fn(async () => view(3, 5)), save: vi.fn(async () => view(4, 2)) };
    await act(async () => { root.render(<SettingsLimits client={client} />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    // Settings shows the page title and summary, so the panel does not repeat them.
    expect(container.querySelector("h3")).toBeNull();
    expect(container.querySelector("section")?.getAttribute("aria-label")).toBe("Limits");
    expect(container.textContent).not.toContain("Retries, timeouts, sizes and how much the agents see.");
    expect([...container.querySelectorAll("legend")].map(({ textContent }) => textContent)).toEqual(["Retries and recovery", "Time limits"]);
    const retries = container.querySelector<HTMLInputElement>("#limit-taskRetries")!;
    expect(retries.value).toBe("5");
    expect(container.textContent).toContain("Applies from its next use.");
    // A limits.json limit is listed, not edited; a skipped entry says why.
    expect(container.querySelector("#limit-toolCallSeconds")).toBeNull();
    expect(container.textContent).toContain("toolCallSeconds");
    expect(container.textContent).toContain("300 seconds (changed)");
    expect(container.textContent).toContain("shellCommandSeconds: set this one here in Settings");
    // ADR-338: a value pasted from an earlier template moves to today's default, and the page says so.
    expect(container.textContent).toContain("modelIdleSeconds: an earlier default, so today's default applies");

    // Nothing changed: Save is unavailable. An out-of-range value says the range and blocks Save.
    const save = () => [...container.querySelectorAll("button")].find((button) => button.textContent === "Save")!;
    expect(save().disabled).toBe(true);
    await type(retries, "11");
    expect(retries.getAttribute("aria-invalid")).toBe("true");
    expect(container.textContent).toContain("Enter a whole number from 0 to 10.");
    expect(save().disabled).toBe(true);

    // Back to the default clears the override (null); the other field is untouched.
    await click("Use default");
    expect(retries.value).toBe("2");
    expect(container.querySelector(".settings-limits__actions [role=status]")?.textContent).toBe("1 unsaved change");
    await click("Save");
    expect(client.save).toHaveBeenCalledWith(3, { taskRetries: null });
    expect(container.textContent).toContain("Saved one limit.");
    expect(container.textContent, "the saved values are the form").not.toContain("unsaved change");
  }, { before: [mount], after: [unmount] });

  await assertUICase("UI-157: editable limit filtering keeps drafts visible in the save count and cannot bypass validation", async () => {
    const client = { load: vi.fn(async () => view(3, 5)), save: vi.fn(async () => view(4, 4)) };
    await act(async () => { root.render(<SettingsLimits client={client} />); });
    const filter = container.querySelector<HTMLInputElement>('input[aria-label="Filter editable limits"]')!;
    const retries = () => container.querySelector<HTMLInputElement>("#limit-taskRetries");
    const hours = () => container.querySelector<HTMLInputElement>("#limit-turnHours");
    const save = () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await type(retries()!, "11");
    await type(filter, "HOURS longest");
    expect(retries()).toBeNull();
    await type(hours()!, "40");
    expect(save().disabled).toBe(true);
    expect(container.textContent).toContain("1 of 2 limits");
    await click("Show 1 hidden edit");
    expect(document.activeElement).toBe(retries());
    expect(retries()!.value).toBe("11");
    expect(retries()!.getAttribute("aria-invalid")).toBe("true");
    await click("Discard");
    expect(retries()!.value).toBe("5");
    expect(hours()!.value).toBe("24");
    expect(client.save).not.toHaveBeenCalled();
    await type(retries()!, "4");
    await type(filter, "no matching limit");
    expect(container.textContent).toContain("No editable limits match");
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => { filter.dispatchEvent(escape); });
    expect(escape.defaultPrevented).toBe(true);
    expect(retries()!.value).toBe("4");
    await type(filter, "turnHours");
    await type(hours()!, "48");
    await click("Save");
    expect(client.save).toHaveBeenCalledWith(3, { taskRetries: 4, turnHours: 48 });
    expect(client.load).toHaveBeenCalledTimes(1);
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-327 copies the limits.json template the service authored", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const client = { load: vi.fn(async () => view(1, 2)), save: vi.fn() };
    await act(async () => { root.render(<SettingsLimits client={client} />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await click("Copy a limits.json template");
    expect(writeText).toHaveBeenCalledWith("{\n  \"toolCallSeconds\": 120,\n  \"executionRequestLimit\": 500\n}\n");
    expect(container.textContent).toContain("Copied a limits.json template");
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-327 a refused save reloads the current limits", async () => {
    const client = { load: vi.fn(async () => view(7, 2)), save: vi.fn(async () => { throw new Error("LIMIT_SETTINGS_CHANGED"); }) };
    await act(async () => { root.render(<SettingsLimits client={client} />); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await type(container.querySelector<HTMLInputElement>("#limit-turnHours")!, "48");
    await click("Save");
    expect(client.save).toHaveBeenCalledWith(7, { turnHours: 48 });
    expect(container.textContent).toContain("The limits could not be saved");
    expect(client.load).toHaveBeenCalledTimes(2);
    expect(container.querySelector<HTMLInputElement>("#limit-turnHours")!.value).toBe("24");
  }, { before: [mount], after: [unmount] });

  await assertUICase("ADR-327 the client sends the versioned change with a matching replay key and parses the view", async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const client = new LimitSettingsClient({ serviceBaseUrl: "http://127.0.0.1:49494/", sessionAuthorization: "session-token",
      contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-limits" },
    async (url, init) => {
      requests.push({ url: String(url), init: init! });
      return new Response(JSON.stringify(view(4, 3)), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    expect((await client.save(3, { taskRetries: 3 })).version).toBe(4);
    const [request] = requests;
    expect(request!.url).toBe("http://127.0.0.1:49494/settings/limits");
    expect(request!.init.method).toBe("PUT");
    const body = JSON.parse(String(request!.init.body)) as { expectedVersion: number; idempotencyKey: string; values: unknown };
    expect(body).toEqual({ expectedVersion: 3, idempotencyKey: expect.any(String), values: { taskRetries: 3 } });
    expect((request!.init.headers as Record<string, string>)["Idempotency-Key"]).toBe(body.idempotencyKey);
    expect((request!.init.headers as Record<string, string>)["X-Orchestra-Session"]).toBe("session-token");
    // A response that breaks the contract is refused.
    const broken = new LimitSettingsClient({ serviceBaseUrl: "http://127.0.0.1:49494/", sessionAuthorization: "session-token",
      contractVersion: "1.0.0", serviceVersion: "1.0.0", instanceId: "instance-limits" },
    async () => new Response(JSON.stringify({ ...view(1, 2), extra: true }), { status: 200 }));
    await expect(broken.load()).rejects.toThrow("LIMIT_SETTINGS_INVALID");
  }, { before: [], after: [] });
}
