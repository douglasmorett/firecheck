// Teste do ponto nas normas (Portaria MTP 671/2021 e CLT), contra um ambiente
// local descartável (ver ambiente.mjs). Nada aqui encosta em produção.
//
//   npx vite build --outDir tutoriais/.dist --emptyOutDir
//   node tutoriais/ambiente/ambiente.mjs subir 15
//   node tutoriais/ambiente/teste-ponto-normas.mjs 15
//
// Cria uma loja própria por rodada (dono + dois funcionários) direto no banco.
process.env.TZ = 'UTC';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import { marcacaoTipo7 } from '../../api/_ponto-legal.js';

const n = Number(process.argv[2] || 15);
const BASE = `http://127.0.0.1:${3170 + n}`;
const BANCO = `postgres://${['postgres', 'postgres'].join(':')}@127.0.0.1:${5470 + n}/postgres?sslmode=disable`;
const RODADA = Date.now().toString(36);
const LOJA = `Ponto ${RODADA}`;
const SENHA = 'teste123';

let falhas = 0, total = 0;
function confere(nome, ok, detalhe = '') {
  total += 1;
  if (!ok) falhas += 1;
  console.log(`${ok ? '  ok' : '  FALHOU'}  ${nome}${detalhe ? ` — ${detalhe}` : ''}`);
}
async function api(caminho, { token, metodo = 'GET', corpo } = {}) {
  const r = await fetch(BASE + caminho, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', 'x-real-ip': `ip-${RODADA}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const texto = await r.text();
  let dados = null;
  try { dados = JSON.parse(texto); } catch { dados = texto; }
  return { status: r.status, dados, cabecalhos: r.headers };
}
async function entrar(email) {
  const r = await api('/api/auth', { metodo: 'POST', corpo: { email, password: SENHA } });
  if (!r.dados?.token) throw new Error(`login de ${email} falhou: ${JSON.stringify(r.dados)}`);
  return r.dados.token;
}

const banco = new pg.Client({ connectionString: BANCO });
await banco.connect();
await api('/api/health').catch(() => null);
const hash = await bcrypt.hash(SENHA, 10);
const criar = async (email, nome, role, extra = {}) => {
  const campos = { name: nome, email, password: hash, role, store: LOJA, store_name: LOJA, status: 'active', ...extra };
  const chaves = Object.keys(campos);
  const { rows } = await banco.query(
    `INSERT INTO users (${chaves.join(', ')}) VALUES (${chaves.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    Object.values(campos)
  );
  return rows[0].id;
};
const emailDono = `dono-${RODADA}@teste.local`, emailAna = `ana-${RODADA}@teste.local`, emailBia = `bia-${RODADA}@teste.local`;
const idDono = await criar(emailDono, 'Dono Teste', 'admin', { plan: 'combo_mensal', ponto_active: true, timezone: 'America/Sao_Paulo' });
const idAna = await criar(emailAna, 'Ana Souza', 'funcionario', { cpf: '52998224725' });
const idBia = await criar(emailBia, 'Bia Lima', 'funcionario');
const tDono = await entrar(emailDono), tAna = await entrar(emailAna), tBia = await entrar(emailBia);
const gps = { latitude: -23.5, longitude: -46.6, accuracy: 10, address: 'Rua Teste', deviceInfo: { userAgent: 'teste' } };
const recuar = (id, seg) => banco.query(`UPDATE ponto_records SET marcado_em = marcado_em - make_interval(secs => $2), timestamp = timestamp - make_interval(secs => $2) WHERE id = $1`, [id, seg]);
const linhaDe = async (id) => (await banco.query('SELECT * FROM ponto_records WHERE id = $1', [id])).rows[0];

console.log('\n1) Marcação original: NSR, hash encadeado, hora do servidor');
let r = await api('/api/ponto', { token: tAna, metodo: 'POST', corpo: { store: LOJA, type: 'saida', ...gps } });
const b1 = r.dados?.record || r.dados;
confere('1ª batida: aceita e vira ENTRADA mesmo com o botão pedindo saída', r.status === 200 && b1?.type === 'entrada', `${r.status} ${JSON.stringify(r.dados).slice(0, 120)}`);
let l1 = await linhaDe(b1.id);
confere('NSR 1, fonte O, coletor 02 (navegador), CPF guardado', Number(l1.nsr) === 1 && l1.fonte === 'O' && l1.coletor === '02' && l1.cpf === '52998224725', `${l1.nsr} ${l1.fonte} ${l1.coletor} ${l1.cpf}`);
confere('linha do AFD tipo 7 com 137 posições e o hash no fim', l1.linha_afd?.length === 137 && l1.linha_afd.endsWith(l1.hash));
r = await api('/api/ponto', { token: tAna, metodo: 'POST', corpo: { store: LOJA, type: 'entrada', ...gps } });
confere('2º toque em menos de 60 s: recusado', r.status === 409, `${r.status}`);
await recuar(b1.id, 3 * 3600);
r = await api('/api/ponto', { token: tAna, metodo: 'POST', corpo: { store: LOJA, type: 'entrada', ...gps } });
const b2 = r.dados?.record || r.dados;
confere('2ª batida vira SAÍDA (a sequência manda, não o botão)', r.status === 200 && b2?.type === 'saida', `${r.status} ${b2?.type}`);
const l2 = await linhaDe(b2.id);
const refeito = marcacaoTipo7({ nsr: 2, marcadoEm: l2.marcado_em, cpf: l2.cpf, gravadoEm: l2.gravado_em, coletor: l2.coletor, hashAnterior: l1.hash, tz: 'America/Sao_Paulo' });
confere('hash da 2ª encadeado no da 1ª (refeito igual)', Number(l2.nsr) === 2 && refeito.hash === l2.hash, `${l2.nsr}`);
r = await api('/api/ponto', { token: tBia, metodo: 'POST', corpo: { store: LOJA, ...gps } });
const lb = await linhaDe((r.dados?.record || r.dados).id);
confere('outra funcionária, mesma loja: NSR 3 (um contador por empregador), CPF vazio aceito', Number(lb.nsr) === 3 && !lb.cpf, `${lb.nsr}`);

console.log('\n2) Tratamento: nada é apagado nem sobrescrito');
r = await api('/api/ponto/record', { token: tDono, metodo: 'PUT', corpo: { id: b2.id, timestamp: '2026-10-28T18:05:00', notes: 'Bateu atrasado, saiu 18:05' } });
const corrigida = r.dados?.record;
confere('corrigir horário: volta a marcação nova (fonte I, aponta para a original)', r.status === 200 && corrigida?.fonte === 'I' && corrigida?.substitui_id === b2.id && corrigida?.motivo === 'Bateu atrasado, saiu 18:05', `${r.status} ${JSON.stringify(r.dados).slice(0, 160)}`);
const orig = await linhaDe(b2.id);
confere('a original continua lá, igual, marcada como desconsiderada', orig.desconsiderada === true && orig.hash === l2.hash && orig.desconsiderada_motivo === 'Bateu atrasado, saiu 18:05' && orig.desconsiderada_por === emailDono);
r = await api(`/api/ponto?store=${encodeURIComponent(LOJA)}&month=${new Date().toISOString().slice(0, 7)}`, { token: tDono });
const lista = Array.isArray(r.dados) ? r.dados : [];
confere('lista da loja: sem a desconsiderada', !lista.some((x) => x.id === b2.id) && lista.some((x) => x.id === corrigida?.id), `${lista.length}`);
r = await api(`/api/ponto?store=${encodeURIComponent(LOJA)}&month=${new Date().toISOString().slice(0, 7)}&todas=1`, { token: tDono });
confere('lista com ?todas=1: a desconsiderada aparece', Array.isArray(r.dados) && r.dados.some((x) => x.id === b2.id));
r = await api(`/api/ponto/record?id=${b1.id}&motivo=${encodeURIComponent('Bateu no lugar da colega')}`, { token: tDono, metodo: 'DELETE' });
const apagada = await linhaDe(b1.id);
confere('excluir = desconsiderar (a linha fica, com o motivo)', r.status === 200 && apagada && apagada.desconsiderada === true && apagada.desconsiderada_motivo === 'Bateu no lugar da colega');
r = await api(`/api/ponto/record?id=${b1.id}`, { token: tDono, metodo: 'DELETE' });
confere('desconsiderar de novo: 409', r.status === 409);
r = await api('/api/ponto/manual', { token: tDono, metodo: 'POST', corpo: { userId: idAna, userName: 'Ana Souza', store: LOJA, type: 'entrada', timestamp: '2026-10-28T08:00:00' } });
confere('inclusão sem motivo: recusada', r.status === 400, `${r.status}`);
r = await api('/api/ponto/manual', { token: tDono, metodo: 'POST', corpo: { userId: idAna, userName: 'Ana Souza', store: LOJA, type: 'entrada', timestamp: '2026-10-28T08:00:00', notes: 'Esqueceu de bater a entrada' } });
confere('inclusão com motivo: fonte I, sem NSR', r.status === 200 && r.dados?.record?.fonte === 'I' && r.dados?.record?.nsr === null, `${r.status}`);
const { rows: trilha } = await banco.query('SELECT acao, por, motivo FROM ponto_tratamentos WHERE store = LOWER(TRIM($1)) ORDER BY id', [LOJA]);
confere('trilha: desconsiderar, corrigir, desconsiderar, incluir', trilha.map((t) => t.acao).join(',') === 'desconsiderar,corrigir,desconsiderar,incluir' && trilha.every((t) => t.por === emailDono), trilha.map((t) => t.acao).join(','));
r = await api('/api/ponto/record', { token: tAna, metodo: 'PUT', corpo: { id: corrigida?.id, timestamp: '2026-10-28T20:00:00', notes: 'x' } });
confere('funcionária não corrige o próprio ponto', r.status === 403, `${r.status}`);

console.log('\n3) Travas');
r = await api(`/api/users/${idAna}`, { token: tAna, metodo: 'PUT', corpo: { schedule_id: null, ponto_tolerancia: 60 } });
confere('funcionária não muda a própria escala/tolerância', r.status === 403, `${r.status} ${JSON.stringify(r.dados).slice(0, 100)}`);
const emailGe = `gestor-${RODADA}@teste.local`;
await criar(emailGe, 'Gestor Sem Ponto', 'gestor', { permissions: JSON.stringify({ perm_ponto: false }) });
const tGe = await entrar(emailGe);
r = await api(`/api/users/${idAna}`, { token: tGe, metodo: 'PUT', corpo: { schedule_id: null, ponto_tolerancia: 60 } });
confere('gestor sem permissão de ponto não muda a escala de ninguém', r.status === 403, `${r.status} ${JSON.stringify(r.dados).slice(0, 100)}`);
r = await api(`/api/users/${idAna}`, { token: tDono, metodo: 'PUT', corpo: { ponto_tolerancia: 10 } });
confere('o dono muda', r.status === 200, `${r.status} ${JSON.stringify(r.dados).slice(0, 100)}`);
r = await api(`/api/ponto/today?userId=${idBia}&store=${encodeURIComponent(LOJA)}`, { token: tAna });
confere('funcionária não lê o ponto (selfie/GPS) da colega', r.status === 403, `${r.status}`);
r = await api(`/api/ponto/today?userId=${idAna}&store=${encodeURIComponent(LOJA)}`, { token: tAna });
confere('lê o próprio, só as válidas', r.status === 200 && Array.isArray(r.dados?.records) && r.dados.records.every((x) => !x.desconsiderada), `${r.status}`);
r = await api('/api/ponto/fechamento', { token: tAna });
confere('fechamento: funcionária barrada', r.status === 403);

console.log('\n4) Fuso da loja');
await banco.query("UPDATE users SET timezone = 'America/Manaus' WHERE id = $1", [idDono]);
await banco.query("UPDATE ponto_records SET marcado_em = marcado_em - INTERVAL '2 minutes' WHERE user_id = $1", [idBia]);
r = await api('/api/ponto', { token: tBia, metodo: 'POST', corpo: { store: LOJA, ...gps } });
const bm = (r.dados?.record || r.dados);
const { rows: [fuso] } = await banco.query(
  "SELECT to_char(timestamp, 'YYYY-MM-DD HH24:MI') AS parede, to_char(marcado_em AT TIME ZONE 'America/Manaus', 'YYYY-MM-DD HH24:MI') AS manaus, linha_afd FROM ponto_records WHERE id = $1", [bm.id]);
confere('loja em Manaus: a hora gravada é a de Manaus, e o AFD diz -0400', fuso.parede === fuso.manaus && fuso.linha_afd.slice(30, 34) === '0400', `${fuso.parede} × ${fuso.manaus} ${fuso.linha_afd.slice(10, 34)}`);
await banco.query("UPDATE users SET timezone = 'America/Sao_Paulo' WHERE id = $1", [idDono]);

await banco.end();
console.log(`\n${falhas === 0 ? 'TUDO CERTO' : `${falhas} FALHA(S)`}: ${total - falhas}/${total}`);
process.exit(falhas === 0 ? 0 : 1);
