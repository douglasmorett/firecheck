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
  funcao('carregarEscalaDoFuncionario'), funcao('garantirHistoricoDeEscala'), funcao('diaDeInicioDaEscala'),
  funcao('guardarEscalaAnterior'), funcao('jornadaNoDia'), funcao('jornadaDaEscala'),
  '({ carregarEscalaDoFuncionario, guardarEscalaAnterior, jornadaNoDia, diaDeInicioDaEscala })',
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

assert.equal(f.diaDeInicioDaEscala('2026-12-16'), '2026-12-16');
assert.match(f.diaDeInicioDaEscala('abc'), /^\d{4}-\d{2}-\d{2}$/);
console.log('escala com data de início: tudo certo');
