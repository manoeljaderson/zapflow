// Mensalidades: vencimentos, cobrança por WhatsApp, pagamentos do Mercado Pago e o que falta renovar.
import React, { useCallback, useEffect, useState } from 'react';
import { CircleDollarSign, KeyRound, MessageSquareText, Plus, RefreshCw, Search, Settings2, Users, Wallet } from 'lucide-react';
import { chamar, dataBr } from '../lib/processos';
import { Kpi, KpiGrade, Painel } from './ui/Kit';
import './mensalidades.css';

type Tipo = 'licenca' | 'consultoria' | 'iptv' | 'outro';
type Servico = {
  id: string; contact_id: string; nome: string; tipo: Tipo; descricao: string; valor_cents: number; vencimento: string; meses: number; ativo: number; avisar: number;
  renova_codigo: string | null; renova_vencimento: string | null; renova_consultada_em: string | null; renova_erro: string | null;
};
type Cobranca = { id: string; servico_id: string; contact_id: string; nome: string; tipo: Tipo; descricao: string; vencimento: string; valor_cents: number; falta: number; link: string | null; forma: string | null; paga_em: string | null };
type SituacaoRen = 'renovar' | 'sem_data' | 'programada' | 'aguardando_pagamento' | 'ok';
type Renovacao = Servico & { situacao: SituacaoRen; falta: number | null };
type Pagamento = { mp_id: string; valor_cents: number; status: string; situacao: string; forma: string; pagador: string | null; data: string | null };
type Mensagem = { id: string; status: string; texto: string | null; erro: string | null; criada_em: string; enviada_em: string | null; nome: string };
type Dados = {
  hoje: string; servicos: Servico[]; clientes: { id: string; nome: string; telefone: string }[]; abertas: Cobranca[]; pagas: Cobranca[]; recebido: number; renovacoes: Renovacao[]; pagamentos: Pagamento[]; mensagens: Mensagem[];
  estado: { rodadaEm: string | null; mpLigado: boolean; mpErro: string | null; siteLigado: boolean; siteEm: string | null; enviarAvisos: boolean };
};
type Ajustes = {
  enviar_avisos: boolean; confirmar_pagamento: boolean; dias_aviso: number[]; hora_inicio: number; hora_fim: number; hora_resumo: number; renova_antecedencia: number; renova_tolerancia: number;
  msg_lembrete: string; msg_hoje: string; msg_atraso: string; msg_confirmacao: string;
};
type Site = { url: string; cabecalho: string; valor: string; campo: string; antes: string; horas: number; temValor: boolean };

const TIPO: Record<Tipo, string> = { licenca: 'Licença', consultoria: 'Consultoria', iptv: 'IPTV', outro: 'Outro' };
const REN: Record<SituacaoRen, [string, string]> = { renovar: ['Renovar agora', 'atraso'], sem_data: ['Sem data', 'risco'], aguardando_pagamento: ['Cliente não pagou', 'risco'], programada: ['Renovar mais adiante', ''], ok: ['Em dia', 'ok'] };
const PAG: Record<string, string> = { nao_identificado: 'Sem cobrança ligada', duplicado: 'Pago em duplicidade', valor_menor: 'Valor menor que a cobrança', estornado: 'Devolvido ou contestado', cobranca_cancelada: 'Cobrança estava cancelada' };
const MSG: Record<string, [string, string]> = { pendente: ['Na fila', ''], enviando: ['Enviando', ''], enviada: ['Enviada', 'ok'], falhou: ['Não saiu', 'atraso'], cancelada: ['Cancelada', ''] };
const reais = (c: number) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const hora = (iso: string | null) => (iso ? new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : 'nunca');
const prazo = (n: number) => (n < 0 ? `venceu há ${-n} ${n === -1 ? 'dia' : 'dias'}` : n === 0 ? 'vence hoje' : `vence em ${n} ${n === 1 ? 'dia' : 'dias'}`);
const soma = (l: Cobranca[]) => reais(l.reduce((t, x) => t + x.valor_cents, 0));
const Selo = ({ t, tom = '' }: { t: string; tom?: string }) => <span className={`pc-saude mini ${tom}`}>{t}</span>;

type Janela = { tipo: 'servico'; s?: Servico } | { tipo: 'pago'; b: Cobranca } | { tipo: 'renovado'; r: Renovacao } | { tipo: 'ligar'; p: Pagamento } | null;
type Aba = 'hoje' | 'servicos' | 'pagas' | 'mensagens' | 'ajustes';

export function Mensalidades({ toast, podeConfigurar, aoAbrirConversa, aoAbrirConexoes, aoCadastrarCliente }: {
  toast: (m: string) => void; podeConfigurar: boolean; aoAbrirConversa: (id: string) => void; aoAbrirConexoes: () => void; aoCadastrarCliente: () => void;
}) {
  const [d, setD] = useState<Dados | null>(null);
  const [erro, setErro] = useState('');
  const [aba, setAba] = useState<Aba>('hoje');
  const [busca, setBusca] = useState('');
  const [janela, setJanela] = useState<Janela>(null);
  const [ocupado, setOcupado] = useState('');

  const carregar = useCallback(async () => {
    try {
      setD(await chamar<Dados>('/api/mensalidades'));
      setErro('');
    } catch (e) {
      setErro((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void carregar();
    const t = window.setInterval(() => !document.hidden && void carregar(), 60_000);
    return () => window.clearInterval(t);
  }, [carregar]);

  const agir = async (chave: string, url: string, ok: string, body: unknown = {}, method = 'POST') => {
    setOcupado(chave);
    try {
      await chamar(`/api/mensalidades/${url}`, { method, body });
      toast(ok);
      await carregar();
    } catch (e) {
      toast((e as Error).message);
    }
    setOcupado('');
  };

  if (!d) return <div className="men">{erro ? <p className="proposal-error" role="alert">{erro}</p> : <p className="ng-nota">Carregando…</p>}</div>;

  const atraso = d.abertas.filter((b) => b.falta < 0);
  const proximas = d.abertas.filter((b) => b.falta >= 0);
  const renovar = d.renovacoes.filter((r) => r.situacao === 'renovar');
  const pendentes = d.renovacoes.filter((r) => r.situacao === 'renovar' || r.situacao === 'sem_data' || r.renova_erro);

  const linhaCobranca = (b: Cobranca) => (
    <li key={b.id}>
      <div className="men-info">
        <button type="button" className="cart-link" onClick={() => aoAbrirConversa(b.contact_id)}>{b.nome}</button> <Selo t={prazo(b.falta)} tom={b.falta < 0 ? 'atraso' : b.falta === 0 ? 'risco' : ''} />
        <small>{TIPO[b.tipo]}: {b.descricao}, vencimento {dataBr(b.vencimento)}</small>
      </div>
      <strong className="men-valor">{reais(b.valor_cents)}</strong>
      <div className="men-acoes">
        {b.link && <button type="button" className="btn" onClick={() => navigator.clipboard?.writeText(b.link!).then(() => toast('Link copiado.'), () => toast('Não consegui copiar.'))}>Copiar link</button>}
        <button type="button" className="btn" disabled={ocupado === b.id} onClick={() => window.confirm(`Mandar uma cobrança agora para ${b.nome} pelo WhatsApp?`) && void agir(b.id, `cobrancas/${b.id}/cobrar`, 'Mensagem na fila.')}>Cobrar</button>
        <button type="button" className="btn" onClick={() => setJanela({ tipo: 'pago', b })}>Marcar pago</button>
      </div>
    </li>
  );
  const linhaRenovacao = (r: Renovacao) => (
    <li key={r.id}>
      <div className="men-info">
        <button type="button" className="cart-link" onClick={() => aoAbrirConversa(r.contact_id)}>{r.nome}</button> <Selo t={REN[r.situacao][0]} tom={REN[r.situacao][1]} />
        <small>{TIPO[r.tipo]}: {r.descricao}, código {r.renova_codigo}{r.renova_consultada_em ? `, consultado em ${hora(r.renova_consultada_em)}` : ''}</small>
        {r.renova_erro && <small className="men-erro">Falha na consulta: {r.renova_erro}</small>}
      </div>
      {r.renova_vencimento && <span className="men-valor">{dataBr(r.renova_vencimento)}<small>{prazo(r.falta!)}</small></span>}
      <div className="men-acoes"><button type="button" className="btn" onClick={() => setJanela({ tipo: 'renovado', r })}>Já renovei</button></div>
    </li>
  );
  const q = busca.trim().toLowerCase();
  const servicos = d.servicos.filter((s) => !q || `${s.nome} ${s.descricao} ${TIPO[s.tipo]} ${s.renova_codigo || ''}`.toLowerCase().includes(q));
  const avisos = [
    !d.estado.mpLigado && 'Mercado Pago ainda não conectado: marque os pagamentos à mão.',
    d.estado.mpLigado && d.estado.mpErro && `Avisos parados: ${d.estado.mpErro}.`,
    !d.estado.enviarAvisos && 'Os avisos automáticos estão desligados. Confira as mensagens e ligue em Ajustes.',
  ].filter(Boolean) as string[];
  const ABAS: [Aba, string, React.ReactNode][] = [['hoje', 'Hoje', <CircleDollarSign size={15} />], ['servicos', 'Serviços', <Users size={15} />], ['pagas', 'Pagas', <Wallet size={15} />], ['mensagens', 'Mensagens', <MessageSquareText size={15} />], ...(podeConfigurar ? [['ajustes', 'Ajustes', <Settings2 size={15} />] as [Aba, string, React.ReactNode]] : [])];

  return (
    <div className="men">
      <div className="men-topo">
        <nav className="men-abas" aria-label="Seções das mensalidades">
          {ABAS.map(([id, nome, icone]) => <button key={id} type="button" className={aba === id ? 'ativa' : ''} aria-current={aba === id ? 'page' : undefined} onClick={() => setAba(id)}>{icone} {nome}</button>)}
        </nav>
        <button type="button" className="btn" disabled={ocupado === 'verificar'} onClick={() => agir('verificar', 'verificar', 'Verificação concluída.')}><RefreshCw size={14} /> {ocupado === 'verificar' ? 'Verificando…' : 'Verificar agora'}</button>
        <button type="button" className="btn btn-acao" onClick={() => setJanela({ tipo: 'servico' })}><Plus size={14} /> Novo serviço</button>
      </div>
      {avisos.length > 0 && (
        <div className="men-faixa">
          <div>{avisos.map((a) => <p key={a}>{a}</p>)}</div>
          {!d.estado.mpLigado && podeConfigurar && <button type="button" className="btn" onClick={aoAbrirConexoes}>Conectar Mercado Pago</button>}
        </div>
      )}

      {aba === 'hoje' && (
        <>
          <KpiGrade max={4}>
            <Kpi icon={KeyRound} tom={renovar.length ? 'erro' : 'ok'} rotulo="Falta você renovar" valor={renovar.length} />
            <Kpi icon={CircleDollarSign} tom={atraso.length ? 'alerta' : 'ok'} rotulo="Em atraso" valor={soma(atraso)} sub={`${atraso.length} cobrança(s)`} />
            <Kpi icon={CircleDollarSign} rotulo="A vencer" valor={soma(proximas)} sub={`${proximas.length} cobrança(s)`} />
            <Kpi icon={Wallet} tom="ok" rotulo="Recebido no mês" valor={reais(d.recebido)} />
          </KpiGrade>
          <Lista titulo="O que você ainda não renovou" vazio="Nada para renovar.">{pendentes.map(linhaRenovacao)}</Lista>
          {d.pagamentos.length > 0 && (
            <Lista titulo="Pagamentos para conferir" vazio="">
              {d.pagamentos.map((p) => (
                <li key={p.mp_id}>
                  <div className="men-info"><strong>{p.pagador || 'Pagador não informado'}</strong> <Selo t={PAG[p.situacao] || p.situacao} tom="risco" /><small>{p.forma}, {hora(p.data)}, nº {p.mp_id}</small></div>
                  <strong className="men-valor">{reais(p.valor_cents)}</strong>
                  <div className="men-acoes">
                    {p.status === 'approved' && d.abertas.length > 0 && <button type="button" className="btn" onClick={() => setJanela({ tipo: 'ligar', p })}>Ligar a cliente</button>}
                    <button type="button" className="btn" onClick={() => window.confirm('Dispensar este pagamento da lista?') && void agir(p.mp_id, `pagamentos/${p.mp_id}/dispensar`, 'Dispensado.')}>Dispensar</button>
                  </div>
                </li>
              ))}
            </Lista>
          )}
          <Lista titulo="Em atraso" vazio="Ninguém em atraso.">{atraso.map(linhaCobranca)}</Lista>
          <Lista titulo="Próximos vencimentos" vazio="Nada vence nos próximos dias.">{proximas.map(linhaCobranca)}</Lista>
        </>
      )}

      {aba === 'servicos' && (
        <Lista titulo={`${servicos.length} serviço(s)`} vazio={d.servicos.length ? 'Nada encontrado.' : 'Cadastre o primeiro serviço de um cliente.'} acoes={<label className="men-busca"><Search size={14} /><input className="input" type="search" value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Cliente, serviço ou código" aria-label="Buscar serviço" /></label>}>
          {servicos.map((s) => (
            <li key={s.id}>
              <div className="men-info">
                <button type="button" className="cart-link" onClick={() => aoAbrirConversa(s.contact_id)}>{s.nome}</button> <Selo t={TIPO[s.tipo]} /> {!s.ativo ? <Selo t="Inativo" /> : s.vencimento < d.hoje ? <Selo t="Em atraso" tom="atraso" /> : <Selo t="Em dia" tom="ok" />} {!s.avisar && <Selo t="Sem aviso" />}
                <small>{s.descricao}, vence em {dataBr(s.vencimento)}{s.renova_codigo ? `. Renovar ${s.renova_codigo} até ${dataBr(s.renova_vencimento)}` : ''}</small>
              </div>
              <span className="men-valor"><strong>{reais(s.valor_cents)}</strong><small>{s.meses === 1 ? 'por mês' : `a cada ${s.meses} meses`}</small></span>
              <div className="men-acoes"><button type="button" className="btn" onClick={() => setJanela({ tipo: 'servico', s })}>Editar</button></div>
            </li>
          ))}
        </Lista>
      )}

      {aba === 'pagas' && (
        <Lista titulo="Últimos pagamentos" vazio="Nenhum pagamento ainda.">
          {d.pagas.map((b) => (
            <li key={b.id}>
              <div className="men-info"><strong>{b.nome}</strong><small>{TIPO[b.tipo]}: {b.descricao}, vencimento {dataBr(b.vencimento)}</small></div>
              <span className="men-valor"><strong>{reais(b.valor_cents)}</strong><small>{b.forma}, {hora(b.paga_em)}</small></span>
              <div className="men-acoes"><button type="button" className="btn btn-quieto" onClick={() => window.confirm('Desfazer este pagamento? O vencimento volta e o lançamento do Financeiro é cancelado.') && void agir(b.id, `cobrancas/${b.id}/desfazer`, 'Pagamento desfeito.')}>Desfazer</button></div>
            </li>
          ))}
        </Lista>
      )}

      {aba === 'mensagens' && (
        <Lista titulo="Últimas mensagens" vazio="Nenhuma mensagem ainda.">
          {d.mensagens.map((m) => (
            <li key={m.id}>
              <div className="men-info">
                <strong>{m.nome}</strong> <Selo t={MSG[m.status]?.[0] || m.status} tom={MSG[m.status]?.[1]} />
                <small>{hora(m.enviada_em || m.criada_em)}</small>
                {m.erro && <small className="men-erro">{m.erro}</small>}
                {m.texto && <details><summary>Ver mensagem</summary><p className="men-texto">{m.texto}</p></details>}
              </div>
              {m.status === 'falhou' && <div className="men-acoes"><button type="button" className="btn" onClick={() => agir(m.id, `mensagens/${m.id}/reenviar`, 'Reenviando.')}>Reenviar</button></div>}
            </li>
          ))}
        </Lista>
      )}

      {aba === 'ajustes' && podeConfigurar && <AjustesMensalidades toast={toast} aoSalvar={carregar} />}
      {janela && <JanelaMensalidades j={janela} d={d} fechar={() => setJanela(null)} aoCadastrarCliente={aoCadastrarCliente} feito={(m) => { setJanela(null); toast(m); void carregar(); }} />}
    </div>
  );
}

function Lista({ titulo, vazio, acoes, children }: { titulo: string; vazio: string; acoes?: React.ReactNode; children: React.ReactNode[] }) {
  return <Painel titulo={titulo} acoes={acoes}>{children.length ? <ul className="men-lista">{children}</ul> : <p className="ng-nota">{vazio}</p>}</Painel>;
}

function JanelaMensalidades({ j, d, fechar, feito, aoCadastrarCliente }: { j: NonNullable<Janela>; d: Dados; fechar: () => void; feito: (m: string) => void; aoCadastrarCliente: () => void }) {
  const ref = React.useRef<HTMLDialogElement>(null);
  const [erro, setErro] = useState('');
  const [salvando, setSalvando] = useState(false);
  const s = j.tipo === 'servico' ? j.s : undefined;
  const [tipo, setTipo] = useState<Tipo>(s?.tipo || 'licenca');
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  const mandar = async (url: string, body: unknown, ok: string, method = 'POST') => {
    setSalvando(true);
    setErro('');
    try {
      await chamar(`/api/mensalidades/${url}`, { method, body });
      feito(ok);
    } catch (e) {
      setErro((e as Error).message);
      setSalvando(false);
    }
  };
  const enviar = (ev: React.FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.currentTarget)) as Record<string, string>;
    if (j.tipo === 'servico') void mandar(s ? `servicos/${s.id}` : 'servicos', { ...f, meses: Number(f.meses), avisar: f.avisar === 'on', ativo: s ? f.ativo === 'on' : true }, 'Serviço salvo.', s ? 'PUT' : 'POST');
    if (j.tipo === 'pago') void mandar(`cobrancas/${j.b.id}/baixar`, f, 'Pagamento registrado.');
    if (j.tipo === 'renovado') void mandar(`servicos/${j.r.id}/renovado`, f, 'Renovação registrada.');
    if (j.tipo === 'ligar') void mandar(`pagamentos/${j.p.mp_id}/ligar`, f, 'Pagamento ligado.');
  };
  const periodos: [number, string][] = [[1, 'Mensal'], [2, 'Bimestral'], [3, 'Trimestral'], [6, 'Semestral'], [12, 'Anual']];
  if (s && !periodos.some(([n]) => n === s.meses)) periodos.push([s.meses, `A cada ${s.meses} meses`]);
  return (
    <dialog ref={ref} className="men-janela" onClose={fechar}>
      <form onSubmit={enviar}>
        {j.tipo === 'servico' && (
          <>
            <h3>{s ? `Serviço de ${s.nome}` : 'Novo serviço'}</h3>
            {!s && (d.clientes.length ? (
              <label className="largo">Cliente<select className="input" name="contact_id" required defaultValue=""><option value="" disabled>Escolha</option>{d.clientes.map((c) => <option key={c.id} value={c.id}>{c.nome} ({c.telefone})</option>)}</select></label>
            ) : <p className="largo">Nenhum cliente ainda. <button type="button" className="cart-link" onClick={aoCadastrarCliente}>Cadastrar em Clientes</button></p>)}
            <label>Tipo<select className="input" name="tipo" value={tipo} onChange={(e) => setTipo(e.target.value as Tipo)}>{Object.entries(TIPO).map(([k, n]) => <option key={k} value={k}>{n}</option>)}</select></label>
            <label>Serviço<input className="input" name="descricao" required maxLength={120} defaultValue={s?.descricao} placeholder="Aparece na mensagem" /></label>
            <label>Valor (R$)<input className="input" name="valor" required inputMode="decimal" defaultValue={s ? (s.valor_cents / 100).toFixed(2).replace('.', ',') : ''} /></label>
            <label>Cobrança<select className="input" name="meses" defaultValue={s?.meses || 1}>{periodos.map(([n, t]) => <option key={n} value={n}>{t}</option>)}</select></label>
            <label className="largo">Próximo vencimento<input className="input" type="date" name="vencimento" required defaultValue={s?.vencimento} /></label>
            {tipo !== 'consultoria' && (
              <>
                <label>{tipo === 'licenca' ? 'Código da licença' : 'Código ou usuário'} (opcional)<input className="input" name="renova_codigo" defaultValue={s?.renova_codigo || ''} /></label>
                <label>Você precisa renovar até<input className="input" type="date" name="renova_vencimento" defaultValue={s?.renova_vencimento || ''} /></label>
              </>
            )}
            <label className="men-marca largo"><input type="checkbox" name="avisar" defaultChecked={s ? Boolean(s.avisar) : true} /> Avisar o cliente pelo WhatsApp</label>
            {s && <label className="men-marca largo"><input type="checkbox" name="ativo" defaultChecked={Boolean(s.ativo)} /> Ativo (desmarque para parar de cobrar)</label>}
          </>
        )}
        {j.tipo === 'pago' && (
          <>
            <h3>Marcar como pago</h3>
            <p className="largo">{j.b.nome}, {reais(j.b.valor_cents)}, vencimento {dataBr(j.b.vencimento)}</p>
            <label className="largo">Como pagou<select className="input" name="forma"><option>Pix direto</option><option>Dinheiro</option><option>Transferência</option><option>Outro</option></select></label>
          </>
        )}
        {j.tipo === 'renovado' && (
          <>
            <h3>Já renovei</h3>
            <p className="largo">{j.r.nome}, {j.r.descricao}, código {j.r.renova_codigo}</p>
            <label className="largo">Nova data de vencimento<input className="input" type="date" name="vencimento" required /></label>
          </>
        )}
        {j.tipo === 'ligar' && (
          <>
            <h3>Ligar pagamento de {reais(j.p.valor_cents)}</h3>
            <p className="largo">{j.p.pagador || 'Pagador não informado'}</p>
            <label className="largo">Cobrança<select className="input" name="cobranca_id">{[...d.abertas].sort((a, b) => Math.abs(a.valor_cents - j.p.valor_cents) - Math.abs(b.valor_cents - j.p.valor_cents)).map((b) => <option key={b.id} value={b.id}>{b.nome}, {b.descricao}, {reais(b.valor_cents)}, {dataBr(b.vencimento)}</option>)}</select></label>
          </>
        )}
        {erro && <p className="proposal-error largo" role="alert">{erro}</p>}
        <div className="men-rodape largo">
          {s && <button type="button" className="btn btn-perigo" disabled={salvando} onClick={() => window.confirm('Apagar este serviço?') && void mandar(`servicos/${s.id}`, undefined, 'Serviço apagado.', 'DELETE')}>Apagar</button>}
          <button type="button" className="btn" onClick={() => ref.current?.close()}>Cancelar</button>
          <button type="submit" className="btn btn-acao" disabled={salvando}>Salvar</button>
        </div>
      </form>
    </dialog>
  );
}

function AjustesMensalidades({ toast, aoSalvar }: { toast: (m: string) => void; aoSalvar: () => Promise<void> }) {
  const [a, setA] = useState<Ajustes | null>(null);
  const [site, setSite] = useState<Site | null>(null);
  const [dias, setDias] = useState('');
  const [erro, setErro] = useState('');
  const ler = useCallback(() => chamar<{ ajustes: Ajustes; site: Site }>('/api/mensalidades/config').then((r) => (setA(r.ajustes), setSite(r.site), setDias(r.ajustes.dias_aviso.join(', '))), (e) => setErro((e as Error).message)), []);
  useEffect(() => {
    void ler();
  }, [ler]);
  if (!a || !site) return <p className="ng-nota">{erro || 'Carregando…'}</p>;
  const num = (k: keyof Ajustes, t: string) => <label>{t}<input className="input" type="number" value={String(a[k])} onChange={(e) => setA({ ...a, [k]: e.target.value === '' ? ('' as unknown as number) : Number(e.target.value) })} /></label>;
  const area = (k: 'msg_lembrete' | 'msg_hoje' | 'msg_atraso' | 'msg_confirmacao', t: string) => <label className="largo">{t}<textarea className="input" rows={6} value={a[k]} onChange={(e) => setA({ ...a, [k]: e.target.value })} /></label>;
  const st = (k: 'url' | 'cabecalho' | 'valor' | 'campo' | 'antes', t: string, ph: string, cls = '', tipo = 'text') => <label className={cls}>{t}<input className="input" type={tipo} autoComplete="off" value={site[k]} placeholder={ph} onChange={(e) => setSite({ ...site, [k]: e.target.value })} /></label>;
  const salvar = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setErro('');
    try {
      await chamar('/api/mensalidades/config', { method: 'PUT', body: { ajustes: { ...a, dias_aviso: dias.split(/[\s,;]+/).filter(Boolean).map(Number) }, site } });
      toast('Ajustes salvos.');
      await ler();
      await aoSalvar();
    } catch (e) {
      setErro((e as Error).message);
    }
  };
  return (
    <form className="men-ajustes" onSubmit={salvar}>
      <Painel titulo="Avisos automáticos" sub="Saem pelo WhatsApp conectado no ZapFlow e ficam na conversa do cliente.">
        <div className="men-form">
          <label className="men-marca largo"><input type="checkbox" checked={a.enviar_avisos} onChange={(e) => setA({ ...a, enviar_avisos: e.target.checked })} /> Enviar avisos automáticos aos clientes</label>
          <label className="men-marca largo"><input type="checkbox" checked={a.confirmar_pagamento} onChange={(e) => setA({ ...a, confirmar_pagamento: e.target.checked })} /> Confirmar para o cliente quando o pagamento entrar</label>
          <label className="largo">Dias de aviso (negativo é antes, 0 é no dia, positivo é depois)<input className="input" value={dias} onChange={(e) => setDias(e.target.value)} /></label>
          {num('hora_inicio', 'Enviar a partir das (hora)')}{num('hora_fim', 'Parar de enviar às (hora)')}{num('hora_resumo', 'Hora do seu resumo no sino')}{num('renova_antecedencia', 'Avisar para renovar quantos dias antes')}{num('renova_tolerancia', 'Diferença aceita entre renovação e mensalidade (dias)')}
        </div>
      </Painel>
      <Painel titulo="Mensagens" sub="Campos: {nome} {primeiro_nome} {servico} {valor} {vencimento} {proximo_vencimento} {dias} {link}. Na API oficial da Meta vale o texto do modelo aprovado.">
        <div className="men-form">{area('msg_lembrete', 'Antes do vencimento')}{area('msg_hoje', 'No dia')}{area('msg_atraso', 'Em atraso')}{area('msg_confirmacao', 'Pagamento recebido')}</div>
      </Painel>
      <Painel titulo="Site das licenças" sub="Consulta sozinho o vencimento dos serviços do tipo Licença. Deixe o endereço vazio para digitar as datas à mão.">
        <div className="men-form">
          {st('url', 'Endereço da consulta', 'https://site.com.br/api/licencas/{codigo}', 'largo')}
          {st('campo', 'Se responde JSON: campo da data', 'dados.validade')}{st('antes', 'Se é uma página: texto antes da data', 'Válida até')}
          {st('cabecalho', 'Cabeçalho de acesso (opcional)', 'Authorization')}{st('valor', 'Valor do cabeçalho', site.temValor ? 'Já salvo. Preencha só para trocar' : '', '', 'password')}
        </div>
      </Painel>
      {erro && <p className="proposal-error" role="alert">{erro}</p>}
      <div className="men-rodape"><button type="submit" className="btn btn-acao">Salvar ajustes</button></div>
    </form>
  );
}
