// Verifies safe conversation Markdown rendering, truncation, and copy controls.
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { ConversationMarkdown } from "../ConversationMarkdown.js";
import * as disclosureView from "../ExpandableText.js";
import { conversationArtifactLink, parseSavedFileReference } from "../conversation-artifact-link.js";
import { assertUICase } from "../../tests/scenario-case.js";
// P10DIFFTEST-01/UI-121/123/157: real parser dependencies are test setup, not
// part of each rendered-content case's deadline; the component still loads lazily.
import "react-markdown";
import "remark-gfm";

const markdownParses = vi.hoisted(() => ({ sources: [] as string[] }));
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  const Markdown = actual.default;
  return { ...actual, default: (props: Parameters<typeof Markdown>[0]) => {
    markdownParses.sources.push(String(props.children));
    return <Markdown {...props} />;
  } };
});

let container: HTMLDivElement;

let root: Root;

const reactTestEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
let previousReactActEnvironment: boolean | undefined;

const scenarioFixture0 = () => {
  previousReactActEnvironment = reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT;
  reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  markdownParses.sources.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
};

const scenarioFixture1 = async () => {
  try {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  } finally {
    if (previousReactActEnvironment === undefined) {
      delete reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT;
    } else {
      reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = previousReactActEnvironment;
    }
  }
};

/** Renders the component under the fixture's providers and DOM root. */ async function render(
  source: string,
  onOpenLink?: (href: string) => void,
  onOpenArtifact?: ComponentProps<typeof ConversationMarkdown>["onOpenArtifact"],
  onOpenSavedFile?: (reference: string) => void,
): Promise<void> {
  await act(async () => {
    root.render(
      <ConversationMarkdown source={source} onOpenLink={onOpenLink} onOpenArtifact={onOpenArtifact} onOpenSavedFile={onOpenSavedFile} />,
    );
  });
  await act(async () => { await vi.dynamicImportSettled(); });
}

it("UI-157/NFR-MNT-001: conversation-markdown scenario", async () => {
  // "ADR-073 conversation Markdown"
  {
    await assertUICase("UI-121/123/157: structured Task reports keep headings, literal identifiers and inert authored content through disclosure", async () => {
        const open = vi.fn();
        const source = [
          "Candidate result submitted: @manager", "---", "",
          "Implementation submitted; acceptance remains with the Project Lead.", "",
          "### Changes", "", "- Updated `src/report.ts` and `renderReport()`.",
          "- Preserved the existing behavior.", "",
          "### Verification", "", "- Passed: focused checks.", "- Not run: installed observation.", "",
          "### Limits", "", "Original reported limitation. ".repeat(35), "",
          "<script>globalThis.compromised = true</script>",
          "[unsafe](javascript:alert(1))", "![remote](https://example.test/tracker.png)", "",
          "---", "", "**Task:** ` TASK-17 `", "",
          "**Task ID:** ``` task``[unsafe](javascript:alert(1)) ```",
        ].join("\n");
        await render(source, open);
        expect(container.querySelector("h3")?.textContent).toBe("Candidate result submitted: @manager");
        const disclosure = container.querySelector<HTMLButtonElement>(".expandable-text__toggle")!;
        expect(disclosure.getAttribute("aria-expanded")).toBe("false");

        act(() => disclosure.click());

        expect([...container.querySelectorAll("h4")].map((heading) => heading.textContent))
          .toEqual(["Changes", "Verification", "Limits"]);
        expect(container.querySelectorAll("ul li")).toHaveLength(4);
        const code = [...container.querySelectorAll("code")].map((element) => element.textContent);
        expect(code).toContain("src/report.ts");
        expect(code).toContain("renderReport()");
        expect(code).toContain("TASK-17");
        expect(code).toContain("task``[unsafe](javascript:alert(1))");
        expect(container.textContent).toContain("Not run: installed observation.");
        expect(container.textContent).toContain("<script>globalThis.compromised = true</script>");
        expect(container.querySelector("script, img, iframe, a, input")).toBeNull();
        expect(container.querySelector("button.conversation-markdown__link")).toBeNull();
        expect(open).not.toHaveBeenCalled();

        act(() => disclosure.click());
        expect(disclosure.getAttribute("aria-expanded")).toBe("false");

        act(() => disclosure.click());
        expect(container.textContent).toContain("task``[unsafe](javascript:alert(1))");
        expect(open).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10CHATECHO-01/UI-120/123/159: sending updates preserve parsed history, disclosure and code focus while navigation capabilities stay current", async () => {
      const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const sources = [
        "## Earlier report\n\n[Evidence](https://example.test/evidence) and Designs/emberfall. [Full report](Artifacts/report:memory:demo). [Saved report](C:/retained/evidence/REPORT.md).\n\n```text\nretained output\n```\n\n" + "Recorded detail. ".repeat(70),
        "**Another earlier message**",
        "A third retained message.",
      ];
      const firstLink = vi.fn(), nextLink = vi.fn(), restoredLink = vi.fn();
      const firstDesign = vi.fn(), nextDesign = vi.fn(), restoredDesign = vi.fn();
      const firstArtifact = vi.fn(), nextArtifact = vi.fn(), restoredArtifact = vi.fn();
      const firstSavedFile = vi.fn(), nextSavedFile = vi.fn(), restoredSavedFile = vi.fn();
      // The real workspace creates new navigation callback identities on composer updates.
      const show = async (sending: boolean, link?: (href: string) => void, design?: (name: string) => void,
        artifact?: ComponentProps<typeof ConversationMarkdown>["onOpenArtifact"],
        savedFile?: (reference: string) => void, content = sources) => {
        await act(async () => root.render(<section aria-busy={sending}>
          {content.map((source, index) => <ConversationMarkdown key={index} source={source}
            onOpenLink={link === undefined ? undefined : (href) => link(href)}
            onOpenDesign={design === undefined ? undefined : (name) => design(name)}
            onOpenArtifact={artifact === undefined ? undefined : (id) => artifact(id)}
            onOpenSavedFile={savedFile === undefined ? undefined : (reference) => savedFile(reference)} />)}
        </section>));
        await act(async () => { await vi.dynamicImportSettled(); });
      };
      try {
        const disclosures = vi.spyOn(disclosureView, "ExpandableText");
        await show(false, firstLink, firstDesign, firstArtifact, firstSavedFile);
        expect(disclosures).toHaveBeenCalled();
        disclosures.mockClear();
        const first = container.querySelector<HTMLElement>(".conversation-markdown")!;
        const disclosure = first.querySelector<HTMLButtonElement>(".expandable-text__toggle")!;
        act(() => disclosure.click());
        const copy = first.querySelector<HTMLButtonElement>(".conversation-markdown__code-toolbar button")!;
        copy.focus();
        await act(async () => { copy.click(); });
        expect(copy.textContent).toBe("Copied");
        const link = first.querySelector<HTMLButtonElement>('button[title="https://example.test/evidence"]')!;
        const design = first.querySelector<HTMLButtonElement>('button[title="Open Designs/emberfall in Design mode"]')!;
        const artifact = first.querySelector<HTMLButtonElement>('button[title="Open project artifact"]')!;
        const savedFile = first.querySelector<HTMLButtonElement>('button[title="Open saved project file"]')!;
        const parsed = markdownParses.sources.length;

        await show(true, nextLink, nextDesign, nextArtifact, nextSavedFile);
        expect(markdownParses.sources).toHaveLength(parsed);
        expect(disclosures).not.toHaveBeenCalled();
        expect(first.querySelector(".conversation-markdown__code-toolbar button")).toBe(copy);
        expect(first.querySelector('button[title="https://example.test/evidence"]')).toBe(link);
        expect(first.querySelector('button[title="Open Designs/emberfall in Design mode"]')).toBe(design);
        expect(first.querySelector('button[title="Open project artifact"]')).toBe(artifact);
        expect(first.querySelector('button[title="Open saved project file"]')).toBe(savedFile);
        expect(document.activeElement).toBe(copy);
        expect(copy.textContent).toBe("Copied");
        expect(disclosure.getAttribute("aria-expanded")).toBe("true");
        act(() => { link.click(); design.click(); artifact.click(); savedFile.click(); });
        expect(nextLink).toHaveBeenCalledExactlyOnceWith("https://example.test/evidence");
        expect(nextDesign).toHaveBeenCalledExactlyOnceWith("emberfall");
        expect(nextArtifact).toHaveBeenCalledExactlyOnceWith({ id: "report:memory:demo" });
        expect(nextSavedFile).toHaveBeenCalledExactlyOnceWith("C:/retained/evidence/REPORT.md");
        expect(firstLink).not.toHaveBeenCalled(); expect(firstDesign).not.toHaveBeenCalled();
        expect(firstArtifact).not.toHaveBeenCalled();
        expect(firstSavedFile).not.toHaveBeenCalled();

        await show(false);
        expect(first.querySelector("button.conversation-markdown__link")).toBeNull();
        expect(first.querySelector('[role="link"]')?.getAttribute("aria-disabled")).toBe("true");
        act(() => { link.click(); design.click(); artifact.click(); savedFile.click(); });
        expect(nextLink).toHaveBeenCalledTimes(1); expect(nextDesign).toHaveBeenCalledTimes(1);
        expect(nextArtifact).toHaveBeenCalledTimes(1);
        expect(nextSavedFile).toHaveBeenCalledTimes(1);
        expect(first.querySelector(".conversation-markdown__code-toolbar button")).toBe(copy);
        expect(document.activeElement).toBe(copy);
        expect(copy.textContent).toBe("Copied");
        expect(disclosure.getAttribute("aria-expanded")).toBe("true");

        await show(false, restoredLink, restoredDesign, restoredArtifact, restoredSavedFile);
        act(() => {
          first.querySelector<HTMLButtonElement>('button[title="https://example.test/evidence"]')!.click();
          first.querySelector<HTMLButtonElement>('button[title="Open Designs/emberfall in Design mode"]')!.click();
          first.querySelector<HTMLButtonElement>('button[title="Open project artifact"]')!.click();
          first.querySelector<HTMLButtonElement>('button[title="Open saved project file"]')!.click();
        });
        expect(restoredLink).toHaveBeenCalledExactlyOnceWith("https://example.test/evidence");
        expect(restoredDesign).toHaveBeenCalledExactlyOnceWith("emberfall");
        expect(restoredArtifact).toHaveBeenCalledExactlyOnceWith({ id: "report:memory:demo" });
        expect(restoredSavedFile).toHaveBeenCalledExactlyOnceWith("C:/retained/evidence/REPORT.md");
        const beforeSourceChange = markdownParses.sources.length;
        disclosures.mockClear();
        await show(false, restoredLink, restoredDesign, restoredArtifact, restoredSavedFile, [sources[0]!, "**Changed second message**", sources[2]!]);
        expect(markdownParses.sources).toHaveLength(beforeSourceChange + 1);
        expect(disclosures).toHaveBeenCalledOnce();
        expect(disclosures.mock.calls[0]?.[0].source).toBe("**Changed second message**");
        expect(container.querySelectorAll(".conversation-markdown")[1]?.textContent).toContain("Changed second message");
        expect(first.querySelector(".conversation-markdown__code-toolbar button")).toBe(copy);
        expect(disclosure.getAttribute("aria-expanded")).toBe("true");
      } finally {
        if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
        else Reflect.deleteProperty(navigator, "clipboard");
      }
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("renders the closed profile with semantic first-party elements", async () => {
        await render([
          "## Delivery",
          "",
          "- **Ready**",
          "- [x] Checked",
          "",
          "| File | Owner |",
          "| --- | --- |",
          "| `index.html` | Maya |",
          "",
          "```js",
          "const ready = true;",
          "```",
        ].join("\n"));

        expect(container.querySelector("h3")?.textContent).toBe("Delivery");
        expect(container.querySelector("strong")?.textContent).toBe("Ready");
        expect(container.querySelector("[role=checkbox]")?.getAttribute("aria-checked"))
          .toBe("true");
        expect(container.querySelector("table")?.textContent).toContain("index.html");
        expect(container.querySelector("pre code")?.textContent).toContain(
          "const ready = true;",
        );
        expect(
          container.querySelector(".conversation-markdown")?.getAttribute(
            "data-markdown-profile",
          ),
        ).toBe("orchestra.markdown.v1");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-167: long messages start folded and disclose their unchanged Markdown locally", async () => {
        const open = vi.fn();
        const source = [
          "**Candidate result submitted: PASS.**",
          "Evidence and verification details. ".repeat(35),
          "[Full evidence](https://example.test/evidence)",
          "```text\ncomplete original output\n```",
          "End of original message.",
        ].join("\n\n");
        await render(source, open);

        const more = container.querySelector<HTMLButtonElement>(
          ".expandable-text__toggle",
        )!;
        expect(more.textContent).toBe("Read more");
        expect(more.getAttribute("aria-expanded")).toBe("false");
        expect(document.getElementById(more.getAttribute("aria-controls")!))
          .toBe(container.querySelector(".expandable-text__body"));
        expect(container.querySelector("strong")?.textContent)
          .toBe("Candidate result submitted: PASS.");
        expect(container.textContent).not.toContain("End of original message.");
        expect(container.querySelectorAll("button")).toHaveLength(2);
        expect(container.querySelector('[aria-label="Copy full text"]')).not.toBeNull();

        act(() => more.click());
        expect(more.getAttribute("aria-expanded")).toBe("true");
        expect(more.textContent).toBe("Show less");
        expect(container.textContent).toContain("End of original message.");
        expect(container.querySelector("pre code")?.textContent)
          .toBe("complete original output\n");
        expect(open).not.toHaveBeenCalled();

        act(() => more.click());
        expect(more.getAttribute("aria-expanded")).toBe("false");
        expect(container.textContent).not.toContain("End of original message.");
        expect(open).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-167: short messages stay fully visible, while tall messages and code get safe previews", async () => {
        await render("Short **update**.\n\nEverything is ready.");
        expect(container.textContent).toContain("Everything is ready.");
        expect(container.querySelector(".expandable-text__toggle")).toBeNull();

        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText },
        });
        const code = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n");
        await render(`\`\`\`text\n${code}\n\`\`\``);
        expect(container.textContent).not.toContain("line 20");
        expect(container.querySelectorAll("button")).toHaveLength(2);
        expect(container.querySelector('[aria-label="Copy full text"]')).not.toBeNull();

        act(() => container.querySelector<HTMLButtonElement>(".expandable-text__toggle")!.click());
        const copy = [...container.querySelectorAll("button")].find((button) => button.textContent === "Copy")!;
        await act(async () => { copy.click(); });
        expect(writeText).toHaveBeenCalledExactlyOnceWith(code);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-123/167: collapsed prefixes cannot activate cut links and expansion preserves the closed profile", async () => {
        const open = vi.fn();
        await render([
          `[evidence](https://example.test/${"path".repeat(240)})`,
          "<script>unsafe()</script>",
          "![remote](https://example.test/tracker.png)",
          "[unsafe](javascript:alert(1))",
        ].join("\n\n"), open);
        expect(container.querySelectorAll("button")).toHaveLength(2);
        expect(container.querySelector('[aria-label="Copy full text"]')).not.toBeNull();

        act(() => container.querySelector<HTMLButtonElement>(".expandable-text__toggle")!.click());
        expect(open).not.toHaveBeenCalled();
        expect(container.querySelector("script, img, a")).toBeNull();
        expect(container.querySelector("button.conversation-markdown__link")?.getAttribute("title"))
          .toBe(`https://example.test/${"path".repeat(240)}`);
        expect(container.querySelector("[title^='javascript:']")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-167: disclosure is independent per message and resets when its source changes", async () => {
        const source = "Visible preview. ".repeat(60) + "Original tail.";
        await act(async () => root.render(<>
          <ConversationMarkdown source={source} />
          <ConversationMarkdown source={source} />
        </>));
        await act(async () => { await vi.dynamicImportSettled(); });
        const controls = [...container.querySelectorAll<HTMLButtonElement>(".expandable-text__toggle")];

        expect(new Set(controls.map((control) => control.getAttribute("aria-controls"))).size).toBe(2);

        act(() => controls[0]!.click());

        expect(controls.map((control) => control.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
        await render(source);

        act(() => container.querySelector<HTMLButtonElement>(".expandable-text__toggle")!.click());
        await render(source + " New revision.");
        expect(container.querySelector(".expandable-text__toggle")?.getAttribute("aria-expanded")).toBe("false");
        expect(container.textContent).not.toContain("New revision.");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-123/167: previews keep Unicode intact and never bypass the safety bounds", async () => {
        await render("a".repeat(479) + "🎼".repeat(500));
        expect(container.textContent).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
        await render("line\n".repeat(500) + "Beyond safety limit");

        act(() => container.querySelector<HTMLButtonElement>(".expandable-text__toggle")!.click());
        expect(container.textContent).not.toContain("Beyond safety limit");
        expect(container.textContent).toContain("Content shortened");
        expect(container.querySelector(".conversation-markdown")?.getAttribute("data-truncated")).toBe("true");
        await render("x".repeat(25_000) + "Beyond character limit");

        act(() => container.querySelector<HTMLButtonElement>(".expandable-text__toggle")!.click());
        expect(container.querySelector(".expandable-text__body")?.textContent).toBe("x".repeat(24_000));
        expect(container.textContent).not.toContain("Beyond character limit");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("drops raw HTML and keeps images and unsafe links inert", async () => {
        const open = vi.fn();
        await render(
          [
            "<script>globalThis.compromised = true</script>",
            "<img src=x onerror=globalThis.compromised=true>",
            "![remote](https://example.test/tracker.png)",
            "[unsafe](javascript:alert(1))",
            "[safe](https://example.test/result)",
          ].join("\n\n"),
          open,
        );

        expect(container.querySelector("script")).toBeNull();
        expect(container.querySelector("img")).toBeNull();
        expect(container.textContent).toContain("Image omitted: remote");
        expect(container.querySelector("[title^='javascript:']")).toBeNull();
        const safe = container.querySelector<HTMLButtonElement>(
          "button.conversation-markdown__link",
        );
        expect(safe?.title).toBe("https://example.test/result");

        act(() => safe?.click());
        expect(open).toHaveBeenCalledWith("https://example.test/result");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-120/123/173: project artifact and report links use only the artifact reader capability", async () => {
        const digest = "a1".repeat(32), open = vi.fn(), artifact = vi.fn();
        const destinations = [
          ["Artifacts/input:attachment-1", { id: "input:attachment-1" }],
          ["Artifacts/report:memory:demo", { id: "report:memory:demo" }],
          ["Artifacts/diagram:overview", { id: "diagram:overview" }],
          ["Artifacts/design:home", { id: "design:home" }],
          ["Artifacts/deliverable:task:1", { id: "deliverable:task:1" }],
          ["Artifacts/deliverable:task:1/reports/Review%20notes.md", { id: "deliverable:task:1", path: "reports/Review notes.md" }],
          ["report:memory:demo", { id: "report:memory:demo" }],
          [`Reports/${digest}.md`, { id: `report-file:${digest}` }],
          [`./Reports/${digest}.md`, { id: `report-file:${digest}` }],
          [`/Reports/${digest.toUpperCase()}.md`, { id: `report-file:${digest}` }],
        ] as const;
        for (const [href, citation] of destinations) expect(conversationArtifactLink(href)).toEqual(citation);
        const source = [...destinations.map(([href], index) => `[report ${index}](${href})`), "[website](https://example.test/research)"].join("\n\n");
        await act(async () => root.render(<ConversationMarkdown source={source} onOpenLink={open} onOpenArtifact={artifact} whole />));
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(open).not.toHaveBeenCalled(); expect(artifact).not.toHaveBeenCalled();
        expect(container.querySelector("a")).toBeNull();
        const links = [...container.querySelectorAll<HTMLButtonElement>('button[title="Open project artifact"]')];
        expect(links).toHaveLength(destinations.length);
        act(() => { for (const link of links) link.click(); });
        expect(artifact.mock.calls.map(([id]) => id)).toEqual(destinations.map(([, id]) => id));
        expect(open).not.toHaveBeenCalled();
        act(() => container.querySelector<HTMLButtonElement>('button[title="https://example.test/research"]')!.click());
        expect(open).toHaveBeenCalledExactlyOnceWith("https://example.test/research");

        // An external-browser capability cannot stand in for the absent project reader.
        await act(async () => root.render(<ConversationMarkdown source={source} onOpenLink={open} whole />));
        expect(container.querySelectorAll('button[title="Open project artifact"]')).toHaveLength(0);
        expect(container.querySelectorAll('[role="link"][aria-disabled="true"]')).toHaveLength(destinations.length);
        act(() => { for (const link of links) link.click(); });
        expect(artifact).toHaveBeenCalledTimes(destinations.length);
        expect(open).toHaveBeenCalledTimes(1);
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-123/173: artifact links reject path traversal, host files, credentials and unrecognized destinations", async () => {
        const digest = "a".repeat(64), open = vi.fn(), artifact = vi.fn();
        const invalid = [
          "Artifacts/asset:unknown", "Artifacts/report:", `Artifacts/report:${"a".repeat(129)}`,
          "Artifacts/report:../private", "Artifacts/report:a/../private", "Artifacts/report:memory:demo?token=x", "Artifacts/report:memory:demo#part",
          "Artifacts/deliverable:task:1/../private.md", "Artifacts/deliverable:task:1/%2e%2e/private.md",
          "Artifacts/deliverable:task:1/%252e%252e/private.md", "Artifacts/deliverable:task:1/%2froot/report.md",
          "Artifacts/deliverable:task:1/dir%5creport.md", "Artifacts/deliverable:task:1//report.md",
          "Artifacts/deliverable:task:1/C:/report.md", "Artifacts/deliverable:task:1/report.md%23fragment",
          "./Artifacts/report:memory:demo", "/Artifacts/report:memory:demo", "Artifacts%2freport:memory:demo", "Artifacts/report:memory%3Ademo",
          `../Reports/${digest}.md`, `././Reports/${digest}.md`, `//Reports/${digest}.md`, `Reports/${digest}.md/../private`,
          `Reports/${digest}.md?token=x`, `Reports/${digest}.md#part`, `Reports/${digest}.MD`, `reports/${digest}.md`,
          `Reports/${"a".repeat(63)}.md`, `Reports/${"a".repeat(65)}.md`, `Reports/${"g".repeat(64)}.md`, `Reports/%61${"a".repeat(63)}.md`,
          `C:/Reports/${digest}.md`, `C:\\Reports\\${digest}.md`, `\\\\server\\Reports\\${digest}.md`,
          `file:///C:/Reports/${digest}.md`, `report-file:${digest}`, "javascript:alert(1)", "data:text/html,private", "https://person:secret@example.test/report",
        ];
        for (const href of [...invalid, "report:memory:demo\n", "report:memory:demo\0", "report:memory:demo\u2028"]) {
          expect(conversationArtifactLink(href)).toBeUndefined();
        }
        const source = invalid.map((href, index) => `[invalid ${index}](<${href}>)`).join("\n\n");
        await act(async () => root.render(<ConversationMarkdown source={source} onOpenLink={open} onOpenArtifact={artifact} whole />));
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(container.querySelector("button.conversation-markdown__link, a, img, iframe")).toBeNull();
        expect(open).not.toHaveBeenCalled(); expect(artifact).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-120/123/173: retained Task text-file citations need a separate service reader and never reach browser navigation", async () => {
        const rootPath = "C:/Users/test/.orchestra/workspaces/autonomous/aaaaaaaaaaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb/local-01234567-89ab-4cde-8fab-0123456789ab/evidence/example-report";
        const index = `${rootPath}/EXAMPLE_INDEX.md`, report = `${rootPath}/REPORT.md`;
        const destinations = [
          [index, index], [report, report], [encodeURIComponent(report), report], [`file:///${index}`, index],
          ["/home/person/task/evidence/report.markdown", "/home/person/task/evidence/report.markdown"],
          ["file:///home/person/task/evidence/report.txt", "/home/person/task/evidence/report.txt"],
          ["C:/retained/evidence/My%20report.txt", "C:/retained/evidence/My report.txt"],
        ];
        for (const [href, reference] of destinations) expect(parseSavedFileReference(href!)).toBe(reference);
        expect(parseSavedFileReference(report.replaceAll("/", "\\"))).toBe(report);
        const source = destinations.map(([href], index) => `[saved ${index}](<${href}>)`).join("\n\n");
        const open = vi.fn(), artifact = vi.fn(), savedFile = vi.fn();
        await act(async () => root.render(<ConversationMarkdown source={source} onOpenLink={open} onOpenArtifact={artifact} whole />));
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(container.querySelector("button.conversation-markdown__link, a")).toBeNull();
        expect(container.querySelectorAll('[role="link"][aria-disabled="true"]')).toHaveLength(destinations.length);
        await act(async () => root.render(<ConversationMarkdown source={source} onOpenLink={open} onOpenArtifact={artifact} onOpenSavedFile={savedFile} whole />));
        const links = [...container.querySelectorAll<HTMLButtonElement>('button[title="Open saved project file"]')];
        expect(links).toHaveLength(destinations.length);
        expect(savedFile).not.toHaveBeenCalled();
        act(() => { for (const link of links) link.click(); });
        expect(savedFile.mock.calls.map(([reference]) => reference)).toEqual(destinations.map(([, reference]) => reference));
        expect(open).not.toHaveBeenCalled(); expect(artifact).not.toHaveBeenCalled();
        expect(container.querySelector("a, iframe, img")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-123/173: saved-file selectors reject host authorities, layered traversal, controls and executable paths", async () => {
        const invalid = [
          "relative/report.md", "C:relative/report.md", "C:/task/../private/report.md", "C:/task/./report.md", "/task/../private/report.md",
          "C:/task/%2e%2e/private/report.md", "C:/task/%252e%252e/private/report.md", "C:/task/%25252e%25252e/report.md",
          "C:/task/%2e%2e%5cprivate/report.md", "C:/task/.. /private/report.md", "C:/task/folder./report.md", "C:/task//report.md",
          "//server/share/report.md", "\\\\server\\share\\report.md", "file://server/share/report.md", "file://localhost/C:/task/report.md",
          "file://person:secret@server/report.md", "file:////server/share/report.md", "file://%2fC:/task/report.md", "file:///%2fserver/share/report.md",
          "C:/task/report.md?secret=x", "C:/task/report.md#section", "C:/task/report.md%3fsecret=x", "C:/task/report.md%23section",
          "C:/task/%00report.md", "C:/task/%0areport.md", "C:/task/report.md\n", "C:/task/report.md\u2028",
          "C:/task/run.exe", "C:/task/run.cmd", "file:///C:/task/run.ps1", "C:/task/run.exe:report.md", "/task/run.sh",
          `C:/${"x".repeat(4096)}/report.md`, "C:/task/%zz/report.md", "javascript:alert(1)", "data:text/plain,report.md",
          "https://person:secret@example.test/report.md",
        ];
        for (const reference of invalid) expect(parseSavedFileReference(reference)).toBeUndefined();
        const source = invalid.filter(reference => !/[\u0000-\u001f\u2028]/u.test(reference))
          .map((href, index) => `[invalid file ${index}](<${href}>)`).join("\n\n");
        const open = vi.fn(), artifact = vi.fn(), savedFile = vi.fn();
        await act(async () => root.render(<ConversationMarkdown source={source} onOpenLink={open} onOpenArtifact={artifact} onOpenSavedFile={savedFile} whole />));
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(container.querySelector("button.conversation-markdown__link, a, iframe, img")).toBeNull();
        expect(open).not.toHaveBeenCalled(); expect(artifact).not.toHaveBeenCalled(); expect(savedFile).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-123/167/173: collapsed or oversized report previews never activate a project reader", async () => {
        const open = vi.fn(), artifact = vi.fn(), savedFile = vi.fn();
        const source = "[Full report](Artifacts/report:memory:demo)\n\n[Saved report](C:/retained/evidence/REPORT.md)\n\n" + "Recorded evidence. ".repeat(80);
        await render(source, open, artifact, savedFile);
        expect(container.querySelector("button.conversation-markdown__link")).toBeNull();
        expect(container.querySelector('[role="link"]')?.getAttribute("aria-disabled")).toBe("true");
        expect(artifact).not.toHaveBeenCalled(); expect(savedFile).not.toHaveBeenCalled();
        act(() => container.querySelector<HTMLButtonElement>(".expandable-text__toggle")!.click());
        const report = container.querySelector<HTMLButtonElement>('button[title="Open project artifact"]')!;
        expect(report).not.toBeNull();
        expect(artifact).not.toHaveBeenCalled();
        act(() => report.click());
        expect(artifact).toHaveBeenCalledExactlyOnceWith({ id: "report:memory:demo" });
        act(() => container.querySelector<HTMLButtonElement>('button[title="Open saved project file"]')!.click());
        expect(savedFile).toHaveBeenCalledExactlyOnceWith("C:/retained/evidence/REPORT.md");
        await act(async () => root.render(<ConversationMarkdown source={source + "x".repeat(25_000)} onOpenLink={open} onOpenArtifact={artifact} onOpenSavedFile={savedFile} whole />));
        expect(container.querySelector("button.conversation-markdown__link")).toBeNull();
        expect(container.querySelector(".conversation-markdown__fallback")?.textContent).toContain("[Full report](Artifacts/report:memory:demo)");
        expect(artifact).toHaveBeenCalledTimes(1); expect(savedFile).toHaveBeenCalledTimes(1); expect(open).not.toHaveBeenCalled();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("renders links as disabled first-party controls without a governed opener", async () => {
        await render("[evidence](https://example.test/evidence)");

        const link = container.querySelector("[role=link]");
        expect(link?.getAttribute("aria-disabled")).toBe("true");
        expect(link?.textContent).toBe("evidence");
        expect(container.querySelector("a")).toBeNull();
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("bounds oversized message presentation visibly", async () => {
        await render("line\n".repeat(500));

        expect(
          container.querySelector(".conversation-markdown")?.getAttribute(
            "data-truncated",
          ),
        ).toBe("true");
        expect(container.textContent).toContain("Content shortened");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("UI-121/152/159: copies full folded source and preserves focus and truthful clipboard feedback", async () => {
        const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        try {
          const source = "## Report\n\n" + "Evidence line\n".repeat(500) + "```text\noriginal tail\n```";
          await render(source);
          const button = container.querySelector<HTMLButtonElement>('[aria-label="Copy full text"]')!;
          expect(button.dataset.state).toBe("idle");
          expect(container.textContent).not.toContain("original tail");
          expect(writeText).not.toHaveBeenCalled();
          button.focus();
          await act(async () => { button.click(); });
          expect(writeText).toHaveBeenCalledExactlyOnceWith(source);
          expect(container.querySelector(".expandable-text__toggle")?.getAttribute("aria-expanded")).toBe("false");
          expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("Copied");
          expect(button.dataset.state).toBe("copied");

          await render("Updated message");
          expect(container.querySelector('[aria-label="Copy full text"]')).toBe(button);
          expect(document.activeElement).toBe(button);
          expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("");
          expect(button.dataset.state).toBe("idle");
          writeText.mockRejectedValueOnce(new Error("Permission denied"));
          await act(async () => { button.click(); });
          expect(container.textContent).toContain("Copy failed. Try again.");
          expect(button.dataset.state).toBe("failed");
          expect(button.disabled).toBe(false);
          await act(async () => { button.click(); });
          expect(writeText).toHaveBeenLastCalledWith("Updated message");
          expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe("Copied");

          let finishOlderCopy!: () => void;
          writeText.mockImplementationOnce(() => new Promise<void>(resolve => { finishOlderCopy = resolve; }));
          await act(async () => { button.click(); });
          expect(button.disabled).toBe(true);
          expect(button.dataset.state).toBe("copying");
          await render("New streaming text");
          expect(button.disabled).toBe(false);
          writeText.mockRejectedValueOnce(new Error("Permission denied"));
          await act(async () => { button.click(); });
          await act(async () => { finishOlderCopy(); });
          expect(container.textContent).toContain("Copy failed. Try again.");
          expect(document.activeElement).toBe(button);
        } finally {
          if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
          else Reflect.deleteProperty(navigator, "clipboard");
        }
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("copies a fenced block only after the user activates its control", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText },
        });
        await render("```text\nhello Orchestra\n```");

        const copy = [...container.querySelectorAll("button")].find(
          (button) => button.textContent === "Copy",
        );
        await act(async () => {
          copy?.click();
          await Promise.resolve();
        });

        expect(writeText).toHaveBeenCalledWith("hello Orchestra");
        expect(container.textContent).toContain("Copied");
      }, { before: [scenarioFixture0], after: [scenarioFixture1] });

    await assertUICase("P10CHATECHO-01/UI-123: a revised whole artifact resets feedback for its changed code", async () => {
      const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const show = async (text: string) => {
        await act(async () => root.render(<ConversationMarkdown source={`\`\`\`text\n${text}\n\`\`\``} whole />));
        await act(async () => { await vi.dynamicImportSettled(); });
      };
      try {
        await show("Earlier code");
        await act(async () => { container.querySelector<HTMLButtonElement>(".conversation-markdown__code-toolbar button")!.click(); });
        expect(container.querySelector(".conversation-markdown__code-toolbar button")?.textContent).toBe("Copied");
        await show("Revised code");
        expect(container.querySelector("pre")?.textContent).toContain("Revised code");
        expect(container.querySelector(".conversation-markdown__code-toolbar button")?.textContent).toBe("Copy");
        await act(async () => { container.querySelector<HTMLButtonElement>(".conversation-markdown__code-toolbar button")!.click(); });
        expect(writeText).toHaveBeenLastCalledWith("Revised code");
      } finally {
        if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
        else Reflect.deleteProperty(navigator, "clipboard");
      }
    }, { before: [scenarioFixture0], after: [scenarioFixture1] });
  }

  await assertUICase("ADR-360/UI-175: a design cited in the conversation opens in Design mode; code keeps it literal, and without Design mode it stays text", async () => {
    const openDesign = vi.fn();
    const openLink = vi.fn();
    const source = "Updated Designs/emberfall: the Play button is larger. See `Designs/sign-in` and [the title](orchestra:design/emberfall), not xDesigns/fake or a/Designs/path.";
    const show = async (onOpenDesign?: (name: string) => void) => {
      await act(async () => { root.render(<ConversationMarkdown source={source} onOpenLink={openLink} {...(onOpenDesign === undefined ? {} : { onOpenDesign })} />); });
      await act(async () => { await vi.dynamicImportSettled(); });
    };
    await show(openDesign);
    const designs = [...container.querySelectorAll<HTMLButtonElement>('button[title^="Open Designs/"]')];
    expect(designs.map(({ textContent, title }) => [textContent, title])).toEqual([["Designs/emberfall", "Open Designs/emberfall in Design mode"],
      ["the title", "Open Designs/emberfall in Design mode"]]);
    await act(async () => { designs[0]!.click(); });
    expect(openDesign).toHaveBeenCalledWith("emberfall");
    expect(container.querySelector("code")?.textContent).toBe("Designs/sign-in");
    expect(container.textContent).toContain("not xDesigns/fake or a/Designs/path.");
    expect(openLink).not.toHaveBeenCalled();
    // Without Design mode to open, the citation is text and an authored design link opens nothing.
    await show();
    expect(container.querySelector('button[title^="Open Designs/"]')).toBeNull();
    expect(container.textContent).toContain("Updated Designs/emberfall: the Play button is larger.");
    expect(container.querySelector('[role="link"][aria-disabled="true"]')?.textContent).toBe("the title");
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });

  await assertUICase("P10CHATSCROLL-01/UI-120: table cells keep short dates, IDs and paths on one line and wrap only between words", async () => {
    // A cell no longer shows "2026-10-" over "15" or "LC-" over "39A".
    const link = `https://docs.example.com/${"a".repeat(40)}/b`;
    await render([
      "| Pad | Window opens | Fuel | Crew | Notes | Link |",
      "| --- | --- | --- | --- | --- | --- |",
      `| LC-39A | 2026-10-15 08:00 | **RP-1/LOX** | 4 | Ready for the well-known window | ${link} |`,
    ].join("\n"));
    expect([...container.querySelectorAll("td .conversation-markdown__unbroken, th .conversation-markdown__unbroken")]
      .map(({ textContent }) => textContent)).toEqual(["LC-39A", "2026-10-15", "RP-1/LOX", "well-known"]);
    // The text is unchanged, and a long link may still wrap at its slashes rather than widen its column without bound.
    expect(container.querySelector("tbody tr")?.textContent)
      .toBe(`LC-39A2026-10-15 08:00RP-1/LOX4Ready for the well-known window${link}`);
    // Prose outside tables is untouched.
    await render("Ready for the well-known window on 2026-10-15.");
    expect(container.querySelector(".conversation-markdown__unbroken")).toBeNull();
  }, { before: [scenarioFixture0], after: [scenarioFixture1] });
}, 120_000);
