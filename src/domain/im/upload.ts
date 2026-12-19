export type UploadKind = "image" | "file";

export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const IMAGE_ACCEPT = ".jpg,.jpeg,.png,.apng,.gif,.webp,.bmp,.tiff";

export function isSupportedImage(file: Pick<File, "name"> & { type?: string }): boolean {
  return /\.(?:jpe?g|png|apng|gif|webp|bmp|tiff)$/i.test(file.name) ||
    /^(?:image\/(?:jpeg|png|apng|gif|webp|bmp|tiff))$/i.test(file.type ?? "");
}
