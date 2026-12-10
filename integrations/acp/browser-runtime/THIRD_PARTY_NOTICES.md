# Agent browser third-party notices

| Component | Exact version | License | Upstream |
|---|---:|---|---|
| Playwright MCP (`@playwright/mcp`) | 0.0.86 | Apache-2.0 | https://github.com/microsoft/playwright-mcp |
| Playwright / Playwright Core | 1.66.0-alpha-2026-11-18 | Apache-2.0 | https://github.com/microsoft/playwright |
| Chrome DevTools MCP (`chrome-devtools-mcp`) | 1.14.0 | Apache-2.0; bundles Lighthouse, Puppeteer and other MIT, Apache-2.0, ISC, BSD and MPL-2.0 components listed in its `out/Default/gen/src/third_party/THIRD_PARTY_NOTICES` | https://github.com/ChromeDevTools/chrome-devtools-mcp |
| Chrome for Testing | 159.0.8154.6 (Playwright revision 1255) | Chromium/BSD and bundled notices | https://googlechromelabs.github.io/chrome-for-testing/ |
| FFmpeg Playwright build | revision 1013 | LGPL-2.1 | https://ffmpeg.org/ |
| WinLDD | revision 1007 | packaged upstream utility | https://github.com/microsoft/playwright |

The npm package lock records the exact registry artifacts and integrity values. The browser
runtime lock records the exact Windows archive URLs, sizes, and SHA-256 values. Extracted Chrome
notices (`ABOUT`), FFmpeg's `COPYING.LGPLv2.1`, and the npm package license files ship inside the
release-owned managed runtime and are covered by the installed runtime manifest.

Playwright requires no subscription or Playwright API key. The browser is a runtime-owned tool
under ADR-120; its presence does not grant project-management authority to Playwright or web
content.

Chrome DevTools MCP needs no key either. Its launcher (ADR-475) always turns off its usage
statistics, its CrUX lookups that send page URLs to Google, its npm update check and its
config-file discovery, and runs it on the same Chrome for Testing build.
