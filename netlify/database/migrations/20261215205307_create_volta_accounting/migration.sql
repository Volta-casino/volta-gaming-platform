CREATE TYPE "volta_mode" AS ENUM('sandbox', 'live');--> statement-breakpoint
CREATE TYPE "volta_payment_kind" AS ENUM('deposit', 'withdrawal', 'refund');--> statement-breakpoint
CREATE TYPE "volta_payment_state" AS ENUM('requested', 'approved', 'pending', 'succeeded', 'failed', 'rejected');--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"actor" uuid,
	"mode" "volta_mode" NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"detail" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "audit_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "game_config" (
	"game" text,
	"mode" "volta_mode",
	"enabled" boolean NOT NULL,
	"maximum" bigint NOT NULL,
	CONSTRAINT "game_config_pkey" PRIMARY KEY("game","mode"),
	CONSTRAINT "game_config_range" CHECK ("maximum" between 100 and 10000)
);
--> statement-breakpoint
ALTER TABLE "game_config" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "journal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"mode" "volta_mode" NOT NULL,
	"reference" text NOT NULL,
	"kind" text NOT NULL,
	"available" bigint NOT NULL,
	"pending" bigint NOT NULL,
	"house" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "journal_balanced" CHECK ("available" + "pending" + "house" = 0)
);
--> statement-breakpoint
ALTER TABLE "journal" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"mode" "volta_mode" NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"kind" "volta_payment_kind" NOT NULL,
	"status" "volta_payment_state" DEFAULT 'requested'::"volta_payment_state" NOT NULL,
	"request_key" uuid NOT NULL,
	"parent_id" uuid,
	"destination" text,
	"provider_id" text,
	"checkout" text,
	"requested_by" uuid,
	"reviewed_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_amount" CHECK ("amount" > 0 and "currency" = 'USD')
);
--> statement-breakpoint
ALTER TABLE "payments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "players" (
	"user_id" uuid PRIMARY KEY,
	"email" text NOT NULL,
	"suspended" boolean DEFAULT false NOT NULL,
	"verification" text DEFAULT 'not_verified' NOT NULL,
	"age_verified" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "players" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "rounds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"mode" "volta_mode" NOT NULL,
	"game" text NOT NULL,
	"server_seed" text NOT NULL,
	"commitment" text NOT NULL,
	"client_seed" text,
	"stake" bigint DEFAULT 0 NOT NULL,
	"payout" bigint DEFAULT 0 NOT NULL,
	"selection" text,
	"outcome" jsonb,
	"ruleset" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "rounds" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "wallets" (
	"user_id" uuid,
	"mode" "volta_mode",
	"available" bigint DEFAULT 0 NOT NULL,
	"pending" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "wallets_pkey" PRIMARY KEY("user_id","mode"),
	CONSTRAINT "wallet_nonnegative" CHECK ("available" between 0 and 1000000000000 and "pending" between 0 and 1000000000000)
);
--> statement-breakpoint
ALTER TABLE "wallets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"mode" "volta_mode",
	"event_id" text,
	"payment_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_events_pkey" PRIMARY KEY("mode","event_id")
);
--> statement-breakpoint
ALTER TABLE "webhook_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "audit_time" ON "audit_log" ("mode","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "journal_reference" ON "journal" ("user_id","mode","reference");--> statement-breakpoint
CREATE INDEX "journal_mode_time" ON "journal" ("mode","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_request" ON "payments" ("user_id","mode","kind","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_provider" ON "payments" ("mode","provider_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_refund_once" ON "payments" ("parent_id") WHERE "kind" = 'refund' and "status" not in ('failed', 'rejected');--> statement-breakpoint
CREATE INDEX "payments_mode_time" ON "payments" ("mode","created_at");--> statement-breakpoint
CREATE INDEX "rounds_user_time" ON "rounds" ("user_id","mode","created_at");--> statement-breakpoint
CREATE INDEX "rounds_mode_time" ON "rounds" ("mode","settled_at");--> statement-breakpoint
ALTER TABLE "journal" ADD CONSTRAINT "journal_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "rounds" ADD CONSTRAINT "rounds_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "webhook_events" ADD CONSTRAINT "webhook_events_payment_id_payments_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id");--> statement-breakpoint
CREATE POLICY "audit_staff_read" ON "audit_log" AS PERMISSIVE FOR SELECT TO public USING (current_setting('volta.scope', true) = 'staff');--> statement-breakpoint
CREATE POLICY "audit_append" ON "audit_log" AS PERMISSIVE FOR INSERT TO public WITH CHECK ("audit_log"."actor" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "game_config_read" ON "game_config" AS PERMISSIVE FOR SELECT TO public USING (true);--> statement-breakpoint
CREATE POLICY "game_config_staff" ON "game_config" AS PERMISSIVE FOR ALL TO public USING (current_setting('volta.scope', true) = 'staff') WITH CHECK (current_setting('volta.scope', true) = 'staff');--> statement-breakpoint
CREATE POLICY "journal_scope" ON "journal" AS PERMISSIVE FOR ALL TO public USING ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider') WITH CHECK ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "payments_scope" ON "payments" AS PERMISSIVE FOR ALL TO public USING ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider') WITH CHECK ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "players_scope" ON "players" AS PERMISSIVE FOR ALL TO public USING ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider') WITH CHECK ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "rounds_scope" ON "rounds" AS PERMISSIVE FOR ALL TO public USING ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider') WITH CHECK ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "wallets_scope" ON "wallets" AS PERMISSIVE FOR ALL TO public USING ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider') WITH CHECK ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider');--> statement-breakpoint
CREATE POLICY "webhook_events_scope" ON "webhook_events" AS PERMISSIVE FOR ALL TO public USING (current_setting('volta.scope', true) = 'staff' or current_setting('volta.scope', true) = 'provider') WITH CHECK (current_setting('volta.scope', true) = 'provider');