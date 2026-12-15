// Troca de turno não muda o passado. Funções reais da API, pool em memória.
// node scripts/teste-escala-com-data-de-inicio.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync('api/index.js', 'utf8').replace(/\r\n/g, '\n');
const funcao = (nome) => {
  let start = source.indexOf(`async function ${nome}(`);
  if (start < 0) start = source.indexOf(`function ${nome}(`);
  assert.ok(start >= 0, `função real: ${nome}`);
  return source.slice(start, source.indexOf('\n}', start) + 2);
};

const turno = (id, entrada, saida) => ({ id, type: 'fixed', hora_entrada: entrada, hora_saida: saida, saturday_active: false, sunday_active: false, tolerancia: 10 });
const escalas = { 1: turno(1, '08:00', '17:00'), 2: turno(2, '13:00', '22:00') };
const usuario = { store: 'pet', schedule_id: 1 };
let historico = [];
const pool = { query: async (sql, p = []) => {
  if (/CREATE TABLE/.test(sql)) return { rows: [] };
  if (/FROM users WHERE id/.test(sql)) return { rows: [{ ...usuario }] };
  if (/FROM work_schedules WHERE id/.test(sql)) return { rows: escalas[p[0]] ? [{ ...escalas[p[0]] }] : [] };
  if (/FROM schedule_weekdays/.test(sql)) return { rows: [] };
  if (/FROM users WHERE store/.test(sql)) return { rows: [] };
  if (/^SELECT to_char/.test(sql)) return { rows: historico.map(h => ({ ...h })).sort((a, b) => a.valido_ate.localeCompare(b.valido_ate)) };
  if (/^INSERT INTO ponto_escala_historico/.test(sql)) { historico.push({ valido_ate: p[2], escala: JSON.parse(p[3]) }); return { rows: [] }; }
  if (/^DELETE FROM ponto_escala_historico/.test(sql)) { historico = historico.filter(h => !(h.valido_ate > p[1])); return { rows: [] }; }
  if (/^UPDATE ponto_escala_historico/.test(sql)) { historico.forEach(h => { if (h.valido_ate === p[1]) h.valido_ate = p[2]; }); return { rows: [] }; }
  throw new Error('SQL inesperado: ' + sql);
} };

const f = vm.runInNewContext([
  'let historicoDeEscalaPronto = false;',
  funcao('carregarEscalaDoFuncionario'), funcao('garantirHistoricoDeEscala'), funcao('diaDeInicioDaEscala'), funcao('inicioDaJanelaDeTroca'),
  funcao('guardarEscalaAnterior'), funcao('jornadaNoDia'), funcao('jornadaDaEscala'), funcao('mesmaEscala'),
  '({ carregarEscalaDoFuncionario, guardarEscalaAnterior, jornadaNoDia, diaDeInicioDaEscala, mesmaEscala })',
].join('\n'), { Date, JSON, Number, String, Math });

const entradaEm = async (dia) => f.jornadaNoDia(await f.carregarEscalaDoFuncionario(pool, 7), dia).horaEntrada;
const trocar = async (id, inicio) => { await f.guardarEscalaAnterior(pool, 7, 'pet', inicio); usuario.schedule_id = id; };

// Dia 15/12 ela troca para a tarde, valendo a partir de 16/12.
await trocar(2, '2026-12-16');
assert.equal(await entradaEm('2026-12-01'), '08:00', 'dia passado continua com o turno antigo');
assert.equal(await entradaEm('2026-12-15'), '08:00', 'a véspera ainda é do turno antigo');
assert.equal(await entradaEm('2026-12-16'), '13:00', 'do dia 16 em diante, o novo');

// Antes do dia 16 ela muda a data para o dia 14: vale a nova data.
await f.guardarEscalaAnterior(pool, 7, 'pet', '2026-12-14');
assert.equal(historico.length, 1, 'não empilha linhas');
assert.equal(await entradaEm('2026-12-11'), '08:00');
assert.equal(await entradaEm('2026-12-14'), '13:00');

// Edição do horário da própria escala não muda o passado.
await f.guardarEscalaAnterior(pool, 7, 'pet', '2027-01-04');
escalas[2] = turno(2, '14:00', '23:00');
assert.equal(await entradaEm('2026-12-21'), '13:00');
assert.equal(await entradaEm('2027-01-04'), '14:00');
assert.equal(await entradaEm('2026-12-01'), '08:00');

// Quem não tinha escala: a primeira vale para tudo, como sempre.
historico = []; usuario.schedule_id = null;
await trocar(1, '2026-12-16');
assert.equal(historico.length, 0);
assert.equal(await entradaEm('2026-12-01'), '08:00');

// Dany Vet (14/12): trocou 44h→42h com a data de hoje (a tela abre com hoje) e
// salvou de novo só mudando a data para depois de amanhã. Hoje e amanhã: 44h.
const hoje = f.diaDeInicioDaEscala();
const depois = (n) => new Date(Date.parse(hoje) + n * 864e5).toISOString().slice(0, 10);
const saidaEm = async (dia) => f.jornadaNoDia(await f.carregarEscalaDoFuncionario(pool, 7), dia).horaSaida;
historico = []; usuario.schedule_id = 1; escalas[1] = turno(1, '08:00', '17:00');
await f.guardarEscalaAnterior(pool, 7, 'pet', hoje);
escalas[1] = turno(1, '08:00', '16:00');
await f.guardarEscalaAnterior(pool, 7, 'pet', depois(2), true);
assert.equal(historico.length, 1, 'não guarda a escala nova como antiga');
assert.equal(await saidaEm(hoje), '17:00', 'hoje continua 44h');
assert.equal(await saidaEm(depois(1)), '17:00', 'amanhã continua 44h');
assert.equal(await saidaEm(depois(2)), '16:00', 'a partir do dia escolhido, 42h');
// Salvar sem mexer em nada numa escala trocada há tempos não mexe no passado.
historico = [{ valido_ate: '2026-01-10', escala: { schedule: turno(1, '08:00', '17:00'), weekdays: [], ficha: {} } }];
await f.guardarEscalaAnterior(pool, 7, 'pet', depois(3), true);
assert.equal(historico[0].valido_ate, '2026-01-10');
assert.equal(historico.length, 1);

// Dany Vet (15/12): a troca 44h→42h foi gravada ONTEM; hoje ela põe a data de
// depois de amanhã e salva. Antes nada mudava ("tentei salvar mas não registra").
const ontem = depois(-1);
historico = []; usuario.schedule_id = 1; escalas[1] = turno(1, '08:00', '17:00');
await f.guardarEscalaAnterior(pool, 7, 'pet', ontem);
escalas[1] = turno(1, '08:00', '16:00');
assert.equal(await saidaEm(hoje), '16:00', 'antes: 42h desde ontem');
await f.guardarEscalaAnterior(pool, 7, 'pet', depois(1), true);
assert.equal(historico.length, 1, 'continua uma linha só');
assert.equal(historico[0].valido_ate, depois(1), 'a troca de ontem passou para a data nova');
assert.equal(await saidaEm(hoje), '17:00', 'hoje volta a 44h');
assert.equal(await saidaEm(depois(1)), '16:00', 'da data nova em diante, 42h');
// Salvar de novo sem mudar nada (a tela abre com a data salva) não mexe.
await f.guardarEscalaAnterior(pool, 7, 'pet', depois(1), true);
assert.equal(historico[0].valido_ate, depois(1));
// Remarcar para antes da troca anterior não embaralha o histórico.
historico = [
  { valido_ate: depois(-10), escala: { schedule: turno(1, '07:00', '15:00'), weekdays: [], ficha: {} } },
  { valido_ate: ontem, escala: { schedule: turno(1, '08:00', '17:00'), weekdays: [], ficha: {} } },
];
await f.guardarEscalaAnterior(pool, 7, 'pet', depois(-12), true);
assert.deepEqual(historico.map(h => h.valido_ate), [depois(-10), ontem]);

const sal = { type: 'fixed', hora_entrada: '08:00:00', hora_saida: '16:00:00', intervalo_inicio: null, intervalo_fim: null, tolerancia: 10, cycle_work_days: null, cycle_off_days: null, saturday_active: false, sunday_active: false };
const dias = [{ weekday: 1, is_workday: true, hora_entrada: '08:00:00', hora_saida: '16:00:00', intervalo_inicio: null, intervalo_fim: null }];
const tela = { ...sal, hora_entrada: '08:00', hora_saida: '16:00', intervalo_inicio: '', tolerancia: '10', weekdays: [{ weekday: 1, hora_entrada: '08:00', hora_saida: '16:00', intervalo_inicio: '', intervalo_fim: '' }] };
assert.equal(f.mesmaEscala(sal, dias, tela), true, 'só a data mudou');
assert.equal(f.mesmaEscala(sal, dias, { ...tela, hora_saida: '17:00' }), false, 'mudou o horário');
assert.equal(f.mesmaEscala(sal, dias, { ...tela, weekdays: [{ ...tela.weekdays[0], hora_saida: '15:00' }] }), false, 'mudou um dia');

assert.equal(f.diaDeInicioDaEscala('2026-12-16'), '2026-12-16');
assert.match(f.diaDeInicioDaEscala('abc'), /^\d{4}-\d{2}-\d{2}$/);
console.log('escala com data de início: tudo certo');
