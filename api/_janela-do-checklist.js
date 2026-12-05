// ── Janela de preenchimento do checklist (pedido da Pet Nature, 26/10/2026) ──
//
// Semanal e mensal apareciam só no dia exato. A Dany precisa de checklist que
// fique liberado por vários dias (ex.: de segunda a sexta) e só conte como
// pendente depois do fim da janela. `janela_dias` = quantos dias, contando o dia
// em que a repetição cai. Sem ele (nulo ou 1), nada muda: vale só no dia.
//
// "O "_" no nome impede a Vercel de publicá-lo como função à parte.
const UTC = (a, m, d) => Date.UTC(a, m - 1, d);
const DIA = 86400000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);

export function janelaDiasValida(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 1 ? Math.min(n, 31) : null;
}

/**
 * Se HOJE está dentro da janela da última repetição, devolve a data (YYYY-MM-DD)
 * em que ela abriu; senão, null. `ancoraISO` é a data de referência escolhida
 * pelo lojista; a repetição nunca abre antes dela.
 */
export function inicioDaJanela({ recurrence, ancoraISO, janelaDias, hojeISO }) {
  const n = janelaDiasValida(janelaDias);
  if (!n || !/^\d{4}-\d{2}-\d{2}$/.test(ancoraISO || '')) return null;
  const [aA, aM, aD] = ancoraISO.split('-').map(Number);
  const [hA, hM, hD] = hojeISO.split('-').map(Number);
  const hoje = UTC(hA, hM, hD);
  const ancora = UTC(aA, aM, aD);

  let inicio;
  if (recurrence === 'weekly') {
    const atras = (new Date(hoje).getUTCDay() - new Date(ancora).getUTCDay() + 7) % 7;
    inicio = hoje - atras * DIA;
  } else if (['monthly', 'quarterly', 'semiannual'].includes(recurrence)) {
    const aCada = recurrence === 'quarterly' ? 3 : recurrence === 'semiannual' ? 6 : 1;
    // Última abertura: este mês se o dia já chegou, senão o mês anterior. Em mês curto cai no último dia.
    const noMes = (ano, mes) => UTC(ano, mes, Math.min(aD, new Date(Date.UTC(ano, mes, 0)).getUTCDate()));
    inicio = noMes(hA, hM);
    let mesDoInicio = hA * 12 + hM;
    if (inicio > hoje) {
      const m0 = hM - 1 === 0 ? 12 : hM - 1;
      const a0 = hM - 1 === 0 ? hA - 1 : hA;
      inicio = noMes(a0, m0);
      mesDoInicio = a0 * 12 + m0;
    }
    const desde = mesDoInicio - (aA * 12 + aM);
    if (desde < 0 || (aCada > 1 && desde % aCada !== 0)) return null;
  } else {
    return null;
  }
  if (inicio < ancora) return null;
  return Math.round((hoje - inicio) / DIA) < n ? iso(inicio) : null;
}
