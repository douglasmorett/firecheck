import assert from 'node:assert/strict';
import { inicioDaJanela as j, janelaDiasValida } from '../api/_janela-do-checklist.js';

// 2026-10-26 é segunda-feira.
const sem = (hoje, n, ancora = '2026-10-05') => j({ recurrence: 'weekly', ancoraISO: ancora, janelaDias: n, hojeISO: hoje });
assert.equal(sem('2026-10-26', 5), '2026-10-26'); // dia da abertura
assert.equal(sem('2026-10-30', 5), '2026-10-26'); // sexta, 5º dia
assert.equal(sem('2026-10-31', 5), null); // sábado: fechou
assert.equal(sem('2026-10-26', 1), null); // sem janela
assert.equal(sem('2026-10-26', 5, '2026-11-02'), null); // âncora no futuro
assert.equal(sem('2026-11-02', 7, '2026-11-02'), '2026-11-02');
assert.equal(sem('2026-11-08', 7, '2026-11-02'), '2026-11-02'); // 7º dia
const mes = (hoje, n, ancora = '2026-08-28', r = 'monthly') => j({ recurrence: r, ancoraISO: ancora, janelaDias: n, hojeISO: hoje });
assert.equal(mes('2026-10-28', 10), '2026-10-28');
assert.equal(mes('2026-11-03', 10), '2026-10-28'); // virou o mês dentro da janela
assert.equal(mes('2026-11-07', 10), null); // 10º dia já passou (28/10 + 10)
assert.equal(mes('2026-11-06', 10), '2026-10-28');
assert.equal(mes('2026-02-28', 3, '2026-01-31'), '2026-02-28'); // dia 31 cai no último de fevereiro
assert.equal(mes('2026-11-30', 5, '2026-08-30', 'quarterly'), '2026-11-30'); // ago→nov
assert.equal(mes('2026-10-30', 5, '2026-08-30', 'quarterly'), null); // out não é mês do trimestre
assert.equal(janelaDiasValida('5'), 5);
assert.equal(janelaDiasValida(1), null);
assert.equal(janelaDiasValida(99), 31);
assert.equal(janelaDiasValida(''), null);
console.log('janela do checklist: ok');
