// ── Várias lojas, um dono (Douglas, 09/12/2026) ─────────────────────────────
//
// Cada loja do FireCheck continua sendo uma conta de dono (role 'admin') com a
// sua `store`: estoque, equipe, checklists e plano ficam separados como sempre.
// O que muda é que o dono de duas sorveterias troca de uma para a outra no
// topo do painel, sem sair e digitar outro e-mail ("como no Itaú").
//
// Contas do mesmo dono ficam no mesmo `grupo`. Trocar de loja = sair com o
// token da OUTRA conta de dono, então todo o isolamento por loja que a API já
// faz (a loja sai do cadastro pelo id do token) continua valendo sem mudança.
//
// Regras, conferidas SEMPRE no servidor:
//  - só conta de dono (role 'admin') entra num grupo; gestor e funcionário não;
//  - cada loja é uma assinatura separada (Douglas, 09/12): o grupo só junta
//    contas que já existem, cada uma com o seu plano e o seu limite de
//    funcionários. Quem junta é o master, no painel (Gestão de Clientes);
//    o dono não cria loja nem junta conta sozinho;
//  - troca só para conta do MESMO grupo; qualquer outro id é recusado.
//
// O "_" no nome impede a Vercel de publicar este arquivo como função.

export async function garantirTabelaMultiloja(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS lojas_do_dono (
      conta_id INTEGER PRIMARY KEY,
      grupo INTEGER NOT NULL,
      vinculado_em TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query('CREATE INDEX IF NOT EXISTS idx_lojas_do_dono_grupo ON lojas_do_dono (grupo)');
}

/** Contas de dono do grupo de `contaId` (inclusive ela). Vazio se ela não tem grupo. */
export async function lojasDoGrupo(db, contaId) {
  const { rows } = await db.query(
    `SELECT u.id, u.store, COALESCE(NULLIF(TRIM(u.store_name), ''), u.store) AS nome, u.email, u.status
       FROM lojas_do_dono meu
       JOIN lojas_do_dono g ON g.grupo = meu.grupo
       JOIN users u ON u.id = g.conta_id AND u.role = 'admin'
      WHERE meu.conta_id = $1
      ORDER BY LOWER(COALESCE(NULLIF(TRIM(u.store_name), ''), u.store))`,
    [contaId]
  );
  // Sozinho no grupo (a outra ponta foi apagada) é o mesmo que não ter grupo.
  return rows.length > 1 ? rows : [];
}

/** true só se as duas contas são de dono e estão no mesmo grupo. */
export async function podeTrocar(db, contaId, alvoId) {
  const de = Number(contaId);
  const para = Number(alvoId);
  if (!Number.isInteger(de) || !Number.isInteger(para) || de === para) return false;
  const lojas = await lojasDoGrupo(db, de);
  return lojas.some((l) => l.id === de) && lojas.some((l) => l.id === para);
}

/**
 * Junta as duas contas no mesmo grupo. Só o master chama (a rota confere).
 * Se cada uma já tinha grupo, os dois grupos viram um (é o mesmo dono).
 * Devolve { ok } ou { erro }.
 */
export async function vincular(db, contaId, alvoId) {
  const { rows } = await db.query(
    'SELECT id, role, store FROM users WHERE id = ANY($1::int[])',
    [[Number(contaId), Number(alvoId)]]
  );
  const conta = rows.find((r) => r.id === Number(contaId));
  const alvo = rows.find((r) => r.id === Number(alvoId));
  if (!conta || conta.role !== 'admin' || !alvo || alvo.role !== 'admin') return { erro: 'As duas contas precisam ser de dono de loja.' };
  if (conta.id === alvo.id || String(conta.store || '').trim().toLowerCase() === String(alvo.store || '').trim().toLowerCase()) {
    return { erro: 'As duas contas são da mesma loja.' };
  }
  const { rows: grupos } = await db.query(
    'SELECT conta_id, grupo FROM lojas_do_dono WHERE conta_id = ANY($1::int[])',
    [[conta.id, alvo.id]]
  );
  const grupoDaConta = grupos.find((g) => g.conta_id === conta.id)?.grupo;
  const grupoDoAlvo = grupos.find((g) => g.conta_id === alvo.id)?.grupo;
  const grupo = grupoDaConta ?? grupoDoAlvo ?? conta.id;
  if (grupoDoAlvo != null && grupoDoAlvo !== grupo) {
    await db.query('UPDATE lojas_do_dono SET grupo = $1 WHERE grupo = $2', [grupo, grupoDoAlvo]);
  }
  for (const id of [conta.id, alvo.id]) {
    await db.query(
      `INSERT INTO lojas_do_dono (conta_id, grupo) VALUES ($1, $2)
       ON CONFLICT (conta_id) DO UPDATE SET grupo = EXCLUDED.grupo`,
      [id, grupo]
    );
  }
  return { ok: true };
}

/** Tira `alvoId` do grupo de `contaId` (pode ser a própria). */
export async function desvincular(db, contaId, alvoId) {
  const { rows } = await db.query(
    `SELECT alvo.grupo FROM lojas_do_dono meu
       JOIN lojas_do_dono alvo ON alvo.grupo = meu.grupo AND alvo.conta_id = $2
      WHERE meu.conta_id = $1`,
    [Number(contaId), Number(alvoId)]
  );
  if (rows.length === 0) return { erro: 'Essa loja não está junto com a sua.' };
  await db.query('DELETE FROM lojas_do_dono WHERE conta_id = $1', [Number(alvoId)]);
  // Grupo de um só não serve para nada.
  await db.query(
    'DELETE FROM lojas_do_dono WHERE grupo = $1 AND (SELECT COUNT(*) FROM lojas_do_dono WHERE grupo = $1) < 2',
    [rows[0].grupo]
  );
  return { ok: true };
}
