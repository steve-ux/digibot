// Archivo de un adjunto de la bandeja (foto, audio, video, documento). Solo para quien
// puede ver esa conversación. ?descargar=1 fuerza la descarga.

import { NextRequest, NextResponse } from "next/server";
import { conversationFor, notFound, parseId, requireAccountApi } from "@/lib/crm/api-auth";
import { isDbConfigured } from "@/lib/db";
import { getAttachmentRepo } from "@/lib/media/repo";
import { serveAttachment } from "@/lib/media/serve";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ accountId: string; id: string }> };

export async function GET(req: NextRequest, { params }: Params) {
  const { accountId, id: rawId } = await params;
  const auth = await requireAccountApi(accountId, "inbox");
  if (auth.response) return auth.response;
  if (!isDbConfigured()) return notFound("El archivo no existe.");

  const id = parseId(rawId);
  if (!id) return notFound("El archivo no existe.");

  try {
    const ctx = await getAttachmentRepo().get(id);
    if (!ctx || ctx.clientId !== auth.accountId) return notFound("El archivo no existe.");
    const access = await conversationFor(auth.user, auth.accountId, ctx.conversationId);
    if (access.response) return access.response;
    return await serveAttachment(req, ctx, { forceDownload: req.nextUrl.searchParams.get("descargar") === "1" });
  } catch (err) {
    console.error("[media] No se pudo servir el adjunto:", err);
    return NextResponse.json({ error: "server_error", message: "No se pudo abrir el archivo." }, { status: 500 });
  }
}
