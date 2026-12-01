import { test, expect } from "@playwright/test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { AtendeLicensePreflightPanel } from "../src/app/dashboard/products/[productId]/billing/atende-license-preflight-panel";

const origin = "https://c04-preflight.example.test";
const productId = "11111111-1111-4111-8111-111111111111";
const subscriptionId = "22222222-2222-4222-8222-222222222222";
const invoiceId = "33333333-3333-4333-8333-333333333333";
const selection = `${subscriptionId}.${invoiceId}`;
type Props = ComponentProps<typeof AtendeLicensePreflightPanel>;
const candidates: NonNullable<Props["candidates"]> = {
  authority: "fmcc_billing_invoice_and_subscription", limit: 50, truncated: true,
  items: [{ subscriptionId, invoiceId, planCode: "BASIC_MONTHLY", invoiceStatus: "paid", externalTenantId: "local-company" }],
};
const report: NonNullable<Props["report"]> = {
  schema: "fmcc.atendevendeia-license-preflight.v1", verdict: "incomplete", diagnosticOnly: true,
  deliveryEligible: false, licenseGranted: false, financialSettlementVerified: false,
  scope: { productId, subscriptionId, invoiceId }, binding: null,
  checks: [{ code: "commercial_invoice", status: "observed" }, { code: "canonical_settlement", status: "not_proven" }],
};
const css = readFileSync("src/app/globals.css", "utf8");

test("diagnóstico usa somente GET e encaminha ao único controle de licenças", async ({ page }) => {
  const requests: { method: string; url: string }[] = [];
  await page.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    requests.push({ method: request.method(), url: request.url() });
    if (request.method() !== "GET") return route.abort();
    const selected = url.searchParams.get("c04Selection") === selection;
    const html = renderToStaticMarkup(createElement(AtendeLicensePreflightPanel, {
      productId, candidates, report: selected ? report : null, selected: selected ? selection : undefined, error: null,
    }));
    await route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><main class="dashboard-shell">${html}</main></body></html>` });
  });
  await page.goto(`${origin}/dashboard/products/${productId}/billing`);
  await page.getByLabel("Fatura e assinatura").selectOption(selection);
  await page.getByRole("button", { name: "Verificar vínculos" }).click();
  await expect(page).toHaveURL(`${origin}/dashboard/products/${productId}/billing?c04Selection=${selection}`);
  await expect(page.getByRole("status")).toHaveText("Diagnóstico concluído. Nenhuma licença foi concedida.");
  await expect(page.getByText("Não verificado nesta consulta", { exact: true })).toBeVisible();
  await expect(page.getByText("não altera nem substitui essa evidência", { exact: false })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await page.getByRole("link", { name: "Abrir controle de licenças" }).click();
  await expect(page).toHaveURL(`${origin}/dashboard/products/${productId}/billing/licenses`);
  expect(requests.every(request => request.method === "GET")).toBe(true);
  expect(requests.some(request => new URL(request.url).pathname.startsWith("/api/"))).toBe(false);
});
