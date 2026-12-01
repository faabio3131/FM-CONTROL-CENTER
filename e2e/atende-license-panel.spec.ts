import { test, expect, type Page } from '@playwright/test';
import { build } from 'esbuild';
import path from 'node:path';
import { atendeConsoleStatusFixture, consoleIds } from '../tests/fixtures/atende-license-console.fixture';
import type { AtendeLicenseConsoleStatus } from '../src/domain/billing/atende-license-console';

let bundle = '';
test.beforeAll(async () => {
  // Exercise the actual client component without requiring live billing records,
  // credentials, database mutations or a payment provider.
  const result = await build({ stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client';
    import { AtendeLicenseOperationsPanel } from './src/app/dashboard/products/[productId]/billing/atende-license-operations-panel';
    createRoot(document.getElementById('root')).render(React.createElement(AtendeLicenseOperationsPanel,{productId:${JSON.stringify(consoleIds.product)}}));`,
    resolveDir: process.cwd(), sourcefile: 'synthetic-c04-panel.tsx', loader: 'tsx' },
  bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic',
  alias: { '@': path.join(process.cwd(), 'src') }, define: { 'process.env.NODE_ENV': '"production"' } });
  bundle = result.outputFiles[0].text;
});
async function screen(page: Page, options: {
  status?: AtendeLicenseConsoleStatus; initialGetError?: boolean; postStatus?: number;
} = {}) {
  const posts: unknown[] = [], errors: string[] = [];
  let reads = 0;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/synthetic-c04-console', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>C04 synthetic UI</title></head><body><div id="root"></div><script src="/synthetic-c04-panel.js" defer></script></body></html>' }));
  await page.route('**/synthetic-c04-panel.js', route => route.fulfill({ contentType: 'application/javascript', body: bundle }));
  await page.route(`**/api/billing/products/${consoleIds.product}/atende-license**`, async route => {
    const request = route.request();
    if (request.method() === 'GET' && new URL(request.url()).pathname.endsWith('/status')) {
      reads++;
      return route.fulfill({ status: options.initialGetError && reads === 1 ? 503 : 200, json: options.status ?? atendeConsoleStatusFixture() });
    }
    expect(request.method()).toBe('POST');
    expect(new URL(request.url()).pathname).toBe(`/api/billing/products/${consoleIds.product}/atende-license`);
    posts.push(request.postDataJSON());
    return route.fulfill({ status: options.postStatus ?? 200, json: { result: { state: 'uncertain' } } });
  });
  await page.goto('/synthetic-c04-console');
  await expect(page.getByRole('heading', { name: 'Licença paga e acompanhamento da entrega' })).toBeVisible();
  return { posts, errors, reads: () => reads };
}

test('C04 loads explicitly, submits the selected approved window and clears the password before presenting refreshed status', async ({ page }) => {
  const state = await screen(page);
  expect(state.reads()).toBe(0); expect(state.posts).toEqual([]);
  await page.getByRole('button', { name: 'Atualizar consulta de licenças' }).click();
  // These labels wrap their selects, so Playwright label text includes options.
  // Existing unique IDs identify each select without broad text matching.
  await expect(page.locator('select#atende-c04-operation')).toBeVisible();
  await page.locator('select#atende-c04-operation').selectOption('register_contract');
  await page.locator('select#atende-c04-invoice').selectOption(consoleIds.invoice);
  await page.locator('select#atende-c04-contract-binding').selectOption(consoleIds.binding);
  await page.locator('select#atende-c04-contract-mapping').selectOption(consoleIds.mapping);
  await expect(page.getByLabel('Fim registrado na fatura (UTC)')).toHaveValue('2027-01-01 12:00:00 UTC');
  await expect(page.getByLabel('Fim registrado na fatura (UTC)')).toHaveAttribute('readonly', '');
  await page.getByLabel('Início contratado (UTC)', { exact: true }).fill('2026-12-01T06:30');
  await page.getByLabel('Referência do documento aprovado', { exact: false }).fill('synthetic:contract:approved');
  await page.getByLabel('Senha administrativa para esta operação', { exact: true }).fill('synthetic-ui-password');
  await page.getByRole('button', { name: 'Executar operação selecionada' }).click();
  await expect(page.getByText('Solicitação processada. Consulte o estado da fila e a evidência registrada abaixo.')).toBeVisible();
  expect(state.posts).toEqual([{ action: 'register_contract', password: 'synthetic-ui-password', input: {
    invoiceId: consoleIds.invoice, writeBindingId: consoleIds.binding, mappingId: consoleIds.mapping,
    periodStart: '2026-12-01T06:30:00.000Z', periodEnd: '2027-01-01T12:00:00.000Z', sourceRef: 'synthetic:contract:approved',
  } }]);
  await expect(page.getByLabel('Senha administrativa para esta operação', { exact: true })).toHaveValue('');
  await expect.poll(state.reads).toBe(2); expect(state.errors).toEqual([]);
  await expect(page.getByText('A vigência atual do direito não é comprovada por esta consulta local.', { exact: false })).toBeVisible();
});

for (const postStatus of [403, 503]) test(`C04 creates a fresh observation ID and clears step-up after HTTP ${postStatus} without claiming success`, async ({ page }) => {
  const state = await screen(page, { postStatus });
  await page.getByRole('button', { name: 'Atualizar consulta de licenças' }).click();
  await page.locator('select#atende-c04-operation').selectOption('observe_payment');
  await page.locator('select#atende-c04-contract').selectOption(consoleIds.contract);
  const password = page.getByLabel('Senha administrativa para esta operação', { exact: true });
  await password.fill('synthetic-ui-password');
  await page.getByRole('button', { name: 'Executar operação selecionada' }).click();
  await expect(page.getByRole('alert')).toContainText(postStatus === 403 ? 'A operação não foi autorizada' : 'O resultado desta operação não foi confirmado');
  expect(state.posts).toHaveLength(1);
  expect(state.posts[0]).toEqual({ action: 'observe_payment', password: 'synthetic-ui-password', input: {
    contractId: consoleIds.contract, observationId: expect.stringMatching(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
  } });
  await expect(password).toHaveValue(''); expect(state.reads()).toBe(1); expect(state.errors).toEqual([]);
  await expect(page.getByText('Solicitação processada.', { exact: false })).toHaveCount(0);
});

test('C04 exposes unavailable reads and disabled operations without automatic requests or empty-state claims', async ({ page }) => {
  const status = atendeConsoleStatusFixture();
  const state = await screen(page, { initialGetError: true, status: { ...status, availability: { ...status.availability, operationsEnabled: false } } });
  await page.getByRole('button', { name: 'Atualizar consulta de licenças' }).click();
  await expect(page.getByRole('alert')).toContainText('A consulta está indisponível');
  await expect(page.getByText('Nenhum comando de entrega foi localizado nesta consulta.')).toHaveCount(0);
  await page.getByRole('button', { name: 'Atualizar consulta de licenças' }).click();
  await expect(page.getByText('Operações indisponíveis neste ambiente.', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Executar operação selecionada' })).toBeDisabled();
  await expect(page.getByLabel('Senha administrativa para esta operação', { exact: true })).toBeDisabled();
  expect(state.posts).toEqual([]); expect(state.reads()).toBe(2); expect(state.errors).toEqual([]);
});
