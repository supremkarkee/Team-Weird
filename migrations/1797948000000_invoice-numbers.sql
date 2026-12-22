-- ERD §5: invoice and credit-note numbers (change log, 22 Dec 2026).
-- INV-000001 and CN-000001, each from its own sequence. Unique and increasing; a rolled-back
-- transaction can leave a gap. No table or column changes.
-- Up Migration
CREATE SEQUENCE invoice_number_seq AS bigint START 1;
CREATE SEQUENCE credit_note_number_seq AS bigint START 1;

-- Down Migration
DROP SEQUENCE credit_note_number_seq;
DROP SEQUENCE invoice_number_seq;
