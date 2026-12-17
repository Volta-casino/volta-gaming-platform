CREATE TABLE "pay_accounts" (
	"user_id" uuid PRIMARY KEY,
	"currency" text DEFAULT 'INR' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pay_accounts_inr_only" CHECK ("currency" = 'INR')
);
--> statement-breakpoint
ALTER TABLE "pay_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "reward_catalogue" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"title" text NOT NULL,
	"supplier" text NOT NULL,
	"cost" integer NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reward_cost_range" CHECK ("cost" between 1 and 1000000)
);
--> statement-breakpoint
ALTER TABLE "reward_catalogue" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "reward_inventory" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"item_id" uuid NOT NULL,
	"supplier_reference" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "reward_inventory" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "reward_journal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"kind" text NOT NULL,
	"delta" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reward_journal_delta" CHECK (("kind" in ('achievement','release') and "delta" between 1 and 1000000)
    or ("kind" = 'reservation' and "delta" between -1000000 and -1))
);
--> statement-breakpoint
ALTER TABLE "reward_journal" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "reward_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"item_title" text NOT NULL,
	"cost" integer NOT NULL,
	"request_key" uuid NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"inventory_id" uuid,
	"delivery_reference" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reward_request_cost" CHECK ("cost" between 1 and 1000000),
	CONSTRAINT "reward_request_state" CHECK (("status" in ('requested','cancelled','expired','rejected') and "inventory_id" is null and "delivery_reference" is null)
    or ("status" = 'approved' and "inventory_id" is not null and "delivery_reference" is null)
    or ("status" = 'delivery_recorded' and "inventory_id" is not null and "delivery_reference" is not null))
);
--> statement-breakpoint
ALTER TABLE "reward_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "reward_inventory_source" ON "reward_inventory" ("item_id","supplier_reference");--> statement-breakpoint
CREATE INDEX "reward_inventory_pick" ON "reward_inventory" ("item_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "reward_journal_reference" ON "reward_journal" ("user_id","reference");--> statement-breakpoint
CREATE INDEX "reward_journal_user_time" ON "reward_journal" ("user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "reward_request_key" ON "reward_requests" ("user_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "reward_reserved_unit" ON "reward_requests" ("inventory_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reward_delivery_reference" ON "reward_requests" ("item_id","delivery_reference");--> statement-breakpoint
CREATE INDEX "reward_requests_user_time" ON "reward_requests" ("user_id","created_at");--> statement-breakpoint
ALTER TABLE "pay_accounts" ADD CONSTRAINT "pay_accounts_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "reward_inventory" ADD CONSTRAINT "reward_inventory_item_id_reward_catalogue_id_fkey" FOREIGN KEY ("item_id") REFERENCES "reward_catalogue"("id");--> statement-breakpoint
ALTER TABLE "reward_journal" ADD CONSTRAINT "reward_journal_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "reward_requests" ADD CONSTRAINT "reward_requests_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "reward_requests" ADD CONSTRAINT "reward_requests_item_id_reward_catalogue_id_fkey" FOREIGN KEY ("item_id") REFERENCES "reward_catalogue"("id");--> statement-breakpoint
ALTER TABLE "reward_requests" ADD CONSTRAINT "reward_requests_inventory_id_reward_inventory_id_fkey" FOREIGN KEY ("inventory_id") REFERENCES "reward_inventory"("id");--> statement-breakpoint
CREATE POLICY "pay_accounts_read" ON "pay_accounts" AS PERMISSIVE FOR SELECT TO public USING ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff');--> statement-breakpoint
CREATE POLICY "pay_accounts_create" ON "pay_accounts" AS PERMISSIVE FOR INSERT TO public WITH CHECK ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "reward_catalogue_staff" ON "reward_catalogue" AS PERMISSIVE FOR ALL TO public USING (current_setting('volta.scope', true) = 'staff') WITH CHECK (current_setting('volta.scope', true) = 'staff');--> statement-breakpoint
CREATE POLICY "reward_catalogue_active" ON "reward_catalogue" AS PERMISSIVE FOR SELECT TO public USING (nullif(current_setting('volta.actor', true), '')::uuid is not null and "reward_catalogue"."enabled");--> statement-breakpoint
CREATE POLICY "reward_inventory_staff" ON "reward_inventory" AS PERMISSIVE FOR ALL TO public USING (current_setting('volta.scope', true) = 'staff') WITH CHECK (current_setting('volta.scope', true) = 'staff');--> statement-breakpoint
CREATE POLICY "reward_journal_read" ON "reward_journal" AS PERMISSIVE FOR SELECT TO public USING ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff');--> statement-breakpoint
CREATE POLICY "reward_journal_post" ON "reward_journal" AS PERMISSIVE FOR INSERT TO public WITH CHECK (current_setting('volta.scope', true) = 'staff' or ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid and "reward_journal"."kind" in ('reservation','release')));--> statement-breakpoint
CREATE POLICY "reward_requests_read" ON "reward_requests" AS PERMISSIVE FOR SELECT TO public USING ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid or current_setting('volta.scope', true) = 'staff');--> statement-breakpoint
CREATE POLICY "reward_requests_staff" ON "reward_requests" AS PERMISSIVE FOR ALL TO public USING (current_setting('volta.scope', true) = 'staff') WITH CHECK (current_setting('volta.scope', true) = 'staff');--> statement-breakpoint
CREATE POLICY "reward_request_create" ON "reward_requests" AS PERMISSIVE FOR INSERT TO public WITH CHECK ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid and "reward_requests"."status" = 'requested');--> statement-breakpoint
CREATE POLICY "reward_request_cancel" ON "reward_requests" AS PERMISSIVE FOR UPDATE TO public USING ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid and "reward_requests"."status" = 'requested') WITH CHECK ("user_id" = nullif(current_setting('volta.actor', true), '')::uuid and "reward_requests"."status" = 'cancelled');