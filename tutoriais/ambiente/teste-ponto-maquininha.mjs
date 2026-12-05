// Teste do ponto na maquininha (Cielo, PagBank): código curto que liga o
// aparelho, PIN de 4 números e o comprovante que volta para a bobina. Contra um
// ambiente local descartável (ver ambiente.mjs). Nada aqui encosta em produção.
//
//   npx vite build --outDir tutoriais/.dist --emptyOutDir
//   node tutoriais/ambiente/ambiente.mjs subir 15
//   node tutoriais/ambiente/teste-ponto-maquininha.mjs 15
//
// Cria duas lojas próprias por rodada, direto no banco.
process.env.TZ = 'UTC';
import pg from 'pg';
import bcrypt from 'bcryptjs';

const n = Number(process.argv[2] || 15);
const BASE = `http://127.0.0.1:${3170 + n}`;
const BANCO = `postgres://${['postgres', 'postgres'].join(':')}@127.0.0.1:${5470 + n}/postgres?sslmode=disable`;
const RODADA = Date.now().toString(36);
const LOJA = `Maquininha ${RODADA}`;
const OUTRA = `Outra ${RODADA}`;
const SENHA = 'teste123';

let falhas = 0, total = 0;
function confere(nome, ok, detalhe = '') {
  total += 1;
  if (!ok) falhas += 1;
  console.log(`${ok ? '  ok' : '  FALHOU'}  ${nome}${detalhe ? ` — ${detalhe}` : ''}`);
}
async function api(caminho, { token, metodo = 'GET', corpo, ip = `ip-${RODADA}` } = {}) {
  const r = await fetch(BASE + caminho, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', 'x-real-ip': ip, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const texto = await r.text();
  let dados = null;
  try { dados = JSON.parse(texto); } catch { dados = texto; }
  return { status: r.status, dados };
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
const criar = async (loja, email, nome, role, extra = {}) => {
  const campos = { name: nome, email, password: hash, role, store: loja, store_name: loja, status: 'active', ...extra };
  const chaves = Object.keys(campos);
  const { rows } = await banco.query(
    `INSERT INTO users (${chaves.join(', ')}) VALUES (${chaves.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    Object.values(campos)
  );
  return rows[0].id;
};
const email = (quem) => `${quem}-${RODADA}@teste.local`;
await criar(LOJA, email('dono'), 'Dono Teste', 'admin', {
  plan: 'combo_mensal', ponto_active: true, timezone: 'America/Sao_Paulo',
  empregador_tipo: '1', empregador_doc: '11222333000181', razao_social: 'Sabor Teste LTDA',
});
const idAna = await criar(LOJA, email('ana'), 'Ana Souza', 'funcionario', { cpf: '52998224725' });
const idBia = await criar(LOJA, email('bia'), 'Bia Lima', 'funcionario');
await criar(OUTRA, email('dono2'), 'Dono Outra', 'admin', { plan: 'combo_mensal', ponto_active: true, timezone: 'America/Sao_Paulo' });

const dono = await entrar(email('dono'));
const ana = await entrar(email('ana'));
const dono2 = await entrar(email('dono2'));

console.log('\nCódigo curto e pareamento');
const negado = await api('/api/quiosque/aparelhos/codigo', { token: ana, metodo: 'POST', corpo: { nome: 'X' } });
confere('funcionário não gera código de maquininha', negado.status === 403, `status ${negado.status}`);
const cod = await api('/api/quiosque/aparelhos/codigo', { token: dono, metodo: 'POST', corpo: { nome: 'Maquininha do caixa' } });
confere('dono gera código de 8 números', cod.status === 200 && /^\d{8}$/.test(cod.dados?.codigo || ''), JSON.stringify(cod.dados));
const errado = String((Number(cod.dados.codigo) + 1) % 100000000).padStart(8, '0');
const r1 = await api('/api/quiosque/parear', { metodo: 'POST', corpo: { codigo: errado }, ip: `par-${RODADA}` });
confere('código errado não liga', r1.status === 404, `status ${r1.status}`);
const par = await api('/api/quiosque/parear', { metodo: 'POST', corpo: { codigo: cod.dados.codigo.replace(/(\d{4})/, '$1 ') }, ip: `par-${RODADA}` });
const tokenMaq = par.dados?.token;
confere('código certo devolve o token do aparelho', par.status === 200 && /^fcq_[0-9a-f]{64}$/.test(tokenMaq || ''), `status ${par.status}`);
confere('pareamento diz a loja e o aparelho', par.dados?.loja === LOJA && par.dados?.aparelho === 'Maquininha do caixa', JSON.stringify({ loja: par.dados?.loja, aparelho: par.dados?.aparelho }));
const deNovo = await api('/api/quiosque/parear', { metodo: 'POST', corpo: { codigo: cod.dados.codigo }, ip: `par2-${RODADA}` });
confere('o código vale uma vez só', deNovo.status === 404, `status ${deNovo.status}`);
const vencido = await api('/api/quiosque/aparelhos/codigo', { token: dono, metodo: 'POST', corpo: { nome: 'Velha' } });
await banco.query("UPDATE ponto_codigos_aparelho SET expira_em = NOW() - INTERVAL '1 minute' WHERE store = $1 AND nome = 'Velha'", [LOJA]);
const rv = await api('/api/quiosque/parear', { metodo: 'POST', corpo: { codigo: vencido.dados.codigo }, ip: `par3-${RODADA}` });
confere('código vencido (10 min) não liga', rv.status === 404, `status ${rv.status}`);
const lista = await api('/api/quiosque/aparelhos', { token: dono });
confere('a maquininha aparece nos aparelhos com o tipo', Array.isArray(lista.dados) && lista.dados.some(a => a.nome === 'Maquininha do caixa' && a.tipo === 'maquininha'), JSON.stringify(lista.dados));
const loja = await api('/api/quiosque/loja', { token: tokenMaq });
confere('a maquininha lê o nome da loja', loja.status === 200 && loja.dados?.loja === LOJA, JSON.stringify(loja.dados));

console.log('\nPIN');
const pinNegado = await api('/api/rostos/pin', { token: ana, metodo: 'POST', corpo: { userId: idAna } });
confere('funcionário não gera PIN', pinNegado.status === 403, `status ${pinNegado.status}`);
const pinOutraLoja = await api('/api/rostos/pin', { token: dono2, metodo: 'POST', corpo: { userId: idAna } });
confere('dono de outra loja não gera PIN da minha funcionária', pinOutraLoja.status === 404, `status ${pinOutraLoja.status}`);
const pa = await api('/api/rostos/pin', { token: dono, metodo: 'POST', corpo: { userId: idAna } });
const pinAna = pa.dados?.pin;
confere('dono gera PIN de 4 números', pa.status === 200 && /^\d{4}$/.test(pinAna || ''), JSON.stringify(pa.dados));
const { rows: [gravado] } = await banco.query('SELECT ponto_pin_hash FROM users WHERE id = $1', [idAna]);
confere('o banco guarda só o hash do PIN', /^[0-9a-f]{64}$/.test(gravado.ponto_pin_hash || '') && !gravado.ponto_pin_hash.includes(pinAna));
const equipe = await api('/api/rostos', { token: dono });
const naLista = (id) => equipe.dados?.funcionarios?.find(f => f.user_id === id);
confere('a lista da equipe diz quem tem PIN', naLista(idAna)?.pin === true && naLista(idBia)?.pin === false);
const pb = await api('/api/rostos/pin', { token: dono, metodo: 'POST', corpo: { userId: idBia } });
confere('dois funcionários não ficam com o mesmo PIN', pb.status === 200 && pb.dados.pin !== pinAna);
const modoLoja = await api('/api/rostos/modo', { token: dono, metodo: 'PUT', corpo: { userId: idAna, modo: 'loja' } });
confere('com PIN (sem rosto) dá para deixar "só no ponto da loja"', modoLoja.status === 200, JSON.stringify(modoLoja.dados));

console.log('\nBatida pelo PIN');
const curto = await api('/api/quiosque/bater-pin', { token: tokenMaq, metodo: 'POST', corpo: { pin: '12' } });
confere('PIN incompleto pede os 4 números', curto.status === 400, `status ${curto.status}`);
const semToken = await api('/api/quiosque/bater-pin', { metodo: 'POST', corpo: { pin: pinAna } });
confere('sem o token do aparelho não bate', semToken.status === 401, `status ${semToken.status}`);
const b1 = await api('/api/quiosque/bater-pin', { token: tokenMaq, metodo: 'POST', corpo: { pin: pinAna, deviceInfo: { modelo: 'DX8000' } } });
const c = b1.dados?.comprovante || {};
confere('PIN certo registra a entrada', b1.status === 200 && b1.dados?.tipo === 'entrada' && b1.dados?.nome === 'Ana Souza', JSON.stringify({ status: b1.status, tipo: b1.dados?.tipo, erro: b1.dados?.error }));
confere('comprovante com título, NSR e hash', c.titulo === 'Comprovante de Registro de Ponto do Trabalhador' && /^\d{9}$/.test(c.nsr || '') && /^[0-9a-f]{64}$/.test(c.hash || ''), JSON.stringify(c));
confere('comprovante com empregador e trabalhador', c.empregador?.doc === '11222333000181' && c.empregador?.nome === 'Sabor Teste LTDA' && c.trabalhador?.nome === 'Ana Souza' && c.trabalhador?.cpf === '52998224725');
confere('comprovante diz que foi na maquininha', c.coletor === 'ponto da loja (maquininha)', c.coletor);
const { rows: [marc] } = await banco.query('SELECT origem, quiosque_id, coletor, nsr, fonte, device_info FROM ponto_records WHERE user_id = $1 ORDER BY id DESC LIMIT 1', [idAna]);
confere('marcação original (fonte O, coletor 04) ligada ao aparelho', marc?.origem === 'quiosque' && marc.coletor === '04' && marc.fonte === 'O' && marc.quiosque_id && String(marc.nsr).padStart(9, '0') === c.nsr, JSON.stringify(marc));
const b2 = await api('/api/quiosque/bater-pin', { token: tokenMaq, metodo: 'POST', corpo: { pin: pinAna } });
confere('dois toques seguidos não viram entrada e saída', b2.status === 409, `status ${b2.status}`);
await banco.query("UPDATE ponto_records SET marcado_em = marcado_em - INTERVAL '2 minutes', timestamp = timestamp - INTERVAL '2 minutes' WHERE user_id = $1", [idAna]);
const b3 = await api('/api/quiosque/bater-pin', { token: tokenMaq, metodo: 'POST', corpo: { pin: pinAna } });
confere('a próxima batida é a saída (decidida no servidor)', b3.status === 200 && b3.dados?.tipo === 'saida', JSON.stringify({ status: b3.status, tipo: b3.dados?.tipo, erro: b3.dados?.error }));
confere('NSR sobe a cada marcação', Number(b3.dados?.comprovante?.nsr) === Number(c.nsr) + 1, `${c.nsr} → ${b3.dados?.comprovante?.nsr}`);
const pdf = await api(`/api/ponto/comprovante?formato=json&id=${(await banco.query('SELECT id FROM ponto_records WHERE user_id = $1 ORDER BY id DESC LIMIT 1', [idAna])).rows[0].id}`, { token: ana });
confere('o comprovante do app (PDF/JSON) segue igual ao da bobina', pdf.status === 200 && pdf.dados?.nsr === b3.dados?.comprovante?.nsr && pdf.dados?.hash === b3.dados?.comprovante?.hash, `status ${pdf.status}`);

await api('/api/rostos/modo', { token: dono, metodo: 'PUT', corpo: { userId: idBia, modo: 'conta' } });
const bia = await api('/api/quiosque/bater-pin', { token: tokenMaq, metodo: 'POST', corpo: { pin: pb.dados.pin } });
confere('quem bate "só pela conta" não bate na maquininha', bia.status === 403 && /pela sua conta/.test(bia.dados?.error || ''), JSON.stringify(bia.dados));

console.log('\nOutra loja, PIN apagado e aparelho desligado');
const cod2 = await api('/api/quiosque/aparelhos/codigo', { token: dono2, metodo: 'POST', corpo: { nome: 'Maquininha 2' } });
const par2 = await api('/api/quiosque/parear', { metodo: 'POST', corpo: { codigo: cod2.dados.codigo }, ip: `par4-${RODADA}` });
const outraLoja = await api('/api/quiosque/bater-pin', { token: par2.dados.token, metodo: 'POST', corpo: { pin: pinAna } });
confere('o PIN da Ana não vale na maquininha de outra loja', outraLoja.status === 403, `status ${outraLoja.status}`);
const apaga = await api(`/api/rostos/pin?userId=${idAna}`, { token: dono, metodo: 'DELETE' });
const { rows: [semPin] } = await banco.query('SELECT ponto_pin_hash, ponto_modo FROM users WHERE id = $1', [idAna]);
confere('apagar o PIN tira o hash e o "só no ponto da loja"', apaga.status === 200 && semPin.ponto_pin_hash === null && semPin.ponto_modo === null, JSON.stringify(semPin));
const aparelhos = (await api('/api/quiosque/aparelhos', { token: dono })).dados;
const idMaq = aparelhos.find(a => a.nome === 'Maquininha do caixa').id;
await api(`/api/quiosque/aparelhos?id=${idMaq}`, { token: dono, metodo: 'DELETE' });
const desligada = await api('/api/quiosque/bater-pin', { token: tokenMaq, metodo: 'POST', corpo: { pin: pb.dados.pin } });
confere('maquininha desativada pelo gestor para de bater', desligada.status === 401 && desligada.dados?.quiosqueRevogado === true, `status ${desligada.status}`);

console.log('\nFreio do PIN errado');
const cod3 = await api('/api/quiosque/aparelhos/codigo', { token: dono2, metodo: 'POST', corpo: { nome: 'Maquininha 3' } });
const tokenFreio = (await api('/api/quiosque/parear', { metodo: 'POST', corpo: { codigo: cod3.dados.codigo }, ip: `par5-${RODADA}` })).dados.token;
const tentativas = [];
for (let i = 0; i < 5; i++) {
  tentativas.push((await api('/api/quiosque/bater-pin', { token: tokenFreio, metodo: 'POST', corpo: { pin: String(9000 + i) }, ip: `freio-${RODADA}` })).status);
}
confere('3 PINs errados passam; depois a maquininha espera', tentativas.slice(0, 4).every(s => s === 403) && tentativas[4] === 429, tentativas.join(', '));

await banco.end();
console.log(`\n${total - falhas}/${total} conferências passaram.`);
process.exit(falhas ? 1 : 0);
