-- HR sources read over an HTTP API (`httpJson`): stored only with an https://
-- base URL, as `target_system_encrypted_transport` holds REST targets to.
-- The SFTP source is SSH and needs no branch. Wrapped in coalesce so a config
-- with no base URL reads as false, not as NULL, which a CHECK lets through.
ALTER TABLE "PersonSource"
  ADD CONSTRAINT "person_source_encrypted_transport" CHECK (
    coalesce(
      "type" <> 'httpJson'
      OR ("config" #>> '{document,baseUrl}') LIKE 'https://%',
      false
    )
  );
