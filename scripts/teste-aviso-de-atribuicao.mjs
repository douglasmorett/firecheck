// Roda: node scripts/teste-aviso-de-atribuicao.mjs
import assert from 'node:assert/strict';
import { lerAtribuidos, novosAtribuidos, textoDaAtribuicao } from '../api/_aviso-atribuicao.js';

const equipe = [
  { id: 1, name: 'Ana Souza', email: 'ana@x.com' },
  { id: 2, name: 'Beto', email: 'beto@x.com' },
];
const nomes = (l) => l.map((p) => p.name);

assert.deepEqual(nomes(novosAtribuidos(equipe, null, '["ANA@x.com"]')), ['Ana Souza']);
assert.deepEqual(nomes(novosAtribuidos(equipe, '["ana@x.com"]', ['ana@x.com', 'beto@x.com'])), ['Beto']);
assert.deepEqual(nomes(novosAtribuidos(equipe, '["ana@x.com"]', '["ana@x.com"]')), [], 'salvar de novo não avisa');
assert.deepEqual(nomes(novosAtribuidos(equipe, '["ana souza"]', '["ana@x.com"]')), [], 'a mesma pessoa pelo nome');
assert.deepEqual(nomes(novosAtribuidos(equipe, '["ana@x.com"]', null)), [], 'toda a equipe não avisa');
assert.deepEqual(lerAtribuidos('todos'), []);
assert.deepEqual(lerAtribuidos('beto@x.com'), ['beto@x.com']);
assert.match(textoDaAtribuicao({ nome: 'Ana Souza', titulo: 'Abertura', loja: 'Loja X' }), /Olá, Ana! O checklist \*Abertura\* foi direcionado/);
assert.match(textoDaAtribuicao({ nome: '', titulo: 'Feira', tipo: 'lista', loja: 'Loja X' }), /A lista \*Feira\* foi direcionada/);
console.log('aviso de atribuição: tudo certo');
