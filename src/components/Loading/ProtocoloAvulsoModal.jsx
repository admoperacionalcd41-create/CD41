import React, { useState } from 'react';
import { X, Route } from 'lucide-react';
import { useApp } from '../../context/AppContext.jsx';
import SeletorCadastro from '../Shared/SeletorCadastro.jsx';

// Protocolo SEM LOJA (pedido do usuário): às vezes o veículo e o motorista
// são carregados para outras demandas que não são entrega de loja, mas o CD
// precisa do registro — e o motorista precisa registrar a chegada e a saída
// do lugar (aba Motoristas), como numa loja. Aqui só há o essencial: placa,
// motorista, destino (lugar) e motivo; lacres e paletes são opcionais. Ver
// FINALIZAR_CARREGAMENTO_AVULSO em AppContext.jsx.
export default function ProtocoloAvulsoModal({ aoFechar }) {
  const { state, actions } = useApp();
  const [placa, setPlaca] = useState('');
  const [motorista, setMotorista] = useState('');
  const [destino, setDestino] = useState('');
  const [motivo, setMotivo] = useState('');
  const [lacres, setLacres] = useState(['', '', '']);
  const [paletes, setPaletes] = useState('');

  // Mesmo critério do protocolo de loja: só placas/motoristas que não estão
  // em outra viagem em andamento (protocolo sem saída registrada).
  const emViagem = (state.protocolos || []).filter((p) => !p.saidaLoja);
  const placasEmUso = new Set(emViagem.map((p) => p.placa));
  const motoristasEmUso = new Set(emViagem.map((p) => p.motorista));
  const placasDisponiveis = (state.placasCadastradas || []).filter((p) => !placasEmUso.has(p.placa));
  const motoristasDisponiveis = (state.motoristasCadastrados || []).filter((m) => !motoristasEmUso.has(m));

  const valido = Boolean(placa && motorista && destino.trim());

  function registrar(evento) {
    evento.preventDefault();
    if (!valido) return;
    actions.finalizarCarregamentoAvulso({
      placa,
      motorista,
      destino,
      motivo,
      lacres,
      paletesEnviados: Number(paletes) || 0,
    });
    aoFechar();
  }

  const classeInput =
    'w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 focus:border-totvs-500 dark:focus:border-whatsapp-500 focus:outline-none focus:ring-1 focus:ring-totvs-500 dark:focus:ring-whatsapp-500 dark:border-slate-600 dark:bg-slate-900 dark:text-slate-100';
  const classeRotulo = 'mb-1 block text-xs font-medium text-slate-500 dark:text-slate-400';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-label="Protocolo sem loja"
      data-testid="protocolo-avulso-modal"
    >
      <form
        onSubmit={registrar}
        className="max-h-[92vh] w-full max-w-md space-y-4 overflow-y-auto rounded-lg bg-white p-5 shadow-2xl dark:bg-slate-800"
      >
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-bold text-slate-800 dark:text-slate-100">
            <Route size={15} /> Protocolo sem loja
          </h3>
          <button type="button" onClick={aoFechar} aria-label="Fechar" className="text-slate-400 hover:text-slate-600 dark:text-slate-500 dark:hover:text-slate-300">
            <X size={18} />
          </button>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Para carregar o veículo e o motorista em outras demandas, sem associar uma loja. O motorista registra a
          chegada e a saída do lugar na aba Motoristas.
        </p>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={classeRotulo}>Placa do veículo</label>
            <SeletorCadastro
              opcoes={placasDisponiveis.map((p) => ({ valor: p.placa, rotulo: p.placa, extra: p.possuiPlataforma ? 'c/ plataforma' : null }))}
              valor={placa}
              onSelecionar={setPlaca}
              placeholder="Selecione a placa"
              mensagemVazia="Nenhuma placa disponível — todas em viagem ou nada cadastrado."
            />
          </div>
          <div>
            <label className={classeRotulo}>Motorista</label>
            <SeletorCadastro
              opcoes={motoristasDisponiveis}
              valor={motorista}
              onSelecionar={setMotorista}
              placeholder="Selecione o motorista"
              mensagemVazia="Nenhum motorista disponível — todos em viagem ou nada cadastrado."
            />
          </div>
        </div>

        <div>
          <label className={classeRotulo}>Destino (lugar onde o motorista registra chegada e saída)</label>
          <input
            value={destino}
            onChange={(e) => setDestino(e.target.value)}
            placeholder="Ex.: Fornecedor X, Matriz, Oficina"
            aria-label="Destino"
            maxLength={80}
            className={classeInput}
          />
        </div>

        <div>
          <label className={classeRotulo}>Motivo / demanda (opcional)</label>
          <input
            value={motivo}
            onChange={(e) => setMotivo(e.target.value)}
            placeholder="Ex.: buscar paletes vazios"
            aria-label="Motivo"
            maxLength={120}
            className={classeInput}
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className={classeRotulo}>Paletes (opcional)</label>
            <input
              value={paletes}
              onChange={(e) => setPaletes(e.target.value.replace(/\D/g, ''))}
              inputMode="numeric"
              aria-label="Paletes"
              className={classeInput}
            />
          </div>
        </div>

        <div>
          <label className={classeRotulo}>Lacres (até 3) — todos opcionais</label>
          <div className="grid grid-cols-3 gap-2">
            {[0, 1, 2].map((i) => (
              <input
                key={i}
                value={lacres[i]}
                onChange={(e) => setLacres((prev) => prev.map((l, k) => (k === i ? e.target.value : l)))}
                placeholder={`Lacre ${i + 1}`}
                aria-label={`Lacre ${i + 1}`}
                inputMode="numeric"
                pattern="[0-9]*"
                className={classeInput}
              />
            ))}
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={aoFechar}
            className="rounded-md border border-slate-200 px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={!valido}
            className="rounded-md bg-totvs-600 px-4 py-2 text-sm font-semibold text-white hover:bg-totvs-700 disabled:opacity-40 dark:bg-whatsapp-600 dark:hover:bg-whatsapp-700"
          >
            Registrar protocolo
          </button>
        </div>
      </form>
    </div>
  );
}
