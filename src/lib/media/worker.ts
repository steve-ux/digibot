// Trabajos en segundo plano de los adjuntos. Server-only.
//
//   - Descarga de lo que llega por webhook: al instante (kickMediaJobs) y cada 30 s los
//     reintentos (scheduler), con espera creciente entre intentos.
//   - Retención: MEDIA_RETENTION_DAYS (180 por defecto; 0 = no borrar nunca). Se borra el
//     archivo y el adjunto queda "expired" (el chat muestra "no disponible").

import { isDbConfigured } from "../db";
import { getAttachmentRepo, type AttachmentRepo, type NewAttachment } from "./repo";
import { MAX_DOWNLOAD_ATTEMPTS, mediaPersistenceEnabled, storeAttachment, type MediaDeps } from "./download";
import { removeFile } from "./storage";

const LOG = "[media]";
const DAY = 24 * 60 * 60;

export async function processPendingAttachments(deps: MediaDeps = {}, limit = 10) {
  const repo = deps.repo ?? getAttachmentRepo();
  const claimed = await repo.claimPending(limit, MAX_DOWNLOAD_ATTEMPTS);
  let stored = 0;
  for (const ctx of claimed) {
    try {
      await storeAttachment(ctx, { ...deps, repo });
      stored += 1;
    } catch {
      // storeAttachment ya dejó el error y si se reintenta
    }
  }
  return { claimed: claimed.length, stored };
}

export function retentionDays() {
  const raw = process.env.MEDIA_RETENTION_DAYS;
  if (raw === undefined || raw.trim() === "") return 180;
  const days = Number(raw);
  return Number.isFinite(days) && days >= 0 ? days : 180;
}

export async function purgeExpiredAttachments(
  deps: { repo?: AttachmentRepo; remove?: (key: string) => Promise<void> } = {},
  now = Math.floor(Date.now() / 1000),
  days = retentionDays()
) {
  if (days === 0) return 0;
  const repo = deps.repo ?? getAttachmentRepo();
  const remove = deps.remove ?? removeFile;
  let purged = 0;
  // De a tandas para no trabar el proceso si hay muchos
  for (let round = 0; round < 20; round++) {
    const batch = await repo.listStoredBefore(now - days * DAY, 200);
    if (batch.length === 0) break;
    for (const item of batch) {
      try {
        await remove(item.storageKey);
        await repo.markExpired(item.id);
        purged += 1;
      } catch (err) {
        console.warn(`${LOG} No se pudo borrar el adjunto ${item.id}:`, (err as Error).message);
        return purged;
      }
    }
  }
  if (purged > 0) console.info(`${LOG} Retención: ${purged} adjuntos de más de ${days} días borrados.`);
  return purged;
}

const state = globalThis as typeof globalThis & { __mediaWorker?: { running: boolean; again: boolean } };

// Después de anotar adjuntos nuevos: se bajan ya, sin esperar al próximo tick.
export function kickMediaJobs() {
  if (!mediaPersistenceEnabled()) return;
  const s = (state.__mediaWorker ??= { running: false, again: false });
  if (s.running) {
    s.again = true;
    return;
  }
  s.running = true;
  void (async () => {
    try {
      do {
        s.again = false;
        await processPendingAttachments();
      } while (s.again);
    } catch (err) {
      console.error(`${LOG} Error bajando adjuntos:`, (err as Error).message);
    } finally {
      s.running = false;
    }
  })();
}

// Anota los adjuntos de un mensaje recién guardado y dispara la descarga. No corta el
// webhook si falla: el mensaje ya quedó guardado (y un reintento de Meta no lo volvería a
// procesar porque el id ya existe), así que solo se loguea.
export async function queueAttachments(messageId: number, items: NewAttachment[], repo?: AttachmentRepo) {
  if (items.length === 0) return;
  if (!repo && !isDbConfigured()) return;
  try {
    await (repo ?? getAttachmentRepo()).add(messageId, items);
  } catch (err) {
    console.error(`${LOG} No se pudieron anotar los adjuntos del mensaje ${messageId}:`, (err as Error).message);
    return;
  }
  kickMediaJobs();
}
