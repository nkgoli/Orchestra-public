# Design themes

The theme catalog Design mode's Themes and the Agent's `design_themes` read is generated from the files here into
`service/src/domain/project-design-theme-catalog.ts` by `scripts/generate-design-themes.mjs`. The service build runs it with
`--check` and fails when the generated module is stale.

- `upstream.json`: the values Orchestra reads from each upstream theme, nothing else: daisyUI's theme variables from the
  `daisyui` 5.8.3 npm package (`theme/*.css`, MIT), and tweakcn's presets from `utils/theme-presets.ts` at commit
  `a3b47b37cba97dd637de517aab52c45ec0f83456` (Apache-2.0), merged with tweakcn's defaults the way tweakcn merges them.
- `daisyui.LICENSE` and `tweakcn.LICENSE`: the upstream licences, which the generated module carries.
- `curation.json`: the pinned versions, the moods and kinds of project a theme is described by, the font each upstream family
  maps to, and each theme's moods, kinds, fonts, scale, renamed id or exclusion with its reason.

To update a source: unpack the new `daisyui` package (`npm pack daisyui@<version>`) and check out tweakcn at the new commit, set
both in `curation.json`, then run `node scripts/generate-design-themes.mjs --extract <package-dir> <tweakcn-checkout>`. It parses
the upstream files and never runs them. Curate every new theme (the generator names the ones missing), review the diff of the
generated module, and run the service tests.
