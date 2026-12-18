-- ERD §3: garage contact details (change log, 17 Dec 2026)
-- Up Migration
ALTER TABLE garage_config
  ADD COLUMN contact_phone text,
  ADD COLUMN contact_email text,
  ADD COLUMN contact_address text,
  ADD CONSTRAINT garage_config_contact_phone_ck
    CHECK (contact_phone IS NULL OR contact_phone ~ '^\+44[1-9][0-9]{9}$'),
  ADD CONSTRAINT garage_config_contact_email_ck
    CHECK (contact_email IS NULL OR char_length(contact_email) BETWEEN 3 AND 254),
  ADD CONSTRAINT garage_config_contact_address_ck
    CHECK (contact_address IS NULL OR char_length(contact_address) BETWEEN 1 AND 300);

-- Down Migration
ALTER TABLE garage_config
  DROP COLUMN contact_address, DROP COLUMN contact_email, DROP COLUMN contact_phone;