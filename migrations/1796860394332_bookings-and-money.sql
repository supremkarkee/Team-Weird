-- ERD 4 Bookings, ERD 5 Money (T-6, issue #28)

-- Up Migration

-- Needed for the exclusion constraints on booking
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ERD 4 Bookings
CREATE TABLE booking (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid REFERENCES customer_profile (user_id),
  vehicle_id uuid,
  created_by uuid NOT NULL REFERENCES app_user (id),
  admin_note text,
  service_type_id uuid NOT NULL REFERENCES service_type (id),
  service_name_snapshot text NOT NULL,
  duration_minutes_snapshot int NOT NULL,
  price_pence_snapshot int NOT NULL,
  deposit_pence int NOT NULL,
  balance_pence int NOT NULL,
  registration_snapshot text,
  day date NOT NULL REFERENCES calendar_day (day),
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  bay_number int NOT NULL REFERENCES bay (bay_number),
  technician_id uuid NOT NULL REFERENCES staff_profile (user_id),
  status text NOT NULL
    CHECK (status IN ('PENDING_PAYMENT', 'CONFIRMED', 'REASSIGNMENT_REQUIRED', 'COMPLETED', 'NO_SHOW',
                      'CUSTOMER_CANCELLED', 'CANCELLED_ADMIN', 'EXPIRED', 'UNRESOLVED')),
  balance_status text NOT NULL DEFAULT 'AWAITING_DEPOSIT'
    CHECK (balance_status IN ('AWAITING_DEPOSIT', 'DEPOSIT_PAID', 'SETTLED', 'OUTSTANDING')),
  expires_at timestamptz,
  confirmed_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES app_user (id),
  cancellation_reason text,
  cancellation_refund_percent int,
  no_show_marked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  -- Customer booking or admin booking, never a mix (BR-46)
  CONSTRAINT booking_shape_ck CHECK (
    (customer_id IS NOT NULL AND vehicle_id IS NOT NULL AND registration_snapshot IS NOT NULL AND admin_note IS NULL)
    OR
    (customer_id IS NULL AND vehicle_id IS NULL AND registration_snapshot IS NULL AND admin_note IS NOT NULL)
  ),
  -- The database refuses a booking for someone else's vehicle (SEC1, MS-BK-01)
  CONSTRAINT booking_vehicle_owner_fk
    FOREIGN KEY (vehicle_id, customer_id) REFERENCES vehicle (id, owner_id),
  -- BR-19: deposit and balance always add up to the price
  CONSTRAINT booking_money_ck CHECK (deposit_pence + balance_pence = price_pence_snapshot),
  CONSTRAINT booking_end_time_ck
    CHECK (end_at = start_at + make_interval(mins => duration_minutes_snapshot)),
  -- expires_at is set only while the booking is a checkout hold
  CONSTRAINT booking_expires_at_ck CHECK (expires_at IS NULL OR status = 'PENDING_PAYMENT'),
  CONSTRAINT booking_refund_percent_ck
    CHECK (cancellation_refund_percent BETWEEN 0 AND 100),
  -- Safety net behind the BR-12 lock: no two confirmed or flagged bookings share a bay or a technician
  CONSTRAINT booking_bay_no_overlap_ex EXCLUDE USING gist (
    bay_number WITH =,
    tstzrange(start_at, end_at, '[)') WITH &&
  ) WHERE (status IN ('CONFIRMED', 'REASSIGNMENT_REQUIRED')),
  CONSTRAINT booking_technician_no_overlap_ex EXCLUDE USING gist (
    technician_id WITH =,
    tstzrange(start_at, end_at, '[)') WITH &&
  ) WHERE (status IN ('CONFIRMED', 'REASSIGNMENT_REQUIRED'))
);

CREATE INDEX booking_customer_idx ON booking (customer_id);
CREATE INDEX booking_vehicle_idx ON booking (vehicle_id);
CREATE INDEX booking_day_idx ON booking (day);

CREATE TABLE service_record (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id uuid NOT NULL REFERENCES booking (id),
  vehicle_id uuid REFERENCES vehicle (id),
  technician_id uuid NOT NULL REFERENCES staff_profile (user_id),
  work_notes text NOT NULL,
  mileage_at_service int,
  completed_at timestamptz NOT NULL,
  -- One service record per booking
  CONSTRAINT service_record_booking_uq UNIQUE (booking_id)
);

-- ERD 5 Money
CREATE TABLE payment_transaction (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id uuid NOT NULL REFERENCES booking (id),
  type text NOT NULL
    CHECK (type IN ('DEPOSIT', 'BALANCE', 'MANUAL_SETTLEMENT', 'DEPOSIT_REFUND', 'SERVICE_REFUND')),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  amount_pence int NOT NULL,
  idempotency_key text,
  gateway_tx_ref text,
  gateway_payment_token_encrypted text,
  refunds_transaction_id uuid REFERENCES payment_transaction (id),
  replaces_transaction_id uuid REFERENCES payment_transaction (id),
  external_reference text,
  reason text,
  processed_by uuid REFERENCES app_user (id),
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,

  -- Unique when present (several nulls are allowed)
  CONSTRAINT payment_transaction_idempotency_key_uq UNIQUE (idempotency_key),
  CONSTRAINT payment_transaction_gateway_tx_ref_uq UNIQUE (gateway_tx_ref),
  -- A failed refund is replaced at most once (G-3)
  CONSTRAINT payment_transaction_replaces_uq UNIQUE (replaces_transaction_id),
  CONSTRAINT payment_transaction_amount_ck CHECK (amount_pence > 0),
  -- Key is null only for manual settlements and refunds completed outside the system
  CONSTRAINT payment_transaction_idempotency_key_ck CHECK (
    idempotency_key IS NOT NULL
    OR type = 'MANUAL_SETTLEMENT'
    OR (type IN ('DEPOSIT_REFUND', 'SERVICE_REFUND') AND external_reference IS NOT NULL)
  ),
  -- Manual settlements and external refunds: external reference and staff member, no gateway reference
  CONSTRAINT payment_transaction_outside_gateway_ck CHECK (
    NOT (type = 'MANUAL_SETTLEMENT'
         OR (type IN ('DEPOSIT_REFUND', 'SERVICE_REFUND') AND external_reference IS NOT NULL))
    OR (external_reference IS NOT NULL AND processed_by IS NOT NULL AND gateway_tx_ref IS NULL)
  ),
  -- Refund rows point to the charge they refund; other rows do not
  CONSTRAINT payment_transaction_refund_link_ck CHECK (
    (type IN ('DEPOSIT_REFUND', 'SERVICE_REFUND')) = (refunds_transaction_id IS NOT NULL)
  ),
  -- Only a refund completed outside the system replaces a failed refund
  CONSTRAINT payment_transaction_replaces_ck CHECK (
    replaces_transaction_id IS NULL
    OR (type IN ('DEPOSIT_REFUND', 'SERVICE_REFUND') AND external_reference IS NOT NULL)
  ),
  -- The card token lives only on DEPOSIT rows
  CONSTRAINT payment_transaction_token_ck CHECK (
    gateway_payment_token_encrypted IS NULL OR type = 'DEPOSIT'
  )
);

CREATE INDEX payment_transaction_booking_idx ON payment_transaction (booking_id);

CREATE TABLE invoice (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_number text NOT NULL,
  document_type text NOT NULL CHECK (document_type IN ('INVOICE', 'CREDIT_NOTE')),
  transaction_id uuid NOT NULL REFERENCES payment_transaction (id),
  booking_id uuid NOT NULL REFERENCES booking (id),
  customer_name_snapshot text NOT NULL,
  billing_address_snapshot text NOT NULL,
  registration_snapshot text,
  service_name_snapshot text NOT NULL,
  amount_pence int NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT invoice_number_uq UNIQUE (invoice_number),
  -- One invoice or credit note per successful transaction
  CONSTRAINT invoice_transaction_uq UNIQUE (transaction_id)
);

CREATE INDEX invoice_booking_idx ON invoice (booking_id);

-- Down Migration

DROP TABLE invoice;
DROP TABLE payment_transaction;
DROP TABLE service_record;
DROP TABLE booking;
DROP EXTENSION IF EXISTS btree_gist;