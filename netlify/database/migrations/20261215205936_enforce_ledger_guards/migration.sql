ALTER TABLE "players" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "wallets" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "journal" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "payments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "webhook_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "rounds" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "game_config" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "audit_log" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION volta_reject_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'VOLTA financial and audit history is append-only';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER journal_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON journal
FOR EACH STATEMENT EXECUTE FUNCTION volta_reject_history_change();
--> statement-breakpoint
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
FOR EACH STATEMENT EXECUTE FUNCTION volta_reject_history_change();
--> statement-breakpoint
CREATE FUNCTION volta_reject_live_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mode = 'live' THEN
    RAISE EXCEPTION 'VOLTA live-money writes are disabled';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER lock_live_wallets BEFORE INSERT OR UPDATE ON wallets
FOR EACH ROW EXECUTE FUNCTION volta_reject_live_write();
--> statement-breakpoint
CREATE TRIGGER lock_live_journal BEFORE INSERT OR UPDATE ON journal
FOR EACH ROW EXECUTE FUNCTION volta_reject_live_write();
--> statement-breakpoint
CREATE TRIGGER lock_live_payments BEFORE INSERT OR UPDATE ON payments
FOR EACH ROW EXECUTE FUNCTION volta_reject_live_write();
--> statement-breakpoint
CREATE TRIGGER lock_live_rounds BEFORE INSERT OR UPDATE ON rounds
FOR EACH ROW EXECUTE FUNCTION volta_reject_live_write();
--> statement-breakpoint
CREATE TRIGGER lock_live_game_configuration BEFORE INSERT OR UPDATE ON game_config
FOR EACH ROW EXECUTE FUNCTION volta_reject_live_write();
