/**
 * Deterministic stand-ins for OpenRouter's image side (P10IMAGEGEN-01): a model catalog that says which models draw images, and an
 * image client that returns a fixed picture. Neither touches the network; each records what it was asked.
 */

/** A one-pixel PNG: the smallest picture the service accepts as an image. */
export const FAKE_GENERATED_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

/** Implements ProviderModelBrowserPort over a scripted catalog. */
export class FakeProviderModelBrowser {
  /** Each browse query and each image-capability question, in order. */
  queries = [];
  imageChecks = [];
  #models;
  #imageModels;

  /** Hold the models to list and the ids that draw images. */
  constructor({ models = [], imageModels = [] } = {}) {
    this.#models = structuredClone(models);
    this.#imageModels = new Set(imageModels);
  }

  /** Return every scripted model whose id or label holds the query, as one page. */
  async browse(query) {
    this.queries.push(structuredClone(query));
    const text = query.query.toLowerCase();
    const models = this.#models.filter(({ id, label }) => text === "" || id.toLowerCase().includes(text) || label.toLowerCase().includes(text));
    return { models: structuredClone(models), totalCount: models.length };
  }

  /** Whether the scripted catalog says the model draws images. */
  async supportsImageOutput(modelId) {
    this.imageChecks.push(modelId);
    return this.#imageModels.has(modelId);
  }
}

/** Implements the image client's generate(): records the request and returns the scripted picture, or fails with the armed code. */
export class FakeOpenRouterImages {
  /** Each request, without its credential reference. */
  requests = [];
  #image;
  #failure;

  /** Hold the picture to return; PNG unless other bytes and their type are given. */
  constructor({ bytes = FAKE_GENERATED_PNG, mediaType = "image/png", extension = ".png" } = {}) {
    this.#image = { bytes: Buffer.from(bytes), mediaType, extension };
  }

  /** Make the next request fail with this code, as the provider adapter reports one. */
  failNext(code) { this.#failure = code; }

  /** Record the model, prompt, ratio and authority, then return a copy of the picture. */
  async generate({ modelId, prompt, aspectRatio, authority }) {
    this.requests.push({ modelId, prompt, ...(aspectRatio === undefined ? {} : { aspectRatio }), authority: structuredClone(authority) });
    if (this.#failure !== undefined) {
      const code = this.#failure;
      this.#failure = undefined;
      throw new Error(code);
    }
    return { bytes: Buffer.from(this.#image.bytes), mediaType: this.#image.mediaType, extension: this.#image.extension };
  }
}
