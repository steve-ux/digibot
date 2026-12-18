import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isMetaCdnUrl, socialAttachmentsOf, waAttachmentsOf } from "@/lib/media/ingest";
import { MemoryAttachmentRepo, type AttachmentContext } from "@/lib/media/repo";
import { storeAttachment, MediaUnavailableError } from "@/lib/media/download";
import { serveAttachment } from "@/lib/media/serve";
import { newStorageKey, readFileBytes, resolveKey, saveBuffer } from "@/lib/media/storage";
import { acceptFor, checkUpload, normalizeMime } from "@/lib/media/types";
import { signedMediaPath, verifyMediaToken, withAttachments } from "@/lib/media/view";
import { purgeExpiredAttachments } from "@/lib/media/worker";
import { captionOf } from "@/components/admin/bandeja/Attachments";
import { MemoryInboxStore } from "@/lib/wa-inbox/memory-store";
import { InboxSendError, retryFromInbox, sendMediaFromInbox } from "@/lib/wa-inbox/send";
import type { SocialAccount } from "@/lib/meta-social/accounts";
import { CUSTOMER_WA_ID, PHONE_NUMBER_ID } from "./helpers/payloads";

const MB = 1024 * 1024;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "digibot-media-"));
  vi.stubEnv("MEDIA_STORAGE_DIR", dir);
  vi.stubEnv("ADMIN_SESSION_SECRET", "secreto-de-prueba-para-firmar-links-1234567890");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe("adjuntos que llegan por webhook", () => {
  it("WhatsApp: anota id, tipo y nota de voz", () => {
    expect(
      waAttachmentsOf({ type: "audio", audio: { id: "MEDIA1", mime_type: "audio/ogg; codecs=opus", voice: true } })
    ).toEqual([
      expect.objectContaining({ kind: "audio", source: "wa_media", sourceRef: "MEDIA1", mimeType: "audio/ogg", voice: true }),
    ]);
    expect(
      waAttachmentsOf({ type: "document", document: { id: "MEDIA2", mime_type: "application/pdf", filename: "factura.pdf" } })[0]
    ).toMatchObject({ kind: "document", fileName: "factura.pdf" });
    expect(waAttachmentsOf({ type: "text", text: { body: "hola" } })).toEqual([]);
    expect(waAttachmentsOf({ type: "image", image: {} })).toEqual([]);
  });

  it("Messenger / Instagram: baja solo archivos y solo de los servidores de Meta", () => {
    const items = socialAttachmentsOf([
      { type: "image", payload: { url: "https://scontent.xx.fbcdn.net/v/t1/foto.jpg?x=1" } },
      { type: "file", payload: { url: "https://cdn.fbsbx.com/v/t59/presupuesto.pdf?x=1" } },
      { type: "share", payload: { url: "https://www.instagram.com/p/abc" } },
      { type: "video", payload: { url: "https://evil.example.com/video.mp4" } },
      { type: "sticker", payload: { url: "https://lookaside.fbsbx.com/sticker.png" } },
    ]);
    expect(items.map((i) => [i.position, i.kind])).toEqual([
      [0, "image"],
      [1, "document"],
      [4, "sticker"],
    ]);
    expect(items[1].fileName).toBe("presupuesto.pdf");
    expect(isMetaCdnUrl("http://scontent.xx.fbcdn.net/a.jpg")).toBe(false);
    expect(isMetaCdnUrl("https://fbcdn.net.evil.com/a.jpg")).toBe(false);
  });
});

describe("reglas por canal", () => {
  it("respeta tipos y tamaños de cada canal", () => {
    expect(checkUpload("wa", "image/jpeg", "foto.jpg", 4 * MB)).toMatchObject({ ok: true, kind: "image" });
    expect(checkUpload("wa", "image/jpeg", "foto.jpg", 6 * MB)).toEqual({
      ok: false,
      message: "La imagen supera los 5,0 MB que permite WhatsApp.",
    });
    expect(checkUpload("ig", "application/pdf", "lista.pdf", MB)).toMatchObject({ ok: true, kind: "document" });
    expect(checkUpload("ig", "application/msword", "lista.doc", MB)).toEqual({
      ok: false,
      message: "Instagram no acepta este tipo de archivo.",
    });
    expect(checkUpload("wa", "", "audio.m4a", MB)).toMatchObject({ ok: true, kind: "audio", mimeType: "audio/mp4" });
    expect(normalizeMime("audio/x-m4a")).toBe("audio/mp4");
    expect(acceptFor("ig")).toContain(".pdf");
    expect(acceptFor("ig")).not.toContain(".docx");
  });
});

describe("links públicos firmados", () => {
  it("valen una hora y no se pueden alterar", () => {
    const now = 1_800_000_000;
    const token = signedMediaPath(42, now).replace("/media/", "");
    expect(verifyMediaToken(token, now + 60)).toBe(42);
    expect(verifyMediaToken(token, now + 3601)).toBeNull();
    expect(verifyMediaToken(token.replace(/^42\./, "43."), now)).toBeNull();
    expect(verifyMediaToken("../../etc/passwd", now)).toBeNull();
  });
});

function waContext(repo: MemoryAttachmentRepo, id: number): AttachmentContext {
  const row = repo.rows.find((r) => r.id === id)!;
  return { ...row, conversationId: 1, clientId: 1, channel: "wa", businessId: PHONE_NUMBER_ID };
}

describe("descarga y guardado", () => {
  it("WhatsApp: pide el link con el token, baja el archivo y lo deja guardado", async () => {
    const repo = new MemoryAttachmentRepo();
    await repo.add(10, waAttachmentsOf({ type: "image", image: { id: "MEDIA9", mime_type: "image/jpeg" } }));
    const fetchMock = vi.fn().mockResolvedValue(new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }));

    const stored = await storeAttachment(waContext(repo, 1), {
      repo,
      fetch: fetchMock as unknown as typeof fetch,
      waConnection: async () => ({ accessToken: "tok", apiVersion: "v23.0" }),
      waMediaUrl: async (_c, id) => ({ url: `https://lookaside.fbsbx.com/whatsapp/${id}`, mime_type: "image/png" }),
    });

    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer tok");
    expect(repo.rows[0]).toMatchObject({ status: "stored", mimeType: "image/png", size: PNG.length });
    expect(stored.storageKey).toMatch(/\.png$/);
    expect(new Uint8Array(await readFile(resolveKey(stored.storageKey!)))).toEqual(PNG);
  });

  it("si el id de WhatsApp venció, no se reintenta", async () => {
    const repo = new MemoryAttachmentRepo();
    await repo.add(10, waAttachmentsOf({ type: "video", video: { id: "VIEJO" } }));
    const { MetaApiError } = await import("@/lib/meta-whatsapp");

    await expect(
      storeAttachment(waContext(repo, 1), {
        repo,
        waConnection: async () => ({ accessToken: "tok", apiVersion: "v23.0" }),
        waMediaUrl: async () => {
          throw new MetaApiError("Unsupported get request", 400, 100, null, 33);
        },
      })
    ).rejects.toBeInstanceOf(MediaUnavailableError);
    expect(repo.rows[0]).toMatchObject({ status: "failed" });
  });

  it("un error pasajero queda pendiente para reintentar", async () => {
    const repo = new MemoryAttachmentRepo();
    await repo.add(10, socialAttachmentsOf([{ type: "image", payload: { url: "https://scontent.xx.fbcdn.net/a.jpg" } }]));
    const ctx = { ...waContext(repo, 1), channel: "ig" as const, attempts: 1 };
    const fetchMock = vi.fn().mockResolvedValue(new Response("caído", { status: 503 }));
    await expect(storeAttachment(ctx, { repo, fetch: fetchMock as unknown as typeof fetch })).rejects.toThrow();
    expect(repo.rows[0]).toMatchObject({ status: "pending" });
  });
});

describe("servir el archivo", () => {
  it("sirve partes (Range) y fuerza descarga de lo que no es seguro mostrar", async () => {
    vi.stubEnv("WA_BACKGROUND_JOBS", "on");
    const key = newStorageKey("image/png");
    await saveBuffer(key, PNG);
    const ctx: AttachmentContext = {
      id: 5,
      messageId: 1,
      position: 0,
      kind: "image",
      mimeType: "image/png",
      fileName: "foto.png",
      size: PNG.length,
      source: "upload",
      sourceRef: null,
      storageKey: key,
      status: "stored",
      attempts: 0,
      voice: false,
      conversationId: 1,
      clientId: 1,
      channel: "wa",
      businessId: PHONE_NUMBER_ID,
    };

    const partial = await serveAttachment(new Request("http://x/a", { headers: { range: "bytes=0-3" } }), ctx);
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 0-3/${PNG.length}`);
    expect(new Uint8Array(await partial.arrayBuffer())).toEqual(PNG.slice(0, 4));
    expect(partial.headers.get("content-disposition")).toMatch(/^inline/);

    const html = await serveAttachment(new Request("http://x/a"), { ...ctx, mimeType: "text/html", fileName: "x.html" });
    expect(html.headers.get("content-type")).toBe("application/octet-stream");
    expect(html.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");

    expect((await serveAttachment(new Request("http://x/a"), { ...ctx, status: "expired" })).status).toBe(410);
  });
});

describe("retención", () => {
  it("borra los archivos vencidos y los deja como no disponibles", async () => {
    const repo = new MemoryAttachmentRepo();
    await repo.add(1, [
      { position: 0, kind: "image", mimeType: "image/png", fileName: null, size: 3, source: "upload", sourceRef: null, storageKey: "2026/01/viejo.png" },
    ]);
    repo.rows[0].storedAt = 1_000;
    const removed: string[] = [];
    const purged = await purgeExpiredAttachments({ repo, remove: async (k) => void removed.push(k) }, 1_000 + 181 * 86400, 180);
    expect(purged).toBe(1);
    expect(removed).toEqual(["2026/01/viejo.png"]);
    expect(repo.rows[0]).toMatchObject({ status: "expired", storageKey: null });
  });
});

describe("enviar archivos desde la bandeja", () => {
  let store: MemoryInboxStore;
  let attachments: MemoryAttachmentRepo;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubEnv("DB_HOST", "");
    vi.stubEnv("WHATSAPP_WABA_ID", "102290129340398");
    vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "test-token");
    vi.stubEnv("META_GRAPH_API_VERSION", "v23.0");
    store = new MemoryInboxStore();
    attachments = new MemoryAttachmentRepo();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  async function waConversation() {
    const id = await store.upsertConversation(PHONE_NUMBER_ID, CUSTOMER_WA_ID, "Juan");
    await store.recordActivity(id, { preview: "Hola", at: Math.floor(Date.now() / 1000) - 60, inbound: true });
    return id;
  }

  it("WhatsApp: sube el archivo, lo manda por id con el texto como pie y lo deja guardado", async () => {
    const id = await waConversation();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ messages: [{ id: "wamid.FOTO" }] }), { status: 200 }));
    const upload = vi.fn().mockResolvedValue("MEDIA-SUBIDA");

    const { saved, error } = await sendMediaFromInbox(
      id,
      { data: PNG, mimeType: "image/png", fileName: "C:\\fotos\\lentes.png" },
      " Te paso los modelos ",
      { store, attachments, uploadWhatsApp: upload }
    );

    expect(error).toBeNull();
    expect(saved).toMatchObject({ type: "image", body: "[imagen] Te paso los modelos", status: "sent", wamid: "wamid.FOTO" });
    expect(upload.mock.calls[0][1]).toMatchObject({ mimeType: "image/png", fileName: "lentes.png" });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      type: "image",
      image: { id: "MEDIA-SUBIDA", caption: "Te paso los modelos" },
    });
    expect(attachments.rows[0]).toMatchObject({ source: "upload", status: "stored", fileName: "lentes.png", size: PNG.length });
    expect(await readFileBytes(attachments.rows[0].storageKey!)).toEqual(Buffer.from(PNG));

    const [listed] = await withAttachments(7, [saved], attachments);
    expect(listed.attachments?.[0]).toMatchObject({ kind: "image", url: "/api/admin/cuentas/7/adjuntos/1" });
    expect(captionOf(listed)).toBe("Te paso los modelos");
  });

  it("rechaza lo que el canal no acepta, sin guardar nada", async () => {
    const id = await waConversation();
    await expect(
      sendMediaFromInbox(id, { data: PNG, mimeType: "application/zip", fileName: "x.zip" }, "", { store, attachments })
    ).rejects.toBeInstanceOf(InboxSendError);
    expect(attachments.rows).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Instagram: manda el link firmado y el texto en un mensaje aparte", async () => {
    const IG: SocialAccount = {
      channel: "ig",
      clientId: 1,
      authType: "ig_unified",
      accountId: "17841400000000001",
      pageId: null,
      displayName: "@opticasol",
      accessToken: "ig-token",
      apiVersion: "v23.0",
      source: "env",
    };
    const id = await store.upsertConversation(IG.accountId, "IGSID-1", "Ana", { channel: "ig", accountId: 1 });
    await store.recordActivity(id, { preview: "Hola", at: Math.floor(Date.now() / 1000) - 60, inbound: true });
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ message_id: "mid.archivo" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message_id: "mid.texto" }), { status: 200 }));

    const { saved, error } = await sendMediaFromInbox(
      id,
      { data: PNG, mimeType: "application/pdf", fileName: "lista.pdf" },
      "Lista de precios",
      { store, attachments, getAccount: async () => IG, publicBaseUrl: "https://digibotlatam.com", humanAgent: false }
    );

    expect(error).toBeNull();
    expect(saved).toMatchObject({ type: "document", body: "[documento]", wamid: "mid.archivo" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://graph.facebook.com/v23.0/${IG.accountId}/messages`);
    const sent = JSON.parse(init.body);
    expect(sent.message.attachment.type).toBe("file");
    const link: string = sent.message.attachment.payload.url;
    expect(link).toMatch(/^https:\/\/digibotlatam\.com\/media\/1\.\d+\.[\w-]+$/);
    expect(verifyMediaToken(link.split("/media/")[1])).toBe(1);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).message).toEqual({ text: "Lista de precios" });
  });

  it("si falla, se puede reintentar con el archivo guardado", async () => {
    const id = await waConversation();
    const upload = vi.fn().mockRejectedValueOnce(new Error("se cortó")).mockResolvedValueOnce("MEDIA-2");
    const first = await sendMediaFromInbox(id, { data: PNG, mimeType: "image/png", fileName: "a.png" }, "", {
      store,
      attachments,
      uploadWhatsApp: upload,
    });
    expect(first.saved.status).toBe("failed");

    fetchMock.mockResolvedValue(new Response(JSON.stringify({ messages: [{ id: "wamid.OK" }] }), { status: 200 }));
    const retried = await retryFromInbox(id, first.saved.id, { store, attachments, uploadWhatsApp: upload });
    expect(retried.saved).toMatchObject({ status: "sent", wamid: "wamid.OK" });
    expect(upload).toHaveBeenCalledTimes(2);
  });
});
