/**
 * ADR-366: deterministic design rendering fixtures. A renderer that "draws" a tiny PNG naming each
 * screen and width, a design view listener that grants URLs without a socket, and an image cache in
 * memory, so services, routes and tools are tested without a browser, a port or the filesystem. ADR-389 stage B: renders and grants
 * record the images they were given, and a scripted image source stands in for the project's artifacts.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A small PNG-signed image whose bytes name the screen and width, so tests can tell images apart. */
export function fakeDesignScreenPng(screenId, width) {
  return new Uint8Array([...PNG_SIGNATURE, ...new TextEncoder().encode(`${screenId}@${width}`)]);
}

/**
 * ADR-498: a fake element map for a screen or page: one heading and one button whose words name the screen, inside the picture's width.
 */
export function fakePointableElements(screenId, width) {
  return [
    { path: "main > h1", tag: "h1", text: `Welcome to ${screenId}`, box: { x: 24, y: 24, width: Math.max(4, width - 48), height: 40 } },
    { path: "main > button", tag: "button", text: "Sign up", label: `Sign up on ${screenId}`, box: { x: 24, y: 88, width: 120, height: 44 } },
  ];
}

/**
 * Records every render; `unavailableReason`, `failRenders`, `failScreens` and `hold` script outcomes. ADR-498: `elements` and `snapshot`
 * record their calls too; `failElements` and `failSnapshots` script a failed map or page, and `pagePath` the page a snapshot lands on.
 */
export class FakeDesignScreenRenderer {
  renders = [];
  elementRuns = [];
  snapshots = [];
  failElements = false;
  failSnapshots = false;
  pagePath = undefined;
  /** A reason such as "DESIGN_RENDER_UNAVAILABLE" makes rendering unavailable. */
  unavailableReason = undefined;
  /** An error code the next renders throw, such as "DESIGN_RENDER_TIMED_OUT". */
  failRenders = undefined;
  /** Screens left out of a render, as a failed capture leaves them. */
  failScreens = new Set();
  /** A promise each render waits for before drawing, to hold renders in flight. */
  hold = undefined;

  /** Why screens cannot be drawn, or undefined. */
  async unavailable() {
    return this.unavailableReason;
  }

  /** Draws each shot's fake PNG, leaving out the scripted failures. */
  async render({ view, shots, timeoutMs, maxBytes, images }) {
    this.renders.push({ name: view.name, revision: view.revision, shots: shots.map((shot) => ({ ...shot })), timeoutMs, maxBytes,
      view: JSON.parse(JSON.stringify(view)), images: imageRecords(images) });
    if (this.hold !== undefined) await this.hold;
    if (this.failRenders !== undefined) throw new Error(this.failRenders);
    return new Map(shots.filter(({ screenId }) => !this.failScreens.has(screenId))
      .map(({ screenId, width }) => [screenId, fakeDesignScreenPng(screenId, width)]));
  }

  /** ADR-498: maps each shot with the fake elements, leaving out the scripted failures. */
  async elements({ view, shots, timeoutMs, images }) {
    this.elementRuns.push({ name: view.name, revision: view.revision, shots: shots.map((shot) => ({ ...shot })), timeoutMs, images: imageRecords(images) });
    if (this.hold !== undefined) await this.hold;
    if (this.failRenders !== undefined) throw new Error(this.failRenders);
    if (this.failElements) return new Map();
    return new Map(shots.filter(({ screenId }) => !this.failScreens.has(screenId))
      .map(({ screenId, width, height }) => [screenId, { width, height: height ?? 800, elements: fakePointableElements(screenId, width) }]));
  }

  /** ADR-498: draws the page at its URL's path, or `pagePath`, with the fake elements; undefined when scripted to fail. */
  async snapshot({ url, width, height, timeoutMs, maxBytes }) {
    this.snapshots.push({ url, width, height, timeoutMs, maxBytes });
    if (this.hold !== undefined) await this.hold;
    if (this.failRenders !== undefined) throw new Error(this.failRenders);
    if (this.failSnapshots) return undefined;
    const path = this.pagePath ?? new URL(url).pathname;
    return { path, width, height, png: fakeDesignScreenPng("page", width), elements: fakePointableElements("page", width) };
  }
}

/** Grants design view URLs on a fixed loopback origin; `failGrants` makes the page unavailable. */
export class FakeDesignViewGrants {
  grants = [];
  failGrants = false;
  #next = 1;
  #now;
  #origin;

  /** Fix the clock and origin the URLs report. */
  constructor({ now = () => 1_000_000, origin = "http://127.0.0.1:43210" } = {}) {
    this.#now = now;
    this.#origin = origin;
  }

  /** A URL for the revision that records whether it was revoked. */
  async grant({ view, ttlMs, images }) {
    if (this.failGrants) throw new Error("DESIGN_RENDER_PAGE_UNAVAILABLE");
    const token = `design-view-${String(this.#next++).padStart(4, "0")}`;
    const record = { token, name: view.name, revision: view.revision, ttlMs, view: JSON.parse(JSON.stringify(view)), images: imageRecords(images), revoked: false };
    this.grants.push(record);
    return { url: `${this.#origin}/d/${token}/`, expiresAtMs: this.#now() + ttlMs, revoke: () => { record.revoked = true; } };
  }
}

/** Keeps design screen images in memory per project and key; `failKeeps` and `failReads` script storage failures. */
export class FakeProjectDesignImageStore {
  images = new Map();
  kept = [];
  failKeeps = false;
  failReads = false;

  /** The image kept under the key, or undefined. */
  async read(projectId, key) {
    if (this.failReads) throw new Error("DESIGN_IMAGE_STORE_UNAVAILABLE");
    const bytes = this.images.get(`${projectId}\n${key}`);
    return bytes === undefined ? undefined : new Uint8Array(bytes);
  }

  /** Keeps a PNG-signed image once under its key, as the file store does. */
  async keep(projectId, key, bytes) {
    if (this.failKeeps) throw new Error("DESIGN_IMAGE_STORE_UNAVAILABLE");
    if (bytes.length <= PNG_SIGNATURE.length || PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) throw new Error("DESIGN_IMAGE_INVALID");
    if (this.images.has(`${projectId}\n${key}`)) return;
    this.images.set(`${projectId}\n${key}`, new Uint8Array(bytes));
    this.kept.push({ projectId, key });
  }

  /** Removes every image of the project. */
  async deleteProject(projectId) {
    for (const key of this.images.keys()) if (key.startsWith(`${projectId}\n`)) this.images.delete(key);
  }
}

/**
 * ADR-389 stage B: the images a project holds, by design image reference, as the artifact catalog reads them. `pictures` maps a
 * reference to its bytes and type and `versionsOf` to its version; `failVersions` and `failReads` script an unavailable catalog.
 */
export class FakeProjectDesignImageSource {
  pictures = new Map();
  versionsOf = new Map();
  reads = [];
  versionReads = [];
  failVersions = false;
  failReads = false;

  /** Each held image's version; an image the project does not hold is left out. */
  async versions(scope, images) {
    this.versionReads.push({ projectId: scope.projectId, images: [...images] });
    if (this.failVersions) throw new Error("ARTIFACT_CATALOG_UNAVAILABLE");
    return new Map(images.filter((image) => this.versionsOf.has(image)).map((image) => [image, this.versionsOf.get(image)]));
  }

  /** One held image's bytes and type, or undefined. */
  async read(scope, image) {
    this.reads.push({ projectId: scope.projectId, image });
    if (this.failReads) throw new Error("ARTIFACT_MEDIA_UNAVAILABLE");
    const picture = this.pictures.get(image);
    return picture === undefined ? undefined : { content: new Uint8Array(picture.content), mediaType: picture.mediaType };
  }
}

/** The images a render or grant was given, as references with their types and sizes. */
function imageRecords(images) {
  return images === undefined ? [] : [...images].map(([ref, { content, mediaType }]) => ({ ref, mediaType, byteLength: content.byteLength }));
}
