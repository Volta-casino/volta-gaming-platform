CREATE TYPE "volta_upi_order_state" AS ENUM('created', 'pending', 'paid', 'failed', 'expired', 'refund_requested', 'refund_approved', 'partially_refunded', 'refunded', 'cancelled');--> statement-breakpoint
CREATE TYPE "volta_upi_payout_state" AS ENUM('pending', 'processing', 'succeeded', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "volta_upi_refund_state" AS ENUM('requested', 'approved', 'rejected', 'processing', 'succeeded', 'failed', 'cancelled');--> statement-breakpoint
CREATE TABLE "payment_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"mode" "volta_mode" NOT NULL,
	"order_id" uuid NOT NULL,
	"refund_id" uuid,
	"reference" text NOT NULL,
	"kind" text NOT NULL,
	"available" bigint NOT NULL,
	"clearing" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_ledger_balanced" CHECK ("available" + "clearing" = 0 and "available" <> 0),
	CONSTRAINT "payment_ledger_kind" CHECK ("kind" in ('non_gaming_payment', 'non_gaming_refund'))
);
--> statement-breakpoint
ALTER TABLE "payment_ledger" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"mode" "volta_mode" NOT NULL,
	"purpose" text DEFAULT 'non_gaming_purchase' NOT NULL,
	"provider" text DEFAULT 'cashfree' NOT NULL,
	"provider_order_id" text NOT NULL,
	"provider_session_id" text,
	"amount" bigint NOT NULL,
	"currency" text DEFAULT 'INR' NOT NULL,
	"status" "volta_upi_order_state" DEFAULT 'created'::"volta_upi_order_state" NOT NULL,
	"request_key" uuid NOT NULL,
	"channel" text,
	"upi_intent" text,
	"qr_image" text,
	"provider_payment_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_orders_purpose" CHECK ("purpose" = 'non_gaming_purchase'),
	CONSTRAINT "payment_orders_currency" CHECK ("currency" = 'INR'),
	CONSTRAINT "payment_orders_amount" CHECK ((("mode" = 'sandbox' and "amount" between 100 and 10000000) or ("mode" = 'live' and "amount" between 50000 and 10000000))),
	CONSTRAINT "payment_orders_channel" CHECK ("channel" is null or "channel" in ('qrcode', 'intent'))
);
--> statement-breakpoint
ALTER TABLE "payment_orders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment_payouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"refund_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"mode" "volta_mode" NOT NULL,
	"provider" text DEFAULT 'cashfree' NOT NULL,
	"merchant_refund_id" text NOT NULL,
	"provider_refund_id" text,
	"amount" bigint NOT NULL,
	"currency" text DEFAULT 'INR' NOT NULL,
	"status" "volta_upi_payout_state" DEFAULT 'pending'::"volta_upi_payout_state" NOT NULL,
	"idempotency_key" text NOT NULL,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "payment_payouts_currency" CHECK ("currency" = 'INR'),
	CONSTRAINT "payment_payouts_amount" CHECK ("amount" between 1 and 10000000)
);
--> statement-breakpoint
ALTER TABLE "payment_payouts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"order_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"mode" "volta_mode" NOT NULL,
	"receipt_no" text NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text DEFAULT 'INR' NOT NULL,
	"provider_payment_id" text NOT NULL,
	"paid_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_receipts_currency" CHECK ("currency" = 'INR'),
	CONSTRAINT "payment_receipts_amount" CHECK ("amount" between 100 and 10000000)
);
--> statement-breakpoint
ALTER TABLE "payment_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment_refunds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"order_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"mode" "volta_mode" NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text DEFAULT 'INR' NOT NULL,
	"status" "volta_upi_refund_state" DEFAULT 'requested'::"volta_upi_refund_state" NOT NULL,
	"reason" text NOT NULL,
	"request_key" uuid NOT NULL,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"merchant_refund_id" text,
	"provider_refund_id" text,
	"provider_status" text,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_refunds_currency" CHECK ("currency" = 'INR'),
	CONSTRAINT "payment_refunds_amount" CHECK ("amount" between 1 and 10000000),
	CONSTRAINT "payment_refunds_reason" CHECK (length("reason") between 3 and 500)
);
--> statement-breakpoint
ALTER TABLE "payment_refunds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment_settings" (
	"id" integer PRIMARY KEY DEFAULT 1,
	"processing_enabled" boolean DEFAULT false NOT NULL,
	"live_processing_enabled" boolean DEFAULT false NOT NULL,
	"provider" text DEFAULT 'cashfree' NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_settings_singleton" CHECK ("id" = 1)
);
--> statement-breakpoint
ALTER TABLE "payment_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payment_webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mode" "volta_mode" NOT NULL,
	"provider" text DEFAULT 'cashfree' NOT NULL,
	"event_key" text NOT NULL,
	"event_type" text NOT NULL,
	"provider_order_id" text,
	"provider_payment_id" text,
	"signature_verified" boolean DEFAULT true NOT NULL,
	"outcome" text NOT NULL,
	"summary" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "payment_webhook_events_outcome" CHECK ("outcome" in ('processed', 'ignored', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "payment_webhook_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_ledger_reference" ON "payment_ledger" ("user_id","mode","reference");--> statement-breakpoint
CREATE INDEX "payment_ledger_user_time" ON "payment_ledger" ("user_id","mode","created_at");--> statement-breakpoint
CREATE INDEX "payment_ledger_mode_time" ON "payment_ledger" ("mode","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_request" ON "payment_orders" ("user_id","mode","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_provider_order" ON "payment_orders" ("mode","provider_order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_orders_provider_payment" ON "payment_orders" ("mode","provider_payment_id") WHERE "provider_payment_id" is not null;--> statement-breakpoint
CREATE INDEX "payment_orders_user_time" ON "payment_orders" ("user_id","mode","created_at");--> statement-breakpoint
CREATE INDEX "payment_orders_mode_status" ON "payment_orders" ("mode","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_payouts_refund" ON "payment_payouts" ("refund_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_payouts_merchant" ON "payment_payouts" ("merchant_refund_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_payouts_idempotency" ON "payment_payouts" ("idempotency_key");--> statement-breakpoint
CREATE INDEX "payment_payouts_mode_status" ON "payment_payouts" ("mode","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_receipts_order" ON "payment_receipts" ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_receipts_number" ON "payment_receipts" ("receipt_no");--> statement-breakpoint
CREATE INDEX "payment_receipts_mode_time" ON "payment_receipts" ("mode","paid_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_refunds_request" ON "payment_refunds" ("user_id","mode","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_refunds_merchant" ON "payment_refunds" ("merchant_refund_id") WHERE "merchant_refund_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_refunds_active" ON "payment_refunds" ("order_id") WHERE "status" in ('requested', 'approved', 'processing', 'succeeded');--> statement-breakpoint
CREATE INDEX "payment_refunds_mode_status" ON "payment_refunds" ("mode","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_webhook_events_key" ON "payment_webhook_events" ("provider","event_key");--> statement-breakpoint
CREATE INDEX "payment_webhook_events_mode_time" ON "payment_webhook_events" ("mode","created_at");--> statement-breakpoint
ALTER TABLE "payment_ledger" ADD CONSTRAINT "payment_ledger_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "payment_ledger" ADD CONSTRAINT "payment_ledger_order_id_payment_orders_id_fkey" FOREIGN KEY ("order_id") REFERENCES "payment_orders"("id");--> statement-breakpoint
ALTER TABLE "payment_ledger" ADD CONSTRAINT "payment_ledger_refund_id_payment_refunds_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "payment_refunds"("id");--> statement-breakpoint
ALTER TABLE "payment_orders" ADD CONSTRAINT "payment_orders_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "payment_payouts" ADD CONSTRAINT "payment_payouts_refund_id_payment_refunds_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "payment_refunds"("id");--> statement-breakpoint
ALTER TABLE "payment_payouts" ADD CONSTRAINT "payment_payouts_order_id_payment_orders_id_fkey" FOREIGN KEY ("order_id") REFERENCES "payment_orders"("id");--> statement-breakpoint
ALTER TABLE "payment_payouts" ADD CONSTRAINT "payment_payouts_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "payment_receipts" ADD CONSTRAINT "payment_receipts_order_id_payment_orders_id_fkey" FOREIGN KEY ("order_id") REFERENCES "payment_orders"("id");--> statement-breakpoint
ALTER TABLE "payment_receipts" ADD CONSTRAINT "payment_receipts_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_order_id_payment_orders_id_fkey" FOREIGN KEY ("order_id") REFERENCES "payment_orders"("id");--> statement-breakpoint
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
CREATE POLICY "payment_ledger_read" ON "payment_ledger" AS PERMISSIVE FOR SELECT TO public USING ("payment_ledger"."user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "payment_ledger_append" ON "payment_ledger" AS PERMISSIVE FOR INSERT TO public WITH CHECK (current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "payment_orders_scope" ON "payment_orders" AS PERMISSIVE FOR ALL TO public USING ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider') WITH CHECK ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "payment_payouts_read" ON "payment_payouts" AS PERMISSIVE FOR SELECT TO public USING ("payment_payouts"."user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "payment_payouts_write" ON "payment_payouts" AS PERMISSIVE FOR ALL TO public USING (current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider') WITH CHECK (current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "payment_receipts_read" ON "payment_receipts" AS PERMISSIVE FOR SELECT TO public USING ("payment_receipts"."user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "payment_receipts_append" ON "payment_receipts" AS PERMISSIVE FOR INSERT TO public WITH CHECK (current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "payment_refunds_scope" ON "payment_refunds" AS PERMISSIVE FOR ALL TO public USING ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider') WITH CHECK ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "payment_settings_read" ON "payment_settings" AS PERMISSIVE FOR SELECT TO public USING (true);--> statement-breakpoint
CREATE POLICY "payment_settings_write" ON "payment_settings" AS PERMISSIVE FOR ALL TO public USING (current_setting('volta.scope', true) = 'staff') WITH CHECK (current_setting('volta.scope', true) = 'staff');--> statement-breakpoint
CREATE POLICY "payment_webhook_events_read" ON "payment_webhook_events" AS PERMISSIVE FOR SELECT TO public USING (current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "payment_webhook_events_write" ON "payment_webhook_events" AS PERMISSIVE FOR ALL TO public USING (current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider') WITH CHECK (current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');
--> statement-breakpoint
INSERT INTO "payment_settings" ("id", "processing_enabled", "live_processing_enabled", "provider") VALUES (1, false, false, 'cashfree') ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint
ALTER TABLE "payment_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_orders" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_refunds" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_payouts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_ledger" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_receipts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_webhook_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TRIGGER payment_ledger_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON payment_ledger
FOR EACH STATEMENT EXECUTE FUNCTION volta_reject_history_change();--> statement-breakpoint
CREATE TRIGGER payment_receipts_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON payment_receipts
FOR EACH STATEMENT EXECUTE FUNCTION volta_reject_history_change();--> statement-breakpoint
CREATE FUNCTION volta_reject_unapproved_live_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mode = 'live' AND coalesce(current_setting('volta.live_processing', true), '') <> 'approved' THEN
    RAISE EXCEPTION 'VOLTA live payment processing is not approved';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER payment_orders_live_guard BEFORE INSERT OR UPDATE ON payment_orders
FOR EACH ROW EXECUTE FUNCTION volta_reject_unapproved_live_payment();--> statement-breakpoint
CREATE TRIGGER payment_refunds_live_guard BEFORE INSERT OR UPDATE ON payment_refunds
FOR EACH ROW EXECUTE FUNCTION volta_reject_unapproved_live_payment();--> statement-breakpoint
CREATE TRIGGER payment_payouts_live_guard BEFORE INSERT OR UPDATE ON payment_payouts
FOR EACH ROW EXECUTE FUNCTION volta_reject_unapproved_live_payment();--> statement-breakpoint
CREATE TRIGGER payment_ledger_live_guard BEFORE INSERT ON payment_ledger
FOR EACH ROW EXECUTE FUNCTION volta_reject_unapproved_live_payment();--> statement-breakpoint
CREATE TRIGGER payment_receipts_live_guard BEFORE INSERT ON payment_receipts
FOR EACH ROW EXECUTE FUNCTION volta_reject_unapproved_live_payment();--> statement-breakpoint
CREATE TRIGGER payment_webhook_events_live_guard BEFORE INSERT OR UPDATE ON payment_webhook_events
FOR EACH ROW EXECUTE FUNCTION volta_reject_unapproved_live_payment();--> statement-breakpoint
CREATE FUNCTION volta_guard_payment_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.user_id <> OLD.user_id OR NEW.mode <> OLD.mode OR NEW.provider <> OLD.provider OR NEW.provider_order_id <> OLD.provider_order_id
     OR NEW.amount <> OLD.amount OR NEW.currency <> OLD.currency OR NEW.purpose <> OLD.purpose OR NEW.request_key <> OLD.request_key THEN
    RAISE EXCEPTION 'VOLTA payment order identity is immutable';
  END IF;
  IF OLD.status = 'paid' AND NEW.status NOT IN ('paid', 'refund_requested', 'refund_approved', 'partially_refunded', 'refunded') THEN
    RAISE EXCEPTION 'VOLTA settled payment cannot be reverted';
  END IF;
  IF OLD.provider_payment_id IS NOT NULL AND NEW.provider_payment_id IS NOT NULL AND NEW.provider_payment_id <> OLD.provider_payment_id THEN
    RAISE EXCEPTION 'VOLTA provider payment identity is immutable';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER payment_orders_immutable BEFORE UPDATE ON payment_orders
FOR EACH ROW EXECUTE FUNCTION volta_guard_payment_order();--> statement-breakpoint
CREATE FUNCTION volta_guard_payment_refund() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.order_id <> OLD.order_id OR NEW.user_id <> OLD.user_id OR NEW.mode <> OLD.mode OR NEW.amount <> OLD.amount OR NEW.currency <> OLD.currency THEN
    RAISE EXCEPTION 'VOLTA refund identity is immutable';
  END IF;
  IF OLD.status = 'succeeded' AND NEW.status <> 'succeeded' THEN
    RAISE EXCEPTION 'VOLTA completed refund cannot be reverted';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER payment_refunds_immutable BEFORE UPDATE ON payment_refunds
FOR EACH ROW EXECUTE FUNCTION volta_guard_payment_refund();--> statement-breakpoint
CREATE FUNCTION volta_guard_payment_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  order_amount bigint;
  posted bigint;
BEGIN
  SELECT amount INTO order_amount FROM payment_orders WHERE id = NEW.order_id;
  IF order_amount IS NULL THEN
    RAISE EXCEPTION 'VOLTA payment ledger requires a non-gaming order';
  END IF;
  IF NEW.kind = 'non_gaming_payment' THEN
    IF NEW.available <> order_amount OR NEW.clearing <> -order_amount THEN
      RAISE EXCEPTION 'VOLTA payment posting does not match the order amount';
    END IF;
  ELSIF NEW.kind = 'non_gaming_refund' THEN
    SELECT coalesce(-sum(available), 0) INTO posted FROM payment_ledger WHERE order_id = NEW.order_id AND kind = 'non_gaming_refund';
    IF posted - NEW.available > order_amount THEN
      RAISE EXCEPTION 'VOLTA refund postings cannot exceed the settled order';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER payment_ledger_guard BEFORE INSERT ON payment_ledger
FOR EACH ROW EXECUTE FUNCTION volta_guard_payment_ledger();
