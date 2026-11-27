import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useSyncedAppState } from '../hooks/useSyncedAppState';
import { gerarDadosIniciais } from '../data/mockData';
import { gerarId } from '../utils/idGenerator';
import { hojeISO, somarDias } from '../utils/dateHelpers';
import { getPaletesEnviadosEmParciais, planoDevolucaoPaletes } from '../utils/selectors';
import { normalizarTelefoneWhatsapp } from '../utils/whatsapp';
import {
  alocarVagasCrescente,
  alocarVagasDecrescente,
  realocarParaAgrupamento,
  criarBoxesIniciais,
  liberarTodasVagas,
  liberarVagasParciais,
  reocuparVagas,
  vagasIndisponiveisParaReocupar,
  sincronizarBoxes,
  compactarBox,
  getNomeBox,
} from '../utils/boxLogic';

// Descreve um número de palete junto com sua composição (quando os
// agrupadores juntaram lotes diferentes nele — ver ConcludeGroupingModal),
// ex.: "2 (lotes 2 + 5)" — usado no protocolo (ver FINALIZAR_CARREGAMENTO)
// pra registrar exatamente qual combinação ficou de saldo.
function descreverPalete(composicao, numero) {
  const texto = (composicao || [])[numero - 1];
  return texto && texto.trim() ? `${numero} (lotes ${texto.trim()})` : `${numero}`;
}

// Status em que a loja realmente ocupa vagas físicas em um box (portanto,
// pode ser movida de box). "finalizada" fica de fora pois suas vagas já
// foram liberadas na conclusão do carregamento.
export const STATUS_COM_BOX_OCUPADO = [
  'apontada',
  'conferencia_finalizada',
  'em_agrupamento',
  'agrupada',
  'carregando',
];
// Dentro desses, quais já passaram pela realocação decrescente final
// (agrupada/carregando) versus quem ainda está na fase crescente do
// apontamento (apontada/em_agrupamento) — decide a regra de preenchimento
// a usar no box de destino ao mover.
const STATUS_FASE_DECRESCENTE = ['agrupada', 'carregando'];

// Cadastros auxiliares (listas de sugestão usadas em Agrupamento e
// Carregamento): nomes das chaves válidas dentro de `state` para as ações
// genéricas CADASTRAR_ITEM/REMOVER_ITEM.
const CADASTROS_VALIDOS = [
  'colaboradoresCadastrados',
  'motoristasCadastrados',
  'placasCadastradas',
  'contatosNotificacao',
  'localizacaoLojas',
];

const CHAVE_STORAGE = 'doca-manager:estado-v1';

const AppStateContext = createContext(null);

function aplicarAcaoInterna(state, acao) {
  switch (acao.tipo) {
    case 'IMPORTAR_LOJAS': {
      const novasLojas = acao.payload.map((registro) => ({
        ...registro,
        diaReferencia: state.diaAtual,
        tipoCarga: registro.tipoCarga === 'resfriada' ? 'resfriada' : 'seca',
      }));
      return {
        ...state,
        lojas: [...state.lojas, ...novasLojas],
        ultimoErro: null,
        ultimoAviso: `${novasLojas.length} loja(s) importada(s) com sucesso.`,
      };
    }

    // Exclui uma loja importada por engano (ver tela de Importar Dados).
    // Só permite excluir lojas ainda "pendente" — sem box/vaga alocada, sem
    // protocolo — pra nunca deixar vaga ocupada ou protocolo órfão
    // apontando pra uma loja que não existe mais. Uma loja que já entrou no
    // fluxo (apontada em diante) precisa ser cancelada nas telas de
    // Agrupamento/Carregamento primeiro (ver CANCELAR_AGRUPAMENTO acima),
    // o que a devolve para "pendente" e libera as vagas, antes de poder ser
    // excluída aqui.
    case 'EXCLUIR_LOJA': {
      const { lojaId } = acao.payload;
      const loja = state.lojas.find((l) => l.id === lojaId);
      if (!loja) {
        return { ...state, ultimoErro: 'Loja não encontrada.' };
      }
      if (loja.status !== 'pendente') {
        return {
          ...state,
          ultimoErro: `Loja ${loja.loja} já está em andamento e não pode ser excluída — cancele a geração de carga dela primeiro.`,
        };
      }
      return {
        ...state,
        lojas: state.lojas.filter((l) => l.id !== lojaId),
        ultimoErro: null,
        ultimoAviso: `Loja ${loja.loja} (${loja.nomeLoja}) excluída.`,
      };
    }

    // Define (ou limpa, se o texto vier vazio) a observação manual de uma
    // loja — pedidos do dia a dia feitos pela loja (ex.: "colocar bag",
    // "material extra por fora"), registrados a qualquer momento (ver botão
    // "Observações das Lojas" no cabeçalho). Mostrada depois como lembrete
    // ao abrir o protocolo de carregamento dessa loja.
    //
    // Pedido do usuário: "a observação seja atribuída à loja, não à carga"
    // — guardada em `state.observacoesLoja`, um mapa { código da loja:
    // texto } independente de qualquer carga/importação específica (antes
    // ficava num campo dentro do registro de UMA importação só, então uma
    // loja com 2 cargas no mesmo dia, ou uma nova carga em outro dia,
    // "perdia" a observação por não ser mais aquele registro exato). Por
    // ser identificada só pelo código da loja, também passa a valer pra
    // lojas sem nenhuma carga importada ainda (ver getLojasConhecidas em
    // selectors.js, usada pelo modal pra listar todas as lojas já
    // conhecidas, não só as de hoje).
    case 'DEFINIR_OBSERVACAO_LOJA': {
      const { codigoLoja, texto } = acao.payload;
      const textoLimpo = (texto || '').trim();
      const observacoesLoja = { ...state.observacoesLoja };
      if (textoLimpo) {
        observacoesLoja[codigoLoja] = textoLimpo;
      } else {
        delete observacoesLoja[codigoLoja];
      }
      return {
        ...state,
        observacoesLoja,
        ultimoErro: null,
        ultimoAviso: textoLimpo
          ? `Observação salva para a loja ${codigoLoja}.`
          : `Observação removida da loja ${codigoLoja}.`,
      };
    }

    // Pedido do usuário: "opção pra permitir o sequenciamento das lojas" no
    // relatório Processo do Dia — um modo à parte (opcional, não substitui o
    // agrupamento padrão pendente/completo) com arrastar-e-soltar. `ordem` é
    // a lista completa (nova ordem) de códigos de loja; substitui o array
    // inteiro a cada reordenação (sem botão de salvar separado, mesmo padrão
    // de "ação imediata" usado em ObservacoesLojaModal.jsx).
    case 'DEFINIR_SEQUENCIA_LOJAS': {
      const { ordem } = acao.payload;
      return { ...state, sequenciaLojas: Array.isArray(ordem) ? ordem : [] };
    }

    // Etapa 1 — Geração de Carga: aponta manualmente a loja para um box, apenas
    // reservando as vagas físicas em ordem CRESCENTE (estimativa rápida,
    // antes da conferência física). Sinaliza que a loja está "em execução"
    // — o box já está definido, mas o agrupamento em si ainda não começou
    // (nenhum colaborador atribuído ainda).
    case 'APONTAR_BOX': {
      const { lojaId, boxNumero, quantidadePaletes } = acao.payload;
      const loja = state.lojas.find((l) => l.id === lojaId);
      const box = state.boxes.find((b) => b.numero === boxNumero);

      if (!loja || !box) {
        return { ...state, ultimoErro: 'Loja ou box inválido.' };
      }
      if (loja.status !== 'pendente') {
        return { ...state, ultimoErro: 'Esta loja já teve a carga gerada para um box anteriormente.' };
      }

      const resultado = alocarVagasCrescente(box, quantidadePaletes, lojaId);
      if (!resultado.sucesso) {
        return { ...state, ultimoErro: resultado.erro };
      }

      return {
        ...state,
        boxes: state.boxes.map((b) => (b.numero === boxNumero ? resultado.box : b)),
        lojas: state.lojas.map((l) =>
          l.id === lojaId
            ? {
                ...l,
                status: 'apontada',
                boxNumero,
                vagasOcupadas: resultado.vagasAlocadas,
                paletesAgrupados: quantidadePaletes,
                paletesNoAgrupamento: quantidadePaletes,
                // Guarda a quantidade "estimada" da Geração de Carga (Etapa 1)
                // separada de `paletesAgrupados`, que é reescrita pela
                // Conclusão do Agrupamento (Etapa 4) com a contagem final
                // reconferida — diferente de `paletesApontados`, que nunca
                // muda depois daqui. É essa quantidade estimada (não a
                // final) que numera os paletes na marcação de saldo do
                // Carregamento (ver LoadingProtocolForm.jsx).
                paletesApontados: quantidadePaletes,
                dataApontamento: new Date().toISOString(),
              }
            : l
        ),
        ultimoErro: null,
        ultimoAviso: `Loja ${loja.loja} com carga gerada no ${getNomeBox(boxNumero)} (vagas ${resultado.vagasAlocadas.join(', ')}) — em execução.`,
      };
    }

    // Etapa 2 — Conferência Finalizada: marca que a conferência física da
    // carga gerada no box foi concluída, antes de sinalizar os
    // colaboradores e iniciar o agrupamento propriamente dito. Não altera
    // vagas nem quantidade — é apenas um marco de acompanhamento entre a
    // geração de carga e o início efetivo do agrupamento.
    case 'CONCLUIR_CONFERENCIA': {
      const { lojaId } = acao.payload;
      const loja = state.lojas.find((l) => l.id === lojaId);
      if (!loja || loja.status !== 'apontada') {
        return { ...state, ultimoErro: 'Esta loja precisa ter a carga gerada em um box antes de finalizar a conferência.' };
      }

      return {
        ...state,
        lojas: state.lojas.map((l) =>
          l.id === lojaId
            ? { ...l, status: 'conferencia_finalizada', dataConferencia: new Date().toISOString() }
            : l
        ),
        ultimoErro: null,
        ultimoAviso: `Conferência da loja ${loja.loja} finalizada — pronta para iniciar o agrupamento.`,
      };
    }

    // Etapa 3 — Início do Agrupamento: sinaliza apenas quais colaboradores
    // (até 4) estarão executando o agrupamento físico dos paletes nesse box.
    // As vagas permanecem como estão (crescentes, da geração de carga) — a
    // quantidade de paletes só é reconfirmada ao concluir o agrupamento.
    case 'INICIAR_AGRUPAMENTO': {
      const { lojaId, colaboradores } = acao.payload;
      const loja = state.lojas.find((l) => l.id === lojaId);
      if (!loja || loja.status !== 'conferencia_finalizada') {
        return { ...state, ultimoErro: 'Esta loja precisa ter a conferência finalizada antes de iniciar o agrupamento.' };
      }

      return {
        ...state,
        lojas: state.lojas.map((l) =>
          l.id === lojaId
            ? {
                ...l,
                status: 'em_agrupamento',
                colaboradores: colaboradores.filter(Boolean).slice(0, 4),
                dataInicioAgrupamento: new Date().toISOString(),
              }
            : l
        ),
        ultimoErro: null,
        ultimoAviso: `Agrupamento da loja ${loja.loja} iniciado.`,
      };
    }

    // Etapa 4 — Conclusão do Agrupamento: os colaboradores terminaram de
    // montar a carga no box e informam a quantidade de paletes efetivamente
    // conferida (geralmente menor que a estimativa da geração de carga). As
    // vagas crescentes da geração de carga são liberadas e realocadas em ordem
    // DECRESCENTE (preenchimento reverso clássico) para essa quantidade
    // final; a loja fica pronta para gerar etiqueta e seguir para o
    // carregamento.
    case 'CONCLUIR_AGRUPAMENTO': {
      const { lojaId, quantidadePaletes, composicaoPaletes } = acao.payload;
      const loja = state.lojas.find((l) => l.id === lojaId);
      if (!loja || loja.status !== 'em_agrupamento') {
        return { ...state, ultimoErro: 'Esta loja precisa estar em agrupamento para ser concluída.' };
      }

      const box = state.boxes.find((b) => b.numero === loja.boxNumero);
      const quantidade = Number(quantidadePaletes) > 0 ? Number(quantidadePaletes) : loja.paletesAgrupados;
      const resultado = realocarParaAgrupamento(box, lojaId, quantidade);
      if (!resultado.sucesso) {
        return { ...state, ultimoErro: resultado.erro };
      }

      // Composição de cada palete final (ex.: palete 2 = lote "2 + 5" —
      // ver ConcludeGroupingModal) — normalizada pro mesmo tamanho da
      // quantidade confirmada, com '' para paletes sem combinação
      // informada. Usada na etiqueta e, se sobrar saldo no carregamento,
      // pra identificar exatamente qual combinação ficou (ver
      // LoadingProtocolForm e FINALIZAR_CARREGAMENTO).
      const composicaoNormalizada = Array.from(
        { length: quantidade },
        (_, i) => (composicaoPaletes && composicaoPaletes[i]) || ''
      );

      return {
        ...state,
        boxes: state.boxes.map((b) => (b.numero === loja.boxNumero ? resultado.box : b)),
        lojas: state.lojas.map((l) =>
          l.id === lojaId
            ? {
                ...l,
                status: 'agrupada',
                vagasOcupadas: resultado.vagasAlocadas,
                paletesAgrupados: quantidade,
                // Reconclusão depois de um carregamento PARCIAL (só o saldo
                // está no box): a produção do agrupamento continua sendo o
                // que já saiu + o saldo, não só o saldo — ver
                // getPaletesCreditoAgrupamento em selectors.js.
                paletesNoAgrupamento: quantidade + getPaletesEnviadosEmParciais(loja, state.protocolos),
                composicaoPaletes: composicaoNormalizada,
                dataAgrupamento: new Date().toISOString(),
              }
            : l
        ),
        ultimoErro: null,
        ultimoAviso: `Agrupamento da loja ${loja.loja} concluído — vagas ${resultado.vagasAlocadas.join(', ')} — pronta para carregamento.`,
      };
    }

    // "Cancelar" em qualquer uma das quatro etapas anteriores ao
    // carregamento volta a loja exatamente para a etapa/tela anterior do
    // processo (não zera tudo de volta para "pendente", exceto quando a
    // etapa atual É a primeira — geração de carga — caso em que não existe etapa
    // anterior além de pendente, e as vagas reservadas são liberadas):
    //   agrupada              -> em_agrupamento (desfaz a conclusão: solta
    //                            as vagas decrescentes e realoca em
    //                            crescente para a quantidade atual, como
    //                            estava durante o agrupamento)
    //   em_agrupamento        -> conferencia_finalizada (limpa colaboradores
    //                            e a data de início; vagas não mudam, pois o
    //                            início do agrupamento não mexe nelas)
    //   conferencia_finalizada-> apontada (só desfaz o marco da conferência;
    //                            vagas da geração de carga continuam intactas)
    //   apontada              -> pendente (libera as vagas reservadas)
    case 'CANCELAR_AGRUPAMENTO': {
      const { lojaId } = acao.payload;
      const loja = state.lojas.find((l) => l.id === lojaId);
      if (!loja || !['apontada', 'conferencia_finalizada', 'em_agrupamento', 'agrupada'].includes(loja.status)) {
        return { ...state, ultimoErro: 'Esta loja não pode ser cancelada no status atual.' };
      }

      if (loja.status === 'apontada') {
        const box = state.boxes.find((b) => b.numero === loja.boxNumero);
        const boxLiberado = liberarTodasVagas(box, lojaId);
        return {
          ...state,
          boxes: state.boxes.map((b) => (b.numero === loja.boxNumero ? boxLiberado : b)),
          lojas: state.lojas.map((l) =>
            l.id === lojaId
              ? {
                  ...l,
                  status: 'pendente',
                  boxNumero: null,
                  vagasOcupadas: [],
                  colaboradores: [],
                  paletesAgrupados: 0,
                  paletesNoAgrupamento: 0,
                  paletesApontados: 0,
                  dataApontamento: null,
                  dataConferencia: null,
                  dataInicioAgrupamento: null,
                  dataAgrupamento: null,
                }
              : l
          ),
          ultimoErro: null,
          ultimoAviso: `Geração de carga da loja ${loja.loja} cancelada — vagas liberadas.`,
        };
      }

      if (loja.status === 'conferencia_finalizada') {
        return {
          ...state,
          lojas: state.lojas.map((l) =>
            l.id === lojaId ? { ...l, status: 'apontada', dataConferencia: null } : l
          ),
          ultimoErro: null,
          ultimoAviso: `Loja ${loja.loja} voltou para Em Execução (carga gerada) — conferência desfeita.`,
        };
      }

      if (loja.status === 'em_agrupamento') {
        return {
          ...state,
          lojas: state.lojas.map((l) =>
            l.id === lojaId
              ? { ...l, status: 'conferencia_finalizada', colaboradores: [], dataInicioAgrupamento: null }
              : l
          ),
          ultimoErro: null,
          ultimoAviso: `Loja ${loja.loja} voltou para Conferência Finalizada — início do agrupamento desfeito.`,
        };
      }

      // agrupada -> em_agrupamento: desfaz a realocação decrescente da
      // conclusão, voltando as vagas para o padrão crescente da geração de carga
      // (com a quantidade que estava confirmada), para permitir concluir de
      // novo com uma quantidade diferente se for o caso.
      const box = state.boxes.find((b) => b.numero === loja.boxNumero);
      const boxLiberado = liberarTodasVagas(box, lojaId);
      const resultado = alocarVagasCrescente(boxLiberado, loja.paletesAgrupados, lojaId);
      if (!resultado.sucesso) {
        return { ...state, ultimoErro: resultado.erro };
      }

      return {
        ...state,
        boxes: state.boxes.map((b) => (b.numero === loja.boxNumero ? resultado.box : b)),
        lojas: state.lojas.map((l) =>
          l.id === lojaId
            ? {
                ...l,
                status: 'em_agrupamento',
                vagasOcupadas: resultado.vagasAlocadas,
                paletesNoAgrupamento: loja.paletesAgrupados + getPaletesEnviadosEmParciais(loja, state.protocolos),
                dataAgrupamento: null,
              }
            : l
        ),
        ultimoErro: null,
        ultimoAviso: `Loja ${loja.loja} voltou para Agrupando — conclusão do agrupamento desfeita.`,
      };
    }

    case 'INICIAR_CARREGAMENTO': {
      const { lojaId } = acao.payload;
      const loja = state.lojas.find((l) => l.id === lojaId);
      if (!loja || loja.status !== 'agrupada') {
        return { ...state, ultimoErro: 'Esta loja não está pronta para carregamento.' };
      }
      return {
        ...state,
        lojas: state.lojas.map((l) => (l.id === lojaId ? { ...l, status: 'carregando' } : l)),
        ultimoErro: null,
        ultimoAviso: `Carregamento da loja ${loja.loja} iniciado.`,
      };
    }

    // Desfaz o início do carregamento (botão "Cancelar" na lista "Em
    // Carregamento" — ver LoadingList.jsx) — a loja ainda não tem protocolo
    // registrado nessa etapa, então basta voltar o status para "agrupada".
    // Não mexe nas vagas: INICIAR_CARREGAMENTO acima também não mexeu, só
    // trocou o status.
    case 'CANCELAR_INICIO_CARREGAMENTO': {
      const { lojaId } = acao.payload;
      const loja = state.lojas.find((l) => l.id === lojaId);
      if (!loja || loja.status !== 'carregando') {
        return { ...state, ultimoErro: 'Esta loja não está com o carregamento em andamento.' };
      }
      return {
        ...state,
        lojas: state.lojas.map((l) => (l.id === lojaId ? { ...l, status: 'agrupada' } : l)),
        ultimoErro: null,
        ultimoAviso: `Carregamento da loja ${loja.loja} cancelado — voltou para Agrupada.`,
      };
    }

    case 'FINALIZAR_CARREGAMENTO': {
      const {
        lojaId,
        placa,
        motorista,
        lacres,
        statusEnvio,
        paletesEnviados,
        lotesRestantes,
        diaEntregaReferencia,
        observacaoLoja,
      } = acao.payload;
      const loja = state.lojas.find((l) => l.id === lojaId);
      if (!loja || loja.boxNumero == null) {
        return { ...state, ultimoErro: 'Loja inválida para finalização de carregamento.' };
      }
      const box = state.boxes.find((b) => b.numero === loja.boxNumero);
      const composicaoAnterior = loja.composicaoPaletes || [];

      const envioCompleto = statusEnvio === 'completo' || paletesEnviados >= loja.paletesAgrupados;

      let novoBox;
      let novaLojaState;
      let vagasLiberadas;
      let vagasRestantesParciais;

      if (envioCompleto) {
        vagasLiberadas = box.vagas.filter((v) => v.ocupada && v.lojaId === lojaId).map((v) => v.numero);
        novoBox = liberarTodasVagas(box, lojaId);
      } else {
        const resultado = liberarVagasParciais(box, lojaId, paletesEnviados);
        novoBox = resultado.box;
        vagasLiberadas = resultado.vagasLiberadas;
        vagasRestantesParciais = resultado.vagasRestantes;
      }

      // `boxNumero` e `vagasLiberadas` ficam gravados no protocolo para
      // permitir desfazer com segurança (ver CANCELAR_PROTOCOLO): ao
      // cancelar, só reocupamos exatamente essas vagas, e só se ninguém mais
      // as tiver usado nesse meio-tempo.
      const protocolo = {
        id: gerarId('proto'),
        lojaId,
        placa,
        motorista,
        lacres,
        statusEnvio: envioCompleto ? 'completo' : 'saldo',
        paletesEnviados,
        // Números dos paletes (impressos nas etiquetas, ver LabelGenerator)
        // que o operador marcou como "ficando" no box — só relevante em
        // envio parcial; usado na mensagem de WhatsApp pra equipe saber
        // exatamente qual palete separar do que já saiu.
        lotesRestantes: envioCompleto ? [] : lotesRestantes || [],
        // Mesma informação, já com a composição de cada palete (ver
        // descreverPalete) — histórico fica correto mesmo depois que a
        // loja renumerar seus paletes restantes abaixo.
        lotesRestantesDescricao: envioCompleto
          ? []
          : (lotesRestantes || []).map((n) => descreverPalete(composicaoAnterior, n)),
        dataHora: new Date().toISOString(),
        // Pedido do usuário: carregamento feito hoje mas que só sai (ou só
        // chega na loja) em outro dia — não necessariamente o seguinte,
        // pode pular pro dia útil seguinte (ex.: carregado sexta à tarde,
        // mas só sai no sábado ou só na segunda, sem regra fixa). Opcional
        // (YYYY-MM-DD); quando informado, os relatórios por data (Meta de
        // Entrega, Entregas por Motorista, Exportar Excel) contam esse
        // protocolo nesse dia em vez do dia real do registro — ver
        // diaReferenciaProtocolo em selectors.js. `dataHora` continua sendo
        // sempre o horário real do registro, sem alteração.
        diaEntregaReferencia: diaEntregaReferencia || null,
        // Observação da loja vigente NO MOMENTO do protocolo (texto copiado
        // do cadastro de Observações — a tela já mostra isso antes de
        // finalizar). Fica gravada aqui porque o operador pode responder
        // "Sim, atendida", o que apaga a observação do cadastro; mesmo
        // assim ela precisa sair na etiqueta de carregamento desta carga.
        observacaoLoja: observacaoLoja || null,
        boxNumero: loja.boxNumero,
        vagasLiberadas,
      };

      if (envioCompleto) {
        novaLojaState = {
          ...loja,
          status: 'finalizada',
          dataCarregamento: new Date().toISOString(),
          protocolos: [...loja.protocolos, protocolo],
        };
      } else {
        // Os paletes que ficaram (lotesRestantes) são renumerados de 1 em
        // diante pra esse novo ciclo — cada um carrega a composição que já
        // tinha (ex.: o palete "2 (lotes 2 + 5)" que ficou vira o novo
        // palete 1, mas continua sabendo que é composto pelos lotes 2 e 5).
        const composicaoRestante = (lotesRestantes || []).map((n) => composicaoAnterior[n - 1] || '');
        novaLojaState = {
          ...loja,
          status: 'agrupada', // volta para a fila de carregamento com o saldo restante
          paletesAgrupados: loja.paletesAgrupados - paletesEnviados,
          vagasOcupadas: vagasRestantesParciais,
          composicaoPaletes: composicaoRestante,
          protocolos: [...loja.protocolos, protocolo],
        };
      }

      return {
        ...state,
        boxes: state.boxes.map((b) => (b.numero === loja.boxNumero ? novoBox : b)),
        lojas: state.lojas.map((l) => (l.id === lojaId ? novaLojaState : l)),
        protocolos: [...state.protocolos, protocolo],
        ultimoErro: null,
        ultimoAviso: envioCompleto
          ? `Carregamento da loja ${loja.loja} finalizado — box liberado.`
          : `Carregamento parcial registrado para a loja ${loja.loja} — saldo de ${novaLojaState.paletesAgrupados} palete(s) permanece no box.`,
      };
    }

    // Protocolo AVULSO (sem loja): o veículo/motorista é carregado pra outra
    // demanda que não é entrega de loja (ex.: buscar paletes vazios, levar
    // material a um fornecedor) mas o CD precisa do registro — e o motorista
    // precisa registrar chegada e saída no lugar de destino, igual numa loja.
    // Não mexe em boxes/vagas/lojas: é só um protocolo com `lojaId: null`,
    // `avulso: true`, `destino` (o lugar) e `motivo` (a demanda). Fica fora de
    // Meta de Entrega, Processo do Dia, Planejamento e contagens de lojas
    // (esses cruzam por loja); aparece em Últimos Protocolos, na aba
    // Motoristas e no Tempo de Permanência. Lacres e paletes são opcionais.
    case 'FINALIZAR_CARREGAMENTO_AVULSO': {
      const { placa, motorista, destino, motivo, lacres, paletesEnviados } = acao.payload;
      const placaFinal = String(placa || '').trim().toUpperCase();
      const motoristaFinal = String(motorista || '').trim();
      const destinoFinal = String(destino || '').trim();
      if (!placaFinal) return { ...state, ultimoErro: 'Informe a placa do veículo.' };
      if (!motoristaFinal) return { ...state, ultimoErro: 'Informe o motorista.' };
      if (!destinoFinal) return { ...state, ultimoErro: 'Informe o destino (lugar) do protocolo.' };
      const protocolo = {
        id: gerarId('proto'),
        lojaId: null,
        avulso: true,
        destino: destinoFinal,
        motivo: String(motivo || '').trim() || null,
        placa: placaFinal,
        motorista: motoristaFinal,
        lacres: [0, 1, 2].map((i) => String((lacres || [])[i] ?? '').trim()),
        statusEnvio: 'completo',
        paletesEnviados: Number(paletesEnviados) > 0 ? Number(paletesEnviados) : 0,
        lotesRestantes: [],
        lotesRestantesDescricao: [],
        dataHora: new Date().toISOString(),
        diaEntregaReferencia: null,
        observacaoLoja: null,
        boxNumero: null,
        vagasLiberadas: [],
      };
      return {
        ...state,
        protocolos: [...state.protocolos, protocolo],
        ultimoErro: null,
        ultimoAviso: `Protocolo sem loja registrado — ${destinoFinal} (placa ${placaFinal}).`,
      };
    }

    // Registra um único protocolo (mesma placa/motorista/lacres) cobrindo
    // duas ou mais lojas que saem juntas no mesmo veículo. `quantidades` é
    // um mapa opcional { [lojaId]: paletesEnviados } — quando uma loja não
    // aparece nele (ou o valor é inválido), assume-se envio completo dessa
    // loja. Cada loja é avaliada individualmente: se a quantidade enviada
    // cobre todos os paletes ela é finalizada (box liberado); se for menor,
    // fica com o saldo restante alocado no box, igual ao fluxo de loja
    // única. Um `viagemId` comum é gravado em cada protocolo apenas para
    // permitir agrupar/exibir as lojas da mesma viagem nos relatórios; cada
    // loja continua com seu próprio registro de protocolo, então nada mais
    // no restante do app precisa saber sobre carregamentos em lote.
    case 'FINALIZAR_CARREGAMENTO_MULTIPLO': {
      const {
        lojaIds,
        placa,
        motorista,
        lacres,
        quantidades = {},
        ordemCarregamento,
        lotesRestantesPorLoja = {},
        diaEntregaReferencia,
        observacoesPorLoja = {},
      } = acao.payload;
      const lojasSelecionadas = lojaIds
        .map((id) => state.lojas.find((l) => l.id === id))
        .filter((l) => l && l.boxNumero != null);

      if (lojasSelecionadas.length < 2) {
        return { ...state, ultimoErro: 'Selecione pelo menos duas lojas para carregar no mesmo veículo.' };
      }

      // Ordem em que cada loja entra no baú do caminhão (definida arrastando
      // no desenho do caminhão, na tela de protocolo em lote) — posição 0 =
      // carregada primeiro. Sem uma ordem válida informada (mesmas lojas,
      // mesma quantidade), cai de volta pra ordem de seleção original, sem
      // travar o registro do protocolo por causa disso.
      const ordemValida =
        Array.isArray(ordemCarregamento) &&
        ordemCarregamento.length === lojasSelecionadas.length &&
        lojasSelecionadas.every((l) => ordemCarregamento.includes(l.id))
          ? ordemCarregamento
          : lojasSelecionadas.map((l) => l.id);

      const viagemId = gerarId('viagem');
      const agora = new Date().toISOString();
      let boxesAtualizados = state.boxes;
      const protocolosNovos = [];
      const lojasAtualizadasPorId = {};
      let houveSaldo = false;

      for (const loja of lojasSelecionadas) {
        const quantidadeSolicitada = Number(quantidades[loja.id]);
        // Sem mais teto em `loja.paletesAgrupados` — o operador pode
        // informar mais paletes do que o agrupamento contava (ex.: um
        // palete extra que só apareceu na hora de carregar o caminhão,
        // colocado manualmente). Ver mesma decisão em FINALIZAR_CARREGAMENTO
        // (loja única) e em LoadingProtocolForm.jsx, que não limita mais o
        // campo de quantidade a esse valor.
        const quantidade =
          Number.isFinite(quantidadeSolicitada) && quantidadeSolicitada > 0
            ? quantidadeSolicitada
            : loja.paletesAgrupados;
        const envioCompleto = quantidade >= loja.paletesAgrupados;
        const box = boxesAtualizados.find((b) => b.numero === loja.boxNumero);
        const composicaoAnteriorLoja = loja.composicaoPaletes || [];
        const restantesLoja = lotesRestantesPorLoja[loja.id] || [];

        const vagasLiberadas = envioCompleto
          ? box.vagas.filter((v) => v.ocupada && v.lojaId === loja.id).map((v) => v.numero)
          : liberarVagasParciais(box, loja.id, quantidade).vagasLiberadas;

        // Posição de carregamento (1 = primeira a entrar no baú) e a posição
        // de entrega prevista, que é a ordem inversa — quem carrega por
        // último (mais perto da porta) é entregue primeiro.
        const posicaoCarregamento = ordemValida.indexOf(loja.id) + 1;
        const posicaoEntrega = ordemValida.length - posicaoCarregamento + 1;

        // boxNumero/vagasLiberadas: ver comentário em FINALIZAR_CARREGAMENTO —
        // necessários para o cancelamento seguro (CANCELAR_PROTOCOLO).
        const protocolo = {
          id: gerarId('proto'),
          lojaId: loja.id,
          placa,
          motorista,
          lacres,
          statusEnvio: envioCompleto ? 'completo' : 'saldo',
          paletesEnviados: quantidade,
          lotesRestantes: envioCompleto ? [] : restantesLoja,
          lotesRestantesDescricao: envioCompleto
            ? []
            : restantesLoja.map((n) => descreverPalete(composicaoAnteriorLoja, n)),
          dataHora: agora,
          // Mesmo campo/motivo do FINALIZAR_CARREGAMENTO (loja única) — ver
          // comentário lá. Comum a todas as lojas da viagem, já que é um
          // único veículo/uma única saída.
          diaEntregaReferencia: diaEntregaReferencia || null,
          // Observação da loja no momento do protocolo — ver
          // FINALIZAR_CARREGAMENTO.
          observacaoLoja: observacoesPorLoja[loja.id] || null,
          viagemId,
          boxNumero: loja.boxNumero,
          vagasLiberadas,
          posicaoCarregamento,
          posicaoEntrega,
        };
        protocolosNovos.push(protocolo);

        if (envioCompleto) {
          boxesAtualizados = boxesAtualizados.map((b) =>
            b.numero === loja.boxNumero ? liberarTodasVagas(box, loja.id) : b
          );
          lojasAtualizadasPorId[loja.id] = {
            ...loja,
            status: 'finalizada',
            dataCarregamento: agora,
            protocolos: [...loja.protocolos, protocolo],
          };
        } else {
          houveSaldo = true;
          const resultado = liberarVagasParciais(box, loja.id, quantidade);
          boxesAtualizados = boxesAtualizados.map((b) =>
            b.numero === loja.boxNumero ? resultado.box : b
          );
          lojasAtualizadasPorId[loja.id] = {
            ...loja,
            status: 'agrupada', // volta para a fila de carregamento com o saldo restante
            paletesAgrupados: loja.paletesAgrupados - quantidade,
            vagasOcupadas: resultado.vagasRestantes,
            composicaoPaletes: restantesLoja.map((n) => composicaoAnteriorLoja[n - 1] || ''),
            protocolos: [...loja.protocolos, protocolo],
          };
        }
      }

      return {
        ...state,
        boxes: boxesAtualizados,
        lojas: state.lojas.map((l) => lojasAtualizadasPorId[l.id] || l),
        protocolos: [...state.protocolos, ...protocolosNovos],
        ultimoErro: null,
        ultimoAviso: `Carregamento conjunto registrado — ${lojasSelecionadas.length} lojas no veículo ${placa}${
          houveSaldo ? ' (uma ou mais lojas ficaram com saldo, aguardando novo carregamento)' : ''
        }.`,
      };
    }

    // Desfaz um protocolo de carregamento já registrado (individual ou de
    // uma viagem em lote — cada loja tem seu próprio protocolo, então
    // cancelar afeta só a loja daquele protocolo). A loja volta para
    // "carregando" e as vagas que aquele protocolo havia liberado são
    // reocupadas — mas só se ninguém mais as tiver usado nesse meio-tempo
    // (por segurança, protocolos antigos sem essa informação registrada não
    // podem ser cancelados).
    case 'CANCELAR_PROTOCOLO': {
      // `boxNumeroDestino` (opcional): box para onde os paletes devem
      // voltar. Pedido do usuário: quando a loja recusa a carga, o box de
      // origem muitas vezes já foi reutilizado e não tem vagas — a janela
      // de cancelamento pergunta o box. Sem ele (ou igual ao original)
      // vale o comportamento de sempre.
      const { protocoloId, boxNumeroDestino } = acao.payload;
      const protocolo = state.protocolos.find((p) => p.id === protocoloId);
      if (!protocolo) {
        return { ...state, ultimoErro: 'Protocolo não encontrado.' };
      }
      // Protocolo avulso (sem loja): não há box/loja pra devolver — cancelar é
      // só remover o registro.
      if (protocolo.avulso) {
        return {
          ...state,
          protocolos: state.protocolos.filter((p) => p.id !== protocoloId),
          ultimoErro: null,
          ultimoAviso: `Protocolo sem loja cancelado — ${protocolo.destino || protocolo.placa}.`,
        };
      }
      if (protocolo.boxNumero == null) {
        return { ...state, ultimoErro: 'Este protocolo é antigo demais e não pode ser cancelado automaticamente.' };
      }

      const loja = state.lojas.find((l) => l.id === protocolo.lojaId);
      if (!loja) {
        return { ...state, ultimoErro: 'A loja deste protocolo não foi encontrada.' };
      }

      const box = state.boxes.find((b) => b.numero === protocolo.boxNumero);
      if (!box) {
        return { ...state, ultimoErro: 'O box deste protocolo não foi encontrado.' };
      }

      // Pedido do usuário: mesmo um carro já CARREGADO (vagas liberadas,
      // box já aparecendo como disponível) precisa poder ter o protocolo
      // cancelado, devolvendo a carga pras vagas vazias do box — mesmo
      // que não fique na mesma ordem/posição de antes. O caminho
      // preferido (abaixo) reocupa exatamente as mesmas vagas que foram
      // liberadas naquele carregamento, quando ainda estão todas livres.
      // Dois casos caem no fallback, que ocupa a quantidade de paletes
      // enviados a partir de QUAISQUER vagas livres atuais do box (ordem
      // crescente, mesma regra do apontamento): (1) protocolo registrado
      // antes do campo `vagasLiberadas` existir (versão anterior do app),
      // sem como saber quais eram as vagas exatas; (2) alguma(s) daquelas
      // vagas originais já foram reutilizadas por outro carregamento nesse
      // meio-tempo — antes isso bloqueava o cancelamento por completo
      // ("já foram reutilizadas por outro carregamento"), mesmo havendo
      // vagas vazias de sobra no box pra devolver a mesma quantidade. Só
      // continua bloqueado quando nem o fallback encontra vagas vazias
      // suficientes.
      if (boxNumeroDestino != null && boxNumeroDestino !== protocolo.boxNumero) {
        const boxDestino = state.boxes.find((b) => b.numero === boxNumeroDestino);
        if (!boxDestino) {
          return { ...state, ultimoErro: 'O box escolhido para devolver os paletes não foi encontrado.' };
        }
        const plano = planoDevolucaoPaletes(protocolo, loja, state.boxes, boxNumeroDestino);
        if (plano.disponiveis < plano.necessario) {
          return {
            ...state,
            ultimoErro: `Não é possível devolver pro ${getNomeBox(boxNumeroDestino)}: ${plano.disponiveis} vaga(s) livre(s) — necessário: ${plano.necessario}.`,
          };
        }
        const parcial = protocolo.statusEnvio === 'saldo';
        // Em envio parcial a loja inteira muda de box: libera o que ela
        // ainda ocupa e realoca tudo junto (decrescente, como a fase de
        // carregamento — mesma regra do MOVER_BOX).
        const boxesBase = parcial
          ? state.boxes.map((b) => (b.vagas.some((v) => v.ocupada && v.lojaId === loja.id) ? liberarTodasVagas(b, loja.id) : b))
          : state.boxes;
        const resultado = alocarVagasDecrescente(
          boxesBase.find((b) => b.numero === boxNumeroDestino),
          plano.necessario,
          loja.id
        );
        if (!resultado.sucesso) {
          return { ...state, ultimoErro: resultado.erro };
        }
        const novaLoja =
          parcial
            ? {
                ...loja,
                status: 'carregando',
                boxNumero: boxNumeroDestino,
                paletesAgrupados: loja.paletesAgrupados + protocolo.paletesEnviados,
                vagasOcupadas: resultado.vagasAlocadas,
                protocolos: loja.protocolos.filter((p) => p.id !== protocoloId),
              }
            : {
                ...loja,
                status: 'carregando',
                boxNumero: boxNumeroDestino,
                dataCarregamento: null,
                vagasOcupadas: resultado.vagasAlocadas,
                protocolos: loja.protocolos.filter((p) => p.id !== protocoloId),
              };
        return {
          ...state,
          boxes: boxesBase.map((b) => (b.numero === boxNumeroDestino ? resultado.box : b)),
          lojas: state.lojas.map((l) => (l.id === loja.id ? novaLoja : l)),
          protocolos: state.protocolos.filter((p) => p.id !== protocoloId),
          ultimoErro: null,
          ultimoAviso: `Protocolo cancelado — loja ${loja.loja} voltou para Em Carregamento no ${getNomeBox(boxNumeroDestino)} (vagas ${resultado.vagasAlocadas.join(', ')}).`,
        };
      }

      const temVagasOriginais = Array.isArray(protocolo.vagasLiberadas) && protocolo.vagasLiberadas.length > 0;
      const vagasIndisponiveis = temVagasOriginais
        ? vagasIndisponiveisParaReocupar(box, protocolo.vagasLiberadas)
        : [];
      const podeReocuparVagasExatas = temVagasOriginais && vagasIndisponiveis.length === 0;

      let novoBox;
      let vagasReocupadas;

      if (podeReocuparVagasExatas) {
        novoBox = reocuparVagas(box, protocolo.vagasLiberadas, loja.id);
        vagasReocupadas = protocolo.vagasLiberadas;
      } else {
        const resultado = alocarVagasCrescente(box, protocolo.paletesEnviados, loja.id);
        if (!resultado.sucesso) {
          return {
            ...state,
            ultimoErro: `Não é possível cancelar: ${getNomeBox(protocolo.boxNumero)} não tem vagas vazias suficientes pra devolver a carga (necessário: ${protocolo.paletesEnviados}).`,
          };
        }
        novoBox = resultado.box;
        vagasReocupadas = resultado.vagasAlocadas;
      }

      const novaLojaState =
        protocolo.statusEnvio === 'completo'
          ? {
              ...loja,
              status: 'carregando',
              dataCarregamento: null,
              protocolos: loja.protocolos.filter((p) => p.id !== protocoloId),
            }
          : {
              ...loja,
              status: 'carregando',
              paletesAgrupados: loja.paletesAgrupados + protocolo.paletesEnviados,
              vagasOcupadas: [...loja.vagasOcupadas, ...vagasReocupadas].sort((a, b) => a - b),
              protocolos: loja.protocolos.filter((p) => p.id !== protocoloId),
            };

      return {
        ...state,
        boxes: state.boxes.map((b) => (b.numero === protocolo.boxNumero ? novoBox : b)),
        lojas: state.lojas.map((l) => (l.id === loja.id ? novaLojaState : l)),
        protocolos: state.protocolos.filter((p) => p.id !== protocoloId),
        ultimoErro: null,
        ultimoAviso: `Protocolo cancelado — loja ${loja.loja} voltou para Em Carregamento.`,
      };
    }

    // Registro simples de chegada/saída do motorista na loja de destino
    // (entrega física, após o carregamento no CD). Vive no próprio
    // protocolo — que já liga placa + loja + o momento em que o veículo
    // saiu do CD — em vez de um cadastro novo, já que representa a mesma
    // viagem. Não mexe em boxes/vagas: essas já foram liberadas quando o
    // carregamento foi finalizado.
    case 'REGISTRAR_CHEGADA_LOJA': {
      // `dataHora` é opcional — quando o motorista esquece de sinalizar na
      // hora certa, a tela de Registro de Chegada e Saída permite informar
      // manualmente o horário real em vez de usar o momento atual.
      // `localizacao` ({ latitude, longitude }) é a posição do GPS do
      // navegador do motorista no momento do toque — só vem preenchida no
      // registro pelo botão (nunca no manual, feito depois/por outra
      // pessoa, quando o motorista não está mais necessariamente lá).
      const { protocoloId, dataHora, localizacao } = acao.payload;
      const protocolo = state.protocolos.find((p) => p.id === protocoloId);
      if (!protocolo) {
        return { ...state, ultimoErro: 'Protocolo não encontrado.' };
      }
      if (protocolo.chegadaLoja) {
        return { ...state, ultimoErro: 'A chegada já foi registrada para esta loja.' };
      }

      const loja = state.lojas.find((l) => l.id === protocolo.lojaId);
      const agora = dataHora || new Date().toISOString();
      // Quando a entrega das notas fiscais já foi registrada, ela é o
      // horário real de saída do CD (o motorista não sai de fato sem os
      // documentos) — mais preciso que `dataHora` (que só marca quando o
      // carregamento em si foi registrado, antes do faturamento terminar).
      // Sem entrega de NF registrada, cai de volta no comportamento antigo.
      const baseSaidaCD = protocolo.entregaNotasFiscais || protocolo.dataHora;
      if (dataHora && new Date(agora) < new Date(baseSaidaCD)) {
        return { ...state, ultimoErro: 'O horário de chegada não pode ser antes da saída do CD.' };
      }

      const atualizarProtocolo = (p) =>
        p.id === protocoloId ? { ...p, chegadaLoja: agora, localizacaoChegada: localizacao || null } : p;

      return {
        ...state,
        protocolos: state.protocolos.map(atualizarProtocolo),
        lojas: state.lojas.map((l) =>
          l.id === protocolo.lojaId ? { ...l, protocolos: l.protocolos.map(atualizarProtocolo) } : l
        ),
        ultimoErro: null,
        ultimoAviso: `Chegada${dataHora ? ' registrada manualmente' : ' registrada'} ${protocolo.avulso ? `em ${protocolo.destino}` : `na loja ${loja?.loja ?? ''}`} às ${new Date(agora).toLocaleTimeString('pt-BR', {
          hour: '2-digit',
          minute: '2-digit',
        })}.`,
      };
    }

    case 'REGISTRAR_SAIDA_LOJA': {
      // Mesma ideia do caso acima: `dataHora` manual cobre o motorista que
      // esqueceu de sinalizar a saída na hora, e `localizacao` é a posição
      // do GPS no momento do toque (só no registro pelo botão).
      // `observacao` é opcional — um relato curto do motorista sobre algo
      // que aconteceu na parada (fila, recusa de carga, atraso etc.), que
      // fica visível depois no relatório de Tempo de Permanência.
      const { protocoloId, dataHora, localizacao, observacao } = acao.payload;
      const protocolo = state.protocolos.find((p) => p.id === protocoloId);
      if (!protocolo) {
        return { ...state, ultimoErro: 'Protocolo não encontrado.' };
      }
      if (!protocolo.chegadaLoja) {
        return { ...state, ultimoErro: 'Registre a chegada na loja antes de registrar a saída.' };
      }
      if (protocolo.saidaLoja) {
        return { ...state, ultimoErro: 'A saída já foi registrada para esta loja.' };
      }

      const loja = state.lojas.find((l) => l.id === protocolo.lojaId);
      const agora = dataHora || new Date().toISOString();
      if (dataHora && new Date(agora) < new Date(protocolo.chegadaLoja)) {
        return { ...state, ultimoErro: 'O horário de saída não pode ser antes da chegada.' };
      }

      const observacaoLimpa = (observacao || '').trim();
      const atualizarProtocolo = (p) =>
        p.id === protocoloId
          ? { ...p, saidaLoja: agora, localizacaoSaida: localizacao || null, observacaoSaida: observacaoLimpa || null }
          : p;

      return {
        ...state,
        protocolos: state.protocolos.map(atualizarProtocolo),
        lojas: state.lojas.map((l) =>
          l.id === protocolo.lojaId ? { ...l, protocolos: l.protocolos.map(atualizarProtocolo) } : l
        ),
        ultimoErro: null,
        ultimoAviso: `Saída${dataHora ? ' registrada manualmente' : ' registrada'} ${protocolo.avulso ? `de ${protocolo.destino}` : `na loja ${loja?.loja ?? ''}`} às ${new Date(agora).toLocaleTimeString('pt-BR', {
          hour: '2-digit',
          minute: '2-digit',
        })}.`,
      };
    }

    // Desfaz um registro de chegada/saída feito por engano (botão errado,
    // toque acidental) — cobre o que a correção manual (acima) não cobre:
    // ela só troca o HORÁRIO de um registro que deveria mesmo existir; isto
    // aqui apaga o registro inteiro, voltando a entrega pro estado anterior.
    // Usado pela tela de Registro de Chegada e Saída, que mostra um
    // "Desfazer" logo ao lado do horário registrado.
    case 'DESFAZER_CHEGADA_LOJA': {
      const { protocoloId } = acao.payload;
      const protocolo = state.protocolos.find((p) => p.id === protocoloId);
      if (!protocolo) {
        return { ...state, ultimoErro: 'Protocolo não encontrado.' };
      }
      if (!protocolo.chegadaLoja) {
        return { ...state, ultimoErro: 'Esta entrega ainda não tem chegada registrada.' };
      }
      if (protocolo.saidaLoja) {
        return { ...state, ultimoErro: 'Desfaça a saída antes de desfazer a chegada.' };
      }

      const loja = state.lojas.find((l) => l.id === protocolo.lojaId);
      const atualizarProtocolo = (p) =>
        p.id === protocoloId ? { ...p, chegadaLoja: null, localizacaoChegada: null } : p;

      return {
        ...state,
        protocolos: state.protocolos.map(atualizarProtocolo),
        lojas: state.lojas.map((l) =>
          l.id === protocolo.lojaId ? { ...l, protocolos: l.protocolos.map(atualizarProtocolo) } : l
        ),
        ultimoErro: null,
        ultimoAviso: `Chegada desfeita ${protocolo.avulso ? `em ${protocolo.destino}` : `na loja ${loja?.loja ?? ''}`}.`,
      };
    }

    case 'DESFAZER_SAIDA_LOJA': {
      const { protocoloId } = acao.payload;
      const protocolo = state.protocolos.find((p) => p.id === protocoloId);
      if (!protocolo) {
        return { ...state, ultimoErro: 'Protocolo não encontrado.' };
      }
      if (!protocolo.saidaLoja) {
        return { ...state, ultimoErro: 'Esta entrega ainda não tem saída registrada.' };
      }

      const loja = state.lojas.find((l) => l.id === protocolo.lojaId);
      const atualizarProtocolo = (p) =>
        p.id === protocoloId ? { ...p, saidaLoja: null, localizacaoSaida: null, observacaoSaida: null } : p;

      return {
        ...state,
        protocolos: state.protocolos.map(atualizarProtocolo),
        lojas: state.lojas.map((l) =>
          l.id === protocolo.lojaId ? { ...l, protocolos: l.protocolos.map(atualizarProtocolo) } : l
        ),
        ultimoErro: null,
        ultimoAviso: `Saída desfeita ${protocolo.avulso ? `de ${protocolo.destino}` : `na loja ${loja?.loja ?? ''}`}.`,
      };
    }

    // Registra o momento em que as notas fiscais (e o manifesto) são
    // entregues ao motorista — o carregamento físico já foi registrado em
    // `dataHora`, mas o motorista só sai de verdade do CD depois que o
    // faturista termina a nota, o que às vezes demora. Esse horário vira a
    // referência real de "saída do CD" (ver uso em REGISTRAR_CHEGADA_LOJA
    // acima). Fica no próprio protocolo, igual chegada/saída na loja.
    case 'REGISTRAR_ENTREGA_NF': {
      // `dataHora` opcional cobre quem esquece de registrar na hora (mesmo
      // padrão de chegada/saída na loja).
      const { protocoloId, dataHora } = acao.payload;
      const protocolo = state.protocolos.find((p) => p.id === protocoloId);
      if (!protocolo) {
        return { ...state, ultimoErro: 'Protocolo não encontrado.' };
      }
      if (protocolo.entregaNotasFiscais) {
        return { ...state, ultimoErro: 'A entrega das notas fiscais já foi registrada para este protocolo.' };
      }

      const loja = state.lojas.find((l) => l.id === protocolo.lojaId);
      const agora = dataHora || new Date().toISOString();
      if (dataHora && new Date(agora) < new Date(protocolo.dataHora)) {
        return { ...state, ultimoErro: 'O horário de entrega das NFs não pode ser antes do carregamento.' };
      }
      if (protocolo.chegadaLoja && new Date(agora) > new Date(protocolo.chegadaLoja)) {
        return { ...state, ultimoErro: 'O horário de entrega das NFs não pode ser depois da chegada na loja.' };
      }

      const atualizarProtocolo = (p) =>
        p.id === protocoloId ? { ...p, entregaNotasFiscais: agora } : p;

      return {
        ...state,
        protocolos: state.protocolos.map(atualizarProtocolo),
        lojas: state.lojas.map((l) =>
          l.id === protocolo.lojaId ? { ...l, protocolos: l.protocolos.map(atualizarProtocolo) } : l
        ),
        ultimoErro: null,
        ultimoAviso: `Entrega das NFs${dataHora ? ' registrada manualmente' : ' registrada'} — placa ${protocolo.placa} às ${new Date(agora).toLocaleTimeString('pt-BR', {
          hour: '2-digit',
          minute: '2-digit',
        })}.`,
      };
    }

    // Pedido do usuário: ao finalizar um carregamento o operador percebeu que
    // errou a data de entrega — precisa corrigir SEM cancelar o protocolo (o
    // que devolveria a carga ao box). Só mexe em `diaEntregaReferencia`
    // (ver diaReferenciaProtocolo em selectors.js): `dataHora` continua sendo
    // o horário real do registro. Vale pra viagem inteira (todas as lojas do
    // mesmo veículo, mesmo `viagemId`), já que a data de entrega é escolhida
    // uma vez só ao registrar o protocolo em lote. `dia` vazio/null volta a
    // contar no dia real do registro.
    case 'ALTERAR_DIA_ENTREGA_PROTOCOLO': {
      const { protocoloId, dia } = acao.payload;
      const protocolo = state.protocolos.find((p) => p.id === protocoloId);
      if (!protocolo) {
        return { ...state, ultimoErro: 'Protocolo não encontrado.' };
      }
      const novoDia = dia ? String(dia).slice(0, 10) : null;
      if (novoDia && !/^\d{4}-\d{2}-\d{2}$/.test(novoDia)) {
        return { ...state, ultimoErro: 'Data de entrega inválida.' };
      }
      const afetado = (p) =>
        p.id === protocoloId || (protocolo.viagemId != null && p.viagemId === protocolo.viagemId);
      const atualizarProtocolo = (p) => (afetado(p) ? { ...p, diaEntregaReferencia: novoDia } : p);
      const quantos = state.protocolos.filter(afetado).length;
      const [ano, mes, diaMes] = novoDia ? novoDia.split('-') : [];

      return {
        ...state,
        protocolos: state.protocolos.map(atualizarProtocolo),
        lojas: state.lojas.map((l) =>
          l.protocolos?.some(afetado) ? { ...l, protocolos: l.protocolos.map(atualizarProtocolo) } : l
        ),
        ultimoErro: null,
        ultimoAviso: novoDia
          ? `Data de entrega alterada para ${diaMes}/${mes}/${ano} (${quantos} loja${quantos !== 1 ? 's' : ''}).`
          : 'Data de entrega voltou a ser o dia do registro.',
      };
    }

    // Pedido do usuário: o "Alterar" dos Últimos Protocolos Registrados só
    // mexia na data de entrega — agora corrige também placa, motorista e
    // lacres de um protocolo JÁ finalizado, sem cancelar (a carga não volta
    // pro box, nada de boxes/vagas/paletes muda). Vale pra viagem inteira
    // (mesmo `viagemId`): é um único veículo/motorista/conjunto de lacres.
    // Só entram os campos informados no payload; horários (dataHora, NF,
    // chegada/saída) nunca mudam aqui.
    case 'EDITAR_PROTOCOLO': {
      const { protocoloId, placa, motorista, lacres, dia, destino, motivo } = acao.payload;
      const protocolo = state.protocolos.find((p) => p.id === protocoloId);
      if (!protocolo) {
        return { ...state, ultimoErro: 'Protocolo não encontrado.' };
      }
      const campos = {};
      if (placa !== undefined) {
        const novaPlaca = String(placa).trim().toUpperCase();
        if (!novaPlaca) return { ...state, ultimoErro: 'Informe a placa do veículo.' };
        campos.placa = novaPlaca;
      }
      if (motorista !== undefined) {
        const novoMotorista = String(motorista).trim();
        if (!novoMotorista) return { ...state, ultimoErro: 'Informe o motorista.' };
        campos.motorista = novoMotorista;
      }
      if (lacres !== undefined) {
        const novosLacres = [0, 1, 2].map((i) => String((lacres || [])[i] ?? '').trim());
        // Protocolo avulso (sem loja): lacres são opcionais.
        if (!novosLacres[0] && !protocolo.avulso) return { ...state, ultimoErro: 'Informe pelo menos o lacre 1.' };
        campos.lacres = novosLacres;
      }
      if (protocolo.avulso && destino !== undefined) {
        const novoDestino = String(destino).trim();
        if (!novoDestino) return { ...state, ultimoErro: 'Informe o destino (lugar) do protocolo.' };
        campos.destino = novoDestino;
      }
      if (protocolo.avulso && motivo !== undefined) {
        campos.motivo = String(motivo).trim() || null;
      }
      if (dia !== undefined) {
        const novoDia = dia ? String(dia).slice(0, 10) : null;
        if (novoDia && !/^\d{4}-\d{2}-\d{2}$/.test(novoDia)) {
          return { ...state, ultimoErro: 'Data de entrega inválida.' };
        }
        campos.diaEntregaReferencia = novoDia;
      }
      const afetado = (p) =>
        p.id === protocoloId || (protocolo.viagemId != null && p.viagemId === protocolo.viagemId);
      const atualizarProtocolo = (p) => (afetado(p) ? { ...p, ...campos } : p);
      const quantos = state.protocolos.filter(afetado).length;

      return {
        ...state,
        protocolos: state.protocolos.map(atualizarProtocolo),
        lojas: state.lojas.map((l) =>
          l.protocolos?.some(afetado) ? { ...l, protocolos: l.protocolos.map(atualizarProtocolo) } : l
        ),
        ultimoErro: null,
        ultimoAviso: `Protocolo alterado (${quantos} loja${quantos !== 1 ? 's' : ''}).`,
      };
    }

    case 'DESFAZER_ENTREGA_NF': {
      const { protocoloId } = acao.payload;
      const protocolo = state.protocolos.find((p) => p.id === protocoloId);
      if (!protocolo) {
        return { ...state, ultimoErro: 'Protocolo não encontrado.' };
      }
      if (!protocolo.entregaNotasFiscais) {
        return { ...state, ultimoErro: 'Este protocolo ainda não tem entrega de NFs registrada.' };
      }

      const atualizarProtocolo = (p) => (p.id === protocoloId ? { ...p, entregaNotasFiscais: null } : p);

      return {
        ...state,
        protocolos: state.protocolos.map(atualizarProtocolo),
        lojas: state.lojas.map((l) =>
          l.id === protocolo.lojaId ? { ...l, protocolos: l.protocolos.map(atualizarProtocolo) } : l
        ),
        ultimoErro: null,
        ultimoAviso: `Entrega das NFs desfeita — placa ${protocolo.placa}.`,
      };
    }

    case 'ENCERRAR_DIA': {
      return {
        ...state,
        diaAtual: somarDias(state.diaAtual, 1),
        ultimoErro: null,
        ultimoAviso: 'Dia operacional encerrado. Lojas não finalizadas viraram saldo do dia anterior.',
      };
    }

    case 'RESTAURAR_DADOS_EXEMPLO': {
      return { ...gerarDadosIniciais(), ultimoAviso: 'Dados de exemplo restaurados.' };
    }

    case 'LIMPAR_TUDO': {
      return {
        lojas: [],
        boxes: criarBoxesIniciais(),
        protocolos: [],
        diaAtual: hojeISO(),
        // Cadastros auxiliares (colaboradores/motoristas/placas/localização
        // das lojas) não são dados operacionais do dia — são preservados ao
        // zerar lojas/boxes. observacoesLoja entra no mesmo grupo: é uma
        // observação da LOJA (pelo código), não de uma carga/importação do
        // dia — zerar as lojas não tem por que apagá-la.
        colaboradoresCadastrados: state.colaboradoresCadastrados,
        motoristasCadastrados: state.motoristasCadastrados,
        placasCadastradas: state.placasCadastradas,
        contatosNotificacao: state.contatosNotificacao,
        localizacaoLojas: state.localizacaoLojas,
        observacoesLoja: state.observacoesLoja,
        // Mesmo motivo: é uma ordem de exibição das lojas (cadastral), não
        // um dado operacional do dia — zerar lojas/boxes/protocolos não
        // precisa desfazer a sequência já organizada.
        sequenciaLojas: state.sequenciaLojas,
        ultimoErro: null,
        ultimoAviso: 'Banco de dados zerado — todas as lojas, boxes e protocolos foram removidos.',
      };
    }

    case 'LIMPAR_MENSAGENS': {
      return { ...state, ultimoErro: null, ultimoAviso: null };
    }

    // Cadastros auxiliares (Colaboradores, Motoristas, Placas de Veículo):
    // usados como sugestão automática (datalist) nos formulários de
    // Agrupamento e Carregamento. Colaboradores/Motoristas são listas
    // simples de strings; Placas é a exceção — cada item carrega também se o
    // veículo "possui plataforma" (`{ placa, possuiPlataforma }`), então tem
    // seu próprio ramo dentro das ações genéricas CADASTRAR_ITEM/REMOVER_ITEM.
    case 'CADASTRAR_ITEM': {
      const { entidade, valor } = acao.payload;
      if (!CADASTROS_VALIDOS.includes(entidade)) {
        return { ...state, ultimoErro: 'Tipo de cadastro inválido.' };
      }

      if (entidade === 'placasCadastradas') {
        const placaLimpa = (valor?.placa || '').trim().toUpperCase();
        if (!placaLimpa) {
          return { ...state, ultimoErro: 'Informe uma placa válida.' };
        }
        const listaAtual = state.placasCadastradas || [];
        if (listaAtual.some((p) => p.placa === placaLimpa)) {
          return { ...state, ultimoErro: 'Esta placa já está cadastrada.' };
        }
        const novoItem = { placa: placaLimpa, possuiPlataforma: !!valor?.possuiPlataforma };
        return {
          ...state,
          placasCadastradas: [...listaAtual, novoItem].sort((a, b) => a.placa.localeCompare(b.placa, 'pt-BR')),
          ultimoErro: null,
          ultimoAviso: `Placa "${placaLimpa}" cadastrada com sucesso.`,
        };
      }

      // Coordenada (latitude/longitude) cadastrada de cada loja — usada pra
      // detectar automaticamente (via GPS do navegador) quando o motorista
      // chegou perto dela, na aba Motoristas (ver DriversPage.jsx). Chave é
      // o código da loja (estável entre dias/cargas, ao contrário do id de
      // cada registro importado); cadastrar de novo o mesmo código
      // substitui a coordenada salva.
      if (entidade === 'localizacaoLojas') {
        const codigoLimpo = (valor?.codigo || '').trim().toUpperCase();
        const latitude = Number(valor?.latitude);
        const longitude = Number(valor?.longitude);
        if (!codigoLimpo) {
          return { ...state, ultimoErro: 'Informe o código da loja.' };
        }
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
          return { ...state, ultimoErro: 'Informe latitude e longitude válidas.' };
        }
        const novoItem = {
          codigo: codigoLimpo,
          nomeLoja: (valor?.nomeLoja || '').trim(),
          latitude,
          longitude,
        };
        const listaAtual = (state.localizacaoLojas || []).filter((l) => l.codigo !== codigoLimpo);
        return {
          ...state,
          localizacaoLojas: [...listaAtual, novoItem].sort((a, b) => a.codigo.localeCompare(b.codigo, 'pt-BR')),
          ultimoErro: null,
          ultimoAviso: `Localização da loja ${codigoLimpo} cadastrada com sucesso.`,
        };
      }

      // Contatos que recebem a notificação por WhatsApp ao concluir um
      // agrupamento (ver NotifyGroupingModal.jsx). Cada item carrega nome +
      // telefone, e o telefone é normalizado (só dígitos, com "55" na
      // frente) para já sair pronto para montar o link de WhatsApp depois.
      if (entidade === 'contatosNotificacao') {
        const nomeLimpo = (valor?.nome || '').trim();
        const telefoneNormalizado = normalizarTelefoneWhatsapp(valor?.telefone);
        if (!nomeLimpo || !telefoneNormalizado) {
          return { ...state, ultimoErro: 'Informe nome e telefone válidos.' };
        }
        const listaAtual = state.contatosNotificacao || [];
        if (listaAtual.some((c) => c.telefone === telefoneNormalizado)) {
          return { ...state, ultimoErro: 'Já existe um contato cadastrado com este telefone.' };
        }
        const novoContato = { nome: nomeLimpo, telefone: telefoneNormalizado };
        return {
          ...state,
          contatosNotificacao: [...listaAtual, novoContato].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')),
          ultimoErro: null,
          ultimoAviso: `Contato "${nomeLimpo}" cadastrado com sucesso.`,
        };
      }

      const valorLimpo = (valor || '').trim();
      if (!valorLimpo) {
        return { ...state, ultimoErro: 'Informe um valor válido para o cadastro.' };
      }

      const listaAtual = state[entidade] || [];
      if (listaAtual.some((v) => v.toLowerCase() === valorLimpo.toLowerCase())) {
        return { ...state, ultimoErro: 'Este item já está cadastrado.' };
      }

      return {
        ...state,
        [entidade]: [...listaAtual, valorLimpo].sort((a, b) => a.localeCompare(b, 'pt-BR')),
        ultimoErro: null,
        ultimoAviso: `"${valorLimpo}" cadastrado com sucesso.`,
      };
    }

    case 'REMOVER_ITEM': {
      const { entidade, valor } = acao.payload;
      if (!CADASTROS_VALIDOS.includes(entidade)) {
        return { ...state, ultimoErro: 'Tipo de cadastro inválido.' };
      }

      if (entidade === 'placasCadastradas') {
        return {
          ...state,
          placasCadastradas: (state.placasCadastradas || []).filter((p) => p.placa !== valor),
          ultimoErro: null,
          ultimoAviso: `Placa "${valor}" removida do cadastro.`,
        };
      }

      if (entidade === 'localizacaoLojas') {
        return {
          ...state,
          localizacaoLojas: (state.localizacaoLojas || []).filter((l) => l.codigo !== valor),
          ultimoErro: null,
          ultimoAviso: `Localização da loja ${valor} removida do cadastro.`,
        };
      }

      if (entidade === 'contatosNotificacao') {
        return {
          ...state,
          contatosNotificacao: (state.contatosNotificacao || []).filter((c) => c.telefone !== valor),
          ultimoErro: null,
          ultimoAviso: 'Contato removido do cadastro.',
        };
      }

      return {
        ...state,
        [entidade]: (state[entidade] || []).filter((v) => v !== valor),
        ultimoErro: null,
        ultimoAviso: `"${valor}" removido do cadastro.`,
      };
    }

    // Corrige um item já cadastrado sem precisar apagar e recadastrar (o que
    // faria perder o item da lista por um instante e reordenaria a posição
    // dele igual a um cadastro novo). Colaboradores/Motoristas/Placas são só
    // sugestão automática (datalist) nos formulários — nunca uma chave
    // estrangeira —, então renomear aqui não precisa mexer em nenhum
    // protocolo ou loja já registrada com o nome antigo.
    case 'EDITAR_ITEM': {
      const { entidade, valorAntigo, valorNovo } = acao.payload;
      if (!CADASTROS_VALIDOS.includes(entidade)) {
        return { ...state, ultimoErro: 'Tipo de cadastro inválido.' };
      }

      if (entidade === 'placasCadastradas') {
        const placaNovaLimpa = (valorNovo?.placa || '').trim().toUpperCase();
        if (!placaNovaLimpa) {
          return { ...state, ultimoErro: 'Informe uma placa válida.' };
        }
        const listaAtual = state.placasCadastradas || [];
        if (placaNovaLimpa !== valorAntigo && listaAtual.some((p) => p.placa === placaNovaLimpa)) {
          return { ...state, ultimoErro: 'Já existe outra placa cadastrada com este valor.' };
        }
        return {
          ...state,
          placasCadastradas: listaAtual
            .map((p) => (p.placa === valorAntigo ? { placa: placaNovaLimpa, possuiPlataforma: !!valorNovo?.possuiPlataforma } : p))
            .sort((a, b) => a.placa.localeCompare(b.placa, 'pt-BR')),
          ultimoErro: null,
          ultimoAviso: `Placa "${valorAntigo}" atualizada para "${placaNovaLimpa}".`,
        };
      }

      const valorNovoLimpo = (valorNovo || '').trim();
      if (!valorNovoLimpo) {
        return { ...state, ultimoErro: 'Informe um valor válido para o cadastro.' };
      }
      const listaAtual = state[entidade] || [];
      if (
        valorNovoLimpo.toLowerCase() !== (valorAntigo || '').toLowerCase() &&
        listaAtual.some((v) => v.toLowerCase() === valorNovoLimpo.toLowerCase())
      ) {
        return { ...state, ultimoErro: 'Já existe outro item cadastrado com este valor.' };
      }

      return {
        ...state,
        [entidade]: listaAtual
          .map((v) => (v === valorAntigo ? valorNovoLimpo : v))
          .sort((a, b) => a.localeCompare(b, 'pt-BR')),
        ultimoErro: null,
        ultimoAviso: `"${valorAntigo}" atualizado para "${valorNovoLimpo}".`,
      };
    }

    // Reconcilia os cadastros auxiliares salvos (localStorage) com o formato
    // atual do estado. Necessário pelo mesmo motivo do SINCRONIZAR_BOXES:
    // uma sessão salva antes da criação de `motoristasCadastrados`/
    // `placasCadastradas` teria esses campos ausentes (undefined) até essa
    // sincronização rodar — e uma sessão salva antes do campo
    // "possui plataforma" teria `placasCadastradas` como lista de strings
    // simples, que aqui é convertida para o formato de objeto atual.
    case 'SINCRONIZAR_CADASTROS': {
      const placasBrutas = state.placasCadastradas || [];
      const placasNormalizadas = placasBrutas.map((p) =>
        typeof p === 'string' ? { placa: p, possuiPlataforma: false } : p
      );
      return {
        ...state,
        colaboradoresCadastrados: state.colaboradoresCadastrados || [],
        motoristasCadastrados: state.motoristasCadastrados || [],
        placasCadastradas: placasNormalizadas,
        contatosNotificacao: state.contatosNotificacao || [],
        localizacaoLojas: state.localizacaoLojas || [],
        // Valor pago por palete agrupado (ver ValoresConfigCard.jsx, aba
        // Cadastros, e o relatório de Produtividade) — 0,58 é só o padrão
        // pra estados salvos antes desse campo existir; o valor de verdade
        // fica em `state.valorPaletesAgrupamento` dali em diante.
        valorPaletesAgrupamento:
          typeof state.valorPaletesAgrupamento === 'number' ? state.valorPaletesAgrupamento : 0.58,
      };
    }

    // Atualiza o valor pago por palete agrupado — usado no relatório de
    // Produtividade pra calcular a coluna "Valor" de cada colaborador. Fica
    // editável na aba Cadastros (ver ValoresConfigCard.jsx) porque esse
    // valor muda de tempos em tempos (reajuste), sem precisar mexer em
    // código pra isso.
    case 'DEFINIR_VALOR_PALETE_AGRUPAMENTO': {
      const valorNumerico = Number(acao.payload.valor);
      if (!Number.isFinite(valorNumerico) || valorNumerico < 0) {
        return { ...state, ultimoErro: 'Informe um valor válido (maior ou igual a zero) para o palete.' };
      }
      return {
        ...state,
        valorPaletesAgrupamento: valorNumerico,
        ultimoErro: null,
        ultimoAviso: `Valor por palete de agrupamento atualizado para ${valorNumerico.toLocaleString('pt-BR', {
          style: 'currency',
          currency: 'BRL',
        })}.`,
      };
    }

    // Movimentação manual: transfere uma loja (com box já definido) para
    // outro box, liberando as vagas ocupadas no box de origem e realocando a
    // mesma quantidade de paletes no box de destino. Usa a mesma regra de
    // preenchimento que a etapa atual da loja já segue (crescente enquanto
    // ainda não concluiu o agrupamento; decrescente depois de agrupada), para
    // manter o padrão físico consistente independentemente de qual box a
    // loja está ocupando.
    case 'MOVER_BOX': {
      const { lojaId, boxNumeroDestino } = acao.payload;
      const loja = state.lojas.find((l) => l.id === lojaId);

      if (!loja || !STATUS_COM_BOX_OCUPADO.includes(loja.status)) {
        return { ...state, ultimoErro: 'Esta loja não pode ser movida de box no status atual.' };
      }
      if (loja.boxNumero === boxNumeroDestino) {
        return { ...state, ultimoErro: 'A loja já está neste box.' };
      }

      const boxOrigem = state.boxes.find((b) => b.numero === loja.boxNumero);
      const boxDestino = state.boxes.find((b) => b.numero === boxNumeroDestino);
      if (!boxOrigem || !boxDestino) {
        return { ...state, ultimoErro: 'Box de origem ou destino inválido.' };
      }

      const alocador = STATUS_FASE_DECRESCENTE.includes(loja.status)
        ? alocarVagasDecrescente
        : alocarVagasCrescente;
      const resultado = alocador(boxDestino, loja.paletesAgrupados, lojaId);
      if (!resultado.sucesso) {
        return { ...state, ultimoErro: resultado.erro };
      }

      const boxOrigemLiberado = liberarTodasVagas(boxOrigem, lojaId);

      return {
        ...state,
        boxes: state.boxes.map((b) => {
          if (b.numero === boxOrigem.numero) return boxOrigemLiberado;
          if (b.numero === boxDestino.numero) return resultado.box;
          return b;
        }),
        lojas: state.lojas.map((l) =>
          l.id === lojaId
            ? { ...l, boxNumero: boxNumeroDestino, vagasOcupadas: resultado.vagasAlocadas }
            : l
        ),
        ultimoErro: null,
        ultimoAviso: `Loja ${loja.loja} movida do ${getNomeBox(boxOrigem.numero)} para o ${getNomeBox(boxNumeroDestino)} (vagas ${resultado.vagasAlocadas.join(', ')}).`,
      };
    }

    // Reconcilia state.boxes com a lista atual de boxes (CONFIG_BOXES em
    // boxLogic.js). Necessário porque o estado é persistido em localStorage
    // no navegador: se um box for renomeado, tiver a capacidade alterada ou
    // um novo box for adicionado, uma sessão já salva no navegador continua
    // com o formato antigo até essa sincronização rodar (feita uma vez, ao
    // carregar o app — ver AppProvider). Idempotente e silenciosa (não gera
    // aviso), pois roda toda vez que o app abre, mesmo quando nada mudou.
    case 'SINCRONIZAR_BOXES': {
      return { ...state, boxes: sincronizarBoxes(state.boxes) };
    }

    default:
      return state;
  }
}

// Depois de qualquer ação que tenha alterado as vagas de um ou mais boxes
// (uma loja liberou vagas ao sair do box, foi movida, teve o apontamento
// cancelado etc.), reempacota esses boxes específicos com `compactarBox` —
// fecha os vãos que sobram no meio da fila quando uma loja termina e libera
// vagas, deixando as lojas que ficaram exatamente nas mesmas quantidades,
// mas nos números certos (ver comentário de compactarBox em boxLogic.js).
// Só mexe nos boxes que realmente mudaram nesta ação (evita trabalho à toa
// nas dezenas de ações que não tocam vaga nenhuma) e sincroniza de volta
// `vagasOcupadas` de cada loja afetada, já que essa lista é usada ao
// cancelar um protocolo de carregamento (ver reocuparVagas acima).
function compactarBoxesAfetados(state, numerosBoxesAfetados) {
  const lojasPorId = Object.fromEntries(state.lojas.map((l) => [l.id, l]));

  let algumBoxMudou = false;
  const novosBoxes = state.boxes.map((box) => {
    if (!numerosBoxesAfetados.has(box.numero)) return box;
    const compactado = compactarBox(box, lojasPorId);
    if (compactado !== box) algumBoxMudou = true;
    return compactado;
  });
  if (!algumBoxMudou) return state;

  const novasVagasPorLoja = new Map();
  for (const box of novosBoxes) {
    if (!numerosBoxesAfetados.has(box.numero)) continue;
    for (const v of box.vagas) {
      if (v.ocupada && v.lojaId) {
        if (!novasVagasPorLoja.has(v.lojaId)) novasVagasPorLoja.set(v.lojaId, []);
        novasVagasPorLoja.get(v.lojaId).push(v.numero);
      }
    }
  }

  return {
    ...state,
    boxes: novosBoxes,
    lojas: state.lojas.map((l) => {
      const vagas = novasVagasPorLoja.get(l.id);
      return vagas ? { ...l, vagasOcupadas: vagas.sort((a, b) => a - b) } : l;
    }),
  };
}

function aplicarAcao(state, acao) {
  const resultado = aplicarAcaoInterna(state, acao);
  if (resultado.boxes === state.boxes) return resultado;

  const numerosBoxesAfetados = new Set();
  resultado.boxes.forEach((box, i) => {
    if (box !== state.boxes[i]) numerosBoxesAfetados.add(box.numero);
  });
  if (numerosBoxesAfetados.size === 0) return resultado;

  return compactarBoxesAfetados(resultado, numerosBoxesAfetados);
}

export function AppProvider({ children }) {
  const [state, setState, statusSincronizacao] = useSyncedAppState(CHAVE_STORAGE, () => gerarDadosIniciais());

  // Filtro global de Tipo de Carga (Seca/Resfriada), selecionado no
  // cabeçalho e válido em todas as abas (exceto Cadastros, que não lista
  // lojas). Não é uma ação sobre os dados — é só um filtro de visualização —
  // então fica fora do reducer/localStorage, como estado de UI simples.
  // Pedido do usuário: removida a opção "Todos" (misturava as duas cargas
  // nos relatórios) — agora é sempre um dos dois tipos, com "Seca" como
  // padrão ao abrir o app.
  const [filtroTipoCarga, setFiltroTipoCarga] = useState('seca'); // 'seca' | 'resfriada'

  // Modo sequência do relatório Processo do Dia (ver DailyProcessReport.jsx)
  // — mesmo motivo do filtroTipoCarga acima: é estado de UI (se a tela está
  // mostrando o modo de organizar por posição ou a visão padrão), não um
  // dado a sincronizar. Fica aqui no Provider (que não desmonta ao trocar
  // de aba) em vez de um useState dentro do próprio componente — pedido do
  // usuário: o modo ligado estava voltando pra "desligado" toda vez que
  // trocava de aba e voltava, porque o componente era desmontado.
  const [modoSequenciaProcessoDia, setModoSequenciaProcessoDia] = useState(false);

  // Ao montar, garante que os boxes e os cadastros auxiliares salvos
  // (localStorage) estejam alinhados com o formato atual do app.
  useEffect(() => {
    setState((prevState) => aplicarAcao(prevState, { tipo: 'SINCRONIZAR_BOXES' }));
    setState((prevState) => aplicarAcao(prevState, { tipo: 'SINCRONIZAR_CADASTROS' }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dispatch = useCallback(
    (acao) => setState((prevState) => aplicarAcao(prevState, acao)),
    [setState]
  );

  const actions = useMemo(
    () => ({
      importarLojas: (registros) => dispatch({ tipo: 'IMPORTAR_LOJAS', payload: registros }),
      excluirLoja: (lojaId) => dispatch({ tipo: 'EXCLUIR_LOJA', payload: { lojaId } }),
      definirObservacaoLoja: (codigoLoja, texto) =>
        dispatch({ tipo: 'DEFINIR_OBSERVACAO_LOJA', payload: { codigoLoja, texto } }),
      definirSequenciaLojas: (ordem) => dispatch({ tipo: 'DEFINIR_SEQUENCIA_LOJAS', payload: { ordem } }),
      apontarBox: (payload) => dispatch({ tipo: 'APONTAR_BOX', payload }),
      concluirConferencia: (lojaId) => dispatch({ tipo: 'CONCLUIR_CONFERENCIA', payload: { lojaId } }),
      iniciarAgrupamento: (payload) => dispatch({ tipo: 'INICIAR_AGRUPAMENTO', payload }),
      concluirAgrupamento: (payload) => dispatch({ tipo: 'CONCLUIR_AGRUPAMENTO', payload }),
      cancelarAgrupamento: (lojaId) => dispatch({ tipo: 'CANCELAR_AGRUPAMENTO', payload: { lojaId } }),
      moverBox: (payload) => dispatch({ tipo: 'MOVER_BOX', payload }),
      iniciarCarregamento: (lojaId) => dispatch({ tipo: 'INICIAR_CARREGAMENTO', payload: { lojaId } }),
      cancelarInicioCarregamento: (lojaId) => dispatch({ tipo: 'CANCELAR_INICIO_CARREGAMENTO', payload: { lojaId } }),
      finalizarCarregamento: (payload) => dispatch({ tipo: 'FINALIZAR_CARREGAMENTO', payload }),
      finalizarCarregamentoMultiplo: (payload) => dispatch({ tipo: 'FINALIZAR_CARREGAMENTO_MULTIPLO', payload }),
      finalizarCarregamentoAvulso: (payload) => dispatch({ tipo: 'FINALIZAR_CARREGAMENTO_AVULSO', payload }),
      cancelarProtocolo: (protocoloId, boxNumeroDestino) =>
        dispatch({ tipo: 'CANCELAR_PROTOCOLO', payload: { protocoloId, boxNumeroDestino } }),
      registrarChegadaLoja: (protocoloId, dataHora, localizacao) =>
        dispatch({ tipo: 'REGISTRAR_CHEGADA_LOJA', payload: { protocoloId, dataHora, localizacao } }),
      registrarSaidaLoja: (protocoloId, dataHora, localizacao, observacao) =>
        dispatch({ tipo: 'REGISTRAR_SAIDA_LOJA', payload: { protocoloId, dataHora, localizacao, observacao } }),
      desfazerChegadaLoja: (protocoloId) => dispatch({ tipo: 'DESFAZER_CHEGADA_LOJA', payload: { protocoloId } }),
      desfazerSaidaLoja: (protocoloId) => dispatch({ tipo: 'DESFAZER_SAIDA_LOJA', payload: { protocoloId } }),
      registrarEntregaNF: (protocoloId, dataHora) =>
        dispatch({ tipo: 'REGISTRAR_ENTREGA_NF', payload: { protocoloId, dataHora } }),
      desfazerEntregaNF: (protocoloId) => dispatch({ tipo: 'DESFAZER_ENTREGA_NF', payload: { protocoloId } }),
      editarProtocolo: (protocoloId, campos) =>
        dispatch({ tipo: 'EDITAR_PROTOCOLO', payload: { protocoloId, ...campos } }),
      alterarDiaEntregaProtocolo: (protocoloId, dia) =>
        dispatch({ tipo: 'ALTERAR_DIA_ENTREGA_PROTOCOLO', payload: { protocoloId, dia } }),
      encerrarDia: () => dispatch({ tipo: 'ENCERRAR_DIA' }),
      restaurarDadosExemplo: () => dispatch({ tipo: 'RESTAURAR_DADOS_EXEMPLO' }),
      limparTudo: () => dispatch({ tipo: 'LIMPAR_TUDO' }),
      limparMensagens: () => dispatch({ tipo: 'LIMPAR_MENSAGENS' }),
      cadastrarItem: (entidade, valor) => dispatch({ tipo: 'CADASTRAR_ITEM', payload: { entidade, valor } }),
      removerItem: (entidade, valor) => dispatch({ tipo: 'REMOVER_ITEM', payload: { entidade, valor } }),
      editarItem: (entidade, valorAntigo, valorNovo) =>
        dispatch({ tipo: 'EDITAR_ITEM', payload: { entidade, valorAntigo, valorNovo } }),
      definirValorPaleteAgrupamento: (valor) =>
        dispatch({ tipo: 'DEFINIR_VALOR_PALETE_AGRUPAMENTO', payload: { valor } }),
    }),
    [dispatch]
  );

  const value = useMemo(
    () => ({
      state,
      dispatch,
      actions,
      filtroTipoCarga,
      setFiltroTipoCarga,
      modoSequenciaProcessoDia,
      setModoSequenciaProcessoDia,
      // Status real da sincronização com o Supabase (ver
      // useSyncedAppState.js / ConnectionStatus.jsx) — diferente de
      // "online/offline", que só reflete a internet do aparelho, não se a
      // última gravação realmente chegou no servidor.
      statusSincronizacao,
    }),
    [state, dispatch, actions, filtroTipoCarga, modoSequenciaProcessoDia, statusSincronizacao]
  );

  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
}

export function useApp() {
  const context = useContext(AppStateContext);
  if (!context) {
    throw new Error('useApp deve ser usado dentro de um <AppProvider>.');
  }
  return context;
}
