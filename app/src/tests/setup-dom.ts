// JSDOM has no native dialog top layer. Browser QA covers real modality/focus containment.
// This shim exposes only the open/close lifecycle for deterministic component tests.
if (typeof HTMLDialogElement.prototype.showModal !== "function") {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
}

// JSDOM has no layout. Code mode's editor (ADR-387) measures text through Range rectangles; these report an empty box,
// as an element that is not laid out does. Browser QA covers real measurement.
if (typeof Range.prototype.getClientRects !== "function") {
  Range.prototype.getClientRects = function () {
    return Object.assign([], { item: () => null }) as unknown as DOMRectList;
  };
  Range.prototype.getBoundingClientRect = function () {
    return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect;
  };
}
