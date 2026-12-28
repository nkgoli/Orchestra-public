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

## Optional Video Creation MCP

The launcher retrieves the required components on demand. Their own licenses apply. The [Python and encoder lock](launchers/video/python.lock.json) records sources, licenses, sizes and hashes. The [HyperFrames loader](launchers/video/hyperframes.mjs) pins the browser runtime separately.

| Component | Version | License and upstream |
| --- | --- | --- |
| HyperFrames Core | 0.10.39 | [Apache-2.0](https://github.com/heygen-com/hyperframes), [browser bundle](https://cdn.jsdelivr.net/npm/@hyperframes/core@0.10.39/dist/hyperframe.runtime.iife.js) |
| CPython embeddable | 3.13.17 | [PSF-2.0](https://www.python.org/downloads/release/python-31317/) |
| Manim Community | 0.22.1 | [MIT](https://github.com/ManimCommunity/manim) |
| Kokoro ONNX and Kokoro-82M model | 0.6.1 and v1.0 | [MIT runtime](https://github.com/thewh1teagle/kokoro-onnx) and [Apache-2.0 weights](https://huggingface.co/hexgrad/Kokoro-82M) |
| Phonemizer and eSpeak NG | 3.6.0 and espeakng-loader 0.2.4 | [Phonemizer](https://github.com/bootphon/phonemizer) and [eSpeak NG](https://github.com/espeak-ng/espeak-ng), GPL-3.0-or-later |
| FFmpeg executable with libx264 | 9.0.2 | [FFmpeg](https://ffmpeg.org/legal.html), GPL-3.0-or-later build supplied by [imageio-ffmpeg 0.8.2](https://github.com/imageio/imageio-ffmpeg). Separate from the Playwright binary. |

## Optional 3D Creation MCP

A render downloads only the tools it needs into a private Windows x64 cache. The
[3D dependency lock](launchers/three-d/dependencies.lock.json) pins the upstream archives
and their extracted contents. Video exports reuse the [FFmpeg build](launchers/video/python.lock.json)
listed above. Each component retains its own license.

| Component | Version | License and upstream |
| --- | --- | --- |
| Blender portable | 4.5.17 LTS | [GNU GPL and bundled licenses](https://www.blender.org/about/license/), [official archive checksums](https://download.blender.org/release/Blender4.5/blender-4.5.17.sha256) |
| Godot Engine | 4.8 stable | [MIT and third-party notices](https://godotengine.org/license/), [release](https://github.com/godotengine/godot/releases/tag/4.8-stable) |
| TripoSR, Tripo AI and Stability AI | INT8 encoder and decoder | [MIT model](https://huggingface.co/stabilityai/TripoSR), [ONNX conversion by Fernando Tonon at 01b2f1a](https://huggingface.co/fernandotonon/QtMeshEditor-triposr-onnx/tree/01b2f1add36601f964a89fd8a3159919ced4aa40). Downloaded only for local image reconstruction. |
| ONNX Runtime CPU | 1.32.0 | [MIT](https://github.com/microsoft/onnxruntime/blob/main/LICENSE) and bundled third-party notices in the [Windows wheel](https://pypi.org/project/onnxruntime/1.32.0/). |
| Three.js and glTF loader modules | 0.187.0 | [MIT](https://github.com/mrdoob/three.js/blob/r187/LICENSE), [npm package](https://www.npmjs.com/package/three/v/0.187.0). The viewer includes the upstream license. The offline video renderer also ships these modules and their license in launchers/video-three.LICENSE. |
