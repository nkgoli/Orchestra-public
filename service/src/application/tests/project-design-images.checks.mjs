/**
 * Checks rendered design screens (ADR-366): each revision is drawn once at its devices' widths and kept, concurrent readers share one
 * render, a failed screen is drawn again, typed refusals keep their HTTP meaning, and agents get design links that expire. ADR-389 stage B:
 * screens are drawn with the project's own images, and drawn again when one of them changes. ADR-390: a design of up to forty screens draws
 * in runs of twelve. ADR-485: a design template's screen is drawn on its theme as its picture, once per template digest.
 */

import assert from "node:assert/strict";
import { DESIGN_DEVICE_WIDTHS, DESIGN_RENDER_VERSION, ProjectDesignImageError, ProjectDesignImageService } from "../../../dist/application/index.js";
import { DEFAULT_ADJUSTABLE_LIMITS, PROJECT_DESIGN_TEMPLATES, parseProjectDesignDocument, projectDesignTemplateDocument, projectDesignTheme } from "../../../dist/domain/index.js";
import { FakeAdjustableLimits, FakeDesignScreenRenderer, FakeDesignViewGrants, FakeProjectDesignFactory, FakeProjectDesignImageSource,
  FakeProjectDesignImageStore, fakeDesignScreenPng, fakePointableElements } from "../../../../testkit/src/index.mjs";
import { assertContractCase } from "../../../../testkit/scenarios/contract-case.mjs";

/** Asserts a typed image refusal and its HTTP meaning. */
async function rejects(promise, code, statusCode) {
  await assert.rejects(promise, (error) => error instanceof ProjectDesignImageError && error.code === code && error.statusCode === statusCode, code);
}

/** Verifies the image service over the renderer, view listener and cache fakes. */
export async function verifyContract() {
  const designs = new FakeProjectDesignFactory();
  const scope = { tenantId: "tenant-1", projectId: "project-1" };
  const state = (name, version, value) => ({ name, version, document: parseProjectDesignDocument(value), savedAt: "2026-10-06T10:00:00.000Z",
    savedBy: { kind: "agent", id: "agent:lead" } });
  const states = new Map([
    ["emberfall@2", state("emberfall", 2, designs.gameScreens({ title: "Emberfall draft" }))],
    ["emberfall@3", state("emberfall", 3, designs.gameScreens())],
    ["sign-in@1", state("sign-in", 1, designs.signIn())],
    ["storefront@1", state("storefront", 1, designs.storefront())],
    ["many@1", state("many", 1, { title: "Many", screens: Array.from({ length: 30 }, (_, index) => ({ id: `s${index}`, title: `Screen ${index}`, device: "phone", content: [] })) })],
    ["bakery@1", state("bakery", 1, designs.htmlBakery())],
  ]);
  const latest = { emberfall: 3, "sign-in": 1, storefront: 1, many: 1, bakery: 1 };

  /** A service whose design reader records reads, with fresh fakes unless given. */
  function fixture({ limits, renderer = new FakeDesignScreenRenderer(), store = new FakeProjectDesignImageStore(), grants = new FakeDesignViewGrants(),
    images } = {}) {
    const reads = [];
    const service = new ProjectDesignImageService({
      read: async (tenantId, projectId, name, revision) => {
        reads.push({ tenantId, projectId, name, ...(revision === undefined ? {} : { revision }) });
        return states.get(`${name}@${revision ?? latest[name]}`);
      },
      renderer, store, grants, ...(limits === undefined ? {} : { limits }), ...(images === undefined ? {} : { images }),
    });
    return { service, renderer, store, grants, reads };
  }

  await assertContractCase("ADR-366/UI-175: a screen is drawn with its siblings at its device's width once per revision, kept, and read back after", async () => {
    assert.deepEqual(DESIGN_DEVICE_WIDTHS, { desktop: 1280, tablet: 768, phone: 390 });
    const { service, renderer, store, reads } = fixture();
    const first = await service.image(scope, { name: "emberfall" });
    assert.deepEqual({ ...first, bytes: undefined }, { name: "emberfall", revision: 3, title: "Emberfall screens", mediaType: "image/png", bytes: undefined,
      screen: { id: "title", title: "Title screen", device: "desktop", width: 1280 },
      screens: [{ id: "title", title: "Title screen", device: "desktop", width: 1280 }, { id: "hud", title: "In-game HUD", device: "desktop", width: 1280 }] });
    assert.deepEqual(first.bytes, fakeDesignScreenPng("title", 1280));
    // One render draws every screen of the revision, within the default time and size, and both images are kept.
    assert.equal(renderer.renders.length, 1);
    assert.deepEqual(renderer.renders[0].shots, [{ screenId: "title", width: 1280 }, { screenId: "hud", width: 1280 }]);
    assert.deepEqual([renderer.renders[0].timeoutMs, renderer.renders[0].maxBytes], [60_000, 8 * 1_048_576]);
    assert.deepEqual([renderer.renders[0].view.name, renderer.renders[0].view.revision, renderer.renders[0].view.screens.length], ["emberfall", 3, 2]);
    assert.deepEqual(store.kept.map(({ key }) => key), [`design-image:v${DESIGN_RENDER_VERSION}:emberfall@3#title`, `design-image:v${DESIGN_RENDER_VERSION}:emberfall@3#hud`]);
    // The other screen, named by its title in any case, comes from the cache.
    const hud = await service.image(scope, { name: "emberfall", screen: "in-game hud" });
    assert.deepEqual([hud.screen.id, hud.bytes, renderer.renders.length], ["hud", fakeDesignScreenPng("hud", 1280), 1]);
    // A phone screen draws at 390 px; an earlier revision is drawn and kept on its own.
    const phone = await service.image(scope, { name: "sign-in", screen: "sign-in" });
    assert.deepEqual([phone.screen, renderer.renders[1].shots], [{ id: "sign-in", title: "Sign in", device: "phone", width: 390 }, [{ screenId: "sign-in", width: 390 }]]);
    const draft = await service.image(scope, { name: "emberfall", revision: 2 });
    assert.deepEqual([draft.revision, draft.title, renderer.renders[2].view.revision], [2, "Emberfall draft", 2]);
    assert.deepEqual(reads.at(-1), { tenantId: "tenant-1", projectId: "project-1", name: "emberfall", revision: 2 });
    // The person's limits bound the drawing time and image size.
    const limited = fixture({ limits: new FakeAdjustableLimits({ fallback: DEFAULT_ADJUSTABLE_LIMITS, values: { designRenderSeconds: 30, designImageMegabytes: 2 } }) });
    await limited.service.image(scope, { name: "sign-in" });
    assert.deepEqual([limited.renderer.renders[0].timeoutMs, limited.renderer.renders[0].maxBytes], [30_000, 2 * 1_048_576]);
  });

  await assertContractCase("ADR-390/UI-175: a design of more than twelve screens draws in runs of twelve, the run of the screen asked for", async () => {
    const { service, renderer, store } = fixture();
    const run = (from, count) => Array.from({ length: count }, (_, index) => ({ screenId: `s${from + index}`, width: 390 }));
    const wanted = await service.image(scope, { name: "many", screen: "s25" });
    assert.deepEqual([wanted.screen.id, wanted.screens.length, wanted.bytes], ["s25", 30, fakeDesignScreenPng("s25", 390)]);
    assert.deepEqual(renderer.renders.map(({ shots }) => shots), [run(24, 6)]);
    // The first screen draws its own run; a screen of a run already drawn comes from the cache.
    await service.image(scope, { name: "many" });
    assert.deepEqual(renderer.renders[1].shots, run(0, 12));
    await service.image(scope, { name: "many", screen: "s11" });
    await service.image(scope, { name: "many", screen: "Screen 29" });
    assert.deepEqual([renderer.renders.length, store.kept.length], [2, 18]);
  });

  await assertContractCase("ADR-366: concurrent readers share one render, and a screen that failed to draw is drawn again on the next request", async () => {
    const { service, renderer } = fixture();
    let release;
    renderer.hold = new Promise((resolve) => { release = resolve; });
    const both = Promise.all([service.image(scope, { name: "emberfall", screen: "title" }), service.image(scope, { name: "emberfall", screen: "hud" })]);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    const [title, hud] = await both;
    assert.deepEqual([title.screen.id, hud.screen.id, renderer.renders.length], ["title", "hud", 1]);

    const failing = fixture();
    failing.renderer.failScreens.add("hud");
    assert.equal((await failing.service.image(scope, { name: "emberfall" })).screen.id, "title");
    await rejects(failing.service.image(scope, { name: "emberfall", screen: "hud" }), "DESIGN_RENDER_FAILED", 503);
    failing.renderer.failScreens.clear();
    assert.deepEqual((await failing.service.image(scope, { name: "emberfall", screen: "hud" })).bytes, fakeDesignScreenPng("hud", 1280));
    // Only the screens not yet kept are drawn again.
    assert.deepEqual(failing.renderer.renders.map(({ shots }) => shots.map(({ screenId }) => screenId)), [["title", "hud"], ["hud"], ["hud"]]);
  });

  await assertContractCase("ADR-366/NFR-SEC-001: missing designs and screens, malformed requests and an unavailable or failing renderer are typed refusals; the cache is only a cache", async () => {
    const { service, renderer, store } = fixture();
    await rejects(service.image(scope, { name: "nothing" }), "DESIGN_NOT_FOUND", 404);
    await rejects(service.image(scope, { name: "emberfall", screen: "credits" }), "DESIGN_SCREEN_UNKNOWN", 404);
    for (const request of [{ name: "Bad Name" }, { name: "emberfall", revision: 0 }, { name: "emberfall", revision: 1.5 }, { name: "emberfall", screen: " " },
      { name: "emberfall", screen: "x".repeat(201) }]) {
      await rejects(service.image(scope, request), "DESIGN_IMAGE_REQUEST_INVALID", 400);
    }
    renderer.unavailableReason = "DESIGN_RENDER_UNAVAILABLE";
    await rejects(service.image(scope, { name: "emberfall" }), "DESIGN_RENDER_UNAVAILABLE", 503);
    renderer.unavailableReason = undefined;
    renderer.failRenders = "DESIGN_RENDER_TIMED_OUT";
    await rejects(service.image(scope, { name: "emberfall" }), "DESIGN_RENDER_FAILED", 503);
    renderer.failRenders = "DESIGN_RENDER_UNAVAILABLE";
    await rejects(service.image(scope, { name: "emberfall" }), "DESIGN_RENDER_UNAVAILABLE", 503);
    renderer.failRenders = undefined;
    assert.equal(store.kept.length, 0);
    // An image that cannot be kept is still shown and drawn again next time; an unreadable cache counts as empty.
    store.failKeeps = true;
    assert.equal((await service.image(scope, { name: "emberfall" })).screen.id, "title");
    store.failKeeps = false;
    store.failReads = true;
    assert.equal((await service.image(scope, { name: "emberfall" })).screen.id, "title");
    store.failReads = false;
    assert.equal(renderer.renders.length, 4, "two refused renders and two drawn again");
    // A result that is not a PNG is never shown or kept.
    const corrupt = fixture({ renderer: { unavailable: async () => undefined, render: async () => new Map([["sign-in", new Uint8Array([1, 2, 3])]]) } });
    await rejects(corrupt.service.image(scope, { name: "sign-in" }), "DESIGN_RENDER_FAILED", 503);
    assert.equal(corrupt.store.kept.length, 0);
  });

  await assertContractCase("ADR-366: an agent's design link shows the whole design or one screen at the width to set, and expires after designTargetMinutes", async () => {
    const { service, grants, renderer } = fixture();
    const whole = await service.target(scope, { name: "emberfall" });
    assert.deepEqual(whole, { name: "emberfall", revision: 3, title: "Emberfall screens",
      screens: [{ id: "title", title: "Title screen", device: "desktop", width: 1280 }, { id: "hud", title: "In-game HUD", device: "desktop", width: 1280 }],
      protocol: "playwright-mcp", browserEngine: "chromium", url: "http://127.0.0.1:43210/d/design-view-0001/", expiresAtMs: 1_000_000 + 15 * 60_000, width: 1344 });
    const phone = await service.target(scope, { name: "sign-in", screen: "Sign in" });
    assert.equal(phone.pageScripts, undefined);
    assert.equal(phone.waitGuidance, undefined, "a screen URL alone cannot identify a script-free page");
    assert.deepEqual([phone.screen, phone.url, phone.width], [{ id: "sign-in", title: "Sign in", device: "phone", width: 390 },
      "http://127.0.0.1:43210/d/design-view-0002/?screen=sign-in", 390]);
    // Each link is bound to the whole revision it shows; nothing is drawn for it.
    assert.deepEqual(grants.grants.map(({ name, revision, ttlMs, revoked }) => ({ name, revision, ttlMs, revoked })),
      [{ name: "emberfall", revision: 3, ttlMs: 900_000, revoked: false }, { name: "sign-in", revision: 1, ttlMs: 900_000, revoked: false }]);
    assert.equal(grants.grants[0].view.screens.length, 2);
    assert.equal(renderer.renders.length, 0);
    const brief = fixture({ limits: new FakeAdjustableLimits({ fallback: DEFAULT_ADJUSTABLE_LIMITS, values: { designTargetMinutes: 5 } }) });
    assert.equal((await brief.service.target(scope, { name: "sign-in" })).expiresAtMs, 1_000_000 + 5 * 60_000);
    await rejects(service.target(scope, { name: "emberfall", screen: "credits" }), "DESIGN_SCREEN_UNKNOWN", 404);
    grants.failGrants = true;
    await rejects(service.target(scope, { name: "emberfall" }), "DESIGN_RENDER_UNAVAILABLE", 503);
  });

  await assertContractCase("ADR-404/UI-175: an HTML design's screens draw at their device's size with the pictures their markup and stylesheet show; its link opens a screen", async () => {
    const source = new FakeProjectDesignImageSource();
    source.pictures.set(designs.heroImage, { content: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]), mediaType: "image/png" });
    source.pictures.set(designs.photoImage, { content: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 2]), mediaType: "image/jpeg" });
    source.versionsOf.set(designs.heroImage, "hero-v1");
    const { service, renderer, grants } = fixture({ images: source });
    const home = await service.image(scope, { name: "bakery" });
    assert.deepEqual([home.screen, home.screens.map(({ id }) => id)], [{ id: "home", title: "Home", device: "phone", width: 390 }, ["home", "cart"]]);
    // Each phone screen fills at least the phone's height; the view sent is the HTML design whole, with its pictures.
    assert.deepEqual(renderer.renders[0].shots, [{ screenId: "home", width: 390, height: 844 }, { screenId: "cart", width: 390, height: 844 }]);
    assert.deepEqual([renderer.renders[0].view.format, typeof renderer.renders[0].view.css, renderer.renders[0].view.screens.map(({ html }) => typeof html)],
      ["html", "string", ["string", "string"]]);
    assert.deepEqual(renderer.renders[0].images.map(({ ref }) => ref).sort(), [designs.heroImage, designs.photoImage].sort());
    // A link without a screen opens the first one at its width, since an HTML design's screens are pages of their own.
    const link = await service.target(scope, { name: "bakery" });
    assert.deepEqual([link.screen.id, link.width, new URL(link.url).search], ["home", 390, "?screen=home"]);
    assert.deepEqual(grants.grants.at(-1).images.map(({ ref }) => ref).sort(), [designs.heroImage, designs.photoImage].sort());
    const cart = await service.target(scope, { name: "bakery", screen: "Cart" });
    assert.deepEqual([cart.screen.id, new URL(cart.url).search], ["cart", "?screen=cart"]);
    for (const target of [link, cart]) {
      assert.equal(target.pageScripts, "disabled");
      assert.match(target.waitGuidance, /requestAnimationFrame.*page timers/u);
      assert.match(target.waitGuidance, /page\.waitForFunction\(predicate, arg, \{ polling: 50, timeout: 3000 \}\)/u);
      assert.match(target.waitGuidance, /inspect the current state before repeating/u);
    }
  });

  await assertContractCase("ADR-498/UI-175: an HTML screen's elements are mapped as its picture is drawn, kept per revision, shared while in flight, and refused for block designs", async () => {
    const source = new FakeProjectDesignImageSource();
    source.pictures.set(designs.heroImage, { content: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]), mediaType: "image/png" });
    const { service, renderer } = fixture({ images: source });
    // The screen named by title, at its device's width and height, with the pictures it shows; the map sits on that screen's picture.
    let release;
    renderer.hold = new Promise((resolve) => { release = resolve; });
    const [first, second] = [service.elements(scope, { name: "bakery", screen: "Cart" }), service.elements(scope, { name: "bakery", screen: "cart" })];
    await new Promise((resolve) => setImmediate(resolve));
    release();
    renderer.hold = undefined;
    const cart = await first;
    assert.deepEqual(await second, cart, "concurrent readers share one map");
    assert.deepEqual(cart, { name: "bakery", revision: 1, screenId: "cart", width: 390, height: 844, elements: fakePointableElements("cart", 390) });
    assert.equal(renderer.elementRuns.length, 1);
    assert.deepEqual(renderer.elementRuns[0].shots, [{ screenId: "cart", width: 390, height: 844 }]);
    assert.equal(renderer.renders.length, 0, "mapping draws no picture");
    // A kept map is read back without the renderer; the first screen is the default.
    assert.deepEqual(await service.elements(scope, { name: "bakery", screen: "cart" }), cart);
    assert.equal(renderer.elementRuns.length, 1);
    assert.equal((await service.elements(scope, { name: "bakery" })).screenId, "home");
    assert.equal(renderer.elementRuns.length, 2);
    // A block design has no element places; a failed map, a missing renderer method and an unavailable renderer are typed refusals.
    await rejects(service.elements(scope, { name: "emberfall" }), "DESIGN_ELEMENTS_UNSUPPORTED", 409);
    await rejects(service.elements(scope, { name: "bakery", screen: "menu" }), "DESIGN_SCREEN_UNKNOWN", 404);
    const failing = fixture();
    failing.renderer.failElements = true;
    await rejects(failing.service.elements(scope, { name: "bakery" }), "DESIGN_RENDER_FAILED", 503);
    failing.renderer.failElements = false;
    assert.equal((await failing.service.elements(scope, { name: "bakery" })).screenId, "home", "a failed map is drawn again next time");
    const unavailable = fixture();
    unavailable.renderer.unavailableReason = "DESIGN_RENDER_UNAVAILABLE";
    await rejects(unavailable.service.elements(scope, { name: "bakery" }), "DESIGN_RENDER_UNAVAILABLE", 503);
    const older = fixture({ renderer: Object.assign(new FakeDesignScreenRenderer(), { elements: undefined }) });
    await rejects(older.service.elements(scope, { name: "bakery" }), "DESIGN_RENDER_UNAVAILABLE", 503);
  });

  await assertContractCase("ADR-389 stage B/UI-175: screens are drawn with the project's own images and drawn again when one changes; links carry them; an unreadable image draws as its placeholder", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 2]);
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 3]);
    const source = new FakeProjectDesignImageSource();
    source.pictures.set(designs.photoImage, { content: png, mediaType: "image/png" });
    source.pictures.set(designs.heroImage, { content: jpeg, mediaType: "image/jpeg" });
    source.pictures.set(designs.logoImage, { content: gif, mediaType: "image/gif" });
    source.versionsOf.set(designs.photoImage, "1").set(designs.heroImage, "1").set(designs.logoImage, "2");
    const { service, renderer, store, grants } = fixture({ images: source });
    const shop = await service.image(scope, { name: "storefront", screen: "shop" });
    assert.deepEqual(shop.bytes, fakeDesignScreenPng("shop", 1280));
    // One render draws every screen with the images they show, the components' included, each read once.
    assert.deepEqual(renderer.renders[0].shots.map(({ screenId }) => screenId), ["shop", "product", "cart"]);
    assert.deepEqual(renderer.renders[0].images, [{ ref: designs.logoImage, mediaType: "image/gif", byteLength: 7 },
      { ref: designs.photoImage, mediaType: "image/png", byteLength: 9 }, { ref: designs.heroImage, mediaType: "image/jpeg", byteLength: 5 }]);
    assert.deepEqual(source.reads.map(({ image }) => image), [designs.logoImage, designs.photoImage, designs.heroImage]);
    // A screen that shows images keeps its image under their versions too; one without images keeps its plain key.
    const base = `design-image:v${DESIGN_RENDER_VERSION}:storefront@1`;
    assert.deepEqual(store.kept.map(({ key }) => key), [
      `${base}#shop~${JSON.stringify([[designs.logoImage, "2"], [designs.photoImage, "1"]])}`,
      `${base}#product~${JSON.stringify([[designs.heroImage, "1"], [designs.logoImage, "2"]])}`,
      `${base}#cart`]);
    // Read back from the cache while the images stay as they were.
    await service.image(scope, { name: "storefront", screen: "product" });
    assert.equal(renderer.renders.length, 1);
    // A Task delivers a new logo: the screens that show it are drawn again; the cart is not.
    source.versionsOf.set(designs.logoImage, "3");
    await service.image(scope, { name: "storefront", screen: "cart" });
    assert.equal(renderer.renders.length, 1, "the cart shows no image, so its kept image stands");
    await service.image(scope, { name: "storefront", screen: "shop" });
    assert.deepEqual(renderer.renders[1].shots.map(({ screenId }) => screenId), ["shop", "product"]);
    // An image the project no longer holds is left out of the render, which draws its placeholder, and its screen is drawn again once.
    source.versionsOf.delete(designs.photoImage);
    source.pictures.delete(designs.photoImage);
    await service.image(scope, { name: "storefront", screen: "shop" });
    assert.deepEqual([renderer.renders[2].shots.map(({ screenId }) => screenId), renderer.renders[2].images.map(({ ref }) => ref)], [["shop"], [designs.logoImage]]);
    await service.image(scope, { name: "storefront", screen: "shop" });
    assert.equal(renderer.renders.length, 3);
    // A design link carries every image the design shows, each read for the link.
    await service.target(scope, { name: "storefront" });
    assert.deepEqual(grants.grants[0].images.map(({ ref }) => ref), [designs.heroImage, designs.logoImage]);
    // An artifact catalog that cannot answer leaves the images out: the screens still draw, with placeholders.
    const failing = new FakeProjectDesignImageSource();
    failing.failVersions = true;
    failing.failReads = true;
    const unread = fixture({ images: failing });
    assert.deepEqual((await unread.service.image(scope, { name: "storefront", screen: "shop" })).bytes, fakeDesignScreenPng("shop", 1280));
    assert.deepEqual(unread.renderer.renders[0].images, []);
    assert.equal(unread.store.kept[0].key, `${base}#shop~${JSON.stringify([[designs.logoImage, null], [designs.photoImage, null]])}`);
    // Without an image source every image draws as its placeholder; a design without images reads no images at all.
    const plain = fixture();
    await plain.service.image(scope, { name: "storefront" });
    assert.deepEqual(plain.renderer.renders[0].images, []);
    const counted = new FakeProjectDesignImageSource();
    await fixture({ images: counted }).service.image(scope, { name: "emberfall" });
    assert.deepEqual([counted.versionReads, counted.reads], [[], []]);
    // At most 24 images are read for one render; the rest draw as placeholders.
    const many = Array.from({ length: 30 }, (_, index) => `input:${index.toString(16).padStart(64, "0")}`);
    states.set("gallery@1", state("gallery", 1, { title: "Gallery", screens: [{ id: "wall", title: "Wall",
      content: many.map((image, index) => ({ type: "Image", props: { id: `p${index}`, alt: `Picture ${index}`, image } })) }] }));
    latest.gallery = 1;
    const wall = new FakeProjectDesignImageSource();
    for (const image of many) wall.pictures.set(image, { content: png, mediaType: "image/png" });
    const gallery = fixture({ images: wall });
    await gallery.service.image(scope, { name: "gallery" });
    assert.deepEqual([wall.reads.length, gallery.renderer.renders[0].images.length], [24, 24]);
  });

  await assertContractCase("ADR-485/UI-175: a template's screen is drawn on its theme at its device's size once per template digest, kept with the project's images, and read back", async () => {
    const { service, renderer, store, reads } = fixture();
    const dashboard = PROJECT_DESIGN_TEMPLATES.find(({ id }) => id === "dashboard");
    const first = await service.templateImage(scope, { template: "dashboard" });
    assert.deepEqual({ ...first, bytes: undefined }, { template: "dashboard", mediaType: "image/png", bytes: undefined,
      screen: { id: "overview", title: "Overview", device: "desktop", width: 1280 } });
    assert.deepEqual(first.bytes, fakeDesignScreenPng("overview", 1280));
    // One shot of the first screen, at its device's height; the page is the template's own document on its theme, read from no design.
    const document = projectDesignTemplateDocument("dashboard");
    assert.equal(renderer.renders.length, 1);
    assert.deepEqual(renderer.renders[0].shots, [{ screenId: "overview", width: 1280, height: 800 }]);
    assert.deepEqual(renderer.renders[0].view, { name: "dashboard", revision: 1, format: "html", tokens: document.tokens, css: document.css,
      screens: document.screens.map(({ id, title, html }) => ({ id, title, html })) });
    assert.deepEqual(reads, []);
    const theme = projectDesignTheme(dashboard.theme);
    assert.deepEqual(store.kept.map(({ projectId, key }) => [projectId, key]),
      [["project-1", `design-template-image:v${DESIGN_RENDER_VERSION}:dashboard@${dashboard.digest}#overview~${JSON.stringify(theme.tokens)}`]]);
    assert.deepEqual((await service.templateImage(scope, { template: "dashboard" })).bytes, first.bytes);
    assert.equal(renderer.renders.length, 1);
    // Another screen by its id; a phone template draws at the phone's size.
    assert.equal((await service.templateImage(scope, { template: "dashboard", screen: "settings" })).screen.id, "settings");
    const phone = await service.templateImage(scope, { template: "auth" });
    assert.deepEqual([phone.screen.device, renderer.renders[2].shots], ["phone", [{ screenId: "welcome", width: 390, height: 844 }]]);
    await rejects(service.templateImage(scope, { template: "brochure" }), "DESIGN_TEMPLATE_UNKNOWN", 404);
    await rejects(service.templateImage(scope, { template: "dashboard", screen: "Settings" }), "DESIGN_SCREEN_UNKNOWN", 404);
    // Without the browser runtime, or when the screen cannot be drawn, the refusal is typed and nothing is kept.
    const failing = fixture();
    failing.renderer.unavailableReason = "DESIGN_RENDER_UNAVAILABLE";
    await rejects(failing.service.templateImage(scope, { template: "shop" }), "DESIGN_RENDER_UNAVAILABLE", 503);
    failing.renderer.unavailableReason = undefined;
    failing.renderer.failScreens.add("catalog");
    await rejects(failing.service.templateImage(scope, { template: "shop" }), "DESIGN_RENDER_FAILED", 503);
    assert.deepEqual(failing.store.kept, []);
  });
}
