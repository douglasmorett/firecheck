// Lembrete ao COLABORADOR do checklist com Hora Limite (Antonio, Pizzaria 17,
// 10/12/2026: o colaborador tem que receber um alarme para não esquecer). Até
// aqui só o dono e os gestores sabiam, e só depois do atraso. Agora quem tem o
// checklist recebe 30 minutos antes da hora limite e de novo quando ela passa.
// Push no app e WhatsApp saído do WhatsApp DA LOJA; o dono desliga na aba
// Notificações.

import { lerAtribuidos } from './_aviso-atribuicao.js';

export const LEMBRETE_ANTES_MIN = 30;

/**
 * Qual lembrete cabe agora: 'antes' (nos 30 minutos antes da hora limite),
 * 'atraso' (passou da hora, dentro da janela do aviso de atraso) ou null. O
 * cron passa a cada 30 minutos, então cada hora limite cai em uma rodada de
 * cada; quem impede a repetição é o registro do envio (avisos_enviados).
 */
export function momentoDoLembrete(minutosAgora, minutosPrazo, janelaDoAtrasoMin) {
  if (minutosAgora >= minutosPrazo - LEMBRETE_ANTES_MIN && minutosAgora < minutosPrazo) return 'antes';
  if (minutosAgora > minutosPrazo && minutosAgora - minutosPrazo <= janelaDoAtrasoMin) return 'atraso';
  return null;
}

/**
 * Os colaboradores (papel funcionário) a quem o checklist foi direcionado,
 * gravados pelo e-mail, nome ou id. Checklist de "toda a equipe" não lembra
 * ninguém aqui: a loja não diz quem está de turno, e mandar para todos seria
 * spam; nesse caso o dono e os gestores seguem recebendo o aviso de atraso.
 * Gestor direcionado também não: ele já recebe o aviso de atraso dos gestores.
 */
export function colaboradoresDoChecklist(equipe, atribuidos) {
  const alvo = new Set(lerAtribuidos(atribuidos));
  if (!alvo.size) return [];
  const igual = (v) => String(v ?? '').toLowerCase().trim();
  return equipe.filter((p) => p.role === 'funcionario' && p.status !== 'blocked'
    && [p.email, p.name, p.id].some((c) => igual(c) && alvo.has(igual(c))));
}

const primeiroNome = (nome) => String(nome || '').trim().split(/\s+/)[0];

export function textoDoLembrete({ nome, titulo, hora, tarefa, loja, momento }) {
  const ola = primeiroNome(nome) ? `Olá, ${primeiroNome(nome)}! ` : '';
  const daTarefa = tarefa ? ` (tarefa "${tarefa}")` : '';
  if (momento === 'atraso') {
    return `⚠️ *Checklist atrasado*\n\n${ola}O checklist *${titulo}* venceu às *${hora}*${daTarefa} e ainda não foi enviado.\n🏪 ${loja}\n\nAbra o app do FireCheck e preencha agora.`;
  }
  return `⏰ *Lembrete de checklist*\n\n${ola}O checklist *${titulo}* vence às *${hora}*${daTarefa}.\n🏪 ${loja}\n\nAbra o app do FireCheck e preencha antes do horário.`;
}

export function pushDoLembrete({ titulo, hora, momento }) {
  return momento === 'atraso'
    ? { title: '⚠️ Checklist atrasado', body: `${titulo} venceu às ${hora}. Preencha agora no FireCheck.` }
    : { title: `⏰ Checklist vence às ${hora}`, body: `${titulo}: preencha antes do horário.` };
}
