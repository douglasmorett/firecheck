// Roda: PGLITE=<pasta>/node_modules/@electric-sql/pglite/dist/index.js node scripts/teste-multiloja.mjs
// (ou com `npm i --no-save @electric-sql/pglite`). Postgres de verdade em memória,
// nada de banco de produção.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { garantirTabelaMultiloja, lojasDoGrupo, podeTrocar, vincular, desvincular } from '../api/_multiloja.js';

const { PGlite } = await import(process.env.PGLITE ? pathToFileURL(process.env.PGLITE).href : '@electric-sql/pglite');
const db = new PGlite();
await db.query(`CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, store TEXT, store_name TEXT, status TEXT)`);
await db.query(`INSERT INTO users VALUES
  (1, 'dono@a.com', 'admin', 'Sorveteria Centro', 'Sorveteria Centro', 'active'),
  (2, 'dono2@a.com', 'admin', 'Sorveteria Praia', 'Sorveteria Praia', 'active'),
  (3, 'outro@b.com', 'admin', 'Pizzaria 17', 'Pizzaria 17', 'active'),
  (4, 'gerente@a.com', 'gestor', 'Sorveteria Centro', NULL, 'active'),
  (5, 'func@a.com', 'funcionario', 'Sorveteria Centro', NULL, 'active'),
  (6, 'dono3@a.com', 'admin', 'Sorveteria Shopping', NULL, 'active')`);
await garantirTabelaMultiloja(db);
await garantirTabelaMultiloja(db); // idempotente

// Sem vínculo ninguém troca de loja.
assert.deepEqual(await lojasDoGrupo(db, 1), []);
assert.equal(await podeTrocar(db, 1, 2), false, 'sem vínculo não troca');

// Gestor e funcionário não entram em grupo.
assert.ok((await vincular(db, 1, 4)).erro, 'gestor não entra no grupo');
assert.ok((await vincular(db, 5, 1)).erro, 'funcionário não entra no grupo');
assert.ok((await vincular(db, 1, 1)).erro, 'a mesma conta não se junta');

assert.deepEqual(await vincular(db, 1, 2), { ok: true });
assert.deepEqual((await lojasDoGrupo(db, 1)).map((l) => l.id), [1, 2]);
assert.deepEqual((await lojasDoGrupo(db, 2)).map((l) => l.id), [1, 2], 'vale dos dois lados');
assert.equal(await podeTrocar(db, 1, 2), true);
assert.equal(await podeTrocar(db, 2, 1), true, 'e volta');

// O ponto crítico: loja que não está no grupo é recusada, venha de onde vier.
assert.equal(await podeTrocar(db, 1, 3), false, 'loja de outro dono é recusada');
assert.equal(await podeTrocar(db, 3, 1), false, 'outro dono não entra na minha');
assert.equal(await podeTrocar(db, 4, 2), false, 'gestor da loja 1 não pula para a loja 2');
assert.equal(await podeTrocar(db, 5, 2), false, 'funcionário não pula');
assert.equal(await podeTrocar(db, 1, 1), false, 'trocar para a mesma não faz nada');
assert.equal(await podeTrocar(db, 1, '2 OR 1=1'), false, 'id que não é número');
assert.equal(await podeTrocar(db, 1, 999), false, 'id que não existe');

// Contas rebaixadas deixam de valer na hora (o grupo junta com users por role).
await db.query("UPDATE users SET role = 'gestor' WHERE id = 2");
assert.equal(await podeTrocar(db, 1, 2), false, 'conta que deixou de ser dono sai do grupo');
await db.query("UPDATE users SET role = 'admin' WHERE id = 2");

// Terceira loja junta ao mesmo grupo; dois grupos do mesmo dono viram um.
await vincular(db, 6, 3);
assert.equal(await podeTrocar(db, 1, 6), false);
await vincular(db, 2, 6);
assert.deepEqual((await lojasDoGrupo(db, 1)).map((l) => l.id).sort(), [1, 2, 3, 6]);

// Separar: tira só aquela loja.
assert.ok((await desvincular(db, 1, 5)).erro, 'não separa quem não está no grupo');
assert.deepEqual(await desvincular(db, 1, 3), { ok: true });
assert.equal(await podeTrocar(db, 1, 3), false, 'separada, não troca mais');
await desvincular(db, 1, 6);
await desvincular(db, 1, 2);
assert.deepEqual(await lojasDoGrupo(db, 1), [], 'grupo de um só some');
assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM lojas_do_dono')).rows[0].n, 0);

console.log('multiloja: tudo certo');
