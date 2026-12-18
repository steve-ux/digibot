// Suma los adjuntos a los mensajes que se mandan al panel. Server-only.

import { createHmac, timingSafeEqual } from "node:crypto";
import { accountApi } from "../crm/permissions";
import type { InboxMessage } from "../wa-inbox/types";
import { getAttachmentRepo, type AttachmentRecord, type AttachmentRepo } from "./repo";
import type { InboxAttachment } from "./types";

export function toInboxAttachment(accountId: number, record: AttachmentRecord): InboxAttachment {
  return {
    id: record.id,
    kind: record.kind,
    mimeType: record.mimeType,
    fileName: record.fileName,
    size: record.size,
    status: record.status,
    url: accountApi(accountId, `adjuntos/${record.id}`),
    ...(record.voice ? { voice: true } : {}),
  };
}

export async function withAttachments<T extends InboxMessage>(
  accountId: number,
  messages: T[],
  repo: AttachmentRepo = getAttachmentRepo()
): Promise<T[]> {
  const ids = messages.filter((m) => m.id > 0).map((m) => m.id);
  if (ids.length === 0) return messages;
  const byMessage = await repo.listByMessages(ids);
  if (byMessage.size === 0) return messages;
  return messages.map((m) => {
    const records = byMessage.get(m.id);
    return records ? { ...m, attachments: records.map((r) => toInboxAttachment(accountId, r)) } : m;
  });
}

// --- Links públicos y temporales (Messenger e Instagram bajan de acá lo que manda el equipo) ---
//
// /media/<id>.<vence>.<firma>: la firma es un HMAC con ADMIN_SESSION_SECRET, así que no se
// puede adivinar ni alargar. Vence a la hora (Meta lo baja en el momento del envío).

const LINK_TTL_SECONDS = 60 * 60;

function linkSecret() {
  const secret = process.env.ADMIN_SESSION_SECRET;
  if (!secret) throw new Error("Falta ADMIN_SESSION_SECRET para firmar los links de adjuntos.");
  return createHmac("sha256", secret).update("digibot-media-link").digest();
}

const sign = (payload: string) => createHmac("sha256", linkSecret()).update(payload).digest("base64url");

export function signedMediaPath(attachmentId: number, now = Math.floor(Date.now() / 1000)) {
  const payload = `${attachmentId}.${now + LINK_TTL_SECONDS}`;
  return `/media/${payload}.${sign(payload)}`;
}

// Devuelve el id del adjunto si el token es válido y no venció.
export function verifyMediaToken(token: string, now = Math.floor(Date.now() / 1000)): number | null {
  const match = /^(\d+)\.(\d+)\.([A-Za-z0-9_-]+)$/.exec(token);
  if (!match) return null;
  const [, id, expires, signature] = match;
  if (Number(expires) < now) return null;
  const expected = Buffer.from(sign(`${id}.${expires}`));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;
  return Number(id);
}
