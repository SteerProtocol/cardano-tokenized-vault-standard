ALTER TABLE "metadata_cip68" ADD COLUMN IF NOT EXISTS "metadata_address_hex" text;--> statement-breakpoint
ALTER TABLE "vault_configs" ADD COLUMN IF NOT EXISTS "config_address_hex" text;
