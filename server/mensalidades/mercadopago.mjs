// Mercado Pago: link de pagamento (Checkout Pro), consulta de pagamentos e assinatura do webhook.
import crypto from 'node:crypto';

let API = 'https://api.mercadopago.com';
export function _apiParaTeste(url) {
  API = url;
}

async function chamar(token, caminho, init = {}) {
  let r;
  try {
    r = await fetch(`${API}${caminho}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw new Error(e.name === 'TimeoutError' ? 'o Mercado Pago demorou para responder' : 'sem conexão com o Mercado Pago');
  }
  const json = await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error(`Mercado Pago HTTP ${r.status}: ${String(json?.message || 'recusado').slice(0, 200)}`), { status: r.status });
  return json;
}

export async function criarLink(token, { referencia, titulo, valorCents, nome, email }) {
  const p = await chamar(token, '/checkout/preferences', {
    method: 'POST',
    body: JSON.stringify({
      items: [{ id: referencia, title: titulo, quantity: 1, currency_id: 'BRL', unit_price: valorCents / 100 }],
      external_reference: referencia,
      payer: { name: nome, ...(email ? { email } : {}) },
    }),
  });
  if (!p?.init_point) throw new Error('o Mercado Pago não devolveu o link de pagamento');
  return p.init_point;
}

export async function meuId(token) {
  return String((await chamar(token, '/users/me'))?.id || '');
}

export async function buscarPagamento(token, id) {
  if (!/^\d+$/.test(String(id))) throw new Error('Identificador de pagamento inválido.');
  return chamar(token, `/v1/payments/${id}`);
}

/** Todos os pagamentos alterados no intervalo (ISO). */
export async function pagamentosAlterados(token, desde, ate) {
  const todos = [];
  for (let offset = 0; ; offset += 50) {
    const q = new URLSearchParams({ sort: 'date_last_updated', criteria: 'asc', range: 'date_last_updated', begin_date: desde, end_date: ate, limit: '50', offset: String(offset) });
    const r = await chamar(token, `/v1/payments/search?${q}`);
    if (!Array.isArray(r?.results)) throw new Error('resposta inesperada do Mercado Pago');
    todos.push(...r.results);
    if (r.results.length < 50 || offset + 50 >= (r.paging?.total ?? Infinity)) return todos;
  }
}

/** Confere o cabeçalho x-signature (ts=...,v1=...) do webhook. */
export function assinaturaValida(segredo, assinatura, requestId, dataId) {
  if (!segredo || typeof assinatura !== 'string') return false;
  const partes = Object.fromEntries(assinatura.split(',').map((p) => p.split('=', 2).map((x) => x.trim())));
  if (!partes.ts || !/^[0-9a-f]{64}$/i.test(partes.v1 || '')) return false;
  const texto = (dataId ? `id:${String(dataId).toLowerCase()};` : '') + (requestId ? `request-id:${requestId};` : '') + `ts:${partes.ts};`;
  return crypto.timingSafeEqual(crypto.createHmac('sha256', segredo).update(texto).digest(), Buffer.from(partes.v1, 'hex'));
}
