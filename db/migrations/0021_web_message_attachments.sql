-- Adjuntos de los mensajes de la bandeja (WhatsApp, Messenger, Instagram).
--
-- Los archivos se guardan en el disco del servidor (MEDIA_STORAGE_DIR) porque los de Meta
-- vencen: el id de un archivo recibido por WhatsApp dura 7 días y los links de Messenger /
-- Instagram son temporales. Acá queda de dónde se baja (source / source_ref) y dónde quedó
-- guardado (storage_key). Pasada la retención (MEDIA_RETENTION_DAYS) se borra el archivo y
-- la fila queda "expired" (el chat muestra "no disponible").
--
-- Solo agrega una tabla: no toca las existentes.

CREATE TABLE IF NOT EXISTS web_message_attachments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  message_id BIGINT UNSIGNED NOT NULL,
  -- Orden dentro del mensaje (Messenger / Instagram pueden traer varios)
  position TINYINT UNSIGNED NOT NULL DEFAULT 0,
  -- image | audio | video | document | sticker
  kind VARCHAR(16) NOT NULL,
  mime_type VARCHAR(127) NULL,
  file_name VARCHAR(255) NULL,
  size_bytes INT UNSIGNED NULL,
  -- wa_media = id de la Cloud API · url = link de Messenger / Instagram · upload = lo mandó el equipo
  source VARCHAR(16) NOT NULL,
  source_ref TEXT NULL,
  -- Ruta relativa dentro de MEDIA_STORAGE_DIR (NULL hasta que se descarga, o después de vencer)
  storage_key VARCHAR(255) NULL,
  status ENUM('pending', 'stored', 'failed', 'expired') NOT NULL DEFAULT 'pending',
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  last_error VARCHAR(255) NULL,
  -- WhatsApp: audio grabado con el micrófono (nota de voz)
  voice TINYINT(1) NOT NULL DEFAULT 0,
  stored_at TIMESTAMP NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uniq_wma_message_position (message_id, position),
  KEY idx_wma_pending (status, updated_at),
  KEY idx_wma_stored_at (stored_at),
  CONSTRAINT fk_wma_message FOREIGN KEY (message_id) REFERENCES web_wa_messages (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
