// Photos are stored as data URLs inside coach_data / coaches, so every upload
// is shrunk before it reaches state. The largest place a photo is shown is
// ~110px, so 512px stays sharp on 3x screens.
export const PHOTO_MAX_SIDE = 512;
export const PHOTO_QUALITY = 0.82;
export const PHOTO_ERROR_MESSAGE = "No pudimos usar esa imagen. Probá con otra (JPG o PNG).";

export function fitWithin(width, height, maxSide = PHOTO_MAX_SIDE) {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image decode failed"));
    img.src = src;
  });
}

// Returns a JPEG data URL. <img> applies the EXIF rotation of phone photos.
export async function resizePhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    if (!img.naturalWidth || !img.naturalHeight) throw new Error("empty image");
    const { width, height } = fitWithin(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; // JPEG has no transparency
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL("image/jpeg", PHOTO_QUALITY);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// onChange handler for the photo <input type="file">.
export async function handlePhotoFile(event, apply) {
  const file = event.target.files[0];
  if (!file) return;
  let photo;
  try {
    photo = await resizePhoto(file);
  } catch {
    alert(PHOTO_ERROR_MESSAGE);
    return;
  }
  apply(photo);
}
