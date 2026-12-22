-- One-time provisioning as a dedicated owner, never as the service role.
-- An existing namespace is an error. Never replace a live order ledger.
BEGIN;
CREATE SCHEMA qavvi_orders;
REVOKE ALL ON SCHEMA qavvi_orders FROM PUBLIC;

CREATE TABLE qavvi_orders.orders (
  id text COLLATE "C" PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{1,128}$'),
  asset text NOT NULL CHECK (asset IN ('SOL', 'USDC')),
  sender text NOT NULL CHECK (sender ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  recipient text NOT NULL CHECK (recipient <> sender AND recipient ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  units text NOT NULL CHECK (units ~ '^[1-9][0-9]{0,19}$' AND units::numeric <= 18446744073709551615),
  max_fee text NOT NULL CHECK (max_fee ~ '^[1-9][0-9]{0,19}$' AND max_fee::numeric <= 18446744073709551615),
  message bytea NOT NULL UNIQUE CHECK (octet_length(message) = CASE asset WHEN 'SOL' THEN 152 ELSE 216 END),
  digest text COLLATE "C" NOT NULL UNIQUE CHECK (digest ~ '^[0-9a-f]{64}$'),
  first_slot bigint NOT NULL CHECK (first_slot > 0),
  last_slot bigint NOT NULL CHECK (last_slot BETWEEN first_slot AND first_slot + 299),
  issued_at bigint NOT NULL CHECK (issued_at > 0),
  sign_by bigint NOT NULL CHECK (sign_by = issued_at + 60000),
  settle_by bigint NOT NULL CHECK (settle_by = issued_at + 300000)
);

CREATE TABLE qavvi_orders.consumed (
  id text COLLATE "C" PRIMARY KEY REFERENCES qavvi_orders.orders(id),
  consumed_at bigint NOT NULL CHECK (consumed_at > 0),
  review_expires bigint NOT NULL CHECK (review_expires > consumed_at)
);

CREATE TABLE qavvi_orders.credits (
  id text COLLATE "C" PRIMARY KEY REFERENCES qavvi_orders.consumed(id),
  signature text COLLATE "C" NOT NULL UNIQUE CHECK (signature ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'),
  slot bigint NOT NULL CHECK (slot > 0),
  fee bigint NOT NULL CHECK (fee > 0),
  credited_at bigint NOT NULL CHECK (credited_at > 0)
);

REVOKE ALL ON ALL TABLES IN SCHEMA qavvi_orders FROM PUBLIC;
COMMIT;
