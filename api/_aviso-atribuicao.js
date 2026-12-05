// Aviso no WhatsApp de quem acabou de receber um checklist ou uma lista
// (Nilson, 29/11/2026: "só assim o app faz sentido para mim"). Sai SÓ pelo
// WhatsApp da própria loja e o dono desliga na aba Notificações.

const igual = (v) => String(v ?? '').toLowerCase().trim();

/** `assigned_to` gravado (texto JSON, lista ou um valor só) em lista. Vazio = toda a equipe. */
export function lerAtribuidos(v) {
  let bruto = v;
  if (typeof bruto === 'string') {
    try { bruto = JSON.parse(bruto); } catch { /* um valor só */ }
  }
  const lista = Array.isArray(bruto) ? bruto : bruto ? [bruto] : [];
  return lista.map(igual).filter((s) => s && s !== 'todos' && s !== 'pendente' && s !== 'null');
}

/**
 * Quem passou a ter a tarefa agora: está em `depois`, não estava em `antes`.
 * A pessoa pode estar gravada pelo e-mail, nome ou id. Salvar de novo sem mudar
 * não avisa ninguém; "toda a equipe" também não (não é direcionado a alguém).
 */
export function novosAtribuidos(equipe, antes, depois) {
  const chaves = (p) => [igual(p.email), igual(p.name), igual(p.id)].filter(Boolean);
  const velhos = new Set(lerAtribuidos(antes));
  const novos = new Set(lerAtribuidos(depois));
  return equipe.filter((p) => {
    const dela = chaves(p);
    return dela.some((c) => novos.has(c)) && !dela.some((c) => velhos.has(c));
  });
}

export function textoDaAtribuicao({ nome, titulo, tipo, loja }) {
  const primeiro = String(nome || '').trim().split(/\s+/)[0];
  const oQue = tipo === 'lista'
    ? `A lista *${titulo}* foi direcionada`
    : `O checklist *${titulo}* foi direcionado`;
  return `📋 *Nova tarefa para você*\n\n${primeiro ? `Olá, ${primeiro}! ` : ''}${oQue} para você.\n🏪 ${loja}\n\nAbra o app do FireCheck para ver.`;
}
