// Link público y temporal de un archivo que manda el equipo por Messenger o Instagram:
// Meta no acepta el archivo en el pedido, lo baja de una URL. El token está firmado y vence
// a la hora (ver src/lib/media/view.ts). Solo sirve archivos subidos desde el panel.

import { isDbConfigured } from "@/lib/db";
import { getAttachmentRepo } from "@/lib/media/repo";
import { serveAttachment } from "@/lib/media/serve";
import { verifyMediaToken } from "@/lib/media/view";

export const dynamic = "force-dynamic";

const notFound = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });

export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const id = verifyMediaToken(token);
  if (!id || !isDbConfigured()) return notFound();
  try {
    const ctx = await getAttachmentRepo().get(id);
    if (!ctx || ctx.source !== "upload" || ctx.status !== "stored") return notFound();
    return await serveAttachment(req, ctx, { cache: "no-store" });
  } catch (err) {
    console.error("[media] No se pudo servir el link público:", (err as Error).message);
    return notFound();
  }
}
