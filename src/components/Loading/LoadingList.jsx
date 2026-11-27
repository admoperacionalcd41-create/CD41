import React, { useMemo, useState } from 'react';
import { PlayCircle, FileSignature, FileCheck, Truck, Printer, Tag, Ban, AlertTriangle, Info, MapPin, Clock, MessageCircle, CalendarDays, Route } from 'lucide-react';
import { useApp } from '../../context/AppContext.jsx';
import { getLojasProntasParaCarregar, getLojasEmCarregamento, diaReferenciaProtocolo } from '../../utils/selectors';
import {
  formatarDataHora,
  formatarHora,
  formatarDuracao,
  formatarData,
  hojeISO,
  formatarDiaSemanaCurto,
  paraDataHoraLocalInput,
  deDataHoraLocalInput,
} from '../../utils/dateHelpers';
import { getStatusLoja } from '../../utils/statusStyles';
import { getNomeBox } from '../../utils/boxLogic';
import { imprimirProtocolo } from '../../utils/imprimirProtocolo';
import { imprimirEtiquetaCarregamento } from '../../utils/imprimirEtiquetaCarregamento';
import { montarMensagemProtocolo } from '../../utils/notificacoes';
import NotifyWhatsappModal from '../Shared/NotifyWhatsappModal.jsx';
import EditarProtocoloModal from './EditarProtocoloModal.jsx';
import CancelarProtocoloModal from './CancelarProtocoloModal.jsx';
import TipoCargaBadge from '../Shared/TipoCargaBadge.jsx';
import { lojaPassaFiltroTipoCarga } from '../../utils/tipoCarga';
import { getJanelaDiaAnterior } from '../../utils/planejamentoDia';

export default function LoadingList({ aoAbrirProtocolo, aoAbrirAvulso, irPara }) {
  const { state, actions, filtroTipoCarga } = useApp();
  // ids das lojas marcadas em "Em Carregamento" para sair juntas no mesmo
  // veículo (ver botão "Registrar Protocolo em Lote" abaixo da lista).
  const [selecionadas, setSelecionadas] = useState([]);
  // id do protocolo com a janela "Cancelar protocolo" (escolha do box de retorno) aberta.
  const [confirmandoCancelamento, setConfirmandoCancelamento] = useState(null);
  // id da loja com o "Cancelar carregamento?" em confirmação na lista "Em
  // Carregamento" (desfaz o "Iniciar Carregamento", volta pra Agrupada).
  const [confirmandoCancelamentoInicio, setConfirmandoCancelamentoInicio] = useState(null);
  // null = nada a mostrar; 'ok' = impressão preparada (mostra dica de Ctrl+P);
  // 'erro' = falha real ao preparar o conteúdo para impressão.
  const [statusImpressao, setStatusImpressao] = useState(null);
  // Mesma ideia do statusImpressao acima, só que para o botão "Etiqueta"
  // (etiqueta de carregamento) — pedido do usuário: a impressão da etiqueta
  // deixou de ser automática ao registrar o protocolo (ver
  // LoadingProtocolForm.jsx, não é viável imprimir pelo celular na hora) e
  // passou a ser manual, por aqui, igual ao botão "Imprimir" do protocolo
  // acima e ao botão "Etiquetas" já existente em LabelGenerator.jsx para
  // carga agrupada.
  const [statusImpressaoEtiqueta, setStatusImpressaoEtiqueta] = useState(null);
  // Mensagem pronta pra reabrir a tela de "Notificar equipe" (mesmo modal
  // que já aparece sozinho ao registrar o protocolo — ver LoadingPage.jsx)
  // a partir do botão "WhatsApp" em Últimos Protocolos Registrados — pedido
  // do usuário: poder reenviar a notificação de um carregamento já
  // registrado (ex.: equipe não recebeu, trocou de celular, etc.), sem
  // precisar cancelar e registrar tudo de novo só pra isso.
  const [mensagemNotificarManual, setMensagemNotificarManual] = useState(null);
  // Entrega das notas fiscais ao motorista (ver coluna "Entrega NFs" na
  // tabela abaixo) — mesmo padrão de horário manual usado em Motoristas
  // para chegada/saída na loja, só que local a este arquivo (o registro
  // aqui é feito por quem entrega a NF, não pelo motorista).
  const [manualNFAberto, setManualNFAberto] = useState({});
  const [valorManualNF, setValorManualNF] = useState({});
  // id do protocolo com "Desfazer entrega de NF?" em confirmação na tabela.
  const [confirmandoDesfazerNF, setConfirmandoDesfazerNF] = useState(null);
  // Protocolo já finalizado em edição (botão "Alterar" na coluna Data/Hora):
  // data de entrega, placa, motorista e lacres — ver EditarProtocoloModal.jsx.
  const [editandoProtocolo, setEditandoProtocolo] = useState(null);

  const prontas = useMemo(
    () => getLojasProntasParaCarregar(state).filter((l) => lojaPassaFiltroTipoCarga(l, filtroTipoCarga)),
    [state, filtroTipoCarga]
  );
  // Agrupadas por região para o operador conseguir despachar veículos
  // cobrindo uma região de cada vez, em vez de pular entre regiões
  // diferentes. Usa o campo `nomeLoja` (Nome da Loja da planilha) como
  // região — é ali que a operação registra o nome da zona/região (ex.:
  // "Zona Sul", "Zona Leste"), não no campo `regiao` separado. Lojas sem
  // nome cadastrado caem num grupo "Sem região" ao final.
  const prontasPorRegiao = useMemo(() => {
    const mapa = new Map();
    prontas.forEach((loja) => {
      const chave = (loja.nomeLoja || '').trim() || 'Sem região';
      if (!mapa.has(chave)) mapa.set(chave, []);
      mapa.get(chave).push(loja);
    });
    return [...mapa.entries()].sort(([a], [b]) => {
      if (a === 'Sem região') return 1;
      if (b === 'Sem região') return -1;
      return a.localeCompare(b, 'pt-BR');
    });
  }, [prontas]);
  const emCarregamento = useMemo(
    () => getLojasEmCarregamento(state).filter((l) => lojaPassaFiltroTipoCarga(l, filtroTipoCarga)),
    [state, filtroTipoCarga]
  );
  // Pedido do usuário: "Últimos Protocolos Registrados" mostra os de HOJE e do
  // dia anterior; se "ontem" cai num fim de semana, volta até o último dia
  // útil (segunda mostra sexta, sábado e domingo) — mesma janela do
  // Planejamento (getJanelaDiaAnterior). Vale o dia em que o protocolo foi
  // registrado (dataHora), não o dia de entrega de referência.
  const hoje = hojeISO();
  const diasProtocolos = useMemo(() => [...getJanelaDiaAnterior(hoje), hoje], [hoje]);
  const periodoProtocolos = useMemo(() => {
    const rotulo = (d) => `${formatarDiaSemanaCurto(d)} ${formatarData(d).slice(0, 5)}`;
    const anteriores = diasProtocolos.slice(0, -1);
    const ant = anteriores.length > 1 ? `${rotulo(anteriores[0])} a ${rotulo(anteriores[anteriores.length - 1])}` : rotulo(anteriores[0]);
    return `Hoje (${rotulo(hoje)}) e ${anteriores.length > 1 ? 'dias anteriores' : 'ontem'} (${ant})`;
  }, [diasProtocolos, hoje]);
  const ultimosProtocolos = useMemo(
    () =>
      state.protocolos
        .filter((p) => p.dataHora && diasProtocolos.includes(p.dataHora.slice(0, 10)))
        .filter((p) => p.avulso || lojaPassaFiltroTipoCarga(state.lojas.find((l) => l.id === p.lojaId), filtroTipoCarga))
        .slice()
        .sort((a, b) => new Date(b.dataHora) - new Date(a.dataHora)),
    [state.protocolos, state.lojas, filtroTipoCarga, diasProtocolos]
  );

  // Conta quantos protocolos de cada viagem em lote existem, para indicar
  // na tabela "Últimos Protocolos Registrados" que aquela linha faz parte
  // de um carregamento conjunto (mais de uma loja no mesmo veículo).
  const contagemPorViagem = useMemo(() => {
    const contagem = {};
    state.protocolos.forEach((p) => {
      if (!p.viagemId) return;
      contagem[p.viagemId] = (contagem[p.viagemId] || 0) + 1;
    });
    return contagem;
  }, [state.protocolos]);

  function alternarSelecao(lojaId) {
    setSelecionadas((prev) =>
      prev.includes(lojaId) ? prev.filter((id) => id !== lojaId) : [...prev, lojaId]
    );
  }

  function abrirProtocoloEmLote() {
    const lojasSelecionadas = emCarregamento.filter((l) => selecionadas.includes(l.id));
    if (lojasSelecionadas.length < 2) return;
    aoAbrirProtocolo(lojasSelecionadas);
    setSelecionadas([]);
  }

  function aoImprimir(protocolo) {
    const lojaBase = state.lojas.find((l) => l.id === protocolo.lojaId);
    if (!lojaBase) return;
    // A observação é da loja (state.observacoesLoja, por código — ver
    // AppContext.jsx), não um campo gravado no registro da carga, então é
    // buscada aqui na hora de montar o protocolo impresso, tanto pra loja
    // principal quanto pras demais lojas de uma viagem em lote.
    const loja = { ...lojaBase, observacaoLoja: state.observacoesLoja?.[lojaBase.loja] || null };
    const outrasLojas = protocolo.viagemId
      ? state.protocolos
          .filter((p) => p.viagemId === protocolo.viagemId && p.id !== protocolo.id)
          .map((p) => {
            const l = state.lojas.find((x) => x.id === p.lojaId);
            return l
              ? {
                  carga: l.carga,
                  loja: l.loja,
                  nomeLoja: l.nomeLoja,
                  paletesEnviados: p.paletesEnviados,
                  posicaoCarregamento: p.posicaoCarregamento,
                  posicaoEntrega: p.posicaoEntrega,
                  boxNumero: l.boxNumero,
                  observacaoLoja: state.observacoesLoja?.[l.loja] || null,
                  statusEnvio: p.statusEnvio,
                  lotesRestantesDescricao: p.lotesRestantesDescricao,
                }
              : null;
          })
          .filter(Boolean)
      : [];
    const abriu = imprimirProtocolo(protocolo, loja, outrasLojas);
    setStatusImpressao(abriu ? 'ok' : 'erro');
  }

  // Botão "Etiqueta" — mesma etiqueta de carregamento que antes saía
  // automaticamente ao finalizar o protocolo (ver LoadingProtocolForm.jsx),
  // agora só sob pedido explícito, igual ao botão "Imprimir" acima. Para um
  // protocolo em lote (viagemId), reconstrói TODAS as lojas daquela viagem
  // — não só a linha clicada — pra sair a mesma etiqueta única com uma
  // seção por loja, na ordem de carregamento, que o fluxo antigo gerava.
  // Observação que sai na etiqueta: a que estava valendo quando o protocolo
  // foi feito (gravada no próprio protocolo — vale mesmo se depois foi
  // marcada como atendida e apagada do cadastro). Protocolos antigos, de
  // antes desse campo existir, usam a observação atual da loja.
  function observacaoDoProtocolo(protocolo, loja) {
    if (protocolo.observacaoLoja !== undefined) return protocolo.observacaoLoja;
    return state.observacoesLoja?.[loja.loja] || null;
  }

  function aoImprimirEtiqueta(protocolo) {
    const lojaBase = state.lojas.find((l) => l.id === protocolo.lojaId);
    if (!lojaBase) return;
    const itens = protocolo.viagemId
      ? state.protocolos
          .filter((p) => p.viagemId === protocolo.viagemId)
          .map((p) => {
            const l = state.lojas.find((x) => x.id === p.lojaId);
            return l
              ? {
                  motorista: p.motorista,
                  placa: p.placa,
                  loja: l.loja,
                  paletesEnviados: p.paletesEnviados,
                  boxNumero: p.boxNumero,
                  colaboradores: l.colaboradores,
                  posicaoCarregamento: p.posicaoCarregamento,
                  observacaoLoja: observacaoDoProtocolo(p, l),
                }
              : null;
          })
          .filter(Boolean)
      : [
          {
            motorista: protocolo.motorista,
            placa: protocolo.placa,
            loja: lojaBase.loja,
            paletesEnviados: protocolo.paletesEnviados,
            boxNumero: protocolo.boxNumero,
            colaboradores: lojaBase.colaboradores,
            observacaoLoja: observacaoDoProtocolo(protocolo, lojaBase),
          },
        ];
    const sucesso = imprimirEtiquetaCarregamento(itens);
    setStatusImpressaoEtiqueta(sucesso ? 'ok' : 'erro');
  }

  // Botão "WhatsApp" — reconstrói a mesma mensagem de "Carregamento
  // liberado" que já é montada ao registrar o protocolo (ver
  // montarMensagemProtocolo em notificacoes.js) e reabre a tela de
  // Notificar equipe, dessa vez sob pedido explícito (não precisa ter
  // acabado de registrar). Para um protocolo em lote (viagemId), reúne
  // TODAS as lojas daquela viagem na mensagem, igual ao botão Etiqueta.
  function aoEnviarWhatsapp(protocolo) {
    const lojaBase = state.lojas.find((l) => l.id === protocolo.lojaId);
    if (!lojaBase) return;
    const protocolosDaViagem = protocolo.viagemId
      ? state.protocolos.filter((p) => p.viagemId === protocolo.viagemId)
      : [protocolo];
    const itens = protocolosDaViagem
      .map((p) => {
        const l = state.lojas.find((x) => x.id === p.lojaId);
        return l
          ? {
              loja: l.loja,
              nomeLoja: l.nomeLoja,
              carga: l.carga,
              tipoCarga: l.tipoCarga,
              paletesEnviados: p.paletesEnviados,
              statusEnvio: p.statusEnvio,
              lotesRestantesDescricao: p.lotesRestantesDescricao,
              posicaoEntrega: p.posicaoEntrega,
            }
          : null;
      })
      .filter(Boolean);
    if (itens.length === 0) return;
    setMensagemNotificarManual(
      montarMensagemProtocolo({
        placa: protocolo.placa,
        motorista: protocolo.motorista,
        diaEntregaReferencia: protocolo.diaEntregaReferencia,
        itens,
      })
    );
  }

  function aoCancelarInicioCarregamento(lojaId) {
    actions.cancelarInicioCarregamento(lojaId);
    setConfirmandoCancelamentoInicio(null);
    setSelecionadas((prev) => prev.filter((id) => id !== lojaId));
  }

  function aoRegistrarEntregaNF(protocoloId) {
    actions.registrarEntregaNF(protocoloId);
  }

  function alternarManualNF(protocoloId) {
    setManualNFAberto((atual) => ({ ...atual, [protocoloId]: !atual[protocoloId] }));
    setValorManualNF((atual) => (atual[protocoloId] ? atual : { ...atual, [protocoloId]: paraDataHoraLocalInput() }));
  }

  function confirmarEntregaNFManual(protocoloId) {
    actions.registrarEntregaNF(protocoloId, deDataHoraLocalInput(valorManualNF[protocoloId]));
    setManualNFAberto((atual) => ({ ...atual, [protocoloId]: false }));
  }

  function aoDesfazerEntregaNF(protocoloId) {
    actions.desfazerEntregaNF(protocoloId);
    setConfirmandoDesfazerNF(null);
  }

  return (
    <div className="space-y-6">
      {/* Pedido do usuário: protocolo SEM loja — carregar veículo/motorista
          para outras demandas, com o registro e a chegada/saída do motorista
          (ver ProtocoloAvulsoModal.jsx). */}
      {aoAbrirAvulso && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <p className="text-xs text-slate-400 dark:text-slate-500">Carregamento que não é de loja (outras demandas)?</p>
          <button
            type="button"
            onClick={aoAbrirAvulso}
            data-testid="btn-protocolo-avulso"
            className="flex items-center gap-1.5 rounded-md border border-totvs-200 bg-totvs-50 px-3 py-1.5 text-xs font-semibold text-totvs-700 hover:bg-totvs-100 dark:border-whatsapp-500/40 dark:bg-whatsapp-500/10 dark:text-whatsapp-400 dark:hover:bg-whatsapp-500/20"
          >
            <Route size={13} /> Protocolo sem loja
          </button>
        </div>
      )}
      <div className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-800">
        <h2 className="mb-3 text-sm font-bold text-slate-700 dark:text-slate-200">Prontas para Carregar ({prontas.length})</h2>
        {prontas.length === 0 ? (
          <p className="text-sm text-slate-400 dark:text-slate-500">Nenhuma loja aguardando início de carregamento.</p>
        ) : (
          <div className="space-y-4">
            {prontasPorRegiao.map(([regiao, lojasDaRegiao]) => (
              <div key={regiao}>
                <p className="mb-1.5 flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-slate-400 dark:text-slate-500">
                  <MapPin size={12} /> {regiao} ({lojasDaRegiao.length})
                </p>
                <div className="space-y-2">
                  {lojasDaRegiao.map((loja) => (
                    <div key={loja.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 p-3 dark:border-slate-700">
                      <div className="text-sm">
                        <p className="flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200">
                          <span className={`h-2 w-2 flex-shrink-0 rounded-full ${getStatusLoja(loja.status).corPonto}`} />
                          {loja.carga} — Loja {loja.loja}
                          <TipoCargaBadge tipo={loja.tipoCarga} />
                        </p>
                        <p className="text-xs text-slate-400 dark:text-slate-500">
                          {getNomeBox(loja.boxNumero)} • {loja.paletesAgrupados} paletes
                        </p>
                      </div>
                      <button
                        onClick={() => actions.iniciarCarregamento(loja.id)}
                        className="flex items-center gap-1.5 rounded-md bg-purple-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-purple-700"
                      >
                        <PlayCircle size={14} /> Iniciar Carregamento
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-800">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-slate-700 dark:text-slate-200">Em Carregamento ({emCarregamento.length})</h2>
          {emCarregamento.length >= 2 && (
            <p className="text-xs text-slate-400 dark:text-slate-500">
              Marque duas ou mais lojas para registrar um único protocolo (mesmo veículo).
            </p>
          )}
        </div>
        {emCarregamento.length === 0 ? (
          <p className="text-sm text-slate-400 dark:text-slate-500">Nenhuma carga em carregamento no momento.</p>
        ) : (
          <div className="space-y-2">
            {emCarregamento.map((loja) => (
              <div
                key={loja.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-purple-100 bg-purple-50/40 p-3 dark:border-purple-900/40 dark:bg-purple-950/20"
              >
                <div className="flex items-center gap-3 text-sm">
                  {emCarregamento.length >= 2 && (
                    <input
                      type="checkbox"
                      checked={selecionadas.includes(loja.id)}
                      onChange={() => alternarSelecao(loja.id)}
                      aria-label={`Selecionar loja ${loja.loja} para carregamento em lote`}
                      className="h-4 w-4 flex-shrink-0 rounded border-slate-300 text-totvs-600 dark:text-whatsapp-600 focus:ring-totvs-500 dark:focus:ring-whatsapp-500 dark:border-slate-600"
                    />
                  )}
                  <div>
                    <p className="flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200">
                      <span className={`h-2 w-2 flex-shrink-0 rounded-full ${getStatusLoja(loja.status).corPonto}`} />
                      {loja.carga} — Loja {loja.loja}
                      <TipoCargaBadge tipo={loja.tipoCarga} />
                    </p>
                    <p className="text-xs text-slate-400 dark:text-slate-500">
                      {loja.nomeLoja} • {getNomeBox(loja.boxNumero)} • {loja.paletesAgrupados} paletes • {loja.colaboradores.join(', ') || 'sem colaboradores'}
                    </p>
                  </div>
                </div>
                {confirmandoCancelamentoInicio === loja.id ? (
                  <div className="flex items-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-xs dark:border-amber-700 dark:bg-amber-900/40">
                    <span className="text-amber-700 dark:text-amber-300">Cancelar carregamento?</span>
                    <button
                      type="button"
                      onClick={() => aoCancelarInicioCarregamento(loja.id)}
                      className="rounded bg-amber-600 px-2 py-0.5 font-medium text-white hover:bg-amber-700"
                    >
                      Sim
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmandoCancelamentoInicio(null)}
                      className="rounded px-2 py-0.5 font-medium text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-700"
                    >
                      Não
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setConfirmandoCancelamentoInicio(loja.id)}
                      title="Cancelar o início do carregamento — a loja volta para Agrupada"
                      className="flex items-center gap-1.5 rounded-md border border-red-200 px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 dark:border-red-900/60 dark:text-red-400 dark:hover:bg-red-950/40"
                    >
                      <Ban size={14} /> Cancelar
                    </button>
                    <button
                      onClick={() => aoAbrirProtocolo([loja])}
                      className="flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
                    >
                      <FileSignature size={14} /> Registrar Protocolo
                    </button>
                  </div>
                )}
              </div>
            ))}

            {selecionadas.length >= 2 && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-totvs-500 bg-totvs-50 p-3 text-xs dark:border-whatsapp-400 dark:bg-whatsapp-500/10">
                <span className="font-medium text-slate-700 dark:text-slate-200">
                  {selecionadas.length} lojas selecionadas para o mesmo veículo
                </span>
                <button
                  onClick={abrirProtocoloEmLote}
                  className="flex items-center gap-1.5 rounded-md bg-totvs-600 dark:bg-whatsapp-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-totvs-700 dark:hover:bg-whatsapp-700"
                >
                  <Truck size={14} /> Registrar Protocolo em Lote
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-700 dark:bg-slate-800">
        <h2 className="text-sm font-bold text-slate-700 dark:text-slate-200">Últimos Protocolos Registrados</h2>
        <p className="mb-3 text-xs text-slate-400 dark:text-slate-500" data-testid="periodo-protocolos">{periodoProtocolos}</p>
        {statusImpressao === 'ok' && (
          <div className="mb-3 flex items-start gap-2 rounded-lg bg-blue-50 p-3 text-xs text-blue-700 dark:border dark:border-current dark:bg-blue-500/10 dark:text-blue-300">
            <Info size={14} className="mt-0.5 flex-shrink-0" />
            <span>
              Protocolo pronto para impressão. Se a caixa de impressão não abrir automaticamente, pressione{' '}
              <strong>Ctrl+P</strong> (ou <strong>Cmd+P</strong> no Mac).
            </span>
          </div>
        )}
        {statusImpressao === 'erro' && (
          <div className="mb-3 flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-xs text-amber-700 dark:border dark:border-current dark:bg-amber-500/10 dark:text-amber-300">
            <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
            <span>Não foi possível preparar a impressão do protocolo. Tente novamente.</span>
          </div>
        )}
        {statusImpressaoEtiqueta === 'ok' && (
          <div className="mb-3 flex items-start gap-2 rounded-lg bg-blue-50 p-3 text-xs text-blue-700 dark:border dark:border-current dark:bg-blue-500/10 dark:text-blue-300">
            <Info size={14} className="mt-0.5 flex-shrink-0" />
            <span>
              Etiqueta de carregamento pronta para impressão. Se a caixa de impressão não abrir automaticamente,
              pressione <strong>Ctrl+P</strong> (ou <strong>Cmd+P</strong> no Mac).
            </span>
          </div>
        )}
        {statusImpressaoEtiqueta === 'erro' && (
          <div className="mb-3 flex items-start gap-2 rounded-lg bg-amber-50 p-3 text-xs text-amber-700 dark:border dark:border-current dark:bg-amber-500/10 dark:text-amber-300">
            <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
            <span>Não foi possível preparar a impressão da etiqueta. Tente novamente.</span>
          </div>
        )}
        {ultimosProtocolos.length === 0 ? (
          <p className="text-sm text-slate-400 dark:text-slate-500">Nenhum protocolo registrado neste período.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-slate-500 dark:text-slate-400">
                <tr className="border-b border-slate-100 dark:border-slate-700">
                  <th className="py-2 pr-3 font-semibold">Loja</th>
                  <th className="py-2 pr-3 font-semibold">Tipo</th>
                  <th className="py-2 pr-3 font-semibold">Placa</th>
                  <th className="py-2 pr-3 font-semibold">Motorista</th>
                  <th className="py-2 pr-3 font-semibold">Lacres</th>
                  <th className="py-2 pr-3 font-semibold">Paletes</th>
                  <th className="py-2 pr-3 font-semibold">Status</th>
                  <th className="py-2 pr-3 font-semibold">Data/Hora</th>
                  <th className="py-2 pr-3 font-semibold">Entrega NFs</th>
                  <th className="py-2 pr-3 font-semibold">Ações</th>
                </tr>
              </thead>
              <tbody>
                {ultimosProtocolos.map((p) => {
                  const loja = state.lojas.find((l) => l.id === p.lojaId);
                  // Pedido do usuário: cancelar um protocolo de um carro já
                  // carregado continua permitido mesmo sem o registro exato
                  // das vagas liberadas (protocolo antigo demais pra ter
                  // esse campo) — nesse caso o cancelamento usa as vagas
                  // vazias atuais do box em vez de bloquear (ver
                  // CANCELAR_PROTOCOLO em AppContext.jsx). Só fica
                  // realmente impossível quando nem o box é conhecido.
                  const podeCancelar = p.avulso || p.boxNumero != null;
                  return (
                    <tr key={p.id} className="border-b border-slate-50 last:border-0 dark:border-slate-700/60">
                      <td className="py-2 pr-3 font-semibold text-slate-700 dark:text-slate-200">
                        {p.avulso ? (
                          <>
                            <span className="mr-1.5 inline-flex items-center rounded-full bg-violet-50 px-1.5 py-0.5 text-[10px] font-semibold text-violet-600 dark:bg-violet-500/10 dark:text-violet-300">
                              Sem loja
                            </span>
                            {p.destino}
                            {p.motivo && (
                              <span className="block text-[11px] font-normal text-slate-400 dark:text-slate-500">{p.motivo}</span>
                            )}
                          </>
                        ) : loja ? (
                          `${loja.carga} / ${loja.loja}`
                        ) : (
                          '—'
                        )}
                        {p.viagemId && contagemPorViagem[p.viagemId] > 1 && (
                          <span
                            title="Carregado junto com outras lojas no mesmo veículo"
                            className="ml-1.5 inline-flex items-center gap-0.5 rounded-full bg-totvs-50 px-1.5 py-0.5 text-[10px] font-medium text-totvs-600 dark:bg-whatsapp-500/10 dark:text-whatsapp-400"
                          >
                            <Truck size={10} /> +{contagemPorViagem[p.viagemId] - 1}
                          </span>
                        )}
                        {p.viagemId && contagemPorViagem[p.viagemId] > 1 && p.posicaoEntrega != null && (
                          <span
                            title="Posição na sequência de entrega combinada ao registrar o protocolo em lote"
                            className="ml-1 inline-flex items-center rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500 dark:bg-slate-700 dark:text-slate-400"
                          >
                            {p.posicaoEntrega}ª entrega
                          </span>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        {p.avulso ? <span className="text-slate-300 dark:text-slate-600">—</span> : <TipoCargaBadge tipo={loja?.tipoCarga} />}
                      </td>
                      <td className="py-2 pr-3 font-mono font-semibold text-slate-700 dark:text-slate-200">{p.placa}</td>
                      <td className="py-2 pr-3">{p.motorista}</td>
                      <td className="py-2 pr-3 font-mono text-xs">{p.lacres.filter(Boolean).join(', ') || '—'}</td>
                      <td className="py-2 pr-3">{p.paletesEnviados}</td>
                      <td className="py-2 pr-3">
                        <span
                          title={
                            p.statusEnvio === 'saldo' && p.lotesRestantesDescricao?.length
                              ? `Palete(s) ${p.lotesRestantesDescricao.join(', ')} ficaram no box`
                              : undefined
                          }
                          className={`rounded-full px-2 py-0.5 font-semibold ${
                            p.statusEnvio === 'completo' ? 'bg-emerald-50 text-emerald-600 dark:border dark:border-current dark:bg-emerald-500/10 dark:text-emerald-300' : 'bg-amber-50 text-amber-600 dark:border dark:border-current dark:bg-amber-500/10 dark:text-amber-300'
                          }`}
                        >
                          {p.statusEnvio === 'completo' ? 'Completo' : 'Saldo'}
                        </span>
                      </td>
                      <td className="py-2 pr-3 text-slate-400 dark:text-slate-500">
                        {formatarDataHora(p.dataHora)}
                        {/* Pedido do usuário: corrigir depois de finalizar o
                            carregamento, sem cancelar o protocolo (a carga não
                            volta pro box) — data de entrega, placa, motorista
                            e lacres, na janela EditarProtocoloModal. `dataHora`
                            (acima) continua sendo o horário real do registro.
                            Vale pra todas as lojas da mesma viagem. */}
                        <div
                          className="mt-0.5 flex items-center gap-1.5"
                          title="Dia em que esse carregamento conta como entrega nos relatórios (Processo do Dia, Meta de Entrega, Entregas por Motorista, Exportar Excel)."
                        >
                          <span
                            className={`font-semibold ${
                              p.diaEntregaReferencia ? 'text-amber-600 dark:text-amber-400' : 'text-slate-500 dark:text-slate-400'
                            }`}
                          >
                            Entrega: {formatarData(diaReferenciaProtocolo(p).slice(0, 10))}
                          </span>
                          <button
                            type="button"
                            onClick={() => setEditandoProtocolo(p)}
                            title={p.avulso ? 'Alterar destino, motivo, placa, motorista e lacres deste protocolo' : 'Alterar data de entrega, placa, motorista e lacres deste protocolo'}
                            className="inline-flex items-center gap-0.5 text-[10px] text-slate-400 underline decoration-dotted underline-offset-2 hover:text-slate-600 dark:text-slate-500 dark:hover:text-slate-300"
                          >
                            <CalendarDays size={10} /> Alterar
                          </button>
                        </div>
                      </td>
                      <td className="py-2 pr-3">
                        {p.entregaNotasFiscais ? (
                          <div>
                            <span className="font-semibold text-slate-700 dark:text-slate-200">
                              {formatarHora(p.entregaNotasFiscais)}
                            </span>
                            <span
                              className="ml-1 text-slate-400 dark:text-slate-500"
                              title="Tempo entre o carregamento e a entrega das notas fiscais ao motorista"
                            >
                              (+{formatarDuracao(new Date(p.entregaNotasFiscais) - new Date(p.dataHora))})
                            </span>
                            <div>
                              {confirmandoDesfazerNF === p.id ? (
                                <span className="inline-flex items-center gap-1.5">
                                  <span className="text-slate-400 dark:text-slate-500">Desfazer?</span>
                                  <button
                                    type="button"
                                    onClick={() => aoDesfazerEntregaNF(p.id)}
                                    className="font-semibold text-red-600 hover:underline dark:text-red-400"
                                  >
                                    Sim
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmandoDesfazerNF(null)}
                                    className="text-slate-400 hover:underline dark:text-slate-500"
                                  >
                                    Não
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmandoDesfazerNF(p.id)}
                                  className="text-[10px] text-slate-400 underline decoration-dotted underline-offset-2 hover:text-slate-600 dark:text-slate-500 dark:hover:text-slate-300"
                                >
                                  desfazer
                                </button>
                              )}
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <button
                              type="button"
                              onClick={() => aoRegistrarEntregaNF(p.id)}
                              title="Registrar que as notas fiscais foram entregues ao motorista agora"
                              className="flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
                            >
                              <FileCheck size={12} /> Registrar NF
                            </button>
                            <button
                              type="button"
                              onClick={() => alternarManualNF(p.id)}
                              className="flex items-center gap-1 text-[10px] text-slate-400 underline decoration-dotted underline-offset-2 hover:text-slate-600 dark:text-slate-500 dark:hover:text-slate-300"
                            >
                              <Clock size={10} /> {manualNFAberto[p.id] ? 'cancelar' : 'horário manual'}
                            </button>
                            {manualNFAberto[p.id] && (
                              <div className="flex items-center gap-1">
                                <input
                                  type="datetime-local"
                                  value={valorManualNF[p.id] || ''}
                                  onChange={(e) =>
                                    setValorManualNF((atual) => ({ ...atual, [p.id]: e.target.value }))
                                  }
                                  className="rounded-md border border-slate-300 bg-white px-1.5 py-1 text-[11px] text-slate-700 focus:border-totvs-500 dark:focus:border-whatsapp-500 focus:outline-none focus:ring-1 focus:ring-totvs-500 dark:focus:ring-whatsapp-500 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100"
                                />
                                <button
                                  type="button"
                                  disabled={!valorManualNF[p.id]}
                                  onClick={() => confirmarEntregaNFManual(p.id)}
                                  className="flex-shrink-0 rounded-md bg-slate-700 px-2 py-1 text-[11px] font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-slate-600 dark:hover:bg-slate-500"
                                >
                                  OK
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                          <div className="flex items-center gap-1.5">
                            {!p.avulso && (
                              <>
                            <button
                              type="button"
                              onClick={() => aoImprimir(p)}
                              title="Imprimir protocolo"
                              className="flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
                            >
                              <Printer size={12} /> Imprimir
                            </button>
                            <button
                              type="button"
                              onClick={() => aoImprimirEtiqueta(p)}
                              title="Imprimir etiqueta de carregamento"
                              className="flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
                            >
                              <Tag size={12} /> Etiqueta
                            </button>
                            <button
                              type="button"
                              onClick={() => aoEnviarWhatsapp(p)}
                              title="Enviar/reenviar a notificação deste carregamento pelo WhatsApp"
                              className="flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
                            >
                              <MessageCircle size={12} /> WhatsApp
                            </button>
                              </>
                            )}
                            <button
                              type="button"
                              onClick={() => podeCancelar && setConfirmandoCancelamento(p.id)}
                              disabled={!podeCancelar}
                              title={
                                podeCancelar
                                  ? p.avulso
                                    ? 'Cancelar protocolo sem loja'
                                    : 'Cancelar protocolo — a loja volta para Em Carregamento'
                                  : 'Este protocolo é antigo demais e não pode ser cancelado'
                              }
                              className="flex items-center gap-1 rounded-md border border-red-200 px-2 py-1 font-medium text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:border-slate-200 disabled:text-slate-300 dark:border-red-900/60 dark:text-red-400 dark:hover:bg-red-950/40 dark:disabled:border-slate-700 dark:disabled:text-slate-600"
                            >
                              <Ban size={12} /> Cancelar
                            </button>
                          </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {editandoProtocolo && (
        <EditarProtocoloModal
          protocolo={editandoProtocolo}
          quantidadeLojasDaViagem={editandoProtocolo.viagemId ? contagemPorViagem[editandoProtocolo.viagemId] || 1 : 1}
          aoFechar={() => setEditandoProtocolo(null)}
        />
      )}

      {confirmandoCancelamento && (() => {
        const protocoloCancelando = state.protocolos.find((x) => x.id === confirmandoCancelamento);
        const lojaCancelando = protocoloCancelando && state.lojas.find((l) => l.id === protocoloCancelando.lojaId);
        if (protocoloCancelando?.avulso) {
          return (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-label="Cancelar protocolo sem loja" data-testid="cancelar-avulso">
              <div className="w-full max-w-sm space-y-4 rounded-lg bg-white p-5 shadow-2xl dark:bg-slate-800">
                <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100">Cancelar protocolo sem loja?</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {protocoloCancelando.destino} — placa {protocoloCancelando.placa}, {protocoloCancelando.motorista}. O registro será removido
                  (inclusive chegada/saída já feitas). Não há carga para devolver ao box.
                </p>
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setConfirmandoCancelamento(null)} className="rounded-md border border-slate-200 px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700">
                    Voltar
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      actions.cancelarProtocolo(protocoloCancelando.id);
                      setConfirmandoCancelamento(null);
                    }}
                    className="rounded-md bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700"
                  >
                    Cancelar protocolo
                  </button>
                </div>
              </div>
            </div>
          );
        }
        return protocoloCancelando && lojaCancelando ? (
          <CancelarProtocoloModal
            protocolo={protocoloCancelando}
            loja={lojaCancelando}
            aoFechar={() => setConfirmandoCancelamento(null)}
          />
        ) : null;
      })()}

      {mensagemNotificarManual && (
        <NotifyWhatsappModal
          titulo="Reenviar notificação do carregamento"
          mensagem={mensagemNotificarManual}
          aoFechar={() => setMensagemNotificarManual(null)}
          irPara={irPara}
        />
      )}
    </div>
  );
}
