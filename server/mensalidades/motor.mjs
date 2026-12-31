// Mensalidades: serviços recorrentes por cliente (licença, consultoria, IPTV, outro), cobrança por
// WhatsApp, baixa pelos pagamentos do Mercado Pago e o que falta renovar no fornecedor.
//
// - Uma cobrança por serviço e vencimento. Pagar avança o vencimento do serviço.
// - Sem resposta do Mercado Pago ninguém é cobrado: evita cobrar quem já pagou.
// - Cada aviso tem chave única: não sai duas vezes, mesmo reiniciando no meio do envio.
import crypto from 'node:crypto';
import { db, uid, getSetting, setSetting, localDate, horaLocal, aoAbrirUnidade, unidadeAtualId } from '../db.mjs';
import { getDecryptedConnectionConfig, encryptSecret, decryptSecret } from '../garimpo-system.mjs';
import { createFinancialEntry, logFinanceAudit } from '../finance-v3.mjs';
import { criarAviso } from '../avisos.mjs';
import { safeFetch } from '../net-guard.mjs';
import { centavos, dataBr, diffDias, lerData, reais, situacaoRenovacao, somarMeses } from './calculo.mjs';
import * as mp from './mercadopago.mjs';
import { enviarMensagem } from './envio.mjs';

aoAbrirUnidade(() => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS men_servicos (
      id TEXT PRIMARY KEY,
      contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      tipo TEXT NOT NULL DEFAULT 'outro',
      descricao TEXT NOT NULL,
      valor_cents INTEGER NOT NULL,
      vencimento TEXT NOT NULL,
      dia INTEGER NOT NULL,
      meses INTEGER NOT NULL DEFAULT 1,
      ativo INTEGER NOT NULL DEFAULT 1,
      avisar INTEGER NOT NULL DEFAULT 1,
      renova_codigo TEXT,
      renova_vencimento TEXT,
      renova_consultada_em TEXT,
      renova_erro TEXT,
      criado_em TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_men_servicos_contato ON men_servicos (contact_id);
    CREATE TABLE IF NOT EXISTS men_cobrancas (
      id TEXT PRIMARY KEY,
      servico_id TEXT NOT NULL REFERENCES men_servicos(id) ON DELETE CASCADE,
      vencimento TEXT NOT NULL,
      valor_cents INTEGER NOT NULL,
      referencia TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pendente',
      link TEXT,
      forma TEXT,
      paga_em TEXT,
      lancamento_id TEXT,
      criada_em TEXT NOT NULL,
      UNIQUE (servico_id, vencimento)
    );
    CREATE INDEX IF NOT EXISTS idx_men_cobrancas_status ON men_cobrancas (status);
    CREATE TABLE IF NOT EXISTS men_pagamentos (
      mp_id TEXT PRIMARY KEY,
      cobranca_id TEXT REFERENCES men_cobrancas(id) ON DELETE SET NULL,
      valor_cents INTEGER NOT NULL,
      status TEXT NOT NULL,
      situacao TEXT NOT NULL,
      forma TEXT,
      pagador TEXT,
      data TEXT
    );
    CREATE TABLE IF NOT EXISTS men_mensagens (
      id TEXT PRIMARY KEY,
      chave TEXT NOT NULL UNIQUE,
      tipo TEXT NOT NULL,
      cobranca_id TEXT NOT NULL REFERENCES men_cobrancas(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pendente',
      manual INTEGER NOT NULL DEFAULT 0,
      texto TEXT,
      erro TEXT,
      criada_em TEXT NOT NULL,
      enviada_em TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_men_mensagens_status ON men_mensagens (status);
  `);
});

export const TIPOS = ['licenca', 'consultoria', 'iptv', 'outro'];
const PADRAO = {
  enviar_avisos: false, // nada sai sozinho até a pessoa ligar
  dias_aviso: [-5, -1, 0, 3, 7],
  hora_inicio: 9,
  hora_fim: 19,
  hora_resumo: 9,
  renova_antecedencia: 10,
  renova_tolerancia: 3,
  confirmar_pagamento: true,
  msg_lembrete: 'Olá, {primeiro_nome}! Passando para lembrar que a mensalidade de *{servico}* ({valor}) vence em {vencimento}.\n\nPague por Pix ou cartão: {link}\n\nSe já pagou, desconsidere. Obrigado!',
  msg_hoje: 'Olá, {primeiro_nome}! A mensalidade de *{servico}* ({valor}) vence *hoje*.\n\nPague por Pix ou cartão: {link}',
  msg_atraso: 'Olá, {primeiro_nome}. Ainda não identificamos o pagamento de *{servico}* ({valor}), vencido em {vencimento}.\n\nPara regularizar: {link}\n\nSe já pagou, responda com o comprovante, por favor.',
  msg_confirmacao: 'Olá, {primeiro_nome}! Recebemos o pagamento de {valor} referente a *{servico}*. Próximo vencimento: {proximo_vencimento}. Obrigado!',
};
const SITE_PADRAO = { url: '', cabecalho: '', valor: '', campo: '', antes: '', horas: 6 };
const FORMAS = { pix: 'Pix', bank_transfer: 'Pix', credit_card: 'Cartão de crédito', debit_card: 'Cartão de débito', ticket: 'Boleto', account_money: 'Saldo Mercado Pago' };

const agora = () => new Date().toISOString();
const erro = (statusCode, msg) => Object.assign(new Error(msg), { statusCode });
const um = (sql, ...p) => db.prepare(sql).get(...p);
const todos = (sql, ...p) => db.prepare(sql).all(...p);
const rodar = (sql, ...p) => db.prepare(sql).run(...p);
function transacao(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const lerAjustes = () => ({ ...PADRAO, ...(getSetting('mensalidades_ajustes', {}) || {}) });
const lerEstado = () => getSetting('mensalidades_estado', {}) || {};
const gravarEstado = (p) => setSetting('mensalidades_estado', { ...lerEstado(), ...p });
const lerSite = () => ({ ...SITE_PADRAO, ...(getSetting('mensalidades_site', {}) || {}) });
const tokenMp = () => getDecryptedConnectionConfig('checkout', 'mercadopago').accessToken || '';

// ─── Serviços ────────────────────────────────────────────────────────────────
export function salvarServico(d = {}, id = null) {
  const a = id ? um('SELECT * FROM men_servicos WHERE id = ?', id) : null;
  if (id && !a) throw erro(404, 'Serviço não encontrado.');
  const contactId = a ? a.contact_id : String(d.contact_id || '');
  if (!um('SELECT 1 FROM contacts WHERE id = ?', contactId)) throw erro(400, 'Escolha o cliente.');
  const descricao = String(d.descricao || '').trim().slice(0, 120);
  if (!descricao) throw erro(400, 'Informe o serviço.');
  const valor = centavos(d.valor);
  if (!valor) throw erro(400, 'Valor inválido.');
  const venc = lerData(d.vencimento);
  if (!venc) throw erro(400, 'Data de vencimento inválida.');
  const meses = Number(d.meses || 1);
  if (!Number.isInteger(meses) || meses < 1 || meses > 60) throw erro(400, 'Periodicidade inválida.');
  const tipo = TIPOS.includes(d.tipo) ? d.tipo : 'outro';
  // Consultoria não depende de renovar nada no fornecedor.
  const codigo = tipo === 'consultoria' ? null : String(d.renova_codigo || '').trim().slice(0, 200) || null;
  const rVenc = codigo && d.renova_vencimento ? lerData(d.renova_vencimento) : null;
  if (codigo && d.renova_vencimento && !rVenc) throw erro(400, 'Data da renovação inválida.');
  const ativo = d.ativo === false ? 0 : 1;
  const avisar = d.avisar === false ? 0 : 1;
  const sid = transacao(() => {
    if (!a) {
      const novo = uid('mens');
      rodar(
        `INSERT INTO men_servicos (id, contact_id, tipo, descricao, valor_cents, vencimento, dia, meses, ativo, avisar, renova_codigo, renova_vencimento, criado_em)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        novo, contactId, tipo, descricao, valor, venc, Number(venc.slice(8)), meses, ativo, avisar, codigo, rVenc, agora()
      );
      return novo;
    }
    if (venc !== a.vencimento && um("SELECT 1 FROM men_cobrancas WHERE servico_id = ? AND vencimento = ? AND status = 'paga'", id, venc))
      throw erro(409, `A mensalidade de ${dataBr(venc)} já está paga. Para voltar a essa data, desfaça o pagamento.`);
    // O dia combinado só muda quando a data muda (31/01 → 28/02 continua dia 31).
    const dia = venc === a.vencimento ? a.dia : Number(venc.slice(8));
    const mesmo = codigo === a.renova_codigo;
    rodar(
      `UPDATE men_servicos SET tipo = ?, descricao = ?, valor_cents = ?, vencimento = ?, dia = ?, meses = ?, ativo = ?, avisar = ?,
       renova_codigo = ?, renova_vencimento = ?, renova_consultada_em = ?, renova_erro = ? WHERE id = ?`,
      tipo, descricao, valor, venc, dia, meses, ativo, avisar, codigo, rVenc, mesmo ? a.renova_consultada_em : null, mesmo ? a.renova_erro : null, id
    );
    if (venc !== a.vencimento || !ativo) rodar("UPDATE men_cobrancas SET status = 'cancelada' WHERE servico_id = ? AND status = 'pendente'", id);
    if (valor !== a.valor_cents || descricao !== a.descricao) rodar("UPDATE men_cobrancas SET valor_cents = ?, link = NULL WHERE servico_id = ? AND status = 'pendente'", valor, id);
    return id;
  });
  gerarCobrancas();
  return sid;
}

export function apagarServico(id) {
  if (um("SELECT 1 FROM men_cobrancas WHERE servico_id = ? AND status = 'paga'", id)) throw erro(409, 'Este serviço tem pagamentos no histórico. Desmarque "ativo" em vez de apagar.');
  if (!rodar('DELETE FROM men_servicos WHERE id = ?', id).changes) throw erro(404, 'Serviço não encontrado.');
}

export function marcarRenovado(id, data) {
  const d = lerData(data);
  if (!d) throw erro(400, 'Informe a nova data de vencimento.');
  if (!rodar("UPDATE men_servicos SET renova_vencimento = ?, renova_erro = NULL WHERE id = ? AND renova_codigo <> ''", d, id).changes) throw erro(400, 'Este serviço não tem código para renovar.');
}

// ─── Cobranças ───────────────────────────────────────────────────────────────
const ATIVOS = 's.ativo = 1 AND c.transferido_para IS NULL';

export function gerarCobrancas() {
  const hoje = localDate();
  const antes = Math.max(10, ...lerAjustes().dias_aviso.map((d) => -d));
  for (const s of todos(`SELECT s.* FROM men_servicos s JOIN contacts c ON c.id = s.contact_id WHERE ${ATIVOS}`)) {
    if (diffDias(hoje, s.vencimento) > antes) continue;
    rodar(
      `INSERT INTO men_cobrancas (id, servico_id, vencimento, valor_cents, referencia, criada_em) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (servico_id, vencimento) DO UPDATE SET status = 'pendente', valor_cents = excluded.valor_cents, link = NULL WHERE status = 'cancelada'`,
      uid('mcob'), s.id, s.vencimento, s.valor_cents, `mens-${crypto.randomUUID()}`, agora()
    );
  }
}

const SQL_COBRANCA = `SELECT b.*, s.descricao, s.tipo, s.contact_id, s.vencimento AS proximo, s.meses, s.dia, s.ativo, s.avisar, s.renova_codigo, s.renova_vencimento,
  c.name AS nome, c.phone AS telefone, c.transferido_para
  FROM men_cobrancas b JOIN men_servicos s ON s.id = b.servico_id JOIN contacts c ON c.id = s.contact_id`;
const lerCobranca = (id) => um(`${SQL_COBRANCA} WHERE b.id = ?`, String(id));

function baixarNaTransacao(id, forma, em, autor) {
  if (!rodar("UPDATE men_cobrancas SET status = 'paga', forma = ?, paga_em = ? WHERE id = ? AND status = 'pendente'", forma, em, id).changes) return false;
  const c = lerCobranca(id);
  if (c.proximo === c.vencimento) rodar('UPDATE men_servicos SET vencimento = ? WHERE id = ?', somarMeses(c.vencimento, c.meses, c.dia), c.servico_id);
  const metodo = forma === 'Pix' || forma === 'Pix direto' ? 'pix' : /Cartão/.test(forma) ? 'card' : forma === 'Dinheiro' ? 'cash' : 'transfer';
  const { entries } = createFinancialEntry(
    { entry_type: 'income', title: `Mensalidade: ${c.descricao}`, amount_cents: c.valor_cents, category_name: 'Mensalidades', contact_id: c.contact_id, competence_date: c.vencimento, due_date: c.vencimento, status: 'paid', paid_at: em, method: metodo, origin_type: 'mensalidade', origin_ref_id: c.id, dedupeByOrigin: true },
    { actor: autor }
  );
  rodar('UPDATE men_cobrancas SET lancamento_id = ? WHERE id = ?', entries[0].id, id);
  if (lerAjustes().enviar_avisos && lerAjustes().confirmar_pagamento && c.avisar) enfileirar(`pago:${id}`, 'confirmacao', id);
  return true;
}

function avisarPagamento(id) {
  const c = lerCobranca(id);
  const sit = situacaoRenovacao({ ...c, vencimento: c.proximo }, localDate(), lerAjustes());
  const renovar = sit === 'renovar' || sit === 'programada';
  criarAviso({
    chave: `mens-pago:${id}`, tipo: 'mensalidade', clienteId: c.contact_id, titulo: `${c.nome} pagou ${reais(c.valor_cents)}`,
    texto: `${c.descricao}, ${c.forma}.${renovar ? ` Falta você renovar ${c.renova_codigo}, que vence em ${dataBr(c.renova_vencimento)}.` : ''}`,
  });
}

export function baixar(id, forma = 'Outro', autor = 'owner') {
  if (!transacao(() => baixarNaTransacao(String(id), String(forma).slice(0, 40), agora(), autor))) throw erro(409, 'A cobrança não está mais em aberto.');
  gerarCobrancas();
}

export function desfazerBaixa(id) {
  transacao(() => {
    const c = lerCobranca(id);
    if (c?.status !== 'paga') throw erro(409, 'Esta cobrança não está paga.');
    if (um("SELECT 1 FROM men_cobrancas WHERE servico_id = ? AND vencimento > ? AND status = 'paga'", c.servico_id, c.vencimento)) throw erro(409, 'Há uma mensalidade posterior já paga. Desfaça a mais recente primeiro.');
    rodar("UPDATE men_cobrancas SET status = 'cancelada' WHERE servico_id = ? AND vencimento > ? AND status = 'pendente'", c.servico_id, c.vencimento);
    rodar("UPDATE men_cobrancas SET status = 'pendente', forma = NULL, paga_em = NULL, lancamento_id = NULL WHERE id = ?", c.id);
    rodar('UPDATE men_servicos SET vencimento = ? WHERE id = ?', c.vencimento, c.servico_id);
    rodar("UPDATE men_pagamentos SET situacao = 'nao_identificado', cobranca_id = NULL WHERE cobranca_id = ? AND situacao = 'conciliado'", c.id);
    rodar("DELETE FROM men_mensagens WHERE chave = ? AND status = 'pendente'", `pago:${c.id}`);
    const l = c.lancamento_id && um('SELECT * FROM fin_entries WHERE id = ?', c.lancamento_id);
    if (l) {
      rodar("UPDATE fin_entries SET status = 'canceled', updated_at = ? WHERE id = ?", agora(), l.id);
      logFinanceAudit('entry', l.id, 'cancel', { actor: 'owner', before: l });
    }
  });
}

// ─── Mercado Pago ────────────────────────────────────────────────────────────
async function garantirLink(id) {
  const c = lerCobranca(id);
  if (c?.status !== 'pendente' || c.link) return;
  const link = await mp.criarLink(tokenMp(), { referencia: c.referencia, titulo: c.descricao, valorCents: c.valor_cents, nome: c.nome });
  // Se o valor mudou enquanto o link era criado, ele é descartado e refeito na próxima rodada.
  rodar("UPDATE men_cobrancas SET link = ? WHERE id = ? AND valor_cents = ? AND status = 'pendente'", link, id, c.valor_cents);
}

export function registrarPagamento(p) {
  const mpId = String(p.id);
  const valor = Math.round(Number(p.transaction_amount) * 100);
  let pagou = null;
  let estornou = false;
  transacao(() => {
    const antes = um('SELECT * FROM men_pagamentos WHERE mp_id = ?', mpId);
    const cob = p.external_reference ? um('SELECT * FROM men_cobrancas WHERE referencia = ?', String(p.external_reference)) : null;
    const devolvido = ['refunded', 'charged_back', 'cancelled'].includes(p.status) || Number(p.transaction_amount_refunded) > 0;
    let situacao = antes?.situacao;
    if (antes) {
      if (devolvido && antes.status === 'approved' && situacao !== 'ignorado') {
        situacao = 'estornado';
        estornou = true;
      }
    } else {
      if (p.status !== 'approved' || devolvido) return;
      if (!cob || (p.currency_id && p.currency_id !== 'BRL')) situacao = 'nao_identificado';
      else if (cob.status === 'paga') situacao = 'duplicado';
      else if (cob.status === 'cancelada') situacao = 'cobranca_cancelada';
      else situacao = valor < cob.valor_cents ? 'valor_menor' : 'conciliado';
    }
    const forma = FORMAS[p.payment_method_id] || FORMAS[p.payment_type_id] || 'Mercado Pago';
    const pagador = [p.payer?.first_name, p.payer?.last_name].filter(Boolean).join(' ') || p.payer?.email || null;
    rodar(
      `INSERT INTO men_pagamentos (mp_id, cobranca_id, valor_cents, status, situacao, forma, pagador, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (mp_id) DO UPDATE SET status = excluded.status, situacao = excluded.situacao`,
      mpId, antes ? antes.cobranca_id : cob?.id || null, valor, devolvido && p.status === 'approved' ? 'refunded' : String(p.status), situacao, forma, pagador, p.date_approved || p.date_created || null
    );
    if (!antes && situacao === 'conciliado' && baixarNaTransacao(cob.id, forma, p.date_approved ? new Date(p.date_approved).toISOString() : agora(), 'mercadopago')) pagou = cob.id;
  });
  if (pagou) avisarPagamento(pagou);
  if (estornou) criarAviso({ chave: `mens-estorno:${mpId}`, tipo: 'mensalidade', titulo: `Pagamento de ${reais(valor)} devolvido ou contestado`, texto: `Pagamento ${mpId} no Mercado Pago. Confira em Mensalidades.` });
}

const idsMp = new Map(); // token → id da conta
export async function sincronizarPagamentos() {
  const token = tokenMp();
  if (!token) return true;
  try {
    if (!idsMp.has(token)) idsMp.set(token, await mp.meuId(token));
    const fim = new Date();
    const ultima = lerEstado().mp_ultima;
    // Uma hora de sobreposição: nada se perde entre consultas.
    const inicio = new Date(ultima ? new Date(ultima).getTime() - 3600e3 : fim.getTime() - 86400e3);
    for (const p of await mp.pagamentosAlterados(token, inicio.toISOString(), fim.toISOString())) {
      const recebedor = p.collector_id ?? p.collector?.id;
      if (recebedor && String(recebedor) !== idsMp.get(token)) continue; // algo que você pagou, não recebeu
      registrarPagamento(p);
    }
    gravarEstado({ mp_ultima: fim.toISOString(), mp_erro: null });
    return true;
  } catch (e) {
    gravarEstado({ mp_erro: e.message });
    return false;
  }
}

export async function receberWebhook({ assinatura, requestId, dataId, tipo }) {
  const cfg = getDecryptedConnectionConfig('checkout', 'mercadopago');
  if (!mp.assinaturaValida(cfg.webhookSecret, assinatura, requestId, dataId)) throw erro(401, 'Assinatura inválida.');
  if (tipo !== 'payment' || !/^\d+$/.test(String(dataId || ''))) return;
  try {
    registrarPagamento(await mp.buscarPagamento(cfg.accessToken, dataId));
    gerarCobrancas();
  } catch (e) {
    if (e.status !== 404) throw e; // o simulador do Mercado Pago manda um pagamento que não existe
  }
}

export function vincularPagamento(mpId, cobrancaId) {
  transacao(() => {
    const p = um('SELECT * FROM men_pagamentos WHERE mp_id = ?', mpId);
    if (!p || p.status !== 'approved' || p.situacao === 'conciliado') throw erro(409, 'Este pagamento não pode ser ligado.');
    if (!baixarNaTransacao(String(cobrancaId), p.forma || 'Mercado Pago', p.data ? new Date(p.data).toISOString() : agora(), 'owner')) throw erro(409, 'A cobrança não está mais em aberto.');
    rodar("UPDATE men_pagamentos SET situacao = 'conciliado', cobranca_id = ? WHERE mp_id = ?", String(cobrancaId), mpId);
  });
  gerarCobrancas();
}
export function ignorarPagamento(mpId) {
  if (!rodar("UPDATE men_pagamentos SET situacao = 'ignorado' WHERE mp_id = ? AND situacao <> 'conciliado'", mpId).changes) throw erro(404, 'Pagamento não encontrado.');
}

// ─── Mensagens ───────────────────────────────────────────────────────────────
function enfileirar(chave, tipo, cobrancaId, manual = 0) {
  rodar('INSERT OR IGNORE INTO men_mensagens (id, chave, tipo, cobranca_id, manual, criada_em) VALUES (?, ?, ?, ?, ?, ?)', uid('mmsg'), chave, tipo, cobrancaId, manual, agora());
}

export function enfileirarLembretes() {
  const aj = lerAjustes();
  if (!aj.enviar_avisos) return;
  const hoje = localDate();
  const dias = [...aj.dias_aviso].sort((a, b) => a - b);
  const comMp = Boolean(tokenMp());
  for (const c of todos(`${SQL_COBRANCA} WHERE b.status = 'pendente' AND s.avisar = 1 AND ${ATIVOS}`)) {
    if (comMp && !c.link) continue;
    const atual = diffDias(c.vencimento, hoje);
    // Vale o aviso mais recente; até 2 dias de folga cobrem o sistema desligado.
    const regra = dias.filter((d) => d <= atual).at(-1);
    if (regra === undefined || atual - regra > 2) continue;
    enfileirar(`aviso:${c.id}:${regra}`, 'cobranca', c.id);
  }
}

/** Monta na hora do envio, com os dados atuais. null = não deve mais sair. */
function montar(m) {
  const c = lerCobranca(m.cobranca_id);
  const conf = m.tipo === 'confirmacao';
  if (!c || c.transferido_para || (!m.manual && !c.avisar) || c.status !== (conf ? 'paga' : 'pendente')) return null;
  if (Date.now() - new Date(m.criada_em) > 3 * 86400e3) return null;
  const atraso = diffDias(c.vencimento, localDate());
  const modelo = conf ? 'confirmacao' : atraso < 0 ? 'lembrete' : atraso === 0 ? 'hoje' : 'atraso';
  const campos = { nome: c.nome, primeiro_nome: c.nome.trim().split(/\s+/)[0], servico: c.descricao, valor: reais(c.valor_cents), vencimento: dataBr(c.vencimento), proximo_vencimento: dataBr(c.proximo), dias: String(Math.abs(atraso)), link: c.link || '' };
  const texto = lerAjustes()[`msg_${modelo}`].split('\n').filter((l) => c.link || !l.includes('{link}')).join('\n')
    .replace(/\{(\w+)\}/g, (t, k) => (Object.hasOwn(campos, k) ? campos[k] : t)).replace(/\n{3,}/g, '\n\n').trim();
  const parametros = [campos.primeiro_nome, campos.servico, campos.valor, conf ? campos.proximo_vencimento : campos.vencimento, ...(conf ? [] : [campos.link])];
  return { contactId: c.contact_id, telefone: c.telefone, texto, modelo, parametros };
}

const enviando = new Set(); // uma fila por unidade
export async function enviarFila({ segurarCobrancas = false, pausaMs = process.env.NODE_ENV === 'test' ? 0 : 8000 } = {}) {
  const unidade = unidadeAtualId() || '';
  if (enviando.has(unidade)) return;
  enviando.add(unidade);
  try {
    const vistos = new Set();
    for (;;) {
      const aj = lerAjustes();
      const h = horaLocal();
      const livre = h >= aj.hora_inicio && h < aj.hora_fim && aj.enviar_avisos;
      const m = todos("SELECT * FROM men_mensagens WHERE status = 'pendente' ORDER BY manual DESC, criada_em").find((x) => !vistos.has(x.id) && (x.manual || (livre && !(segurarCobrancas && x.tipo === 'cobranca'))));
      if (!m) return;
      vistos.add(m.id);
      const p = montar(m);
      if (!p) {
        rodar("UPDATE men_mensagens SET status = 'cancelada' WHERE id = ?", m.id);
        continue;
      }
      // Marcada antes do envio: se o sistema cair no meio, não sai repetida.
      rodar("UPDATE men_mensagens SET status = 'enviando', texto = ? WHERE id = ?", p.texto, m.id);
      const r = await enviarMensagem(p).catch((e) => ({ sent: false, reason: e.message }));
      if (r.sent) {
        const t = agora();
        rodar("UPDATE men_mensagens SET status = 'enviada', erro = NULL, enviada_em = ? WHERE id = ?", t, m.id);
        rodar("INSERT INTO messages (id, contact_id, sender, agent_name, body, meta_json, created_at) VALUES (?, ?, 'ai', 'Mensalidades', ?, ?, ?)", uid('msg'), p.contactId, p.texto, JSON.stringify({ automatica: true, resposta: 'mensalidade', sent: true, provider: r.provider || null, waId: r.waId || null }), t);
        rodar('UPDATE contacts SET last_message_at = ? WHERE id = ?', t, p.contactId);
      } else if (r.aguardar) {
        rodar("UPDATE men_mensagens SET status = 'pendente', erro = ? WHERE id = ?", String(r.reason).slice(0, 300), m.id);
        return; // WhatsApp fora: o resto da fila também espera
      } else rodar("UPDATE men_mensagens SET status = 'falhou', erro = ? WHERE id = ?", `${String(r.reason || 'não enviou').slice(0, 250)} (confira na conversa antes de reenviar)`, m.id);
      if (pausaMs) await new Promise((ok) => setTimeout(ok, pausaMs));
    }
  } finally {
    enviando.delete(unidade);
  }
}

export async function cobrarAgora(id) {
  let c = lerCobranca(id);
  if (c?.status !== 'pendente') throw erro(409, 'Esta cobrança não está em aberto.');
  if (tokenMp()) {
    if (!(await sincronizarPagamentos())) throw erro(503, 'Não consegui confirmar no Mercado Pago se já foi pago. Tente de novo em instantes.');
    try {
      await garantirLink(c.id);
    } catch (e) {
      throw erro(502, `Não consegui gerar o link de pagamento: ${e.message}`);
    }
    c = lerCobranca(id);
    if (c.status !== 'pendente') throw erro(409, 'Este cliente acabou de pagar.');
  }
  if (um("SELECT 1 FROM men_mensagens WHERE cobranca_id = ? AND tipo = 'cobranca' AND status IN ('pendente', 'enviando')", c.id)) throw erro(409, 'Já existe um aviso na fila para esta cobrança.');
  enfileirar(`manual:${c.id}:${crypto.randomUUID()}`, 'cobranca', c.id, 1);
}

export function reenviar(id) {
  if (!rodar("UPDATE men_mensagens SET status = 'pendente', erro = NULL, manual = 1, criada_em = ? WHERE id = ? AND status = 'falhou'", agora(), id).changes) throw erro(409, 'Só dá para reenviar mensagem que falhou.');
}
export function recuperarInterrompidas() {
  rodar("UPDATE men_mensagens SET status = 'falhou', erro = 'Envio interrompido. Confira na conversa antes de reenviar.' WHERE status = 'enviando'");
}

// ─── Site das licenças ───────────────────────────────────────────────────────
/** Só para o tipo licença. O endereço tem {codigo}; a data vem de um campo JSON ou logo depois de um texto da página. */
export async function consultarLicencas({ forcar = false } = {}) {
  const site = lerSite();
  const ultima = lerEstado().site_em;
  if (!site.url || (!forcar && ultima && Date.now() - new Date(ultima) < site.horas * 3600e3)) return;
  const segredo = decryptSecret(site.valor);
  for (const s of todos(`SELECT s.id, s.renova_codigo cod FROM men_servicos s JOIN contacts c ON c.id = s.contact_id WHERE s.tipo = 'licenca' AND s.renova_codigo <> '' AND ${ATIVOS}`)) {
    try {
      const { res } = await safeFetch(site.url.replaceAll('{codigo}', encodeURIComponent(s.cod)), { headers: site.cabecalho && segredo ? { [site.cabecalho]: segredo } : {} });
      if (!res.ok) throw new Error(`o site respondeu HTTP ${res.status}`);
      const texto = await res.text();
      let bruto;
      if (site.campo) {
        let j;
        try {
          j = JSON.parse(texto);
        } catch {
          throw new Error('o site não respondeu em JSON (o acesso pode ter expirado)');
        }
        bruto = site.campo.split('.').reduce((o, k) => o?.[k], j);
      } else {
        const i = texto.toLowerCase().indexOf(site.antes.toLowerCase());
        bruto = i < 0 ? null : texto.slice(i + site.antes.length, i + site.antes.length + 300).match(/\d{1,2}\/\d{1,2}\/\d{4}|\d{4}-\d{2}-\d{2}/)?.[0];
      }
      const data = lerData(bruto, localDate);
      if (!data) throw new Error('vencimento não encontrado na resposta do site');
      rodar('UPDATE men_servicos SET renova_vencimento = ?, renova_consultada_em = ?, renova_erro = NULL WHERE id = ? AND renova_codigo = ?', data, agora(), s.id, s.cod);
    } catch (e) {
      rodar('UPDATE men_servicos SET renova_erro = ? WHERE id = ?', String(e.message).slice(0, 200), s.id);
    }
  }
  gravarEstado({ site_em: agora() });
}

export function renovacoes() {
  const hoje = localDate();
  const aj = lerAjustes();
  return todos(`SELECT s.*, c.name AS nome FROM men_servicos s JOIN contacts c ON c.id = s.contact_id WHERE s.renova_codigo <> '' AND ${ATIVOS} ORDER BY s.renova_vencimento`)
    .map((s) => ({ ...s, situacao: situacaoRenovacao(s, hoje, aj), falta: s.renova_vencimento ? diffDias(hoje, s.renova_vencimento) : null }));
}

// ─── Resumo do dia (sino e, para quem ligou, WhatsApp pessoal) ───────────────
export function criarResumo() {
  const hoje = localDate();
  if (horaLocal() < lerAjustes().hora_resumo) return;
  const partes = [];
  const lista = (titulo, itens, f) => itens.length && partes.push(`${titulo} (${itens.length}): ${itens.slice(0, 5).map(f).join('; ')}${itens.length > 5 ? ` e mais ${itens.length - 5}` : ''}.`);
  const ren = renovacoes();
  const quando = (n) => (n < 0 ? `venceu há ${-n}d` : n === 0 ? 'vence hoje' : `vence em ${n}d`);
  lista('🔑 Você ainda não renovou', ren.filter((r) => r.situacao === 'renovar'), (r) => `${r.nome} ${quando(r.falta)}`);
  lista('❓ Não consegui verificar', ren.filter((r) => r.situacao === 'sem_data' || r.renova_erro), (r) => r.nome);
  lista('💰 Em atraso', todos(`${SQL_COBRANCA} WHERE b.status = 'pendente' AND b.vencimento < ? AND ${ATIVOS} ORDER BY b.vencimento`, hoje), (c) => `${c.nome} ${reais(c.valor_cents)}`);
  const conferir = um("SELECT COUNT(*) n FROM men_pagamentos WHERE situacao NOT IN ('conciliado', 'ignorado')").n;
  if (conferir) partes.push(`🔎 ${conferir} pagamento(s) para conferir.`);
  const falhas = um("SELECT COUNT(*) n FROM men_mensagens WHERE status = 'falhou'").n;
  if (falhas) partes.push(`✉️ ${falhas} mensagem(ns) não saíram.`);
  const e = lerEstado().mp_erro;
  if (e && tokenMp()) partes.push(`⚠️ Avisos parados: ${e}.`);
  if (partes.length) criarAviso({ chave: `mens-resumo:${hoje}`, tipo: 'mensalidade', titulo: `Mensalidades: resumo de ${dataBr(hoje)}`, texto: partes.join('\n') });
}

// ─── Rodada ──────────────────────────────────────────────────────────────────
const emRodada = new Map();
export function rodada(opcoes = {}) {
  const u = unidadeAtualId() || '';
  if (emRodada.has(u)) return emRodada.get(u);
  const p = (async () => {
    if (!um('SELECT 1 FROM men_servicos LIMIT 1')) return; // unidade que não usa o módulo
    gerarCobrancas();
    const ok = await sincronizarPagamentos();
    gerarCobrancas();
    await consultarLicencas(opcoes);
    if (ok) {
      if (tokenMp())
        for (const { id } of todos(`SELECT b.id FROM men_cobrancas b JOIN men_servicos s ON s.id = b.servico_id JOIN contacts c ON c.id = s.contact_id WHERE b.status = 'pendente' AND b.link IS NULL AND ${ATIVOS}`))
          try {
            await garantirLink(id);
          } catch (e) {
            gravarEstado({ mp_erro: `link de ${lerCobranca(id)?.nome}: ${e.message}` }); // um cliente com problema não trava os outros
          }
      enfileirarLembretes();
    }
    criarResumo();
    gravarEstado({ rodada_em: agora() });
    enviarFila({ segurarCobrancas: !ok }).catch((e) => console.warn('[mensalidades] fila:', e.message));
  })().finally(() => emRodada.delete(u));
  emRodada.set(u, p);
  return p;
}

// ─── Configuração e painel ───────────────────────────────────────────────────
export function lerConfig() {
  const { valor, ...site } = lerSite();
  return { ajustes: lerAjustes(), site: { ...site, valor: '', temValor: Boolean(valor) } };
}

export function salvarConfig({ ajustes: d = {}, site: s } = {}) {
  const inteiro = (v, min, max, nome) => {
    const n = Number(v);
    if (v === '' || v === null || !Number.isInteger(n) || n < min || n > max) throw erro(400, `${nome}: use um número de ${min} a ${max}.`);
    return n;
  };
  const novo = {
    enviar_avisos: Boolean(d.enviar_avisos),
    confirmar_pagamento: Boolean(d.confirmar_pagamento),
    dias_aviso: [...new Set((Array.isArray(d.dias_aviso) ? d.dias_aviso : []).map((x) => inteiro(x, -60, 90, 'Dias de aviso')))].sort((a, b) => a - b),
    hora_inicio: inteiro(d.hora_inicio, 0, 23, 'Início do envio'),
    hora_fim: inteiro(d.hora_fim, 1, 24, 'Fim do envio'),
    hora_resumo: inteiro(d.hora_resumo, 0, 23, 'Hora do resumo'),
    renova_antecedencia: inteiro(d.renova_antecedencia, 0, 365, 'Antecedência da renovação'),
    renova_tolerancia: inteiro(d.renova_tolerancia, 0, 60, 'Diferença aceita'),
  };
  if (novo.hora_inicio >= novo.hora_fim) throw erro(400, 'O início do envio precisa ser antes do fim.');
  for (const k of ['msg_lembrete', 'msg_hoje', 'msg_atraso', 'msg_confirmacao']) {
    novo[k] = String(d[k] || '').trim().slice(0, 1500);
    if (!novo[k]) throw erro(400, 'As mensagens não podem ficar vazias.');
  }
  let site = null;
  if (s) {
    const atual = lerSite();
    const t = (v, n) => String(v || '').trim().slice(0, n);
    site = { url: t(s.url, 1000), cabecalho: t(s.cabecalho, 80), campo: t(s.campo, 200), antes: t(s.antes, 200), horas: inteiro(s.horas, 1, 168, 'Intervalo da consulta') };
    if (site.url) {
      let origem;
      try {
        origem = new URL(site.url.replaceAll('{codigo}', 'x'));
      } catch {
        throw erro(400, 'Endereço do site inválido.');
      }
      if (origem.protocol !== 'https:') throw erro(400, 'O endereço do site precisa começar com https://.');
      if (!site.url.includes('{codigo}')) throw erro(400, 'Coloque {codigo} no lugar do código da licença no endereço.');
      if (new URL(site.url.replaceAll('{codigo}', 'y')).origin !== origem.origin) throw erro(400, 'O {codigo} não pode ficar no domínio.');
      if (!site.campo && !site.antes) throw erro(400, 'Informe o campo da data ou o texto que aparece antes dela.');
      if (site.cabecalho && !/^[A-Za-z0-9-]+$/.test(site.cabecalho)) throw erro(400, 'Nome do cabeçalho inválido.');
      // O segredo foi dado para um site: trocou o endereço, o segredo salvo não vai junto.
      let mesmaOrigem = false;
      try {
        mesmaOrigem = new URL(atual.url.replaceAll('{codigo}', 'x')).origin === origem.origin;
      } catch {}
      const digitado = t(s.valor, 2000);
      if (/[\r\n]/.test(digitado)) throw erro(400, 'Valor do cabeçalho inválido.');
      site.valor = digitado ? encryptSecret(digitado) : mesmaOrigem ? atual.valor : '';
    } else site = { ...SITE_PADRAO };
  }
  setSetting('mensalidades_ajustes', novo);
  if (site) {
    setSetting('mensalidades_site', site);
    gravarEstado({ site_em: null });
  }
}

export function painel() {
  const hoje = localDate();
  const est = lerEstado();
  const cob = { abertas: todos(`${SQL_COBRANCA} WHERE b.status = 'pendente' AND ${ATIVOS} ORDER BY b.vencimento`), pagas: todos(`${SQL_COBRANCA} WHERE b.status = 'paga' ORDER BY b.paga_em DESC LIMIT 100`) };
  const limpar = ({ referencia: _r, telefone: _f, ...c }) => ({ ...c, falta: diffDias(hoje, c.vencimento) });
  return {
    hoje,
    servicos: todos(`SELECT s.*, c.name AS nome FROM men_servicos s JOIN contacts c ON c.id = s.contact_id WHERE c.transferido_para IS NULL ORDER BY c.name COLLATE NOCASE, s.descricao`),
    clientes: todos('SELECT id, name AS nome, phone AS telefone FROM contacts WHERE transferido_para IS NULL ORDER BY name COLLATE NOCASE'),
    abertas: cob.abertas.map(limpar),
    pagas: cob.pagas.map(limpar),
    recebido: todos("SELECT valor_cents, paga_em FROM men_cobrancas WHERE status = 'paga'").filter((x) => localDate(x.paga_em).startsWith(hoje.slice(0, 7))).reduce((t, x) => t + x.valor_cents, 0),
    renovacoes: renovacoes(),
    pagamentos: todos("SELECT * FROM men_pagamentos WHERE situacao NOT IN ('conciliado', 'ignorado') ORDER BY data DESC"),
    mensagens: todos('SELECT m.id, m.tipo, m.status, m.texto, m.erro, m.criada_em, m.enviada_em, c.name AS nome FROM men_mensagens m JOIN men_cobrancas b ON b.id = m.cobranca_id JOIN men_servicos s ON s.id = b.servico_id JOIN contacts c ON c.id = s.contact_id ORDER BY m.criada_em DESC LIMIT 100'),
    estado: { rodadaEm: est.rodada_em || null, mpLigado: Boolean(tokenMp()), mpErro: est.mp_erro || null, siteLigado: Boolean(lerSite().url), siteEm: est.site_em || null, enviarAvisos: lerAjustes().enviar_avisos },
  };
}
