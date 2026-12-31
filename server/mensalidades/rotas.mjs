import { naUnidade } from '../db.mjs';
import { idsDasUnidadesAtivas } from '../rede.mjs';
import * as m from './motor.mjs';

const enviar = () => m.enviarFila().catch((e) => console.warn('[mensalidades] fila:', e.message));

export function registerMensalidadesRoutes(app) {
  const rota = (metodo, caminho, fn) =>
    app[metodo](caminho, async (req, res) => {
      try {
        res.json((await fn(req)) ?? { ok: true });
      } catch (e) {
        res.status(e.statusCode || 500).json({ error: e.statusCode ? e.message : 'Falha nas mensalidades.' });
        if (!e.statusCode) console.error('[mensalidades]', e);
      }
    });
  const autor = (req) => req.authUser?.email || 'owner';

  rota('get', '/api/mensalidades', () => m.painel());
  rota('get', '/api/mensalidades/config', () => m.lerConfig());
  rota('put', '/api/mensalidades/config', (req) => m.salvarConfig(req.body || {}));
  rota('post', '/api/mensalidades/verificar', () => m.rodada({ forcar: true }));
  rota('post', '/api/mensalidades/servicos', (req) => ({ id: m.salvarServico(req.body || {}) }));
  rota('put', '/api/mensalidades/servicos/:id', (req) => ({ id: m.salvarServico(req.body || {}, req.params.id) }));
  rota('delete', '/api/mensalidades/servicos/:id', (req) => m.apagarServico(req.params.id));
  rota('post', '/api/mensalidades/servicos/:id/renovado', (req) => m.marcarRenovado(req.params.id, req.body?.vencimento));
  rota('post', '/api/mensalidades/cobrancas/:id/baixar', (req) => m.baixar(req.params.id, req.body?.forma, autor(req)));
  rota('post', '/api/mensalidades/cobrancas/:id/desfazer', (req) => m.desfazerBaixa(req.params.id));
  rota('post', '/api/mensalidades/cobrancas/:id/cobrar', async (req) => {
    await m.cobrarAgora(req.params.id);
    enviar();
  });
  rota('post', '/api/mensalidades/pagamentos/:id/ligar', (req) => m.vincularPagamento(req.params.id, req.body?.cobranca_id));
  rota('post', '/api/mensalidades/pagamentos/:id/dispensar', (req) => m.ignorarPagamento(req.params.id));
  rota('post', '/api/mensalidades/mensagens/:id/reenviar', (req) => {
    m.reenviar(req.params.id);
    enviar();
  });
  // Sem login: a assinatura do Mercado Pago é conferida, e o pagamento é sempre buscado na API dele.
  rota('post', '/api/webhooks/mercadopago', (req) =>
    m.receberWebhook({ assinatura: req.headers['x-signature'], requestId: req.headers['x-request-id'], dataId: req.query['data.id'], tipo: req.query.type || req.body?.type })
  );
}

/** Todas as unidades ativas, a cada 5 minutos. */
export function iniciarRodadaDeMensalidades() {
  if (process.env.NODE_ENV === 'test') return;
  const cada = async (fn) => {
    for (const id of idsDasUnidadesAtivas())
      try {
        await naUnidade(id, fn);
      } catch (e) {
        console.warn('[mensalidades] unidade', id, e.message);
      }
  };
  setTimeout(() => cada(() => m.recuperarInterrompidas()).then(() => cada(() => m.rodada())), 30_000).unref?.();
  setInterval(() => cada(() => m.rodada()), 5 * 60_000).unref?.();
}
