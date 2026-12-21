-- Copia de seguranca dos contatos no Google Drive (opcional; ver src/drive.js).
--
-- drive_status: NULL = ainda nao copiado (inclui os contatos anteriores a esta
-- migration, que o cron copia aos poucos) | copiando | copiado | erro
ALTER TABLE contatos ADD COLUMN drive_status TEXT;
-- ids dos arquivos no Drive, em JSON: {"frente": "...", "verso": "..."}
ALTER TABLE contatos ADD COLUMN drive_ids TEXT;
ALTER TABLE contatos ADD COLUMN drive_erro TEXT;
-- ultima mudanca de drive_status: serve de trava e de espera entre tentativas
ALTER TABLE contatos ADD COLUMN drive_em TEXT;
ALTER TABLE contatos ADD COLUMN drive_tentativas INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_contatos_drive ON contatos (drive_status, drive_em);
