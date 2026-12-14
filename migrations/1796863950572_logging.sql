-- ERD 7 Audit and security logging, NFR-SEC-14 (T-7, issue #29)
-- Both tables are append-only: a trigger rejects UPDATE, DELETE and TRUNCATE.

-- Up Migration

CREATE TABLE audit_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Database clock (BR-45)
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL CHECK (actor_type IN ('USER', 'SYSTEM')),
  -- Null for the scheduler
  actor_user_id uuid REFERENCES app_user (id),
  actor_role_snapshot text,
  action text NOT NULL CHECK (action IN (
    -- Booking status
    'BOOKING_HELD', 'BOOKING_CONFIRMED', 'BOOKING_EXPIRED', 'BOOKING_FLAGGED', 'BOOKING_RESOLVED',
    'BOOKING_COMPLETED', 'BOOKING_NO_SHOW', 'BOOKING_CANCELLED_BY_CUSTOMER', 'BOOKING_CANCELLED_BY_ADMIN',
    'BOOKING_UNRESOLVED',
    -- Booking changes without a status change
    'BOOKING_TECHNICIAN_MOVED', 'BOOKING_REASSIGNED', 'BOOKING_RESCHEDULED', 'BOOKING_REALLOCATED',
    'TRANSITION_CONFLICT',
    -- Money
    'TRANSACTION_STARTED', 'TRANSACTION_SUCCEEDED', 'TRANSACTION_FAILED', 'MANUAL_SETTLEMENT_RECORDED',
    'EXTERNAL_REFUND_RECORDED', 'BALANCE_OUTSTANDING', 'INVOICE_ISSUED',
    -- Garage settings
    'CONFIG_CHANGED', 'SERVICE_CREATED', 'SERVICE_CHANGED', 'BAY_RETIRED', 'BAY_REACTIVATED',
    'DAY_CLOSED', 'DAY_REOPENED', 'UNAVAILABILITY_RECORDED', 'UNAVAILABILITY_REMOVED',
    -- Staff accounts
    'STAFF_CREATED', 'STAFF_DISABLED', 'STAFF_ENABLED', 'STAFF_ROLE_CHANGED', 'PASSWORD_RESET_SENT'
  )),
  entity_type text NOT NULL CHECK (entity_type IN (
    'BOOKING', 'PAYMENT_TRANSACTION', 'INVOICE', 'USER', 'BAY', 'CALENDAR_DAY', 'SERVICE_TYPE',
    'GARAGE_CONFIG', 'TECHNICIAN_UNAVAILABILITY'
  )),
  entity_id uuid,
  from_state text,
  to_state text,
  reason text,
  -- Non-secret changed fields only
  details jsonb,
  request_id uuid
);

CREATE INDEX audit_event_entity_idx ON audit_event (entity_type, entity_id);

CREATE TABLE security_event (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  event_type text NOT NULL CHECK (event_type IN (
    'LOGIN_SUCCESS', 'LOGIN_FAILED', 'LOCKOUT', 'MFA_FAILED', 'PASSWORD_CHANGED', 'EMAIL_CHANGED',
    'SESSION_REVOKED', 'ACCESS_DENIED', 'RATE_LIMITED', 'BREAK_GLASS_LOGIN', 'PASSWORD_RESET_SENT',
    'REAUTH_FAILED'
  )),
  -- Account concerned; the actor for staff actions on another account; null if unknown
  user_id uuid REFERENCES app_user (id),
  -- Unknown accounts only
  attempted_identifier_hash text,
  portal text NOT NULL CHECK (portal IN ('APP', 'STAFF')),
  ip_address text,
  user_agent text,
  request_id uuid
);

CREATE INDEX security_event_user_idx ON security_event (user_id);

-- Append-only: nobody can change or remove a log row
CREATE FUNCTION reject_log_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (ERD §7)', TG_TABLE_NAME;
END;
$$;

CREATE TRIGGER audit_event_append_only_trg
  BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION reject_log_change();

CREATE TRIGGER audit_event_no_truncate_trg
  BEFORE TRUNCATE ON audit_event
  FOR EACH STATEMENT EXECUTE FUNCTION reject_log_change();

CREATE TRIGGER security_event_append_only_trg
  BEFORE UPDATE OR DELETE ON security_event
  FOR EACH ROW EXECUTE FUNCTION reject_log_change();

CREATE TRIGGER security_event_no_truncate_trg
  BEFORE TRUNCATE ON security_event
  FOR EACH STATEMENT EXECUTE FUNCTION reject_log_change();

-- Down Migration

DROP TABLE security_event;
DROP TABLE audit_event;
DROP FUNCTION reject_log_change();