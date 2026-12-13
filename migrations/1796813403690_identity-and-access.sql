-- ERD 1 Identity and access (T-4, issue #26)
-- customer_profile uses the full column list from ERD 2.

-- Up Migration

CREATE TABLE app_user (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  password_hash text,
  role text NOT NULL
    CHECK (role IN ('CUSTOMER', 'TECHNICIAN', 'SUPPORT', 'GARAGE_ADMIN', 'TECH_ADMIN', 'SUPER_ADMIN')),
  status text NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'DISABLED', 'DELETED')),
  email_verified_at timestamptz,
  recovery_code_hash text,
  failed_login_count int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz,
  CONSTRAINT app_user_email_uq UNIQUE (email),
  -- Only the break-glass account has a recovery code hash
  CONSTRAINT app_user_recovery_code_super_admin_ck
    CHECK (recovery_code_hash IS NULL OR role = 'SUPER_ADMIN')
);

CREATE TABLE customer_profile (
  user_id uuid PRIMARY KEY REFERENCES app_user (id),
  full_name text NOT NULL,
  phone_number text NOT NULL,
  billing_address text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  anonymised_at timestamptz,
  CONSTRAINT customer_profile_full_name_length_ck
    CHECK (char_length(full_name) BETWEEN 2 AND 100)
);

CREATE TABLE staff_profile (
  user_id uuid PRIMARY KEY REFERENCES app_user (id),
  full_name text NOT NULL,
  created_by uuid REFERENCES app_user (id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Null until the visitor signs in
  user_id uuid REFERENCES app_user (id),
  token_hash text NOT NULL,
  -- Non-secret state only: CSRF token, sign-in step, flash messages
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  portal text NOT NULL CHECK (portal IN ('APP', 'STAFF')),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT session_token_hash_uq UNIQUE (token_hash)
);

CREATE INDEX session_user_id_idx ON session (user_id);

CREATE TABLE email_token (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_user (id),
  purpose text NOT NULL
    CHECK (purpose IN ('EMAIL_VERIFICATION', 'EMAIL_CHANGE', 'STAFF_ACTIVATION', 'PASSWORD_RESET', 'SIGN_IN_CODE')),
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  failed_attempts int NOT NULL DEFAULT 0,
  -- EMAIL_CHANGE only: the new address until it is confirmed
  pending_email text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT email_token_token_hash_uq UNIQUE (token_hash),
  CONSTRAINT email_token_expiry_ck CHECK (expires_at > created_at),
  CONSTRAINT email_token_pending_email_ck
    CHECK (pending_email IS NULL OR purpose = 'EMAIL_CHANGE')
);

-- At most one unused sign-in code per user
CREATE UNIQUE INDEX email_token_open_sign_in_code_uq
  ON email_token (user_id)
  WHERE purpose = 'SIGN_IN_CODE' AND used_at IS NULL;

-- Down Migration

DROP TABLE email_token;
DROP TABLE session;
DROP TABLE staff_profile;
DROP TABLE customer_profile;
DROP TABLE app_user;