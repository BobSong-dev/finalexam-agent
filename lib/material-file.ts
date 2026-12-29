export const imageExtensions = new Set(["jpg", "jpeg", "png", "webp"]);
const documentExtensions = new Set(["pdf", "ppt", "pptx", "doc", "docx"]);
const supportedExtensions = new Set([...imageExtensions, ...documentExtensions]);

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: "application/pdf",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

export function getExtension(filename: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(filename.trim());
  return match?.[1]?.toLowerCase() ?? "";
}

export function inferMimeType(filename: string, claimedMimeType?: string): string {
  const extension = getExtension(filename);
  return MIME_BY_EXTENSION[extension] ?? claimedMimeType?.trim() ?? "application/octet-stream";
}

export function isSupportedFile(filename: string): boolean {
  return supportedExtensions.has(getExtension(filename));
}

export function fileLabel(name: string, mimeType?: string) {
  const extension = getExtension(name);
  if (supportedExtensions.has(extension))
    return extension === "jpeg" ? "JPG" : extension.toUpperCase();
  return (
    Object.entries(MIME_BY_EXTENSION)
      .find(([, type]) => type === mimeType)?.[0]
      .toUpperCase() ?? "FILE"
  );
}

export function isImageMaterial(material: { name: string; mimeType?: string }) {
  return (
    imageExtensions.has(getExtension(material.name)) ||
    (typeof material.mimeType === "string" && material.mimeType.startsWith("image/"))
  );
}
