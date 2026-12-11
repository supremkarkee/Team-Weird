-- ERD 2 Customers and vehicles, ERD 3 Garage setup (T-5, issue #27)
-- vehicle is copied exactly from docs/reference-feature-vehicles.md.

-- Up Migration

-- ERD 2 Customers and vehicles
CREATE TABLE vehicle (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES customer_profile (user_id),
  registration_number text,
  make text NOT NULL,
  model text NOT NULL,
  manufacture_year int NOT NULL CHECK (manufacture_year BETWEEN 1900 AND 2100),
  fuel_type text NOT NULL CHECK (fuel_type IN ('PETROL','DIESEL','HYBRID','ELECTRIC')),
  transmission text CHECK (transmission IN ('MANUAL','AUTOMATIC')),
  last_known_mileage int CHECK (last_known_mileage >= 0),
  vin text CHECK (vin IS NULL OR length(vin) = 17),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  -- Registration may only be empty once archived (it is cleared on account deletion, ERD 2)
  CONSTRAINT vehicle_registration_required_ck
    CHECK (registration_number IS NOT NULL OR archived_at IS NOT NULL),
  -- Needed by the booking's composite foreign key (ERD 4)
  CONSTRAINT vehicle_id_owner_uq UNIQUE (id, owner_id)
);

-- One active copy of a plate per customer; other customers may hold the same plate (D-07)
CREATE UNIQUE INDEX vehicle_owner_registration_active_uq
  ON vehicle (owner_id, registration_number)
  WHERE archived_at IS NULL;

-- ERD 3 Garage setup
CREATE TABLE garage_config (
  id int PRIMARY KEY DEFAULT 1,
  time_zone text NOT NULL,
  operating_days text NOT NULL,
  opening_time time NOT NULL,
  closing_time time NOT NULL,
  horizon_days int NOT NULL,
  deposit_percent int NOT NULL,
  self_cancel_minutes int NOT NULL,
  max_active_bookings int NOT NULL,
  max_checkout_holds int NOT NULL,
  no_show_grace_minutes int NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES app_user (id),
  -- Exactly one row
  CONSTRAINT garage_config_single_row_ck CHECK (id = 1),
  CONSTRAINT garage_config_hours_ck CHECK (closing_time > opening_time)
);

CREATE TABLE service_type (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text,
  duration_minutes int NOT NULL,
  price_pence int NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT service_type_name_uq UNIQUE (name),
  CONSTRAINT service_type_duration_ck CHECK (duration_minutes IN (60, 120, 180)),
  CONSTRAINT service_type_price_ck CHECK (price_pence > 0)
);

CREATE TABLE bay (
  bay_number int PRIMARY KEY,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  deactivated_at timestamptz,
  CONSTRAINT bay_number_ck CHECK (bay_number > 0)
);

-- One row per date; also the per-day lock row (BR-12)
CREATE TABLE calendar_day (
  day date PRIMARY KEY,
  is_closed boolean NOT NULL DEFAULT false,
  closure_reason text,
  closed_by uuid REFERENCES app_user (id),
  closed_at timestamptz
);

CREATE TABLE technician_unavailability (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  technician_id uuid NOT NULL REFERENCES staff_profile (user_id),
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  category text NOT NULL CHECK (category IN ('LEAVE', 'TRAINING', 'OTHER')),
  created_by uuid NOT NULL REFERENCES staff_profile (user_id),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT technician_unavailability_window_ck CHECK (end_at > start_at)
);

CREATE INDEX technician_unavailability_technician_idx
  ON technician_unavailability (technician_id, start_at);

-- Down Migration

DROP TABLE technician_unavailability;
DROP TABLE calendar_day;
DROP TABLE bay;
DROP TABLE service_type;
DROP TABLE garage_config;
DROP TABLE vehicle;