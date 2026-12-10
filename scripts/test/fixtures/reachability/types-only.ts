// Exposes only compile-time declarations so the reachability fixture can distinguish erased edges from runtime code.
import type { IslandShape } from "./island.js";

export interface NestedShape extends IslandShape {
  readonly label: string;
}

export type ShapeLabel = NestedShape["label"];
