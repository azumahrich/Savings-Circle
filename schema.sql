-- Savings Circle database
-- Parts 1 and 4 of the specification, plus the extra columns the finished app needs.
-- All money is stored in pesewas (whole numbers). GHS 1.00 = 100 pesewas.

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  full_name TEXT NOT NULL,
  phone TEXT UNIQUE NOT NULL,                -- MTN MoMo number, stored as 233XXXXXXXXX
  password_hash TEXT NOT NULL,
  ghana_card TEXT UNIQUE,
  id_photo_url TEXT,                         -- file name inside the private uploads folder
  verified BOOLEAN DEFAULT FALSE,
  verification_status TEXT NOT NULL DEFAULT 'none'
    CHECK (verification_status IN ('none','pending','approved','rejected')),
  verification_note TEXT,
  is_admin BOOLEAN NOT NULL DEFAULT FALSE,
  terms_accepted_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS groups (
  id SERIAL PRIMARY KEY,
  amount_pesewas BIGINT NOT NULL CHECK (amount_pesewas > 0),
  round_length TEXT NOT NULL CHECK (round_length IN ('week','month')),
  member_count INT NOT NULL DEFAULT 10,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','running','finished')),
  start_date DATE,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS memberships (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id),
  group_id INT NOT NULL REFERENCES groups(id),
  slot INT NOT NULL,
  deposit_pesewas BIGINT NOT NULL,
  deposit_status TEXT NOT NULL DEFAULT 'unpaid'
    CHECK (deposit_status IN ('unpaid','held','refunded','used')),
  deposit_used_pesewas BIGINT NOT NULL DEFAULT 0,        -- part 4: deposit spent on missed rounds
  shortfall_recovered_pesewas BIGINT NOT NULL DEFAULT 0,  -- missed amounts beyond the deposit, taken from this member's payout
  joined_at TIMESTAMP DEFAULT NOW(),
  UNIQUE (group_id, slot),
  UNIQUE (group_id, user_id)
);

CREATE TABLE IF NOT EXISTS rounds (
  id SERIAL PRIMARY KEY,
  group_id INT NOT NULL REFERENCES groups(id),
  round_number INT NOT NULL,
  due_date DATE NOT NULL,
  payout_slot INT NOT NULL,
  payout_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (payout_status IN ('pending','paid','failed')),
  paid_at TIMESTAMP,
  UNIQUE (group_id, round_number)
);

CREATE TABLE IF NOT EXISTS contributions (
  id SERIAL PRIMARY KEY,
  membership_id INT NOT NULL REFERENCES memberships(id),
  round_id INT NOT NULL REFERENCES rounds(id),
  amount_pesewas BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'due' CHECK (status IN ('due','paid','late','missed')),
  paid_at TIMESTAMP,
  reminded_at TIMESTAMP,
  UNIQUE (membership_id, round_id)
);

CREATE TABLE IF NOT EXISTS transactions (
  id SERIAL PRIMARY KEY,
  user_id INT REFERENCES users(id),
  type TEXT NOT NULL CHECK (type IN ('deposit','contribution','payout','refund')),
  amount_pesewas BIGINT NOT NULL,
  momo_reference TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','successful','failed')),
  membership_id INT REFERENCES memberships(id),       -- part 4
  contribution_id INT REFERENCES contributions(id),   -- part 4
  round_id INT REFERENCES rounds(id),                 -- which round a payout was for
  note TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id),
  message TEXT NOT NULL,
  read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tx_pending ON transactions (status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships (user_id);
CREATE INDEX IF NOT EXISTS idx_contrib_round ON contributions (round_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (user_id, created_at DESC);

-- Ghana Card photos live in the database so they survive restarts on hosts with temporary disks.
ALTER TABLE users ADD COLUMN IF NOT EXISTS id_photo BYTEA;
ALTER TABLE users ADD COLUMN IF NOT EXISTS id_photo_type TEXT;
