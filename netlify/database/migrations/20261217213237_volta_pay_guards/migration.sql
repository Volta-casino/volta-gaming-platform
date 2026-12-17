-- Custom SQL migration file, put your code below! --
ALTER TABLE pay_accounts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE reward_catalogue FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE reward_inventory FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE reward_requests FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE reward_journal FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE TRIGGER pay_accounts_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON pay_accounts
FOR EACH STATEMENT EXECUTE FUNCTION volta_reject_history_change();
--> statement-breakpoint
CREATE TRIGGER reward_journal_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON reward_journal
FOR EACH STATEMENT EXECUTE FUNCTION volta_reject_history_change();
--> statement-breakpoint
CREATE TRIGGER reward_requests_no_delete BEFORE DELETE OR TRUNCATE ON reward_requests
FOR EACH STATEMENT EXECUTE FUNCTION volta_reject_history_change();
--> statement-breakpoint
CREATE FUNCTION volta_reward_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(OLD.id, OLD.user_id, OLD.item_id, OLD.item_title, OLD.cost, OLD.request_key, OLD.created_at, OLD.expires_at)
    IS DISTINCT FROM ROW(NEW.id, NEW.user_id, NEW.item_id, NEW.item_title, NEW.cost, NEW.request_key, NEW.created_at, NEW.expires_at)
    OR NOT ((OLD.status = 'requested' AND NEW.status IN ('approved','cancelled','rejected','expired'))
      OR (OLD.status = 'approved' AND NEW.status = 'delivery_recorded' AND NEW.inventory_id = OLD.inventory_id)) THEN
    RAISE EXCEPTION 'Invalid VOLTA reward transition';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER reward_request_transition BEFORE UPDATE ON reward_requests
FOR EACH ROW EXECUTE FUNCTION volta_reward_transition();
--> statement-breakpoint
CREATE FUNCTION volta_reward_check_points() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM players WHERE user_id = NEW.user_id FOR UPDATE;
  IF NEW.kind IN ('reservation', 'release') AND NOT EXISTS (
    SELECT FROM reward_requests request
    WHERE request.user_id = NEW.user_id AND (
      (NEW.kind = 'reservation' AND NEW.reference = 'reserve:' || request.id::text AND NEW.delta = -request.cost AND request.status = 'requested')
      OR (NEW.kind = 'release' AND NEW.reference = 'release:' || request.id::text AND NEW.delta = request.cost
        AND request.status IN ('cancelled', 'rejected', 'expired') AND EXISTS (
          SELECT FROM reward_journal reserved WHERE reserved.user_id = NEW.user_id AND reserved.reference = 'reserve:' || request.id::text
        ))
    )
  ) THEN
    RAISE EXCEPTION 'VOLTA points movement does not match a redemption';
  END IF;
  IF COALESCE((SELECT sum(delta) FROM reward_journal WHERE user_id = NEW.user_id), 0) + NEW.delta NOT BETWEEN 0 AND 1000000000 THEN
    RAISE EXCEPTION 'VOLTA promotional points out of range';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER reward_points_range BEFORE INSERT ON reward_journal
FOR EACH ROW EXECUTE FUNCTION volta_reward_check_points();
