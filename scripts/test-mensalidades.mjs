/**
 * Mensalidades: aviso, baixa pelo Mercado Pago, avanço do vencimento, financeiro, renovação e permissões.
 *   NODE_ENV=test ZAPFLOW_TEST_MEMORY=1 node scripts/test-mensalidades.mjs
 */
process.env.NODE_ENV = 'test';
process.env.ZAPFLOW_TEST_MEMORY = '1';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { startTestServer } from './lib/servidor-de-teste.mjs';
const { db, setSetting, localDate, naUnidade, fecharBoot, avisosDeAcessoSemUnidade, unidadeAtualId } = await import('../server/db.mjs');
await import('../server/transferencia.mjs');
const { encryptSecret } = await import('../server/garimpo-system.mjs');
const { __netGuardTest } = await import('../server/net-guard.mjs');
const c = await import('../server/mensalidades/calculo.mjs');
const mp = await import('../server/mensalidades/mercadopago.mjs');
const envio = await import('../server/mensalidades/envio.mjs');
const m = await import('../server/mensalidades/motor.mjs');

// ── contas puras
assert.equal(c.somarMeses('2027-01-31', 1, 31), '2027-02-28');
assert.equal(c.somarMeses('2027-02-28', 1, 31), '2027-03-31');
assert.equal(c.lerData('31/02/2027'), null);
assert.equal(c.lerData('05/02/2027 23:59'), '2027-02-05');
assert.equal(c.centavos('R$ 1.234,56'), 123456);
const sit = (vencimento, renova_vencimento) => c.situacaoRenovacao({ renova_codigo: 'X', vencimento, renova_vencimento }, '2027-01-10', { renova_antecedencia: 10, renova_tolerancia: 3 });
assert.deepEqual([sit('2027-02-05', '2027-01-12'), sit('2027-02-05', '2027-01-01'), sit('2027-02-05', '2027-02-03'), sit('2027-02-05', '2027-01-28'), sit('2027-01-05', '2027-01-12'), sit('2027-02-05', null)], ['renovar', 'renovar', 'ok', 'programada', 'aguardando_pagamento', 'sem_data']);

// ── serviços de mentira
const f = { pagamentos: [], fora: false, licencas: {} };
const srv = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const r = (s, o) => (res.writeHead(s, { 'Content-Type': 'application/json' }), res.end(typeof o === 'string' ? o : JSON.stringify(o)));
  if (url.pathname.startsWith('/lic/')) return f.licencas[url.pathname.slice(5)] ? r(200, f.licencas[url.pathname.slice(5)]) : r(404, {});
  if (f.fora) return r(503, { message: 'fora' });
  if (url.pathname === '/users/me') return r(200, { id: 9 });
  if (url.pathname === '/checkout/preferences') return r(201, { init_point: 'https://mp.test/pagar' });
  if (url.pathname === '/v1/payments/search') return r(200, { paging: { total: f.pagamentos.length }, results: f.pagamentos.slice(+url.searchParams.get('offset'), +url.searchParams.get('offset') + 50) });
  const p = f.pagamentos.find((x) => url.pathname.endsWith(`/${x.id}`));
  return p ? r(200, p) : r(404, {});
}).listen(0, '127.0.0.1');
await new Promise((r) => srv.once('listening', r));
const base = `http://127.0.0.1:${srv.address().port}`;
mp._apiParaTeste(base);
__netGuardTest.allow.add('127.0.0.1');
const enviadas = [];
let resposta = { sent: true };
envio._envioParaTeste((x) => (enviadas.push(x), resposta));

const hoje = localDate();
const em = (n) => new Date(Date.parse(hoje) + n * 864e5).toISOString().slice(0, 10);
const um = (sql, ...p) => db.prepare(sql).get(...p);
const contato = (id, nome, fone) => db.prepare('INSERT INTO contacts (id, name, phone, created_at) VALUES (?, ?, ?, ?)').run(id, nome, fone, new Date().toISOString());
const rodar = async (o) => {
  await m.rodada(o);
  await m.enviarFila();
  await new Promise((r) => setTimeout(r, 30));
};
const pagar = (ref, extra = {}) => {
  const p = { id: 100 + f.pagamentos.length, status: 'approved', transaction_amount: 89.9, currency_id: 'BRL', payment_method_id: 'pix', external_reference: ref, collector_id: 9, date_approved: new Date().toISOString(), ...extra };
  f.pagamentos.push(p);
  return p;
};
const aberta = (s) => um("SELECT * FROM men_cobrancas WHERE servico_id = ? AND status = 'pendente'", s);
const serv = (s) => um('SELECT * FROM men_servicos WHERE id = ?', s);
fecharBoot();

try {
  await naUnidade(unidadeAtualId(), async () => {
    setSetting('garimpo_connections', { active: { checkout: 'mercadopago' }, providers: { checkout: { mercadopago: { accessToken: encryptSecret('TOK'), webhookSecret: encryptSecret('SEG') } } } });
    contato('c1', 'Ana Souza', '5511988887777');
    contato('c2', 'Beto Lima', '5511977776666');
    const base1 = { descricao: 'Sistema', valor: '89,90' };
    const lic = m.salvarServico({ ...base1, contact_id: 'c1', tipo: 'licenca', vencimento: em(4), renova_codigo: 'L1', renova_vencimento: em(4) });
    const cons = m.salvarServico({ ...base1, contact_id: 'c1', tipo: 'consultoria', descricao: 'Consultoria de TI', vencimento: em(0), renova_codigo: 'não vale' });
    const tv = m.salvarServico({ ...base1, contact_id: 'c2', tipo: 'iptv', vencimento: em(20), renova_codigo: 'U7', renova_vencimento: em(2) });
    assert.equal(serv(cons).renova_codigo, null, 'consultoria não entra em renovação');

    // Desligado por padrão: nada sai sozinho.
    await rodar();
    assert.equal(enviadas.length, 0);
    const aj = { ...m.lerConfig().ajustes, enviar_avisos: true, hora_inicio: 0, hora_fim: 24, hora_resumo: 0 };

    // Mercado Pago fora do ar: ninguém é cobrado.
    m.salvarConfig({ ajustes: aj });
    f.fora = true;
    await rodar();
    assert.equal(enviadas.length, 0);
    f.fora = false;

    // WhatsApp desconectado: a mensagem espera; depois sai uma vez só.
    resposta = { sent: false, aguardar: true, reason: 'não conectado' };
    await rodar();
    enviadas.length = 0;
    resposta = { sent: true };
    await rodar();
    await rodar();
    assert.equal(enviadas.length, 2, 'licença (5 dias antes) e consultoria (hoje), uma vez cada');
    assert.ok(enviadas.some((e) => /vence \*hoje\*/.test(e.texto) && /mp\.test/.test(e.texto)));
    assert.equal(um("SELECT COUNT(*) n FROM messages WHERE agent_name = 'Mensalidades'").n, 2, 'fica na conversa do cliente');
    assert.match(um("SELECT texto FROM avisos WHERE chave LIKE 'mens-resumo%'").texto, /não renovou \(1\): Beto Lima/);

    // Pagamento: valor menor, recusado e enviado por mim não dão baixa; o certo dá, uma vez.
    const ref = aberta(lic).referencia;
    pagar(ref, { transaction_amount: 10 });
    pagar(ref, { status: 'rejected' });
    pagar(null, { collector_id: 5 });
    await rodar();
    assert.equal(serv(lic).vencimento, em(4));
    const bom = pagar(ref);
    await rodar();
    pagar(ref);
    const solto = pagar(null);
    await rodar();
    const prox = c.somarMeses(em(4), 1, Number(em(4).slice(8)));
    assert.equal(serv(lic).vencimento, prox);
    assert.deepEqual(db.prepare('SELECT situacao s FROM men_pagamentos ORDER BY mp_id').all().map((x) => x.s), ['valor_menor', 'conciliado', 'duplicado', 'nao_identificado']);
    const lanc = db.prepare("SELECT * FROM fin_entries WHERE origin_type = 'mensalidade'").all();
    assert.equal(lanc.length, 1);
    assert.deepEqual([lanc[0].status, lanc[0].paid_cents, lanc[0].contact_id], ['paid', 8990, 'c1']);
    assert.equal(enviadas.filter((e) => e.modelo === 'confirmacao').length, 1);
    assert.match(um("SELECT texto FROM avisos WHERE chave LIKE 'mens-pago%'").texto, /Falta você renovar L1/);

    // Ligar o avulso, desfazer e refazer: o financeiro acompanha.
    const cob = aberta(cons).id;
    m.vincularPagamento(String(solto.id), cob);
    assert.notEqual(serv(cons).vencimento, em(0));
    m.desfazerBaixa(cob);
    assert.equal(serv(cons).vencimento, em(0));
    assert.equal(um("SELECT COUNT(*) n FROM fin_entries WHERE origin_type = 'mensalidade' AND status = 'paid'").n, 1);
    m.baixar(cob, 'Dinheiro');
    assert.throws(() => m.baixar(cob), /não está mais em aberto/);
    assert.equal(um("SELECT COUNT(*) n FROM fin_entries WHERE origin_type = 'mensalidade' AND status = 'paid'").n, 2);
    assert.throws(() => m.apagarServico(cons), /histórico/);
    bom.status = 'refunded';
    await rodar();
    assert.ok(um("SELECT 1 FROM avisos WHERE chave LIKE 'mens-estorno%'"));

    // Site das licenças: só o tipo licença é consultado; falha nunca passa por "em dia".
    setSetting('mensalidades_site', { url: `${base}/lic/{codigo}`, campo: 'dados.validade', antes: '', horas: 6 });
    f.licencas.L1 = { dados: { validade: c.dataBr(prox) } };
    await rodar({ forcar: true });
    assert.equal(serv(lic).renova_vencimento, prox);
    assert.equal(m.renovacoes().find((r) => r.id === lic).situacao, 'ok');
    assert.equal(serv(tv).renova_consultada_em, null);
    setSetting('mensalidades_site', { url: `${base}/lic/{codigo}`, campo: '', antes: 'Válida até', horas: 6 });
    f.licencas.L1 = '<p>Emitida 01/01/2020</p><b>válida até</b>: <i>09/09/2030</i>';
    await rodar({ forcar: true });
    assert.equal(serv(lic).renova_vencimento, '2030-09-09');
    delete f.licencas.L1;
    await rodar({ forcar: true });
    assert.match(serv(lic).renova_erro, /HTTP 404/);
    const site = { url: 'https://a.example/{codigo}', cabecalho: 'X-Chave', valor: 'segredo', campo: 'x', antes: '', horas: 6 };
    m.salvarConfig({ ajustes: aj, site });
    assert.ok(!JSON.stringify(m.lerConfig()).includes('segredo') && m.lerConfig().site.temValor);
    m.salvarConfig({ ajustes: aj, site: { ...site, valor: '', url: 'https://b.example/{codigo}' } });
    assert.equal(m.lerConfig().site.temValor, false, 'segredo não segue para outro site');
    assert.throws(() => m.salvarConfig({ ajustes: aj, site: { ...site, url: 'https://{codigo}.example/' } }), /domínio/);

    // Webhook
    const novo = m.salvarServico({ ...base1, contact_id: 'c2', tipo: 'outro', vencimento: em(1) });
    const p = pagar(aberta(novo).referencia);
    const v1 = crypto.createHmac('sha256', 'SEG').update(`id:${p.id};request-id:R;ts:1;`).digest('hex');
    await assert.rejects(m.receberWebhook({ assinatura: `ts=1,v1=${'0'.repeat(64)}`, requestId: 'R', dataId: String(p.id), tipo: 'payment' }), /Assinatura/);
    await m.receberWebhook({ assinatura: `ts=1,v1=${v1}`, requestId: 'R', dataId: String(p.id), tipo: 'payment' });
    assert.notEqual(serv(novo).vencimento, em(1));

    // Falha incerta não se repete sozinha; envio interrompido também não.
    const outro = m.salvarServico({ ...base1, contact_id: 'c2', tipo: 'outro', vencimento: em(-3) });
    resposta = { sent: false, reason: 'timeout' };
    enviadas.length = 0;
    await rodar();
    await rodar();
    assert.equal(enviadas.filter((e) => e.modelo === 'atraso').length, 1);
    resposta = { sent: true };
    for (const { id } of db.prepare("SELECT id FROM men_mensagens WHERE status = 'falhou'").all()) m.reenviar(id);
    await m.enviarFila();
    assert.equal(um("SELECT COUNT(*) n FROM men_mensagens WHERE status = 'falhou'").n, 0);
    // Cliente transferido para outra unidade sai da cobrança.
    db.prepare("UPDATE contacts SET transferido_para = 'x' WHERE id = 'c2'").run();
    assert.ok(!m.painel().abertas.some((x) => x.servico_id === outro));
  });
  assert.deepEqual(avisosDeAcessoSemUnidade(), [], 'todo acesso ao banco tem unidade');
} finally {
  srv.closeAllConnections();
  srv.close();
}

// ── rotas de verdade
const { api, base: url, stop } = await startTestServer();
try {
  assert.equal((await fetch(`${url}/api/mensalidades`)).status, 401);
  assert.equal((await fetch(`${url}/api/webhooks/mercadopago?data.id=1&type=payment`, { method: 'POST' })).status, 401);
  const cli = await api('/api/contacts', { method: 'POST', body: { name: 'Cliente Rota', phone: '11 98888-1111' } });
  const cid = cli.json?.contact?.id || cli.json?.id;
  assert.ok(cid, cli.text);
  const s = await api('/api/mensalidades/servicos', { method: 'POST', body: { contact_id: cid, tipo: 'iptv', descricao: 'TV', valor: '35', vencimento: em(2) } });
  assert.equal(s.status, 200, s.text);
  let p = (await api('/api/mensalidades')).json;
  assert.equal(p.abertas[0].valor_cents, 3500);
  assert.equal((await api(`/api/mensalidades/cobrancas/${p.abertas[0].id}/baixar`, { method: 'POST', body: { forma: 'Pix direto' } })).status, 200);
  p = (await api('/api/mensalidades')).json;
  assert.equal(p.recebido, 3500);
  assert.equal((await api('/api/mensalidades/verificar', { method: 'POST', body: {} })).status, 200);
  assert.equal((await api('/api/mensalidades/servicos', { method: 'POST', body: { contact_id: cid, descricao: 'x', valor: '-1', vencimento: em(1) } })).status, 400);
} finally {
  stop();
}
const { permissaoDaRota } = await import('../server/permissoes.mjs');
assert.deepEqual(permissaoDaRota('PUT', '/api/mensalidades/config'), { modulo: 'configuracoes', acao: 'editar', especial: null });
assert.deepEqual(permissaoDaRota('POST', '/api/mensalidades/cobrancas/x/baixar'), { modulo: 'financeiro', acao: 'editar', especial: null });
console.log('✅ Mensalidades validadas.');
process.exit(0);
