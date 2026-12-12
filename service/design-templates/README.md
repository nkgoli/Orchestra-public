# Design templates

Design mode and agents share 30 ready-made HTML designs. Seventeen are original to Orchestra and thirteen
are adapted from MIT-licensed templates. In New design, filter by project purpose and open a cover to browse the
screens before choosing a template.

- `index.json` lists the templates in the order Design mode and `design_templates` show them.
- Each folder holds `template.json` (id, name, summary, the kinds of project it `fits`, its
  `device`, the catalog `theme` it starts on, and its screens), `style.css` and one `<id>.html`
  per screen. `base.css` is shared by Orchestra's own templates and goes first in each of their stylesheets.
- A partial is a file whose name starts with `_`. A screen places it with `{{> name}}`, or
  `{{> name active=key}}`, where the partial's `{{on:key}}` becomes ` on` for that key.
- Colours, fonts, corners and spacing come only from the design's token variables
  (`--design-primary`, `--design-font`, ...) and the inks that read on them
  (`--design-on-primary`, ...), so any theme restyles a template. No colour literals.
- The markup scanner accepts a restricted vocabulary: no scripts, forms or remote addresses; links are
  `screen:<id>`; icons are `<svg data-icon="name">` with Lucide names.
- A picture placeholder is a picture slot: `data-picture="<id>"`, unique in its screen, with `aria-label` saying
  what the picture shows and `data-ratio` its shape (`1:1`, `4:3`, `3:4`, `16:9` or `9:16`). `design_from_template` lists
  them, and a design Task fills them with generated pictures through `design_screen_edit`. Drawn artwork that stands for a
  picture is marked the same way: an svg drawing, or a CSS drawing marked `role="img"`, gives way to its picture.
  Interface mocks and charts stay drawn. The domain checks hold every template's slots to these rules and fill each one.

After editing, run `node scripts/generate-design-templates.mjs` from the repository root to
regenerate `service/src/domain/project-design-template-catalog.ts`; the service build checks it.

## Adapted templates

An adapted template's folder is the importer's output; do not edit it by hand. Its `template.json` also records the `source`
(repository, licence, pinned commit and the pages its screens came from) and may set a `look` (body font, heading font, corners)
that applies when the design starts on the template's own theme. Its stylesheet opens with a `--template-notice` custom property
holding the upstream copyright and permission notice, so every design started from it keeps the notice (the scanner leaves
comments out). `licences/<source>.txt` holds each source's licence as published; the generator ships them in the catalog.

`imports.json` is the manifest. `sources` names each upstream repository, its exact commit, its licence and its licence file.
Each entry of `templates` names its source, the pages that become its screens, its palette (the upstream colours that play
background, text, primary and, when present, accent and danger), heading or body font families to map, selectors to `remove`,
`text` (a screen's placeholder words, such as lorem ipsum, and the words that replace them in page order; a count that differs
fails the import), words to `wrap` in a link to a screen, `links` (link words, or a prefix ending in `*`, to the screen they open)
and `slots` (`"<screen>:picture-<n>"` to the `label` and `ratio` of a picture slot whose page does not say them; a key no
converted page holds fails the import).

For an offline adaptation with locally authored markup, set `adaptedScreen: true` on the screen and put its source in
`adaptations/<template-id>/<screen-id>.html`. These screens can share partials in that folder. Keep `page` for a screen
adapted from a specific upstream page. Omit it for a new screen authored for Orchestra, such as the storefront's bag and
order receipt. Both kinds retain the template's upstream licence notice. The importer marks picture slots only on the pages it
converts, so an adapted screen marks its own placeholders and drawings as slots.

To re-import, clone each source and check out the pinned commit in a folder of its own, then from the repository root run:

```
node scripts/import-design-templates.mjs --checkout hyperui=<path> --checkout startbootstrap-agency=<path> ... [--only <id>,<id>]
node scripts/generate-design-templates.mjs
```

The importer refuses a checkout at another commit. It reads the pages, stylesheets and pictures' sizes as data with jsdom and
PostCSS: nothing from the checkout runs and nothing is fetched. Review each template in Design mode before it ships, on its own
theme and on another. A new source needs a licence that lets Orchestra adapt and ship it (MIT, ISC, Apache-2.0 or CC0-1.0) and
a review of the licence's notice terms.

### Choosing a website for the pack

These starters draw on published sites. Their sample content and artwork were made for Orchestra.

| Starter | What the reference informed |
| --- | --- |
| Ridge Rail (rail journey) | Keep the selected departure, stations and platform together through the timetable, journey and sample ticket. [SBB timetable](https://www.sbb.ch/en/help-and-contact/products-services/timetable.html) |
| Morrow Museum (museum exhibition) | Pair a featured work with dates, admission and directions to its gallery. [Rijksmuseum visitor information](https://www.rijksmuseum.nl/en/visit) |
| Alder Court (apartment finder) | Match a rental listing to a furnished plan with room labels, dimensions and orientation. [The Modern House floor plans](https://tmhmedia.themodernhouse.com/uploads/tmh/17098/mulberry_plans.pdf) |
| Offset (independent record label) | Connect a sleeve to a sequenced tracklist, running times and credits. [Bandcamp album page](https://eoni.bandcamp.com/album/spectral-compositions) |
| Waymark (trail guide) | State round-trip distance and elevation gain together, then show where the climb happens. [North Cascades day hikes](https://www.nps.gov/noca/planyourvisit/day-hiking.htm) |
| The Margin (blog) | Lead with one reported story, a byline and a visual that helps explain the subject. The courtyard plan carries through from the cover to the article, with a separate page for field notes. [Places Journal](https://placesjournal.org/) and [Emergence Magazine](https://emergencemagazine.org/) |
| Lumen (landing page) | Let a visitor read a dated release before signing up. The sample explains what changed and walks through using the feature. [Linear’s changelog](https://linear.app/changelog) |
| Counterform Press (shop) | Put the prints next to the details a buyer needs: how large each sheet is, which frames fit and what arrives in the package. Both prints are drawn in their advertised proportions. [The Poster Club’s product and size guide](https://theposterclub.com/products/carla-llanos-flowers-on-blue-table) |
| Storefront | Keep the tent identifiable while a shopper checks its dimensions, reviews the bag and confirms a sample order. [Tarptent’s Double Rainbow](https://www.tarptent.com/product/double-rainbow/) |
| Portfolio | Use the featured project's work as the link into its case study. The Fieldnote inspection drawing reappears alongside the design decisions it illustrates. [Pentagram’s MIT Media Lab case study](https://www.pentagram.com/work/mit-media-lab) |
| Soundings practice lab (assessment) | Let a learner select an answer, understand an error and return to the missed item from results. The harbor-gauge exercise is original and the results page is explicitly a sample. [College Board practice](https://bluebook.collegeboard.org/students/practice) |

Start with the published site and try its main journey on a phone and a desktop. Look for a purpose the pack does not yet serve,
and a design feature worth keeping. Ember & Olive pairs its seasonal menu with commissioned-style food illustrations. SHIFT
connects the speaker lineup, both days of the program and the venue in one page. Keep those relationships, anchor destinations
and visual landmarks when converting a site. Remove actions that require a service, and make content behind scripted navigation
available through ordinary links or headings. A site without a suitable redistribution licence may inform an original composition.

For artwork licensed with the template, list the exact local SVG files in `illustrations`. The importer reads their pinned Git
blobs, converts their paint to theme tokens, preserves alternative text and scopes each drawing's IDs to that instance. Each
drawing with alternative text becomes a picture slot shaped by its box. The usual design scanner still applies. Set `staticStyles` to include `adaptations/<template-id>.css` for the offline edition.
Before updating the catalog, follow the main journey in the rendered design, inspect a small phone and a wide desktop, and
try a contrasting theme. Check that the drawing, labels, reading order and usable actions survive all three.
