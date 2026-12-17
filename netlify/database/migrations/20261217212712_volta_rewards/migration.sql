CREATE TABLE "reward_redemptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mode" "volta_mode" NOT NULL,
	"user_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"stock_id" uuid NOT NULL,
	"request_key" uuid NOT NULL,
	"cost" integer NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"approval_by" uuid,
	"fulfillment_ref" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reward_redemption_cost" CHECK ("cost" between 1 and 1000000),
	CONSTRAINT "reward_redemption_state" CHECK ("status" in ('requested','approved','fulfilled','cancelled','expired')),
	CONSTRAINT "reward_redemption_proof" CHECK (("status" not in ('approved','fulfilled') or "approval_by" is not null) and (("status" = 'fulfilled') = ("fulfillment_ref" is not null)))
);
--> statement-breakpoint
ALTER TABLE "reward_redemptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "reward_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mode" "volta_mode" NOT NULL,
	"title" text NOT NULL,
	"supplier" text NOT NULL,
	"cost" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reward_cost_bounds" CHECK ("cost" between 1 and 1000000)
);
--> statement-breakpoint
ALTER TABLE "reward_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "reward_points" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mode" "volta_mode" NOT NULL,
	"user_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"delta" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reward_delta_bounds" CHECK ("delta" between -1000000 and 1000000 and "delta" <> 0)
);
--> statement-breakpoint
ALTER TABLE "reward_points" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "reward_stock" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"mode" "volta_mode" NOT NULL,
	"item_id" uuid NOT NULL,
	"supplier_ref" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"reserved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "reward_stock" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "reward_request_once" ON "reward_redemptions" ("mode","user_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "reward_stock_once" ON "reward_redemptions" ("stock_id") WHERE "status" not in ('cancelled','expired');--> statement-breakpoint
CREATE UNIQUE INDEX "reward_fulfillment_once" ON "reward_redemptions" ("mode","fulfillment_ref");--> statement-breakpoint
CREATE INDEX "reward_redemption_owner_time" ON "reward_redemptions" ("mode","user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "reward_points_reference" ON "reward_points" ("mode","user_id","reference");--> statement-breakpoint
CREATE UNIQUE INDEX "reward_stock_reference" ON "reward_stock" ("mode","supplier_ref");--> statement-breakpoint
CREATE INDEX "reward_stock_item_expiry" ON "reward_stock" ("mode","item_id","expires_at");--> statement-breakpoint
ALTER TABLE "reward_redemptions" ADD CONSTRAINT "reward_redemptions_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "reward_redemptions" ADD CONSTRAINT "reward_redemptions_item_id_reward_items_id_fkey" FOREIGN KEY ("item_id") REFERENCES "reward_items"("id");--> statement-breakpoint
ALTER TABLE "reward_redemptions" ADD CONSTRAINT "reward_redemptions_stock_id_reward_stock_id_fkey" FOREIGN KEY ("stock_id") REFERENCES "reward_stock"("id");--> statement-breakpoint
ALTER TABLE "reward_points" ADD CONSTRAINT "reward_points_user_id_players_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "players"("user_id");--> statement-breakpoint
ALTER TABLE "reward_stock" ADD CONSTRAINT "reward_stock_item_id_reward_items_id_fkey" FOREIGN KEY ("item_id") REFERENCES "reward_items"("id");--> statement-breakpoint
CREATE POLICY "reward_redemptions_read" ON "reward_redemptions" AS PERMISSIVE FOR SELECT TO public USING (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and (current_setting('volta.scope', true) = 'rewards-admin' or (current_setting('volta.scope', true) = 'rewards-player' and user_id = nullif(current_setting('volta.actor', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "reward_redemptions_create" ON "reward_redemptions" AS PERMISSIVE FOR INSERT TO public WITH CHECK (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and (current_setting('volta.scope', true) = 'rewards-admin' or (current_setting('volta.scope', true) = 'rewards-player' and user_id = nullif(current_setting('volta.actor', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "reward_redemptions_change" ON "reward_redemptions" AS PERMISSIVE FOR UPDATE TO public USING (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and (current_setting('volta.scope', true) = 'rewards-admin' or (current_setting('volta.scope', true) = 'rewards-player' and user_id = nullif(current_setting('volta.actor', true), '')::uuid))) WITH CHECK (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and (current_setting('volta.scope', true) = 'rewards-admin' or (current_setting('volta.scope', true) = 'rewards-player' and user_id = nullif(current_setting('volta.actor', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "reward_items_read" ON "reward_items" AS PERMISSIVE FOR SELECT TO public USING (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and (current_setting('volta.scope', true) = 'rewards-admin' or current_setting('volta.scope', true) = 'rewards-player'));--> statement-breakpoint
CREATE POLICY "reward_items_create" ON "reward_items" AS PERMISSIVE FOR INSERT TO public WITH CHECK (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and current_setting('volta.scope', true) = 'rewards-admin');--> statement-breakpoint
CREATE POLICY "reward_points_read" ON "reward_points" AS PERMISSIVE FOR SELECT TO public USING (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and (current_setting('volta.scope', true) = 'rewards-admin' or (current_setting('volta.scope', true) = 'rewards-player' and user_id = nullif(current_setting('volta.actor', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "reward_points_post" ON "reward_points" AS PERMISSIVE FOR INSERT TO public WITH CHECK (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and (current_setting('volta.scope', true) = 'rewards-admin' or (current_setting('volta.scope', true) = 'rewards-player' and user_id = nullif(current_setting('volta.actor', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "reward_stock_read" ON "reward_stock" AS PERMISSIVE FOR SELECT TO public USING (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and (current_setting('volta.scope', true) = 'rewards-admin' or current_setting('volta.scope', true) = 'rewards-player'));--> statement-breakpoint
CREATE POLICY "reward_stock_create" ON "reward_stock" AS PERMISSIVE FOR INSERT TO public WITH CHECK (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and current_setting('volta.scope', true) = 'rewards-admin');--> statement-breakpoint
CREATE POLICY "reward_stock_reserve" ON "reward_stock" AS PERMISSIVE FOR UPDATE TO public USING (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and (current_setting('volta.scope', true) = 'rewards-admin' or current_setting('volta.scope', true) = 'rewards-player')) WITH CHECK (mode::text = current_setting('volta.reward_mode', true) and nullif(current_setting('volta.actor', true), '')::uuid is not null and (current_setting('volta.scope', true) = 'rewards-admin' or current_setting('volta.scope', true) = 'rewards-player'));