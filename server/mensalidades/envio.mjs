// Envio das mensagens de mensalidade. Na API oficial da Meta, mensagem iniciada pela empresa só sai
// com modelo aprovado (texto livre só vale 24 h depois do cliente escrever); nos outros, texto livre.
import { configAberta, META_API, numeroDoTelefone, temNumeros } from '../wa-numeros.mjs';
import { getActiveWhatsAppProvider, sendWhatsAppTextUnified } from '../whatsapp-dispatcher.mjs';
import { getDecryptedConnectionConfig } from '../garimpo-system.mjs';

export const MODELOS_META = { lembrete: 'cobranca_lembrete', hoje: 'cobranca_lembrete', atraso: 'cobranca_atraso', confirmacao: 'pagamento_confirmado' };
// A Meta recusa quebra de linha e espaços longos dentro de um parâmetro.
const parametro = (t) => ({ type: 'text', text: String(t || '-').replace(/\s+/g, ' ').slice(0, 900) });

let trocado = null;
export function _envioParaTeste(fn) {
  trocado = fn;
}

/** Devolve { sent, reason, aguardar }. `aguardar` = WhatsApp desconectado: tenta de novo depois. */
export async function enviarMensagem({ telefone, texto, modelo, parametros }) {
  if (trocado) return trocado({ telefone, texto, modelo, parametros });
  const numero = temNumeros() ? numeroDoTelefone(telefone) : null;
  const provedor = numero ? numero.provedor : getActiveWhatsAppProvider();
  if (provedor === 'meta') {
    const cfg = numero ? configAberta(numero) : getDecryptedConnectionConfig('whatsapp', 'meta');
    if (!cfg.phoneNumberId || !cfg.token) return { sent: false, aguardar: true, reason: 'API oficial da Meta sem Phone Number ID ou token.' };
    return enviarModeloMeta(cfg, telefone, modelo, parametros);
  }
  const r = await sendWhatsAppTextUnified(telefone, texto);
  return { ...r, aguardar: !r.sent && /não (está )?conectado|não configurad|incompleta|Nenhum número/i.test(r.reason || '') };
}

async function enviarModeloMeta(cfg, telefone, modelo, parametros) {
  try {
    const r = await fetch(`${META_API}/${encodeURIComponent(cfg.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: String(telefone).replace(/\D/g, ''),
        type: 'template',
        template: { name: MODELOS_META[modelo], language: { code: 'pt_BR' }, components: [{ type: 'body', parameters: parametros.map(parametro) }] },
      }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { sent: false, provider: 'meta', reason: j?.error?.message || `Meta HTTP ${r.status}` };
    return { sent: true, provider: 'meta', waId: j?.messages?.[0]?.id || null };
  } catch (e) {
    return { sent: false, provider: 'meta', reason: e?.message || 'Erro de rede.' };
  }
}
