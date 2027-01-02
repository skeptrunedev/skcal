// Downscale + re-encode an image client-side before upload, so large phone
// photos stay well under the server's size cap (and cost fewer vision tokens).
// Prefer createImageBitmap's built-in resize (off the main thread), falling
// back to decoding an <img> and drawing it to a canvas when unsupported.
const MAX_EDGE = 1600; // px on the long edge — plenty for food recognition
const QUALITY = 0.85;

function targetSize(width: number, height: number) {
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function loadImage(file: File): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

async function encodeToJpeg(
  source: CanvasImageSource,
  width: number,
  height: number,
  file: File,
): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return file;
  ctx.drawImage(source, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), "image/jpeg", QUALITY),
  );
  return blob ?? file;
}

export async function compressImage(file: File): Promise<Blob> {
  if (!file.type.startsWith("image/")) return file;

  const img = await loadImage(file);
  if (!img || !img.naturalWidth || !img.naturalHeight)
    return file; // undecodable (e.g. HEIC) — let the server handle/reject it
  const { width, height } = targetSize(img.naturalWidth, img.naturalHeight);

  // Decode + downscale off the main thread in one step when supported.
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, {
        imageOrientation: "from-image",
        resizeWidth: width,
        resizeHeight: height,
        resizeQuality: "high",
      });
      try {
        return await encodeToJpeg(bitmap, width, height, file);
      } finally {
        bitmap.close();
      }
    } catch {
      /* resize options unsupported — fall through to the <img> path */
    }
  }

  return encodeToJpeg(img, width, height, file);
}
