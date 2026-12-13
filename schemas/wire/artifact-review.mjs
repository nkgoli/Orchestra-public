/** Stable category keys used to organize project assets independently of the selected creation provider. */
export const REVIEW_CATEGORIES = Object.freeze(["character", "environment", "vehicle", "prop", "animation", "illustration", "sprite", "sound", "music", "voice", "video", "studio", "other"]);

export { STUDIO_RECIPE_BYTES, isStudioRecipePath, parseStudioRecipe, studioFiles, studioRecipeForFile } from "./studio-recipe.mjs";
