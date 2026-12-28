-- elib-service Phase 2 — OIDC/SSO (Keycloak 26.8) manual identity linking & session extensions.
-- Idempotent (IF NOT EXISTS). Does NOT alter existing local users or external login.

-- Manual link table: (issuer, subject) -> users.id.
-- NEVER auto-linked or matched by email at callback time.
CREATE TABLE IF NOT EXISTS user_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issuer text NOT NULL,
  subject text NOT NULL,
  linked_by uuid REFERENCES users(id) ON DELETE SET NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_identities_issuer_subject_key UNIQUE (issuer, subject),
  CONSTRAINT user_identities_user_issuer_key UNIQUE (user_id, issuer)
);

CREATE INDEX IF NOT EXISTS user_identities_user_idx ON user_identities (user_id);

-- Extend sessions table for OIDC server-side token storage, periodic refresh-check (5m),
-- offline read grace window (4h), and Backchannel Logout revocation by sid / (iss, sub).
-- Tokens are stored encrypted (AES-256-GCM) and never sent to browsers.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auth_method text NOT NULL DEFAULT 'local'
  CHECK (auth_method IN ('local', 'oidc'));
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS oidc_issuer text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS oidc_sub text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS oidc_sid text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS access_token_enc text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS refresh_token_enc text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS id_token_enc text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_iam_verified_at timestamptz;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS iam_status text NOT NULL DEFAULT 'ok'
  CHECK (iam_status IN ('ok', 'unreachable'));

CREATE INDEX IF NOT EXISTS sessions_oidc_sid_idx
  ON sessions (oidc_sid) WHERE oidc_sid IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_oidc_identity_idx
  ON sessions (oidc_issuer, oidc_sub) WHERE oidc_issuer IS NOT NULL AND oidc_sub IS NOT NULL;
