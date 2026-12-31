// Regras puras das mensalidades: datas (sempre AAAA-MM-DD, sem hora), valores e situação da renovação.
const p2 = (n) => String(n).padStart(2, '0');
const utc = (iso) => {
  const [a, m, d] = iso.split('-').map(Number);
  return Date.UTC(a, m - 1, d);
};

/** Dias de `a` até `b` (positivo quando b é depois). */
export const diffDias = (a, b) => Math.round((utc(b) - utc(a)) / 86400000);

/** Soma meses mantendo o dia combinado: 31/01 → 28/02 → 31/03. */
export function somarMeses(iso, meses, diaAncora) {
  const [a, m] = iso.split('-').map(Number);
  const total = a * 12 + (m - 1) + meses;
  const ano = Math.floor(total / 12);
  const mes = total % 12;
  const ultimo = new Date(Date.UTC(ano, mes + 1, 0)).getUTCDate();
  return `${ano}-${p2(mes + 1)}-${p2(Math.min(diaAncora, ultimo))}`;
}

/** Aceita AAAA-MM-DD, DD/MM/AAAA (com ou sem hora) e timestamp. Devolve AAAA-MM-DD ou null. */
export function lerData(v, doInstante = (d) => d.toISOString().slice(0, 10)) {
  const s = String(v ?? '').trim();
  const montar = (a, m, d) => {
    const t = new Date(Date.UTC(a, m - 1, d));
    return a >= 2000 && a <= 2200 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? `${a}-${p2(m)}-${p2(d)}` : null;
  };
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/);
  if (m) return montar(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?!\d)/);
  if (m) return montar(+m[3], +m[2], +m[1]);
  if (/^\d{10}$/.test(s)) return doInstante(new Date(Number(s) * 1000));
  if (/^\d{13}$/.test(s)) return doInstante(new Date(Number(s)));
  return null;
}

export const dataBr = (iso) => (iso ? iso.slice(0, 10).split('-').reverse().join('/') : '');
export const reais = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\u00a0/g, ' ');

/** "1.234,56", "49,90", "49.90" ou 49.9 → centavos (null se não for um valor). */
export function centavos(v) {
  let s = String(v ?? '').replace(/R\$|\s/g, '');
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  return /^\d+(\.\d+)?$/.test(s) ? Math.round(Number(s) * 100) : null;
}

/**
 * Compara o que VOCÊ precisa renovar (licença, acesso) com o que o cliente já pagou.
 * `vencimento` é o próximo vencimento da mensalidade: o cliente está pago até essa data.
 */
export function situacaoRenovacao(s, hoje, aj) {
  if (!s.renova_codigo) return 'sem_renovacao';
  if (!s.renova_vencimento) return 'sem_data';
  const falta = diffDias(hoje, s.renova_vencimento);
  if (s.vencimento < hoje) return falta <= aj.renova_antecedencia ? 'aguardando_pagamento' : 'ok';
  if (falta < 0) return 'renovar';
  if (diffDias(s.renova_vencimento, s.vencimento) <= aj.renova_tolerancia) return 'ok';
  return falta <= aj.renova_antecedencia ? 'renovar' : 'programada';
}
