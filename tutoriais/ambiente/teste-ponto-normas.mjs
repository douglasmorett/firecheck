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
import { marcacaoTipo7, feriadosNacionais } from '../../api/_ponto-legal.js';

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
// A corrigida foi para 28/10 (data fixa): está na lista de outubro, não na do mês corrente.
const deOutubro = (await api(`/api/ponto?store=${encodeURIComponent(LOJA)}&month=2026-10`, { token: tDono })).dados;
confere('lista da loja: sem a desconsiderada', !lista.some((x) => x.id === b2.id) && Array.isArray(deOutubro) && deOutubro.some((x) => x.id === corrigida?.id), `${lista.length}`);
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

console.log('\n5) Identificação do empregador e do trabalhador');
r = await api('/api/ponto/empresa', { token: tDono, metodo: 'PUT', corpo: { doc: '11.222.333/0001-80', razaoSocial: 'Ponto Teste Ltda' } });
confere('CNPJ inválido: recusado', r.status === 400, `${r.status}`);
r = await api('/api/ponto/empresa', { token: tDono, metodo: 'PUT', corpo: { doc: '11.222.333/0001-81', razaoSocial: 'Ponto Teste Comércio de Alimentos Ltda', local: 'Rua das Flores, 10 - Rio de Janeiro/RJ' } });
confere('empresa gravada', r.status === 200 && r.dados?.empresa?.doc === '11222333000181' && r.dados?.empresa?.completa, `${r.status} ${JSON.stringify(r.dados).slice(0, 120)}`);
r = await api('/api/ponto/empresa', { token: tAna, metodo: 'PUT', corpo: { doc: '11.222.333/0001-81', razaoSocial: 'X' } });
confere('funcionária não altera a empresa', r.status === 403);
r = await api('/api/ponto/identificacao', { token: tDono, metodo: 'PUT', corpo: { userId: idBia, cpf: '111.111.111-11' } });
confere('CPF inválido: recusado', r.status === 400);
r = await api('/api/ponto/identificacao', { token: tDono, metodo: 'PUT', corpo: { userId: idBia, cpf: '529.982.247-25' } });
confere('CPF repetido na loja: recusado', r.status === 409, `${r.status}`);
r = await api('/api/ponto/identificacao', { token: tDono, metodo: 'PUT', corpo: { userId: idBia, cpf: '168.995.350-09', cargo: 'Atendente', dataAdmissao: '2026-03-01' } });
confere('identificação da Bia gravada', r.status === 200, `${r.status} ${JSON.stringify(r.dados).slice(0, 100)}`);
const { rows: evts } = await banco.query('SELECT tipo, nsr, dados FROM ponto_afd_eventos WHERE store = LOWER(TRIM($1)) ORDER BY nsr', [LOJA]);
confere('AFD ganhou o tipo 2 (empresa) e o tipo 5 "I" (Bia) na mesma sequência de NSR', evts.length === 2 && Number(evts[0].tipo) === 2 && Number(evts[1].tipo) === 5 && evts[1].dados.operacao === 'I' && Number(evts[0].nsr) > 3, JSON.stringify(evts.map((e) => [e.tipo, e.nsr])));

console.log('\n6) Comprovante');
r = await api(`/api/ponto/comprovante?id=${b2.id}&formato=json`, { token: tAna });
confere('comprovante da Ana: título, NSR, CNPJ, CPF, hash', r.status === 200 && r.dados?.titulo === 'Comprovante de Registro de Ponto do Trabalhador' && r.dados?.nsr === '000000002' && r.dados?.empregador?.doc === '11222333000181' && r.dados?.trabalhador?.cpf === '52998224725' && r.dados?.hash === l2.hash && r.dados?.desconsiderada === true, `${r.status} ${JSON.stringify(r.dados).slice(0, 160)}`);
r = await api(`/api/ponto/comprovante?id=${b2.id}`, { token: tAna });
confere('comprovante em PDF', r.status === 200 && String(r.cabecalhos.get('content-type')).includes('application/pdf'), `${r.status}`);
r = await api(`/api/ponto/comprovante?id=${b2.id}&formato=json`, { token: tBia });
confere('a colega não abre o comprovante da Ana', r.status === 403, `${r.status}`);
r = await api(`/api/ponto/comprovante?id=${corrigida.id}&formato=json`, { token: tDono });
confere('marcação incluída pelo gestor não tem comprovante', r.status === 404);
r = await api('/api/ponto/comprovantes', { token: tAna });
confere('lista dos comprovantes da Ana (só as originais)', r.status === 200 && r.dados?.comprovantes?.length === 2, `${r.dados?.comprovantes?.length}`);

console.log('\n7) AFD');
const hojeSP = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
const resAfd = await fetch(`${BASE}/api/ponto/afd?inicio=2026-01-01&fim=${hojeSP}`, { headers: { Authorization: `Bearer ${tDono}` } });
const afd = Buffer.from(await resAfd.arrayBuffer()).toString('latin1');
const linhasAfd = afd.split('\r\n').filter(Boolean);
const { crc16Kermit } = await import('../../api/_ponto-legal.js');
const cab = linhasAfd[0];
confere('nome do arquivo no padrão (AFD + INPI + CNPJ + REP_P)', /filename=AFD0{17}11222333000181REP_P\.txt/.test(resAfd.headers.get('content-disposition') || ''), resAfd.headers.get('content-disposition'));
confere('cabeçalho tipo 1: 302 posições, CRC confere, versão 004, CNPJ', cab.length === 302 && cab.slice(9, 10) === '1' && crc16Kermit(cab.slice(0, 298)) === cab.slice(298) && cab.slice(250, 253) === '004' && cab.slice(11, 25) === '11222333000181', `${cab.length}`);
const t7 = linhasAfd.filter((x) => x.slice(9, 10) === '7');
confere('tipo 7: as 4 marcações originais (inclusive a desconsiderada), iguais às gravadas', t7.length === 4 && t7.includes(l1.linha_afd) && t7.includes(l2.linha_afd), `${t7.length}`);
const nsrs = linhasAfd.slice(1, -2).map((x) => Number(x.slice(0, 9)));
confere('em ordem de NSR, sem buraco', nsrs.every((v, i) => i === 0 || v === nsrs[i - 1] + 1), nsrs.join(','));
const t2 = linhasAfd.find((x) => x.slice(9, 10) === '2'), t5 = linhasAfd.find((x) => x.slice(9, 10) === '5');
confere('tipo 2 (331) e tipo 5 (118) com CRC certo', t2?.length === 331 && crc16Kermit(t2.slice(0, 327)) === t2.slice(327) && t5?.length === 118 && crc16Kermit(t5.slice(0, 114)) === t5.slice(114), `${t2?.length} ${t5?.length}`);
const trailer = linhasAfd[linhasAfd.length - 2];
confere('trailer conta 1 tipo 2, 1 tipo 5 e 4 tipo 7; última linha = assinatura em .p7s', trailer === '999999999' + '000000001' + '000000000' + '000000000' + '000000001' + '000000000' + '000000004' + '9' && linhasAfd[linhasAfd.length - 1] === 'ASSINATURA_DIGITAL_EM_ARQUIVO_P7S'.padEnd(100, ' '), trailer);
r = await api('/api/ponto/afd', { token: tAna });
confere('funcionária não gera AFD', r.status === 403);

console.log('\n8) Apuração CLT (semana de 12 a 18/10/2026)');
const { rows: [esc] } = await banco.query(
  `INSERT INTO work_schedules (store, name, type, hora_entrada, hora_saida, intervalo_inicio, intervalo_fim, tolerancia, saturday_active, sunday_active)
   VALUES ($1, 'Comercial', 'fixed', '08:00', '17:00', '12:00', '13:00', 15, FALSE, FALSE) RETURNING id`, [LOJA]);
const idCaio = await criar(`caio-${RODADA}@teste.local`, 'Caio Reis', 'funcionario', { cpf: '39053344705', schedule_id: esc.id });
const marcar = (quando, type) => banco.query(
  `INSERT INTO ponto_records (user_id, user_name, store, type, timestamp, marcado_em, fonte) VALUES ($1, 'Caio Reis', $2, $3, $4::timestamp, ($4::timestamp AT TIME ZONE 'America/Sao_Paulo'), 'O')`,
  [idCaio, LOJA, type, quando]);
const dia = async (d, ...hs) => { for (let i = 0; i < hs.length; i++) await marcar(`${d}T${hs[i]}:00`, i % 2 === 0 ? 'entrada' : 'saida'); };
await dia('2026-10-09', '08:00', '12:00', '13:00', '17:00');
await dia('2026-10-13', '08:03', '12:00', '13:02', '17:04');
await dia('2026-10-14', '08:00', '12:00', '13:00', '20:00');
await dia('2026-10-15', '06:00', '14:00');
await dia('2026-10-18', '10:00', '14:00');
r = await api(`/api/ponto/saldo?userId=${idCaio}&inicio=2026-10-12&fim=2026-10-18`, { token: tDono });
const caio = r.dados?.funcionarios?.[0];
const d = Object.fromEntries((caio?.dias || []).map((x) => [x.data, x]));
confere('12/10 (N. Sra. Aparecida) sem lançar nada: feriado, não falta', d['2026-10-12']?.feriado_nome === 'Nossa Senhora Aparecida' && !d['2026-10-12']?.falta, JSON.stringify(d['2026-10-12'] || {}).slice(0, 120));
confere('13/10: variações de 3, 2 e 4 min (até 5 cada, 9 no dia) = saldo 0', d['2026-10-13']?.saldo_min === 0, `${d['2026-10-13']?.saldo_min}`);
confere('14/10: 3 h extras a 50% e alerta de mais de 2 h', d['2026-10-14']?.extra50_min === 180 && d['2026-10-14']?.acima_do_limite_de_extra === true, `${d['2026-10-14']?.extra50_min}`);
// Um par só (06–14) cobrindo o almoço da escala: o intervalo é pré-assinalado
// (CLT art. 74 §2º, regra que já vale em produção) — sai do trabalhado e não é
// "suprimido". O descanso entre jornadas continua conferido.
confere('15/10: 8 h direto com o almoço da escala presumido (7 h, sem supressão); 10 h de descanso = faltou 1 h', d['2026-10-15']?.intervalo_suprimido_min === 0 && d['2026-10-15']?.trabalhado_min === 420 && d['2026-10-15']?.interjornada_faltou_min === 60, `${d['2026-10-15']?.intervalo_suprimido_min} ${d['2026-10-15']?.trabalhado_min} ${d['2026-10-15']?.interjornada_faltou_min}`);
confere('16/10: falta (e o DSR da semana perdido)', d['2026-10-16']?.falta === true && caio?.totais?.dsr_perdidos === 1, `${caio?.totais?.dsr_perdidos}`);
confere('18/10 (domingo de descanso): 4 h a 100%', d['2026-10-18']?.extra100_min === 240, `${d['2026-10-18']?.extra100_min}`);
confere('totais: 180 a 50%, 240 a 100%', caio?.totais?.extra50_min === 180 && caio?.totais?.extra100_min === 240, JSON.stringify(caio?.totais || {}).slice(0, 200));

console.log('\n9) AEJ');
const resAej = await fetch(`${BASE}/api/ponto/aej?inicio=2026-10-01&fim=${hojeSP}`, { headers: { Authorization: `Bearer ${tDono}` } });
const aej = Buffer.from(await resAej.arrayBuffer()).toString('latin1').split('\r\n').filter(Boolean);
const porTipo = (t) => aej.filter((x) => x.startsWith(`${t}|`));
confere('cabeçalho 01 com CNPJ, razão social e versão 002', aej[0]?.startsWith('01|1|11222333000181|||Ponto Teste Comércio de Alimentos Ltda|2026-10-01|') && aej[0].endsWith('|002'), aej[0]);
confere('02: REP-P (tipo 3)', porTipo('02')[0]?.startsWith('02|1|3|'));
confere('03: um vínculo por funcionário, com CPF', porTipo('03').length >= 3 && porTipo('03').some((x) => x.endsWith('|39053344705|Caio Reis')), porTipo('03').length);
confere('04: horário contratual da escala (480 min, 0800/1200/1300/1700)', porTipo('04').some((x) => x.endsWith('|480|0800|1200|1300|1700')), porTipo('04').join(' / '));
const m05 = porTipo('05');
confere('05: marcação desconsiderada (D) com motivo e incluída (I) com motivo', m05.some((x) => x.split('|')[4] === 'D' && x.endsWith('|Bateu atrasado, saiu 18:05')) && m05.some((x) => x.split('|')[6] === 'I' && x.endsWith('|Esqueceu de bater a entrada')), m05.length);
confere('07: falta (2) e DSR (1) do Caio', porTipo('07').some((x) => x.includes('|2|2026-10-16')) && porTipo('07').some((x) => x.split('|')[2] === '1'), porTipo('07').length);
confere('08: identificação do programa de tratamento', porTipo('08')[0]?.startsWith('08|FireCheck|'));
const t99 = porTipo('99')[0]?.split('|').slice(1).map(Number) || [];
confere('99: contagem de cada tipo bate', ['01', '02', '03', '04', '05', '06', '07', '08'].every((t, i) => t99[i] === porTipo(t).length), porTipo('99')[0]);

console.log('\n10) Espelho (art. 84) e aceite da biometria (LGPD)');
const pdf = async (caminho, token) => {
  const resp = await fetch(BASE + caminho, { headers: { Authorization: `Bearer ${token}` } });
  return { status: resp.status, tipo: resp.headers.get('content-type') || '', tamanho: (await resp.arrayBuffer()).byteLength };
};
let e = await pdf('/api/ponto/espelho', tAna);
confere('funcionária baixa o próprio espelho (PDF)', e.status === 200 && e.tipo.includes('application/pdf') && e.tamanho > 1500, `${e.status} ${e.tamanho}`);
e = await pdf(`/api/ponto/espelho?userId=${idBia}`, tAna);
confere('mas não o da colega', e.status === 403, `${e.status}`);
e = await pdf(`/api/ponto/espelho?userId=${idCaio}&inicio=2026-10-12&fim=2026-10-18`, tDono);
confere('o dono baixa o do Caio, com a semana apurada', e.status === 200 && e.tamanho > 1500, `${e.status} ${e.tamanho}`);
const descritor = JSON.stringify(Array.from({ length: 128 }, (_, i) => Math.sin(i) / 10));
for (const id of [idAna, idBia]) {
  await banco.query(
    `INSERT INTO ponto_rostos (user_id, store, descritor, modelo, consentimento_texto, consentimento_em, cadastrado_por, cadastrado_em)
     VALUES ($1, $2, $3, 'teste', 'Autorizo o uso do meu rosto para registrar o ponto.', NOW(), 'dono', NOW())
     ON CONFLICT (user_id) DO NOTHING`, [id, LOJA, descritor]);
}
r = await api(`/api/ponto/today?userId=${idAna}&store=${encodeURIComponent(LOJA)}`, { token: tAna });
confere('today diz: rosto cadastrado, falta o aceite dela, com o texto', r.dados?.rosto?.cadastrado === true && r.dados?.rosto?.aceito === false && /Autorizo/.test(r.dados?.rosto?.texto || ''), JSON.stringify(r.dados?.rosto));
r = await api('/api/ponto/consentimento-rosto', { token: tAna, metodo: 'POST', corpo: { aceito: true } });
const aceite = (await banco.query('SELECT aceite_funcionario_em FROM ponto_rostos WHERE user_id = $1', [idAna])).rows[0];
confere('Ana aceita: gravado', r.status === 200 && !!aceite?.aceite_funcionario_em);
r = await api('/api/ponto/consentimento-rosto', { token: tBia, metodo: 'POST', corpo: { aceito: false } });
const semRosto = (await banco.query('SELECT 1 FROM ponto_rostos WHERE user_id = $1', [idBia])).rows.length === 0;
const modoBia = (await banco.query('SELECT ponto_modo FROM users WHERE id = $1', [idBia])).rows[0]?.ponto_modo;
confere('Bia recusa: rosto apagado e ela passa a bater pela conta', r.status === 200 && semRosto && modoBia === 'conta', `${modoBia}`);

console.log('\n11) Prazo do banco de horas e link de download do app');
r = await api('/api/ponto/empresa', { token: tDono, metodo: 'PUT', corpo: { doc: '11.222.333/0001-81', razaoSocial: 'Ponto Teste Comércio de Alimentos Ltda', local: 'Rua das Flores, 10', regime: 'banco', bancoMeses: 6 } });
confere('prazo do banco salvo (6 meses)', r.status === 200 && r.dados?.empresa?.bancoMeses === 6, JSON.stringify(r.dados?.empresa || {}).slice(0, 80));
const idDavi = await criar(`davi-${RODADA}@teste.local`, 'Davi Rocha', 'funcionario', { cpf: '71428793860', schedule_id: esc.id });
const marcarDavi = (quando, type) => banco.query(
  `INSERT INTO ponto_records (user_id, user_name, store, type, timestamp, marcado_em, fonte) VALUES ($1, 'Davi Rocha', $2, $3, $4::timestamp, ($4::timestamp AT TIME ZONE 'America/Sao_Paulo'), 'O')`,
  [idDavi, LOJA, type, quando]);
// O crédito fica 7 meses atrás (dentro da janela que a apuração olha, prazo + 1
// mês), num dia útil sem feriado: antes era 02/03 fixo e saiu da janela em dezembro.
const somarMesesTeste = (iso, meses) => { const [a, m, dd] = iso.split('-').map(Number); return new Date(Date.UTC(a, m - 1 + meses, dd)).toISOString().slice(0, 10); };
let diaDavi = somarMesesTeste(`${hojeSP.slice(0, 7)}-08`, -7);
const feriadosTeste = new Set([...feriadosNacionais(Number(diaDavi.slice(0, 4)))].map((f) => f.data));
while ([0, 6].includes(new Date(`${diaDavi}T12:00:00Z`).getUTCDay()) || feriadosTeste.has(diaDavi)) diaDavi = new Date(Date.parse(`${diaDavi}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
const venceDavi = somarMesesTeste(diaDavi, 6);
for (const [h, t] of [['08:00', 'entrada'], ['12:00', 'saida'], ['13:00', 'entrada'], ['19:00', 'saida']]) await marcarDavi(`${diaDavi}T${h}:00`, t);
// Afastado (atestado) do dia seguinte até hoje: nenhuma falta come o crédito.
await banco.query(`INSERT INTO ponto_abonos (store, user_id, user_name, tipo, data, data_fim, observacao, criado_por) VALUES ($1, $2, 'Davi Rocha', 'atestado', ($3::date + 1), $4, 'teste', 'teste')`, [LOJA, idDavi, diaDavi, hojeSP]);
r = await api(`/api/ponto/banco-prazo?userId=${idDavi}`, { token: tDono });
const pzDavi = r.dados?.funcionarios?.find((x) => x.user_id === idDavi);
confere(`2 h no banco em ${diaDavi} não compensadas: venceram em ${venceDavi} (pagar como extra)`, r.status === 200 && pzDavi?.vencidas_min === 120 && pzDavi?.vencidas?.[0]?.venceu_em === venceDavi && pzDavi?.saldo_min === 0, JSON.stringify(pzDavi || r.dados).slice(0, 200));
r = await api('/api/ponto/banco-prazo', { token: tAna });
confere('funcionária vê só o próprio prazo', r.status === 200 && (r.dados?.funcionarios || []).every((x) => x.user_id === idAna), `${r.status}`);
r = await api('/api/ponto/link-de-download', { token: tAna, metodo: 'POST', corpo: { caminho: `/api/ponto/comprovante?id=${b2.id}` } });
const dl = r.dados?.token;
confere('o app pede o link assinado', r.status === 200 && !!dl, `${r.status}`);
let viaLink = await fetch(`${BASE}/api/ponto/comprovante?id=${b2.id}&dl=${encodeURIComponent(dl)}`);
confere('o link abre o PDF sem cabeçalho de login', viaLink.status === 200 && String(viaLink.headers.get('content-type')).includes('application/pdf'), `${viaLink.status}`);
viaLink = await fetch(`${BASE}/api/ponto/comprovante?id=${lb.id}&dl=${encodeURIComponent(dl)}`);
confere('o mesmo link não abre outro arquivo', viaLink.status === 401, `${viaLink.status}`);
r = await api('/api/ponto/link-de-download', { token: tAna, metodo: 'POST', corpo: { caminho: '/api/ponto?store=x' } });
confere('link só para comprovante, espelho, AFD e AEJ', r.status === 400, `${r.status}`);

await banco.end();
console.log(`\n${falhas === 0 ? 'TUDO CERTO' : `${falhas} FALHA(S)`}: ${total - falhas}/${total}`);
process.exit(falhas === 0 ? 0 : 1);
