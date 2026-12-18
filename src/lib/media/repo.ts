// Persistencia de los adjuntos (web_message_attachments). Server-only.
// La implementación en memoria es para los tests (no tocan la base compartida).

import type { ResultSetHeader, RowDataPacket } from "mysql2";
import type { ChannelId } from "../crm/channels";
import { getPool } from "../db";
import type { AttachmentKind, AttachmentStatus } from "./types";

export type AttachmentSource = "wa_media" | "url" | "upload";

export interface NewAttachment {
  position: number;
  kind: AttachmentKind;
  mimeType: string | null;
  fileName: string | null;
  size: number | null;
  source: AttachmentSource;
  // id de la Cloud API o link de Meta (NULL en lo que sube el equipo)
  sourceRef: string | null;
  voice?: boolean;
  // Lo que sube el equipo ya está guardado
  storageKey?: string | null;
}

export interface AttachmentRecord extends Required<Omit<NewAttachment, "voice" | "storageKey">> {
  id: number;
  messageId: number;
  voice: boolean;
  storageKey: string | null;
  status: AttachmentStatus;
  attempts: number;
}

// Con los datos de la conversación: para saber con qué token bajarlo y quién puede verlo.
export interface AttachmentContext extends AttachmentRecord {
  conversationId: number;
  clientId: number | null;
  channel: ChannelId;
  // phone_number_id / page_id / ig_user_id de la conversación
  businessId: string;
}

export interface StoredPatch {
  storageKey: string;
  mimeType: string | null;
  size: number;
}

export interface AttachmentRepo {
  // Ignora los repetidos (mismo mensaje y posición): el webhook puede llegar dos veces.
  add(messageId: number, items: NewAttachment[]): Promise<void>;
  listByMessages(messageIds: number[]): Promise<Map<number, AttachmentRecord[]>>;
  get(id: number): Promise<AttachmentContext | null>;
  // Pendientes para el worker (suma un intento a cada uno que devuelve).
  claimPending(limit: number, maxAttempts: number): Promise<AttachmentContext[]>;
  markStored(id: number, patch: StoredPatch): Promise<void>;
  // final = no se reintenta más
  markFailed(id: number, error: string, final: boolean): Promise<void>;
  // Guardados antes de esa fecha (para la retención)
  listStoredBefore(beforeUnix: number, limit: number): Promise<{ id: number; storageKey: string }[]>;
  markExpired(id: number): Promise<void>;
}

// --- MySQL ---

interface AttachmentRow extends RowDataPacket {
  id: number;
  message_id: number;
  position: number;
  kind: AttachmentKind;
  mime_type: string | null;
  file_name: string | null;
  size_bytes: number | null;
  source: AttachmentSource;
  source_ref: string | null;
  storage_key: string | null;
  status: AttachmentStatus;
  attempts: number;
  voice: number;
  conversation_id?: number;
  client_id?: number | null;
  channel?: ChannelId;
  phone_number_id?: string;
}

const COLUMNS = `a.id, a.message_id, a.position, a.kind, a.mime_type, a.file_name, a.size_bytes, a.source,
  a.source_ref, a.storage_key, a.status, a.attempts, a.voice`;
const CONTEXT_COLUMNS = `${COLUMNS}, m.conversation_id, c.client_id, c.channel, c.phone_number_id`;
const CONTEXT_FROM = `web_message_attachments a
  JOIN web_wa_messages m ON m.id = a.message_id
  JOIN web_wa_conversations c ON c.id = m.conversation_id`;

function mapRecord(row: AttachmentRow): AttachmentRecord {
  return {
    id: Number(row.id),
    messageId: Number(row.message_id),
    position: row.position,
    kind: row.kind,
    mimeType: row.mime_type,
    fileName: row.file_name,
    size: row.size_bytes === null ? null : Number(row.size_bytes),
    source: row.source,
    sourceRef: row.source_ref,
    storageKey: row.storage_key,
    status: row.status,
    attempts: row.attempts,
    voice: Boolean(row.voice),
  };
}

function mapContext(row: AttachmentRow): AttachmentContext {
  return {
    ...mapRecord(row),
    conversationId: Number(row.conversation_id),
    clientId: row.client_id ?? null,
    channel: row.channel as ChannelId,
    businessId: row.phone_number_id ?? "",
  };
}

const truncate = (value: string | null, max: number) => (value && value.length > max ? value.slice(0, max) : value);

class MySqlAttachmentRepo implements AttachmentRepo {
  async add(messageId: number, items: NewAttachment[]) {
    for (const item of items) {
      await getPool().query<ResultSetHeader>(
        `INSERT INTO web_message_attachments
           (message_id, position, kind, mime_type, file_name, size_bytes, source, source_ref, storage_key, status, voice, stored_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE id = id`,
        [
          messageId,
          item.position,
          item.kind,
          truncate(item.mimeType, 127),
          truncate(item.fileName, 255),
          item.size,
          item.source,
          item.sourceRef,
          item.storageKey ?? null,
          item.storageKey ? "stored" : "pending",
          item.voice ? 1 : 0,
          item.storageKey ? new Date() : null,
        ]
      );
    }
  }

  async listByMessages(messageIds: number[]) {
    const result = new Map<number, AttachmentRecord[]>();
    if (messageIds.length === 0) return result;
    const [rows] = await getPool().query<AttachmentRow[]>(
      `SELECT ${COLUMNS} FROM web_message_attachments a WHERE a.message_id IN (?) ORDER BY a.message_id, a.position`,
      [messageIds]
    );
    for (const row of rows) {
      const record = mapRecord(row);
      result.set(record.messageId, [...(result.get(record.messageId) ?? []), record]);
    }
    return result;
  }

  async get(id: number) {
    const [rows] = await getPool().query<AttachmentRow[]>(`SELECT ${CONTEXT_COLUMNS} FROM ${CONTEXT_FROM} WHERE a.id = ?`, [id]);
    return rows[0] ? mapContext(rows[0]) : null;
  }

  async claimPending(limit: number, maxAttempts: number) {
    // Reintentos espaciados: 1 min, 2, 4, 8… según los intentos hechos.
    const [rows] = await getPool().query<AttachmentRow[]>(
      `SELECT ${CONTEXT_COLUMNS} FROM ${CONTEXT_FROM}
       WHERE a.status = 'pending' AND a.attempts < ?
         AND (a.attempts = 0 OR a.updated_at < NOW() - INTERVAL POW(2, a.attempts - 1) MINUTE)
       ORDER BY a.id LIMIT ?`,
      [maxAttempts, limit]
    );
    const claimed: AttachmentContext[] = [];
    for (const row of rows) {
      const [result] = await getPool().query<ResultSetHeader>(
        `UPDATE web_message_attachments SET attempts = attempts + 1 WHERE id = ? AND status = 'pending' AND attempts = ?`,
        [row.id, row.attempts]
      );
      if (result.affectedRows === 1) claimed.push({ ...mapContext(row), attempts: row.attempts + 1 });
    }
    return claimed;
  }

  async markStored(id: number, patch: StoredPatch) {
    await getPool().query(
      `UPDATE web_message_attachments
       SET status = 'stored', storage_key = ?, mime_type = COALESCE(?, mime_type), size_bytes = ?,
           last_error = NULL, stored_at = NOW()
       WHERE id = ?`,
      [patch.storageKey, truncate(patch.mimeType, 127), patch.size, id]
    );
  }

  async markFailed(id: number, error: string, final: boolean) {
    await getPool().query(
      `UPDATE web_message_attachments SET status = ?, last_error = ? WHERE id = ? AND status <> 'stored'`,
      [final ? "failed" : "pending", truncate(error, 255), id]
    );
  }

  async listStoredBefore(beforeUnix: number, limit: number) {
    const [rows] = await getPool().query<RowDataPacket[]>(
      `SELECT id, storage_key FROM web_message_attachments
       WHERE status = 'stored' AND stored_at < FROM_UNIXTIME(?) ORDER BY stored_at LIMIT ?`,
      [beforeUnix, limit]
    );
    return rows.map((r) => ({ id: Number(r.id), storageKey: String(r.storage_key) }));
  }

  async markExpired(id: number) {
    await getPool().query(
      `UPDATE web_message_attachments SET status = 'expired', storage_key = NULL WHERE id = ?`,
      [id]
    );
  }
}

// --- Memoria (tests) ---

export class MemoryAttachmentRepo implements AttachmentRepo {
  rows: (AttachmentRecord & { storedAt: number | null; lastError: string | null })[] = [];
  private nextId = 1;

  constructor(
    // Datos de la conversación de cada mensaje (los tests los cargan a mano)
    public messages = new Map<number, Omit<AttachmentContext, keyof AttachmentRecord>>()
  ) {}

  async add(messageId: number, items: NewAttachment[]) {
    for (const item of items) {
      if (this.rows.some((r) => r.messageId === messageId && r.position === item.position)) continue;
      this.rows.push({
        id: this.nextId++,
        messageId,
        position: item.position,
        kind: item.kind,
        mimeType: item.mimeType,
        fileName: item.fileName,
        size: item.size,
        source: item.source,
        sourceRef: item.sourceRef,
        storageKey: item.storageKey ?? null,
        status: item.storageKey ? "stored" : "pending",
        attempts: 0,
        voice: Boolean(item.voice),
        storedAt: item.storageKey ? Math.floor(Date.now() / 1000) : null,
        lastError: null,
      });
    }
  }

  async listByMessages(messageIds: number[]) {
    const result = new Map<number, AttachmentRecord[]>();
    for (const row of this.rows) {
      if (!messageIds.includes(row.messageId)) continue;
      result.set(row.messageId, [...(result.get(row.messageId) ?? []), { ...row }]);
    }
    return result;
  }

  private context(row: AttachmentRecord): AttachmentContext {
    const conv = this.messages.get(row.messageId) ?? { conversationId: 0, clientId: null, channel: "wa" as const, businessId: "" };
    return { ...row, ...conv };
  }

  async get(id: number) {
    const row = this.rows.find((r) => r.id === id);
    return row ? this.context(row) : null;
  }

  async claimPending(limit: number, maxAttempts: number) {
    const pending = this.rows.filter((r) => r.status === "pending" && r.attempts < maxAttempts).slice(0, limit);
    for (const row of pending) row.attempts += 1;
    return pending.map((r) => this.context(r));
  }

  async markStored(id: number, patch: StoredPatch) {
    const row = this.rows.find((r) => r.id === id);
    if (!row) return;
    Object.assign(row, {
      status: "stored",
      storageKey: patch.storageKey,
      mimeType: patch.mimeType ?? row.mimeType,
      size: patch.size,
      storedAt: Math.floor(Date.now() / 1000),
      lastError: null,
    });
  }

  async markFailed(id: number, error: string, final: boolean) {
    const row = this.rows.find((r) => r.id === id);
    if (!row || row.status === "stored") return;
    row.status = final ? "failed" : "pending";
    row.lastError = error;
  }

  async listStoredBefore(beforeUnix: number, limit: number) {
    return this.rows
      .filter((r) => r.status === "stored" && r.storedAt !== null && r.storedAt < beforeUnix && r.storageKey)
      .slice(0, limit)
      .map((r) => ({ id: r.id, storageKey: r.storageKey! }));
  }

  async markExpired(id: number) {
    const row = this.rows.find((r) => r.id === id);
    if (row) Object.assign(row, { status: "expired", storageKey: null });
  }
}

let repo: AttachmentRepo | null = null;

export function getAttachmentRepo(): AttachmentRepo {
  if (!repo) repo = new MySqlAttachmentRepo();
  return repo;
}

// Solo para tests.
export function setAttachmentRepo(next: AttachmentRepo | null) {
  repo = next;
}
