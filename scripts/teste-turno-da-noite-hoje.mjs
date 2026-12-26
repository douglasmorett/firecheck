// Turno que vira a meia-noite: o dia de hoje não é falta antes de o turno acabar.
// Função real do banco de horas, pool e relógio de mentira, sem banco.
// node scripts/teste-turno-da-noite-hoje.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { TIPOS_DE_ABONO, minutosAbonadosDoLancamento } from '../api/ponto-abonos.js';
import { apurarDia, feriadosNacionais } from '../api/_ponto-legal.js';

const source = fs.readFileSync('api/index.js', 'utf8');
function funcao(nome) {
  const re = new RegExp(`(?:async )?function ${nome}\\(`);
  const start = source.search(re); assert.ok(start >= 0, `função real encontrada: ${nome}`);
  const end = source.indexOf('\n}', start); assert.ok(end > start);
  return source.slice(start, end + 2);
}
function constante(nome) {
  const start = source.indexOf(`const ${nome} =`); assert.ok(start >= 0);
  const end = source.indexOf('\n};', start); assert.ok(end > start);
  return source.slice(start, end + 3);
}

let agora, jornada, batidas = [];
class Relogio extends Date { constructor(...a) { super(...(a.length ? a : [agora])); } }
const pool = { query: async (sql) => {
  if (/MIN\(timestamp\)/.test(sql)) return { rows: [{ user_id: 7, dia: '2026-12-25' }] };
  if (/FROM users/.test(sql)) return { rows: [{ id: 7, name: 'Teste', role: 'funcionario', nacionais: false }] };
  if (/FROM ponto_records/.test(sql)) return { rows: batidas };
  if (/FROM ponto_abonos/.test(sql)) return { rows: [] };
  throw new Error(`SQL inesperado: ${sql}`);
} };
const calcular = vm.runInNewContext([
  constante('minutosDoRelogio'), constante('somarDias'),
  funcao('minutosEsperadosDaJornada'), funcao('diasEntre'), funcao('calcularBancoDeHoras'),
  'calcularBancoDeHoras',
].join('\n'), {
  Date: Relogio, TIPOS_DE_ABONO, minutosAbonadosDoLancamento, apurarDia, feriadosNacionais,
  garantirAbonosDePonto: async () => {},
  carregarEscalaDoFuncionario: async () => ({ user: {}, schedule: { name: 'Teste', type: 'fixed' } }),
  jornadaNoDia: () => jornada,
});
// Horas "de parede", como o banco guarda.
const marcar = (type, dia, hora) => ({ id: `${dia}-${hora}`, user_id: 7, type, dia, hora, seg: Date.parse(`${dia}T${hora}:00Z`) / 1000 });
async function banco(quando) {
  agora = `${quando}:00-03:00`;
  const r = await calcular(pool, 'Loja', { userId: 7, inicio: '2026-12-25', fim: '2026-12-26', tz: 'America/Sao_Paulo' });
  return r.funcionarios[0];
}

// Caso da Bizzio Pizza (26/12, 10h): trabalhou 25/12, saiu 00:23, hoje ainda não entrou.
jornada = { isWorkday: true, horaEntrada: '16:00', horaSaida: '00:00', intervaloInicio: null, intervaloFim: null };
batidas = [marcar('entrada', '2026-12-25', '16:00'), marcar('saida', '2026-12-26', '00:23')];
let f = await banco('2026-12-26T10:00');
assert.equal(f.dias[1].em_andamento, true, 'hoje está em andamento');
assert.equal(f.dias[1].falta, false, 'hoje não é falta');
assert.equal(f.totais.esperado_min, 480, 'só o dia 25 é esperado');
assert.equal(f.totais.faltas, 0);
assert.equal(f.totais.saldo_min, f.dias[0].saldo_min, 'saldo do período é o do dia 25');

// Turno de ontem ainda correndo (sai às 02:00, agora 00:30).
jornada = { ...jornada, horaEntrada: '18:00', horaSaida: '02:00' };
batidas = [marcar('entrada', '2026-12-25', '18:00')];
f = await banco('2026-12-26T00:30');
assert.equal(f.dias[0].em_andamento, true, 'o turno de ontem não acabou');
assert.equal(f.totais.saldo_min ?? 0, 0);
// Passada a saída, ontem entra na conta.
f = await banco('2026-12-26T02:30');
assert.equal(f.dias[0].em_andamento, false);

// Turno de dia continua igual.
jornada = { ...jornada, horaEntrada: '08:00', horaSaida: '17:00' };
batidas = [];
f = await banco('2026-12-26T10:00');
assert.equal(f.dias[1].em_andamento, true);
assert.equal(f.dias[0].falta, true);
f = await banco('2026-12-26T18:00');
assert.equal(f.dias[1].falta, true, 'depois da saída, hoje sem batida é falta');

// Folga só com a saída do turno da véspera não é "Folga trabalhada".
const tela = fs.readFileSync('src/components/ponto/BancoHorasTab.jsx', 'utf8');
const de = tela.indexOf('function ocorrenciaDoDia');
const ocorrencia = vm.runInNewContext(`${tela.slice(de, tela.indexOf('\n}', de) + 2)}; ocorrenciaDoDia`);
assert.equal(ocorrencia({ folga: true, batidas: [{ type: 'saida' }] }), 'Folga');
assert.equal(ocorrencia({ folga: true, batidas: [{ type: 'entrada' }, { type: 'saida' }] }), 'Folga trabalhada');
assert.equal(ocorrencia({ folga: true, batidas: [] }), 'Folga');

console.log('ok: turno que vira a meia-noite');
