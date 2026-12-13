/** UI-160. Inspect Studio recipes as data, including both sides of a version comparison. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import type { StudioRecipe } from "@orchestra/schemas/wire/artifact-review";
import { assertUICase } from "../../tests/scenario-case.js";
import StudioReview from "../StudioReview.js";

const fixtures = { before: [], after: [] };
const sections = [
  { heading: "Gather", body: "Prepare seeds.", steps: ["Soak overnight.", "Drain."] },
  { heading: "Plant", body: "Cover with soil." },
];
const lesson = {
  tool: "lesson_create", arguments: { title: "Spring", sections,
    questions: [{ prompt: "When?", options: ["Now", "Later"], answer: 0, explanation: "The soil is warm." }] },
} as const;

function bytes(recipe: StudioRecipe) {
  return new TextEncoder().encode(JSON.stringify(recipe)).buffer;
}

function preview() {
  const host = document.createElement("div"), root = createRoot(host);
  const ready = vi.fn(), error = vi.fn();
  const show = (main: ArrayBuffer, reference?: ArrayBuffer, key = "current") => {
    act(() => root.render(<StudioReview key={key} main={{ label: "Reviewing", bytes: main }}
      reference={reference && { label: "Reference", bytes: reference }}
      onReady={data => ready(data)} onError={() => error()} />));
  };
  return { host, ready, error, show, close: () => act(() => root.unmount()) };
}

function click(scope: ParentNode, label: string) {
  const button = [...scope.querySelectorAll("button")].find(item => item.textContent === label);
  expect(button, label).toBeDefined();
  act(() => button!.click());
}

function choose(scope: ParentNode, label: string, value: string) {
  const select = scope.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!;
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

/** Exercise all six preview types and the readiness gate in the project cockpit journey. */
export async function checkStudioReview() {
  await assertUICase("UI-160 keeps lesson controls separate and treats recipe markup as text", () => {
    const { host, ready, error, show, close } = preview();
    try {
      const main = bytes(lesson);
      const reference = bytes({ ...lesson, arguments: { ...lesson.arguments, title: "<img src='example'><script>bad()</script>" } });
      show(main, reference);
      show(main, reference);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(ready).toHaveBeenCalledWith(lesson);
      expect(error).not.toHaveBeenCalled();
      const left = host.querySelector('section[aria-label="Reference"]')!;
      const right = host.querySelector('section[aria-label="Reviewing"]')!;
      expect(left.textContent).toContain("<script>bad()</script>");
      expect(host.querySelector("img,script,iframe,object,a")).toBeNull();
      click(right, "Show next step");
      expect(right.textContent).toContain("Soak overnight.");
      expect(right.textContent).not.toContain("Drain.");
      expect(left.textContent).not.toContain("Soak overnight.");
      const oldAnswer = left.querySelectorAll("input")[1], newAnswer = right.querySelector("input")!;
      act(() => oldAnswer.click());
      act(() => newAnswer.click());
      click(right, "Check answers");
      expect(right.textContent).toContain("1 of 1 correct");
      expect(right.textContent).toContain("The soil is warm.");
      expect(left.textContent).not.toContain("The soil is warm.");
      click(right, "Try again");
      expect(oldAnswer.checked).toBe(true);
      expect(newAnswer.checked).toBe(false);
    } finally { close(); }
  }, fixtures);

  await assertUICase("UI-160 navigates chapters and reveals only the current slide's notes", () => {
    const { host, show, close } = preview();
    try {
      show(bytes({ tool: "document_create", arguments: { title: "Garden guide", sections } }));
      expect(host.textContent).toContain("Drain.");
      choose(host, "Chapter", "1");
      expect(host.textContent).toContain("Cover with soil.");
      show(bytes({ tool: "presentation_create", arguments: {
        title: "Garden class", slides: sections.map(s => ({ heading: s.heading, body: s.body, notes: "Discuss " + s.heading })),
      } }), undefined, "deck");
      click(host, "Next");
      act(() => host.querySelector("summary")!.click());
      expect(host.querySelector("details[open]")?.textContent).toContain("Discuss Plant");
      expect(host.textContent).not.toContain("Discuss Gather");
      click(host, "Previous");
      expect(host.querySelector("details")?.textContent).toContain("Discuss Gather");
    } finally { close(); }
  }, fixtures);

  await assertUICase("UI-160 explores signed data and groups embedded rows without starting a schedule", () => {
    const { host, show, close } = preview();
    const timer = vi.spyOn(globalThis, "setInterval");
    try {
      show(bytes({ tool: "dashboard_create", arguments: { title: "Yield", labels: ["East", "West"], unit: "kg",
        series: [{ name: "Grown", values: [8, 12] }, { name: "Change", values: [-4, 6] }] } }));
      choose(host, "Series", "1");
      choose(host, "Chart", "line");
      expect(host.querySelector("polyline")).toBeTruthy();
      expect(host.querySelector("output")?.textContent).toContain("-4 kg");
      const slider = host.querySelector<HTMLInputElement>('input[aria-label="Explore values"]')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "1");
        slider.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(host.querySelector("output")?.textContent).toContain("West · 6 kg");
      show(bytes({ tool: "workflow_create", arguments: { title: "By region", operation: "average", intervalMinutes: 5,
        minimum: 4, rows: [{ group: " East ", value: 10 }, { group: "East", value: 4 }, { group: "West", value: 2 }] },
      }), undefined, "workflow");
      expect([...host.querySelectorAll('table[aria-label="Grouped results"] tbody tr > *')].map(cell => cell.textContent))
        .toEqual(["East", "2", "7"]);
      act(() => host.querySelector("summary")!.click());
      expect(host.querySelectorAll("details[open] tbody tr")).toHaveLength(3);
      expect(timer).not.toHaveBeenCalled();
    } finally { timer.mockRestore(); close(); }
  }, fixtures);

  await assertUICase("UI-160 draws the bore grid and refuses invalid primary or reference data", () => {
    const { host, show, ready, error, close } = preview();
    try {
      const plate = { title: "Base", shape: "plate", width: 60, depth: 40, height: 5,
        holes: { columns: 3, rows: 2, diameter: 4 } } as const;
      const valid = bytes({ tool: "cad_create", arguments: plate });
      show(valid);
      expect(host.querySelectorAll('svg[aria-label="Top view"] circle')).toHaveLength(6);
      click(host, "Front view");
      expect(host.querySelectorAll('svg[aria-label="Front view"] path')).toHaveLength(3);
      const invalid = bytes({ tool: "cad_create", arguments: { ...plate, shape: "cylinder" } });
      show(valid, invalid, "bad-reference");
      expect(host.querySelector('[role="alert"]')).toBeTruthy();
      expect(host.querySelector("section")).toBeNull();
      show(new ArrayBuffer(0), valid, "bad-primary");
      expect(host.querySelector('[role="alert"]')).toBeTruthy();
      expect(error).toHaveBeenCalledTimes(2);
      expect(ready).toHaveBeenCalledTimes(1);
    } finally { close(); }
  }, fixtures);
}
