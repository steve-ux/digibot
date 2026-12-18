"use client";

// Adjuntos dentro de una burbuja del chat: foto, sticker, video, audio o documento.

import { useState } from "react";
import Icon from "@/components/crm/Icon";
import { ATTACHMENT_PLACEHOLDERS, formatBytes, type InboxAttachment } from "@/lib/media/types";
import type { InboxMessage } from "@/lib/wa-inbox/types";

const UNAVAILABLE: Record<InboxAttachment["kind"], string> = {
  image: "📷 Foto no disponible",
  sticker: "Sticker no disponible",
  video: "🎬 Video no disponible",
  audio: "🎤 Audio no disponible",
  document: "📄 Documento no disponible",
};

// Texto del mensaje sin el "[imagen]" del principio (ya se ve el archivo).
export function captionOf(m: Pick<InboxMessage, "body" | "attachments">) {
  const first = m.attachments?.[0];
  if (!first || !m.body) return m.body;
  const placeholder = ATTACHMENT_PLACEHOLDERS[first.kind];
  return m.body.startsWith(placeholder) ? m.body.slice(placeholder.length).trim() : m.body;
}

function downloadUrl(a: InboxAttachment) {
  return a.url.startsWith("blob:") ? a.url : `${a.url}?descargar=1`;
}

function Unavailable({ a, light }: { a: InboxAttachment; light: boolean }) {
  return <div className={`text-[13px] italic ${light ? "text-white/80" : "text-crm-muted"}`}>{UNAVAILABLE[a.kind]}</div>;
}

function DocumentCard({ a, light }: { a: InboxAttachment; light: boolean }) {
  return (
    <a
      href={downloadUrl(a)}
      download={a.fileName ?? true}
      className={`flex min-w-[220px] max-w-full items-center gap-2.5 rounded-[12px] px-3 py-2.5 no-underline ${
        light ? "bg-white/15 text-white hover:bg-white/25" : "bg-crm-surf text-crm-ink hover:bg-crm-chip"
      }`}
    >
      <span
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] ${light ? "bg-white/20" : "bg-crm-tint text-crm-primary"}`}
      >
        <Icon name="clip" size={18} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold">{a.fileName ?? "Documento"}</span>
        <span className={`block text-[11px] ${light ? "text-white/80" : "text-crm-muted"}`}>
          {[a.size ? formatBytes(a.size) : null, "Descargar"].filter(Boolean).join(" · ")}
        </span>
      </span>
    </a>
  );
}

function AttachmentView({ a, light }: { a: InboxAttachment; light: boolean }) {
  const [broken, setBroken] = useState(false);
  if (a.status === "expired" || a.status === "failed" || broken) return <Unavailable a={a} light={light} />;

  switch (a.kind) {
    case "image":
    case "sticker":
      return (
        <a href={a.url} target="_blank" rel="noopener noreferrer" className="block">
          <img
            src={a.url}
            alt={a.kind === "sticker" ? "Sticker" : (a.fileName ?? "Foto")}
            loading="lazy"
            onError={() => setBroken(true)}
            className={
              a.kind === "sticker"
                ? "h-[120px] w-[120px] object-contain"
                : "max-h-[320px] w-auto max-w-full rounded-[12px] object-cover"
            }
          />
        </a>
      );
    case "video":
      return (
        <video
          src={a.url}
          controls
          preload="metadata"
          onError={() => setBroken(true)}
          className="max-h-[320px] w-full max-w-[360px] rounded-[12px] bg-black"
        />
      );
    case "audio":
      return (
        <div className="flex flex-col gap-1">
          {a.voice && <span className={`text-[11px] font-semibold ${light ? "text-white/85" : "text-crm-muted"}`}>🎤 Nota de voz</span>}
          <audio src={a.url} controls preload="none" onError={() => setBroken(true)} className="h-10 w-[260px] max-w-full" />
        </div>
      );
    default:
      return <DocumentCard a={a} light={light} />;
  }
}

// light = burbuja azul (salientes): textos en blanco.
export default function Attachments({ items, light = false }: { items: InboxAttachment[]; light?: boolean }) {
  return (
    <div className="mb-1 flex flex-col gap-1.5">
      {items.map((a) => (
        <AttachmentView key={`${a.id}-${a.url}`} a={a} light={light} />
      ))}
    </div>
  );
}
