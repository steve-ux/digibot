// De los webhooks a la tabla de adjuntos. Server-only.
//
// Acá solo se anota qué hay que bajar: la descarga la hace el worker (worker.ts) para que el
// webhook responda rápido. Es idempotente: (mensaje, posición) es único.

import type { NewAttachment } from "./repo";
import type { AttachmentKind } from "./types";

interface WaMediaObject {
  id?: string;
  mime_type?: string;
  filename?: string;
  voice?: boolean;
}

const WA_MEDIA_TYPES: AttachmentKind[] = ["image", "audio", "video", "document", "sticker"];

// Mensaje entrante (o eco) de la Cloud API: { type: "image", image: { id, mime_type, … } }.
export function waAttachmentsOf(message: { type?: string } & Record<string, unknown>): NewAttachment[] {
  const kind = message.type as AttachmentKind;
  if (!WA_MEDIA_TYPES.includes(kind)) return [];
  const media = message[kind] as WaMediaObject | undefined;
  if (!media?.id) return [];
  return [
    {
      position: 0,
      kind,
      mimeType: media.mime_type?.split(";")[0].trim() || null,
      fileName: media.filename ?? null,
      size: null,
      source: "wa_media",
      sourceRef: media.id,
      voice: kind === "audio" && Boolean(media.voice),
    },
  ];
}

interface SocialAttachmentLike {
  type?: string;
  payload?: { url?: string; title?: string } | null;
}

const SOCIAL_KINDS: Record<string, AttachmentKind> = {
  image: "image",
  video: "video",
  audio: "audio",
  file: "document",
  sticker: "sticker",
};

// Messenger / Instagram: attachments[] con { type, payload: { url } }. Las publicaciones
// compartidas, reels, menciones, etc. no se bajan (son contenido de otra cuenta).
export function socialAttachmentsOf(attachments: SocialAttachmentLike[] | undefined): NewAttachment[] {
  const result: NewAttachment[] = [];
  (attachments ?? []).forEach((attachment, index) => {
    const kind = SOCIAL_KINDS[attachment.type ?? ""];
    const url = attachment.payload?.url;
    if (!kind || !url || !isMetaCdnUrl(url)) return;
    result.push({
      position: index,
      kind,
      mimeType: null,
      fileName: kind === "document" ? fileNameFromUrl(url) : null,
      size: null,
      source: "url",
      sourceRef: url,
    });
  });
  return result;
}

// Solo se descargan links de Meta (los webhooks vienen firmados, pero igual: nada de
// pedirle al servidor que vaya a cualquier dirección).
const META_HOSTS = [".fbcdn.net", ".fbsbx.com", ".cdninstagram.com", ".facebook.com", ".instagram.com"];

export function isMetaCdnUrl(raw: string) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return META_HOSTS.some((suffix) => host.endsWith(suffix) || host === suffix.slice(1));
  } catch {
    return false;
  }
}

function fileNameFromUrl(raw: string) {
  try {
    const last = decodeURIComponent(new URL(raw).pathname.split("/").pop() ?? "");
    return last && /\.[a-z0-9]{2,5}$/i.test(last) ? last.slice(0, 200) : null;
  } catch {
    return null;
  }
}
