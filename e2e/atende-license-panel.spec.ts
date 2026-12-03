import { test, expect, type Page, type Route } from "@playwright/test";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { licenseUiFixture, uiCatalog, uiCommand, uiDecision, uiId, uiSourceContract } from "../tests/support/atende-license-ui-fixture";
import type { AtendeLicenseView } from "../src/app/dashboard/products/[productId]/billing/licenses/license-view";

const origin = "https://c04-ui.example.test";
let script = "", css = "";
test.beforeAll(async () => {
  const bundle = await build({ stdin: { contents: `import {createElement} from 'react'; import {createRoot} from 'react-dom/client';
    import {AtendeLicensePanel} from './src/app/dashboard/products/[productId]/billing/licenses/atende-license-panel';
    createRoot(document.getElementById('root')).render(createElement(AtendeLicensePanel, window.__C04_PROPS__));`,
    resolveDir: process.cwd(), loader: "tsx" }, outfile: "/tmp/fmcc-c04-browser.js", bundle: true, write: false,
    platform: "browser", format: "iife", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    loader: { ".css": "local-css" } });
  script = bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text;
  css = readFileSync(resolve("src/app/globals.css"), "utf8") + "\n" + bundle.outputFiles.find(file => file.path.endsWith(".css"))!.text;
});

async function mount(page: Page, view: AtendeLicenseView, options: { canWrite?: boolean;
  post?: (route: Route, body: Record<string, unknown>) => Promise<void> } = {}) {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() === "POST") return options.post ? options.post(route, request.postDataJSON()) : route.fulfill({ status: 403, json: { error: "denied" } });
    if (url.pathname.startsWith("/api/")) return route.fulfill({ status: 200, json: view });
    return route.fulfill({ contentType: "text/html", body: '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>C04 UI fixture</title><body><main class="dashboard-shell"><div id="root"></div></main></body></html>' });
  });
  await page.goto(origin);
  await page.addStyleTag({ content: css });
  await page.evaluate(props => { Object.assign(window, { __C04_PROPS__: props }); }, {
    productId: uiId(1), initialView: view, canWrite: options.canWrite ?? true, catalog: uiCatalog, sourceContract: uiSourceContract,
  });
  await page.addScriptTag({ content: script });
  await expect(page.getByRole("heading", { name: "Operação de licenças", exact: true })).toBeVisible();
  return errors;
}

test("publica vínculo com prévia, preço canônico e senha efêmera; dupla submissão produz um POST", async ({ page }) => {
  const view = licenseUiFixture(), writes: Record<string, unknown>[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const errors = await mount(page, view, { post: async (route, body) => {
    writes.push(body); await gate;
    const input = body.input as { planCode: string; localPlanCode: "STANDARD"; sourceRef: string };
    const mapping = { ...view.mappings[0], id: uiId(44), plan_code: input.planCode, local_plan_code: input.localPlanCode,
      amount_minor: "29900", source_ref: input.sourceRef };
    view.mappings.push(mapping); await route.fulfill({ status: 200, json: { result: mapping } });
  } });
  await page.getByLabel("Oferta comercial cadastrada").selectOption("STANDARD_MONTHLY");
  await page.getByRole("combobox", { name: "Plano no AtendeVendeIA", exact: true }).selectOption("STANDARD");
  await page.getByLabel("Referência da aprovação do vínculo").fill("approval/test-standard");
  await page.getByRole("button", { name: "Revisar vínculo da oferta" }).click();
  await expect(page.getByRole("heading", { name: "Revisar vínculo imutável da oferta" })).toBeFocused();
  await expect(page.getByText(/299,00 · mensal/)).toBeVisible();
  await page.getByLabel("Senha da conta corporativa FM").fill("test-only-password");
  await page.getByLabel("Senha da conta corporativa FM").evaluate(input => {
    const form = (input as HTMLInputElement).form!; form.requestSubmit(); form.requestSubmit();
  });
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toEqual({ action: "publish_mapping", password: "test-only-password", input: {
    planCode: "STANDARD_MONTHLY", localPlanCode: "STANDARD", sourceRef: "approval/test-standard",
  } });
  await expect(page.getByLabel("Senha da conta corporativa FM")).toHaveValue("");
  release(); await expect(page.getByText("Vínculo de oferta publicado.", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Senha da conta corporativa FM")).toHaveCount(0);
  expect(await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }))).toEqual({ local: 0, session: 0 });
  expect(errors).toEqual([]);
});

test("exibe totais completos da fila e horário do servidor sem confundir a lista limitada", async ({ page }) => {
  const view = licenseUiFixture(); view.commands = [uiCommand("unknown")];
  view.deliveryTotals = { pending: 120, processing: 2, unknown: 17, delivered: 421, blocked: 3 };
  view.truncated.commands = true;
  const errors = await mount(page, view, { canWrite: false });
  const totals = page.getByLabel("Totais da fila de entrega");
  await expect(totals.getByText("421", { exact: true })).toBeVisible();
  await expect(totals.getByText("17", { exact: true })).toBeVisible();
  await expect(page.getByText("Os totais também incluem os comandos fora desta lista", { exact: false })).toBeVisible();
  await expect(page.getByText("Consulta registrada em", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Revisar entrega", exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("preserva operação e corpo após falha de preparação e recupera por repetição idempotente explícita", async ({ page }) => {
  const view = licenseUiFixture(), writes: Record<string, unknown>[] = [];
  const errors = await mount(page, view, { post: async (route, body) => {
    writes.push(body);
    if (writes.length === 1) return route.fulfill({ status: 503, json: { error: "atende.license.unavailable" } });
    const input = body.input as ReturnType<typeof uiDecision>["terms"];
    const decision = { ...uiDecision(), terms: { ...uiDecision().terms, ...input } };
    view.decisions.push(decision); view.options.invoices[0].decisionId = decision.id;
    await route.fulfill({ status: 200, json: { result: decision } });
  } });
  await page.getByRole("combobox", { name: "Fatura cadastrada", exact: true }).selectOption(uiId(6));
  await page.getByLabel("Vínculo aprovado do plano").selectOption(uiId(4));
  await page.getByRole("combobox", { name: "Fonte de entrega de licença", exact: true }).selectOption(uiId(5));
  await page.getByLabel("Início do período pago (UTC)").fill("2026-12-01T12:00");
  await expect(page.getByLabel("Fim exclusivo do período pago (UTC)")).toHaveAttribute("readonly", "");
  await expect(page.getByLabel("Pagador Asaas aprovado para esta fatura")).toHaveAttribute("readonly", "");
  await expect(page.getByLabel("Pagador Asaas aprovado para esta fatura")).toHaveValue("cus_test");
  await page.getByLabel("Referência da aprovação do período e pagador").fill("approval/test-period");
  await page.getByRole("button", { name: "Revisar preparação da licença", exact: true }).click();
  await page.getByLabel("Senha da conta corporativa FM").fill("test-only-password");
  await page.getByRole("button", { name: "Aprovar preparação", exact: true }).click();
  await expect(page.getByText(/Existe uma preparação com confirmação pendente/)).toBeVisible();
  await expect(page.getByLabel("Senha da conta corporativa FM")).toHaveValue("");
  await page.getByRole("button", { name: "Fechar prévia e consultar histórico" }).click();
  await expect(page.getByRole("combobox", { name: "Fatura cadastrada", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Revisar a mesma preparação", exact: true }).click();
  await page.getByLabel("Senha da conta corporativa FM").fill("new-test-only-password");
  await page.getByRole("button", { name: "Aprovar preparação", exact: true }).click();
  await expect(page.getByText("Termos preparados. A decisão aguarda verificação", { exact: false })).toBeVisible();
  expect(writes).toHaveLength(2); expect(writes[1].input).toEqual(writes[0].input);
  const input = writes[0].input as Record<string, unknown>;
  expect(input.periodStart).toBe("2026-12-01T12:00:00.000Z"); expect(input.periodEnd).toBe(view.options.invoices[0].periodEnd);
  for (const forbidden of ["tenantId", "amountMinor", "provider", "gatewayAccountId", "features", "effectiveLimits"]) expect(input).not.toHaveProperty(forbidden);
  expect(await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }))).toEqual({ local: 0, session: 0 });
  expect(errors.filter(e => !e.includes("503"))).toEqual([]);
});

test("cadastra fonte com finalidade C04 fixa e recusa URL com credencial antes do POST", async ({ page }) => {
  const view = licenseUiFixture(), writes: Record<string, unknown>[] = [];
  const errors = await mount(page, view, { post: async (route, body) => {
    writes.push(body);
    const source: Record<string, unknown> = { ...body, id: uiId(55) }; delete source.password;
    view.options.sources.push({ id: uiId(55), name: String(body.name), origin: String((body.config as { baseUrl: string }).baseUrl) });
    await route.fulfill({ status: 201, json: source });
  } });
  await page.getByText("Cadastrar fonte de licença", { exact: true }).click();
  await page.getByLabel("Nome da fonte de licença").fill("Atende secundário");
  await page.getByLabel("Origem HTTPS do AtendeVendeIA").fill("https://username:password@atende.example.test");
  await page.getByRole("button", { name: "Revisar cadastro da fonte" }).click();
  await expect(page.getByRole("alert")).toContainText("sem caminho, usuário, senha ou parâmetros");
  expect(writes).toHaveLength(0);
  await page.getByLabel("Origem HTTPS do AtendeVendeIA").fill("https://new-atende.example.test/");
  await page.getByRole("button", { name: "Revisar cadastro da fonte" }).click();
  await page.getByLabel("Senha da conta corporativa FM").fill("test-only-password");
  await page.getByRole("button", { name: "Cadastrar fonte de licença", exact: true }).click();
  await expect(page.getByText("Fonte de licença cadastrada.", { exact: false })).toBeVisible();
  expect(writes[0]).toEqual({ ...uiSourceContract, productId: uiId(1), name: "Atende secundário",
    config: { baseUrl: "https://new-atende.example.test" }, password: "test-only-password" });
  expect(JSON.stringify(writes[0])).not.toContain("READ_BINDINGS"); expect(errors).toEqual([]);
});

test("resultado incerto só oferece recibo e não transforma erro de permissão em entrega", async ({ page }) => {
  const view = licenseUiFixture(); view.commands = [uiCommand("unknown")]; view.decisions = [uiDecision()];
  const writes: Record<string, unknown>[] = [];
  await mount(page, view, { post: async (route, body) => { writes.push(body); await route.fulfill({ status: 403, json: { error: "atende.license.fm_authority_required" } }); } });
  await expect(page.getByRole("button", { name: "Revisar entrega", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Revisar verificação do pagamento", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Revisar consulta do recibo", exact: true }).click();
  await page.getByLabel("Senha da conta corporativa FM").fill("test-only-password");
  await page.getByRole("button", { name: "Consultar recibo", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Acesso não autorizado");
  await expect(page.getByLabel("Senha da conta corporativa FM")).toHaveValue("");
  expect(writes).toEqual([{ action: "reconcile", commandId: uiId(13), password: "test-only-password" }]);
  await expect(page.getByText("Resultado incerto · revisão 1", { exact: true })).toBeVisible();
});

test("recupera somente o comando exato após consulta sem recibo e nova prova financeira", async ({ page }) => {
  const view = licenseUiFixture(), now = Date.now(); view.observedAt = now;
  const command = { ...uiCommand("unknown"), apply_attempts: 1, readback_attempts: 1,
    last_not_found_at: new Date(now - 1000).toISOString(), last_not_found_proof_revision: 1 };
  const decision = { ...uiDecision(), proof_state: "verified", proof_outcome: "settled_verified", proof_revision: 2,
    verified_at: new Date(now).toISOString() };
  view.commands = [command]; view.decisions = [decision]; const writes: unknown[] = [];
  const errors = await mount(page, view, { post: async (route, body) => {
    writes.push(body); command.state = "delivered"; command.apply_attempts = 2;
    command.receipt = { revision: 1, applied_at: new Date(now).toISOString(), projection_sha256: "b".repeat(64) };
    await route.fulfill({ status: 200, json: { result: { commandId: command.id, state: "delivered", reviewRequired: null } } });
  } });
  await page.getByRole("button", { name: "Revisar recuperação da mesma entrega", exact: true }).click();
  await expect(page.getByText("Esta recuperação mantém o mesmo comando", { exact: false })).toBeVisible();
  await page.getByLabel("Senha da conta corporativa FM").fill("test-only-password");
  await page.getByRole("button", { name: "Confirmar recuperação da mesma entrega", exact: true }).click();
  await expect(page.getByText("Recibo de entrega registrado.", { exact: false })).toBeVisible();
  expect(writes).toEqual([{ action: "retry_exact", commandId: command.id, password: "test-only-password" }]);
  await expect(page.getByRole("button", { name: "Revisar recuperação da mesma entrega", exact: true })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("respeita consulta sem escrita, flags desligadas e largura mobile sem overflow", async ({ page }, testInfo) => {
  const view = licenseUiFixture(); view.commands = [uiCommand()]; view.decisions = [uiDecision()];
  view.capabilities.deliveryEnabled = false; view.capabilities.verificationEnabled = false;
  const writes: unknown[] = [];
  const errors = await mount(page, view, { canWrite: false, post: async (route, body) => { writes.push(body); await route.abort(); } });
  await expect(page.locator("form")).toHaveCount(0); await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await expect(page.getByRole("button")).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  expect(overflow).toBe(false); expect(writes).toEqual([]); expect(errors).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("mobile-read-only.png"), fullPage: true });
});

test("expõe e copia somente referências canônicas para provisionar o receptor", async ({ page }) => {
  const view = licenseUiFixture(); view.commands = [uiCommand()];
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const errors = await mount(page, view);
  await page.getByText("Dados para configurar o vínculo no AtendeVendeIA", { exact: true }).click();
  await expect(page.getByText("tenant-ui", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Copiar referências do vínculo", exact: true }).click();
  await expect(page.getByText("Referências do vínculo copiadas", { exact: false })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(JSON.parse(copied)).toEqual(view.commands[0].receiverHandoff);
  for (const forbidden of ["password", "secret", "keyIds", "generation", "actor", "expiry"]) expect(copied).not.toContain(forbidden);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)).toBe(false);
  expect(errors).toEqual([]);
});

test("C06 prepara fatura de renovacao com previa e recupera a mesma operacao apos resposta perdida", async ({ page }) => {
  const view = licenseUiFixture();
  view.capabilities.renewalInvoiceEnabled = true;
  const hash = "a".repeat(64);
  view.commands = [{ ...uiCommand("delivered"),
    receipt: { revision: 1, applied_at: view.asOf, projection_sha256: hash },
    current_projection: { revision: 1, projection_sha256: hash, integrity: "CONSISTENT" } }];
  view.decisions = [{ ...uiDecision(), proof_state: "verified", proof_outcome: "settled_verified" }];
  const writes: { key: string | undefined; body: Record<string, unknown> }[] = [];
  const errors = await mount(page, view, { post: async (route, body) => {
    expect(new URL(route.request().url()).pathname).toBe("/api/billing/products/" + uiId(1) + "/prepare");
    writes.push({ key: route.request().headers()["x-idempotency-key"], body });
    if (writes.length === 1) return route.fulfill({ status: 503, json: { error: "uncertain" } });
    await route.fulfill({ status: 200, json: { productId: uiId(1), externalTenantId: "tenant-ui",
      subscriptionId: uiId(10), planCode: "BASIC_MONTHLY", amountMinor: 19900, currency: "BRL",
      invoiceId: uiId(44), idempotentReplay: true, invoiceStatus: "pending" } });
  } });
  await page.getByLabel("Assinatura com licença confirmada").selectOption(uiId(13));
  await page.getByLabel("Fim exclusivo da renovação (UTC)").fill("2027-02-01T12:00");
  await page.getByLabel("Referência da aprovação da renovação").fill("approval/renewal-test");
  await page.getByRole("button", { name: "Revisar fatura de renovação" }).click();
  await expect(page.getByText("Revisão esperada", { exact: true })).toBeVisible();
  expect(writes).toHaveLength(0);
  await page.getByLabel("Senha FM para renovar").fill("test-only-password");
  await page.getByRole("button", { name: "Confirmar preparação da fatura" }).click();
  await expect(page.getByRole("button", { name: "Repetir mesma preparação" })).toBeVisible();
  expect(writes).toHaveLength(1);
  await expect(page.getByLabel("Senha FM para renovar")).toHaveValue("");
  await page.getByLabel("Senha FM para renovar").fill("test-only-password");
  await page.getByRole("button", { name: "Repetir mesma preparação" }).click();
  await expect(page.getByText("Fatura localizada:", { exact: false })).toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[0].key).toBeTruthy();
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[0].body).toEqual({ externalTenantId: "tenant-ui", planCode: "BASIC_MONTHLY",
    renewal: { expectedRevision: 1, periodStart: "2027-01-01T12:00:00.000Z", periodEnd: "2027-02-01T12:00:00.000Z",
      approvalReference: "approval/renewal-test" }, password: "test-only-password" });
  // The intentional 503 is reported by Chromium; every other console/page error still fails.
  expect(errors).toEqual(["Failed to load resource: the server responded with a status of 503 (Service Unavailable)"]);
});


test("C06 SUSPEND registra política e vencimento, mantém operação idempotente e reconcilia sem reenvio",async({page})=>{
  const view=licenseUiFixture(),writes:Record<string,unknown>[]=[];
  const licenseId=uiId(11),invoiceId=uiId(6),commandId=uiId(51),decisionId=uiId(52);
  view.capabilities.suspensionEnabled=true;
  view.options.invoices[0]={...view.options.invoices[0],status:"pending",paymentStatus:"pending",periodEnd:"2027-01-01T12:00:00.000Z"};
  view.suspension={bindings:[{id:licenseId,subscription_id:uiId(10),local_tenant_id:"tenant-ui",last_revision:1,
    period_end:"2026-11-20T12:00:00.000Z",lifecycle_status:"ACTIVE",review_required:null,policy_id:null,version:null,
    enabled:null,calendar_revision:null}],due:[],decisions:[],truncated:false};
  const data=view.suspension;let lost=true;
  const errors=await mount(page,view,{post:async(route,body)=>{
    writes.push(body);
    const input=body.input as Record<string,unknown>|undefined;
    switch(body.action){
      case "publish_suspend_policy":
        expect(input).toMatchObject({licenseId,policyId:"native_suspend",expectedVersion:0,enabled:true,
          calendar:{revision:"calendar-2026-11",timezone:"America/Sao_Paulo",holidays:["2026-11-20"]}});
        Object.assign(data.bindings[0],{policy_id:"native_suspend",version:1,enabled:true,calendar_revision:"calendar-2026-11"});
        return route.fulfill({status:200,json:{result:{policy_id:"native_suspend",version:1,enabled:true}}});
      case "publish_suspend_due":
        expect(input).toEqual({licenseId,invoiceId,expectedVersion:0,dueDate:"2026-11-20",approvalReference:"approval:due"});
        data.due.push({license_id:licenseId,invoice_id:invoiceId,version:1,due_date:"2026-11-20",approval_reference:"approval:due"});
        return route.fulfill({status:200,json:{result:{invoice_id:invoiceId,version:1,due_date:"2026-11-20"}}});
      case "request_suspension":
        expect(input).toMatchObject({licenseId,invoiceId,expectedRevision:1,policyId:"native_suspend",policyVersion:1,approvalReference:"approval:suspend"});
        for(const field of ["tenantId","calendar","dueDate","effectiveAt","financialReference","amountMinor","paymentStatus"])expect(input).not.toHaveProperty(field);
        if(lost){lost=false;return route.fulfill({status:503,json:{error:"uncertain"}});}
        data.decisions.push({id:decisionId,command_id:commandId,proof_state:"verified",proof_outcome:"unpaid_verified",
          terms:input as unknown as typeof data.decisions[number]["terms"]});
        view.commands=[{...uiCommand(),id:commandId,decision_id:decisionId,license_id:licenseId,invoice_id:invoiceId,
          lifecycleAction:"SUSPEND",effectiveAt:view.asOf,revision:2}];
        return route.fulfill({status:200,json:{result:{decisionId,commandId,state:"pending"}}});
      case "dispatch":
        expect(body.commandId).toBe(commandId);Object.assign(view.commands[0],{state:"unknown",apply_attempts:1,attempts:1});
        return route.fulfill({status:200,json:{result:{commandId,state:"unknown",reviewRequired:null}}});
      case "reconcile":
        expect(body.commandId).toBe(commandId);Object.assign(view.commands[0],{state:"delivered",receipt:{revision:2,applied_at:view.asOf,projection_sha256:"b".repeat(64)}});
        return route.fulfill({status:200,json:{result:{commandId,state:"delivered",reviewRequired:null}}});
      default:return route.fulfill({status:400,json:{error:"unexpected_fixture_action"}});
    }
  }});
  const section=page.getByRole("region",{name:"Suspensão por inadimplência"});
  await section.getByLabel("Licença",{exact:true}).selectOption(licenseId);
  await section.getByLabel("Identificador da política").fill("native_suspend");
  await section.getByLabel("Revisão do calendário aprovado").fill("calendar-2026-11");
  await section.getByLabel("Início da cobertura do calendário").fill("2026-11-01");
  await section.getByLabel("Fim da cobertura do calendário").fill("2027-01-31");
  await section.getByLabel("Feriados aprovados",{exact:false}).fill("2026-11-20");
  await section.getByLabel("Autorizar política de suspensão nativa").check();
  await section.getByLabel("Referência de aprovação FM").fill("approval:calendar");
  const confirm=async()=>{
    await section.getByRole("button",{name:"Revisar suspensão",exact:true}).click();
    await section.getByLabel("Senha FM para suspensão").fill("test-only-password");
    await section.getByRole("button",{name:"Confirmar operação de suspensão",exact:true}).click();
  };
  await confirm();await expect(section.getByText("Política registrada.",{exact:false})).toBeVisible();
  await section.getByLabel("Operação de suspensão").selectOption("due");
  await section.getByLabel("Fatura pendente").selectOption(invoiceId);
  await section.getByLabel("Vencimento civil contratual (Brasil)").fill("2026-11-20");
  await section.getByLabel("Referência de aprovação FM").fill("approval:due");
  await confirm();await expect(section.getByText("Vencimento contratual registrado",{exact:false})).toBeVisible();
  await section.getByLabel("Operação de suspensão").selectOption("request");
  await section.getByLabel("Referência de aprovação FM").fill("approval:suspend");
  await confirm();await expect(section.getByRole("alert")).toContainText("Resultado não confirmado");
  await expect(section.getByLabel("Senha FM para suspensão")).toHaveValue("");
  await section.getByLabel("Senha FM para suspensão").fill("new-test-only-password");
  await section.getByRole("button",{name:"Repetir mesma solicitação"}).click();
  await expect(section.getByText("Decisão registrada:",{exact:false})).toBeVisible();
  expect(writes[3].input).toEqual(writes[2].input);
  await page.getByRole("button",{name:"Revisar entrega",exact:true}).click();
  await page.getByLabel("Senha da conta corporativa FM").fill("test-only-password");
  await page.getByRole("button",{name:"Entregar licença",exact:true}).click();
  await expect(page.getByRole("button",{name:"Revisar recuperação da mesma entrega",exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"Revisar consulta do recibo",exact:true}).click();
  await page.getByLabel("Senha da conta corporativa FM").fill("test-only-password");
  await page.getByRole("button",{name:"Consultar recibo",exact:true}).click();
  await expect(page.getByText("Recibo de entrega registrado.",{exact:false})).toBeVisible();
  expect(writes.map(w=>w.action)).toEqual(["publish_suspend_policy","publish_suspend_due","request_suspension","request_suspension","dispatch","reconcile"]);
  expect(await page.evaluate(()=>({local:localStorage.length,session:sessionStorage.length}))).toEqual({local:0,session:0});
  expect(errors.filter(e=>!e.includes("503"))).toEqual([]);
});

test("C06 retirada remota definitiva exige revisão e step-up e nunca reenvia a suspensão",async({page})=>{
  const view=licenseUiFixture(),writes:Record<string,unknown>[]=[];
  view.capabilities.suspensionEnabled=true;
  view.suspension={bindings:[],due:[],decisions:[],truncated:false};
  const command={...uiCommand("unknown"),lifecycleAction:"SUSPEND" as const,effectiveAt:new Date(Date.parse(view.asOf)-300001).toISOString(),
    apply_attempts:1,attempts:1,fence_attempts:0,next_fence_at:null,fence:null as {fenced_at:string;body_sha256:string}|null};
  view.commands=[command];const errors=await mount(page,view,{post:async(route,body)=>{
    writes.push(body);
    expect(body).toEqual({action:"fence_suspension",commandId:command.id,password:"test-only-password"});
    Object.assign(command,{state:"superseded",fence_attempts:1,attempts:2,fence:{fenced_at:view.asOf,body_sha256:command.body_sha256}});
    return route.fulfill({status:200,json:{result:{commandId:command.id,state:"superseded",reviewRequired:null}}});
  }});
  await expect(page.getByRole("button",{name:"Revisar recuperação da mesma entrega",exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"Revisar retirada remota definitiva",exact:true}).click();
  await expect(page.getByText("O receptor registrará um bloqueio permanente",{exact:false})).toBeVisible();
  await expect(page.getByRole("button",{name:"Confirmar retirada remota definitiva",exact:true})).toBeDisabled();
  await page.getByLabel("Senha da conta corporativa FM").fill("test-only-password");
  await page.getByRole("button",{name:"Confirmar retirada remota definitiva",exact:true}).click();
  await expect(page.getByText("Retirada remota confirmada. Uma nova suspensão exige nova decisão e nova prova financeira.",{exact:true})).toBeVisible();
  await expect(page.getByText("Retirada remota confirmada em",{exact:false})).toBeVisible();
  await expect(page.getByRole("button",{name:"Revisar retirada remota definitiva",exact:true})).toHaveCount(0);
  expect(writes).toHaveLength(1);
  expect(await page.evaluate(()=>({local:localStorage.length,session:sessionStorage.length}))).toEqual({local:0,session:0});
  expect(errors).toEqual([]);
});


test("C06 MIGRATE_PLAN protege aprovação, operação idempotente, liquidação e recibo",async({page})=>{
  const view=licenseUiFixture(),writes:Record<string,unknown>[]=[];
  const licenseId=uiId(11),target=uiId(44),decisionId=uiId(61),commandId=uiId(62),invoiceId=uiId(63);
  view.capabilities.migrationEnabled=true;
  view.mappings.push({...view.mappings[0],id:target,plan_code:"STANDARD_MONTHLY",local_plan_code:"STANDARD",amount_minor:"29900"});
  view.migration={bindings:[{id:licenseId,mapping_id:uiId(4),subscription_id:uiId(10),local_tenant_id:"tenant-ui",last_revision:1,
    period_end:view.asOf,lifecycle_status:"ACTIVE",review_required:null,policy_id:null,version:null,enabled:null,source_mapping_id:null,target_mapping_id:null}],decisions:[],truncated:false};
  const data=view.migration;let lost=true;
  const errors=await mount(page,view,{post:async(route,body)=>{
    writes.push(body);const input=body.input as Record<string,unknown>|undefined;
    switch(body.action){
      case "publish_migration_policy":
        expect(input).toEqual({licenseId,policyId:"native_migration",expectedVersion:0,targetMappingId:target,enabled:true,approvalReference:"approval:destination"});
        Object.assign(data.bindings[0],{policy_id:"native_migration",version:1,enabled:true,source_mapping_id:uiId(4),target_mapping_id:target});
        return route.fulfill({status:200,json:{result:{policy_id:"native_migration",version:1,target_mapping_id:target,enabled:true}}});
      case "prepare_migration":
        expect(input).toMatchObject({licenseId,expectedRevision:1,targetMappingId:target,periodEnd:"2027-01-01T12:00:00.000Z",
          policyId:"native_migration",policyVersion:1,approvalReference:"approval:next-cycle",consentReference:"consent:customer"});
        for(const field of ["tenantId","amountMinor","paymentStatus","financialReference","effectiveAt"])expect(input).not.toHaveProperty(field);
        if(lost){lost=false;return route.fulfill({status:503,json:{error:"uncertain"}});}
        data.decisions.push({id:decisionId,command_id:commandId,license_id:licenseId,invoice_id:invoiceId,proof_state:"prepared",proof_outcome:null,
          input:input as unknown as typeof data.decisions[number]["input"],period_start:view.asOf,period_end:"2027-01-01T12:00:00.000Z",amount_minor:"29900",
          target_plan:"STANDARD",invoice_status:"paid",payment_status:"received"});
        return route.fulfill({status:200,json:{result:{decisionId,invoiceId,state:"prepared"}}});
      case "verify_migration":
        expect(body.decisionId).toBe(decisionId);Object.assign(data.decisions[0],{proof_state:"verified",proof_outcome:"settled_verified"});
        view.commands=[{...uiCommand(),id:commandId,decision_id:decisionId,license_id:licenseId,invoice_id:invoiceId,
          lifecycleAction:"MIGRATE_PLAN",effectiveAt:view.asOf,financialObservedAt:view.asOf,revision:2}];
        return route.fulfill({status:200,json:{result:{decisionId,commandId,state:"pending"}}});
      case "dispatch":
        expect(body.commandId).toBe(commandId);Object.assign(view.commands[0],{state:"unknown",attempts:1,apply_attempts:1});
        return route.fulfill({status:200,json:{result:{commandId,state:"unknown",reviewRequired:null}}});
      case "reconcile":
        expect(body.commandId).toBe(commandId);Object.assign(view.commands[0],{state:"delivered",receipt:{revision:2,applied_at:view.asOf,projection_sha256:"b".repeat(64)}});
        Object.assign(data.bindings[0],{mapping_id:target,last_revision:2,period_end:"2027-01-01T12:00:00.000Z"});
        return route.fulfill({status:200,json:{result:{commandId,state:"delivered",reviewRequired:null}}});
      default:return route.fulfill({status:400,json:{error:"unexpected_fixture_action"}});
    }
  }});
  const section=page.getByRole("region",{name:"Migração governada de plano"});
  await section.getByLabel("Licença para migração").selectOption(licenseId);
  await section.getByRole("combobox",{name:"Oferta de destino",exact:true}).selectOption(target);
  await section.getByLabel("Identificador da política de migração").fill("native_migration");
  await section.getByRole("checkbox",{name:"Autorizar oferta de destino",exact:true}).check();
  await section.getByLabel("Referência de aprovação da migração").fill("approval:destination");
  const confirm=async()=>{await section.getByLabel("Senha FM para migração").fill("test-only-password");
    await section.getByRole("button",{name:"Confirmar operação de migração"}).click();};
  await section.getByRole("button",{name:"Revisar migração",exact:true}).click();await confirm();
  await expect(section.getByText("Política registrada.",{exact:false})).toBeVisible();
  await section.getByLabel("Operação de migração").selectOption("prepare");
  await section.getByLabel("Fim da nova vigência (UTC)").fill("2027-01-01T12:00");
  await section.getByLabel("Consentimento do cliente").fill("consent:customer");
  await section.getByLabel("Referência de aprovação da migração").fill("approval:next-cycle");
  await section.getByRole("button",{name:"Revisar migração",exact:true}).click();
  await expect(section.getByText("Preço integral do destino",{exact:true})).toBeVisible();await confirm();
  await expect(section.getByRole("alert")).toContainText("Resultado não confirmado");
  await expect(section.getByLabel("Senha FM para migração")).toHaveValue("");
  await section.getByLabel("Senha FM para migração").fill("new-test-password");
  await section.getByRole("button",{name:"Repetir mesma migração"}).click();
  await expect(section.getByText("Fatura do próximo ciclo preparada.",{exact:false})).toBeVisible();
  expect(writes[2].input).toEqual(writes[1].input);
  await expect(section.getByText("Plano atual: BASIC_MONTHLY",{exact:false})).toBeVisible();
  await section.getByRole("button",{name:"Revisar liquidação da migração"}).click();await confirm();
  await expect(section.getByText("Decisão registrada:",{exact:false})).toBeVisible();
  await page.getByRole("button",{name:"Revisar entrega",exact:true}).click();
  await page.getByLabel("Senha da conta corporativa FM").fill("test-only-password");
  await page.getByRole("button",{name:"Entregar licença",exact:true}).click();
  await expect(page.getByRole("button",{name:"Revisar recuperação da mesma entrega",exact:true})).toHaveCount(0);
  await page.getByRole("button",{name:"Revisar consulta do recibo",exact:true}).click();
  await page.getByLabel("Senha da conta corporativa FM").fill("test-only-password");
  await page.getByRole("button",{name:"Consultar recibo",exact:true}).click();
  await expect(page.getByText("Recibo de entrega registrado.",{exact:false})).toBeVisible();
  await expect(section.getByText("Plano atual: STANDARD_MONTHLY",{exact:false})).toBeVisible();
  expect(writes.map(w=>w.action)).toEqual(["publish_migration_policy","prepare_migration","prepare_migration","verify_migration","dispatch","reconcile"]);
  expect(await page.evaluate(()=>({local:localStorage.length,session:sessionStorage.length}))).toEqual({local:0,session:0});
  expect(errors.filter(e=>!e.includes("503"))).toEqual([]);
});


test("C06 agendamento de revogação exige autorização e mantém a mesma operação após resposta incerta",async({page})=>{
 const view=licenseUiFixture(),writes:Record<string,unknown>[]=[];
 view.capabilities.jobsEnabled=true;view.capabilities.restorationEnabled=true;view.capabilities.recoveryEnabled=true;view.jobs={items:[],truncated:false};
 view.restoration={bindings:[{id:uiId(11),local_tenant_id:"tenant-ui",last_revision:1,lifecycle_status:"ACTIVE",period_end:"2027-01-01T12:00:00.000Z",review_required:null,action:"REFUND_REVOKE",policy_id:"refund_native",version:1,enabled:true,invoice_id:uiId(6),invoice_status:"paid",payment_status:"received",invoice_period_end:"2027-01-01T12:00:00.000Z",amount_minor:"14990"}],decisions:[],truncated:false};
 const errors=await mount(page,view,{post:async(route,body)=>{writes.push(body);expect(body.action).toBe("schedule_lifecycle_job");if(writes.length===1)return route.fulfill({status:503,json:{error:"uncertain"}});const i=body.input as {operationId:string};return route.fulfill({status:200,json:{result:{jobId:i.operationId,state:"pending"}}});}});
 const section=page.getByRole("region",{name:"Agendamentos comerciais"});
 await section.getByLabel("Operação comercial agendada",{exact:true}).selectOption("REFUND_REVOKE:"+uiId(11));
 await section.getByLabel("Início do agendamento (UTC)").fill("2026-12-02T12:00");
 await section.getByLabel("Fim do agendamento (UTC)").fill("2026-12-03T12:00");
 await section.getByLabel("Referência de aprovação do agendamento").fill("approval:schedule");
 await section.getByRole("checkbox",{name:/Autorizar uma recuperação automática/}).check();
 await section.getByRole("button",{name:"Revisar agendamento comercial",exact:true}).click();
 await expect(section.getByText("Uma substituição, mesma fatura, nova prova, sem reenvio cego",{exact:true})).toBeVisible();
 await expect(section.getByRole("button",{name:"Confirmar agendamento",exact:true})).toBeDisabled();
 await section.getByLabel("Senha FM para agendamento").fill("test-only-password");
 await section.getByRole("button",{name:"Confirmar agendamento",exact:true}).click();
 await expect(section.getByRole("alert")).toContainText("Resultado não confirmado");
 await expect(section.getByLabel("Senha FM para agendamento")).toHaveValue("");
 await section.getByLabel("Senha FM para agendamento").fill("test-only-password");
 await section.getByRole("button",{name:"Repetir mesmo agendamento",exact:true}).click();
 await expect(section.getByText("Agendamento registrado: Agendado.",{exact:true})).toBeVisible();
 expect(writes[1].input).toEqual(writes[0].input);expect(writes[0].input).toMatchObject({licenseId:uiId(11),recoverExpired:true,operation:{kind:"RESTORATION",input:{action:"REFUND_REVOKE",invoiceId:uiId(6),expectedRevision:1,consentReference:null}}});
 expect(await page.evaluate(()=>({local:localStorage.length,session:sessionStorage.length}))).toEqual({local:0,session:0});
 expect(errors.filter(e=>!e.includes("503"))).toEqual([]);
});


test("C06 reativação e revogação administrativas mantêm fatura, identidade e aprovação",async({page})=>{
 const view=licenseUiFixture(),writes:Record<string,unknown>[]=[];
 view.capabilities.restorationEnabled=true;
 const common={id:uiId(11),local_tenant_id:"tenant-ui",last_revision:2,lifecycle_status:"PAST_DUE",period_end:view.asOf,review_required:null,
  policy_id:"restore_native",version:1,enabled:true,invoice_id:uiId(6),invoice_status:"paid",payment_status:"received",invoice_period_end:"2027-01-01T12:00:00.000Z",amount_minor:"14990"};
 view.restoration={bindings:[{...common,action:"REACTIVATE"},{...common,action:"REFUND_REVOKE",id:uiId(88),lifecycle_status:"ACTIVE",policy_id:"refund_native",invoice_id:uiId(89),invoice_status:"refunded",payment_status:"refunded"}],decisions:[],truncated:false};
 const errors=await mount(page,view,{post:async(route,body)=>{
  writes.push(body);expect(body.action).toBe("request_restoration");
  if(writes.length===1)return route.fulfill({status:503,json:{error:"uncertain"}});
  return route.fulfill({status:200,json:{result:{decisionId:uiId(80),commandId:null,state:"needs_attention"}}});
 }});
 const section=page.getByRole("region",{name:"Reativação e revogação financeira"});
 await section.getByLabel("Licença para transição financeira",{exact:true}).selectOption(uiId(11));
 await section.getByLabel("Referência de aprovação financeira",{exact:true}).fill("approval:restore");
 await expect(section.getByRole("button",{name:"Revisar evidência e reativação",exact:true})).toBeDisabled();
 await section.getByLabel("Consentimento para reativação",{exact:true}).fill("consent:customer");
 await section.getByRole("button",{name:"Revisar evidência e reativação",exact:true}).click();
 await expect(section.getByRole("button",{name:"Confirmar transição financeira",exact:true})).toBeDisabled();
 await section.getByLabel("Senha FM para transição financeira",{exact:true}).fill("test-only-password");
 await section.getByRole("button",{name:"Confirmar transição financeira",exact:true}).click();
 await expect(section.getByRole("alert")).toContainText("Resultado não confirmado");
 await section.getByLabel("Senha FM para transição financeira",{exact:true}).fill("test-only-password");
 await section.getByRole("button",{name:"Repetir mesma transição",exact:true}).click();
 await expect(section.getByRole("alert")).toContainText("Evidência financeira ainda não confirmada");
 expect(writes[1].input).toEqual(writes[0].input);
 expect(writes[0].input).toMatchObject({action:"REACTIVATE",licenseId:uiId(11),invoiceId:uiId(6),expectedRevision:2,consentReference:"consent:customer"});
 await section.getByLabel("Tipo de transição financeira",{exact:true}).selectOption("REFUND_REVOKE");
 await section.getByLabel("Licença para transição financeira",{exact:true}).selectOption(uiId(88));
 await section.getByLabel("Referência de aprovação financeira",{exact:true}).fill("approval:refund");
 await section.getByRole("button",{name:"Revisar evidência e revogação por reembolso",exact:true}).click();
 await section.getByLabel("Senha FM para transição financeira",{exact:true}).fill("test-only-password");
 await section.getByRole("button",{name:"Confirmar transição financeira",exact:true}).click();
 await expect(section.getByRole("alert")).toContainText("Evidência financeira ainda não confirmada");
 expect(writes[2].input).toMatchObject({action:"REFUND_REVOKE",licenseId:uiId(88),invoiceId:uiId(89),expectedRevision:2,consentReference:null});
 expect(await page.evaluate(()=>({local:localStorage.length,session:sessionStorage.length}))).toEqual({local:0,session:0});
 expect(errors.filter(e=>!e.includes("503"))).toEqual([]);
});

test("C06 renewal recovery explicit opt-in, exact decision and step-up",async({page})=>{
 const view=licenseUiFixture(),writes:Record<string,unknown>[]=[];
 view.capabilities.jobsEnabled=true;view.capabilities.recoveryEnabled=true;view.jobs={items:[],truncated:false};
 const decision=uiDecision();decision.terms.lifecycleOperation="RENEW";view.decisions=[decision];
 const errors=await mount(page,view,{post:async(route,body)=>{writes.push(body);const i=body.input as {operationId:string};return route.fulfill({status:200,json:{result:{jobId:i.operationId,state:"pending"}}});}});
 const section=page.getByRole("region",{name:"Agendamentos comerciais"});
 await section.getByLabel("Operação comercial agendada",{exact:true}).selectOption("renew:"+decision.id);
 await section.getByLabel("Início do agendamento (UTC)").fill("2026-12-02T12:00");
 await section.getByLabel("Fim do agendamento (UTC)").fill("2026-12-03T12:00");
 await section.getByLabel("Referência de aprovação do agendamento").fill("approval:renew");
 const checkbox=section.getByRole("checkbox",{name:/Autorizar uma recuperação automática/});
 await expect(checkbox).not.toBeChecked();await checkbox.check();
 await section.getByRole("button",{name:"Revisar agendamento comercial",exact:true}).click();
 await expect(section.getByText("Nova prova do mesmo comando não tentado, sem nova cobrança",{exact:true})).toBeVisible();
 await expect(section.getByRole("button",{name:"Confirmar agendamento",exact:true})).toBeDisabled();
 expect(writes).toHaveLength(0);
 await section.getByLabel("Senha FM para agendamento").fill("test-only-password");
 await section.getByRole("button",{name:"Confirmar agendamento",exact:true}).click();
 await expect(section.getByText("Agendamento registrado: Agendado.",{exact:true})).toBeVisible();
 expect(writes).toHaveLength(1);expect(writes[0]).toMatchObject({action:"schedule_lifecycle_job",input:{licenseId:decision.license_id,recoverExpired:true,operation:{kind:"RENEW_PROOF",decisionId:decision.id}}});
 expect(await page.evaluate(()=>({local:localStorage.length,session:sessionStorage.length}))).toEqual({local:0,session:0});
 expect(errors).toEqual([]);
});
test("C06 renewal history distinguishes proof, exhausted budget and delivery",async({page})=>{
 const view=licenseUiFixture();view.capabilities.jobsEnabled=true;view.capabilities.recoveryEnabled=true;
 const common={license_id:uiId(11),kind:"RENEW_PROOF",state:"admitted",attempts:1,run_at:view.asOf,expires_at:"2026-12-03T12:00:00.000Z",next_at:view.asOf,command_id:uiId(13),last_error:null,recoverExpired:true};
 view.jobs={truncated:false,items:[{...common,id:uiId(71),recoveryCompleted:true,renewalRecoveryAttempts:1},{...common,id:uiId(72),renewalRecoveryAttempts:12}]};
 await mount(page,view);
 const section=page.getByRole("region",{name:"Agendamentos comerciais"});
 await expect(section.getByText(/Nova prova confirmada no comando original/)).toBeVisible();
 await expect(section.getByText(/Tentativas de nova prova: 12\/12.*Limite atingido/)).toBeVisible();
 await expect(section.getByText(/Comando admitido \(não confirma entrega\)/)).toHaveCount(2);
 await expect(section.getByRole("button",{name:"Revisar desativação da recuperação automática"})).toHaveCount(1);
});


test("C06 cancellation preserves paid coverage, exact authorization and uncertain response",async({page})=>{
  const view=licenseUiFixture(),writes:Record<string,unknown>[]=[];
  const licenseId=uiId(11),decisionId=uiId(71),commandId=uiId(72),effectiveAt="2027-01-01T12:00:00.000Z";
  view.capabilities.cancellationEnabled=true;
  view.lifecycle.bindings=[{id:licenseId,local_tenant_id:"tenant-ui",last_revision:1,period_end:effectiveAt,
    lifecycle_status:"ACTIVE",review_required:null,policy_id:null,version:null,enabled:null,approval_reference:null}];
  const data=view.lifecycle;
  let lost=true;
  const errors=await mount(page,view,{post:async(route,body)=>{
    writes.push(body);const input=body.input as Record<string,unknown>;
    if(body.action==="publish_cancellation_policy"){
      expect(input).toEqual({licenseId,policyId:"cancel_coverage",expectedVersion:0,enabled:true,approvalReference:"approval:policy"});
      const policy={policy_id:"cancel_coverage",version:1,enabled:true,approval_reference:"approval:policy"};
      Object.assign(data.bindings[0],policy);
      return route.fulfill({status:200,json:{result:policy}});
    }
    if(body.action==="schedule_cancellation"){
      expect(input).toMatchObject({licenseId,expectedRevision:1,effectiveAt,policyId:"cancel_coverage",policyVersion:1,
        approvalReference:"approval:cancel",consentReference:"consent:customer"});
      expect(input).not.toHaveProperty("invoiceId");
      if(lost){lost=false;
        data.cancellations=[{id:decisionId,license_id:licenseId,command_id:commandId,created_at:view.asOf,terms:input as unknown as typeof data.cancellations[number]["terms"]}];
        view.commands=[{...uiCommand(),id:commandId,decision_id:decisionId,invoice_id:null,revision:2,lifecycleAction:"CANCEL",effectiveAt,next_apply_at:null}];
        return route.fulfill({status:503,json:{error:"uncertain"}});
      }
      return route.fulfill({status:200,json:{result:{decisionId,commandId,state:"pending"}}});
    }
    if(body.action==="dispatch"){
      expect(body.commandId).toBe(commandId);
      Object.assign(view.commands[0],{state:"delivered",receipt:{revision:2,applied_at:view.asOf,projection_sha256:"b".repeat(64)}});
      Object.assign(data.bindings[0],{lifecycle_status:"CANCELLED",last_revision:2});
      return route.fulfill({status:200,json:{result:{commandId,state:"delivered",reviewRequired:null}}});
    }
    return route.fulfill({status:400,json:{error:"unexpected_fixture_action"}});
  }});
  const section=page.getByRole("region",{name:"Cancelamento contratual governado"});
  await section.getByLabel("Licença para cancelamento").selectOption(licenseId);
  await section.getByLabel("Identificador da política").fill("cancel_coverage");
  await section.getByLabel("Autorizar cancelamento somente após o fim da cobertura paga").check();
  await section.getByLabel("Referência da aprovação FM").fill("approval:policy");
  await section.getByRole("button",{name:"Revisar operação contratual"}).click();
  await section.getByLabel("Senha FM para cancelamento").fill("test-only-password");
  await section.getByRole("button",{name:"Confirmar operação contratual"}).click();
  await expect(section.getByText("Revisão da política registrada.",{exact:false})).toBeVisible();
  await section.getByLabel("Operação contratual").selectOption("schedule");
  await section.getByLabel("Data efetiva de cancelamento (UTC)").fill("2026-12-31T12:00");
  await section.getByLabel("Referência do consentimento do cliente").fill("consent:customer");
  await section.getByLabel("Referência da aprovação FM").fill("approval:cancel");
  await section.getByRole("button",{name:"Revisar operação contratual"}).click();
  await expect(section.getByLabel("Senha FM para cancelamento")).toHaveCount(0);
  expect(writes).toHaveLength(1);
  await section.getByLabel("Data efetiva de cancelamento (UTC)").fill("2027-01-01T12:00");
  await section.getByRole("button",{name:"Revisar operação contratual"}).click();
  await section.getByLabel("Senha FM para cancelamento").fill("test-only-password");
  await section.getByRole("button",{name:"Confirmar operação contratual"}).click();
  await expect(section.getByRole("alert")).toContainText("Resultado não confirmado");
  await expect(section.getByLabel("Senha FM para cancelamento")).toHaveValue("");
  await section.getByLabel("Senha FM para cancelamento").fill("new-test-only-password");
  await section.getByRole("button",{name:"Repetir mesma operação contratual"}).click();
  await expect(section.getByText("Cancelamento agendado:",{exact:false})).toBeVisible();
  expect(writes[2].input).toEqual(writes[1].input);
  await expect(page.getByText("Recibo ainda não confirmado.",{exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"Revisar entrega",exact:true})).toHaveCount(0);
  view.asOf=effectiveAt;
  await page.getByRole("button",{name:"Atualizar consulta",exact:true}).click();
  await page.getByRole("button",{name:"Revisar entrega",exact:true}).click();
  await page.getByLabel("Senha da conta corporativa FM").fill("test-only-password");
  await page.getByRole("button",{name:"Entregar licença",exact:true}).click();
  await expect(page.getByText("Recibo de entrega registrado.",{exact:false})).toBeVisible();
  expect(writes.map(w=>w.action)).toEqual(["publish_cancellation_policy","schedule_cancellation","schedule_cancellation","dispatch"]);
  expect(await page.evaluate(()=>({local:localStorage.length,session:sessionStorage.length}))).toEqual({local:0,session:0});
  expect(errors).toEqual(["Failed to load resource: the server responded with a status of 503 (Service Unavailable)"]);
});
