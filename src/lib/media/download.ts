// Descarga de adjuntos recibidos y su guardado en disco. Server-only.
//
//   WhatsApp  GET /{media-id} (token de la conexión) -> url válida 5 min -> GET url con el mismo token.
//             El id dura 7 días desde el webhook.
//   Messenger / Instagram: el link del webhook (CDN de Meta, temporal), sin token.
//
// El worker los baja apenas llegan (worker.ts). Si alguien abre el chat antes, la ruta del
// panel llama a ensureStored() y lo baja en el momento (sin duplicar descargas en curso).

import { getConnectionByPhoneNumberId, type WhatsAppConnection } from "../whatsapp-connections";
import { graphRequest, MetaApiError } from "../meta-whatsapp";
import { getAttachmentRepo, type AttachmentContext, type AttachmentRepo } from "./repo";
import { MediaTooLargeError, newStorageKey, saveStream } from "./storage";
import { isMetaCdnUrl } from "./ingest";
import { normalizeMime } from "./types";

const LOG = "[media]";
const DOWNLOAD_TIMEOUT_MS = 120_000;
export const MAX_DOWNLOAD_ATTEMPTS = 6;

export function maxDownloadBytes() {
  const mb = Number(process.env.MEDIA_MAX_DOWNLOAD_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : 100) * 1024 * 1024;
}

// La base es compartida entre el server y el `next dev` local: solo el server guarda
// archivos y cambia el estado de los adjuntos (si no, la base apuntaría a un archivo que
// existe solo en una compu). Mismo criterio que las tareas en segundo plano.
export function mediaPersistenceEnabled() {
  const flag = process.env.WA_BACKGROUND_JOBS?.toLowerCase();
  if (flag === "on" || flag === "off") return flag === "on";
  return process.env.NODE_ENV === "production";
}

export class MediaUnavailableError extends Error {
  // final = no tiene sentido reintentar (venció, no existe, es muy grande)
  constructor(message: string, public readonly final: boolean) {
    super(message);
  }
}

export interface MediaDeps {
  repo?: AttachmentRepo;
  fetch?: typeof fetch;
  waConnection?: (phoneNumberId: string) => Promise<Pick<WhatsAppConnection, "accessToken" | "apiVersion"> & { id?: number } | null>;
  // Guarda la URL temporal de WhatsApp (GET /{media-id}); los tests la reemplazan.
  waMediaUrl?: (
    connection: Pick<WhatsAppConnection, "accessToken" | "apiVersion"> & { id?: number },
    mediaId: string
  ) => Promise<{ url?: string; mime_type?: string; file_size?: string | number }>;
}

export interface OpenedSource {
  body: ReadableStream<Uint8Array>;
  mimeType: string | null;
  size: number | null;
}

async function openWhatsAppMedia(ctx: AttachmentContext, deps: MediaDeps): Promise<OpenedSource> {
  const connection = await (deps.waConnection ?? getConnectionByPhoneNumberId)(ctx.businessId);
  if (!connection) throw new MediaUnavailableError("El número de WhatsApp ya no está conectado.", false);
  let info: { url?: string; mime_type?: string; file_size?: string | number };
  try {
    info = await (deps.waMediaUrl ?? ((c, id) => graphRequest(c, `/${id}`)))(connection, ctx.sourceRef ?? "");
  } catch (err) {
    // 100 / 404: el id venció (7 días) o no existe
    if (err instanceof MetaApiError && (err.code === 100 || err.httpStatus === 404)) {
      throw new MediaUnavailableError("WhatsApp ya no tiene este archivo (vence a los 7 días).", true);
    }
    throw err;
  }
  if (!info.url) throw new MediaUnavailableError("WhatsApp no devolvió el link del archivo.", false);
  const res = await (deps.fetch ?? fetch)(info.url, {
    headers: { Authorization: `Bearer ${connection.accessToken}` },
    cache: "no-store",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok || !res.body) {
    throw new MediaUnavailableError(`WhatsApp respondió ${res.status} al bajar el archivo.`, res.status === 404);
  }
  const size = Number(info.file_size ?? res.headers.get("content-length"));
  return {
    body: res.body,
    mimeType: info.mime_type?.split(";")[0].trim() || res.headers.get("content-type"),
    size: Number.isFinite(size) && size > 0 ? size : null,
  };
}

async function openUrlMedia(ctx: AttachmentContext, deps: MediaDeps): Promise<OpenedSource> {
  const url = ctx.sourceRef ?? "";
  if (!isMetaCdnUrl(url)) throw new MediaUnavailableError("Link de adjunto no permitido.", true);
  const res = await (deps.fetch ?? fetch)(url, { cache: "no-store", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok || !res.body) {
    // 403/404/410: el link de Meta venció
    throw new MediaUnavailableError(`Meta respondió ${res.status} al bajar el archivo.`, [403, 404, 410].includes(res.status));
  }
  const size = Number(res.headers.get("content-length"));
  return {
    body: res.body,
    mimeType: res.headers.get("content-type"),
    size: Number.isFinite(size) && size > 0 ? size : null,
  };
}

// Abre el archivo en su origen (Meta). Lo usa el guardado y, en `next dev`, la vista directa.
export async function openSource(ctx: AttachmentContext, deps: MediaDeps = {}): Promise<OpenedSource> {
  if (ctx.source === "wa_media") return openWhatsAppMedia(ctx, deps);
  if (ctx.source === "url") return openUrlMedia(ctx, deps);
  throw new MediaUnavailableError("El archivo enviado ya no está en el servidor.", true);
}

// Baja el archivo, lo guarda y marca el adjunto como guardado.
export async function storeAttachment(ctx: AttachmentContext, deps: MediaDeps = {}): Promise<AttachmentContext> {
  const repo = deps.repo ?? getAttachmentRepo();
  try {
    const source = await openSource(ctx, deps);
    const max = maxDownloadBytes();
    if (source.size !== null && source.size > max) {
      await source.body.cancel().catch(() => {});
      throw new MediaTooLargeError(max);
    }
    const mimeType = normalizeMime(source.mimeType ?? ctx.mimeType, ctx.fileName);
    const storageKey = newStorageKey(mimeType);
    const size = await saveStream(storageKey, source.body, max);
    await repo.markStored(ctx.id, { storageKey, mimeType, size });
    return { ...ctx, status: "stored", storageKey, mimeType, size };
  } catch (err) {
    const final =
      err instanceof MediaTooLargeError ||
      (err instanceof MediaUnavailableError && err.final) ||
      ctx.attempts >= MAX_DOWNLOAD_ATTEMPTS;
    const message = (err as Error).message || "Error desconocido";
    await repo.markFailed(ctx.id, message, final).catch(() => {});
    console.warn(`${LOG} No se pudo guardar el adjunto ${ctx.id} (${ctx.source}):`, message);
    throw err instanceof MediaUnavailableError ? err : new MediaUnavailableError(message, final);
  }
}

// Una sola descarga por adjunto a la vez (el worker y la vista del chat pueden coincidir).
const inFlight = new Map<number, Promise<AttachmentContext>>();

export function ensureStored(ctx: AttachmentContext, deps: MediaDeps = {}) {
  if (ctx.status === "stored") return Promise.resolve(ctx);
  const running = inFlight.get(ctx.id);
  if (running) return running;
  const task = storeAttachment(ctx, deps).finally(() => inFlight.delete(ctx.id));
  inFlight.set(ctx.id, task);
  return task;
}
