/**
 * Checks exact text edits to an HTML design (ADR-487): ordered replacements in one screen's markup and in the stylesheet, each matching
 * exactly once in the text as it now stands, all or nothing through the scanner, refused by place without echoing the text.
 */

import assert from "node:assert/strict";
import {
  PROJECT_DESIGN_EDIT_LIMITS,
  ProjectDesignError,
  editProjectDesignScreen,
  parseProjectDesignDocument,
  parseProjectDesignScreenEdit,
  projectDesignEditCount,
} from "../../../dist/domain/index.js";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Asserts a typed design rejection, and its repair hint when one is given. */
function rejects(action, code, detail) {
  assert.throws(action, (error) => error instanceof ProjectDesignError && error.code === code && (detail === undefined || error.detail === detail),
    detail === undefined ? code : `${code}: ${detail}`);
}

/** A small HTML design: a pricing screen with two plans and a home screen, on one stylesheet. */
function design() {
  return parseProjectDesignDocument({
    format: "html", title: "Larkline", tokens: {},
    css: ".plan { padding: 16px; }\n.plan h2 { font-size: 20px; }",
    screens: [
      { id: "pricing", title: "Pricing", html: "<main><h1>Pricing</h1><section class=\"plan\"><h2>Free</h2><p>$0 a month</p></section>"
        + "<section class=\"plan\"><h2>Team</h2><p>$10 a month</p></section><a href=\"screen:home\">Back</a></main>" },
      { id: "home", title: "Home", html: "<main><h1>Larkline</h1><a href=\"screen:pricing\">Pricing</a></main>" },
    ],
  });
}

/** Edits one design with a call's changes, as the service reads them. */
function edit(document, changes) {
  return editProjectDesignScreen(document, parseProjectDesignScreenEdit(changes));
}

export async function verifyContract() {
  await assertContractCase("ADR-487/UI-175: edits apply in order to the text as it now stands, in one screen's markup and the stylesheet, and leave the rest as it was", () => {
    const before = design();
    const after = edit(before, { screen: "pricing",
      edits: [{ old_str: "<h1>Pricing</h1>", new_str: "<h1>Plans</h1>" }, { old_str: "<h1>Plans</h1>", new_str: "<h1>Plans and prices</h1>" },
        { old_str: "$10 a month", new_str: "$12 a month" }, { old_str: "<a href=\"screen:home\">Back</a>", new_str: "" }],
      cssEdits: [{ old_str: "font-size: 20px", new_str: "font-size: 22px" }] });
    assert.equal(after.screens[0].html, "<main><h1>Plans and prices</h1><section class=\"plan\"><h2>Free</h2><p>$0 a month</p></section>"
      + "<section class=\"plan\"><h2>Team</h2><p>$12 a month</p></section></main>");
    assert.equal(after.css, ".plan { padding: 16px; }\n.plan h2 { font-size: 22px; }");
    assert.deepEqual(after.screens[1], before.screens[1], "other screens stay");
    assert.deepEqual([after.title, after.tokens], [before.title, before.tokens]);
    // A stylesheet edit alone names no screen.
    assert.equal(edit(before, { cssEdits: [{ old_str: "padding: 16px", new_str: "padding: 24px" }] }).css.startsWith(".plan { padding: 24px; }"), true);
    assert.deepEqual(projectDesignEditCount(parseProjectDesignScreenEdit({ screen: "pricing", edits: [{ old_str: "a", new_str: "b" }] })),
      { screen: "pricing", edits: 1, cssEdits: 0, pictures: 0 });
  });

  await assertContractCase("ADR-487/NFR-SEC-001: the result is read as a whole design, so it is in canonical form and a refused edit saves nothing and names where", () => {
    const before = design();
    // The new text is written in the scanner's canonical form.
    const canonical = edit(before, { screen: "home", edits: [{ old_str: "<h1>Larkline</h1>", new_str: "<h1 class='brand'>Larkline</h1>" }] });
    assert.equal(canonical.screens[1].html, "<main><h1 class=\"brand\">Larkline</h1><a href=\"screen:pricing\">Pricing</a></main>");
    rejects(() => edit(before, { screen: "home", edits: [{ old_str: "<h1>Larkline</h1>", new_str: "<script>alert(1)</script>" }] }), "DESIGN_HTML_INVALID",
      "screen.html, line 1: <script>: scripts do not run in designs");
    rejects(() => edit(before, { screen: "home", edits: [{ old_str: "screen:pricing", new_str: "https://example.com" }] }), "DESIGN_HTML_INVALID");
    rejects(() => edit(before, { cssEdits: [{ old_str: "padding: 16px;", new_str: "padding: 16px; } @import url(x.css); .y {" }] }), "DESIGN_CSS_INVALID");
    assert.deepEqual(before, design(), "a refused edit changes nothing");
  });

  await assertContractCase("ADR-487: an old_str that is missing or in more than one place is refused by its place, never by the text written there", () => {
    const before = design();
    rejects(() => edit(before, { screen: "pricing", edits: [{ old_str: "<h1>Pricing</h1>", new_str: "<h1>Plans</h1>" }, { old_str: "<h1>Pricing</h1>", new_str: "x" }] }),
      "DESIGN_EDIT_NOT_FOUND", "edits[1].old_str: not in screen pricing as it now stands");
    rejects(() => edit(before, { screen: "pricing", edits: [{ old_str: "a month", new_str: "a year" }] }),
      "DESIGN_EDIT_AMBIGUOUS", "edits[0].old_str: occurs 2 times in screen pricing");
    rejects(() => edit(before, { cssEdits: [{ old_str: "color: red", new_str: "color: blue" }] }), "DESIGN_EDIT_NOT_FOUND", "cssEdits[0].old_str: not in the stylesheet as it now stands");
    rejects(() => edit(before, { screen: "checkout", edits: [{ old_str: "a", new_str: "b" }] }), "DESIGN_SCREEN_UNKNOWN",
      "screen: this design has no screen checkout; its screens are pricing, home");
    // A design written in blocks takes whole screens.
    const blocks = parseProjectDesignDocument({ title: "Blocks", tokens: {}, screens: [{ id: "home", title: "Home", content: [] }] });
    rejects(() => edit(blocks, { screen: "home", edits: [{ old_str: "a", new_str: "b" }] }), "DESIGN_EDIT_HTML_ONLY");
  });

  await assertContractCase("ADR-487: a call names a screen for markup and slots, and carries 1 to 64 replacements of each kind that change something", () => {
    rejects(() => parseProjectDesignScreenEdit({}), "DESIGN_EDIT_INVALID", "edits, cssEdits or pictures: at least one change");
    rejects(() => parseProjectDesignScreenEdit({ edits: [{ old_str: "a", new_str: "b" }] }), "DESIGN_EDIT_INVALID",
      "screen: the id of the screen whose markup or picture slots change");
    rejects(() => parseProjectDesignScreenEdit({ screen: "Home Page", edits: [{ old_str: "a", new_str: "b" }] }), "DESIGN_EDIT_INVALID");
    rejects(() => parseProjectDesignScreenEdit({ screen: "home", edits: [] }), "DESIGN_EDIT_INVALID");
    rejects(() => parseProjectDesignScreenEdit({ screen: "home", edits: Array.from({ length: PROJECT_DESIGN_EDIT_LIMITS.edits + 1 }, (_, index) => ({ old_str: `a${index}`, new_str: "b" })) }),
      "DESIGN_EDIT_INVALID");
    rejects(() => parseProjectDesignScreenEdit({ screen: "home", edits: [{ old_str: "same", new_str: "same" }] }), "DESIGN_EDIT_INVALID", "edits[0].new_str: differs from old_str");
    rejects(() => parseProjectDesignScreenEdit({ screen: "home", edits: [{ old_str: "", new_str: "b" }] }), "DESIGN_EDIT_INVALID");
    rejects(() => parseProjectDesignScreenEdit({ screen: "home", edits: [{ old: "a", new: "b" }] }), "DESIGN_EDIT_INVALID", "edits[0]: { old_str, new_str }");
    rejects(() => parseProjectDesignScreenEdit({ cssEdits: [{ old_str: "a", new_str: 1 }] }), "DESIGN_EDIT_INVALID");
    assert.deepEqual(parseProjectDesignScreenEdit({ cssEdits: [{ old_str: "a", new_str: "" }] }), { cssEdits: [{ old_str: "a", new_str: "" }] });
  });
}
