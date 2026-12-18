// Archivos adjuntos en el disco del servidor. Server-only.
//
// MEDIA_STORAGE_DIR (por defecto ./storage/media dentro del proyecto; en Docker /app/storage/media,
// montado como volumen para que sobreviva a cada deploy). Las claves son rutas relativas
// "2026/12/<uuid>.jpg": nunca se arma una ruta con datos que vengan de afuera.

import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export class MediaTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`El archivo supera el máximo de ${Math.round(maxBytes / 1024 / 1024)} MB.`);
  }
}

export function mediaRoot() {
  return path.resolve(process.env.MEDIA_STORAGE_DIR || path.join(process.cwd(), "storage", "media"));
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/3gpp": ".3gp",
  "video/quicktime": ".mov",
  "video/webm": ".webm",
  "video/ogg": ".ogv",
  "video/x-msvideo": ".avi",
  "audio/aac": ".aac",
  "audio/amr": ".amr",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg",
  "audio/wav": ".wav",
  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "text/plain": ".txt",
};

export function newStorageKey(mimeType: string | null, now = new Date()) {
  const ext = (mimeType && EXTENSIONS[mimeType]) || ".bin";
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${now.getUTCFullYear()}/${month}/${randomUUID()}${ext}`;
}

const KEY_PATTERN = /^\d{4}\/\d{2}\/[0-9a-f-]{36}\.[a-z0-9]{2,5}$/;

export function resolveKey(key: string) {
  if (!KEY_PATTERN.test(key)) throw new Error("Clave de archivo inválida.");
  return path.join(mediaRoot(), ...key.split("/"));
}

export async function saveBuffer(key: string, data: Uint8Array) {
  const file = resolveKey(key);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
}

// Guarda un stream cortándolo si pasa de maxBytes. Escribe en un .part y lo renombra al
// terminar, así nunca queda servido un archivo a medias.
export async function saveStream(key: string, body: ReadableStream<Uint8Array> | Readable, maxBytes: number) {
  const file = resolveKey(key);
  await mkdir(path.dirname(file), { recursive: true });
  const partial = `${file}.part`;
  let written = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _enc, done) {
      written += chunk.length;
      if (written > maxBytes) return done(new MediaTooLargeError(maxBytes));
      done(null, chunk);
    },
  });
  const source = body instanceof Readable ? body : Readable.fromWeb(body as import("node:stream/web").ReadableStream);
  try {
    await pipeline(source, limit, createWriteStream(partial));
    await rename(partial, file);
  } catch (err) {
    await unlink(partial).catch(() => {});
    throw err;
  }
  return written;
}

export async function fileSize(key: string) {
  try {
    return (await stat(resolveKey(key))).size;
  } catch {
    return null;
  }
}

export async function readFileBytes(key: string): Promise<Uint8Array> {
  return readFile(resolveKey(key));
}

export function readStream(key: string, range?: { start: number; end: number }) {
  return createReadStream(resolveKey(key), range);
}

export async function removeFile(key: string) {
  await unlink(resolveKey(key)).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
}
