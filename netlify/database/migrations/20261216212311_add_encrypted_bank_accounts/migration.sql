CREATE TABLE "bank_accounts" (
	"id" uuid PRIMARY KEY,
	"owner_id" uuid,
	"mode" "volta_mode" NOT NULL,
	"method" text NOT NULL,
	"label" text NOT NULL,
	"mask" text NOT NULL,
	"envelope" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_accounts_method" CHECK ("method" in ('bank', 'upi') and ("owner_id" is not null or "method" = 'bank')),
	CONSTRAINT "bank_accounts_primary_admin_bank" CHECK (not "is_primary" or ("owner_id" is null and "method" = 'bank')),
	CONSTRAINT "bank_accounts_revision" CHECK ("revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "bank_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bank_accounts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "bank_rate_limits" (
	"actor_id" uuid PRIMARY KEY,
	"bucket" integer NOT NULL,
	"attempts" integer NOT NULL,
	CONSTRAINT "bank_rate_limits_attempts" CHECK ("attempts" between 1 and 12)
);
--> statement-breakpoint
ALTER TABLE "bank_rate_limits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bank_rate_limits" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "bank_verifications" (
	"account_id" uuid,
	"revision" integer,
	"requested_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_verifications_pkey" PRIMARY KEY("account_id","revision")
);
--> statement-breakpoint
ALTER TABLE "bank_verifications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "bank_verifications" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payments" ALTER COLUMN "currency" SET DEFAULT 'INR';--> statement-breakpoint
CREATE INDEX "bank_accounts_owner" ON "bank_accounts" ("mode","owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bank_accounts_primary" ON "bank_accounts" ("mode") WHERE "is_primary";--> statement-breakpoint
ALTER TABLE "bank_verifications" ADD CONSTRAINT "bank_verifications_account_id_bank_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "bank_accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "payments" DROP CONSTRAINT "payments_amount", ADD CONSTRAINT "payments_amount" CHECK ("amount" > 0 and (("mode" = 'sandbox' and "currency" = 'USD') or ("mode" = 'live' and "currency" = 'INR')));--> statement-breakpoint
CREATE POLICY "bank_accounts_write" ON "bank_accounts" AS PERMISSIVE FOR ALL TO public USING ("bank_accounts"."mode"::text = current_setting('volta.bank_mode', true) and ((current_setting('volta.scope', true) = 'bank-admin' and nullif(current_setting('volta.actor', true), '')::uuid is not null and "bank_accounts"."owner_id" is null) or (current_setting('volta.scope', true) = 'bank-player' and "bank_accounts"."owner_id" = nullif(current_setting('volta.actor', true), '')::uuid))) WITH CHECK ("bank_accounts"."mode"::text = current_setting('volta.bank_mode', true) and ((current_setting('volta.scope', true) = 'bank-admin' and nullif(current_setting('volta.actor', true), '')::uuid is not null and "bank_accounts"."owner_id" is null) or (current_setting('volta.scope', true) = 'bank-player' and "bank_accounts"."owner_id" = nullif(current_setting('volta.actor', true), '')::uuid)));--> statement-breakpoint
CREATE POLICY "bank_accounts_admin_read" ON "bank_accounts" AS PERMISSIVE FOR SELECT TO public USING ("bank_accounts"."mode"::text = current_setting('volta.bank_mode', true) and current_setting('volta.scope', true) = 'bank-admin' and nullif(current_setting('volta.actor', true), '')::uuid is not null);--> statement-breakpoint
CREATE POLICY "bank_rate_limits_own" ON "bank_rate_limits" AS PERMISSIVE FOR ALL TO public USING ("bank_rate_limits"."actor_id" = nullif(current_setting('volta.actor', true), '')::uuid and (current_setting('volta.scope', true) = 'bank-admin' and nullif(current_setting('volta.actor', true), '')::uuid is not null or current_setting('volta.scope', true) = 'bank-player')) WITH CHECK ("bank_rate_limits"."actor_id" = nullif(current_setting('volta.actor', true), '')::uuid and (current_setting('volta.scope', true) = 'bank-admin' and nullif(current_setting('volta.actor', true), '')::uuid is not null or current_setting('volta.scope', true) = 'bank-player'));--> statement-breakpoint
CREATE POLICY "bank_verifications_read" ON "bank_verifications" AS PERMISSIVE FOR SELECT TO public USING (exists (select 1 from bank_accounts where id = "bank_verifications"."account_id"));--> statement-breakpoint
CREATE POLICY "bank_verifications_request" ON "bank_verifications" AS PERMISSIVE FOR INSERT TO public WITH CHECK ("bank_verifications"."requested_by" = nullif(current_setting('volta.actor', true), '')::uuid and exists (
    select 1 from bank_accounts where id = "bank_verifications"."account_id" and bank_accounts.revision = "bank_verifications"."revision" and
    ((current_setting('volta.scope', true) = 'bank-admin' and nullif(current_setting('volta.actor', true), '')::uuid is not null and owner_id is null) or (current_setting('volta.scope', true) = 'bank-player' and owner_id = nullif(current_setting('volta.actor', true), '')::uuid))));
