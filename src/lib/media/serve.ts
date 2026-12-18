// Respuesta HTTP con el archivo de un adjunto (panel y links públicos). Server-only.
//
// Si todavía no se bajó, se baja en el momento. En `next dev` (base compartida con el
// server) no se guarda nada: se muestra directo desde Meta mientras el link siga vigente.
// Soporta Range (Safari lo exige para reproducir audio y video).

import { Readable } from "node:stream";
import { ensureStored, mediaPersistenceEnabled, MediaUnavailableError, openSource, type MediaDeps } from "./download";
import type { AttachmentContext } from "./repo";
import { fileSize, readStream } from "./storage";
import { INLINE_MIMES } from "./types";

const json = (status: number, error: string, message: string) =>
  Response.json({ error, message }, { status, headers: { "Cache-Control": "no-store" } });

function contentDisposition(ctx: AttachmentContext, mimeType: string, forceDownload: boolean) {
  const inline = !forceDownload && INLINE_MIMES.has(mimeType);
  const name = ctx.fileName ?? `adjunto-${ctx.id}`;
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function baseHeaders(ctx: AttachmentContext, mimeType: string, forceDownload: boolean, cache: string) {
  // Lo que no es seguro mostrar dentro del panel se descarga (nada de HTML o SVG servido como página).
  const safeType = INLINE_MIMES.has(mimeType) || forceDownload ? mimeType : "application/octet-stream";
  return {
    "Content-Type": safeType,
    "Content-Disposition": contentDisposition(ctx, mimeType, forceDownload),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": cache,
  };
}

function parseRange(header: string | null, size: number) {
  const match = header && /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  let start = match[1] ? Number(match[1]) : size - Number(match[2]);
  let end = match[1] && match[2] ? Number(match[2]) : size - 1;
  start = Math.max(0, start);
  end = Math.min(end, size - 1);
  return start <= end ? { start, end } : "invalid";
}

export interface ServeOptions {
  forceDownload?: boolean;
  // Cache-Control de la respuesta (el panel: privado; el link público: sin cache)
  cache?: string;
  deps?: MediaDeps;
}

export async function serveAttachment(req: Request, ctx: AttachmentContext, options: ServeOptions = {}) {
  const cache = options.cache ?? "private, max-age=86400";
  const forceDownload = Boolean(options.forceDownload);

  if (ctx.status === "expired") {
    return json(410, "expired", "Este archivo ya no está disponible (se guarda por un tiempo limitado).");
  }
  // "failed" = no se pudo bajar y no se reintenta (venció en Meta, muy grande…)
  if (ctx.status === "failed") return json(404, "unavailable", "No se pudo bajar este archivo de Meta.");

  let current = ctx;
  let size = current.storageKey ? await fileSize(current.storageKey) : null;

  if (size === null) {
    if (current.source === "upload") return json(404, "not_found", "El archivo no está en este servidor.");
    if (!mediaPersistenceEnabled()) {
      // Desarrollo local: se muestra directo desde Meta, sin guardar ni tocar la base.
      try {
        const source = await openSource(current, options.deps);
        const mimeType = source.mimeType?.split(";")[0].trim() || current.mimeType || "application/octet-stream";
        return new Response(source.body, { headers: { ...baseHeaders(current, mimeType, forceDownload, "no-store") } });
      } catch (err) {
        return json(404, "unavailable", (err as Error).message);
      }
    }
    try {
      current = await ensureStored({ ...current, status: current.status === "stored" ? "pending" : current.status }, options.deps);
    } catch (err) {
      const message = err instanceof MediaUnavailableError ? err.message : "No se pudo bajar el archivo.";
      return json(404, "unavailable", message);
    }
    size = current.storageKey ? await fileSize(current.storageKey) : null;
    if (size === null) return json(404, "unavailable", "No se pudo bajar el archivo.");
  }

  const mimeType = current.mimeType || "application/octet-stream";
  const headers: Record<string, string> = {
    ...baseHeaders(current, mimeType, forceDownload, cache),
    "Accept-Ranges": "bytes",
  };
  const range = parseRange(req.headers.get("range"), size);
  if (range === "invalid") {
    return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
  }
  if (range) {
    const stream = readStream(current.storageKey!, range);
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 206,
      headers: { ...headers, "Content-Range": `bytes ${range.start}-${range.end}/${size}`, "Content-Length": String(range.end - range.start + 1) },
    });
  }
  return new Response(Readable.toWeb(readStream(current.storageKey!)) as ReadableStream, {
    headers: { ...headers, "Content-Length": String(size) },
  });
}
