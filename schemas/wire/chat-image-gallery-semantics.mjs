/** ADR-351/UI-174: relationship checks follow a generated shape check at each boundary. */
export function validateChatImageGallery(value) {
  if (value.totalCount !== value.images.length ||
      new Set(value.images.map(image => image.imageId)).size !== value.images.length ||
      value.images.some((image, index) => image.position !== index + 1)) {
    throw new Error('CHAT_IMAGE_GALLERY_INVALID');
  }
}
