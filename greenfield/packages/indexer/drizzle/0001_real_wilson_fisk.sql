ALTER TABLE "claims" ADD COLUMN IF NOT EXISTS "utxo_value_json" text;--> statement-breakpoint
ALTER TABLE "claims" ADD COLUMN IF NOT EXISTS "raw_datum_cbor" text;--> statement-breakpoint
ALTER TABLE "vault_states" ADD COLUMN IF NOT EXISTS "state_address_hex" text;--> statement-breakpoint
ALTER TABLE "vault_states" ADD COLUMN IF NOT EXISTS "state_assets_json" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_nav_snapshots_vault_slot" ON "nav_snapshots" USING btree ("vault_id","as_of_slot","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_nav_snapshots_vault_inv_slot" ON "nav_snapshots" USING btree ("vault_id","invalidated_slot","as_of_slot");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_nav_snapshots_vault_basis" ON "nav_snapshots" USING btree ("vault_id","basis_kind","basis_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_vault_configs_utxo" ON "vault_configs" USING btree ("utxo_tx_id","utxo_index");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_vault_states_utxo" ON "vault_states" USING btree ("utxo_tx_id","utxo_index");
