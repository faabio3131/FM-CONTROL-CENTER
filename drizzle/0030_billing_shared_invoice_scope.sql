-- Cross-product invariants only. Do not rewrite historical plans or provider records.
-- Inconsistent legacy references fail migration rather than silently reassigning invoices.
CREATE UNIQUE INDEX "fmcc_billing_invoice_scope_gateway_uq" ON "fmcc_billing_invoice" ("tenant_id", "id", "gateway_account_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_billing_invoice_scope_product_uq" ON "fmcc_billing_invoice" ("tenant_id", "id", "product_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "fmcc_billing_invoice_scope_product_gateway_uq" ON "fmcc_billing_invoice" ("tenant_id", "id", "product_id", "gateway_account_id");
--> statement-breakpoint
ALTER TABLE "fmcc_billing_provider_payment" ADD CONSTRAINT "fmcc_billing_payment_invoice_gateway_fk" FOREIGN KEY ("tenant_id", "invoice_id", "gateway_account_id") REFERENCES "fmcc_billing_invoice" ("tenant_id", "id", "gateway_account_id");
--> statement-breakpoint
ALTER TABLE "fmcc_billing_command_request" ADD CONSTRAINT "fmcc_billing_command_invoice_product_fk" FOREIGN KEY ("tenant_id", "result_invoice_id", "product_id") REFERENCES "fmcc_billing_invoice" ("tenant_id", "id", "product_id");
--> statement-breakpoint
ALTER TABLE "fmcc_billing_iron_issue_claim" ADD CONSTRAINT "fmcc_iron_issue_invoice_scope_fk" FOREIGN KEY ("tenant_id", "invoice_id", "product_id", "gateway_account_id") REFERENCES "fmcc_billing_invoice" ("tenant_id", "id", "product_id", "gateway_account_id");
--> statement-breakpoint
ALTER TABLE "fmcc_billing_vende_license_outbox" ADD CONSTRAINT "fmcc_vende_license_outbox_invoice_scope_fk" FOREIGN KEY ("tenant_id", "invoice_id", "product_id", "subscription_id") REFERENCES "fmcc_billing_invoice" ("tenant_id", "id", "product_id", "subscription_id");
