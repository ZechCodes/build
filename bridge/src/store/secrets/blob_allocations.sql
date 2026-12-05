-- Reservations outlive the logical grant or pointer that once selected them.
CREATE TABLE IF NOT EXISTS secret_blob_allocations (
    physical_id TEXT PRIMARY KEY NOT NULL,
    device_id TEXT NOT NULL,
    payer TEXT NOT NULL CHECK(payer IN ('device_user','agent')),
    material_version INTEGER NOT NULL CHECK(material_version>=1)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS secret_blob_allocations_by_device
    ON secret_blob_allocations(device_id,payer);
CREATE INDEX IF NOT EXISTS secret_blob_present_by_legacy_id
    ON secret_records(id) WHERE active_blob_id IS NULL AND blob_present=1;

INSERT INTO secret_blob_allocations(physical_id,device_id,payer,material_version)
SELECT COALESCE(active_blob_id,id), device_id,
       CASE WHEN active_blob_id IS NULL AND origin='private' THEN 'agent' ELSE 'device_user' END,
       CASE WHEN active_blob_id IS NULL THEN 1 ELSE revision END
FROM secret_records WHERE blob_present=1;

-- Every selected file has an allocation, including imports of legacy metadata.
-- A reservation takes precedence over inference from the row's creator.
CREATE TRIGGER IF NOT EXISTS secret_blob_track_insert
AFTER INSERT ON secret_records WHEN NEW.blob_present=1
BEGIN
    INSERT INTO secret_blob_allocations(physical_id,device_id,payer,material_version)
    VALUES (COALESCE(NEW.active_blob_id,NEW.id),NEW.device_id,
            CASE WHEN NEW.active_blob_id IS NULL AND NEW.origin='private' THEN 'agent' ELSE 'device_user' END,
            CASE WHEN NEW.active_blob_id IS NULL THEN 1 ELSE NEW.revision END)
    ON CONFLICT(physical_id) DO NOTHING;
END;

CREATE TRIGGER IF NOT EXISTS secret_blob_track_rotation
AFTER UPDATE OF active_blob_id ON secret_records WHEN NEW.active_blob_id IS NOT OLD.active_blob_id
BEGIN
    INSERT INTO secret_blob_allocations(physical_id,device_id,payer,material_version)
    VALUES (NEW.active_blob_id,NEW.device_id,'device_user',NEW.revision)
    ON CONFLICT(physical_id) DO NOTHING;
END;
