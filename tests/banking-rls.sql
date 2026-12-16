BEGIN;
CREATE ROLE volta_rls_test NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO volta_rls_test;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO volta_rls_test;
SET LOCAL ROLE volta_rls_test;
SET LOCAL volta.actor = 'a1000000-0000-4000-8000-000000000001';
SET LOCAL volta.scope = 'bank-admin';
SET LOCAL volta.bank_mode = 'live';

INSERT INTO bank_accounts (id, mode, method, label, mask, envelope, is_primary)
VALUES ('b1000000-0000-4000-8000-000000000001', 'live', 'bank', 'Example Bank', '•••• 5678', 'test envelope', true);

DO $$
BEGIN
  BEGIN
    INSERT INTO bank_accounts (id, mode, method, label, mask, envelope, is_primary)
    VALUES ('b1000000-0000-4000-8000-000000000002', 'live', 'bank', 'Example Bank', '•••• 5678', 'test envelope', true);
    RAISE EXCEPTION 'A second primary account was accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END $$;

SET LOCAL volta.bank_mode = 'sandbox';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM bank_accounts) THEN RAISE EXCEPTION 'The preview can see production bank accounts'; END IF;
END $$;

SET LOCAL volta.actor = 'a1000000-0000-4000-8000-000000000002';
SET LOCAL volta.scope = 'bank-player';
SET LOCAL volta.bank_mode = 'live';
INSERT INTO bank_accounts (id, owner_id, mode, method, label, mask, envelope)
VALUES ('b1000000-0000-4000-8000-000000000003', 'a1000000-0000-4000-8000-000000000002', 'live', 'upi', 'UPI ID', '••••@testbank', 'test envelope');
INSERT INTO bank_verifications (account_id, revision, requested_by)
VALUES ('b1000000-0000-4000-8000-000000000003', 1, 'a1000000-0000-4000-8000-000000000002') ON CONFLICT DO NOTHING;
INSERT INTO bank_verifications (account_id, revision, requested_by)
VALUES ('b1000000-0000-4000-8000-000000000003', 1, 'a1000000-0000-4000-8000-000000000002') ON CONFLICT DO NOTHING;

DO $$
BEGIN
  IF (SELECT count(*) FROM bank_accounts) <> 1 THEN RAISE EXCEPTION 'A player can see settlement accounts'; END IF;
  IF (SELECT count(*) FROM bank_verifications) <> 1 THEN RAISE EXCEPTION 'A duplicate verification was inserted'; END IF;
  BEGIN
    INSERT INTO bank_verifications (account_id, revision, requested_by)
    VALUES ('b1000000-0000-4000-8000-000000000001', 1, 'a1000000-0000-4000-8000-000000000002');
    RAISE EXCEPTION 'A player requested settlement account verification';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE bank_accounts SET revision = revision + 1;
  IF EXISTS (SELECT 1 FROM bank_accounts JOIN bank_verifications ON id = account_id AND bank_accounts.revision = bank_verifications.revision) THEN
    RAISE EXCEPTION 'New bank details inherit an old verification request';
  END IF;
END $$;

SET LOCAL volta.actor = 'a1000000-0000-4000-8000-000000000003';
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM bank_accounts) OR EXISTS (SELECT 1 FROM bank_verifications) THEN
    RAISE EXCEPTION 'A player can see another account or verification';
  END IF;
END $$;

SET LOCAL volta.scope = 'bank-admin';
DO $$ BEGIN
  IF (SELECT count(*) FROM bank_accounts) <> 2 THEN RAISE EXCEPTION 'An administrator cannot review player accounts'; END IF;
  UPDATE bank_accounts SET label = 'changed' WHERE owner_id IS NOT NULL;
  IF FOUND THEN RAISE EXCEPTION 'An administrator can modify a user bank account'; END IF;
  DELETE FROM bank_accounts WHERE owner_id IS NOT NULL;
  IF FOUND THEN RAISE EXCEPTION 'An administrator can delete a user bank account'; END IF;
END $$;

SET LOCAL volta.actor = 'a1000000-0000-4000-8000-000000000002';
SET LOCAL volta.scope = 'bank-player';
DELETE FROM bank_accounts;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM bank_verifications) THEN RAISE EXCEPTION 'Bank removal retained private verification records'; END IF;
END $$;

SET LOCAL volta.scope = 'staff';
INSERT INTO players (user_id, email) VALUES ('a1000000-0000-4000-8000-000000000002', 'fixture@example.test');
INSERT INTO payments (user_id, mode, kind, amount, currency, request_key)
VALUES ('a1000000-0000-4000-8000-000000000002', 'sandbox', 'deposit', 100000, 'USD', 'b1000000-0000-4000-8000-000000000004');
INSERT INTO payments (user_id, mode, kind, amount, currency, request_key)
VALUES ('a1000000-0000-4000-8000-000000000002', 'sandbox', 'deposit', 100000, 'USD', 'b1000000-0000-4000-8000-000000000004') ON CONFLICT DO NOTHING;

DO $$ BEGIN
  IF (SELECT count(*) FROM payments) <> 1 THEN RAISE EXCEPTION 'A duplicate payment was inserted'; END IF;
  BEGIN
    INSERT INTO payments (user_id, mode, kind, amount, request_key)
    VALUES ('a1000000-0000-4000-8000-000000000002', 'live', 'deposit', 100000, 'b1000000-0000-4000-8000-000000000004');
    RAISE EXCEPTION 'A live payment was inserted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'VOLTA live-money writes are disabled' THEN RAISE; END IF;
  END;
END $$;
INSERT INTO payments (user_id, mode, kind, amount, currency, request_key, parent_id)
SELECT user_id, mode, 'refund', amount, currency, id, id FROM payments WHERE kind = 'deposit';
INSERT INTO payments (user_id, mode, kind, amount, currency, request_key, parent_id)
SELECT user_id, mode, 'refund', amount, currency, 'b1000000-0000-4000-8000-000000000005', id FROM payments WHERE kind = 'deposit'
ON CONFLICT DO NOTHING;
DO $$ BEGIN
  IF (SELECT count(*) FROM payments WHERE kind = 'refund') <> 1 THEN RAISE EXCEPTION 'A second refund was accepted'; END IF;
END $$;
ROLLBACK;
