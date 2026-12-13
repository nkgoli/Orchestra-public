/** Synthetic submitted assets and decisions for durable review tests. No render engines or user files required. */
export class FakeArtifactReviewFactory {
  /** An editable project-scope candidate with a reference to one sealed Task submission. */
  source(overrides = {}) {
    return { workItemId: "task:scout", submissionId: "submission:scout", outputRevision: "a".repeat(64),
      path: "three-d/scout/model.glb", ...overrides };
  }

  /** The receiving service assigns SHA-256, asset ID and revision number. */
  register(overrides = {}) {
    return { action: "register", expectedVersion: 0, clientRef: "save-scout", source: this.source(),
      name: "Scout", category: "character", ...overrides };
  }

  /** A local audio or image draft delivered with its editable recipe. */
  media(path, overrides = {}) {
    return this.source({ outputRevision: "c".repeat(64), submissionId: "submission:media", path, ...overrides });
  }

  /** A surface annotation with intentionally fractional camera coordinates and playback time. */
  point(overrides = {}) {
    return { objectId: "visor", position: [.023, -.345, 1], camera: [0, 1.89, 2], target: [0, 1, 0],
      clip: "walk", time: .137, view: "game", light: "Sunset", material: "glass", ...overrides };
  }
}
