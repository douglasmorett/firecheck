// Roda: node scripts/teste-lembrete-do-checklist.mjs
// (o cron de ponta a ponta, com WhatsApp falso: seção 26 de scripts/teste-auditoria-api.mjs)
import assert from 'node:assert/strict';
import { momentoDoLembrete, colaboradoresDoChecklist, textoDoLembrete, pushDoLembrete } from '../api/_lembrete-do-checklist.js';

const m = (hhmm) => { const [h, mi] = hhmm.split(':').map(Number); return h * 60 + mi; };
// Hora limite 14:30; o cron passa às :00 e :30.
assert.equal(momentoDoLembrete(m('13:30'), m('14:30'), 120), null, '1 h antes: nada');
assert.equal(momentoDoLembrete(m('14:00'), m('14:30'), 120), 'antes', '30 min antes');
assert.equal(momentoDoLembrete(m('14:30'), m('14:30'), 120), null, 'na hora exata ainda não é atraso');
assert.equal(momentoDoLembrete(m('15:00'), m('14:30'), 120), 'atraso');
assert.equal(momentoDoLembrete(m('16:30'), m('14:30'), 120), 'atraso', 'fim da janela');
assert.equal(momentoDoLembrete(m('17:00'), m('14:30'), 120), null, 'fora da janela');
// Toda hora limite cai em exatamente uma rodada 'antes'.
for (let prazo = 0; prazo < 24 * 60; prazo++) {
  const rodadas = [];
  for (let t = 0; t < 24 * 60; t += 30) if (momentoDoLembrete(t, prazo, 120) === 'antes') rodadas.push(t);
  assert.ok(rodadas.length === 1 || (prazo < 30 && rodadas.length <= 1), `prazo ${prazo}: ${rodadas.length} rodadas 'antes'`);
}

const equipe = [
  { id: 1, name: 'Yasmim Lourenço', email: 'yas@x.com', role: 'funcionario' },
  { id: 2, name: 'Paulo', email: 'paulo@x.com', role: 'gestor' },
  { id: 3, name: 'Natalia', email: 'Natcosta@x.com', role: 'funcionario' },
  { id: 4, name: 'Saiu', email: 'saiu@x.com', role: 'funcionario', status: 'blocked' },
];
const nomes = (l) => l.map((p) => p.name);
assert.deepEqual(nomes(colaboradoresDoChecklist(equipe, '["yas@x.com","paulo@x.com"]')), ['Yasmim Lourenço'], 'gestor fica de fora');
assert.deepEqual(nomes(colaboradoresDoChecklist(equipe, '["natcosta@x.com"]')), ['Natalia'], 'e-mail sem diferença de maiúsculas');
assert.deepEqual(nomes(colaboradoresDoChecklist(equipe, null)), [], 'toda a equipe: ninguém');
assert.deepEqual(nomes(colaboradoresDoChecklist(equipe, 'todos')), []);
assert.deepEqual(nomes(colaboradoresDoChecklist(equipe, '["saiu@x.com"]')), [], 'bloqueado não recebe');

const antes = textoDoLembrete({ nome: 'Yasmim Lourenço', titulo: 'Caixa (ABERTURA)', hora: '14:30', tarefa: 'Abrir Sistemas', loja: 'Pizzaria 17 MACAE', momento: 'antes' });
assert.match(antes, /^⏰ \*Lembrete de checklist\*\n\nOlá, Yasmim! O checklist \*Caixa \(ABERTURA\)\* vence às \*14:30\* \(tarefa "Abrir Sistemas"\)\./);
assert.match(antes, /🏪 Pizzaria 17 MACAE/);
const atraso = textoDoLembrete({ nome: '', titulo: 'Caixa', hora: '14:30', tarefa: '', loja: 'L', momento: 'atraso' });
assert.match(atraso, /^⚠️ \*Checklist atrasado\*\n\nO checklist \*Caixa\* venceu às \*14:30\* e ainda não foi enviado\./);
assert.deepEqual(pushDoLembrete({ titulo: 'Caixa', hora: '14:30', momento: 'antes' }), { title: '⏰ Checklist vence às 14:30', body: 'Caixa: preencha antes do horário.' });
console.log('lembrete do checklist: tudo certo');
console.log('\n--- antes ---\n' + antes + '\n--- atraso ---\n' + textoDoLembrete({ nome: 'Yasmim Lourenço', titulo: 'Caixa (ABERTURA)', hora: '14:30', tarefa: 'Abrir Sistemas', loja: 'Pizzaria 17 MACAE', momento: 'atraso' }));
