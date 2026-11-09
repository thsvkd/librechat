/** Decode/resize in the browser so attachments fit the existing JSON transport. */
export async function prepareImage(file: File, maxBytes: number): Promise<string> {
  if (
    !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type) ||
    file.size > 20 * 1024 * 1024
  ) {
    throw new Error('invalid_image');
  }
  const read = (blob: Blob) =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () =>
        typeof reader.result === 'string'
          ? resolve(reader.result)
          : reject(new Error('invalid_image'));
      reader.onerror = () => reject(new Error('invalid_image'));
      reader.readAsDataURL(blob);
    });
  if (file.size <= maxBytes) {
    return read(file);
  }
  const objectURL = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const node = new Image();
      node.onload = () => resolve(node);
      node.onerror = () => reject(new Error('invalid_image'));
      node.src = objectURL;
    });
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('invalid_image');
    }
    let scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
    for (let attempt = 0; attempt < 8; attempt++) {
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, 'image/jpeg', 0.8),
      );
      if (blob && blob.size <= maxBytes) {
        return read(blob);
      }
      scale *= 0.7;
    }
    throw new Error('invalid_image');
  } finally {
    URL.revokeObjectURL(objectURL);
  }
}
