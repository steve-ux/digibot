// Adjuntos de la bandeja: tipos y reglas por canal. No importa nada de servidor
// (lo usan también el composer y las burbujas del chat).
//
// Límites de Meta (documentación oficial, dic 2026):
//   WhatsApp  imagen jpeg/png 5 MB · video mp4/3gp 16 MB · audio aac/amr/mp3/m4a/ogg 16 MB ·
//             documento pdf/office/txt 100 MB
//   Messenger imagen 8 MB · video/audio/archivo 25 MB
//   Instagram imagen png/jpeg 8 MB · video mp4/ogg/avi/mov/webm 25 MB · audio aac/m4a/wav/mp4 25 MB ·
//             archivo pdf 25 MB

export type AttachmentKind = "image" | "audio" | "video" | "document" | "sticker";
export type AttachmentStatus = "pending" | "stored" | "failed" | "expired";

// Lo que recibe la UI junto a cada mensaje.
export interface InboxAttachment {
  id: number;
  kind: AttachmentKind;
  mimeType: string | null;
  fileName: string | null;
  size: number | null;
  status: AttachmentStatus;
  // Ruta del panel que sirve el archivo (o un blob: local mientras se envía)
  url: string;
  voice?: boolean;
}

export type MediaChannel = "wa" | "fb" | "ig";

const MB = 1024 * 1024;

const DOCUMENT_MIMES = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain",
];

interface KindRule {
  kind: Exclude<AttachmentKind, "sticker">;
  mimes: string[];
  maxBytes: number;
}

export const MEDIA_RULES: Record<MediaChannel, KindRule[]> = {
  wa: [
    { kind: "image", mimes: ["image/jpeg", "image/png"], maxBytes: 5 * MB },
    { kind: "video", mimes: ["video/mp4", "video/3gpp"], maxBytes: 16 * MB },
    { kind: "audio", mimes: ["audio/aac", "audio/amr", "audio/mpeg", "audio/mp4", "audio/ogg"], maxBytes: 16 * MB },
    { kind: "document", mimes: DOCUMENT_MIMES, maxBytes: 100 * MB },
  ],
  fb: [
    { kind: "image", mimes: ["image/jpeg", "image/png", "image/gif"], maxBytes: 8 * MB },
    { kind: "video", mimes: ["video/mp4", "video/quicktime", "video/webm"], maxBytes: 25 * MB },
    { kind: "audio", mimes: ["audio/mpeg", "audio/mp4", "audio/aac", "audio/wav", "audio/ogg"], maxBytes: 25 * MB },
    { kind: "document", mimes: DOCUMENT_MIMES, maxBytes: 25 * MB },
  ],
  ig: [
    { kind: "image", mimes: ["image/jpeg", "image/png"], maxBytes: 8 * MB },
    {
      kind: "video",
      mimes: ["video/mp4", "video/ogg", "video/x-msvideo", "video/quicktime", "video/webm"],
      maxBytes: 25 * MB,
    },
    { kind: "audio", mimes: ["audio/aac", "audio/mp4", "audio/wav"], maxBytes: 25 * MB },
    { kind: "document", mimes: ["application/pdf"], maxBytes: 25 * MB },
  ],
};

export const MEDIA_CHANNEL_NAMES: Record<MediaChannel, string> = { wa: "WhatsApp", fb: "Messenger", ig: "Instagram" };

export function isMediaChannel(channel: string): channel is MediaChannel {
  return channel === "wa" || channel === "fb" || channel === "ig";
}

const EXTENSION_MIMES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  mp4: "video/mp4",
  "3gp": "video/3gpp",
  mov: "video/quicktime",
  webm: "video/webm",
  avi: "video/x-msvideo",
  ogv: "video/ogg",
  aac: "audio/aac",
  amr: "audio/amr",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  txt: "text/plain",
};

// Los navegadores informan algunos tipos con alias (audio/x-m4a, audio/mp3…) o vacíos.
const MIME_ALIASES: Record<string, string> = {
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/mp3": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/x-aac": "audio/aac",
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "video/x-quicktime": "video/quicktime",
  "video/avi": "video/x-msvideo",
};

export function normalizeMime(mime: string | null | undefined, fileName?: string | null) {
  const base = (mime ?? "").split(";")[0].trim().toLowerCase();
  if (base && base !== "application/octet-stream") return MIME_ALIASES[base] ?? base;
  const ext = fileName?.split(".").pop()?.toLowerCase();
  return (ext && EXTENSION_MIMES[ext]) || base || "application/octet-stream";
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MB) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / MB;
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1).replace(".", ",")} MB`;
}

const KIND_NAMES: Record<AttachmentKind, string> = {
  image: "La imagen",
  video: "El video",
  audio: "El audio",
  document: "El archivo",
  sticker: "El sticker",
};

export type UploadCheck = { ok: true; kind: KindRule["kind"]; mimeType: string } | { ok: false; message: string };

// ¿Se puede mandar este archivo por este canal? (el servidor vuelve a validar)
export function checkUpload(channel: MediaChannel, mime: string | null | undefined, fileName: string, size: number): UploadCheck {
  const mimeType = normalizeMime(mime, fileName);
  const rule = MEDIA_RULES[channel].find((r) => r.mimes.includes(mimeType));
  const name = MEDIA_CHANNEL_NAMES[channel];
  if (!rule) return { ok: false, message: `${name} no acepta este tipo de archivo.` };
  if (size <= 0) return { ok: false, message: "El archivo está vacío." };
  if (size > rule.maxBytes) {
    return { ok: false, message: `${KIND_NAMES[rule.kind]} supera los ${formatBytes(rule.maxBytes)} que permite ${name}.` };
  }
  return { ok: true, kind: rule.kind, mimeType };
}

// Para el atributo accept del input de archivos.
export function acceptFor(channel: MediaChannel) {
  const mimes = MEDIA_RULES[channel].flatMap((r) => r.mimes);
  const exts = Object.entries(EXTENSION_MIMES)
    .filter(([, mime]) => mimes.includes(mime))
    .map(([ext]) => `.${ext}`);
  return [...mimes, ...exts].join(",");
}

// Texto que se guarda en body (la UI lo muestra como "📷 Foto", etc.).
export const ATTACHMENT_PLACEHOLDERS: Record<AttachmentKind, string> = {
  image: "[imagen]",
  audio: "[audio]",
  video: "[video]",
  document: "[documento]",
  sticker: "[sticker]",
};

// WhatsApp acepta texto junto a imágenes, videos y documentos; Messenger e Instagram no.
export function captionTravelsWithMedia(channel: MediaChannel, kind: AttachmentKind) {
  return channel === "wa" && (kind === "image" || kind === "video" || kind === "document");
}

// Tipos que el navegador puede mostrar sin riesgo dentro del panel.
export const INLINE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
  "video/3gpp",
  "audio/mpeg",
  "audio/mp4",
  "audio/aac",
  "audio/ogg",
  "audio/wav",
  "audio/amr",
  "application/pdf",
]);
