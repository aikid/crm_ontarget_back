const test = require("node:test");
const assert = require("node:assert/strict");
const app = require("../src/app");
const prisma = require("../src/lib/prisma");
const { hashPassword, verifyPassword } = require("../src/auth/password");
const { tokenHash } = require("../src/auth/password-reset");
const env = require("../src/config/env");
const { sessionCookie } = require("../src/auth/session");

let server;
let baseUrl;

test.before(async () => {
  env.email.jsonTransport = true;
  env.email.from = "SysOn Teste <nao-responda@example.test>";
  env.email.resetUrl = "http://localhost:3000";
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test("gestor lista todos os vendedores e cliente somente os vinculados", async () => {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const manager = await login("carlos@ontarget.com.br");
  const clientA = await prisma.client.create({ data: { name: `Cliente vendedores A ${suffix}` } });
  const clientB = await prisma.client.create({ data: { name: `Cliente vendedores B ${suffix}` } });
  const passwordHash = await hashPassword("OnTarget@123");
  const portal = await prisma.user.create({ data: { clientId: clientA.id, name: "Portal A", email: `portal-a-${suffix}@example.test`, initials: "PA", passwordHash, role: "CLIENT" } });
  const sellerUser = await prisma.user.create({ data: { clientId: clientA.id, name: "Vendedor com acesso", email: `seller-a-${suffix}@example.test`, initials: "VA", passwordHash, role: "SELLER", sellerOption: "Todos" } });
  const legacyA = await prisma.store.create({ data: { clientId: clientA.id, name: "Vendedor legado A", shortName: "0km" } });
  const legacyB = await prisma.store.create({ data: { clientId: clientB.id, name: "Vendedor legado B", shortName: "Usado" } });

  try {
    const managerResponse = await request("/api/sellers", { headers: { Cookie: manager.cookie } });
    assert.equal(managerResponse.status, 200);
    const managerIds = new Set((await managerResponse.json()).data.map((seller) => seller.id));
    assert.equal(managerIds.has(sellerUser.id), true);
    assert.equal(managerIds.has(legacyA.id), true);
    assert.equal(managerIds.has(legacyB.id), true);

    const clientSession = await login(portal.email, true);
    const clientResponse = await request("/api/sellers", { headers: { Cookie: clientSession.cookie } });
    assert.equal(clientResponse.status, 200);
    const clientRows = (await clientResponse.json()).data;
    assert.deepEqual(new Set(clientRows.map((seller) => seller.id)), new Set([sellerUser.id, legacyA.id]));
    assert.equal(clientRows.every((seller) => seller.clientId === clientA.id), true);
  } finally {
    await prisma.authSession.deleteMany({ where: { userId: { in: [portal.id, sellerUser.id] } } });
    await prisma.user.deleteMany({ where: { id: { in: [portal.id, sellerUser.id] } } });
    await prisma.store.deleteMany({ where: { id: { in: [legacyA.id, legacyB.id] } } });
    await prisma.client.deleteMany({ where: { id: { in: [clientA.id, clientB.id] } } });
    loginCache.delete(portal.email);
  }
});

test.after(async () => {
  await prisma.authSession.deleteMany();
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

async function request(path, options = {}) {
  return fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.body && !(options.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
}

const loginCache = new Map();

async function login(email, fresh = false) {
  if (!fresh && loginCache.has(email)) return loginCache.get(email);
  const response = await request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password: "OnTarget@123" }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  const setCookie = response.headers.get("set-cookie");
  const session = { body, cookie: setCookie.split(";")[0], setCookie };
  loginCache.set(email, session);
  return session;
}

async function createTestSdr(label) {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const user = await prisma.user.create({
    data: {
      name: `SDR teste ${label}`,
      email: `sdr-${label}-${suffix}@example.test`,
      initials: label.slice(0, 2).toUpperCase(),
      passwordHash: await hashPassword("OnTarget@123"),
      role: "SDR",
    },
  });
  return { user, session: await login(user.email, true) };
}

async function cleanupTestSdrs(...users) {
  await prisma.user.deleteMany({ where: { id: { in: users.map((user) => user.id) } } });
}

test("rejeita credenciais inválidas e não expõe o hash da senha", async () => {
  const invalid = await request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "ana@ontarget.com.br", password: "senha-incorreta" }),
  });
  assert.equal(invalid.status, 401);

  const { body, cookie } = await login("ana@ontarget.com.br");
  assert.equal(body.user.role, "SDR");
  assert.equal("passwordHash" in body.user, false);
  assert.match(cookie, /^ontarget\.sid=/);
  assert.ok(body.csrfToken);
});

test("impede gestor de usar o discador avulso exclusivo do SDR", async () => {
  const manager = await login("carlos@ontarget.com.br");
  const response = await request("/api/telephony/asterisk/dialer/calls", {
    method: "POST",
    headers: { Cookie: manager.cookie, "X-CSRF-Token": manager.body.csrfToken, "Idempotency-Key": "dialer-role-test" },
    body: JSON.stringify({ phone: "11999991234" }),
  });
  assert.equal(response.status, 403);

  const outcome = await request("/api/telephony/asterisk/dialer/calls/call-inexistente/outcome", {
    method: "POST",
    headers: { Cookie: manager.cookie, "X-CSRF-Token": manager.body.csrfToken },
    body: JSON.stringify({ outcome: "VOICEMAIL" }),
  });
  assert.equal(outcome.status, 403);
});

test("recupera a senha sem revelar se o e-mail está cadastrado e invalida o link após o uso", async () => {
  const user = await prisma.user.findUnique({ where: { email: "ana@ontarget.com.br" } });
  const originalPasswordHash = user.passwordHash;
  const rawToken = `reset-${Date.now()}-${"x".repeat(32)}`;
  try {
    const existing = await request("/api/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify({ email: user.email }),
    });
    assert.equal(existing.status, 202);

    const missing = await request("/api/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify({ email: `ausente-${Date.now()}@example.test` }),
    });
    assert.equal(missing.status, 202);
    assert.deepEqual(await missing.json(), await existing.json());

    await prisma.passwordResetToken.deleteMany({ where: { userId: user.id } });
    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: tokenHash(rawToken),
        expiresAt: new Date(Date.now() + 10 * 60_000),
      },
    });

    const changed = await request("/api/auth/reset-password", {
      method: "POST",
      body: JSON.stringify({ token: rawToken, password: "NovaSenha@123" }),
    });
    assert.equal(changed.status, 200);
    const changedUser = await prisma.user.findUnique({ where: { id: user.id } });
    assert.equal(await verifyPassword("NovaSenha@123", changedUser.passwordHash), true);

    const reused = await request("/api/auth/reset-password", {
      method: "POST",
      body: JSON.stringify({ token: rawToken, password: "OutraSenha@123" }),
    });
    assert.equal(reused.status, 400);
  } finally {
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash: originalPasswordHash } });
    await prisma.passwordResetToken.deleteMany({ where: { userId: user.id } });
    loginCache.delete(user.email);
  }
});

test("emite cookie particionado na configuração cross-site de produção", () => {
  const original = { ...env.session };
  try {
    Object.assign(env.session, { sameSite: "none", secure: true, partitioned: true });
    const cookie = sessionCookie("token-de-teste");
    assert.match(cookie, /SameSite=None/);
    assert.match(cookie, /Secure/);
    assert.match(cookie, /Partitioned/);
    assert.match(cookie, /HttpOnly/);
  } finally {
    Object.assign(env.session, original);
  }
});

test("usuário autenticado atualiza o próprio nome e senha sem acessar a gestão geral", async () => {
  const original = await prisma.user.findUnique({ where: { email: "ana@ontarget.com.br" } });
  const { body, cookie } = await login(original.email, true);
  const headers = { Cookie: cookie, "X-CSRF-Token": body.csrfToken };
  try {
    const updated = await request("/api/auth/profile", {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        name: "Ana Perfil Teste",
        newPassword: "PerfilNovo@123",
      }),
    });
    assert.equal(updated.status, 200);
    const payload = await updated.json();
    assert.equal(payload.user.name, "Ana Perfil Teste");
    assert.equal(payload.user.initials, "AP");
    assert.equal(payload.user.email, original.email);
    assert.equal("passwordHash" in payload.user, false);

    const stored = await prisma.user.findUnique({ where: { id: original.id } });
    assert.equal(await verifyPassword("PerfilNovo@123", stored.passwordHash), true);
  } finally {
    await prisma.user.update({
      where: { id: original.id },
      data: { name: original.name, initials: original.initials, passwordHash: original.passwordHash },
    });
    loginCache.delete(original.email);
  }
});

test("exige sessão para acessar a API protegida", async () => {
  const response = await request("/api/session");
  assert.equal(response.status, 401);
});

test("impede uma aba de operar com sessão pertencente a outro usuário", async () => {
  const ana = await login("ana@ontarget.com.br");
  const secondSdr = await createTestSdr("identidade");
  try {
    const mismatched = await request("/api/sdr/campaigns", {
      headers: {
        Cookie: secondSdr.session.cookie,
        "X-OnTarget-Session-User": ana.body.user.id,
      },
    });
    assert.equal(mismatched.status, 401);
    assert.match((await mismatched.json()).error.message, /outro usuário/i);

    const ownSession = await request("/api/sdr/campaigns", {
      headers: {
        Cookie: secondSdr.session.cookie,
        "X-OnTarget-Session-User": secondSdr.user.id,
      },
    });
    assert.equal(ownSession.status, 200);
  } finally {
    await cleanupTestSdrs(secondSdr.user);
  }
});

test("isola o usuário do portal no cliente vinculado", async () => {
  const { body, cookie } = await login("ricardo@brasaldemo.com.br");

  const ownCampaigns = await request("/api/clients/BRASAL/campaigns", {
    headers: { Cookie: cookie },
  });
  assert.equal(ownCampaigns.status, 200);

  const otherClient = await request("/api/clients/SAGA/campaigns", {
    headers: { Cookie: cookie },
  });
  assert.equal(otherClient.status, 403);

  const writeAttempt = await request("/api/leads/lead-001/outcomes", {
    method: "POST",
    headers: { Cookie: cookie, "X-CSRF-Token": body.csrfToken },
    body: JSON.stringify({ result: "no_answer" }),
  });
  assert.equal(writeAttempt.status, 403);

  const adminAttempt = await request("/api/admin/clients", {
    headers: { Cookie: cookie },
  });
  assert.equal(adminAttempt.status, 403);
});

test("aplica papel e identidade do SDR no servidor", async () => {
  const { cookie } = await login("ana@ontarget.com.br");

  const managerDashboard = await request("/api/operations/dashboard", {
    headers: { Cookie: cookie },
  });
  assert.equal(managerDashboard.status, 403);

  const managerCatalog = await request("/api/clients/BRASAL/campaigns", {
    headers: { Cookie: cookie },
  });
  assert.equal(managerCatalog.status, 403);

  const campaignDashboard = await request("/api/campaigns/FEIRAO-VW-AGO/dashboard", {
    headers: { Cookie: cookie },
  });
  assert.equal(campaignDashboard.status, 403);

  const unrestrictedLead = await request("/api/leads/lead-001", {
    headers: { Cookie: cookie },
  });
  assert.equal(unrestrictedLead.status, 403);

  const anotherSdr = await request("/api/sdr/user-sdr-lucas/summary", {
    headers: { Cookie: cookie },
  });
  assert.equal(anotherSdr.status, 403);

  const ownSummary = await request("/api/sdr/user-sdr-ana/summary", {
    headers: { Cookie: cookie },
  });
  assert.equal(ownSummary.status, 200);
});

test("protege mutações com CSRF e invalida a sessão no logout", async () => {
  const { body, cookie } = await login("carlos@ontarget.com.br", true);
  const lead = await prisma.lead.create({
    data: {
      clientId: "BRASAL",
      storeId: "BRASAL-SIA",
      campaignId: "FEIRAO-VW-AGO",
      name: "Lead temporário de logout",
      phone: `+55619${Date.now().toString().slice(-8)}`,
      vehicle: "Teste",
      origin: "Teste automatizado",
      reservedById: body.user.id,
      reservedAt: new Date(),
      reservedUntil: new Date(Date.now() + 15 * 60_000),
    },
  });

  const withoutCsrf = await request("/api/auth/logout", {
    method: "POST",
    headers: { Cookie: cookie },
  });
  assert.equal(withoutCsrf.status, 403);

  const logout = await request("/api/auth/logout", {
    method: "POST",
    headers: { Cookie: cookie, "X-CSRF-Token": body.csrfToken },
  });
  assert.equal(logout.status, 204);

  const releasedLead = await prisma.lead.findUnique({ where: { id: lead.id } });
  assert.equal(releasedLead.reservedById, null);
  assert.equal(releasedLead.reservedAt, null);
  assert.equal(releasedLead.reservedUntil, null);

  const afterLogout = await request("/api/auth/session", {
    headers: { Cookie: cookie },
  });
  assert.equal(afterLogout.status, 401);
  await prisma.lead.delete({ where: { id: lead.id } });
  loginCache.delete("carlos@ontarget.com.br");
});

test("gestor mantém a hierarquia cliente, loja, campanha e usuário", async () => {
  const { body, cookie } = await login("carlos@ontarget.com.br");
  const suffix = Date.now().toString(36);
  let clientId;
  let storeId;
  let campaignId;
  let userId;
  let accessUserId;
  const mutationHeaders = { Cookie: cookie, "X-CSRF-Token": body.csrfToken };

  try {
    const clientResponse = await request("/api/admin/clients", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({ name: `Cliente teste ${suffix}`, email: `cliente-${suffix}@example.com` }),
    });
    assert.equal(clientResponse.status, 201);
    const createdClient = await clientResponse.json();
    clientId = createdClient.id;
    assert.equal(createdClient.email, `cliente-${suffix}@example.com`);

    const accessResponse = await request(`/api/admin/clients/${clientId}/access`, {
      method: "POST",
      headers: mutationHeaders,
    });
    assert.equal(accessResponse.status, 200);
    const access = await accessResponse.json();
    accessUserId = access.userId;
    assert.equal(access.email, createdClient.email);
    assert.equal(access.emailSent, true);
    const accessUser = await prisma.user.findUnique({ where: { id: accessUserId } });
    assert.equal(accessUser.role, "CLIENT");
    assert.equal(accessUser.clientId, clientId);
    assert.equal(await prisma.passwordResetToken.count({ where: { userId: accessUserId, usedAt: null } }), 1);

    const storeResponse = await request("/api/admin/stores", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({ clientId, name: `Loja teste ${suffix}`, shortName: "Loja teste" }),
    });
    assert.equal(storeResponse.status, 201);
    storeId = (await storeResponse.json()).id;

    const invalidCampaign = await request("/api/admin/campaigns", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({
        clientId,
        storeId: "BRASAL-SIA",
        name: "Campanha inválida",
        startDate: "2026-10-01",
        endDate: "2026-10-10",
      }),
    });
    assert.equal(invalidCampaign.status, 400);

    const campaignResponse = await request("/api/admin/campaigns", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({
        clientId,
        storeId,
        name: `Campanha teste ${suffix}`,
        startDate: "2026-10-01",
        endDate: "2026-10-10",
      }),
    });
    assert.equal(campaignResponse.status, 201);
    campaignId = (await campaignResponse.json()).id;

    const userResponse = await request("/api/admin/users", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({
        clientId,
        name: "Usuário Portal Teste",
        email: `portal-${suffix}@example.com`,
        role: "CLIENT",
        password: "SenhaTeste@123",
      }),
    });
    assert.equal(userResponse.status, 201);
    const createdUser = await userResponse.json();
    userId = createdUser.id;
    assert.equal(createdUser.clientId, clientId);
    assert.equal("passwordHash" in createdUser, false);

    const selfLockout = await request(`/api/admin/users/${body.user.id}`, {
      method: "PATCH",
      headers: mutationHeaders,
      body: JSON.stringify({ active: false }),
    });
    assert.equal(selfLockout.status, 409);

    const deactivate = await request(`/api/admin/clients/${clientId}`, {
      method: "PATCH",
      headers: mutationHeaders,
      body: JSON.stringify({ active: false }),
    });
    assert.equal(deactivate.status, 200);

    const blockedChild = await request("/api/admin/stores", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({ clientId, name: "Loja bloqueada", shortName: "Bloqueada" }),
    });
    assert.equal(blockedChild.status, 400);
  } finally {
    if (userId) await prisma.user.delete({ where: { id: userId } });
    if (accessUserId) await prisma.user.delete({ where: { id: accessUserId } });
    if (campaignId) await prisma.campaign.delete({ where: { id: campaignId } });
    if (storeId) await prisma.store.delete({ where: { id: storeId } });
    if (clientId) await prisma.client.delete({ where: { id: clientId } });
  }
});

test("gestor exclui cadastros vazios e preserva estruturas com vínculos", async () => {
  const { body, cookie } = await login("carlos@ontarget.com.br");
  const headers = { Cookie: cookie, "X-CSRF-Token": body.csrfToken };
  const suffix = `${Date.now().toString(36)}-delete`;
  let clientId;
  let storeId;
  let campaignId;

  try {
    const clientResponse = await request("/api/admin/clients", {
      method: "POST", headers, body: JSON.stringify({ name: `Cliente ${suffix}`, email: `${suffix}@example.com` }),
    });
    assert.equal(clientResponse.status, 201);
    clientId = (await clientResponse.json()).id;

    const storeResponse = await request("/api/admin/stores", {
      method: "POST", headers, body: JSON.stringify({ clientId, name: `Vendedor ${suffix}`, shortName: "Todos" }),
    });
    assert.equal(storeResponse.status, 201);
    storeId = (await storeResponse.json()).id;

    const campaignResponse = await request("/api/admin/campaigns", {
      method: "POST",
      headers,
      body: JSON.stringify({ clientId, storeId, name: `Ação ${suffix}`, startDate: "2026-11-01", endDate: "2026-11-30" }),
    });
    assert.equal(campaignResponse.status, 201);
    campaignId = (await campaignResponse.json()).id;

    const protectedClient = await request(`/api/admin/clients/${clientId}`, { method: "DELETE", headers });
    assert.equal(protectedClient.status, 409);
    const protectedStore = await request(`/api/admin/stores/${storeId}`, { method: "DELETE", headers });
    assert.equal(protectedStore.status, 409);

    const deletedCampaign = await request(`/api/admin/campaigns/${campaignId}`, { method: "DELETE", headers });
    assert.equal(deletedCampaign.status, 204);
    campaignId = null;
    const deletedStore = await request(`/api/admin/stores/${storeId}`, { method: "DELETE", headers });
    assert.equal(deletedStore.status, 204);
    storeId = null;
    const deletedClient = await request(`/api/admin/clients/${clientId}`, { method: "DELETE", headers });
    assert.equal(deletedClient.status, 204);
    clientId = null;
  } finally {
    if (campaignId) await prisma.campaign.delete({ where: { id: campaignId } });
    if (storeId) await prisma.store.delete({ where: { id: storeId } });
    if (clientId) await prisma.client.delete({ where: { id: clientId } });
  }
});

test("banco rejeita lead fora da hierarquia da campanha", async () => {
  await assert.rejects(
    prisma.lead.create({
      data: {
        clientId: "BRASAL",
        campaignId: "FEIRAO-VW-AGO",
        storeId: "BRASAL-TAGUATINGA",
        name: "Lead inconsistente",
        phone: "+5561999990000",
        vehicle: "Teste",
        origin: "Teste",
      },
    }),
    (error) => error.code === "P2003",
  );
});

test("importa telefones repetidos e rejeita somente linhas inválidas", async () => {
  const { body, cookie } = await login("carlos@ontarget.com.br");
  const form = new FormData();
  form.set("clientId", "BRASAL");
  form.set("campaignId", "FEIRAO-VW-AGO");
  form.set("file", new Blob([[
    "Ação;Numero;Nome Cliente;ORIGEM;DIA DA AÇÃO",
    "Feirão / Loja SIA;(61) 99999-7770;Lead Importado;;10/11/2026",
    "Evento inválido;123;Telefone Ruim;Meta;31/02/2026",
    "Feirão / Loja SIA;+5561999998877;Lead Existente;Site;11/11/2026",
    "Feirão / Loja SIA;+5561999997770;Lead Duplicado;Site;12/11/2026",
  ].join("\n")], { type: "text/csv" }), "leads.csv");

  let batchId;
  try {
    const response = await request("/api/admin/imports", {
      method: "POST",
      headers: { Cookie: cookie, "X-CSRF-Token": body.csrfToken },
      body: form,
    });
    assert.equal(response.status, 201);
    const batch = await response.json();
    batchId = batch.id;
    assert.equal(batch.totalRows, 4);
    assert.equal(batch.importedRows, 3);
    assert.equal(batch.rejectedRows, 1);
    assert.equal(batch.status, "COMPLETED_WITH_ERRORS");
    assert.equal(batch.campaign.name, "Feirão Volkswagen Agosto");
    assert.deepEqual(new Set(batch.errors.map((error) => error.code)), new Set(["INVALID_ROW"]));

    const leads = await prisma.lead.findMany({ where: { importBatchId: batch.id }, orderBy: { importRow: "asc" } });
    assert.equal(leads.length, 3);
    assert.deepEqual(leads.map((lead) => lead.importRow), [2, 4, 5]);
    assert.equal(leads.filter((lead) => lead.phone === "+5561999997770").length, 2);
    assert.equal(leads[0].action, "Feirão / Loja SIA");
    assert.equal(leads[0].origin, "");
    assert.equal(leads[0].vehicle, null);
    assert.equal(leads[0].actionDate.toISOString(), "2026-11-10T15:00:00.000Z");
  } finally {
    if (batchId) {
      const imported = await prisma.lead.count({ where: { importBatchId: batchId } });
      await prisma.lead.deleteMany({ where: { importBatchId: batchId } });
      await prisma.importBatch.delete({ where: { id: batchId } });
      if (imported) await prisma.campaign.update({ where: { id: "FEIRAO-VW-AGO" }, data: { receivedLeads: { decrement: imported } } });
    }
  }
});

async function createQueueFixture(leadCount = 1) {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const client = await prisma.client.create({ data: { name: `Cliente fila ${suffix}` } });
  const store = await prisma.store.create({ data: { clientId: client.id, name: `Loja fila ${suffix}`, shortName: "Fila" } });
  const campaign = await prisma.campaign.create({
    data: {
      clientId: client.id,
      storeId: store.id,
      name: `Campanha fila ${suffix}`,
      status: "ACTIVE",
      startDate: new Date("2026-10-01T03:00:00Z"),
      endDate: new Date("2026-12-31T03:00:00Z"),
      receivedLeads: leadCount,
    },
  });
  const leads = [];
  for (let index = 0; index < leadCount; index += 1) {
    leads.push(await prisma.lead.create({
      data: {
        clientId: client.id,
        storeId: store.id,
        campaignId: campaign.id,
        name: `Lead fila ${index + 1}`,
        phone: `+55619990${String(Date.now() % 1000000).padStart(6, "0")}${index}`,
        vehicle: "Veículo teste",
        origin: "Teste de integração",
      },
    }));
  }
  return { client, store, campaign, leads };
}

async function cleanupQueueFixture(fixture) {
  await prisma.attempt.deleteMany({ where: { lead: { campaignId: fixture.campaign.id } } });
  await prisma.callback.deleteMany({ where: { lead: { campaignId: fixture.campaign.id } } });
  await prisma.call.deleteMany({ where: { lead: { campaignId: fixture.campaign.id } } });
  await prisma.lead.deleteMany({ where: { campaignId: fixture.campaign.id } });
  await prisma.campaign.delete({ where: { id: fixture.campaign.id } });
  await prisma.store.delete({ where: { id: fixture.store.id } });
  await prisma.client.delete({ where: { id: fixture.client.id } });
}

test("reserva um único lead sob concorrência e exige o SDR proprietário", async () => {
  const fixture = await createQueueFixture(1);
  const firstSdr = await createTestSdr("primeiro");
  const secondSdr = await createTestSdr("segundo");
  const ana = firstSdr.session;
  const lucas = secondSdr.session;
  const payload = JSON.stringify({ campaignId: fixture.campaign.id });

  try {
    const responses = await Promise.all([
      request("/api/sdr/queue/claim", { method: "POST", headers: { Cookie: ana.cookie, "X-CSRF-Token": ana.body.csrfToken }, body: payload }),
      request("/api/sdr/queue/claim", { method: "POST", headers: { Cookie: lucas.cookie, "X-CSRF-Token": lucas.body.csrfToken }, body: payload }),
    ]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 404]);

    const winnerIndex = responses.findIndex((response) => response.status === 200);
    const winner = winnerIndex === 0 ? ana : lucas;
    const loser = winnerIndex === 0 ? lucas : ana;
    const claimed = await responses[winnerIndex].json();
    assert.equal(claimed.id, fixture.leads[0].id);
    assert.equal(claimed.reservation.sdr.id, winner.body.user.id);

    const queueSummary = await request(`/api/sdr/queue/summary?campaignId=${fixture.campaign.id}`, {
      headers: { Cookie: winner.cookie },
    });
    assert.equal(queueSummary.status, 200);
    assert.deepEqual(await queueSummary.json(), { total: 1, remaining: 1, available: 0, reserved: 1 });

    const idempotent = await request("/api/sdr/queue/claim", {
      method: "POST",
      headers: { Cookie: winner.cookie, "X-CSRF-Token": winner.body.csrfToken },
      body: payload,
    });
    assert.equal(idempotent.status, 200);
    assert.equal((await idempotent.json()).id, claimed.id);

    const foreignOutcome = await request(`/api/leads/${claimed.id}/outcomes`, {
      method: "POST",
      headers: { Cookie: loser.cookie, "X-CSRF-Token": loser.body.csrfToken },
      body: JSON.stringify({ outcome: "QUALIFIED" }),
    });
    assert.equal(foreignOutcome.status, 409);

    const linkedCall = await prisma.call.create({
      data: { leadId: claimed.id, sdrId: winner.body.user.id, provider: "asterisk", status: "ENDED", endedAt: new Date() },
    });
    const ownOutcome = await request(`/api/leads/${claimed.id}/outcomes`, {
      method: "POST",
      headers: { Cookie: winner.cookie, "X-CSRF-Token": winner.body.csrfToken },
      body: JSON.stringify({ outcome: "NO_ANSWER", notes: "Sem resposta", callId: linkedCall.id }),
    });
    assert.equal(ownOutcome.status, 201);
    const updated = await ownOutcome.json();
    assert.equal(updated.attempts, 1);
    assert.equal(updated.statusCode, "PENDING");
    assert.equal(updated.reservation, null);
    const linkedAttemptId = (await prisma.call.findUnique({ where: { id: linkedCall.id } })).attemptId;
    assert.ok(linkedAttemptId);

    const repeatedOutcome = await request(`/api/leads/${claimed.id}/outcomes`, {
      method: "POST",
      headers: { Cookie: winner.cookie, "X-CSRF-Token": winner.body.csrfToken },
      body: JSON.stringify({ outcome: "NO_ANSWER", notes: "Sem resposta", callId: linkedCall.id }),
    });
    assert.equal(repeatedOutcome.status, 200);
    assert.equal((await repeatedOutcome.json()).attempts, 1);
    assert.equal(await prisma.attempt.count({ where: { leadId: claimed.id } }), 1);
    assert.equal((await prisma.call.findUnique({ where: { id: linkedCall.id } })).attemptId, linkedAttemptId);

    const assignedLead = await prisma.lead.findUnique({ where: { id: claimed.id } });
    assert.equal(assignedLead.assignedSdrId, winner.body.user.id);
    assert.ok(assignedLead.assignmentExpiresAt > new Date());

    const foreignClaim = await request("/api/sdr/queue/claim", {
      method: "POST",
      headers: { Cookie: loser.cookie, "X-CSRF-Token": loser.body.csrfToken },
      body: payload,
    });
    assert.equal(foreignClaim.status, 404);

    const ownerClaim = await request("/api/sdr/queue/claim", {
      method: "POST",
      headers: { Cookie: winner.cookie, "X-CSRF-Token": winner.body.csrfToken },
      body: payload,
    });
    assert.equal(ownerClaim.status, 200);
    assert.equal((await ownerClaim.json()).id, claimed.id);
  } finally {
    await cleanupQueueFixture(fixture);
    await cleanupTestSdrs(firstSdr.user, secondSdr.user);
  }
});

test("troca de campanha libera a reserva anterior e seleciona o lead da nova fila", async () => {
  const previousFixture = await createQueueFixture(1);
  const nextFixture = await createQueueFixture(1);
  const emptyFixture = await createQueueFixture(0);
  const testSdr = await createTestSdr("troca-campanha");
  const session = testSdr.session;
  const headers = { Cookie: session.cookie, "X-CSRF-Token": session.body.csrfToken };

  try {
    const firstClaim = await request("/api/sdr/queue/claim", {
      method: "POST",
      headers,
      body: JSON.stringify({ campaignId: previousFixture.campaign.id }),
    });
    assert.equal(firstClaim.status, 200);
    assert.equal((await firstClaim.json()).id, previousFixture.leads[0].id);

    const switched = await request("/api/sdr/queue/switch", {
      method: "POST",
      headers,
      body: JSON.stringify({ campaignId: nextFixture.campaign.id }),
    });
    assert.equal(switched.status, 200);
    assert.equal((await switched.json()).lead.id, nextFixture.leads[0].id);

    const previousLead = await prisma.lead.findUnique({ where: { id: previousFixture.leads[0].id } });
    const nextLead = await prisma.lead.findUnique({ where: { id: nextFixture.leads[0].id } });
    assert.equal(previousLead.reservedById, null);
    assert.equal(nextLead.reservedById, session.body.user.id);

    const switchedToEmpty = await request("/api/sdr/queue/switch", {
      method: "POST",
      headers,
      body: JSON.stringify({ campaignId: emptyFixture.campaign.id }),
    });
    assert.equal(switchedToEmpty.status, 200);
    assert.deepEqual(await switchedToEmpty.json(), { lead: null });
    assert.equal((await prisma.lead.findUnique({ where: { id: nextFixture.leads[0].id } })).reservedById, null);
  } finally {
    await cleanupQueueFixture(previousFixture);
    await cleanupQueueFixture(nextFixture);
    await cleanupQueueFixture(emptyFixture);
    await cleanupTestSdrs(testSdr.user);
  }
});

test("caixa postal limita três tentativas, retorno sai da fila e agendado vira sucesso", async () => {
  const fixture = await createQueueFixture(2);
  const testSdr = await createTestSdr("tentativas");
  const ana = testSdr.session;
  const headers = { Cookie: ana.cookie, "X-CSRF-Token": ana.body.csrfToken };
  const claimBody = JSON.stringify({ campaignId: fixture.campaign.id });

  try {
    const exhaustedLead = fixture.leads[0];
    for (let sequence = 1; sequence <= 3; sequence += 1) {
      const claim = await request("/api/sdr/queue/claim", { method: "POST", headers, body: claimBody });
      assert.equal(claim.status, 200);
      const current = await claim.json();
      assert.equal(current.id, exhaustedLead.id);
      const outcome = await request(`/api/leads/${current.id}/outcomes`, {
        method: "POST", headers, body: JSON.stringify({ outcome: "VOICEMAIL" }),
      });
      assert.equal(outcome.status, 201);
      const saved = await outcome.json();
      assert.equal(saved.attempts, sequence);
      assert.equal(saved.statusCode, sequence === 3 ? "LIMBO" : "PENDING");
      assert.equal(Boolean(saved.reservation), sequence < 3);
    }

    const limboLead = await prisma.lead.findUnique({ where: { id: exhaustedLead.id } });
    assert.equal(limboLead.status, "LIMBO");
    assert.equal(limboLead.assignedSdrId, null);
    assert.equal(limboLead.assignmentExpiresAt, null);

    const callbackClaim = await request("/api/sdr/queue/claim", { method: "POST", headers, body: claimBody });
    assert.equal(callbackClaim.status, 200);
    const callbackLead = await callbackClaim.json();
    assert.equal(callbackLead.id, fixture.leads[1].id);
    const callbackAt = new Date(Date.now() + 10 * 60_000);
    const callbackOutcome = await request(`/api/leads/${callbackLead.id}/outcomes`, {
      method: "POST",
      headers,
      body: JSON.stringify({ outcome: "CALLBACK", callback: { scheduledAt: callbackAt.toISOString() }, notes: "Retornar em dez minutos" }),
    });
    assert.equal(callbackOutcome.status, 201);

    const emptyAutomaticQueue = await request("/api/sdr/queue/claim", { method: "POST", headers, body: claimBody });
    assert.equal(emptyAutomaticQueue.status, 404);

    await prisma.callback.update({ where: { leadId: callbackLead.id }, data: { scheduledAt: new Date(Date.now() - 60_000) } });
    const callbacks = await request(`/api/sdr/callbacks/today?campaignId=${fixture.campaign.id}`, { headers: { Cookie: ana.cookie } });
    assert.equal(callbacks.status, 200);
    const callbackList = await callbacks.json();
    assert.equal(callbackList.data.length, 1);
    assert.equal(callbackList.data[0].lead.id, callbackLead.id);
    assert.equal(callbackList.data[0].due, true);

    const explicitClaim = await request(`/api/sdr/callbacks/${callbackLead.id}/claim`, { method: "POST", headers });
    assert.equal(explicitClaim.status, 200);
    const appointmentDate = new Date(Date.now() + 30 * 24 * 60 * 60_000);
    const appointmentDateValue = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(appointmentDate);
    const appointmentDateLabel = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo" }).format(appointmentDate);
    const scheduled = await request(`/api/leads/${callbackLead.id}/outcomes`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        outcome: "SCHEDULED",
        vehicle: "T-Cross Comfortline",
        appointment: { date: appointmentDateValue, period: "Tarde", seller: "Carlos Mendes" },
      }),
    });
    assert.equal(scheduled.status, 201);
    const scheduledLead = await scheduled.json();
    assert.equal(scheduledLead.attempts, 2);
    assert.equal(scheduledLead.statusCode, "SCHEDULED");
    assert.equal(scheduledLead.vehicle, "T-Cross Comfortline");
    assert.equal(scheduledLead.qualification.type, "Agendado");
    assert.deepEqual(scheduledLead.appointment, {
      date: appointmentDateLabel,
      period: "Tarde",
      seller: "Carlos Mendes",
      notes: null,
    });
  } finally {
    await cleanupQueueFixture(fixture);
    await cleanupTestSdrs(testSdr.user);
  }
});

test("dashboard e consulta de leads usam tentativas reais e respeitam filtros", async () => {
  const fixture = await createQueueFixture(2);
  const manager = await login("carlos@ontarget.com.br");
  const portal = await login("ricardo@brasaldemo.com.br");
  const registeredAt = new Date("2026-10-04T15:00:00Z");

  try {
    await prisma.attempt.createMany({ data: [
      { leadId: fixture.leads[0].id, sdrId: "user-sdr-ana", sequence: 1, outcome: "DIRECTED", notes: "Perfil confirmado", startedAt: registeredAt, finishedAt: registeredAt, createdAt: registeredAt },
      { leadId: fixture.leads[1].id, sdrId: "user-sdr-lucas", sequence: 1, outcome: "NO_ANSWER", notes: "Sem resposta", startedAt: registeredAt, finishedAt: registeredAt, createdAt: registeredAt },
    ] });
    await prisma.lead.update({ where: { id: fixture.leads[0].id }, data: { status: "DIRECTED", attempts: 1, lastContact: registeredAt } });
    await prisma.lead.update({ where: { id: fixture.leads[1].id }, data: { status: "PENDING", attempts: 1, lastContact: registeredAt } });

    const dashboard = await request(`/api/operations/dashboard?dateFrom=2026-10-04&dateTo=2026-10-04&campaignId=${fixture.campaign.id}`, {
      headers: { Cookie: manager.cookie },
    });
    assert.equal(dashboard.status, 200);
    const indicators = await dashboard.json();
    assert.equal(indicators.kpis.worked, 2);
    assert.equal(indicators.kpis.attempts, 2);
    assert.equal(indicators.kpis.contacts, 1);
    assert.equal(indicators.kpis.qualified, 1);
    assert.equal(indicators.kpis.conversion, 100);
    assert.equal(indicators.outcomes.find((item) => item.code === "DIRECTED").value, 1);
    assert.equal(indicators.analytics.baseTotal, 2);
    assert.equal(indicators.analytics.directed, 1);
    assert.equal(indicators.analytics.daily[0].attempts, 2);
    assert.equal(indicators.analytics.daily[0].contacts, 1);
    assert.equal(indicators.analytics.attemptSequence[0].attempts, 2);
    assert.equal(indicators.analytics.campaigns[0].positive, 1);

    const leadSearch = await request(`/api/operations/leads?campaignId=${fixture.campaign.id}&search=Lead%20fila%201`, {
      headers: { Cookie: manager.cookie },
    });
    assert.equal(leadSearch.status, 200);
    const result = await leadSearch.json();
    assert.equal(result.pagination.total, 1);
    assert.equal(result.data[0].id, fixture.leads[0].id);
    assert.equal(result.data[0].history.length, 1);
    assert.equal(result.data[0].history[0].result, "Direcionado");

    const directedFilter = await request(`/api/operations/leads?campaignId=${fixture.campaign.id}&status=DIRECTED`, {
      headers: { Cookie: manager.cookie },
    });
    assert.equal(directedFilter.status, 200);
    assert.equal((await directedFilter.json()).pagination.total, 1);

    const invalidStatus = await request(`/api/operations/leads?campaignId=${fixture.campaign.id}&status=UNKNOWN`, {
      headers: { Cookie: manager.cookie },
    });
    assert.equal(invalidStatus.status, 400);

    const portalAccess = await request("/api/operations/leads", { headers: { Cookie: portal.cookie } });
    assert.equal(portalAccess.status, 403);
  } finally {
    await cleanupQueueFixture(fixture);
  }
});

test("somente gestor pode consultar ou baixar gravações", async () => {
  const manager = await login("carlos@ontarget.com.br");
  const portal = await login("ricardo@brasaldemo.com.br");
  const sdr = await login("ana@ontarget.com.br");
  const path = "/api/telephony/asterisk/calls/call-inexistente/recording";
  assert.equal((await request(path, { headers: { Cookie: portal.cookie } })).status, 403);
  assert.equal((await request(path, { headers: { Cookie: sdr.cookie } })).status, 403);
  assert.equal((await request(path, { headers: { Cookie: manager.cookie } })).status, 404);
});

test("integração Python lista gravações e salva auditoria sem duplicidade", async () => {
  const fixture = await createQueueFixture(1);
  const portalUser = await prisma.user.create({
    data: {
      clientId: fixture.client.id,
      name: "Portal auditoria",
      email: `portal-auditoria-${Date.now()}@example.test`,
      initials: "PA",
      passwordHash: await hashPassword("OnTarget@123"),
      role: "CLIENT",
    },
  });
  const portal = await login(portalUser.email, true);
  const token = "token-tecnico-de-auditoria-com-mais-de-32-caracteres";
  const previousToken = env.auditIntegration.token;
  env.auditIntegration.token = token;
  try {
    const attempt = await prisma.attempt.create({
      data: {
        leadId: fixture.leads[0].id,
        sdrId: "user-sdr-ana",
        sequence: 1,
        outcome: "DIRECTED",
        notes: "Cliente direcionado",
      },
    });
    const call = await prisma.call.create({
      data: {
        leadId: fixture.leads[0].id,
        sdrId: "user-sdr-ana",
        attemptId: attempt.id,
        provider: "asterisk",
        status: "ENDED",
        durationSec: 42,
        endedAt: new Date(),
        recording: {
          create: {
            name: `call-audit-${Date.now()}`,
            status: "STORED_LOCAL",
            verifiedAt: new Date(),
            retentionDeleteAfter: new Date(Date.now() + 60 * 86_400_000),
          },
        },
      },
      include: { recording: true },
    });
    const headers = { Authorization: `Bearer ${token}` };
    await prisma.lead.update({
      where: { id: fixture.leads[0].id },
      data: { auditNotes: "Observação manual do gestor.", sellerOption: "Usado" },
    });
    const unauditedPortalList = await request(`/api/campaigns/${fixture.campaign.id}/leads`, { headers: { Cookie: portal.cookie } });
    assert.equal(unauditedPortalList.status, 200);
    assert.equal((await unauditedPortalList.json()).pagination.total, 0);
    assert.equal((await request(`/api/leads/${fixture.leads[0].id}`, { headers: { Cookie: portal.cookie } })).status, 404);
    assert.equal((await request("/api/integrations/audit/recordings", {
      headers: { Authorization: "Bearer inválido" },
    })).status, 401);
    const pendingResponse = await request("/api/integrations/audit/recordings", { headers });
    assert.equal(pendingResponse.status, 200);
    const pending = await pendingResponse.json();
    const item = pending.data.find((entry) => entry.recordingId === call.recording.id);
    assert.equal(item.callId, call.id);
    assert.equal(item.attemptId, attempt.id);
    assert.equal(item.attempt.outcome, "DIRECTED");

    const payload = JSON.stringify({
      classification: "APROVADO",
      confidence: "ALTA",
      evidence: "Cliente confirmou interesse.",
      summary: "Cliente confirmou interesse e veículo durante a ligação.",
      modelVersion: "auditor-python-v1",
    });
    const endpoint = `/api/integrations/audit/recordings/${call.recording.id}/audit`;
    assert.equal((await request(endpoint, { method: "PUT", headers, body: payload })).status, 201);
    assert.equal((await request(endpoint, { method: "PUT", headers, body: payload })).status, 200);
    assert.equal(await prisma.audit.count({ where: { recordingId: call.recording.id } }), 1);
    const auditedLead = await prisma.lead.findUnique({ where: { id: fixture.leads[0].id } });
    assert.equal(auditedLead.audit, "APROVADO");
    assert.equal(auditedLead.auditSummary, "Cliente confirmou interesse e veículo durante a ligação.");
    assert.equal(auditedLead.auditNotes, "Observação manual do gestor.");
    assert.equal(auditedLead.sellerOption, "Usado");
    assert.equal(auditedLead.status, "PENDING");
    assert.equal(auditedLead.attempts, 0);

    const auditedPortalList = await request(`/api/campaigns/${fixture.campaign.id}/leads`, { headers: { Cookie: portal.cookie } });
    assert.equal(auditedPortalList.status, 200);
    assert.equal((await auditedPortalList.json()).pagination.total, 1);
    assert.equal((await request(`/api/leads/${fixture.leads[0].id}`, { headers: { Cookie: portal.cookie } })).status, 200);

    const queryAudit = await request(endpoint, { headers });
    assert.equal(queryAudit.status, 200);
    const persistedAudit = await queryAudit.json();
    assert.equal(persistedAudit.classification, "APROVADO");
    assert.equal(persistedAudit.summary, "Cliente confirmou interesse e veículo durante a ligação.");
    assert.equal(persistedAudit.sellerOption, "Usado");
    assert.equal(persistedAudit.confidence, "ALTA");

    const updatedPayload = JSON.stringify({
      classification: "REVISAR",
      confidence: "MÉDIA",
      summary: "Auditoria atualizada sem alterar a operação.",
      sellerOption: "0km",
      modelVersion: "auditor-python-v2",
    });
    assert.equal((await request(endpoint, { method: "PUT", headers, body: updatedPayload })).status, 200);

    const manager = await login("carlos@ontarget.com.br");
    const edited = await request(`/api/operations/leads/${fixture.leads[0].id}/audit-fields`, {
      method: "PATCH",
      headers: { Cookie: manager.cookie, "X-CSRF-Token": manager.body.csrfToken },
      body: JSON.stringify({ auditNotes: "Revisado pelo gestor.", sellerOption: "0km" }),
    });
    assert.equal(edited.status, 200);
    const editedLead = await edited.json();
    assert.equal(editedLead.audit.status, "REVISAR");
    assert.equal(editedLead.auditSummary, "Auditoria atualizada sem alterar a operação.");
    assert.equal(editedLead.auditNotes, "Revisado pelo gestor.");
    assert.equal(editedLead.sellerOption, "0km");

    const afterAudit = await request("/api/integrations/audit/recordings", { headers });
    assert.equal((await afterAudit.json()).data.some((entry) => entry.recordingId === call.recording.id), false);
    assert.equal((await request("/api/telephony/asterisk/calls/inexistente/recording", { headers })).status, 404);
  } finally {
    env.auditIntegration.token = previousToken;
    await prisma.user.delete({ where: { id: portalUser.id } });
    await cleanupQueueFixture(fixture);
  }
});
