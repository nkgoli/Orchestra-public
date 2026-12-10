// Seeds a graph whose only dependency is a type import, allowing the checker to exercise type-only reachability.
import type { IslandShape } from "./island.js";

export const entry: IslandShape = { retainedAtRuntime: false };
