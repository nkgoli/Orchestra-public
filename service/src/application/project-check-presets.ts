/**
 * ADR-480: checks the human can add to Settings → Checks in one step. The human chooses and can edit each command before saving.
 * The language checks use installed tools in verification mode. The preset catalog can exceed the limit on saved commands.
 */
import { DESIGN_TOKEN_STYLELINT_COMMAND } from "./project-design-tokens.js";

/** The rules eslint-plugin-jsx-a11y 6.10.2 recommends, which oxlint implements for JSX and TSX without a configuration. */
const RECOMMENDED_JSX_A11Y_RULES = ["alt-text", "anchor-has-content", "anchor-is-valid", "aria-activedescendant-has-tabindex", "aria-props",
  "aria-proptypes", "aria-role", "aria-unsupported-elements", "autocomplete-valid", "click-events-have-key-events", "heading-has-content",
  "html-has-lang", "iframe-has-title", "img-redundant-alt", "interactive-supports-focus", "label-has-associated-control", "media-has-caption",
  "mouse-events-have-key-events", "no-access-key", "no-autofocus", "no-distracting-elements", "no-interactive-element-to-noninteractive-role",
  "no-noninteractive-element-interactions", "no-noninteractive-element-to-interactive-role", "no-noninteractive-tabindex", "no-redundant-roles",
  "no-static-element-interactions", "role-has-required-aria-props", "role-supports-aria-props", "scope", "tabindex-no-positive"] as const;

/** One suggested check: a stable id, the name and command it adds, and what it finds. */
export interface ProjectCheckPreset {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly description: string;
}

/** ADR-480: the suggested checks, in the order Settings lists them. */
export const PROJECT_CHECK_PRESETS: readonly ProjectCheckPreset[] = Object.freeze([
  Object.freeze({ id: "design-anti-patterns", name: "Design anti-patterns", command: "npx --yes impeccable@4.10.0 detect .",
    description: "Impeccable's detector (Apache-2.0) finds the tells of template interfaces, such as purple gradients, overused fonts, low contrast, "
      + "cramped spacing and nested cards." }),
  Object.freeze({ id: "design-tokens", name: "Design tokens", command: DESIGN_TOKEN_STYLELINT_COMMAND,
    description: "Stylelint (MIT) runs the rules a design's token file comes with (design-tokens/stylelint.json): colours, corner radii and spacing "
      + "come from the token variables." }),
  Object.freeze({ id: "accessibility-lint", name: "Accessibility lint",
    command: `npx --yes oxlint@1.94.0 --jsx-a11y-plugin -A all ${RECOMMENDED_JSX_A11Y_RULES.map((rule) => `-D jsx-a11y/${rule}`).join(" ")}`,
    description: "oxlint (MIT) runs the 31 rules eslint-plugin-jsx-a11y recommends over JSX and TSX: alternative text, labels, keyboard access "
      + "and ARIA." }),
  Object.freeze({ id: "playwright-tests", name: "Playwright tests", command: "npx --no-install playwright test",
    description: "The project's own Playwright tests, run with the Playwright Test version the project installs." }),

  // Invoke the installed packages directly so a missing dependency cannot prompt a download.
  Object.freeze({ id: "typescript-javascript-lint", name: "TypeScript / JavaScript lint",
    command: "node ./node_modules/eslint/bin/eslint.js --max-warnings 0 .",
    description: "Fail on ESLint errors or warnings. Requires Node.js and a configured ESLint installation in the check folder." }),
  Object.freeze({ id: "typescript-javascript-format", name: "TypeScript / JavaScript format",
    command: "node ./node_modules/prettier/bin/prettier.cjs --check .",
    description: "Report formatting differences in files Prettier supports. Requires Node.js and Prettier 3 in the check folder." }),

  // rustup run without --install requires the named toolchain. Cargo's --frozen also prevents lockfile updates and dependency downloads.
  Object.freeze({ id: "rust-lint", name: "Rust lint",
    command: "rustup run stable cargo clippy --workspace --all-targets --frozen -- -D warnings",
    description: "Fail on Clippy warnings across workspace targets. Requires rustup, Clippy, Cargo.lock and cached dependencies. Change stable to the project's installed toolchain if needed." }),
  Object.freeze({ id: "rust-format", name: "Rust format",
    command: "rustup run stable cargo fmt --all --check",
    description: "Check workspace formatting with rustfmt. Requires rustup and rustfmt. Change stable to the project's installed toolchain if needed." }),

  Object.freeze({ id: "python-lint", name: "Python lint", command: "ruff check --no-fix --no-fix-only --no-cache .",
    description: "Report lint violations with Ruff, even if automatic fixes are configured. Requires ruff on PATH." }),
  Object.freeze({ id: "python-format", name: "Python format", command: "ruff format --check --no-cache .",
    description: "List files that Ruff would reformat. Requires ruff on PATH." }),

  Object.freeze({ id: "go-lint", name: "Go lint", command: "revive -set_exit_status ./...",
    description: "Fail on Go lint findings across packages. Requires revive on PATH. Add -config revive.toml before ./... to use that rules file." }),
  // gofmt -l can list unformatted files with a successful exit. The v2 formatter returns a failure for differences.
  Object.freeze({ id: "go-format", name: "Go format", command: "golangci-lint fmt --enable gofmt --diff .",
    description: "Show formatting differences from gofmt and any other configured formatters. Requires golangci-lint v2 on PATH." }),

  Object.freeze({ id: "csharp-lint", name: "C# lint", command: "dotnet format style --verify-no-changes --no-restore",
    description: "Check C# code style warnings and errors. Requires the .NET SDK and a restored project or solution in the check folder." }),
  Object.freeze({ id: "csharp-format", name: "C# format", command: "dotnet format whitespace --verify-no-changes --no-restore",
    description: "Check whitespace against .editorconfig. Requires the .NET SDK and a restored project or solution in the check folder." }),

  Object.freeze({ id: "java-lint", name: "Java lint", command: "mvn --offline --batch-mode checkstyle:check",
    description: "Check Java code against the project's Checkstyle rules. Requires a JDK, Maven and the configured plugin and dependencies in the local cache." }),
  Object.freeze({ id: "java-format", name: "Java format", command: "mvn --offline --batch-mode spotless:check",
    description: "Report files that Spotless would reformat. Requires a JDK, Maven and the configured Spotless plugin and formatters in the local cache." }),
]);
