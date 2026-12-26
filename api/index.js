import pkg from 'pg';
import { lerAtribuidos, novosAtribuidos, textoDaAtribuicao } from './_aviso-atribuicao.js';
import { momentoDoLembrete, colaboradoresDoChecklist, textoDoLembrete, pushDoLembrete } from './_lembrete-do-checklist.js';
const { Pool } = pkg;
import { GoogleGenerativeAI } from "@google/generative-ai";
import admin, { uploadImage } from './firebase-admin.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { inicioDaJanela, janelaDiasValida } from './_janela-do-checklist.js';
import { PRODUTOS, normalizarCodigo, garantirTabelasDeCodigos, gerarLote } from './_codigos-ativacao.js';
import { garantirTabelaMultiloja, lojasDoGrupo, podeTrocar, vincular, desvincular } from './_multiloja.js';
import { marcacaoTipo7, coletorDaBatida, digitos, apurarDia, feriadosNacionais, montarAfd, montarAej, nomeDoAfd, cpfValido, cnpjValido, dh as dhDoLeiaute, dia as diaNoFuso, prazoDoBanco } from './_ponto-legal.js';
import { TIPOS_DE_ABONO, tipoParaNovoAbono, minutosAbonadosDoLancamento } from './ponto-abonos.js';

// ── Segurança: Connection string via env var (NUNCA hardcoded) ──
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  // Numa função serverless cada invocação é isolada e uma conexão basta. Num
  // container de longa duração, max:1 serializaria todas as requisições atrás
  // de uma única conexão.
  max: process.env.VERCEL ? 1 : 10,
  // O compute da Neon suspende quando fica ocioso. Sem estes limites, uma
  // conexão que ficou para trás pendura a requisição indefinidamente em vez de
  // falhar e ser recriada — a tela fica carregando para sempre.
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
});

// Sem este ouvinte, um erro numa conexão ociosa derruba o processo inteiro,
// porque 'error' sem tratamento é exceção não capturada no Node.
pool.on('error', (err) => {
  console.error('[pg] erro em conexão ociosa:', err.message);
});

// ── O DIA DO FIRECHECK É O DIA DE SÃO PAULO ─────────────────────────────────
//
// O banco grava created_at em UTC (now() da Neon; a Vercel roda em UTC). "Hoje"
// calculado com toISOString() também é UTC — e aí o dia do sistema virava às
// 21:00 de Brasília: um FECHAMENTO feito às 22h de ontem continuava "Concluído
// hoje" até as 21h do dia seguinte, e o guarda de duplicata respondia "já foi
// realizado hoje" para o fechamento de HOJE (visto na loja Osaka em 04/09/2026,
// meio-dia, com o card de ontem ainda finalizado).
//
// O Brasil não tem horário de verão desde 2019: o offset é fixo -03:00, então
// 00:00 em São Paulo é 03:00 no relógio UTC do banco.
const diaDeSaoPaulo = (d = new Date()) =>
  d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
/** Começo do dia de SP expresso no relógio UTC do banco: 'YYYY-MM-DD 03:00:00'. */
const inicioDoDiaSPemUTC = () => diaDeSaoPaulo() + ' 03:00:00';
/** Fim do dia de SP no relógio UTC: 02:59:59 do dia UTC seguinte. */
const fimDoDiaSPemUTC = () => {
  const d = new Date(diaDeSaoPaulo() + 'T00:00:00-03:00');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10) + ' 02:59:59';
};
/** Filtro vindo do painel ('YYYY-MM-DD' no fuso do lojista) → corte UTC. */
const inicioDoDiaEmUTC = (dia) => dia + ' 03:00:00';
const fimDoDiaEmUTC = (dia) => {
  const d = new Date(dia + 'T00:00:00-03:00');
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10) + ' 02:59:59';
};

// ── JWT Secret ──
//
// Sem JWT_SECRET no ambiente, cada instância serverless sorteia o seu. Isso não
// deixa ninguém forjar token, mas quebra o login de um jeito difícil de
// diagnosticar: o token emitido por uma instância é recusado pela seguinte, e o
// usuário é deslogado ao acaso. Em produção isso é erro de configuração, não
// padrão aceitável — falha na subida, onde se vê.
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET é obrigatório em produção. Defina a variável de ambiente.');
}
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(64).toString('hex');
const JWT_EXPIRY = '7d'; // Token válido por 7 dias

// ── Chatbot do WhatsApp: desligado por padrão ────────────────────────────────
//
// O número do FireCheck é número de aviso: dispara checklist reprovado,
// ocorrência, descarte e alerta de ponto. Quem recebe esses avisos é lojista, e
// lojista responde — "ok", "já vi", um áudio. Com o Bill ligado, cada uma dessas
// respostas virava conversa de robô no número da empresa.
//
// Por isso a porta nasce fechada: só existe chatbot no WhatsApp com
// WHATSAPP_CHATBOT=on no ambiente. Sem isso o webhook é registrado desligado na
// Evolution, e o que porventura chegue nele é descartado sem resposta.
//
// Isto não desliga o Bill IA de dentro do painel (criar checklist, lista de
// compras): aquele é outro caminho e continua igual.
const chatbotWhatsAppLigado = ['on', 'true', '1', 'sim'].includes(
  String(process.env.WHATSAPP_CHATBOT || '').trim().toLowerCase()
);

// ── Freio de força bruta no login ────────────────────────────────────────────
//
// Um robô testando senhas comuns contra uma lista de e-mails faz milhares de
// tentativas por minuto. O freio anterior era um teto fixo de 10 falhas por
// minuto, numa chave que combinava IP e e-mail — e tinha dois furos:
//
//  1. o IP vem de x-forwarded-for, que é escrito por quem chama. Trocando o
//     cabeçalho a cada tentativa, cada uma caía num balde novo e o teto nunca
//     era alcançado. Um limite construído sobre isso não limita nada.
//
//  2. o teto era fixo: passado o minuto, mais dez tentativas, e assim para
//     sempre. Sem crescer, o freio só desacelera o robô.
//
// Agora são dois contadores. O principal é a CONTA: o atacante varia o IP à
// vontade, mas não pode variar o e-mail que quer invadir, então toda tentativa
// contra aquela conta cai no mesmo lugar. O segundo é a origem, com teto bem
// mais folgado — uma loja inteira atrás da mesma conexão divide um IP, e
// apertar ali bloquearia gente inocente.
//
// A espera cresce com a insistência: na quarta falha seguida já espera um
// minuto, e quem insiste vai para cinco, quinze e trinta. O funcionário mal
// percebe, e o robô trava.
const loginAttempts = new Map();

const RATE_LIMIT_WINDOW = 15 * 60000;  // esquece o contador após 15 min sem falha
const LIMITE_POR_CONTA = 3;            // 3 falhas passam; a 4ª já manda esperar
const LIMITE_POR_ORIGEM = 30;          // idem, por endereço de origem

// Quanto esperar, conforme a insistência acumulada além do limite.
function esperaDoFreio(falhas, limite) {
  const excedente = falhas - limite;
  if (excedente <= 0) return 0;
  if (excedente <= 3) return 60000;
  if (excedente <= 8) return 5 * 60000;
  if (excedente <= 20) return 15 * 60000;
  return 30 * 60000;
}

// A chave continua sendo "origem|conta", como antes, para não mexer em quem
// chama. A diferença é que ela agora é DESMONTADA aqui dentro e vira dois
// contadores separados.
function rateLimitKey(ip, email) {
  return `${ip}|${String(email || '').toLowerCase().trim()}`;
}

function partesDaChave(key) {
  const corte = String(key).indexOf('|');
  const ip = corte >= 0 ? String(key).slice(0, corte) : 'desconhecida';
  const conta = corte >= 0 ? String(key).slice(corte + 1) : String(key);
  return [`origem:${ip}`, `conta:${conta}`];
}

function lerRegistro(chave) {
  const registro = loginAttempts.get(chave);
  if (!registro) return null;
  const agora = Date.now();
  if (agora - registro.firstAttempt > RATE_LIMIT_WINDOW && agora > registro.bloqueadoAte) {
    loginAttempts.delete(chave);
    return null;
  }
  return registro;
}

// Só consulta. Login bem-sucedido não consome cota — quem acerta a senha nunca
// é bloqueado, por mais gente que esteja entrando ao mesmo tempo.
function checkRateLimit(key) {
  const agora = Date.now();
  for (const chave of partesDaChave(key)) {
    const registro = lerRegistro(chave);
    if (registro && agora < registro.bloqueadoAte) return false;
  }
  return true;
}

// Quantos segundos faltam para a próxima tentativa, para dizer a quem esperou.
function segundosDeEspera(key) {
  const agora = Date.now();
  let maior = 0;
  for (const chave of partesDaChave(key)) {
    const registro = lerRegistro(chave);
    if (registro && agora < registro.bloqueadoAte) {
      maior = Math.max(maior, Math.ceil((registro.bloqueadoAte - agora) / 1000));
    }
  }
  return maior;
}

function registerLoginFailure(key) {
  const agora = Date.now();
  const [chaveOrigem, chaveConta] = partesDaChave(key);

  const anotar = (chave, limite) => {
    const registro = lerRegistro(chave) || { count: 0, firstAttempt: agora, bloqueadoAte: 0 };
    registro.count++;
    const espera = esperaDoFreio(registro.count, limite);
    if (espera > 0) registro.bloqueadoAte = agora + espera;
    loginAttempts.set(chave, registro);
  };

  anotar(chaveOrigem, LIMITE_POR_ORIGEM);
  anotar(chaveConta, LIMITE_POR_CONTA);
}

// Quem acerta a senha sai do castigo — o contador da conta zera.
function limparFreioDaConta(key) {
  const [, chaveConta] = partesDaChave(key);
  loginAttempts.delete(chaveConta);
}

// Origem da requisição, para contagem.
//
// Não é identidade: é cabeçalho, e cabeçalho o cliente escreve. Por isso vale o
// ÚLTIMO endereço do encadeamento — o que o proxy mais próximo anexou — e não o
// primeiro, que veio de fora e qualquer um inventa.
function origemDaRequisicao(req) {
  const direto = req.headers['cf-connecting-ip'] || req.headers['x-real-ip'];
  if (direto) return String(direto).split(',')[0].trim();
  const encadeado = String(req.headers['x-forwarded-for'] || '');
  const saltos = encadeado.split(',').map(s => s.trim()).filter(Boolean);
  if (saltos.length) return saltos[saltos.length - 1];
  return (req.socket && req.socket.remoteAddress) || 'desconhecida';
}

// IP gravado nas rotas públicas de métrica (/api/ping, track-*). O cabeçalho é do
// cliente: guarda só o primeiro endereço e no máximo 64 caracteres, para a tabela
// não receber texto arbitrário.
function ipDoVisitante(req) {
  return String(req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || 'unknown').split(',')[0].trim().slice(0, 64) || 'unknown';
}

function clearLoginFailures(key) {
  loginAttempts.delete(key);
}

// Limpar rate limit cache a cada 5 min para evitar memory leak
setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of loginAttempts) {
    if (now - record.firstAttempt > RATE_LIMIT_WINDOW * 2) loginAttempts.delete(ip);
  }
}, 300000);

function cleanJsonString(str) {
  let inString = false;
  let result = '';
  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    if (char === '"' && (i === 0 || str[i - 1] !== '\\')) {
      inString = !inString;
      result += char;
    } else if (inString) {
      if (char === '\n') {
        result += '\\n';
      } else if (char === '\r') {
        result += '\\r';
      } else if (char === '\t') {
        result += '\\t';
      } else if (char.charCodeAt(0) < 32) {
        // Ignora outros caracteres de controle inválidos
      } else {
        result += char;
      }
    } else {
      result += char;
    }
  }
  return result;
}

// ── Middleware de Autenticação JWT ──
// Fim do período de teste de uma conta.
// Quando trial_ends_at está preenchido, ele manda — é assim que o painel estende
// o teste de um cliente sem mexer na data de criação da conta. Sem ele, vale a
// regra original de 7 dias contados a partir de created_at.
function trialExpirado(conta) {
  if (!conta) return false;
  if (conta.trial_ends_at) return new Date(conta.trial_ends_at) < new Date();
  if (!conta.created_at) return false;
  const fim = new Date(conta.created_at);
  fim.setDate(fim.getDate() + 7);
  return fim < new Date();
}

// A conta pode RECEBER AVISO? É a mesma régua do login (bloqueada, pendente,
// teste vencido, plano expirado), numa função só, para os crons usarem.
//
// Por que existe: o cron de ausência de ponto pegava toda loja com
// status 'trial' sem olhar a data. Quem fez o teste grátis, cadastrou o ponto
// uma vez e sumiu recebia "fulano não bateu ponto" TODO DIA, para sempre —
// uma mensagem de cobrança de um sistema que a pessoa nem usa mais. É o tipo
// de mensagem que se bloqueia e denuncia, e foi assim que o número de aviso
// do FireCheck caiu em setembro de 2026. Regra do dono: acabou o teste e não
// pagou, nenhuma mensagem.
// O checklist cai HOJE (dia de São Paulo)? Mesma regra da lista de hoje do
// funcionário (rota /api/checklists, filtro de hoje), para o cron de atraso
// cobrar só o que o funcionário está vendo: dias escolhidos; semanal pelo dia
// da semana da data de referência; mensal, trimestral e semestral pelo dia do
// mês. Sem data de referência, a lista mostra todo dia, e aqui também.
// Único: só na data marcada (a lista o mantém nos dias seguintes até ser
// feito, mas o atraso já foi avisado no dia).
function checklistCaiHoje(cl, hojeISO, diaSemanaHoje) {
  const [hAno, hMes, hDia] = hojeISO.split('-').map(Number);
  const iso = String(cl.scheduled_date || '').slice(0, 10);
  const ancora = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
  const rec = cl.recurrence;
  if (rec === 'weekdays') {
    let dias = [];
    try { dias = typeof cl.weekdays === 'string' ? JSON.parse(cl.weekdays || '[]') : (cl.weekdays || []); } catch (e) { dias = []; }
    return !(Array.isArray(dias) && dias.length > 0 && !dias.includes(diaSemanaHoje));
  }
  if (['weekly', 'monthly', 'quarterly', 'semiannual'].includes(rec)) {
    if (!ancora) return true;
    const [aAno, aMes, aDia] = ancora.split('-').map(Number);
    if (rec === 'weekly') {
      return new Date(Date.UTC(aAno, aMes - 1, aDia)).getUTCDay() === new Date(Date.UTC(hAno, hMes - 1, hDia)).getUTCDay();
    }
    const ultimoDiaDoMes = new Date(Date.UTC(hAno, hMes, 0)).getUTCDate();
    if (hDia !== Math.min(aDia, ultimoDiaDoMes)) return false;
    const aCada = rec === 'quarterly' ? 3 : rec === 'semiannual' ? 6 : 1;
    const mesesDesde = (hAno * 12 + hMes) - (aAno * 12 + aMes);
    return !(aCada > 1 && (mesesDesde < 0 || mesesDesde % aCada !== 0));
  }
  if (rec === 'unico' || !rec) return ancora === hojeISO;
  return true;
}

// A hora limite do checklist: a mais cedo entre as tarefas (campo "Hora
// Limite"; tarefa com notifyDelay desligado não conta) ou o "HH:MM" antigo em
// scheduled_date. O funcionário envia o checklist inteiro de uma vez, então a
// primeira hora vencida sem envio já é o atraso. null quando não há hora.
// Quanto tempo depois da hora limite o cron de atraso ainda avisa (ver o cron).
const JANELA_DO_ATRASO_DO_CHECKLIST_MIN = 120;
function horaLimiteDoChecklist(cl) {
  let tarefas = cl.tasks;
  if (typeof tarefas === 'string') { try { tarefas = JSON.parse(tarefas); } catch (e) { tarefas = []; } }
  const candidatas = (Array.isArray(tarefas) ? tarefas : [])
    .filter(t => t && t.notifyDelay !== false)
    .map(t => ({ hora: String(t.timeLimit || ''), tarefa: String(t.text || '').trim() }));
  candidatas.push({ hora: String(cl.scheduled_date || ''), tarefa: '' });
  let melhor = null;
  for (const c of candidatas) {
    const m = c.hora.match(/^(\d{1,2}):(\d{2})$/);
    if (!m) continue;
    const minutos = Number(m[1]) * 60 + Number(m[2]);
    if (minutos >= 24 * 60) continue;
    if (!melhor || minutos < melhor.minutos) melhor = { minutos, hora: `${m[1].padStart(2, '0')}:${m[2]}`, tarefa: c.tarefa };
  }
  return melhor;
}

// O fuso da loja vem de um campo de texto livre (PUT /api/users). Um valor que o
// Intl não conhece ("Brasil", "GMT-3") faz toLocaleTimeString lançar RangeError:
// a batida do ponto da loja dava 500 e o cron de ausência caía no catch geral,
// sem avisar as lojas seguintes. Valor inválido vira o fuso de São Paulo.
function fusoDaLoja(tz) {
  if (!tz) return 'America/Sao_Paulo';
  try { new Intl.DateTimeFormat('en-CA', { timeZone: tz }); return tz; } catch { return 'America/Sao_Paulo'; }
}

function contaEmDia(conta) {
  if (!conta) return false;
  if (conta.status === 'blocked' || conta.status === 'pending') return false;
  if (conta.status === 'trial' && trialExpirado(conta)) return false;
  if (conta.status === 'active' && conta.expiration_date && new Date(conta.expiration_date) < new Date()) return false;
  return true;
}

function authenticateToken(req) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (e) {
    return null;
  }
}

// ── A loja sai do cadastro, não do token ────────────────────────────────
// O JWT carrega o nome da loja e vale sete dias. Quando o lojista renomeia a
// empresa no Perfil, o cadastro e as demais tabelas são atualizados em cascata,
// mas o token não — e todo aparelho já logado continua enviando o nome antigo
// até relogar. Como o nome da loja é a chave que separa um cliente do outro,
// isso quebra dos dois lados: o que se grava nasce carimbado com um nome que
// não existe mais, e o que se lê é procurado justamente por esse nome fantasma.
//
// Foi assim que dois checklists de um cliente novo ficaram invisíveis no painel
// dele: renomeou a loja pela manhã, criou os checklists à tarde com o token da
// manhã. Só o celular dele — que tinha o mesmo token antigo — os enxergava.
//
// Pior: a checagem de cota do envio procura o dono por `WHERE store = $1`. Com a
// loja fantasma não acha ninguém, e o limite do plano deixa de ser aplicado.
//
// O cadastro é a única fonte que a renomeação atualiza, então é dele que a loja
// passa a sair. Custa uma consulta por requisição autenticada.
// Devolve a grafia que o cadastro usa para esta loja.
//
// Só o master pode dizer em qual loja está gravando (o corpo da requisição manda,
// e é assim que o suporte cria coisas para um cliente). Esse nome vem da tela, que
// o leu do navegador — e navegador guarda cópia velha. Passando pelo cadastro, um
// nome desatualizado ou com espaço a mais reencontra a loja de verdade em vez de
// abrir uma loja fantasma parecida.
//
// Nome que não corresponde a nenhuma loja volta como veio: pode ser um cliente
// novo sendo cadastrado agora.
async function lojaCanonica(nome) {
  if (!nome || typeof nome !== 'string') return nome;
  try {
    const { rows } = await pool.query(
      'SELECT store FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) LIMIT 1',
      [nome]
    );
    if (rows.length > 0 && rows[0].store) return rows[0].store;
  } catch (e) {
    console.error('[loja] falha ao normalizar o nome da loja:', e.message);
  }
  return nome;
}

// Chave de loja livre, a partir do nome que o cliente digitou no cadastro.
//
// A chave é o que separa uma empresa da outra no banco, então não pode repetir:
// dois cadastros com o mesmo nome — e "Teste", "Loja", "Bomba" se repetem — cairiam
// dentro da mesma loja e passariam a enxergar os checklists um do outro.
//
// O cliente não vê nada disto: o nome que ele escolheu fica em store_name, do jeito
// que ele digitou. O desempate mora só na chave.
async function gerarChaveDeLoja(nome) {
  const base = String(nome || '').trim() || 'Loja';
  for (let n = 1; n <= 50; n++) {
    const tentativa = n === 1 ? base : `${base} (${n})`;
    try {
      const { rows } = await pool.query(
        'SELECT 1 FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) LIMIT 1',
        [tentativa]
      );
      if (rows.length === 0) return tentativa;
    } catch (e) {
      // Sem conseguir consultar, é melhor uma chave garantidamente livre do que
      // arriscar entregar a conta nova para dentro de uma loja que já existe.
      console.error('[loja] falha ao procurar chave livre:', e.message);
      return `${base} (${Date.now()})`;
    }
  }
  return `${base} (${Date.now()})`;
}

async function autenticarComLojaAtual(req) {
  const authUser = authenticateToken(req);
  if (!authUser || !authUser.id) return authUser;
  try {
    const { rows } = await pool.query(
      `SELECT u.store, u.password_changed_at, u.role, u.status, u.created_at, u.expiration_date, u.trial_ends_at,
              d.cobranca_firehub, d.status AS status_do_dono, d.firehub_sincronizado_em,
              d.created_at AS dono_created_at, d.expiration_date AS dono_expiration_date, d.trial_ends_at AS dono_trial_ends_at
         FROM users u
         LEFT JOIN LATERAL (
           SELECT cobranca_firehub, status, firehub_sincronizado_em, created_at, expiration_date, trial_ends_at FROM users d
            WHERE LOWER(TRIM(d.store)) = LOWER(TRIM(u.store)) AND d.role = 'admin' LIMIT 1
         ) d ON TRUE
        WHERE u.id = $1`,
      [authUser.id]
    );
    if (rows.length === 0) return null;

    // ── Trocar a senha derruba as sessões antigas ─────────────────────────────
    //
    // O token vale sete dias e não era revogável: quem tivesse um token roubado
    // continuava dentro mesmo depois de o dono redefinir a senha — justamente a
    // primeira coisa que se faz ao desconfiar de invasão. A redefinição não
    // expulsava ninguém, só mudava o que era preciso digitar para entrar de novo.
    //
    // Comparando a emissão do token (iat, em segundos) com o carimbo da última
    // troca, todo token emitido ANTES da troca deixa de valer na hora.
    const trocaDeSenha = rows[0].password_changed_at;
    if (trocaDeSenha && authUser.iat) {
      const trocaEmSegundos = Math.floor(new Date(trocaDeSenha).getTime() / 1000);
      // Um segundo de folga: o token emitido no mesmo instante da troca é o
      // token NOVO, e derrubá-lo deslogaria quem acabou de trocar a senha.
      if (authUser.iat < trocaEmSegundos - 1) return null;
    }

    // ── Conta paga pelo boleto do FireHub: desligou ou atrasou, para já ────
    // Sem isto o token de 7 dias seguiria valendo depois do desligamento. A
    // releitura é a cada poucos minutos, não a cada requisição.
    if (rows[0].cobranca_firehub === true && rows[0].role !== 'master') {
      let status = rows[0].status_do_dono;
      const lidoEm = rows[0].firehub_sincronizado_em ? new Date(rows[0].firehub_sincronizado_em).getTime() : 0;
      if (Date.now() - lidoEm > RELER_FIREHUB_MS) status = (await sincronizarComFirehub(rows[0].store)) || status;
      if (status === 'blocked') return null;
    }

    // ── Conta bloqueada, pendente ou vencida: a sessão cai na hora ──────────
    // A régua é a do login (contaEmDia), mas o login só roda uma vez: o token
    // vale sete dias, e loja bloqueada por chargeback, cancelada ou com o teste
    // ou plano vencidos continuava operando até ele expirar. O dono é julgado
    // pela própria ficha; gestor e funcionário herdam a situação do dono, como
    // no login. O master não tem plano. Conta paga pelo FireHub só cai por
    // 'blocked' (acima): quem manda no vencimento dela é o FireHub, e as datas
    // lidas aqui podem estar atrasadas em relação à última sincronização.
    if (rows[0].role !== 'master' && rows[0].cobranca_firehub !== true) {
      const julgada = rows[0].role === 'admin'
        ? rows[0]
        : (rows[0].store ? {
            status: rows[0].status_do_dono, created_at: rows[0].dono_created_at,
            expiration_date: rows[0].dono_expiration_date, trial_ends_at: rows[0].dono_trial_ends_at,
          } : null);
      // Sem dono encontrado (loja só do master, por exemplo) não há o que cobrar.
      if (julgada && julgada.status !== undefined && julgada.status !== null && !contaEmDia(julgada)) return null;
    }

    // O papel vem do BANCO, não do token: gestor rebaixado a funcionário (ou
    // funcionário promovido) vale na hora, e não daqui a sete dias.
    if (rows[0].store) return { ...authUser, role: rows[0].role, store: rows[0].store };
    return { ...authUser, role: rows[0].role };
  } catch (e) {
    // Banco fora do ar não pode transformar uma requisição legítima em 401: sem
    // resposta, o token segue valendo o que já dizia.
    console.error('[loja] falha ao reler a loja do cadastro:', e.message);
  }
  return authUser;
}

// ── Quem chama uma rota interna: o agendador, não a internet ─────────────
//
// As rotas de cron e as de processamento em segundo plano não têm usuário
// logado do outro lado, então não dá para exigir token de sessão. O que as
// separa de um estranho é um segredo compartilhado com quem as agenda.
//
// FALHA FECHADA de propósito. A versão anterior deste arquivo dizia "enquanto
// o segredo não estiver definido, a rota continua aberta e apenas registra o
// aviso" — e o aviso ficou no log durante meses enquanto a porta seguia aberta.
// Sem CRON_SECRET no ambiente, a rota recusa: um cron que parou de rodar é um
// alarme visível; uma rota aberta não é.
//
// Aceita pelo cabeçalho Authorization (usado pela Vercel) ou por x-cron-secret.
function autorizarChamadaInterna(req, res) {
  const esperado = process.env.CRON_SECRET;
  if (!esperado) {
    // ── Interruptor, e não corte seco ────────────────────────────────────────
    //
    // A Vercel só manda "Authorization: Bearer <CRON_SECRET>" nas chamadas do
    // agendador SE a variável existir no projeto. Recusar sem ela mataria os
    // dois crons de uma vez — o alerta de ausência de ponto e o de checklist
    // atrasado — que são justamente funcionalidade que o cliente paga.
    //
    // Então a porta fecha sozinha no instante em que CRON_SECRET existir. Até
    // lá, a chamada passa e o log registra: ausência visível é melhor do que
    // porta aberta silenciosa, e melhor do que operação parada sem ninguém por
    // perto para perceber.
    console.warn(
      '[cron] ⚠️ CRON_SECRET não configurada — chamada interna aceita SEM verificação. ' +
      'Qualquer pessoa que conheça esta URL dispara este cron. ' +
      'Defina CRON_SECRET no projeto da Vercel para fechar.'
    );
    return true;
  }
  const enviado =
    String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '') ||
    req.headers['x-cron-secret'] ||
    '';
  if (!comparaSegredo(String(enviado), esperado)) {
    console.error('[cron] segredo inválido — chamada recusada.');
    res.status(401).json({ error: 'Não autorizado.' });
    return false;
  }
  return true;
}

// Rota que o app chama com token de usuário E o agendador chama sozinho.
//
// As duas rotas de auditoria (auto-process-pending e process-audit-background)
// são disparadas pela tela assim que o funcionário envia o checklist — e também
// pelo cron, que varre o que ficou para trás. Exigir só o segredo de cron aqui
// mataria a auditoria imediata: a foto seria enviada e o feedback nunca viria.
//
// Devolve `true` se foi o agendador (segredo de cron) e o OBJETO do usuário se foi
// uma sessão: quem precisa limitar à loja dele usa o objeto. Não responde nada
// quando aceita; quando recusa, já respondeu 401.
async function autorizarUsuarioOuInterno(req, res) {
  const esperado = process.env.CRON_SECRET;
  const enviado = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '') || req.headers['x-cron-secret'] || '';
  if (esperado && comparaSegredo(String(enviado), esperado)) return true;
  const usuario = await autenticarComLojaAtual(req);
  if (usuario) return usuario;
  res.status(401).json({ error: 'Token inválido ou ausente.' });
  return false;
}

// Comparação de tempo constante. Um === simples devolve mais rápido quando o
// primeiro caractere já difere, e isso, repetido, entrega o segredo caractere a
// caractere. timingSafeEqual exige comprimentos iguais, então o tamanho é
// conferido antes — e o tamanho de um segredo não é informação útil para quem
// não o tem.
function comparaSegredo(recebido, esperado) {
  const a = Buffer.from(String(recebido || ''));
  const b = Buffer.from(String(esperado || ''));
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch { return false; }
}

// Duas grafias da mesma loja são a mesma loja. O nome é a chave de tenant deste
// sistema, e ele chega com espaço a mais e caixa trocada o tempo todo.
function mesmaLoja(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

// A loja que a requisição pode tocar: a do token, sempre — exceto para o
// master, que é o suporte e precisa entrar na loja do cliente.
//
// Devolve null quando o pedido é para outra loja, e quem chama responde 403.
// Não confunda com "loja ausente": pedido sem loja explícita usa a do token,
// que é o caso normal.
function lojaPermitida(authUser, lojaPedida) {
  if (!authUser) return null;
  if (authUser.role === 'master') return lojaPedida || authUser.store;
  if (lojaPedida && !mesmaLoja(lojaPedida, authUser.store)) return null;
  return authUser.store;
}

// ── Domínios Permitidos (CORS) ──
const ALLOWED_ORIGINS = [
  'https://firecheckapp.com.br',
  'https://www.firecheckapp.com.br',
  'https://firecheck.vercel.app',
  'http://localhost:5173',
  'http://localhost:3000',
  'capacitor://localhost',
  'app://localhost',
  'ionic://localhost',
  'https://localhost',
  'http://localhost'
];

let migrationsRun = false;

// ── Mapeamento de Planos → Limites de Checklists ────────────────
const ILIMITADO = 999999;

const PLAN_LIMITS = {
  // ── Planos comerciais atuais (os mesmos da landing page e do checkout) ──
  // Todos vendem "Checklists ILIMITADOS"; o teto é de colaboradores, não de
  // checklists. Sem estas chaves, uma conta nesses planos caía no padrão de 300
  // e o cliente batia num limite que nunca lhe foi anunciado.
  'checklists_mensal': ILIMITADO, 'checklists_anual': ILIMITADO,
  // Plano de entrada: até 10 colaboradores (R$ 47/mês desde 09/12/2026), mesmos recursos.
  'checklists10_mensal': ILIMITADO, 'checklists10_anual': ILIMITADO,
  'combo_mensal': ILIMITADO, 'combo_anual': ILIMITADO,
  // "Só Ponto Eletrônico" não vende checklists ilimitados: o cliente compra o
  // módulo de ponto. Mantém a cota básica, que é o que o webhook de fato concede.
  'ponto_mensal': 300, 'ponto_anual': 300,

  // ── Legado: cotas da tabela antiga, mantidas para contas já existentes ──
  'starter': 300, 'starter_mensal': 300,
  'pro': 600, 'pro_mensal': 600, 'mensal': 600,
  'business': 1500, 'business_mensal': 1500, 'anual': 1500,
  'start': 300,
  'ponto_starter': 300, 'ponto_pro': 600, 'ponto_business': 1500,

  'enterprise': ILIMITADO, 'master': ILIMITADO,
  'trial': ILIMITADO, // Teste = sem limite de checklists
};

function getPlanLimit(plan) {
  return PLAN_LIMITS[(plan || 'starter').toLowerCase()] || 300;
}

// ── Quantos colaboradores cada plano vende ─────────────────────────
//
// Estes números são os da página de vendas, e o produto não pode entregar
// menos do que anuncia:
//
//   Só Checklists 10 R$ 47/mês                 — até 10 colaboradores
//   Só Checklists    R$ 149/mês ou 12x R$ 97   — até 30 colaboradores
//   Combo Tudo em 1  R$ 197/mês ou 12x R$ 167  — até 50 (bônus)
//   Só Ponto         R$ 149/mês ou 12x R$ 97   — até 30 colaboradores
//
const COLABORADORES_POR_PLANO = {
  'checklists10_mensal': 10, 'checklists10_anual': 10,
  'checklists_mensal': 30, 'checklists_anual': 30,
  'combo_mensal': 50, 'combo_anual': 50,
  'ponto_mensal': 30, 'ponto_anual': 30,
  'enterprise': ILIMITADO, 'master': ILIMITADO,
  // Em teste, o cliente enxerga o teto que vai ter ao assinar.
  'trial': 30,
  // Legado: os tetos que essas contas de fato receberam.
  'starter': 5, 'starter_mensal': 5, 'start': 5, 'ponto_starter': 5,
  'pro': 15, 'pro_mensal': 15, 'mensal': 15, 'ponto_pro': 15,
  'business': 50, 'business_mensal': 50, 'anual': 50, 'ponto_business': 50,
};

/**
 * Plano sob medida (14/12/2026): a oferta da Cakto traz a quantidade no nome
 * ("FireCheck Até 60 pessoas - Anual"). Acima de 10, o plano é o mesmo do de 10
 * (checklists10_*) e o teto vai na coluna `ponto_limit`. 0 = nome sem quantidade.
 */
function pessoasDaOferta(nome) {
  return Number(/(\d{1,3})\s*pessoas/i.exec(String(nome || ''))?.[1]) || 0;
}

/**
 * Teto de colaboradores da conta.
 *
 * A coluna `ponto_limit` nasceu com DEFAULT 5, quando o limite era só do módulo
 * de Ponto. Hoje todo plano vende um número de colaboradores, e quem comprou
 * "até 30" mas carregava o 5 antigo travava no quinto cadastro — com a página
 * de vendas prometendo trinta.
 *
 * Vale o maior dos dois, pelo mesmo motivo de limiteDeChecklists: a coluna pode
 * ampliar o que foi negociado à parte, nunca tirar o que o plano dá.
 */
function tetoDeColaboradores(user) {
  const doPlano = COLABORADORES_POR_PLANO[(user?.plan || '').toLowerCase()] || 0;
  const daColuna = Number(user?.ponto_limit) || 0;
  return Math.max(doPlano, daColuna) || 5;
}

/**
 * Quantos checklists a conta pode gastar no ciclo.
 *
 * A coluna `checklist_limit` é de quando o produto se vendia por cota de
 * checklist. Os planos de hoje vendem checklists ilimitados e limitam
 * colaboradores — mas a coluna continua lá, com 300 gravado em toda conta
 * criada antes da mudança ou pelo DEFAULT do ALTER TABLE.
 *
 * O bloqueio usava a coluna primeiro, então quem comprou "ilimitado" e ainda
 * carregava um 300 antigo travava no meio do mês num limite que nunca lhe foi
 * anunciado. Fica valendo o maior dos dois: a coluna nunca tira o que o plano dá.
 */
function limiteDeChecklists(user) {
  const doPlano = getPlanLimit(user?.plan);
  const daColuna = Number(user?.checklist_limit) || 0;
  return Math.max(doPlano, daColuna);
}

function getAiCreationLimit(plan) {
  const p = (plan || 'starter').toLowerCase();
  if (p.includes('pro') || p === 'mensal') return 100;
  if (p.includes('business') || p === 'anual') return 250;
  if (p === 'enterprise' || p === 'master' || p === 'trial') return 999999;
  return 50; // default/starter (mais barato)
}

// ── O que um código de ativação faz numa conta ───────────────────────────────
//
// A conta tem UM vencimento (expiration_date) para tudo; o ponto é a chave
// ponto_active. Regras, para ninguém sair perdendo:
//  - os dias entram DEPOIS do que a conta ainda tem (plano pago ou teste);
//  - quem já tem o outro produto valendo vira Combo (checklists + ponto);
//  - plano que já inclui o produto (combo, anual, enterprise) fica como está;
//  - conta ativa sem vencimento continua sem vencimento;
//  - nunca baixa o teto de colaboradores nem a cota de checklists.
const fmtDia = (d) => new Date(d).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
const FALHAS_DE_CODIGO = 10; // códigos errados por origem em 15 minutos

let multilojaPronta = false;
async function garantirMultiloja() {
  if (multilojaPronta) return;
  await garantirTabelaMultiloja(pool);
  multilojaPronta = true;
}

// Sugestões e avaliação que dono, gestor e funcionário mandam para a equipe do
// FireCheck (Douglas, 09/12/2026). O master lê tudo no painel.
let sugestoesProntas = false;
async function garantirSugestoes() {
  if (sugestoesProntas) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sugestoes (
      id SERIAL PRIMARY KEY,
      store TEXT,
      user_id INTEGER,
      user_name TEXT,
      user_role TEXT,
      tipo TEXT NOT NULL CHECK (tipo IN ('sugestao', 'problema', 'elogio')),
      nota INTEGER CHECK (nota BETWEEN 1 AND 5),
      texto TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_sugestoes_data ON sugestoes (created_at DESC)');
  sugestoesProntas = true;
}

let codigosProntos = false;
async function garantirCodigos() {
  if (codigosProntos) return;
  await garantirTabelasDeCodigos(pool);
  codigosProntos = true;
}

function nomeDoPlano(plano) {
  const p = String(plano || '').toLowerCase();
  if (p.startsWith('combo')) return 'Combo (checklists + ponto)';
  if (p.startsWith('checklists')) return 'Checklist inteligente';
  if (p.startsWith('ponto')) return 'Controle de ponto do funcionário';
  if (p === 'trial' || !p) return 'Teste grátis';
  return p;
}

function fimDoTeste(conta) {
  if (conta.trial_ends_at) return new Date(conta.trial_ends_at);
  const fim = new Date(conta.created_at);
  fim.setDate(fim.getDate() + 7);
  return fim;
}

function codigoNaConta(conta, produto, dias, agora = new Date()) {
  const plano = String(conta.plan || '').toLowerCase();
  const semVencimento = conta.status === 'active' && !conta.expiration_date;
  const pagoValendo = conta.status === 'active' && (semVencimento || new Date(conta.expiration_date) > agora);
  const testeValendo = conta.status === 'trial' && !trialExpirado(conta);
  const temPonto = pagoValendo && (conta.ponto_active === true || /^(ponto|combo)/.test(plano));
  const temChecklists = pagoValendo && plano !== '' && plano !== 'trial' && !/^ponto/.test(plano);

  // Assinatura da Cakto do MESMO produto: a próxima cobrança regrava o vencimento
  // a partir do dia do pagamento, e os dias do código seriam pagos duas vezes.
  const caktoDoMesmo = pagoValendo && (produto === 'checklists'
    ? !!conta.cakto_subscription_id && !/^ponto/.test(plano)
    : !!conta.cakto_ponto_subscription_id || (!!conta.cakto_subscription_id && /^(ponto|combo)/.test(plano)));

  let plano_depois;
  if (plano === 'enterprise' && pagoValendo) plano_depois = plano;
  else if (pagoValendo && (plano.startsWith('combo') || (produto === 'checklists' ? plano.startsWith('checklists') : plano.startsWith('ponto')))) plano_depois = plano;
  else if (produto === 'checklists') plano_depois = temPonto ? 'combo_mensal' : 'checklists_mensal';
  else plano_depois = temChecklists ? 'combo_mensal' : 'ponto_mensal';

  let base = agora;
  if (pagoValendo && !semVencimento) base = new Date(conta.expiration_date);
  else if (testeValendo) base = new Date(Math.max(fimDoTeste(conta).getTime(), agora.getTime()));
  const validade_depois = semVencimento ? null : new Date(base.getTime() + dias * 86400000);

  const ponto_depois = produto === 'ponto' || temPonto || plano_depois.startsWith('combo');
  const ponto_limit = Math.max(Number(conta.ponto_limit) || 0, COLABORADORES_POR_PLANO[plano_depois] || 0, pagoValendo ? tetoDeColaboradores(conta) : 0);
  const checklist_limit = Math.max(Number(conta.checklist_limit) || 0, getPlanLimit(plano_depois));

  const nome = PRODUTOS[produto].nome;
  const ate = validade_depois ? `até ${fmtDia(validade_depois)}` : 'sem data de vencimento, como já era';
  let explicacao;
  if (plano_depois.startsWith('combo') && !plano.startsWith('combo')) {
    explicacao = `Você já tem ${produto === 'ponto' ? 'o Checklist inteligente' : 'o Controle de ponto'} valendo. Com este código a conta passa para o Combo (checklists + ponto), tudo ${ate}. Os dias que você já tinha continuam contando.`;
  } else if (pagoValendo) {
    explicacao = `Os ${dias} dias entram depois do vencimento atual${semVencimento ? '' : ` (${fmtDia(conta.expiration_date)})`}: ${nome} ${ate}.`;
  } else if (testeValendo) {
    explicacao = `Os dias de teste que ainda faltavam somam aos ${dias} do código: ${nome} ${ate}.`;
  } else {
    explicacao = `A conta volta a funcionar com o ${nome}, ${ate}.`;
  }

  return { plano_antes: conta.plan || null, plano_depois, validade_depois, ponto_depois, ponto_limit, checklist_limit, saiDoTeste: conta.status === 'trial', caktoDoMesmo, explicacao };
}

// ── Um telefone brasileiro no formato que o WhatsApp aceita ──────────────────
//
// O código repetia `limpo.startsWith('55') ? limpo : '55' + limpo` em dezessete
// lugares, e essa regra erra em dois casos que existem na base:
//
//  - DDD 55 (Santa Maria/RS): "55999887766" já começa com "55", então o DDI
//    nunca era acrescentado e o número saía com nove dígitos. Nunca chegava.
//  - Telefone gravado com máscara, "(22) 99885-1680", em um dos pontos ia sem
//    passar por replace e virava "55(22) 99885-1680".
//
// Aqui a decisão é pelo comprimento, que é o que de fato distingue os casos:
// 10 ou 11 dígitos é número nacional e recebe o 55; 12 ou 13 começando com 55
// já veio com DDI. Menos que isso é telefone sem DDD, que não tem como ser
// entregue — e é melhor dizer isso do que mandar para um número errado.
function numeroWhatsapp(telefone) {
  const limpo = String(telefone || '').replace(/\D/g, '');
  if (!limpo) return { numero: null, motivo: 'Nenhum telefone cadastrado.' };
  if (limpo.length === 10 || limpo.length === 11) return { numero: '55' + limpo, motivo: null };
  if ((limpo.length === 12 || limpo.length === 13) && limpo.startsWith('55')) return { numero: limpo, motivo: null };
  if (limpo.length < 10) {
    return { numero: null, motivo: `O número "${telefone}" está incompleto — falta o DDD (ex.: 21999998888).` };
  }
  // Comprimento fora do padrão brasileiro: pode ser número estrangeiro já com
  // DDI. Segue como está em vez de estragá-lo com um 55 na frente.
  return { numero: limpo, motivo: null };
}

// ── Esperar, mas nunca para sempre ────────────────────────────────
//
// Numa função serverless, o que fica pendente quando a resposta HTTP sai pode
// simplesmente não terminar: a instância congela. Disparar e esquecer, ali, é
// apostar que a mensagem sai — e quando não sai, nada registra.
//
// Esperar sem limite também não serve: um servidor de WhatsApp lento seguraria
// a tela de quem está no meio do serviço. O teto resolve os dois: o caso normal
// termina em menos de um segundo, e o caso ruim solta a tela e segue.
function comTeto(promessa, ms, contexto) {
  return Promise.race([
    promessa,
    new Promise(resolve => setTimeout(() => {
      console.warn(`[${contexto}] passou de ${ms}ms; a resposta seguiu sem esperar o fim do envio.`);
      resolve(null);
    }, ms)),
  ]);
}

// ── Envio de WhatsApp pela Evolution, com o erro guardado ────────────────────
//
// O padrão antigo era `fetch(...).catch(...)`: o catch só pega queda de rede.
// Instância desconectada, apikey trocada, número que não existe no WhatsApp —
// tudo isso volta como 400/401 com corpo explicando o motivo, e o corpo era
// descartado. O sintoma no cliente era sempre o mesmo: "não recebi nada", sem
// nada no log para conferir.
//
// Continua sem travar quem chamou: por padrão é disparo e segue a vida, mas
// agora a resposta é lida e o motivo aparece no log. Quem precisa do resultado
// (a rota de teste) dá await e recebe o motivo em português.
// Quando cada conta mandou o ultimo WhatsApp de teste. Vive na memoria da
// instancia, que e o suficiente: o objetivo e evitar o dedo nervoso no botao,
// nao construir um limitador distribuido.
const testesWhatsapp = new Map();

// ── WhatsApp DA LOJA: o aviso sai do número da própria loja ────────────────
//
// Douglas, 12/10/2026: "para não tomar ban no nosso número, a loja escaneia o
// QR Code com o WhatsApp dela e configura os números que recebem; aí a própria
// loja manda a mensagem". Cada loja tem a SUA instância no servidor de WhatsApp
// (`firecheck_loja_<id do dono>`), conectada pela tela Notificações. Aviso de
// loja (atraso, ausência, checklist, ocorrência, descarte, compras, comprovante
// de ponto, teste) passa `loja` e sai por ela. O que é do FireCheck — senha,
// cobrança, boas-vindas, suporte — continua no número do sistema.
//
// Loja que não conectou o WhatsApp dela NÃO recebe aviso (Douglas, 12/10/2026:
// "loja que não conectou não recebe nada") — é o que protege o número do
// sistema de bloqueio. WHATSAPP_CENTRAL_PARA_LOJAS=true religa o número do
// sistema como reserva, se um dia for preciso.
const centralCobreLojas = () => String(process.env.WHATSAPP_CENTRAL_PARA_LOJAS || '').toLowerCase() === 'true';
// O número do sistema (EVOLUTION_INSTANCE) é o do atendimento do FireHub, que
// já foi banido por envio automático. Douglas, 23/10/2026: "firecheck não deve
// mandar nada também". Senha, cobrança, robô e alertas não saem por ele; só
// WHATSAPP_DO_SISTEMA_ENVIA=true religa.
const instanciaDoSistema = () => process.env.EVOLUTION_INSTANCE || 'firecheck';
const sistemaEnvia = () => String(process.env.WHATSAPP_DO_SISTEMA_ENVIA || '').toLowerCase() === 'true';
const gatewayDasLojas = () => ({
  evoUrl: String(process.env.EVOLUTION_LOJAS_URL || process.env.EVOLUTION_API_URL || '').replace(/\/+$/, ''),
  evoKey: process.env.EVOLUTION_LOJAS_KEY || process.env.EVOLUTION_API_KEY || '',
});
const instanciaDoDono = (donoId) => `firecheck_loja_${donoId}`;

function lerJson(v, padrao) {
  if (v == null) return padrao;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return padrao; }
}

/** O dono (admin) da loja: é nele que mora a conexão e a lista de números. */
async function donoDaLoja(store) {
  const { rows } = await pool.query(
    `SELECT id, whatsapp_loja, wa_destinos FROM users
      WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role IN ('admin', 'master')
      ORDER BY (role = 'admin') DESC, id ASC LIMIT 1`,
    [store]
  );
  return rows[0] || null;
}

// O nome que o lojista edita no Perfil mora em store_name; `store` é a chave da
// conta e não muda quando ele renomeia. Mensagem que uma pessoa lê leva o nome,
// nunca a chave — a Praia Burger trocou o nome e o WhatsApp seguiu dizendo
// "Loja de Felipe Mathias" (10/12/2026). Um minuto de memória por loja.
const memoriaDoNome = new Map();
async function nomeDaLoja(store) {
  if (!store) return store;
  const chave = String(store).trim().toLowerCase();
  const lembrado = memoriaDoNome.get(chave);
  if (lembrado && Date.now() - lembrado.em < 60000) return lembrado.nome;
  let nome = store;
  try {
    const { rows } = await pool.query(
      `SELECT store_name FROM users
        WHERE LOWER(TRIM(store)) = $1 AND store_name IS NOT NULL AND TRIM(store_name) <> ''
        ORDER BY (role IN ('admin', 'master')) DESC, id ASC LIMIT 1`,
      [chave]
    );
    if (rows[0]?.store_name) nome = rows[0].store_name.trim();
  } catch (err) {
    console.error('[nomeDaLoja]', err.message);
  }
  memoriaDoNome.set(chave, { nome, em: Date.now() });
  return nome;
}

// Um minuto de memória por loja: um checklist dispara vários avisos seguidos.
const memoriaDaInstancia = new Map();
async function instanciaDaLoja(store) {
  const chave = String(store || '').trim().toLowerCase();
  if (!chave) return null;
  const lembrado = memoriaDaInstancia.get(chave);
  if (lembrado && Date.now() - lembrado.em < 60_000) return lembrado.valor;
  let valor = null;
  try {
    const dono = await donoDaLoja(store);
    const conexao = lerJson(dono?.whatsapp_loja, null);
    const { evoUrl, evoKey } = gatewayDasLojas();
    if (conexao?.instancia && conexao.conectado && evoUrl && evoKey) valor = { evoUrl, evoKey, evoInstance: conexao.instancia, comFalha: !!conexao.ultimaFalhaEm };
  } catch (e) {
    console.error('[WhatsApp da loja] não consegui ler a conexão:', e.message);
  }
  memoriaDaInstancia.set(chave, { em: Date.now(), valor });
  return valor;
}

async function marcarConexaoDaLoja(store, mudanca) {
  memoriaDaInstancia.delete(String(store || '').trim().toLowerCase());
  try {
    const dono = await donoDaLoja(store);
    if (!dono) return;
    const atual = lerJson(dono.whatsapp_loja, {}) || {};
    await pool.query('UPDATE users SET whatsapp_loja = $1 WHERE id = $2', [JSON.stringify({ ...atual, ...mudanca }), dono.id]);
  } catch (e) {
    console.error('[WhatsApp da loja] não consegui gravar o estado:', e.message);
  }
}

/** Os números a mais que a loja cadastrou para receber os avisos: [{ nome, numero }]. */
function lerDestinos(v) {
  const lista = lerJson(v, []);
  return (Array.isArray(lista) ? lista : [])
    .map(d => ({ nome: String(d?.nome || '').trim().slice(0, 60), numero: numeroWhatsapp(String(d?.numero || '')).numero }))
    .filter(d => d.numero)
    .slice(0, 10);
}

/**
 * A lista de quem recebe (dono e gestores, como antes) mais os números extras
 * da loja. O extra segue as escolhas do DONO na aba Notificações (as colunas
 * wa_* que a consulta trouxe) e não recebe push: não tem aplicativo.
 */
async function comNumerosExtras(store, pessoas) {
  try {
    const dono = await donoDaLoja(store);
    const extras = lerDestinos(dono?.wa_destinos);
    if (!extras.length) return pessoas;
    const modelo = pessoas.find(p => p.role === 'admin' || p.role === 'master') || pessoas[0] || {};
    const escolhas = Object.fromEntries(Object.entries(modelo).filter(([k]) => k.startsWith('wa_')));
    const jaRecebem = new Set(pessoas.map(p => numeroWhatsapp(String(p.whatsapp_phone || p.phone || '')).numero).filter(Boolean));
    return [
      ...pessoas,
      ...extras.filter(d => !jaRecebem.has(d.numero)).map(d => ({
        ...escolhas, name: d.nome || 'Contato da loja', role: 'extra', fcm_token: null,
        phone: d.numero, whatsapp_phone: d.numero, whatsapp_active: true,
      })),
    ];
  } catch (e) {
    console.error('[WhatsApp da loja] não consegui ler os números extras:', e.message);
    return pessoas;
  }
}

// ── Estoque: movimentações ──────────────────────────────────────────────────
//
// Além da contagem diária da equipe (que GRAVA o saldo contado), o estoque
// recebe entradas de mercadoria e saídas. Cada mudança de saldo vira uma linha
// aqui. A linha guarda o NOME do item e a lista, não só o id: editar a lista
// apaga e recria os itens com ids novos, e o histórico não pode se perder.
let movimentosProntos = false;
async function garantirMovimentosDeEstoque() {
  if (movimentosProntos) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS estoque_movimentos (
      id SERIAL PRIMARY KEY,
      store VARCHAR(255) NOT NULL,
      shopping_list_id INTEGER,
      item_nome VARCHAR(255) NOT NULL,
      unidade VARCHAR(50),
      tipo VARCHAR(20) NOT NULL,
      quantidade DECIMAL(12,3),
      saldo_antes DECIMAL(12,3),
      saldo_depois DECIMAL(12,3),
      custo_unitario DECIMAL(12,2),
      observacao TEXT,
      usuario VARCHAR(255),
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_estoque_mov_lista ON estoque_movimentos(shopping_list_id, created_at DESC)');
  movimentosProntos = true;
}

/** Aviso de item que ficou abaixo do mínimo depois de uma saída. */
async function avisarEstoqueAbaixoDoMinimo(store, item, saldo, usuario) {
  try {
    const { rows: gestores } = await pool.query(
      "SELECT * FROM users WHERE LOWER(store) = LOWER($1) AND (role = 'admin' OR role = 'master' OR role = 'gestor') AND whatsapp_active = TRUE",
      [store]
    );
    const destinos = await comNumerosExtras(store, gestores);
    const unidade = item.unit || 'un';
    const falta = (parseFloat(item.min_stock) - saldo).toFixed(1);
    const texto = `🛒 *FireCheck - Estoque abaixo do mínimo*\n\n` +
      `🔴 *${item.name}*\n` +
      `   • Saldo agora: *${saldo} ${unidade}*\n` +
      `   • Mínimo: *${item.min_stock} ${unidade}*\n` +
      `   • 🚨 *Faltam: ${falta} ${unidade}*\n\n` +
      `🏪 Loja: *${await nomeDaLoja(store)}*\n👤 Saída lançada por: *${usuario}*`;
    for (const d of destinos) {
      const fone = String(d.whatsapp_phone || d.phone || '').replace(/\D/g, '');
      if (!fone) continue;
      await enviarWhatsapp({ telefone: numeroWhatsapp(fone).numero || fone, texto, contexto: 'Estoque', loja: store });
    }
  } catch (e) {
    console.error('[Estoque] Erro ao avisar estoque baixo:', e.message);
  }
}

/** O liga/desliga do aviso de tarefa mora no dono, como a conexão. Ligado por padrão. */
let colunaDoAvisoPronta = false;
async function garantirColunaDoAvisoDeTarefa() {
  if (colunaDoAvisoPronta) return;
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_aviso_atribuicao BOOLEAN DEFAULT TRUE');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_lembrete_checklist BOOLEAN DEFAULT TRUE');
  colunaDoAvisoPronta = true;
}
async function avisoDeTarefaLigado(donoId) {
  await garantirColunaDoAvisoDeTarefa();
  const { rows } = await pool.query('SELECT wa_aviso_atribuicao FROM users WHERE id = $1', [donoId]);
  return rows[0]?.wa_aviso_atribuicao !== false;
}
async function lembreteDoChecklistLigado(donoId) {
  await garantirColunaDoAvisoDeTarefa();
  const { rows } = await pool.query('SELECT wa_lembrete_checklist FROM users WHERE id = $1', [donoId]);
  return rows[0]?.wa_lembrete_checklist !== false;
}

/**
 * Manda o WhatsApp a quem acabou de receber a tarefa. Só com o WhatsApp DA
 * LOJA conectado (nunca pelo número do sistema). Nunca derruba o salvamento.
 */
async function avisarNovosAtribuidos({ store, antes, depois, titulo, tipo }) {
  try {
    if (!lerAtribuidos(depois).length || !(await instanciaDaLoja(store))) return;
    const dono = await donoDaLoja(store);
    if (!dono || !(await avisoDeTarefaLigado(dono.id))) return;
    const { rows: equipe } = await pool.query(
      'SELECT id, name, email, phone, whatsapp_phone, whatsapp_active FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1))',
      [store]
    );
    // Em paralelo e com await: numa serverless o que fica pendente morre.
    await Promise.all(novosAtribuidos(equipe, antes, depois).slice(0, 15).map((p) => {
      const { numero } = numeroWhatsapp(p.whatsapp_phone || p.phone);
      if (!numero || p.whatsapp_active === false) return null;
      return enviarWhatsapp({ telefone: numero, texto: textoDaAtribuicao({ nome: p.name, titulo, tipo, loja: store }), contexto: 'Tarefa atribuída', loja: store });
    }));
  } catch (e) {
    console.error('[Tarefa atribuída] não consegui avisar:', e.message);
  }
}

/**
 * Lembra os colaboradores a quem o checklist foi direcionado (ver
 * _lembrete-do-checklist.js): push no app e WhatsApp pelo WhatsApp da loja.
 * Uma vez por checklist, dia e momento ('antes' / 'atraso'). Só grava o envio
 * quando alguém tem por onde receber: se a loja reconectar o WhatsApp ou
 * cadastrar o telefone dentro da janela, o lembrete ainda sai. Devolve quantos
 * foram avisados.
 */
async function lembrarColaboradoresDoChecklist(cl, prazo, momento, dia) {
  const dono = await donoDaLoja(cl.store);
  if (!dono || !(await lembreteDoChecklistLigado(dono.id))) return 0;
  const { rows: equipe } = await pool.query(
    `SELECT id, name, email, role, status, created_at, expiration_date, trial_ends_at, phone, whatsapp_phone, whatsapp_active, fcm_token
       FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1))`,
    [cl.store]
  );
  const contaDaLoja = equipe.find(p => p.role === 'admin' || p.role === 'master');
  if (!contaEmDia(contaDaLoja)) return 0;
  const whatsDaLoja = !!(await instanciaDaLoja(cl.store));
  const alvos = colaboradoresDoChecklist(equipe, cl.assigned_to)
    .map(p => ({ ...p, numero: whatsDaLoja && p.whatsapp_active !== false ? numeroWhatsapp(p.whatsapp_phone || p.phone).numero : null }))
    .filter(p => p.numero || p.fcm_token)
    .slice(0, 15);
  if (!alvos.length) return 0;
  if (!(await reservarAviso(cl.store, dia, `lembrete_${momento}:${cl.id}`))) return 0;

  const loja = await nomeDaLoja(cl.store);
  const push = pushDoLembrete({ titulo: cl.title, hora: prazo.hora, momento });
  // Em paralelo e com await: numa serverless o que fica pendente morre.
  await Promise.allSettled(alvos.flatMap(p => [
    p.fcm_token && (async () => admin.messaging().send({
      token: p.fcm_token, notification: push, data: { url: '/funcionario' },
      apns: { payload: { aps: { sound: 'default', badge: 1 } } },
    }))().catch(e => console.error('[Lembrete do checklist] push:', e.message)),
    p.numero && enviarWhatsapp({
      telefone: p.numero,
      texto: textoDoLembrete({ nome: p.name, titulo: cl.title, hora: prazo.hora, tarefa: prazo.tarefa, loja, momento }),
      contexto: 'Lembrete do checklist', loja: cl.store,
    }),
  ].filter(Boolean)));
  return alvos.length;
}

/** A coluna permissions é TEXT e já foi gravada com JSON dentro de JSON. */
function lerPermissoes(bruto) {
  try {
    let p = bruto;
    for (let i = 0; i < 2 && typeof p === 'string'; i++) p = JSON.parse(p);
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch {
    return {};
  }
}

/**
 * O que aparece na tela simples de cada funcionário. Douglas, 22/10/2026: "no
 * cadastro da equipe eu tenho que conseguir selecionar o que aparece para
 * aquele funcionário e o que não". Cada seção vem ligada (era o que todo mundo
 * via até aqui); o gestor desliga o que não serve. A entrada e saída de
 * estoque (perm_estoque) é o contrário: começa desligada.
 */
const TELA_DO_FUNCIONARIO = ['tela_ponto', 'tela_checklists', 'tela_compras', 'tela_ocorrencia', 'tela_descarte'];
function permissoesDoFuncionario(bruto) {
  const p = lerPermissoes(bruto);
  const saida = { perm_estoque: p.perm_estoque === true };
  for (const chave of TELA_DO_FUNCIONARIO) saida[chave] = p[chave] !== false;
  return saida;
}

/**
 * Quem lança entrada e saída de estoque: dono, gestor e master sempre; o
 * funcionário só com "perm_estoque" ligada no cadastro dele. É a gerente que
 * usa a tela simples do funcionário e só precisa do estoque, sem o painel do
 * gestor (pedido da Pet Nature, 16/10/2026). Lida do banco e não do token:
 * desligar a permissão vale na hora.
 */
async function podeMovimentarEstoque(authUser) {
  if (!authUser) return false;
  if (['admin', 'master', 'gestor'].includes(authUser.role)) return true;
  if (authUser.role !== 'funcionario') return false;
  const { rows } = await pool.query('SELECT permissions FROM users WHERE id = $1', [authUser.id]);
  return lerPermissoes(rows[0]?.permissions).perm_estoque === true;
}

async function enviarWhatsapp({ telefone, texto, contexto = 'WhatsApp', instancia, loja }) {
  if (loja && !instancia) {
    const daLoja = await instanciaDaLoja(loja);
    if (daLoja) {
      const { comFalha, ...gateway } = daLoja;
      const r = await enviarWhatsappPor({ telefone, texto, contexto: `${contexto} · WhatsApp da loja`, ...gateway });
      if (r.ok) {
        if (comFalha) await marcarConexaoDaLoja(loja, { ultimaFalhaEm: null, ultimaFalha: null, ultimaFalhaPara: null });
        return { ...r, pelaLoja: true };
      }
      // Instância fechada ou apagada no servidor: a tela passa a mostrar
      // "desconectado" e o aviso tenta o número do sistema (se ainda vale).
      if (r.status === 404 || /closed|not.?open|not.?connected|does not exist|n[ãa]o existe|disconnect/i.test(r.detalhe || '')) {
        await marcarConexaoDaLoja(loja, { conectado: false, desconectadoEm: new Date().toISOString() });
      } else {
        // A sessão pode dizer "open" e mesmo assim não entregar nada (Pet Nature,
        // 20–22/10/2026: "Conectado" na tela e os avisos parados). A falha fica
        // gravada para a tela Notificações mostrar, em vez de silêncio.
        await marcarConexaoDaLoja(loja, { ultimaFalhaEm: new Date().toISOString(), ultimaFalha: r.motivo || null, ultimaFalhaPara: numeroWhatsapp(telefone).numero || null });
      }
      if (!centralCobreLojas()) return r;
    } else if (!centralCobreLojas()) {
      const motivo = 'O WhatsApp da loja não está conectado. Conecte em Notificações › WhatsApp da loja.';
      console.error(`[${contexto}] ${motivo} (${loja})`);
      return { ok: false, motivo };
    }
  }
  return enviarWhatsappPor({
    telefone, texto, contexto,
    evoUrl: process.env.EVOLUTION_API_URL,
    evoKey: process.env.EVOLUTION_API_KEY,
    evoInstance: instancia || process.env.EVOLUTION_INSTANCE || 'firecheck',
  });
}

async function enviarWhatsappPor({ telefone, texto, contexto, evoUrl, evoKey, evoInstance }) {
  if (evoInstance === instanciaDoSistema() && !sistemaEnvia()) {
    const motivo = 'O WhatsApp do sistema não envia mensagens.';
    console.log(`[${contexto}] ${motivo}`);
    return { ok: false, motivo };
  }

  if (!evoUrl || !evoKey) {
    const motivo = 'A integração de WhatsApp não está configurada no servidor (EVOLUTION_API_URL/EVOLUTION_API_KEY).';
    console.error(`[${contexto}] ${motivo}`);
    return { ok: false, motivo };
  }

  const { numero, motivo: motivoNumero } = numeroWhatsapp(telefone);
  if (!numero) {
    console.error(`[${contexto}] ${motivoNumero}`);
    return { ok: false, motivo: motivoNumero };
  }

  try {
    const resp = await fetch(`${evoUrl}/message/sendText/${evoInstance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: evoKey },
      body: JSON.stringify({ number: numero, text: texto }),
      // Sem teto, um gateway lento segurava a resposta ao usuário até o limite da
      // função (o app via erro e reenviava). 15 s e o envio vira falha registrada.
      signal: AbortSignal.timeout(15000),
    });

    const bruto = await resp.text();
    let corpo = null;
    try { corpo = JSON.parse(bruto); } catch { /* a Evolution nem sempre devolve JSON no erro */ }

    if (!resp.ok) {
      const detalhe = corpo?.response?.message || corpo?.message || corpo?.error || bruto.slice(0, 300);
      const motivo = traduzirFalhaWhatsapp(resp.status, String(detalhe || ''), evoInstance);
      console.error(`[${contexto}] Evolution recusou o envio para ${numero} (HTTP ${resp.status}): ${detalhe}`);
      return { ok: false, motivo, status: resp.status, detalhe: String(detalhe || '') };
    }

    console.log(`[${contexto}] Enviado para ${numero}: ${corpo?.key?.id || 'ok'}`);
    return { ok: true, id: corpo?.key?.id || null, numero };
  } catch (e) {
    const motivo = `Não foi possível falar com o servidor de WhatsApp (${e.message}).`;
    console.error(`[${contexto}] ${motivo}`);
    return { ok: false, motivo };
  }
}

// ── A conexão do sistema está de pé? ───────────────────────────────────────
//
// Um WhatsApp derrubado — celular sem bateria, sessão expirada no servidor —
// devolve erro em cada envio, mas os envios são disparados e esquecidos, então
// o sintoma que chega é sempre "parou de notificar" sem data nem motivo.
// Perguntar o estado antes de tentar enviar transforma isso em uma frase.
async function estadoWhatsapp(qual) {
  const evoUrl = process.env.EVOLUTION_API_URL;
  const evoKey = process.env.EVOLUTION_API_KEY;
  const evoInstance = qual || process.env.EVOLUTION_INSTANCE || 'firecheck';
  if (!evoUrl || !evoKey) return { conhecido: false };
  try {
    const resp = await fetch(`${evoUrl}/instance/connectionState/${evoInstance}`, {
      headers: { apikey: evoKey },
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) {
      const detalhe = await resp.text().catch(() => '');
      return { conhecido: true, conectado: false, motivo: traduzirFalhaWhatsapp(resp.status, detalhe, evoInstance) };
    }
    const corpo = await resp.json().catch(() => null);
    const estado = corpo?.instance?.state || corpo?.state || '';
    if (estado && estado !== 'open') {
      return {
        conhecido: true,
        conectado: false,
        // Dizia "leia o QR Code de novo", que é o conserto do caso raro. `close`
        // quase sempre é socket perdido e volta com um restart — e o sistema já
        // tenta isso sozinho antes de mostrar qualquer coisa a alguém.
        motivo: `O WhatsApp do sistema está ${estado === 'connecting' ? 'reconectando' : 'desconectado'} no momento (estado: ${estado}).`,
      };
    }
    return { conhecido: true, conectado: true };
  } catch (e) {
    return { conhecido: true, conectado: false, motivo: `Não foi possível falar com o servidor de WhatsApp (${e.message}).` };
  }
}

// ── Religar a sessão sem passar pelo QR Code ────────────────────────────────
//
// `state: close` quase nunca quer dizer que a conta foi deslogada: o servidor
// da Evolution reiniciou, a conexão caiu, o processo perdeu o socket. Nesses
// casos as credenciais da sessão continuam salvas e um restart religa sozinho —
// ler o QR de novo só é necessário quando a sessão foi de fato invalidada, o
// que é raro.
//
// Como a versão da Evolution do outro lado não é conhecida, tenta os caminhos
// que as duas expõem, na ordem em que a v2 os prefere, e para no primeiro que
// responder. Depois espera e pergunta o estado de novo: quem decide se deu
// certo é a instância, não o código de resposta do restart.
async function reconectarWhatsapp(qual) {
  const evoUrl = process.env.EVOLUTION_API_URL;
  const evoKey = process.env.EVOLUTION_API_KEY;
  const inst = qual || process.env.EVOLUTION_INSTANCE || 'firecheck';
  if (!evoUrl || !evoKey) return { ok: false, motivo: 'A integração de WhatsApp não está configurada no servidor.' };

  // Um restart só, e então espera. A primeira versão disparava os três caminhos
  // em sequência sempre que o estado ainda não era 'open' depois de quatro
  // segundos — e como o restart de fato funciona, o que ela fazia era reiniciar
  // a conexão três vezes seguidas, cortando o handshake do WhatsApp toda vez
  // que ele começava. Nos logs isso aparecia como 'connecting' em todas as
  // tentativas, que é progresso sendo interrompido, não falha.
  //
  // A versão da Evolution do outro lado não é conhecida, então o próximo
  // caminho só entra quando o anterior foi *recusado* pelo servidor.
  const caminhos = [
    ['POST', `${evoUrl}/instance/restart/${inst}`],
    ['PUT', `${evoUrl}/instance/restart/${inst}`],
    ['GET', `${evoUrl}/instance/connect/${inst}`],
  ];

  let aceito = false;
  let ultimoErro = '';
  for (const [metodo, endereco] of caminhos) {
    try {
      const resp = await fetch(endereco, { method: metodo, headers: { apikey: evoKey } });
      if (resp.ok) { aceito = true; break; }
      ultimoErro = `HTTP ${resp.status}: ${(await resp.text().catch(() => '')).slice(0, 200)}`;
    } catch (e) {
      ultimoErro = e.message;
    }
  }

  if (!aceito) {
    console.error(`[Reconexão] o servidor recusou reiniciar "${inst}" — ${ultimoErro}`);
    return { ok: false, motivo: `O servidor recusou reiniciar a conexão "${inst}" (${ultimoErro}).` };
  }

  // Reconectar ao WhatsApp leva de poucos segundos a algumas dezenas. Pergunta
  // de três em três até responder, em vez de chutar um único tempo de espera.
  let estado = null;
  for (let i = 0; i < 7; i++) {
    await new Promise(r => setTimeout(r, 3000));
    estado = await estadoWhatsapp(inst);
    if (estado.conectado) {
      console.log(`[Reconexão] instância "${inst}" voltou em ${(i + 1) * 3}s.`);
      return { ok: true };
    }
  }

  // Parar em 'connecting' não é o mesmo que falhar: o restart foi aceito e a
  // sessão está subindo. Quem fica preso em 'connecting' passagem após
  // passagem é que foi deslogado de verdade, e aí sim precisa do QR Code.
  const subindo = String(estado?.motivo || '').includes('reconectando');
  console.warn(`[Reconexão] instância "${inst}" ${subindo ? 'ainda subindo após 21s' : 'não voltou'} — ${estado?.motivo || ''}`);
  return {
    ok: false,
    subindo,
    motivo: subindo
      ? `A conexão "${inst}" foi reiniciada e ainda está subindo. Se continuar assim na próxima verificação, a sessão foi deslogada no aparelho e aí sim precisa ler o QR Code.`
      : `A instância "${inst}" não religou (${estado?.motivo || 'estado desconhecido'}).`,
  };
}

// Resposta guardada por três minutos. O painel pergunta o estado a cada
// carregamento e não faz sentido bater na Evolution a cada F5 de cada lojista;
// três minutos é curto o bastante para a faixa sumir logo depois de reconectar.
let cacheEstadoWa = { quando: 0, valor: null };

async function estadoWhatsappComCache() {
  const agora = Date.now();
  if (cacheEstadoWa.valor && agora - cacheEstadoWa.quando < 180000) return cacheEstadoWa.valor;
  const valor = await estadoWhatsapp();
  cacheEstadoWa = { quando: agora, valor };
  return valor;
}

// ── WhatsApp da loja marcado "desconectado": confere de verdade ──────────────
//
// Um envio que falha com "closed"/"not connected" marca a loja como
// desconectada, e daí em diante nenhum aviso tenta sair — até o dono abrir a aba
// Notificações. Quase sempre era socket perdido no servidor (a sessão segue
// válida): a Pizzaria 17 ficou de 07/12 a 10/12/2026 sem nenhum alerta. A cada
// rodada do cron, pergunta o estado: aberta → volta a "conectado"; fechada →
// um restart por dia (sem QR Code), e a rodada seguinte confere.
async function conferirWhatsappDasLojas(dia) {
  const { evoUrl, evoKey } = gatewayDasLojas();
  if (!evoUrl || !evoKey) return;
  const { rows } = await pool.query(
    `SELECT store, whatsapp_loja FROM users
      WHERE role IN ('admin', 'master') AND whatsapp_loja IS NOT NULL
        AND whatsapp_loja->>'instancia' IS NOT NULL AND whatsapp_loja->>'conectado' = 'false'
        AND COALESCE(whatsapp_loja->>'desconectadoEm', '') > $1`,
    [new Date(Date.now() - 30 * 86400000).toISOString()]
  );
  await Promise.all(rows.map(async ({ store, whatsapp_loja }) => {
    const { instancia } = lerJson(whatsapp_loja, {}) || {};
    try {
      const r = await fetch(`${evoUrl}/instance/connectionState/${instancia}`, { headers: { apikey: evoKey }, signal: AbortSignal.timeout(10000) });
      if (r.status === 404) return; // apagada no servidor: só um QR novo resolve
      const c = await r.json().catch(() => null);
      const estado = c?.instance?.state || c?.state || '';
      if (estado === 'open') {
        await marcarConexaoDaLoja(store, { conectado: true, desconectadoEm: null });
        console.log(`[WhatsApp da loja] ${store}: a instância ${instancia} estava aberta; volta a enviar.`);
      } else if (await reservarAviso(store, dia, 'religar_whatsapp_loja')) {
        await fetch(`${evoUrl}/instance/restart/${instancia}`, { method: 'POST', headers: { apikey: evoKey }, signal: AbortSignal.timeout(10000) }).catch(() => null);
        console.warn(`[WhatsApp da loja] ${store}: instância ${instancia} em "${estado || '?'}"; restart pedido.`);
      }
    } catch (e) {
      console.error(`[WhatsApp da loja] ${store}: não consegui conferir a conexão:`, e.message);
    }
  }));
}

// ── O sistema avisa quando o próprio WhatsApp cai ─────────────────────
//
// Enquanto a conexão estava fora do ar, nenhum alerta saía e nada no sistema
// registrava isso: a falha só aparecia dias depois, na voz de um cliente
// dizendo que "parou de notificar". Como o aviso não pode sair pelo canal que
// caiu, ele vai pela instância de suporte, que é outro número.
//
// Roda de carona no cron que já existe, no máximo uma vez a cada seis horas.
async function vigiarConexaoWhatsapp() {
  const suporte = process.env.EVOLUTION_SUPPORT_INSTANCE || 'evopdv';
  const principal = process.env.EVOLUTION_INSTANCE || 'firecheck';
  if (suporte === principal) return; // sem canal independente, o aviso não sai
  if (!sistemaEnvia()) return; // desligado de propósito: nem religar nem alarmar

  let conexao = await estadoWhatsapp();
  console.log(`[Vigia da conexao] instância "${principal}": ${conexao.conectado ? 'conectada' : (conexao.motivo || 'estado desconhecido')}`);
  if (!conexao.conhecido || conexao.conectado) return;

  // Antes de acusar queda, tenta religar. A maioria dos `close` é socket
  // perdido, não sessão deslogada, e volta com um restart — sem QR Code e sem
  // ninguém precisar saber que caiu. Só o que não volta vira alarme.
  //
  // As duas juntas: elas moram no mesmo servidor e caem juntas, e religar
  // em sequência dobraria os vinte e um segundos de espera de cada uma.
  const estadoSuporte = await estadoWhatsapp(suporte);
  const [religou] = await Promise.all([
    reconectarWhatsapp(principal),
    estadoSuporte.conectado ? Promise.resolve({ ok: true }) : reconectarWhatsapp(suporte),
  ]);
  if (religou.ok) {
    console.log(`[Vigia da conexao] instância "${principal}" religada sozinha.`);
    return;
  }

  // Reiniciada e ainda subindo não é queda: o socket pode fechar o handshake
  // a qualquer segundo. Alarmar aqui encheria o WhatsApp de falso positivo a
  // cada meia hora. A próxima passagem confere de novo, e aí sim.
  if (religou.subindo) {
    console.log(`[Vigia da conexao] "${principal}" reiniciada e ainda subindo; confere de novo na próxima passagem.`);
    return;
  }

  conexao = await estadoWhatsapp();
  if (conexao.conectado) return;

  try {
    // A janela de silêncio conta a partir de um aviso que **chegou**. Na
    // estreia deste vigia o carimbo era gravado antes do envio: a mensagem
    // falhou por falta de telefone e mesmo assim comprou seis horas de
    // silêncio, com a instância caida o tempo inteiro. Um alerta que nunca
    // saiu não pode contar como alerta dado.
    const { rows: ultimo } = await pool.query(
      "SELECT 1 FROM avisos_sistema WHERE chave = 'whatsapp_fora' AND ultimo_envio > NOW() - INTERVAL '6 hours'"
    );
    if (ultimo.length > 0) return; // já avisado há pouco, e daquela vez chegou

    const { rows: masters } = await pool.query(
      "SELECT name, phone, whatsapp_phone FROM users WHERE role = 'master' LIMIT 1"
    );

    // O número de suporte como último recurso. Na primeira vez que este aviso
    // teve algo para dizer — a instância caiu de verdade — ele parou em
    // "Nenhum telefone cadastrado", porque a conta master não tem telefone.
    // Um alerta que depende de um campo opcional estar preenchido não é alerta.
    const foneMaster =
      masters[0]?.whatsapp_phone ||
      masters[0]?.phone ||
      process.env.SUPORTE_WHATSAPP ||
      '22998851680';

    const entregue = await enviarWhatsapp({
      telefone: foneMaster,
      texto:
        `⚠️ *FireCheck — o WhatsApp do sistema está fora do ar*\n\n` +
        `${conexao.motivo}\n\n` +
        `Enquanto isso, nenhum cliente recebe alerta de checklist, ponto, ocorrência ou descarte.\n` +
        `Reconecte a instância *${principal}* na Evolution.`,
      contexto: 'Vigia da conexao',
      instancia: suporte,
    });

    if (!entregue.ok) {
      // Sem carimbo: a próxima passagem tenta de novo em meia hora.
      console.error(`[Vigia da conexao] o aviso NÃO foi entregue pela instância "${suporte}": ${entregue.motivo}`);
      return;
    }

    await pool.query(
      "INSERT INTO avisos_sistema (chave, ultimo_envio) VALUES ('whatsapp_fora', NOW()) "
      + 'ON CONFLICT (chave) DO UPDATE SET ultimo_envio = NOW()'
    );
    console.log(`[Vigia da conexao] aviso entregue em ${foneMaster} pela instância "${suporte}".`);
  } catch (e) {
    console.error('[Vigia da conexao] falhou:', e.message);
  }
}

// ── O que o erro do Gemini quer dizer ─────────────────────────────
//
// A pastilha "IA Offline" no painel não diz o que fazer, e o motivo vinha
// cortado no meio da URL da API. Cada uma destas falhas tem um conserto
// diferente, e nenhum deles é "esperar".
function diagnosticoGemini(mensagem) {
  const m = String(mensagem || '').toLowerCase();
  // Crédito acabado e cota atingida chegam os dois como 429, e são problemas
  // opostos: um espera até amanhã, o outro não resolve sozinho nunca.
  if (m.includes('prepayment credits are depleted') || m.includes('billing') || m.includes('credits are depleted')) {
    return 'Os créditos pré-pagos do Gemini acabaram. Isso não se renova sozinho: recarregue o projeto em ai.studio/projects para a IA voltar.';
  }
  if (m.includes('429') || m.includes('quota') || m.includes('resource_exhausted') || m.includes('rate limit')) {
    return 'Cota do Gemini atingida por agora. Ela se renova sozinha, mas para não parar de novo o projeto precisa de um limite maior.';
  }
  if (m.includes('api key not valid') || m.includes('api_key_invalid') || m.includes('400 bad request') && m.includes('key')) {
    return 'A chave do Gemini foi recusada. Ela pode ter sido revogada ou trocada — gere outra e atualize GEMINI_API_KEY na Vercel.';
  }
  if (m.includes('401') || m.includes('403') || m.includes('permission') || m.includes('unauthenticated')) {
    return 'A chave do Gemini não tem permissão para este modelo, ou a API não está habilitada no projeto do Google Cloud.';
  }
  if (m.includes('404') || m.includes('not found') || m.includes('is not found for api version')) {
    return 'O modelo gemini-2.5-flash não existe mais para esta chave. Trocar o nome do modelo resolve.';
  }
  if (m.includes('503') || m.includes('overloaded') || m.includes('unavailable')) {
    return 'O Gemini está sobrecarregado no momento. Costuma voltar sozinho em minutos.';
  }
  return `O Gemini recusou a chamada: ${String(mensagem || '').slice(0, 220)}`;
}

// A Evolution responde em inglês e por código HTTP. Quem lê a mensagem é o
// lojista, no painel — então cada falha que ele pode resolver sozinho ganha
// nome e caminho.
function traduzirFalhaWhatsapp(status, detalhe, instancia) {
  const d = detalhe.toLowerCase();
  if (status === 401 || status === 403 || d.includes('unauthorized')) {
    return 'O servidor de WhatsApp recusou a credencial do FireCheck. Fale com o suporte.';
  }
  if (status === 404 || d.includes('does not exist') || d.includes('not found')) {
    return `A conexão de WhatsApp do sistema ("${instancia}") não existe no servidor da Evolution. Ela precisa ser criada — aí sim com leitura de QR Code.`;
  }
  if (d.includes('connecting') || d.includes('close') || d.includes('disconnected') || d.includes('not connected')) {
    return 'O WhatsApp do sistema está desconectado no momento.';
  }
  if (d.includes('exists') || d.includes('number') || d.includes('jid')) {
    return 'Esse número não foi encontrado no WhatsApp. Confira o DDD e o dígito 9.';
  }
  return `O servidor de WhatsApp recusou o envio (erro ${status}).`;
}


// ── Disparo de Boas-Vindas Trial via WhatsApp de Suporte (22998851680) ──
async function sendTrialWelcomeMessage(userPhone, userName, userStore) {
  if (!userPhone) return { success: false, reason: 'Telefone não informado' };
  
  const cleanPhone = userPhone.replace(/\D/g, '');
  const fullPhone = numeroWhatsapp(cleanPhone).numero || cleanPhone;
  const firstName = (userName || '').split(' ')[0] || 'Cliente';
  const storeName = userStore || 'sua loja';

  const welcomeMsg = `👋 *Olá, ${firstName}! Tudo bem?*\n\n` +
    `Seja muito bem-vindo(a) ao período de teste do *FireCheck*! 🚀\n\n` +
    `Meu nome é *Douglas* e sou o atendente responsável por te ajudar e tirar todas as suas dúvidas nesse período de adaptação para a sua loja (*${storeName}*). O que você precisar, é só falar comigo por aqui! 💬\n\n` +
    `💡 *Lembrando:* somos os próprios desenvolvedores do sistema e estamos sempre melhorando o FireCheck com o seu feedback. Qualquer sugestão ou oportunidade de melhoria, pode falar comigo!\n\n` +
    `Estou à disposição para te ajudar a configurar tudo! FireCheck 🔥`;

  const evoUrl = process.env.EVOLUTION_API_URL;
  const evoKey = process.env.EVOLUTION_API_KEY;
  // A instância do número de suporte 22998851680 na Evolution API chama-se 'evopdv'
  const evoInstance = process.env.EVOLUTION_SUPPORT_INSTANCE || 'evopdv';


  if (!evoUrl || !evoKey) {
    console.log(`[WhatsApp Suporte] API não configurada. Mensagem de boas-vindas não enviada para ${fullPhone}`);
    return { success: false, reason: 'Evolution API não configurada' };
  }

  try {
    const response = await fetch(`${evoUrl}/message/sendText/${evoInstance}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'apikey': evoKey },
      body: JSON.stringify({ number: fullPhone, text: welcomeMsg }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json();
    console.log(`[WhatsApp Suporte] Boas-vindas enviada para ${fullPhone} (instância: ${evoInstance}):`, data?.key?.id || 'ok');
    return { success: true, data };
  } catch (e) {
    console.error(`[WhatsApp Suporte] Falha ao enviar para ${fullPhone}:`, e.message);
    return { success: false, error: e.message };
  }
}


// ── Função de Reset de Cota ─────────────────────────────────────
async function checkAndResetQuota(pool, userId, quotaResetDate) {
  if (quotaResetDate && new Date(quotaResetDate) < new Date()) {
    const nextReset = new Date();
    nextReset.setDate(nextReset.getDate() + 30);
    await pool.query('UPDATE users SET checklists_used = 0, ai_creations_used = 0, upgrade_alert_sent = FALSE, quota_reset_date = $1 WHERE id = $2', [nextReset, userId]);
    return true;
  }
  return false;
}

// A escala do funcionário é lida do banco UMA vez e o dia é calculado em
// memória (jornadaNoDia). Antes eram três consultas por dia: o banco de horas
// de um mês para a equipe inteira viraria centenas de idas ao Neon.
async function carregarEscalaDoFuncionario(pool, userId) {
  const { rows: users } = await pool.query('SELECT store, schedule_id, ponto_hora_entrada, ponto_hora_saida, ponto_tolerancia, ponto_last_worked_day FROM users WHERE id = $1', [userId]);
  if (users.length === 0) return null;
  const user = users[0];
  let schedule = null;
  let weekdays = [];
  if (user.schedule_id) {
    const { rows: schedules } = await pool.query('SELECT * FROM work_schedules WHERE id = $1', [user.schedule_id]);
    if (schedules.length > 0) {
      schedule = schedules[0];
      ({ rows: weekdays } = await pool.query('SELECT * FROM schedule_weekdays WHERE schedule_id = $1', [schedule.id]));
    }
  }
  let admin = null;
  if (!schedule && !(user.ponto_hora_entrada && user.ponto_hora_saida)) {
    const { rows: admins } = await pool.query("SELECT ponto_hora_entrada, ponto_hora_saida, ponto_tolerancia FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master') LIMIT 1", [user.store]);
    admin = admins[0] || null;
  }
  await garantirHistoricoDeEscala(pool);
  const { rows: historico } = await pool.query(
    "SELECT to_char(valido_ate, 'YYYY-MM-DD') AS valido_ate, escala FROM ponto_escala_historico WHERE user_id = $1 ORDER BY valido_ate", [userId]);
  return { user, schedule, weekdays, admin, historico };
}

// ── Escala com data de início ─────────────────────────────────────────────────
//
// A Pet Nature perguntou (29/11/2026): "se eu alterar o turno, os dias passados
// mudam?". Mudavam: o banco de horas era sempre calculado com a escala atual.
// Cada linha guarda a escala que valia ATÉ `valido_ate` (esse dia já é da nova).
let historicoDeEscalaPronto = false;
async function garantirHistoricoDeEscala(pool) {
  if (historicoDeEscalaPronto) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ponto_escala_historico (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      store VARCHAR(255),
      valido_ate DATE NOT NULL,
      escala JSONB NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  historicoDeEscalaPronto = true;
}

/** O dia em que a mudança passa a valer: o escolhido na tela ou hoje (São Paulo). */
function diaDeInicioDaEscala(valor) {
  const v = String(valor || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v))) return v;
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

/** Desde quando uma troca de escala ainda é "a última troca" que dá para remarcar (30 dias atrás). */
function inicioDaJanelaDeTroca() {
  const d = new Date(Date.parse(diaDeInicioDaEscala() + 'T12:00:00Z') - 30 * 864e5);
  return d.toISOString().slice(0, 10);
}

/**
 * Antes de mudar a escala de alguém, guarda a que valia até `inicio`. Quem não
 * tinha escala não ganha histórico: a primeira escala vale para tudo, como sempre.
 */
async function guardarEscalaAnterior(pool, userId, store, inicio, soAData = false) {
  const atual = await carregarEscalaDoFuncionario(pool, userId);
  if (!atual) return;
  // Já havia uma troca marcada para essa data ou depois: o que vale antes de
  // `inicio` é a linha dela, só que agora ela termina em `inicio`.
  // Salvou de novo sem mexer no horário, só na data: quem muda é a data da troca
  // feita hoje. Dany Vet (14/12): trocou 44h→42h com a data de hoje e, ao pôr o
  // dia 16, a escala nova (42h) foi guardada como se fosse a antiga.
  //
  // E a troca pode ser de ontem: a Dany (15/12) trocou no dia 14 e, ao pôr o dia
  // 16 no dia 15, nada mudava (só se olhava troca de hoje em diante). Vale a
  // ÚLTIMA troca feita nos últimos 30 dias — a mesma janela que a tela usa para
  // abrir com a data salva (troca_desde). Troca mais antiga que isso não se mexe:
  // salvar sem mudar nada numa escala trocada há meses não reescreve o passado.
  const historico = atual.historico || [];
  let posterior;
  if (soAData) {
    const ultima = historico[historico.length - 1];
    const penultima = historico[historico.length - 2];
    posterior = ultima && ultima.valido_ate >= inicioDaJanelaDeTroca() ? ultima : null;
    if (!posterior || (penultima && inicio <= penultima.valido_ate)) return;
  } else {
    posterior = historico.find(h => h.valido_ate >= inicio);
  }
  if (posterior) {
    await pool.query('DELETE FROM ponto_escala_historico WHERE user_id = $1 AND valido_ate > $2', [userId, posterior.valido_ate]);
    await pool.query('UPDATE ponto_escala_historico SET valido_ate = $3 WHERE user_id = $1 AND valido_ate = $2', [userId, posterior.valido_ate, inicio]);
    return;
  }
  if (!atual.schedule) return;
  const { ponto_hora_entrada, ponto_hora_saida, ponto_tolerancia, ponto_last_worked_day } = atual.user;
  await pool.query('INSERT INTO ponto_escala_historico (user_id, store, valido_ate, escala) VALUES ($1, $2, $3, $4)', [
    userId, store, inicio,
    JSON.stringify({ schedule: atual.schedule, weekdays: atual.weekdays, ficha: { ponto_hora_entrada, ponto_hora_saida, ponto_tolerancia, ponto_last_worked_day } }),
  ]);
}

/** O mesmo para todo mundo que usa a escala que vai mudar ou ser apagada. */
async function guardarEscalaDeQuemUsa(pool, scheduleId, store, inicio, soAData = false) {
  const { rows } = await pool.query(
    'SELECT u.id, u.store FROM users u JOIN work_schedules w ON w.id = u.schedule_id WHERE w.id = $1 AND LOWER(w.store) = LOWER($2)', [scheduleId, store]);
  for (const u of rows) await guardarEscalaAnterior(pool, u.id, u.store, inicio, soAData);
}

/** O horário que chegou da tela é o mesmo que está salvo? (então só a data mudou) */
function mesmaEscala(salva, diasSalvos, nova) {
  const t = v => String(v ?? '').slice(0, 5);
  const v = x => String(x ?? '');
  for (const c of ['hora_entrada', 'hora_saida', 'intervalo_inicio', 'intervalo_fim']) if (t(salva[c]) !== t(nova[c])) return false;
  for (const c of ['type', 'tolerancia', 'cycle_work_days', 'cycle_off_days', 'saturday_active', 'sunday_active']) if (v(salva[c]) !== v(nova[c])) return false;
  const novos = Array.isArray(nova.weekdays) ? nova.weekdays : [];
  if (novos.length !== diasSalvos.length) return false;
  return novos.every(n => {
    const s = diasSalvos.find(d => Number(d.weekday) === Number(n.weekday));
    return s && (s.is_workday !== false) === (n.is_workday !== false)
      && ['hora_entrada', 'hora_saida', 'intervalo_inicio', 'intervalo_fim'].every(c => t(s[c]) === t(n[c]));
  });
}

function jornadaNoDia(escala, date) {
  const dia = date instanceof Date
    ? date.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
    : String(date).slice(0, 10);
  const antiga = (escala.historico || []).find(h => dia < h.valido_ate)?.escala;
  const doDia = antiga
    ? { ...escala, user: { ...escala.user, ...antiga.ficha }, schedule: antiga.schedule, weekdays: antiga.weekdays }
    : escala;
  return { ...jornadaDaEscala(doDia, date), temEscala: !!doDia.schedule };
}

function jornadaDaEscala({ user, schedule, weekdays, admin }, date) {
  if (schedule) {
    // O parâmetro chega ora como Date, ora como texto 'YYYY-MM-DD'.
    // Para o texto, lê as partes direto: new Date('2026-08-23') é meia-noite UTC
    // e em UTC-3 getDay() devolveria o dia anterior.
    // Date vira ANTES o dia 'YYYY-MM-DD' de São Paulo: com getDay() direto
    // (UTC na Vercel), a batida das 22h caía na escala de AMANHÃ — saída de
    // sexta 22:10 era cobrada contra o horário de sábado.
    const texto = date instanceof Date
      ? date.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
      : String(date).slice(0, 10);
    // 12x36: a escala não tem dias da semana; trabalha-se em dias alternados a
    // partir do "último dia trabalhado" da ficha. A regra mora AQUI para valer em
    // todo lugar que pergunta "hoje é dia de trabalho?" (cron de ausência, aviso
    // de atraso na batida, tela do ponto), e não só no banco de horas.
    if (schedule.type === '12x36') {
      const base = user.ponto_last_worked_day
        ? new Date(user.ponto_last_worked_day).toISOString().slice(0, 10) : null;
      const diff = base ? Math.round((Date.parse(texto) - Date.parse(base)) / 86400000) : 0;
      return {
        isWorkday: !base || Math.abs(diff) % 2 === 0,
        horaEntrada: schedule.hora_entrada, horaSaida: schedule.hora_saida,
        intervaloInicio: schedule.intervalo_inicio, intervaloFim: schedule.intervalo_fim,
        tolerancia: schedule.tolerancia,
        semBase12x36: !base
      };
    }
    const [aa, mm, dd] = texto.split('-').map(Number);
    const jsDay = (aa && mm && dd) // 0 = domingo
      ? new Date(Date.UTC(aa, mm - 1, dd)).getUTCDay()
      : new Date(date).getDay();
    const weekdayIndex = jsDay === 0 ? 7 : jsDay;
    // A tela grava domingo como 0 (convenção do JavaScript), mas esta consulta
    // procurava só por 7: a linha de domingo nunca era encontrada e o dia caía
    // no tratamento de folga, mesmo quando o gestor o marcava como trabalho.
    // Aceita os dois índices (e, havendo os dois, fica com o 7, como antes).
    const indicesDoDia = jsDay === 0 ? [0, 7] : [jsDay];
    const wd = (weekdays || [])
      .filter(w => indicesDoDia.includes(Number(w.weekday)))
      .sort((a, b) => Number(b.weekday) - Number(a.weekday))[0];

    if (wd) {
      if (!wd.is_workday) return { isWorkday: false };
      return {
        isWorkday: true,
        horaEntrada: wd.hora_entrada || schedule.hora_entrada,
        horaSaida: wd.hora_saida || schedule.hora_saida,
        intervaloInicio: wd.intervalo_inicio || schedule.intervalo_inicio,
        intervaloFim: wd.intervalo_fim || schedule.intervalo_fim,
        tolerancia: schedule.tolerancia
      };
    }
    if (weekdayIndex === 6 && !schedule.saturday_active) return { isWorkday: false };
    if (weekdayIndex === 7 && !schedule.sunday_active) return { isWorkday: false };
    return {
      isWorkday: true,
      horaEntrada: schedule.hora_entrada,
      horaSaida: schedule.hora_saida,
      intervaloInicio: schedule.intervalo_inicio,
      intervaloFim: schedule.intervalo_fim,
      tolerancia: schedule.tolerancia
    };
  }

  if (user.ponto_hora_entrada && user.ponto_hora_saida) {
     return {
       isWorkday: true,
       horaEntrada: user.ponto_hora_entrada,
       horaSaida: user.ponto_hora_saida,
       tolerancia: user.ponto_tolerancia || 15
     };
  }

  if (admin) {
    return {
       isWorkday: true,
       horaEntrada: admin.ponto_hora_entrada || '08:00',
       horaSaida: admin.ponto_hora_saida || '18:00',
       tolerancia: admin.ponto_tolerancia || 15
    };
  }

  return { isWorkday: true, horaEntrada: '08:00', horaSaida: '18:00', tolerancia: 15 };
}

async function getEmployeeScheduleForDay(pool, userId, date) {
  const escala = await carregarEscalaDoFuncionario(pool, userId);
  if (!escala) return { isWorkday: true };
  return jornadaNoDia(escala, date);
}

// ── Ponto: abonos (atestado, falta justificada, folga compensada) e feriados ──
//
// A Pet Nature perguntou onde lançar o atestado e o feriado: até aqui não havia
// lugar, e o dia virava "falta" no espelho. Uma linha por lançamento; user_id
// NULL é feriado da loja inteira. data_fim cobre o atestado de vários dias.
let abonosProntos = false;
async function garantirAbonosDePonto() {
  if (abonosProntos) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ponto_abonos (
      id SERIAL PRIMARY KEY,
      store VARCHAR(255) NOT NULL,
      user_id INTEGER,
      user_name VARCHAR(255),
      tipo VARCHAR(30) NOT NULL,
      data DATE NOT NULL,
      data_fim DATE,
      observacao TEXT,
      arquivo_url TEXT,
      criado_por TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS idx_ponto_abonos_loja_data ON ponto_abonos(store, data)');
  abonosProntos = true;
}

const minutosDoRelogio = (hhmm) => {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/** Minutos que a escala espera no dia: entrada→saída menos o almoço. */
function minutosEsperadosDaJornada(j) {
  if (!j || !j.isWorkday) return 0;
  const ent = minutosDoRelogio(j.horaEntrada);
  const sai = minutosDoRelogio(j.horaSaida);
  if (ent === null || sai === null) return 0;
  let total = sai - ent;
  if (total <= 0) total += 24 * 60; // turno que vira a meia-noite (ex.: 19:00 às 07:00)
  const ini = minutosDoRelogio(j.intervaloInicio);
  const fim = minutosDoRelogio(j.intervaloFim);
  if (ini !== null && fim !== null && fim > ini) total -= (fim - ini);
  return Math.max(0, total);
}

/** Dias 'YYYY-MM-DD' de inicio a fim, inclusive. */
function diasEntre(inicio, fim) {
  const dias = [];
  const [a1, m1, d1] = inicio.split('-').map(Number);
  const [a2, m2, d2] = fim.split('-').map(Number);
  for (let t = Date.UTC(a1, m1 - 1, d1); t <= Date.UTC(a2, m2 - 1, d2); t += 86400000) {
    dias.push(new Date(t).toISOString().slice(0, 10));
  }
  return dias;
}

const somarDias = (dia, n) => {
  const [a, m, d] = dia.split('-').map(Number);
  return new Date(Date.UTC(a, m - 1, d + n)).toISOString().slice(0, 10);
};

/**
 * Início do período de fechamento que contém `hoje`.
 * 'ultimo_dia' e 'dia_1' fecham o mês do calendário (1 ao último dia).
 * 'dia_N' (N > 1) fecha no dia N: o período vai do dia N+1 do mês anterior
 * até o dia N — é como a folha "fecha dia 20" costuma funcionar.
 */
function inicioDoPeriodoDeFechamento(fechamentoDia, hoje) {
  const [a, m, d] = hoje.split('-').map(Number);
  const n = Number(String(fechamentoDia || '').replace('dia_', ''));
  if (!Number.isInteger(n) || n <= 1 || n > 28) return `${hoje.slice(0, 7)}-01`;
  if (d > n) return new Date(Date.UTC(a, m - 1, n + 1)).toISOString().slice(0, 10);
  return new Date(Date.UTC(a, m - 2, n + 1)).toISOString().slice(0, 10);
}

/**
 * Banco de horas de um período, dia a dia, por funcionário.
 *
 * Horas trabalhadas = soma dos pares entrada→saída. Com quatro batidas
 * (entrada, saída almoço, volta do almoço, saída) o almoço fica de fora sozinho.
 * O par é casado em sequência, não por dia: quem entra 18h e sai 02h tem as
 * 8 horas contadas no dia da ENTRADA.
 *
 * Esperado = jornada da escala (entrada→saída menos o intervalo). Sem escala
 * vinculada não há o que esperar: o saldo sai nulo em vez de inventar 10 h/dia.
 * Atestado e feriado abonam a jornada. A falta justificada nova só justifica:
 * as horas não trabalhadas continuam no saldo, como na folga compensada.
 * Lançamentos antigos de falta justificada conservam o abono já registrado.
 * O dia de hoje, antes do horário de saída, fica "em andamento" e fora do saldo.
 */
async function calcularBancoDeHoras(pool, store, { userId, inicio, fim, tz }) {
  await garantirAbonosDePonto();
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: tz });
  const agoraMin = minutosDoRelogio(new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz }));
  const ultimoDia = fim > hoje ? hoje : fim;

  const { rows: pessoas } = userId
    ? await pool.query("SELECT id, name, role FROM users WHERE id = $1 AND LOWER(TRIM(store)) = LOWER(TRIM($2))", [userId, store])
    : await pool.query("SELECT id, name, role FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role IN ('funcionario', 'gestor', 'admin') ORDER BY name", [store]);

  // Um dia antes do início: a saída da madrugada do 1º dia fecha o turno da véspera.
  const { rows: batidas } = await pool.query(
    `SELECT id, user_id, type, notes, is_manual, edited_by,
            to_char(timestamp, 'YYYY-MM-DD') AS dia, to_char(timestamp, 'HH24:MI') AS hora,
            EXTRACT(EPOCH FROM timestamp)::float AS seg
       FROM ponto_records
      WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND timestamp::date BETWEEN $2 AND $3
        AND ($4::int IS NULL OR user_id = $4) AND desconsiderada IS NOT TRUE
      ORDER BY timestamp ASC`,
    [store, somarDias(inicio, -1), somarDias(ultimoDia, 1), userId || null]
  );
  const { rows: abonos } = await pool.query(
    `SELECT id, user_id, tipo, observacao, arquivo_url, to_char(data, 'YYYY-MM-DD') AS data,
            to_char(COALESCE(data_fim, data), 'YYYY-MM-DD') AS data_fim
       FROM ponto_abonos
      WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND data <= $3 AND COALESCE(data_fim, data) >= $2`,
    [store, inicio, ultimoDia]
  );
  // Feriados nacionais entram sozinhos (Lei 662/1949 e seguintes): antes, quem
  // não lançava o Natal à mão via o dia como falta de todo mundo. Os estaduais
  // e municipais continuam sendo lançados na aba de feriados.
  const { rows: [cfgPonto] } = await pool.query(
    "SELECT COALESCE(ponto_feriados_nacionais, TRUE) AS nacionais FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role = 'admin' LIMIT 1",
    [store]
  ).catch(() => ({ rows: [{ nacionais: true }] }));
  const nacionais = new Map();
  if (cfgPonto?.nacionais !== false) {
    for (let ano = Number(inicio.slice(0, 4)); ano <= Number(ultimoDia.slice(0, 4)); ano++) {
      for (const f of feriadosNacionais(ano)) nacionais.set(f.data, f.nome);
    }
  }
  const abonoDoDia = (uid, dia) =>
    abonos.find(a => a.user_id === uid && a.data <= dia && a.data_fim >= dia) ||
    abonos.find(a => a.user_id === null && a.tipo === 'feriado' && a.data <= dia && a.data_fim >= dia) ||
    (nacionais.has(dia) ? { id: null, user_id: null, tipo: 'feriado', observacao: nacionais.get(dia), arquivo_url: null, nacional: true } : null);

  // A primeira batida de cada um: antes dela a pessoa não usava o ponto (a loja
  // está começando, ou ela entrou depois) e o dia não é falta. A Pet Nature
  // começou a testar no meio de outubro e via o mês inteiro como falta.
  const { rows: primeiras } = await pool.query(
    `SELECT user_id, to_char(MIN(timestamp), 'YYYY-MM-DD') AS dia FROM ponto_records
      WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND ($2::int IS NULL OR user_id = $2) AND desconsiderada IS NOT TRUE GROUP BY user_id`,
    [store, userId || null]
  );
  const comecouEm = Object.fromEntries(primeiras.map(r => [r.user_id, r.dia]));

  const dias = inicio <= ultimoDia ? diasEntre(inicio, ultimoDia) : [];
  const resultado = [];
  for (const p of pessoas) {
    const minhas = batidas.filter(b => b.user_id === p.id);
    const primeiroDia = comecouEm[p.id] || null;
    if (!userId && p.role === 'admin' && !minhas.some(b => b.dia >= inicio && b.dia <= ultimoDia)) continue;
    const escala = await carregarEscalaDoFuncionario(pool, p.id);
    let temEscala = !!escala?.schedule;
    let teveEscala = temEscala;

    // Pares entrada→saída, em sequência. Turno de mais de 16 h é batida
    // esquecida, não jornada: o par não conta e o dia fica "incompleto".
    const trabalhadoPorDia = {};
    const paresPorDia = {}; // dia da entrada → [{ ini: minuto do dia da entrada, dur: minutos }]
    const incompletos = new Set();
    let aberta = null;
    for (const b of minhas) {
      if (b.type === 'entrada') {
        if (aberta) incompletos.add(aberta.dia);
        aberta = b;
      } else if (b.type === 'saida') {
        if (aberta && b.seg - aberta.seg <= 16 * 3600) {
          const duracao = Math.round((b.seg - aberta.seg) / 60);
          trabalhadoPorDia[aberta.dia] = (trabalhadoPorDia[aberta.dia] || 0) + duracao;
          (paresPorDia[aberta.dia] ||= []).push({ ini: aberta.seg, fim: b.seg }); // segundos de parede
        } else {
          incompletos.add(aberta ? aberta.dia : b.dia);
        }
        aberta = null;
      }
    }
    if (aberta && aberta.dia !== hoje) incompletos.add(aberta.dia);

    const linhas = [];
    const tot = { trabalhado: 0, esperado: 0, abonado: 0, saldo: 0, faltas: 0, diasAbonados: 0, incompletos: 0,
      extra50: 0, extra100: 0, noturno: 0, reducaoNoturna: 0, atraso: 0, intervaloSuprimido: 0, interjornada: 0, diasAcimaDoLimite: 0 };
    const semanasComFalta = new Set();
    const tolerancia = { porMarcacao: 5, diaria: 10 };
    let ultimaSaidaSeg = null;
    for (const dia of dias) {
      if (!primeiroDia || dia < primeiroDia) continue;
      // (a regra da escala 12x36 vive em jornadaNoDia)
      let jornada = escala ? jornadaNoDia(escala, dia) : { isWorkday: false };
      // 12x36 sem "último dia trabalhado" na ficha: sem a data base não se sabe
      // quais dias alternados são de trabalho, e o banco não inventa falta.
      if (jornada.semBase12x36) jornada = { ...jornada, isWorkday: false };
      temEscala = jornada.temEscala ?? !!escala?.schedule; // a escala que valia NAQUELE dia
      if (temEscala) teveEscala = true;
      const doDia = minhas.filter(b => b.dia === dia);
      let trabalhado = trabalhadoPorDia[dia] || 0;
      // Quem bate só entrada e saída (um par) não bate o almoço, e o par cobre o
      // intervalo da escala: o almoço não foi trabalhado. Sem isto, escala 08–17
      // com intervalo 12–13 e batida 08:00–17:00 dava 9 h trabalhadas contra 8 h
      // esperadas: +1 h de banco por dia, que ia para o espelho do contador. Com
      // quatro batidas (dois pares) o almoço já fica de fora sozinho.
      let intervaloDescontado = 0;
      // A apuração CLT recebe o par partido no intervalo da escala, senão o
      // almoço descontado aqui voltava como 1 h extra no saldo.
      let paresDaApuracao = paresPorDia[dia] || [];
      if (temEscala && jornada.isWorkday && (paresPorDia[dia] || []).length === 1) {
        const [par] = paresPorDia[dia];
        const iniMin = Math.floor(par.ini / 60) % 1440;
        const dur = Math.round((par.fim - par.ini) / 60);
        const iniAlmoco = minutosDoRelogio(jornada.intervaloInicio);
        const fimAlmoco = minutosDoRelogio(jornada.intervaloFim);
        if (iniAlmoco !== null && fimAlmoco !== null && fimAlmoco > iniAlmoco
          && iniMin <= iniAlmoco && iniMin + dur >= fimAlmoco) {
          intervaloDescontado = fimAlmoco - iniAlmoco;
          trabalhado -= intervaloDescontado;
          const meiaNoite = par.ini - (par.ini % 86400);
          paresDaApuracao = [{ ini: par.ini, fim: meiaNoite + iniAlmoco * 60 }, { ini: meiaNoite + fimAlmoco * 60, fim: par.fim }];
        }
      }
      // Turno que vira a meia-noite (ex.: 16:00 às 00:00) só acaba no dia seguinte:
      // hoje ele nunca terminou, e o de ontem segue correndo até a hora da saída.
      // Sem isto o dia de hoje entrava como falta, -8 h, antes de o turno começar.
      const saidaMin = minutosDoRelogio(jornada.horaSaida) ?? 24 * 60;
      const viraODia = saidaMin <= (minutosDoRelogio(jornada.horaEntrada) ?? -1);
      const emAndamento = jornada.isWorkday && agoraMin !== null && (viraODia
        ? dia === hoje || (dia === somarDias(hoje, -1) && agoraMin < saidaMin)
        : dia === hoje && agoraMin < saidaMin);
      const esperado = temEscala ? minutosEsperadosDaJornada(jornada) : 0;
      const abono = abonoDoDia(p.id, dia);
      const abonado = minutosAbonadosDoLancamento(abono, esperado);
      const falta = temEscala && esperado > 0 && doDia.length === 0 && !abono && !emAndamento;
      // Apuração CLT do dia: tolerância de 5/10 min (art. 58 §1º), hora noturna
      // reduzida (art. 73), intervalo do art. 71 e extra a 50% ou, em domingo de
      // descanso e feriado, a 100% (Súmula 146 do TST).
      const feriado = abono?.tipo === 'feriado';
      const domingoDeDescanso = new Date(`${dia}T12:00:00Z`).getUTCDay() === 0 && !jornada.isWorkday;
      const ap = apurarDia({
        pares: paresDaApuracao,
        jornada: jornada.isWorkday ? jornada : null,
        esperadoMin: temEscala ? esperado - abonado : 0,
        domingoOuFeriado: feriado || domingoDeDescanso,
        tolerancia,
      });
      const saldo = temEscala && !emAndamento ? ap.diferenca_min : null;
      // Descanso entre jornadas (art. 66): 11 h entre a última saída e a 1ª entrada.
      const primeiraEntrada = (paresPorDia[dia] || [])[0];
      const descanso = primeiraEntrada && ultimaSaidaSeg !== null ? Math.round((primeiraEntrada.ini - ultimaSaidaSeg) / 60) : null;
      const interjornadaFaltou = descanso !== null && descanso < 11 * 60 ? 11 * 60 - descanso : 0;
      if ((paresPorDia[dia] || []).length) ultimaSaidaSeg = paresPorDia[dia][paresPorDia[dia].length - 1].fim;
      linhas.push({
        data: dia,
        batidas: doDia.map(({ id, type, hora, notes, is_manual, edited_by }) => ({ id, type, hora, notes, is_manual, edited_by })),
        trabalhado_min: trabalhado,
        intervalo_descontado_min: intervaloDescontado,
        esperado_min: temEscala ? esperado : null,
        abonado_min: abonado,
        saldo_min: saldo,
        folga: temEscala && !jornada.isWorkday,
        falta,
        incompleto: incompletos.has(dia),
        em_andamento: emAndamento,
        trabalhado_clt_min: ap.trabalhado_min,
        noturno_min: ap.noturno_min,
        reducao_noturna_min: ap.reducao_noturna_min,
        extra50_min: temEscala ? ap.extra50_min : 0,
        extra100_min: temEscala || feriado || domingoDeDescanso ? ap.extra100_min : 0,
        atraso_min: temEscala && !falta ? ap.atraso_min : 0,
        intervalo_min: ap.intervalo_min,
        intervalo_suprimido_min: ap.intervalo_suprimido_min,
        interjornada_faltou_min: interjornadaFaltou,
        acima_do_limite_de_extra: temEscala && ap.acima_do_limite_de_extra,
        feriado_nome: feriado ? (abono.observacao || 'Feriado') : null,
        sem_base_12x36: !!jornada.semBase12x36,
        abono: abono ? { id: abono.id, tipo: abono.tipo, rotulo: TIPOS_DE_ABONO[abono.tipo] || abono.tipo, observacao: abono.observacao, arquivo_url: abono.arquivo_url, feriado: abono.user_id === null } : null,
      });
      if (emAndamento) continue;
      tot.trabalhado += trabalhado;
      if (temEscala) {
        tot.esperado += esperado;
        tot.abonado += abonado;
        tot.saldo += saldo;
      }
      if (falta) {
        tot.faltas++;
        // Falta sem justificativa na semana tira o DSR dela (Lei 605/1949, art. 6º).
        const d = new Date(`${dia}T12:00:00Z`);
        semanasComFalta.add(new Date(d.getTime() - d.getUTCDay() * 86400000).toISOString().slice(0, 10));
      }
      if (abono) tot.diasAbonados++;
      const linha = linhas[linhas.length - 1];
      tot.extra50 += linha.extra50_min;
      tot.extra100 += linha.extra100_min;
      tot.noturno += linha.noturno_min;
      tot.reducaoNoturna += linha.reducao_noturna_min;
      tot.atraso += linha.atraso_min;
      tot.intervaloSuprimido += linha.intervalo_suprimido_min;
      tot.interjornada += linha.interjornada_faltou_min;
      if (linha.acima_do_limite_de_extra) tot.diasAcimaDoLimite++;
      if (incompletos.has(dia)) tot.incompletos++;
    }
    resultado.push({
      user_id: p.id,
      nome: p.name,
      escala: escala?.schedule ? escala.schedule.name : null,
      sem_escala: !teveEscala,
      totais: {
        trabalhado_min: tot.trabalhado,
        esperado_min: teveEscala ? tot.esperado : null,
        abonado_min: teveEscala ? tot.abonado : 0,
        saldo_min: teveEscala ? tot.saldo : null,
        faltas: tot.faltas,
        dias_abonados: tot.diasAbonados,
        dias_incompletos: tot.incompletos,
        extra50_min: tot.extra50,
        extra100_min: tot.extra100,
        noturno_min: tot.noturno,
        reducao_noturna_min: tot.reducaoNoturna,
        atraso_min: tot.atraso,
        intervalo_suprimido_min: tot.intervaloSuprimido,
        interjornada_faltou_min: tot.interjornada,
        dias_acima_do_limite_de_extra: tot.diasAcimaDoLimite,
        dsr_perdidos: semanasComFalta.size,
      },
      dias: linhas,
    });
  }
  return { inicio, fim: ultimoDia, hoje, funcionarios: resultado };
}

/**
 * A 2ª batida de agora é a saída para o almoço? Só se a escala tem intervalo e
 * ainda falta mais de 1 hora para o fim da jornada. As escalas antigas têm
 * 12:00–13:00 gravado sem o lojista ter escolhido (o campo era escondido): sem
 * esta folga, quem não bate almoço via "Saída almoço" ao ir embora.
 */
function almocoAgora(jornada, tz) {
  if (!jornada?.intervaloInicio || !jornada?.intervaloFim) return false;
  const paraMin = (h) => { const m = String(h || '').match(/^(\d{1,2}):(\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const fim = paraMin(jornada.horaSaida);
  const inicio = paraMin(jornada.horaEntrada);
  // Sem horário de saída, ou turno que vira a noite: vale só a escala.
  if (fim === null || (inicio !== null && fim <= inicio)) return true;
  const agora = paraMin(new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz || 'America/Sao_Paulo' }));
  return agora < fim - 60;
}

/** "Entrada", "Saída almoço", "Volta do almoço" ou "Saída", pela posição no dia. */
function rotuloDaBatida(tiposAnteriores, tipo, comAlmoco) {
  const n = tiposAnteriores.length;
  if (tipo === 'entrada') {
    return n === 2 && tiposAnteriores[0] === 'entrada' && tiposAnteriores[1] === 'saida' ? 'Volta do almoço' : 'Entrada';
  }
  return n === 1 && tiposAnteriores[0] === 'entrada' && comAlmoco ? 'Saída almoço' : 'Saída';
}

// ── Ponto da loja: reconhecimento facial num aparelho compartilhado ─────────
//
// Douglas, 22/10/2026: "ativar por reconhecimento facial através de uma foto
// do funcionário, porque aí não precisa ficar relogando em cada conta pra
// bater ponto". Desenho combinado em 11/10: o gestor cadastra o rosto (com o
// consentimento do funcionário, LGPD — biometria é dado sensível), um tablet
// da loja vira "ponto da loja" com um token próprio, e a comparação é feita
// no aparelho.
//
// O servidor guarda só o DESCRITOR (128 números que a rede neural tira do
// rosto), nunca a foto do cadastro. E não confia no aparelho: a batida do
// quiosque traz o descritor do rosto de agora e o servidor compara de novo
// com o cadastrado antes de gravar (ver /api/quiosque/bater).
let pontoFacialPronto = false;
async function garantirPontoFacial() {
  if (pontoFacialPronto) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ponto_rostos (
      user_id INTEGER PRIMARY KEY,
      store VARCHAR(255) NOT NULL,
      descritor JSONB NOT NULL,
      modelo VARCHAR(60) NOT NULL,
      consentimento_texto TEXT NOT NULL,
      consentimento_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      cadastrado_por VARCHAR(255),
      cadastrado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // O token em si fica só no aparelho; aqui vai o hash (vazou o banco, não
  // vazou acesso ao ponto de ninguém).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ponto_quiosques (
      id SERIAL PRIMARY KEY,
      store VARCHAR(255) NOT NULL,
      nome VARCHAR(80) NOT NULL,
      token_hash CHAR(64) NOT NULL UNIQUE,
      criado_por VARCHAR(255),
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ultimo_uso_em TIMESTAMPTZ,
      revogado_em TIMESTAMPTZ,
      revogado_por VARCHAR(255)
    )
  `);
  // De onde veio a batida: 'app' (conta do funcionário) ou 'quiosque'. Nulo
  // é batida antiga, do app.
  await pool.query('ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS origem VARCHAR(20)');
  // Aceite do PRÓPRIO funcionário (LGPD, art. 11: biometria é dado sensível e
  // o consentimento é do titular). O cadastro pelo gestor continua, mas a
  // ficha mostra quem ainda não aceitou, e quem recusa tem o rosto apagado.
  await pool.query('ALTER TABLE ponto_rostos ADD COLUMN IF NOT EXISTS aceite_funcionario_em TIMESTAMPTZ');
  await pool.query('ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS quiosque_id INTEGER');
  await pool.query('ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS rosto_distancia REAL');
  // Como o funcionário bate ponto: 'conta', 'loja' ou 'ambos' (nulo = ambos,
  // que é o que valia antes: a própria conta, e o quiosque só com rosto cadastrado).
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS ponto_modo VARCHAR(10)');
  // Maquininha (Cielo, PagBank): a equipe bate pelo PIN de 4 números. Fica só
  // o hash, que leva a loja junto: o mesmo PIN pode existir em outra loja,
  // nunca duas vezes na mesma.
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS ponto_pin_hash CHAR(64)');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_ponto_pin_hash ON users (ponto_pin_hash) WHERE ponto_pin_hash IS NOT NULL');
  await pool.query("ALTER TABLE ponto_quiosques ADD COLUMN IF NOT EXISTS tipo VARCHAR(20)");
  // Código curto (8 números, 10 min, uso único) que liga a maquininha: no
  // teclado dela ninguém digita os 68 caracteres do token.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ponto_codigos_aparelho (
      id SERIAL PRIMARY KEY,
      store VARCHAR(255) NOT NULL,
      nome VARCHAR(80) NOT NULL,
      codigo_hash CHAR(64) NOT NULL,
      criado_por VARCHAR(255),
      criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expira_em TIMESTAMPTZ NOT NULL,
      usado_em TIMESTAMPTZ
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS ponto_codigos_aparelho_hash ON ponto_codigos_aparelho (codigo_hash)');
  pontoFacialPronto = true;
}

// O texto que o funcionário autoriza fica gravado junto do cadastro (o que
// ele leu naquele dia, mesmo que o texto mude depois). A tela mostra este
// mesmo texto, que vem do GET /api/rostos.
function termoDoRosto(loja) {
  return `Autorizo a empresa${loja ? ` ${loja}` : ''} a usar a biometria do meu rosto somente para registrar o meu ponto ` +
    'no aparelho da loja. A foto do cadastro não fica guardada: fica só um código numérico do rosto, ' +
    'que é apagado quando eu sair da empresa ou pedir ao gestor. Se eu não autorizar, continuo batendo o ponto ' +
    'pela minha própria conta. (LGPD, art. 11: dado pessoal sensível, com consentimento específico.)';
}

const MODOS_DE_PONTO = ['conta', 'loja', 'ambos'];
const modoDePonto = (v) => (MODOS_DE_PONTO.includes(v) ? v : 'ambos');

// Distância euclidiana entre descritores do face-api: abaixo de ~0,6 costuma
// ser a mesma pessoa. O aparelho exige 0,45 (com folga para o segundo
// colocado, ver src/utils/rosto.js); o servidor, que confere de novo o rosto
// que o aparelho mandou, aceita até 0,5.
const LIMIAR_DO_ROSTO_NO_SERVIDOR = 0.5;
// No cadastro, "este rosto já é de outra pessoa da loja" só abaixo de 0,4:
// é a foto trocada (a mesma pessoa fica a ~0,1–0,3). Sósias legítimos ficam
// acima disso e podem ser cadastrados — o aparelho exige folga entre os dois.
const ROSTO_REPETIDO = 0.4;
function descritorValido(d) {
  return Array.isArray(d) && d.length === 128 && d.every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 2);
}
function distanciaDosRostos(a, b) {
  let soma = 0;
  for (let i = 0; i < 128; i++) soma += (a[i] - b[i]) ** 2;
  return Math.sqrt(soma);
}

/**
 * Quem pode mexer no ponto da loja (escalas, rosto, quiosque, espelho): dono,
 * master e o gestor com "Controle de ponto" ligado nas permissões dele. A aba
 * já sumia da tela do gestor sem perm_ponto, mas o servidor não olhava.
 * Lida do banco, não do token: desligar a permissão vale na hora. Gestor sem
 * nada gravado tem tudo ligado (DEFAULT_GESTOR_PERMISSIONS do painel).
 */
async function podeGerirPonto(authUser) {
  if (!authUser) return false;
  if (['admin', 'master'].includes(authUser.role)) return true;
  if (authUser.role !== 'gestor') return false;
  const { rows } = await pool.query('SELECT role, permissions FROM users WHERE id = $1', [authUser.id]);
  if (rows[0]?.role !== 'gestor') return false;
  return lerPermissoes(rows[0].permissions).perm_ponto !== false;
}

/**
 * O aparelho em modo "ponto da loja". O token dele não é um JWT: nenhuma
 * outra rota o aceita (authenticateToken falha) e ele só serve para as rotas
 * /api/quiosque. Revogado, a próxima chamada já volta 401.
 */
const hashDoPin = (store, pin) =>
  crypto.createHash('sha256').update(`fcpin:${String(store || '').trim().toLowerCase()}:${pin}`).digest('hex');
const hashDoCodigoDoAparelho = (codigo) => crypto.createHash('sha256').update(`fccod:${codigo}`).digest('hex');

async function quiosqueDoToken(req) {
  const token = String(req.headers['authorization'] || '').split(' ')[1] || '';
  if (!token.startsWith('fcq_')) return null;
  await garantirPontoFacial();
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const { rows } = await pool.query(
    'SELECT id, store, nome FROM ponto_quiosques WHERE token_hash = $1 AND revogado_em IS NULL',
    [hash]
  );
  if (rows.length === 0) return null;
  pool.query('UPDATE ponto_quiosques SET ultimo_uso_em = NOW() WHERE id = $1', [rows[0].id]).catch(() => {});
  return rows[0];
}

/**
 * Grava uma batida e manda o que vem junto (comprovante no WhatsApp do
 * funcionário, aviso de atraso para a chefia). Era o miolo do POST /api/ponto;
 * virou função para o ponto da loja (/api/quiosque/bater) gravar do mesmo
 * jeito — sem isso, quem batesse no tablet não receberia o comprovante.
 */
// ── NSR por empregador ─────────────────────────────────────────────────────
// Um contador por loja (o empregador do AFD), travado na transação: duas
// batidas ao mesmo tempo não pegam o mesmo número nem quebram a corrente do
// hash. Marcações (tipo 7) e eventos de cadastro (tipos 2 e 5) dividem a
// mesma sequência, como o AFD exige.
const chaveDoEmpregador = (store) => String(store || '').trim().toLowerCase();

async function comNsr(store, fn) {
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');
    const chave = chaveDoEmpregador(store);
    await cliente.query('INSERT INTO ponto_nsr (store) VALUES ($1) ON CONFLICT (store) DO NOTHING', [chave]);
    const { rows: [seq] } = await cliente.query('SELECT ultimo, ultimo_hash FROM ponto_nsr WHERE store = $1 FOR UPDATE', [chave]);
    const nsr = Number(seq.ultimo) + 1;
    const { rows: [relogio] } = await cliente.query('SELECT now() AS agora');
    const resultado = await fn(cliente, { nsr, hashAnterior: seq.ultimo_hash || '', agora: relogio.agora });
    await cliente.query('UPDATE ponto_nsr SET ultimo = $2, ultimo_hash = COALESCE($3, ultimo_hash) WHERE store = $1',
      [chave, nsr, resultado?.hash || null]);
    await cliente.query('COMMIT');
    return resultado;
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    cliente.release();
  }
}

/** Evento do AFD que não é marcação: 2 (empresa) ou 5 (empregado I/A/E). Nunca derruba quem chama. */
async function registrarEventoDoAfd(store, tipo, dados) {
  try {
    await comNsr(store, async (cliente, { nsr }) => {
      await cliente.query('INSERT INTO ponto_afd_eventos (store, nsr, tipo, dados) VALUES ($1, $2, $3, $4)',
        [chaveDoEmpregador(store), nsr, tipo, JSON.stringify(dados)]);
      return null;
    });
  } catch (e) {
    console.error(`[ponto] evento ${tipo} do AFD não gravado:`, e.message);
  }
}

// Só as batidas que valem (a desconsiderada fica guardada, mas não conta).
const VALIDA = 'desconsiderada IS NOT TRUE';

// O fuso pelo nome da loja (o do dono), já validado por fusoDaLoja.
async function fusoDaLojaPorNome(store) {
  if (!store) return 'America/Sao_Paulo';
  const { rows } = await pool.query(
    "SELECT timezone FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master') AND timezone IS NOT NULL ORDER BY (role = 'admin') DESC LIMIT 1",
    [store]
  );
  return fusoDaLoja(rows[0]?.timezone);
}

// A próxima batida pelo que já foi batido: hoje termina em entrada → saída;
// nada hoje mas um turno aberto há menos de 16 h (noturno que passou da
// meia-noite) → saída; senão, entrada. Decidida no servidor para o app e para
// o tablet: o tipo vindo do botão deixava duas entradas seguidas.
async function proximaBatidaDoFuncionario(userId, tz) {
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: tz });
  const { rows: deHoje } = await pool.query(
    `SELECT type FROM ponto_records WHERE user_id = $1 AND timestamp::date = $2 AND ${VALIDA} ORDER BY timestamp ASC`,
    [userId, hoje]
  );
  const tipos = deHoje.map(r => r.type);
  let tipo = tipos.length > 0 && tipos[tipos.length - 1] === 'entrada' ? 'saida' : 'entrada';
  if (tipos.length === 0) {
    const { rows: ultima } = await pool.query(
      `SELECT type, COALESCE(marcado_em, timestamp AT TIME ZONE $2) > now() - INTERVAL '16 hours' AS recente
         FROM ponto_records WHERE user_id = $1 AND ${VALIDA} ORDER BY timestamp DESC LIMIT 1`,
      [userId, tz]
    );
    if (ultima[0]?.type === 'entrada' && ultima[0].recente) tipo = 'saida';
  }
  const jornada = await getEmployeeScheduleForDay(pool, userId, hoje).catch(() => null);
  return { tipo, rotulo: rotuloDaBatida(tipos, tipo, almocoAgora(jornada, tz)) };
}

// O REP-P e o programa de tratamento (PTRP): o número do INPI e o
// desenvolvedor vêm do ambiente. Sem certificado ICP-Brasil não há REP-P
// (art. 88) e o Douglas decidiu não comprar o A1 (29/10/2026): sem INPI, o
// campo segue com zeros, os arquivos têm o formato oficial sem assinatura e o
// comprovante não se diz REP-P.
function dadosDoRep() {
  const doc = digitos(process.env.FIRECHECK_DESENVOLVEDOR_DOC || '');
  return {
    inpi: digitos(process.env.FIRECHECK_INPI || ''),
    docDesenvolvedor: doc,
    tipoDocDesenvolvedor: doc.length === 11 ? '2' : '1',
    nomeDesenvolvedor: process.env.FIRECHECK_DESENVOLVEDOR_NOME || 'FireCheck',
    emailDesenvolvedor: process.env.FIRECHECK_DESENVOLVEDOR_EMAIL || 'contato@firecheckapp.com.br',
  };
}

/** O conteúdo do comprovante (Portaria 671, art. 80) de uma marcação: o PDF e a bobina da maquininha usam este. */
async function dadosDoComprovante(m) {
  const empresa = await empresaDaLoja(m.store);
  const rep = dadosDoRep();
  const tz = empresa.tz;
  let info = m.device_info;
  if (typeof info === 'string') { try { info = JSON.parse(info); } catch { info = {}; } }
  return {
    titulo: 'Comprovante de Registro de Ponto do Trabalhador',
    nsr: String(m.nsr).padStart(9, '0'),
    empregador: { nome: empresa.razaoSocial, doc: empresa.doc, tipoDoc: empresa.tipoDoc, local: empresa.local },
    trabalhador: { nome: m.user_name, cpf: m.cpf || null },
    dataHora: dhDoLeiaute(m.marcado_em, tz),
    quando: new Date(m.marcado_em).toLocaleString('pt-BR', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
    tipo: m.type === 'entrada' ? 'Entrada' : 'Saída',
    rep: rep.inpi ? `REP-P · registro no INPI nº ${rep.inpi}` : 'Registro eletrônico FireCheck (não é relógio certificado REP-P)',
    coletor: m.coletor === '04' && info?.maquininha ? 'ponto da loja (maquininha)'
      : { '01': 'aplicativo', '02': 'navegador', '04': 'ponto da loja (tablet)' }[m.coletor] || 'outro',
    hash: m.hash,
    desconsiderada: !!m.desconsiderada,
  };
}

/** Identificação do empregador (gravada na linha do dono). */
async function empresaDaLoja(store) {
  const { rows } = await pool.query(
    `SELECT store, COALESCE(NULLIF(TRIM(store_name), ''), store) AS nome, empregador_tipo, empregador_doc, razao_social,
            local_prestacao, cno_caepf, timezone, COALESCE(ponto_feriados_nacionais, TRUE) AS feriados_nacionais, ponto_regime, ponto_banco_meses
       FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master')
      ORDER BY (role = 'admin') DESC LIMIT 1`,
    [store]
  );
  const d = rows[0] || {};
  return {
    store: d.store || store, nome: d.nome || store,
    tipoDoc: d.empregador_tipo === '2' ? '2' : '1', doc: d.empregador_doc || '',
    razaoSocial: d.razao_social || d.nome || store, local: d.local_prestacao || '', cnoCaepf: d.cno_caepf || '',
    tz: d.timezone || 'America/Sao_Paulo', feriadosNacionais: d.feriados_nacionais !== false, regime: d.ponto_regime || 'banco',
    bancoMeses: d.ponto_banco_meses === 12 ? 12 : 6,
    completa: !!(d.empregador_doc && d.razao_social),
  };
}

/**
 * O prazo do banco de horas de cada funcionário: refaz o saldo dia a dia dos
 * últimos meses (o prazo + 1, para enxergar o que acabou de vencer) e aplica
 * prazoDoBanco. Loja com hora extra paga não tem banco: devolve null.
 */
async function prazoDoBancoDaLoja(store, { userId = null } = {}) {
  const empresa = await empresaDaLoja(store);
  if (empresa.regime !== 'banco') return null;
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: empresa.tz });
  const [a, m] = hoje.split('-').map(Number);
  const inicio = new Date(Date.UTC(a, m - 1 - (empresa.bancoMeses + 1), 1)).toISOString().slice(0, 10);
  const dados = await calcularBancoDeHoras(pool, store, { userId, inicio, fim: hoje, tz: empresa.tz });
  const porFuncionario = {};
  for (const f of dados.funcionarios) {
    if (f.sem_escala) continue;
    const movimentos = f.dias.filter((d) => !d.em_andamento && d.saldo_min).map((d) => ({ data: d.data, minutos: d.saldo_min }));
    porFuncionario[f.user_id] = { user_id: f.user_id, nome: f.nome, ...prazoDoBanco(movimentos, empresa.bancoMeses, hoje) };
  }
  return { meses: empresa.bancoMeses, desde: inicio, porFuncionario };
}

// ── Link de download para o app instalado ──────────────────────────────────
// No app (Android/iOS) o PDF baixado pelo JavaScript não abre: o WebView não
// trata download. O app pede um link assinado, que vale 5 minutos e só para
// aquele arquivo, e abre no navegador do aparelho — sem plugin nativo novo.
const ARQUIVOS_COM_LINK = /^\/api\/ponto\/(comprovante|espelho|afd|aej)\?/;
function assinarLinkDoPonto(userId, caminho) {
  const corpo = Buffer.from(JSON.stringify({ u: userId, c: caminho, e: Date.now() + 5 * 60 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`link-ponto:${corpo}`).digest('base64url');
  return `${corpo}.${sig}`;
}
function lerLinkDoPonto(token, caminho) {
  const [corpo, sig] = String(token || '').split('.');
  if (!corpo || !sig) return null;
  const certa = crypto.createHmac('sha256', JWT_SECRET).update(`link-ponto:${corpo}`).digest('base64url');
  if (sig.length !== certa.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(certa))) return null;
  let d;
  try { d = JSON.parse(Buffer.from(corpo, 'base64url').toString()); } catch { return null; }
  if (!d || d.e < Date.now() || d.c !== caminho) return null;
  return d.u;
}

/** Trilha do tratamento: o antes, o depois, o motivo e quem. */
async function registrarTratamento(cliente, { store, recordId, userId, acao, antes, depois, motivo, por }) {
  await cliente.query(
    'INSERT INTO ponto_tratamentos (store, record_id, user_id, acao, antes, depois, motivo, por) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [chaveDoEmpregador(store), recordId, userId, acao, antes ? JSON.stringify(antes) : null, depois ? JSON.stringify(depois) : null, motivo, por]
  );
}

const CAMPOS_DA_TRILHA = (r) => r && ({ id: r.id, type: r.type, timestamp: r.timestamp, nsr: r.nsr, fonte: r.fonte, motivo: r.motivo, notes: r.notes });

/** Marca a marcação como desconsiderada (AEJ tpMarc "D"), sem apagar nem mexer no horário. */
async function desconsiderarMarcacao(original, motivo, por) {
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');
    await cliente.query(
      'UPDATE ponto_records SET desconsiderada = TRUE, desconsiderada_motivo = $2, desconsiderada_por = $3, desconsiderada_em = now() WHERE id = $1',
      [original.id, motivo, por]
    );
    await registrarTratamento(cliente, { store: original.store, recordId: original.id, userId: original.user_id, acao: 'desconsiderar', antes: CAMPOS_DA_TRILHA(original), depois: null, motivo, por });
    await cliente.query('COMMIT');
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    cliente.release();
  }
}

/** Inclui uma marcação pelo gestor (AEJ fonteMarc "I"), com motivo; sem NSR (não passou pelo REP). */
async function incluirMarcacao({ userId, userName, store, type, timestamp, motivo, por, substitui = null }) {
  const tz = await fusoDaLojaPorNome(store);
  const { rows: [pessoa] } = await pool.query('SELECT cpf FROM users WHERE id = $1', [userId]);
  const cliente = await pool.connect();
  try {
    await cliente.query('BEGIN');
    const { rows } = await cliente.query(
      `INSERT INTO ponto_records (user_id, user_name, store, type, timestamp, marcado_em, gravado_em, is_manual, notes, motivo, edited_by, fonte, cpf, substitui_id)
       VALUES ($1, $2, $3, $4, $5::timestamp, ($5::timestamp AT TIME ZONE $6), now(), TRUE, $7, $7, $8, 'I', $9, $10) RETURNING *`,
      [userId, userName, store, type, timestamp, tz, motivo, por, digitos(pessoa?.cpf || '') || null, substitui]
    );
    await registrarTratamento(cliente, { store, recordId: rows[0].id, userId, acao: substitui ? 'corrigir' : 'incluir', antes: null, depois: CAMPOS_DA_TRILHA(rows[0]), motivo, por });
    await cliente.query('COMMIT');
    return rows[0];
  } catch (e) {
    await cliente.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    cliente.release();
  }
}

async function registrarBatidaDePonto(res, { userId, userName, store, type, latitude, longitude, accuracy, selfie, address, deviceInfo, origem = 'app', quiosqueId = null, distancia = null }) {
  // Buscar timezone da loja para cálculos de data consistentes
  const tz = await fusoDaLojaPorNome(store);
  // Calcular data de hoje no timezone da loja
  const today = new Date().toLocaleDateString('en-CA', { timeZone: tz });
  // Verificar sequência: a primeira batida do dia precisa ser entrada
  if (type === 'saida') {
    const { rows: entradas } = await pool.query(
      `SELECT 1 FROM ponto_records WHERE user_id = $1 AND type = 'entrada' AND timestamp::date = $2 AND ${VALIDA}`,
      [userId, today]
    );
    if (entradas.length === 0) {
      // Turno que cruza a meia-noite: quem entrou ontem 18h e sai hoje
      // 02h não tem entrada "de hoje" — mas tem um turno em aberto (a
      // última batida dele é uma entrada sem saída). Exigir entrada do
      // dia deixava o noturno sem conseguir registrar a saída.
      const { rows: ultima } = await pool.query(
        `SELECT type FROM ponto_records WHERE user_id = $1 AND ${VALIDA} ORDER BY timestamp DESC LIMIT 1`,
        [userId]
      );
      const turnoAberto = ultima.length > 0 && ultima[0].type === 'entrada';
      if (!turnoAberto) return res.status(400).json({ error: 'Registre a entrada antes da saída.' });
    }
  }
  // Upload selfie se houver
  let selfieUrl = null;
  if (selfie && selfie.startsWith('data:image')) {
    try { selfieUrl = await uploadImage(selfie, `ponto/${store}`); } catch (e) { console.error('Erro upload selfie ponto:', e); }
  }
  // A hora é a do servidor (sincronizado com a hora legal), nunca a do
  // aparelho; `timestamp` guarda a hora de parede no fuso DA LOJA (antes o
  // padrão gravava sempre Brasília e a loja de Manaus via +1 h no espelho).
  const { rows: [pessoa] } = await pool.query('SELECT cpf FROM users WHERE id = $1', [userId]);
  const cpf = digitos(pessoa?.cpf || '');
  const coletor = coletorDaBatida(origem, deviceInfo);
  const rows = await comNsr(store, async (cliente, { nsr, hashAnterior, agora }) => {
    const { linha, hash } = marcacaoTipo7({ nsr, marcadoEm: agora, cpf, gravadoEm: agora, coletor, offline: false, hashAnterior, tz });
    const { rows: gravada } = await cliente.query(
      `INSERT INTO ponto_records (user_id, user_name, store, type, latitude, longitude, accuracy, selfie_url, address, device_info, origem, quiosque_id, rosto_distancia,
                                  timestamp, marcado_em, gravado_em, nsr, hash, linha_afd, coletor, offline, cpf, fonte)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
               ($14::timestamptz AT TIME ZONE $15), $14, $14, $16, $17, $18, $19, FALSE, $20, 'O') RETURNING *`,
      [userId, userName, store, type, latitude, longitude, accuracy, selfieUrl, address, deviceInfo, origem, quiosqueId, distancia,
       agora, tz, nsr, hash, linha, coletor, cpf || null]
    );
    gravada.hash = hash;
    return gravada;
  });

  // Batidas anteriores de hoje e a jornada do dia: dizem se esta é a
  // "Saída almoço"/"Volta do almoço" (comprovante) e qual horário vale
  // para o aviso de atraso. Falha aqui não pode derrubar a batida.
  let tiposAnterioresHoje = [];
  let jornadaHoje = null;
  try {
    const { rows: antes } = await pool.query(
      `SELECT type FROM ponto_records WHERE user_id = $1 AND timestamp::date = $2 AND id <> $3 AND ${VALIDA} ORDER BY timestamp ASC`,
      [userId, today, rows[0].id]
    );
    tiposAnterioresHoje = antes.map(r => r.type);
    jornadaHoje = await getEmployeeScheduleForDay(pool, userId, today);
  } catch (e) { console.error('Erro ao ler a jornada do dia (ponto):', e.message); }
  const rotuloBatida = rotuloDaBatida(tiposAnterioresHoje, type, almocoAgora(jornadaHoje, tz));

  // ── Enviar Comprovante de Ponto via WhatsApp para o Funcionário ──
  try {
    const evoUrl = process.env.EVOLUTION_API_URL;
    const evoKey = process.env.EVOLUTION_API_KEY;

    if (evoUrl && evoKey) {
      const { rows: empDetails } = await pool.query(
        "SELECT phone, whatsapp_active, whatsapp_phone FROM users WHERE id = $1",
        [userId]
      );
      if (empDetails.length > 0) {
        const emp = empDetails[0];
        const isWhatsappActive = emp.whatsapp_active !== false;
        const targetPhone = emp.whatsapp_phone || emp.phone;

        if (isWhatsappActive && targetPhone) {
          const cleanPhone = targetPhone.replace(/\D/g, '');
          const fullPhone = numeroWhatsapp(cleanPhone).numero || cleanPhone;

          const agora = new Date();
          const horaAtual = agora.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: tz });
          const dataAtual = agora.toLocaleDateString('pt-BR', { timeZone: tz });

          const textMsg = `⏰ *FireCheck - Comprovante de Ponto*\n\n` +
            `Colaborador: *${userName}*\n` +
            `Loja: *${await nomeDaLoja(store)}*\n` +
            `Tipo: *${type === 'entrada' ? '📥' : '📤'} ${rotuloBatida}*\n` +
            `Data: *${dataAtual}*\n` +
            `Hora: *${horaAtual}*\n` +
            `NSR: *${String(rows[0]?.nsr ?? '').padStart(9, '0')}*\n` +
            `Código: ${String(rows[0]?.hash || '').slice(0, 16)}…\n\n` +
            `Seu ponto foi registrado com sucesso! ✅ O comprovante completo (PDF) fica no app, em "Meus comprovantes".`;

          await enviarWhatsapp({
            telefone: fullPhone,
            texto: textMsg,
            contexto: 'WhatsApp Ponto Funcionario',
            loja: store,
          });
        }
      }
    }
  } catch (pontoWaErr) {
    console.error('Erro ao enviar comprovante de ponto via WhatsApp:', pontoWaErr);
  }

  // ── Push e WhatsApp para admin se funcionário registrou entrada/saída fora da tolerância ──
  if (store) {
    try {
      const configData = jornadaHoje || await getEmployeeScheduleForDay(pool, userId, today);

      if (configData && configData.isWorkday) {
        // Buscar todos os destinatários da loja (admin, master, gestor)
        const { rows: soRecipients } = await pool.query(
          "SELECT fcm_token, name, role, whatsapp_active, whatsapp_phone, phone, wa_ponto_atraso FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master' OR role = 'gestor')",
          [store]
        );
        const recipients = await comNumerosExtras(store, soRecipients);

        // A tolerância da ESCALA do funcionário (getEmployeeScheduleForDay
        // devolve `tolerancia`); lia `ponto_tolerancia`, que não vem dali,
        // e o aviso usava sempre 15 min.
        const tolerancia = Number(configData.tolerancia ?? configData.ponto_tolerancia ?? 15) || 15;

        // Calcular hora atual no timezone da loja
        const agora = new Date();
        const horaAtual = agora.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: tz });
        const [hAtual, mAtual] = horaAtual.split(':').map(Number);
        const atualMinutos = hAtual * 60 + mAtual;

        let isAtrasado = false;
        let detalheMsg = '';

        // Só a 1ª entrada do dia é comparada com o horário de entrada. A
        // volta do almoço (3ª batida) é entrada também, e às 13h "passava
        // da tolerância de 08:00": todo almoço virava alerta de atraso.
        // Ela é medida contra o fim do intervalo da escala, quando há.
        const jaEntrouHoje = tiposAnterioresHoje.includes('entrada');
        if (type === 'entrada' && jaEntrouHoje) {
          if (rotuloBatida === 'Volta do almoço' && configData.intervaloFim) {
            const [hCfg, mCfg] = configData.intervaloFim.split(':').map(Number);
            if (atualMinutos > hCfg * 60 + mCfg + tolerancia) {
              isAtrasado = true;
              detalheMsg = `voltou do almoço às ${horaAtual} (tolerância: ${configData.intervaloFim} + ${tolerancia}min)`;
            }
          }
        } else if (type === 'entrada') {
          const horaEntradaCfg = configData.horaEntrada || '08:00';
          const [hCfg, mCfg] = horaEntradaCfg.split(':').map(Number);
          const limiteMinutos = hCfg * 60 + mCfg + tolerancia;

          if (atualMinutos > limiteMinutos) {
            isAtrasado = true;
            detalheMsg = `registrou entrada às ${horaAtual} (tolerância: ${horaEntradaCfg} + ${tolerancia}min)`;
          }
        } else if (type === 'saida') {
          const horaSaidaCfg = configData.horaSaida || '18:00';
          const [hCfg, mCfg] = horaSaidaCfg.split(':').map(Number);
          const limiteMinutos = hCfg * 60 + mCfg + tolerancia;

          if (atualMinutos > limiteMinutos) {
            isAtrasado = true;
            detalheMsg = `registrou saída às ${horaAtual} (tolerância: ${horaSaidaCfg} + ${tolerancia}min)`;
          }
        }

        if (isAtrasado) {
          for (const adminData of recipients) {
            const isWaPontoAtrasoActive = adminData.wa_ponto_atraso !== false;
            if (isWaPontoAtrasoActive) {
              const adminToken = adminData.fcm_token;

              // 1. Enviar Push
              if (adminToken) {
                await admin.messaging().send({
                  token: adminToken,
                  notification: {
                    title: '⏰ Ponto Fora do Horário',
                    body: `${userName} ${detalheMsg}`
                  },
                  data: { url: '/admin' },
                  apns: { payload: { aps: { sound: 'default', badge: 1 } } }
                }).catch(e => console.error('[Push Ponto Atraso] Erro:', e.message));
              }

              // 2. Enviar WhatsApp
              try {
                const evoUrl = process.env.EVOLUTION_API_URL;
                const evoKey = process.env.EVOLUTION_API_KEY;
                
                const isWhatsappActive = adminData.whatsapp_active !== false;
                const targetPhone = adminData.whatsapp_phone || adminData.phone;
                
                if (evoUrl && evoKey && isWhatsappActive && targetPhone) {
                  const cleanPhone = targetPhone.replace(/\D/g, '');
                  const fullPhone = numeroWhatsapp(cleanPhone).numero || cleanPhone;
                  
                  const textMsg = `⏰ *FireCheck - Alerta de Ponto Fora do Horário*\n\n` +
                    `O colaborador *${userName}* registrou o ponto com atraso na loja *${await nomeDaLoja(store)}*.\n\n` +
                    `Tipo de Registro: *${type === 'entrada' ? '📥' : '📤'} ${rotuloBatida}*\n` +
                    `Horário Registrado: *${horaAtual}*\n` +
                    `Detalhe: *${detalheMsg}* ⚠️`;
                    
                  await enviarWhatsapp({
                    telefone: fullPhone,
                    texto: textMsg,
                    contexto: 'WhatsApp Atraso Admin',
                    loja: store,
                  });
                }
              } catch (waAtrasoErr) {
                console.error('Erro ao enviar WhatsApp de atraso para o admin:', waAtrasoErr);
              }
            }
          }
        }
      }
    } catch (pushErr) {
      console.error('Erro ao processar push/wa de atraso de ponto:', pushErr);
    }
  }

  return res.status(200).json({ success: true, record: rows[0] });
}

// A IA estar fora do ar diz respeito ao serviço, não à foto que se tentou
// auditar. Estas falhas voltam sozinhas e não podem consumir as tentativas de
// uma submissão — uma foto ilegível, sim; crédito acabado, não.
function falhaDeDisponibilidade(mensagem) {
  const m = String(mensagem || '').toLowerCase();
  return m.includes('429') || m.includes('quota') || m.includes('credits are depleted')
      || m.includes('billing') || m.includes('resource_exhausted') || m.includes('rate limit')
      || m.includes('503') || m.includes('overloaded') || m.includes('unavailable')
      || m.includes('500 internal');
}

// ── A RÉGUA DA CONFERÊNCIA DE FOTO (uma só, para as duas conferências) ────
//
// Havia duas réguas: a conferência na hora da foto (/api/audit) lia o critério
// do gestor e tinha "incerto"; a auditoria de fundo ignorava o critério e só
// sabia aprovar ou reprovar. A mesma foto podia passar numa e reprovar na
// outra. Agora as duas montam o prompt e leem a resposta por aqui
// (Douglas, 21/11/2026).
// O que o funcionário marcou na tarefa, em palavras, para a IA julgar a foto
// junto com a resposta. Sem isso a IA reprovava a foto do lugar vazio de quem
// contou 0 manjericão, e a foto sem massa de quem respondeu "Não, só deu tempo
// de abrir as telas" (Pizzaria 17, 07–11/12/2026).
function respostaDoFuncionario(tarefa) {
  const t = tarefa || {};
  const v = t.done;
  if (v === undefined || v === null || v === '') return '';
  if (t.type === 'boolean') return v === true ? 'marcou como FEITA' : v === false ? 'marcou como NÃO FEITA' : '';
  if (t.type === 'numeric' || t.type === 'stock') return `informou a quantidade ${v}${t.unit && t.unit !== 'un' ? ' ' + t.unit : ''}`;
  if (t.type === 'itemlist' && Array.isArray(v)) {
    const itens = (t.options || []).filter((_, i) => v.includes(i));
    return itens.length ? `marcou os itens: ${itens.join('; ')}` : 'não marcou nenhum item';
  }
  if (Array.isArray(v)) return `respondeu: ${v.join('; ')}`;
  return `respondeu: "${String(v).slice(0, 200)}"`;
}

function promptDaConferencia(textoDaTarefa, criterio, contexto = {}) {
  const criterioLimpo = typeof criterio === 'string' ? criterio.trim().slice(0, 600) : '';
  const resposta = typeof contexto.resposta === 'string' ? contexto.resposta.trim().slice(0, 300) : '';
  const nFotos = Number(contexto.nFotos) > 1 ? Number(contexto.nFotos) : 1;
  return `Você confere ${nFotos > 1 ? `as ${nFotos} fotos` : 'a foto'} que um funcionário tirou como prova de uma tarefa.

TAREFA: "${String(textoDaTarefa || '').slice(0, 400)}"
${criterioLimpo ? `O QUE O GESTOR EXIGE NESTA FOTO: "${criterioLimpo}"` : 'O gestor não escreveu um critério específico: julgue apenas pelo texto da tarefa, e seja generoso.'}
${resposta ? `O QUE O FUNCIONÁRIO RESPONDEU NO APP: ${resposta}` : ''}

Como julgar:
${nFotos > 1 ? `- As ${nFotos} fotos são da MESMA tarefa: julgue o conjunto. O que aparece em qualquer uma delas conta. Nunca diga que falta algo que está em outra foto.\n` : ''}- A foto tem que ser coerente com a RESPOSTA do funcionário. Se ele disse que não fez, que não deu tempo, que contou 0, que não tem ou que acabou, uma foto mostrando o lugar vazio, o item faltando ou a tarefa por fazer está CERTA: aprove. Ele foi honesto; o app já registra a resposta dele.
- A foto pode mostrar o RESULTADO depois da tarefa feita. "Colocar ovos para cozinhar" é cumprida por uma foto dos ovos já cozidos; "filtrar o óleo" não exige óleo claro (óleo usado continua escuro depois de filtrado). Julgue se a ação pedida foi feita, não se o objeto ficou perfeito.
- Verifique somente se a tarefa foi cumprida${criterioLimpo ? ' segundo o critério acima' : ''}. Ignore bagunça de fundo, itens irrelevantes, enquadramento e iluminação.
- Reconheça o item pelo ASPECTO: forma, cor, tamanho, embalagem, quantidade e o jeito como aparece. O NOME do produto NÃO precisa estar escrito na embalagem nem na foto. Se a tarefa fala de "calabresa" e a foto mostra pacotes de linguiça, é calabresa: aprove.
- Tarefa que cita o NOME de um lugar ou equipamento ("Freezer Horizontal 3", "Bancada 2"): você não tem como saber qual é pelo aspecto. Aprove se a foto mostra o TIPO de lugar pedido; nunca exija placa, etiqueta ou número visível.
- Tarefa de contagem ou quantidade ("20 pacotes"): confira só se o item aparece. Não tente contar nem reprove porque não dá para ver todas as unidades.
- Tarefa de organização ou limpeza: julgue com generosidade, como o dono julgaria de relance. Só reprove com desordem ou sujeira EVIDENTE; "poderia estar melhor" é aprovado.
- Reprovar tem custo alto: acusa uma pessoa de não ter feito o trabalho. Só reprove quando a foto mostrar CLARAMENTE que a tarefa não foi cumprida. Falta de texto, rótulo, placa ou marca legível NÃO é motivo.
- Foto escura, tremida, borrada, cortada, distante ou ambígua NÃO é reprovação: é "incerto". Se você precisa adivinhar o que está na foto, é "incerto".
- Se você não conseguiria defender a reprovação olhando a pessoa nos olhos, o resultado é "incerto".

Responda ESTRITAMENTE em JSON:
{"resultado": "aprovado" | "reprovado" | "incerto", "mensagem": "string", "confianca": "alta" | "media" | "baixa"}

A mensagem é lida pelo próprio funcionário, no celular:
- aprovado: um elogio de até 8 palavras.
- reprovado: diga em uma frase curta e concreta O QUE FALTA para ele refazer a foto certa. Sem rodeio, sem julgar a pessoa. Exemplo: "A lixeira ao lado da pia ainda está cheia."
- incerto: diga o que atrapalhou de ver. Exemplo: "A foto ficou escura demais para conferir."`;
}

// Só vira reprovação o que veio "reprovado" E com confiança alta: o resto não
// acusa ninguém. Entende também o formato antigo ({approved, message}).
function lerVereditoDaIa(texto) {
  const jsonMatch = String(texto || '').match(/\{[\s\S]*\}/);
  const bruto = JSON.parse(jsonMatch ? jsonMatch[0] : texto);
  const r = String(bruto.resultado || (bruto.approved === false ? 'reprovado' : 'aprovado')).toLowerCase();
  const confianca = String(bruto.confianca || '').toLowerCase();
  let resultado;
  if (r === 'reprovado') resultado = confianca === 'alta' ? 'reprovado' : 'nao_conferido';
  else if (r === 'aprovado') resultado = 'aprovado';
  else resultado = 'nao_conferido';
  const mensagem = String(bruto.mensagem || bruto.message || '').slice(0, 300)
    || (resultado === 'aprovado' ? 'Foto conferida.' : 'Não foi possível conferir esta foto.');
  return { resultado, mensagem, confianca: confianca || 'media' };
}

// Segunda opinião antes de acusar alguém. No teste com 30 fotos reais da
// Pizzaria 17 (11/12/2026) a IA ainda reprovou, de uma vez só, uma TV que estava
// desligada na foto e uma foto tremida. Reprovação agora precisa de duas: a
// primeira leitura e uma conferência que só confirma se a foto mostrar
// claramente o motivo. Custa uma chamada a mais só nas reprovações (~4% das fotos).
function promptDaSegundaOpiniao(textoDaTarefa, criterio, contexto, motivo) {
  return `${promptDaConferencia(textoDaTarefa, criterio, contexto)}

ATENÇÃO: um primeiro conferente reprovou com este motivo: "${String(motivo || '').slice(0, 300)}".
Olhe de novo e confirme SOMENTE se o motivo estiver claramente visível na foto. Se o que ele disse não aparece, se a foto está tremida, escura ou não dá para ter certeza, ou se a foto é coerente com a resposta do funcionário, NÃO confirme: responda "aprovado" ou "incerto".`;
}

// Confere as fotos de uma tarefa (uma ou várias, a mesma tarefa) e devolve o
// veredito já lido. Usada na hora da foto e na auditoria de fundo.
async function conferirFotosComIa(model, textoDaTarefa, criterio, contexto, partes) {
  const pede = async (prompt) => {
    const r = await model.generateContent([prompt, ...partes]);
    return lerVereditoDaIa((await r.response).text());
  };
  const primeiro = await pede(promptDaConferencia(textoDaTarefa, criterio, contexto));
  if (primeiro.resultado !== 'reprovado') return primeiro;
  // Quem marcou a tarefa como NÃO feita já disse a verdade: a foto não acusa.
  if (contexto && contexto.naoFeita) return { ...primeiro, resultado: 'nao_conferido' };
  const segundo = await pede(promptDaSegundaOpiniao(textoDaTarefa, criterio, contexto, primeiro.mensagem));
  return segundo.resultado === 'reprovado' ? primeiro : { ...segundo, resultado: segundo.resultado === 'aprovado' ? 'aprovado' : 'nao_conferido' };
}

// A foto desta tarefa ainda precisa passar pela auditoria de fundo? Sem
// veredito nenhum, ou com o "não conferido" da hora da foto (sem sinal, IA fora
// do ar): a tela promete que "a auditoria de fundo confere depois", e antes
// isso não acontecia — qualquer veredito, até o "não conferido", fazia a
// auditoria pular a tarefa.
function faltaAuditarDeFundo(veredito) {
  if (!veredito) return true;
  return veredito.resultado === 'nao_conferido' && !veredito.auditadoEm;
}

// ── Função Central de Auditoria IA (Reutilizável) ───────────────
async function processAuditForSubmission(pool, submissionId) {
  const { rows } = await pool.query('SELECT * FROM checklist_submissions WHERE id = $1', [submissionId]);
  if (rows.length === 0) return { success: false, error: 'Not found' };

  const submission = rows[0];
  const retryCount = (submission.retry_count || 0) + 1;

  // Limite de 15 tentativas — depois marca como revisão manual (NÃO erro permanente)
  if (retryCount > 15) {
    const existing = typeof submission.feedback_info === 'string' ? JSON.parse(submission.feedback_info || '{}') : (submission.feedback_info || {});
    if (Object.keys(existing).length === 0) {
      await pool.query('UPDATE checklist_submissions SET feedback_info = $1 WHERE id = $2',
        [JSON.stringify({ _meta: { status: 'revisao_manual', reason: 'IA indisponível após 15 tentativas. Revisão humana necessária.', retries: retryCount } }), submissionId]);
    }
    return { success: false, error: 'Max retries exceeded — marcado para revisão manual' };
  }

  const tasks = typeof submission.tasks === 'string' ? JSON.parse(submission.tasks) : submission.tasks;
  const existingFeedback = typeof submission.feedback_info === 'string' ? JSON.parse(submission.feedback_info || '{}') : (submission.feedback_info || {});
  const feedbackInfo = { ...existingFeedback };
  // Remove meta de erro anterior se existir
  delete feedbackInfo._meta;
  delete feedbackInfo.global_error;
  let hasErrors = false;

  // Nada para auditar: o loop abaixo pula toda tarefa sem foto, então uma submissão
  // sem nenhuma foto termina sem gravar feedback. Como a busca de pendentes usa
  // feedback_info vazio como sinal de "não processado", ela seria repescada a cada
  // rodada até esgotar as 15 tentativas — e só então seria rotulada "IA indisponível",
  // que é falso: a IA nunca foi chamada. Encerra aqui, sem consumir tentativa.
  const auditaveis = (Array.isArray(tasks) ? tasks : []).filter(
    t => t && t.photo && !t.forceOverride && faltaAuditarDeFundo(feedbackInfo[t.id])
  );
  if (auditaveis.length === 0) {
    // "Não conferido" que sobrou sem foto para auditar (foto apagada, tarefa
    // liberada pelo gestor): fecha como incerto, senão a busca de pendentes
    // repescaria esta submissão para sempre.
    let fechou = false;
    for (const [chave, v] of Object.entries(feedbackInfo)) {
      if (!String(chave).startsWith('_') && v && v.resultado === 'nao_conferido' && !v.auditadoEm) {
        feedbackInfo[chave] = { ...v, resultado: 'incerto', auditadoEm: new Date().toISOString() };
        fechou = true;
      }
    }
    if (fechou) {
      await pool.query('UPDATE checklist_submissions SET feedback_info = $1 WHERE id = $2', [JSON.stringify(feedbackInfo), submissionId]);
    }
    if (Object.keys(feedbackInfo).length === 0) {
      await pool.query('UPDATE checklist_submissions SET feedback_info = $1 WHERE id = $2', [
        JSON.stringify({ _meta: { status: 'sem_fotos', reason: 'Nenhuma tarefa com foto para auditar.' } }),
        submissionId,
      ]);
    }
    return { success: true, processed: 0, nothingToAudit: true, retryCount: submission.retry_count || 0 };
  }

  await pool.query('UPDATE checklist_submissions SET retry_count = $1 WHERE id = $2', [retryCount, submissionId]);

  const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
  if (!apiKey) return { success: false, error: 'API Key não configurada' };

  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

  const errors = [];
  let processedCount = 0;
  let indisponivel = false;
  const reprovadasAgora = [];

  for (const task of tasks) {
    // Pula se já tem feedback para esta task, ou se não tem foto
    if (!task.photo || task.forceOverride || !faltaAuditarDeFundo(feedbackInfo[task.id])) continue;

    try {
      // Todas as fotos da tarefa de uma vez: conferida uma por uma, "Abastecer
      // as 2 geladeiras" reprovava a foto 1 por não mostrar a geladeira da foto 2.
      const fotos = (Array.isArray(task.photos) && task.photos.length ? task.photos : [task.photo]).filter(Boolean).slice(0, 4);
      const partes = [];
      for (const foto of fotos) {
        if (String(foto).startsWith('http')) {
          const imgRes = await fetch(encodeURI(foto));
          if (!imgRes.ok) throw new Error(`Fetch da foto falhou: ${imgRes.status}`);
          const arrayBuffer = await imgRes.arrayBuffer();
          partes.push({ inlineData: { data: Buffer.from(arrayBuffer).toString('base64'), mimeType: imgRes.headers.get('content-type') || "image/jpeg" } });
        } else {
          partes.push({ inlineData: { data: String(foto).split(',')[1] || foto, mimeType: "image/jpeg" } });
        }
      }

      // A mesma régua da conferência na hora da foto (promptDaConferencia), com
      // o critério que o gestor escreveu para a tarefa. Antes esta auditoria
      // mandava conferir o que foi "explicitamente pedido" e ignorava o critério:
      // "calabresa pct 2,5kg" reprovou com os pacotes de linguiça na foto porque
      // a palavra não estava escrita na embalagem.
      const veredito = await conferirFotosComIa(model, task.text, task.aiCriteria || task.criteria || '', {
        resposta: respostaDoFuncionario(task),
        nFotos: partes.length,
        naoFeita: task.type === 'boolean' && task.done === false,
      }, partes);

      // "incerto", e não "nao_conferido": é o que diz à busca de pendentes que
      // a auditoria de fundo já olhou esta foto e não há mais o que tentar.
      const reprovou = veredito.resultado === 'reprovado';
      feedbackInfo[task.id] = {
        status: reprovou ? 'warning' : veredito.resultado === 'aprovado' ? 'success' : 'neutro',
        resultado: veredito.resultado === 'nao_conferido' ? 'incerto' : veredito.resultado,
        message: veredito.mensagem,
        origem: 'fundo',
        auditadoEm: new Date().toISOString(),
      };
      if (reprovou) {
        hasErrors = true;
        reprovadasAgora.push({ texto: String(task.text || 'Tarefa').slice(0, 80), motivo: veredito.mensagem.slice(0, 140) });
      }
      processedCount++;

      // Delay de 1s entre chamadas para evitar rate-limit do Gemini
      if (tasks.indexOf(task) < tasks.length - 1) {
        await new Promise(r => setTimeout(r, 1000));
      }
    } catch (error) {
      console.error(`[Auditoria IA] Erro task "${task.text}" (Tentativa ${retryCount}):`, error.message);
      errors.push({ taskId: task.id, error: error.message });
      if (falhaDeDisponibilidade(error.message)) indisponivel = true;
    }
  }

  // ── Crédito acabado não é culpa do checklist ───────────────────────
  //
  // Enquanto os créditos do Gemini estiveram zerados, cada passagem do
  // processador queimava uma das quinze tentativas de toda submissão pendente.
  // Bastaram algumas horas para que checklists perfeitamente auditáveis
  // esgotassem as chances e fossem carimbados "revisão manual" — e a busca de
  // pendentes usa `retry_count < 15`, então eles nunca mais voltariam, mesmo com
  // a IA de pé.
  //
  // Quando a falha é do serviço, e não da foto, a tentativa é devolvida.
  if (indisponivel && processedCount === 0) {
    await pool.query('UPDATE checklist_submissions SET retry_count = $1 WHERE id = $2', [submission.retry_count || 0, submissionId]);
    console.warn(`[Auditoria IA] submissão ${submissionId}: IA indisponível, tentativa devolvida.`);
    return { success: false, error: 'IA indisponível no momento', indisponivel: true };
  }

  // Salva resultado parcial ou completo
  if (processedCount > 0 || Object.keys(feedbackInfo).length > 0) {
    await pool.query('UPDATE checklist_submissions SET feedback_info = $1 WHERE id = $2', [JSON.stringify(feedbackInfo), submissionId]);
  }

  // Reprovação achada pela auditoria de fundo: avisa quem manda na loja.
  // Antes ia só push, e só para admin/master: o gestor não ficava sabendo, e a
  // chave "checklist reprovado" do WhatsApp (Notificações) não valia aqui.
  if (hasErrors) {
    try {
      const { rows: subRows } = await pool.query('SELECT store, employee_name FROM checklist_submissions WHERE id = $1', [submissionId]);
      if (subRows.length > 0) {
        const { store, employee_name: employeeName } = subRows[0];
        const { rows: soChefes } = await pool.query(
          `SELECT id, name, role, fcm_token, phone, whatsapp_phone, whatsapp_active, wa_checklist_reprovado
             FROM users
            WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master' OR role = 'gestor')`,
          [store]
        );
        const chefes = await comNumerosExtras(store, soChefes);
        const quantas = reprovadasAgora.length || 1;
        const resumo = reprovadasAgora.slice(0, 3).map(i => `• ${i.texto}: ${i.motivo}`).join('\n');
        const sobra = reprovadasAgora.length > 3 ? `\n• e mais ${reprovadasAgora.length - 3}...` : '';

        for (const chefe of chefes) {
          if (chefe.fcm_token) {
            try {
              await admin.messaging().send({
                token: chefe.fcm_token,
                notification: {
                  title: '⚠️ Foto reprovada no checklist',
                  body: `A conferência reprovou ${quantas} ${quantas === 1 ? 'foto' : 'fotos'} de ${employeeName} na ${store}. Veja no painel.`
                },
                data: { url: '/admin' },
                apns: { payload: { aps: { sound: 'default', badge: 1 } } }
              });
            } catch (pushErr) {
              console.error('[Push Auditoria] Erro no envio push:', pushErr.message);
            }
          }

          const telefone = chefe.whatsapp_phone || chefe.phone;
          const querWhats = chefe.whatsapp_active !== false && chefe.wa_checklist_reprovado !== false;
          if (telefone && querWhats && process.env.EVOLUTION_API_URL && process.env.EVOLUTION_API_KEY) {
            try {
              const limpo = String(telefone).replace(/\D/g, '');
              await enviarWhatsapp({
                telefone: numeroWhatsapp(limpo).numero || limpo,
                texto:
                  `⚠️ *FOTO REPROVADA NA CONFERÊNCIA*\n\n` +
                  `A conferência das fotos do checklist de *${employeeName}* na *${await nomeDaLoja(store)}* reprovou ` +
                  `${quantas} ${quantas === 1 ? 'foto' : 'fotos'}:\n\n${resumo}${sobra}\n\n` +
                  `Confira e dê baixa no painel: https://www.firecheckapp.com.br/admin`,
                contexto: 'Reprovação da auditoria',
                loja: store,
              });
            } catch (waErr) {
              console.error('[Auditoria] Falha no WhatsApp da reprovação:', waErr.message);
            }
          }
        }
      }
    } catch (err) {
      console.error('[Push Auditoria] Erro ao buscar dados para notificação:', err.message);
    }
  }

  return { success: true, processed: processedCount, hasErrors, errors, retryCount };
}


// ── Aviso ao chefe: alguém enviou sabendo que a foto estava reprovada ──────
//
// Isto não é o alerta de irregularidade que já existe. A diferença é a ciência:
// o funcionário leu na tela o que estava errado, teve a opção de refazer, e
// escolheu enviar assim mesmo. É a única coisa nova que o chefe precisa saber.
//
// Vai por push e por WhatsApp, respeitando a mesma chave que o lojista já usa
// para desligar avisos de reprovação (wa_checklist_reprovado). Nunca derruba o
// envio: o checklist do funcionário já está gravado quando isto roda.
async function avisarEnvioConsciente(store, employeeName, itens) {
  if (!Array.isArray(itens) || itens.length === 0) return;

  const quantos = itens.length;
  const resumo = itens.slice(0, 3).map(i => `• ${i.texto}: ${i.motivo}`).join('\n');
  const sobra = quantos > 3 ? `\n• e mais ${quantos - 3}...` : '';
  const justificativas = itens.filter(i => i.justificativa).map(i => `"${i.justificativa}"`);

  try {
    const { rows: soChefes } = await pool.query(
      `SELECT id, name, role, fcm_token, phone, whatsapp_phone, whatsapp_active, wa_checklist_reprovado
         FROM users
        WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master' OR role = 'gestor')`,
      [store]
    );
    const chefes = await comNumerosExtras(store, soChefes);

    for (const chefe of chefes) {
      if (chefe.fcm_token) {
        try {
          await admin.messaging().send({
            token: chefe.fcm_token,
            notification: {
              title: '🚨 Enviado mesmo reprovado',
              body: `${employeeName} viu o que a IA apontou em ${quantos} ${quantos === 1 ? 'foto' : 'fotos'} e enviou assim mesmo.`,
            },
            data: { url: '/admin' },
            apns: { payload: { aps: { sound: 'default', badge: 1 } } },
          });
        } catch (pushErr) {
          console.error('[Envio consciente] Falha no push:', pushErr.message);
        }
      }

      const telefone = chefe.whatsapp_phone || chefe.phone;
      const querWhats = chefe.whatsapp_active !== false && chefe.wa_checklist_reprovado !== false;
      const evoUrl = process.env.EVOLUTION_API_URL;
      const evoKey = process.env.EVOLUTION_API_KEY;

      if (telefone && querWhats && evoUrl && evoKey) {
        const limpo = String(telefone).replace(/\D/g, '');
        const numero = numeroWhatsapp(limpo).numero || limpo;
        const texto =
          `🚨 *ENVIO CIENTE DA REPROVAÇÃO*\n\n` +
          `*${employeeName}* finalizou um checklist na *${await nomeDaLoja(store)}* depois de a conferência apontar problema em ` +
          `${quantos} ${quantos === 1 ? 'foto' : 'fotos'}. Ele viu o motivo na tela e confirmou o envio.\n\n` +
          `${resumo}${sobra}\n` +
          (justificativas.length ? `\n_Justificativa dele:_ ${justificativas.join(' / ')}\n` : '') +
          `\nConfira no painel: https://www.firecheckapp.com.br/admin`;

        await enviarWhatsapp({
          telefone: numero,
          texto: texto,
          contexto: 'Envio consciente',
          loja: store,
        });
      }
    }
  } catch (e) {
    console.error('[Envio consciente] Falha ao avisar os responsáveis:', e.message);
  }
}


// ── Aviso de ocorrência ou descarte ao dono da loja ──────────────────────────
// Cada tipo tem a sua chave na aba de Notificações, porque são interesses
// diferentes: um dono pode querer saber de todo descarte e não de toda ocorrência.
async function avisarOcorrencia(store, registro) {
  const ehDescarte = registro.tipo === 'descarte';
  const titulo = ehDescarte ? '📉 Descarte registrado' : '⚠️ Ocorrência registrada';

  const corpoCurto = ehDescarte
    ? `${registro.employee_name} registrou descarte de ${[registro.quantidade, registro.unidade].filter(Boolean).join(' ')} de ${registro.item || 'item'}.`.slice(0, 160)
    : `${registro.employee_name}: ${String(registro.descricao || '').slice(0, 110)}`;

  try {
    const { rows: soDonos } = await pool.query(
      `SELECT id, name, role, fcm_token, phone, whatsapp_phone, whatsapp_active, wa_ocorrencia, wa_descarte
         FROM users
        WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master' OR role = 'gestor')`,
      [store]
    );
    const donos = await comNumerosExtras(store, soDonos);

    for (const dono of donos) {
      const querEste = ehDescarte ? dono.wa_descarte !== false : dono.wa_ocorrencia !== false;
      if (!querEste) continue;

      if (dono.fcm_token) {
        try {
          await admin.messaging().send({
            token: dono.fcm_token,
            notification: { title: titulo, body: corpoCurto },
            data: { url: '/admin' },
            apns: { payload: { aps: { sound: 'default', badge: 1 } } },
          });
        } catch (pushErr) {
          console.error('[Ocorrência] Falha no push:', pushErr.message);
        }
      }

      const telefone = dono.whatsapp_phone || dono.phone;
      const evoUrl = process.env.EVOLUTION_API_URL;
      const evoKey = process.env.EVOLUTION_API_KEY;

      if (telefone && dono.whatsapp_active !== false && evoUrl && evoKey) {
        const limpo = String(telefone).replace(/\D/g, '');
        const numero = numeroWhatsapp(limpo).numero || limpo;

        const texto = ehDescarte
          ? `📉 *DESCARTE REGISTRADO* — ${store}\n\n` +
            `*Quem:* ${registro.employee_name}\n` +
            `*Item:* ${registro.item || '—'}\n` +
            `*Quantidade:* ${[registro.quantidade, registro.unidade].filter(Boolean).join(' ') || '—'}\n` +
            (registro.valor_estimado ? `*Valor estimado:* R$ ${Number(registro.valor_estimado).toFixed(2)}\n` : '') +
            (registro.motivo ? `*Motivo:* ${registro.motivo}\n` : '') +
            (registro.descricao ? `\n${registro.descricao}\n` : '') +
            (registro.photo ? `\n📷 Com foto anexada.` : '') +
            `\n\nVer no painel: https://www.firecheckapp.com.br/admin`
          : `⚠️ *OCORRÊNCIA REGISTRADA* — ${store}\n\n` +
            `*Quem:* ${registro.employee_name}\n\n` +
            `${registro.descricao || '—'}\n` +
            (registro.photo ? `\n📷 Com foto anexada.` : '') +
            `\n\nVer no painel: https://www.firecheckapp.com.br/admin`;

        await enviarWhatsapp({
          telefone: numero,
          texto: texto,
          contexto: 'Ocorrência',
          loja: store,
        });
      }
    }
  } catch (e) {
    console.error('[Ocorrência] Falha ao avisar os responsáveis:', e.message);
  }
}

// ── Integração com o FireHub: o descarte daqui vira perda lá ─────────────────
//
// Uma loja do FireHub conversa com UM FireCheck (uma `store` daqui); duas lojas
// são dois FireChecks, cada um ligado à sua. A ligação nasce DENTRO do FireHub:
// o dono digita lá o e-mail e a senha do FireCheck, o FireHub chama
// /api/integracoes/firehub/conectar servidor-a-servidor e manda junto uma chave
// que ele mesmo gerou. A senha não fica guardada em lugar nenhum; a chave fica
// em `integracao_firehub` e volta no Authorization de cada descarte enviado.

// Para onde o FireCheck aceita mandar descartes. Sem esta lista, quem soubesse
// o e-mail e a senha de um dono poderia apontar a loja para um servidor
// qualquer e passar a receber cada descarte — com nome do funcionário e foto.
//
// localhost é só para quem roda os dois sistemas na própria máquina: em
// produção ele apontaria para dentro do servidor do próprio FireCheck.
function urlDoFirehubPermitida(texto) {
  let u;
  try { u = new URL(String(texto || '').trim()); } catch { return null; }
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.pathname && u.pathname !== '/') return null;
  if (u.protocol === 'https:' && !u.port && (u.hostname === 'firehubfood.com.br' || u.hostname === 'www.firehubfood.com.br')) {
    return u.origin;
  }
  if (process.env.NODE_ENV !== 'production' && u.protocol === 'http:' && u.hostname === 'localhost') {
    return u.origin;
  }
  return null;
}

// A conta pode ligar a integração? Mesma régua do login (bloqueada, pendente,
// teste vencido, plano expirado): funcionário e gestor herdam o estado do dono
// da loja; o master não tem bloqueio. Devolve o motivo, ou null se está em dia.
async function motivoDeContaParada(user) {
  if (user.role === 'master') return null;
  let conta = user;
  if (user.role === 'funcionario' || user.role === 'employee' || user.role === 'gestor') {
    const { rows } = await pool.query(
      "SELECT status, created_at, expiration_date, trial_ends_at FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master') LIMIT 1",
      [user.store]
    );
    if (rows.length === 0) return null;
    conta = rows[0];
  }
  if (conta.status === 'blocked') return 'A conta do FireCheck desta loja está suspensa. Regularize o FireCheck antes de conectar.';
  if (conta.status === 'pending') return 'O pagamento do FireCheck desta loja está pendente. Regularize o FireCheck antes de conectar.';
  if (conta.status === 'trial' && trialExpirado(conta)) return 'O período de teste do FireCheck desta loja acabou. Assine um plano do FireCheck antes de conectar.';
  if (conta.status === 'active' && conta.expiration_date && new Date(conta.expiration_date) < new Date()) {
    return 'O plano do FireCheck desta loja expirou. Renove o FireCheck antes de conectar.';
  }
  return null;
}

async function integracaoFirehubDaLoja(store) {
  if (!store) return null;
  const { rows } = await pool.query(
    `SELECT store, firehub_loja_id, firehub_loja_nome, chave, url, conectado_em
       FROM integracao_firehub
      WHERE LOWER(TRIM(store)) = LOWER(TRIM($1))
      LIMIT 1`,
    [store]
  );
  return rows[0] || null;
}

// ── Módulos pagos pelo boleto do FireHub ────────────────────────────────────
//
// Douglas, 28/10/2026: o lojista do FireHub liga o Checklist e o Controle de
// ponto no painel de lá e paga na mensalidade do FireHub (R$ 149 cada, os dois
// R$ 197). O FireHub é a fonte da verdade: daqui só se PERGUNTA o que está
// liberado (GET <url>/api/integracoes/firecheck/modulos, com a chave da
// ligação) e se aplica na conta do dono. Sem cron e sem regra repetida: a
// virada do mês e o bloqueio por mensalidade em aberto ("deixou de pagar
// qualquer coisinha, bloqueia completo. Tudo junto.") saem da conta de lá.
//
// A conta que passa a seguir o FireHub fica com `cobranca_firehub`: sem
// vencimento, plano e chaves (`ponto_active`, `checklists_active`) iguais ao
// que está ligado lá. É relida no login e, com no máximo alguns minutos de
// atraso, em toda requisição autenticada (autenticarComLojaAtual) — o token
// vale 7 dias e o desligamento não pode esperar tudo isso.
//
// FireHub fora do ar: vale a última resposta gravada. A loja que já pagava
// não pode parar por um tropeço do outro sistema.
const RELER_FIREHUB_MS = 3 * 60 * 1000;
const PRAZO_DA_LEITURA_FIREHUB_MS = 4000;

async function lerModulosNoFirehub(integ) {
  const urlFirehub = urlDoFirehubPermitida(integ.url);
  if (!urlFirehub) return null;
  try {
    const resp = await fetch(`${urlFirehub}/api/integracoes/firecheck/modulos`, {
      headers: { Authorization: `Bearer ${integ.chave}` },
      signal: AbortSignal.timeout(PRAZO_DA_LEITURA_FIREHUB_MS),
    });
    if (!resp.ok) return { recusou: resp.status };
    const corpo = await resp.json().catch(() => null);
    return corpo && corpo.ok ? corpo : null;
  } catch (e) {
    console.error('[FireHub] não deu para ler os módulos:', e.message);
    return null;
  }
}

function planoDosModulos(checklists, ponto) {
  if (checklists && ponto) return 'combo_mensal';
  return checklists ? 'checklists_mensal' : 'ponto_mensal';
}

// Grava na linha do dono o que o FireHub respondeu. Devolve o status aplicado.
async function aplicarModulosDoFirehub(store, m) {
  const { rows } = await pool.query(
    "SELECT id, role, status, cobranca_firehub FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master') ORDER BY (role = 'admin') DESC LIMIT 1",
    [store]
  );
  const dono = rows[0];
  // O master não segue cobrança de ninguém.
  if (!dono || dono.role === 'master') return null;
  const checklists = m.checklists === true;
  const ponto = m.ponto === true;
  if (m.bloqueada === true || (!checklists && !ponto)) {
    const motivo = m.bloqueada === true ? 'mensalidade' : 'desligado';
    await pool.query(
      "UPDATE users SET cobranca_firehub = TRUE, status = 'blocked', firehub_motivo = $2, firehub_sincronizado_em = NOW() WHERE id = $1",
      [dono.id, motivo]
    );
    if (dono.status !== 'blocked') console.log(`[FireHub] loja "${store}" bloqueada pelo FireHub (${motivo}).`);
    return 'blocked';
  }
  const plano = planoDosModulos(checklists, ponto);
  await pool.query(
    `UPDATE users SET cobranca_firehub = TRUE, status = 'active', expiration_date = NULL, firehub_motivo = NULL,
            plan = $2, ponto_active = $3, checklists_active = $4, ponto_limit = $5, checklist_limit = $6,
            firehub_sincronizado_em = NOW()
      WHERE id = $1`,
    [dono.id, plano, ponto, checklists, COLABORADORES_POR_PLANO[plano], getPlanLimit(plano)]
  );
  // A equipe cadastrada no teste ou com pagamento pendente entra junto (como no pagamento da Cakto).
  await pool.query(
    "UPDATE users SET status = 'active' WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role <> 'admin' AND role <> 'master' AND status IN ('trial', 'pending')",
    [store]
  );
  if (dono.status !== 'active' || !dono.cobranca_firehub) console.log(`[FireHub] loja "${store}" liberada pelo FireHub: ${plano}.`);
  return 'active';
}

// A ligação caiu numa conta que o FireHub pagava: sem ela, ninguém mais diz o
// que está pago, então para (e volta ao conectar e ligar de novo lá).
async function bloquearSemFirehub(store, motivo) {
  const { rowCount } = await pool.query(
    "UPDATE users SET status = 'blocked', firehub_motivo = $2, firehub_sincronizado_em = NOW() WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role = 'admin' AND cobranca_firehub = TRUE",
    [store, motivo]
  );
  if (rowCount > 0) console.log(`[FireHub] loja "${store}" parada: ${motivo}.`);
  return rowCount > 0 ? 'blocked' : null;
}

// Pergunta ao FireHub e aplica. `null` = não deu para perguntar ou a loja
// nunca ligou módulo lá (a ligação é só do descarte): nada muda aqui.
async function sincronizarComFirehub(store) {
  const integ = await integracaoFirehubDaLoja(store);
  if (!integ) return null;
  const m = await lerModulosNoFirehub(integ);
  if (m && m.recusou === 401) return bloquearSemFirehub(integ.store, 'desconectado');
  if (!m || m.recusou || !m.peloFirehub) return null;
  return aplicarModulosDoFirehub(integ.store, m);
}

// O mesmo que a régua do login diz, para a conta que segue o FireHub.
function mensagemDoFirehub(motivo, ehDono) {
  if (motivo === 'mensalidade') {
    return ehDono
      ? 'O FireCheck está bloqueado porque a mensalidade do FireHub está em aberto. Pague a fatura no painel do FireHub e ele volta sozinho em poucos minutos.'
      : 'O FireCheck da sua empresa está bloqueado por pagamento em aberto. Avise o responsável pela loja.';
  }
  if (motivo === 'desligado' || motivo === 'desconectado') {
    return ehDono
      ? 'O FireCheck está desligado no FireHub. Para usar, ligue o Checklist ou o Controle de ponto em Checklist e ponto, no painel do FireHub.'
      : 'O FireCheck da sua empresa está desligado. Avise o responsável pela loja.';
  }
  return null;
}

// ── A mesma conta do FireHub (Douglas, 30/10/2026: "deveria usar a mesma
// conta do FireHub, deveria ser só ativar mesmo") ─────────────────────────
//
// O dono de uma loja ligada ao FireHub entra aqui com o e-mail e a senha de
// lá. A senha do FireHub NÃO é copiada para cá: quando a daqui não confere,
// pergunta-se ao FireHub (POST <url>/api/integracoes/firecheck/senha, com a
// chave da ligação), que só responde sobre o e-mail da própria loja. Trocou a
// senha no FireHub, vale a nova na hora. FireHub fora do ar: só a senha daqui.
// Só o dono (admin): gestor e funcionário têm login próprio do FireCheck.
async function senhaDoFirehubConfere(user, senha) {
  if (!user || user.role !== 'admin' || !user.store || !senha) return false;
  const integ = await integracaoFirehubDaLoja(user.store);
  const urlFirehub = integ && urlDoFirehubPermitida(integ.url);
  if (!urlFirehub) return false;
  try {
    const resp = await fetch(`${urlFirehub}/api/integracoes/firecheck/senha`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${integ.chave}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, senha: String(senha) }),
      signal: AbortSignal.timeout(PRAZO_DA_LEITURA_FIREHUB_MS),
    });
    if (!resp.ok) return false;
    const corpo = await resp.json().catch(() => null);
    return corpo?.confere === true;
  } catch (e) {
    console.error('[FireHub] não deu para conferir a senha:', e.message);
    return false;
  }
}

// O botão "Abrir o FireCheck" do painel do FireHub entra sem senha: o servidor
// do FireHub pede um bilhete (/firehub/link-de-entrada, com a chave da ligação)
// e o navegador o troca pelo login (/firehub/entrar). O bilhete vale 2 minutos
// e é assinado com um segredo DERIVADO do JWT_SECRET: com o mesmo segredo ele
// passaria por token de sessão em authenticateToken.
const SEGREDO_DA_ENTRADA_PELO_FIREHUB = crypto.createHash('sha256').update(`${JWT_SECRET}:entrada-pelo-firehub`).digest('hex');

// O que o login faz depois que a senha confere: a conta paga pelo FireHub
// relê o que está ligado lá, a conta parada não entra e quem entra sai com o
// token. Também é a régua da entrada pelo link do FireHub (/firehub/entrar),
// que não tem senha. Devolve { status, corpo } para a rota responder.
async function concluirLogin(user) {
  // ── Conta paga pelo boleto do FireHub: o que vale é o de lá, agora ──
  if (user.role !== 'master' && user.store) {
    const { rows: dono } = await pool.query(
      "SELECT cobranca_firehub FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role = 'admin' LIMIT 1",
      [user.store]
    );
    if (dono[0]?.cobranca_firehub === true) {
      await sincronizarComFirehub(user.store);
      const { rows: depois } = await pool.query(
        "SELECT status, firehub_motivo FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role = 'admin' LIMIT 1",
        [user.store]
      );
      const msg = depois[0]?.status === 'blocked' ? mensagemDoFirehub(depois[0].firehub_motivo, user.role === 'admin') : null;
      if (msg) return { status: 403, corpo: { status: 'error', firehub: true, error: msg } };
      // O dono sai com o plano e as chaves que o FireHub acabou de dar.
      if (user.role === 'admin') {
        const { rows: relido } = await pool.query('SELECT * FROM users WHERE id = $1', [user.id]);
        if (relido[0]) Object.assign(user, relido[0]);
      }
    }
  }

  // ── Verificação de Bloqueio ──────────────────────────
  // Funcionários herdam o status do admin da loja
  if (user.role === 'funcionario' || user.role === 'employee' || user.role === 'gestor') {
    const { rows: admins } = await pool.query(
      "SELECT status, created_at, expiration_date, trial_ends_at FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master') LIMIT 1",
      [user.store]
    );
    if (admins.length > 0) {
      const adm = admins[0];
      if (adm.status === 'blocked') {
        return { status: 403, corpo: { status: 'error', error: 'A conta da sua empresa foi suspensa. Entre em contato com o administrador.' } };
      }
      if (adm.status === 'pending') {
        return { status: 403, corpo: { status: 'error', error: 'O pagamento da sua empresa está pendente. Solicite ao administrador que regularize.' } };
      }
      if (adm.status === 'trial' && trialExpirado(adm)) {
        return { status: 403, corpo: { status: 'error', error: 'O período de teste da sua empresa expirou. Peça ao administrador para assinar um plano.' } };
      }
      if (adm.status === 'active' && adm.expiration_date) {
        if (new Date(adm.expiration_date) < new Date()) {
          return { status: 403, corpo: { status: 'error', error: 'O plano da sua empresa expirou. Solicite renovação ao administrador.' } };
        }
      }
    }
  } else if (user.role !== 'master') {
    if (user.status === 'blocked') {
      return { status: 403, corpo: { status: 'error', error: 'Sua conta foi suspensa. Entre em contato pelo WhatsApp para regularizar.' } };
    }
    if (user.status === 'pending') {
      return { status: 403, corpo: { status: 'error', error: 'Seu pagamento está pendente. Finalize o pagamento para acessar o sistema.' } };
    }
    if (user.status === 'trial' && trialExpirado(user)) {
      return { status: 403, corpo: { status: 'error', plan_expired: true, cakto_afiliado: user.cakto_afiliado || null, error: 'Seu período de teste expirou. Assine um plano para continuar usando o FireCheck.' } };
    }
    if (user.status === 'active' && user.expiration_date) {
      if (new Date(user.expiration_date) < new Date()) {
        return { status: 403, corpo: { status: 'error', plan_expired: true, error: 'Seu plano expirou. Renove sua assinatura para continuar usando o sistema.' } };
      }
    }
  }

  // ── Gerar JWT Token ──
  const tokenPayload = { id: user.id, email: user.email, role: user.role, store: user.store };
  const token = jwt.sign(tokenPayload, JWT_SECRET, { expiresIn: JWT_EXPIRY });

  // ── Retornar SEM senha ──
  const { password: _, ...safeUser } = user;
  return { status: 200, corpo: { status: 'success', token, user: safeUser } };
}

// Checklist desligado numa conta paga pelo FireHub (só o ponto ligado).
async function checklistDesligadoNaLoja(store) {
  if (!store) return false;
  try {
    const { rows } = await pool.query(
      "SELECT cobranca_firehub, checklists_active FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role = 'admin' LIMIT 1",
      [store]
    );
    return rows[0]?.cobranca_firehub === true && rows[0]?.checklists_active === false;
  } catch {
    return false;
  }
}
const MENSAGEM_CHECKLIST_DESLIGADO = 'O Checklist não está ligado para esta loja. Para usar, ligue o Checklist em Checklist e ponto, no painel do FireHub.';

// Quanto do teto de quatro segundos do registro o FireHub pode usar. Sobra um
// fôlego para gravar o resultado antes de a resposta sair.
const PRAZO_FIREHUB_MS = 3700;

// O created_at das ocorrências é o relógio de São Paulo gravado sem fuso (ver o
// CREATE TABLE). Ler direto viraria "horário de SP com Z no fim", três horas
// adiantado do lado de lá; a conversão é feita no próprio banco.
const COLUNAS_DO_DESCARTE = `id, store, item, quantidade, unidade, valor_estimado, motivo, employee_name, photo,
  to_char((created_at AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS registrado_em`;

// A quantidade é texto livre no formulário ("3", "1,5"). Do lado de lá ela é
// número; o que não dá para ler como número vai nulo em vez de quebrar o envio.
function numeroOuNulo(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function erroCurto(msg) {
  return ('erro: ' + String(msg || 'falha').replace(/\s+/g, ' ').trim()).slice(0, 160);
}

// Manda um descarte e grava o resultado em ocorrencias.firehub_status. Nunca
// lança: quem chama é o registro do descarte, que não pode falhar por causa
// disto. `respondeu` diz se o FireHub chegou a responder (falso = fora do ar ou
// lento), para não gastar o teto reenviando para um servidor que não atende.
async function enviarDescarteAoFirehub(integ, d, prazo) {
  const corpo = {
    idExterno: d.id,
    loja: d.store,
    item: d.item,
    quantidade: numeroOuNulo(d.quantidade),
    unidade: d.unidade || null,
    valorEstimado: numeroOuNulo(d.valor_estimado),
    motivo: d.motivo || null,
    funcionario: d.employee_name || null,
    registradoEm: d.registrado_em || null,
    foto: typeof d.photo === 'string' && /^https?:\/\//i.test(d.photo) ? d.photo : null,
  };

  let status;
  let respondeu = false;
  try {
    const resp = await fetch(`${integ.url}/api/integracoes/firecheck/descarte`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${integ.chave}` },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(Math.max(300, prazo - Date.now())),
    });
    respondeu = true;
    if (resp.ok) {
      status = 'enviado';
    } else {
      const texto = await resp.text().catch(() => '');
      let motivo = texto;
      try { const j = JSON.parse(texto); motivo = j.error || j.message || texto; } catch { /* corpo não é JSON */ }
      status = erroCurto(`HTTP ${resp.status}${motivo ? ' ' + motivo : ''}`);
    }
  } catch (e) {
    status = erroCurto(e && (e.name === 'TimeoutError' || e.name === 'AbortError')
      ? 'o FireHub não respondeu a tempo'
      : (e && e.message) || 'falha de rede');
  }

  try {
    await pool.query('UPDATE ocorrencias SET firehub_status = $1 WHERE id = $2', [status, d.id]);
  } catch (e) {
    console.error(`[FireHub] não consegui gravar o status do descarte ${d.id}:`, e.message);
  }
  if (status !== 'enviado') console.warn(`[FireHub] descarte ${d.id} da loja ${d.store}: ${status}`);
  return { status, respondeu };
}

// Chamado logo depois de gravar um descarte. Manda o novo e, no embalo, reenvia
// até cinco da mesma loja dos últimos sete dias que ainda não chegaram lá — o
// FireHub é idempotente por idExterno, então reenviar é seguro. Não há cron
// para isto: o próximo descarte é que carrega os atrasados.
//
// Só entra no reenvio o que foi registrado depois da ligação. Descarte de antes
// de a loja conectar não vira perda retroativa no FireHub.
async function sincronizarDescartesComFirehub(store, idNovo) {
  const integ = await integracaoFirehubDaLoja(store);
  if (!integ) return;
  const prazo = Date.now() + PRAZO_FIREHUB_MS;

  const { rows: novo } = await pool.query(`SELECT ${COLUNAS_DO_DESCARTE} FROM ocorrencias WHERE id = $1`, [idNovo]);
  if (novo[0]) {
    const { respondeu } = await enviarDescarteAoFirehub(integ, novo[0], prazo);
    if (!respondeu) return;
  }
  if (Date.now() > prazo - 500) return;

  const { rows: pendentes } = await pool.query(
    `SELECT ${COLUNAS_DO_DESCARTE}
       FROM ocorrencias
      WHERE tipo = 'descarte'
        AND id <> $2
        AND LOWER(TRIM(store)) = LOWER(TRIM($1))
        AND (firehub_status IS NULL OR firehub_status LIKE 'erro%')
        AND created_at >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '7 days'
        AND (created_at AT TIME ZONE 'America/Sao_Paulo') >= $3
      ORDER BY created_at ASC
      LIMIT 5`,
    [store, idNovo, integ.conectado_em]
  );
  await Promise.all(pendentes.map(d => enviarDescarteAoFirehub(integ, d, prazo)));
}

// ── Fechamento do ponto para o e-mail do contador ────────────────────────────
//
// A tela de Configurações do ponto sempre teve "E-mail do Contador" e
// "Fechamento e Envio Automático", mas nada lia esses campos: a folha só chegava
// à contabilidade se o dono lembrasse de exportar e mandar. Pedido do Douglas:
// "deveria ir automática para o contador no e-mail cadastrado".
//
// O cron /api/cron/ponto-fechamento roda toda manhã. Para cada loja, no fuso
// dela, vê se um período de fechamento terminou (users.fechamento_dia do dono,
// a mesma régua de inicioDoPeriodoDeFechamento) e manda ao contador o espelho em
// PDF (uma página por funcionário) e a planilha em CSV. Os números são os de
// calcularBancoDeHoras — os mesmos da aba Banco de horas —, nada é recalculado.
//
// ponto_fechamentos_enviados guarda cada envio, com UNIQUE(store, inicio, fim):
// o cron só reivindica um período que nunca saiu ou cuja última tentativa
// falhou. O mesmo fechamento não chega duas vezes sozinho ao contador.
let fechamentosProntos = false;
async function garantirFechamentosEnviados() {
  if (fechamentosProntos) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ponto_fechamentos_enviados (
      id SERIAL PRIMARY KEY,
      store VARCHAR(255) NOT NULL,
      inicio DATE NOT NULL,
      fim DATE NOT NULL,
      para TEXT,
      status VARCHAR(20) NOT NULL,
      motivo TEXT,
      enviado_em TIMESTAMPTZ DEFAULT NOW(),
      enviado_por TEXT,
      UNIQUE (store, inicio, fim)
    )
  `);
  fechamentosProntos = true;
}

// O cron olha até 5 dias para trás, e não só "ontem": se a rodada de um dia
// falhar (cron fora, provedor de e-mail fora), o fechamento sai no dia seguinte
// em vez de se perder até alguém perceber. Período mais velho que isso não sai
// sozinho — o dono usa o botão "Enviar agora".
const DIAS_PARA_O_FECHAMENTO_SAIR = 5;

/** Último dia do período de fechamento que contém `dia` (o par de inicioDoPeriodoDeFechamento). */
function fimDoPeriodoDeFechamento(fechamentoDia, dia) {
  const [a, m, d] = dia.split('-').map(Number);
  const n = Number(String(fechamentoDia || '').replace('dia_', ''));
  if (!Number.isInteger(n) || n <= 1 || n > 28) return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10);
  return new Date(Date.UTC(a, d > n ? m : m - 1, n)).toISOString().slice(0, 10);
}

/** O último período que já terminou antes de `hoje`. */
function ultimoPeriodoFechado(fechamentoDia, hoje) {
  const fim = somarDias(inicioDoPeriodoDeFechamento(fechamentoDia, hoje), -1);
  return { inicio: inicioDoPeriodoDeFechamento(fechamentoDia, fim), fim };
}

/** "a@x.com; b@y.com" → ['a@x.com', 'b@y.com']. Aceita vírgula, ponto e vírgula ou espaço. */
function emailsDoContador(texto) {
  const lista = String(texto || '').split(/[\s,;]+/).map(e => e.trim().toLowerCase()).filter(Boolean);
  return [...new Set(lista)].filter(e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)).slice(0, 5);
}

// Formatação igual à da aba Banco de horas (src/utils/pontoBatidas.js e
// BancoHorasTab.jsx). Copiada, não importada: a imagem do Coolify leva só a
// pasta api/ (ver Dockerfile), e um import de ../src quebraria o container.
function horasDoPonto(min) {
  if (min === null || min === undefined) return '—';
  const sinal = min < 0 ? '-' : '';
  const abs = Math.abs(Math.round(min));
  return `${sinal}${Math.floor(abs / 60)}h${String(abs % 60).padStart(2, '0')}`;
}
const saldoDoPonto = (min) => (min === null || min === undefined ? '—' : (min > 0 ? '+' : '') + horasDoPonto(min));
const dataBRdoPonto = (d) => d.split('-').reverse().join('/');
const SEMANA_DO_PONTO = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

/** "01/10 a 31/10/2026" (ou com os dois anos, quando o período vira o ano). */
function textoDoPeriodo(inicio, fim) {
  const i = dataBRdoPonto(inicio), f = dataBRdoPonto(fim);
  return inicio.slice(0, 4) === fim.slice(0, 4) ? `${i.slice(0, 5)} a ${f}` : `${i} a ${f}`;
}

/** Uma linha do espelho, já em texto — a mesma para o PDF e para o CSV. */
function linhaDoEspelho(d) {
  const tipos = d.batidas.map(b => b.type);
  const batidas = d.batidas.map((b, i) => {
    // Mesmos nomes de rotulosDoDia: dia encerrado com só duas batidas é jornada
    // sem almoço, e a 2ª é a saída do turno.
    const nome = b.type === 'entrada'
      ? (i === 2 && tipos[0] === 'entrada' && tipos[1] === 'saida' ? 'Volta do almoço' : 'Entrada')
      : (i === 1 && tipos[0] === 'entrada' && tipos.length > 2 ? 'Saída almoço' : 'Saída');
    return `${nome} ${b.hora}${b.is_manual ? '*' : ''}`;
  });
  let ocorrencia = '';
  if (d.abono) ocorrencia = d.abono.rotulo + (d.abono.observacao ? ` (${d.abono.observacao})` : '');
  else if (d.em_andamento) ocorrencia = 'Em andamento';
  else if (d.falta) ocorrencia = 'Falta';
  else if (d.incompleto) ocorrencia = 'Batida faltando';
  else if (d.folga) ocorrencia = d.batidas.some((b) => b.type === 'entrada') ? 'Folga trabalhada' : 'Folga';
  // O que a apuração da CLT achou no dia (art. 58, 59, 66, 71 e 73).
  const achados = [];
  if (d.extra50_min) achados.push(`Extra 50%: ${horasDoPonto(d.extra50_min)}`);
  if (d.extra100_min) achados.push(`Extra 100%: ${horasDoPonto(d.extra100_min)}`);
  if (d.atraso_min) achados.push(`Atraso/saída antecipada: ${horasDoPonto(d.atraso_min)}`);
  if (d.noturno_min) achados.push(`Noturno: ${horasDoPonto(d.noturno_min)}`);
  if (d.intervalo_suprimido_min) achados.push(`Intervalo suprimido: ${horasDoPonto(d.intervalo_suprimido_min)}`);
  if (d.interjornada_faltou_min) achados.push(`Descanso entre jornadas abaixo de 11 h (faltou ${horasDoPonto(d.interjornada_faltou_min)})`);
  if (d.acima_do_limite_de_extra) achados.push('Acima de 2 h extras');
  if (achados.length) ocorrencia = [ocorrencia, ...achados].filter(Boolean).join(' · ');
  const [a, m, dd] = d.data.split('-').map(Number);
  return {
    data: dataBRdoPonto(d.data),
    semana: SEMANA_DO_PONTO[new Date(Date.UTC(a, m - 1, dd)).getUTCDay()],
    batidas,
    trabalhado: d.trabalhado_min ? horasDoPonto(d.trabalhado_min) : '',
    esperado: d.esperado_min ? horasDoPonto(d.esperado_min) : '',
    abonado: d.abonado_min ? horasDoPonto(d.abonado_min) : '',
    saldo: d.saldo_min !== null && (d.saldo_min !== 0 || d.trabalhado_min) ? saldoDoPonto(d.saldo_min) : '',
    ocorrencia,
  };
}

// ── Resumo diário do ponto no WhatsApp (chave "Fechamento Diário de Ponto") ──
//
// A chave existia na tela de Notificações e na mensagem de boas-vindas, mas
// nada era enviado (achado em 30/10/2026). Sai de manhã (cron
// /api/cron/ponto-diario), com o dia ANTERIOR inteiro: loja que fecha depois da
// meia-noite ainda tem saída para bater quando o "fim do dia" chega. O cálculo
// é o mesmo do banco de horas e do espelho do contador (calcularBancoDeHoras +
// linhaDoEspelho), para o número do WhatsApp bater com o do PDF.
let resumosDoPontoProntos = false;
async function garantirResumosDoPonto() {
  if (resumosDoPontoProntos) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ponto_resumos_enviados (
      store_chave TEXT NOT NULL,
      dia DATE NOT NULL,
      enviado_em TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (store_chave, dia)
    )
  `);
  resumosDoPontoProntos = true;
}

// ── "Já avisei": uma vez por loja, dia e tipo de aviso ──────────────────────
//
// Os crons de ausência de ponto e de checklist atrasado não gravavam nada: cada
// chamada repetia o WhatsApp para todos os donos (a rota fica aberta enquanto
// CRON_SECRET não existe, e a Vercel pode chamar duas vezes). Aviso repetido é o
// que derruba número de WhatsApp. `tipo` carrega o que torna o aviso o MESMO
// (ex.: o checklist, ou o conjunto de ausentes); a chave primária faz o resto.
let avisosEnviadosProntos = false;
async function garantirAvisosEnviados() {
  if (avisosEnviadosProntos) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS avisos_enviados (
      store_chave TEXT NOT NULL,
      dia DATE NOT NULL,
      tipo TEXT NOT NULL,
      enviado_em TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (store_chave, dia, tipo)
    )
  `);
  avisosEnviadosProntos = true;
}
/** true se este aviso AINDA NÃO tinha saído (e agora fica registrado); false se já saiu. */
async function reservarAviso(store, dia, tipo) {
  await garantirAvisosEnviados();
  const { rowCount } = await pool.query(
    'INSERT INTO avisos_enviados (store_chave, dia, tipo) VALUES (LOWER(TRIM($1)), $2, $3) ON CONFLICT DO NOTHING',
    [store, dia, tipo]
  );
  return rowCount > 0;
}

/** Texto do resumo de um dia da loja, ou null quando ninguém tinha nada no dia. */
function textoDoResumoDoPonto(store, dia, funcionarios) {
  const linhas = [];
  let faltas = 0, incompletos = 0;
  for (const f of funcionarios) {
    const d = f.dias.find(x => x.data === dia);
    if (!d) continue; // antes da primeira batida dessa pessoa
    if (!d.batidas.length && !d.falta && !d.abono && !d.incompleto) continue; // folga sem batida
    const l = linhaDoEspelho(d);
    // O "*" da batida ajustada à mão fecharia o negrito do WhatsApp.
    const batidas = l.batidas.map(b => b.replace(/\*$/, ' (ajustada)')).join(' · ');
    let texto = `• *${f.nome}*: ` + (batidas || '');
    if (d.falta) { texto += `❌ Falta`; faltas++; }
    else if (d.incompleto) { texto += ` — ⚠️ Batida faltando`; incompletos++; }
    else {
      if (l.trabalhado) texto += ` = ${l.trabalhado}`;
      if (l.saldo) texto += ` (saldo ${l.saldo})`;
      if (d.abono) texto += `${batidas ? ' — ' : ''}📄 ${l.ocorrencia}`;
    }
    linhas.push(texto);
  }
  if (!linhas.length) return null;
  const [a, m, dd] = dia.split('-').map(Number);
  const semana = SEMANA_DO_PONTO[new Date(Date.UTC(a, m - 1, dd)).getUTCDay()];
  const rodape = [`${linhas.length} pessoa(s)`];
  if (faltas) rodape.push(`${faltas} falta(s)`);
  if (incompletos) rodape.push(`${incompletos} com batida faltando`);
  return `📊 *FireCheck - Ponto de ${semana}, ${dataBRdoPonto(dia).slice(0, 5)}*\n` +
    `Loja *${store}*\n\n` +
    linhas.join('\n') +
    `\n\n${rodape.join(' · ')}`;
}

/** Planilha do fechamento: uma linha por funcionário e dia, mais a linha de total de cada um. */
function csvDoFechamento(dados) {
  // Excel em português: ";" separa as colunas e o BOM faz os acentos abrirem
  // certos. Célula que começa com = + - @ o Excel lê como fórmula ("-0h30" vira
  // #NOME?): o saldo negativo vai com o sinal de menos tipográfico e o positivo
  // sem o "+", para abrir como texto.
  const celula = (v) => {
    let t = String(v ?? '');
    if (/^-\d/.test(t)) t = '−' + t.slice(1);
    else if (/^\+\d/.test(t)) t = t.slice(1);
    if (/^[=+\-@]/.test(t)) t = "'" + t;
    return `"${t.replace(/"/g, '""')}"`;
  };
  const linhas = [['Funcionário', 'Escala', 'Data', 'Dia', 'Batidas', 'Trabalhado', 'Esperado', 'Abonado', 'Saldo', 'Ocorrência']];
  for (const f of dados.funcionarios) {
    const escala = f.escala || 'Sem escala vinculada';
    for (const d of f.dias) {
      const l = linhaDoEspelho(d);
      linhas.push([f.nome, escala, l.data, l.semana, l.batidas.join(' · '), l.trabalhado, l.esperado, l.abonado, l.saldo, l.ocorrencia]);
    }
    const t = f.totais;
    linhas.push([f.nome, escala, 'Total do período', '', '', horasDoPonto(t.trabalhado_min), horasDoPonto(t.esperado_min),
      horasDoPonto(t.abonado_min), saldoDoPonto(t.saldo_min), `${t.faltas} falta(s)`]);
  }
  return Buffer.from('﻿' + linhas.map(l => l.map(celula).join(';')).join('\r\n') + '\r\n', 'utf8');
}

/** Espelho de ponto em PDF: uma seção (uma ou mais páginas) por funcionário, como a impressão da aba Banco de horas. */
function formatarDocDoPonto(d, tipo) {
  const v = digitos(d);
  if (tipo === '2' || v.length === 11) return v.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
  return v.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
}

// Identificação para o espelho: empregador, trabalhadores (CPF, cargo,
// admissão, jornada) e as marcações desconsideradas de cada dia.
async function identificacaoDoEspelho(loja, dados, tz) {
  const empresa = await empresaDaLoja(loja);
  const ids = dados.funcionarios.map(f => f.user_id);
  const pessoas = {};
  if (ids.length) {
    const { rows } = await pool.query('SELECT id, cpf, cargo, data_admissao FROM users WHERE id = ANY($1::int[])', [ids]);
    for (const r of rows) pessoas[r.id] = { cpf: r.cpf, cargo: r.cargo, admissao: r.data_admissao ? new Date(r.data_admissao).toISOString().slice(0, 10) : null };
    for (const id of ids) {
      const e = await carregarEscalaDoFuncionario(pool, id).catch(() => null);
      const sc = e?.schedule;
      if (sc && pessoas[id]) pessoas[id].jornada = sc.intervalo_inicio && sc.intervalo_fim
        ? `${sc.hora_entrada}–${sc.intervalo_inicio} e ${sc.intervalo_fim}–${sc.hora_saida}` : `${sc.hora_entrada}–${sc.hora_saida}`;
    }
  }
  const desconsideradas = {};
  const { rows: fora } = await pool.query(
    `SELECT user_id, to_char(timestamp, 'YYYY-MM-DD') AS dia, to_char(timestamp, 'HH24:MI') AS hora, COALESCE(desconsiderada_motivo, 'sem motivo') AS motivo
       FROM ponto_records WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND desconsiderada = TRUE AND timestamp::date BETWEEN $2 AND $3
      ORDER BY timestamp`,
    [loja, dados.inicio, dados.fim]
  );
  for (const r of fora) ((desconsideradas[r.user_id] ||= {})[r.dia] ||= []).push({ hora: r.hora, motivo: r.motivo });
  const prazo = await prazoDoBancoDaLoja(loja).catch(() => null);
  return { empresa, pessoas, desconsideradas, prazo };
}

async function pdfDoFechamento(dados, { loja, inicio, fim, parcial, tz, ident = null }) {
  // Import sob demanda: o pdfkit só carrega na rota que gera o fechamento.
  const { default: PDFDocument } = await import('pdfkit');
  const doc = new PDFDocument({ size: 'A4', margin: 36, info: { Title: `Espelho de ponto — ${loja} — ${textoDoPeriodo(inicio, fim)}`, Author: 'FireCheck' } });
  const partes = [];
  doc.on('data', (p) => partes.push(p));
  const pronto = new Promise((ok, falha) => { doc.on('end', () => ok(Buffer.concat(partes))); doc.on('error', falha); });

  const X = doc.page.margins.left;
  const LARGURA = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const COLUNAS = [['Data', 66], ['Batidas', 178], ['Trabalhado', 48], ['Esperado', 44], ['Abonado', 42], ['Saldo', 40]];
  COLUNAS.push(['Ocorrência', LARGURA - COLUNAS.reduce((s, c) => s + c[1], 0)]);
  const fundoDaPagina = () => doc.page.height - doc.page.margins.bottom;
  const emitido = new Date().toLocaleString('pt-BR', { timeZone: tz });
  // Página que continua o funcionário diz de quem é: folha solta não fica sem dono.
  let deQuem = '';
  const novaPagina = () => {
    doc.addPage();
    doc.font('Helvetica').fontSize(8).fillColor('#6b7280').text(`${deQuem} · continuação`, X, doc.page.margins.top);
    doc.y += 4;
  };

  const desenharLinha = (valores, negrito, fundo) => {
    const fonte = () => doc.font(negrito ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.5);
    fonte();
    const altura = Math.max(...valores.map((v, i) => doc.heightOfString(String(v || ' '), { width: COLUNAS[i][1] - 6 }))) + 6;
    if (doc.y + altura > fundoDaPagina()) {
      novaPagina();
      desenharLinha(COLUNAS.map(c => c[0]), true, '#f3f4f6');
      fonte();
    }
    const y = doc.y;
    if (fundo) doc.rect(X, y, LARGURA, altura).fill(fundo);
    doc.fillColor('#111827');
    let x = X;
    valores.forEach((v, i) => { doc.text(String(v ?? ''), x + 3, y + 3, { width: COLUNAS[i][1] - 6 }); x += COLUNAS[i][1]; });
    doc.moveTo(X, y + altura).lineTo(X + LARGURA, y + altura).lineWidth(0.5).strokeColor('#d1d5db').stroke();
    doc.x = X;
    doc.y = y + altura;
  };

  dados.funcionarios.forEach((f, n) => {
    if (n > 0) doc.addPage();
    deQuem = f.nome;
    doc.fillColor('#111827').font('Helvetica-Bold').fontSize(14).text('Espelho de Ponto e Banco de Horas', X, doc.page.margins.top);
    // Identificação do art. 84 da Portaria 671: empregador, trabalhador,
    // jornada contratual e período.
    const emp = ident?.empresa;
    const pes = ident?.pessoas?.[f.user_id] || {};
    const docEmp = emp?.doc ? (emp.tipoDoc === '2' ? 'CPF ' : 'CNPJ ') + formatarDocDoPonto(emp.doc, emp.tipoDoc) : 'CNPJ não informado';
    doc.moveDown(0.3).font('Helvetica').fontSize(9)
      .text(`Empregador: ${emp?.razaoSocial || loja} · ${docEmp}${emp?.local ? ` · ${emp.local}` : ''}`)
      .text(`Período: ${dataBRdoPonto(inicio)} a ${dataBRdoPonto(fim)}${parcial ? ' (parcial)' : ''}`)
      .text(`Trabalhador: ${f.nome} · CPF ${pes.cpf ? formatarDocDoPonto(pes.cpf, '2') : 'não informado'}${pes.cargo ? ` · ${pes.cargo}` : ''}${pes.admissao ? ` · admissão ${dataBRdoPonto(pes.admissao)}` : ''}`)
      .text(f.escala
        ? `Jornada contratual: ${f.escala}${pes.jornada ? ` (${pes.jornada})` : ''}`
        : 'Sem escala vinculada (sem horas esperadas nem saldo)');
    doc.moveDown(0.6);
    desenharLinha(COLUNAS.map(c => c[0]), true, '#f3f4f6');
    let temManual = false;
    let temDesconsiderada = false;
    for (const d of f.dias) {
      const l = linhaDoEspelho(d);
      if (d.batidas.some(b => b.is_manual)) temManual = true;
      // Marcações efetuadas E tratadas (art. 84): a desconsiderada aparece, com o motivo.
      const fora = ident?.desconsideradas?.[f.user_id]?.[d.data] || [];
      if (fora.length) temDesconsiderada = true;
      const batidas = [...l.batidas, ...fora.map(x => `(desconsiderada ${x.hora}: ${x.motivo})`)];
      desenharLinha([`${l.semana} ${l.data}`, batidas.join(' · '), l.trabalhado, l.esperado, l.abonado, l.saldo, l.ocorrencia], false, null);
    }

    // Totais, nota e assinaturas não se separam numa quebra de página.
    if (doc.y + 180 > fundoDaPagina()) novaPagina();
    doc.y += 12;
    const t = f.totais;
    const totais = [
      ['Horas trabalhadas', horasDoPonto(t.trabalhado_min)],
      ['Horas esperadas', horasDoPonto(t.esperado_min)],
      ['Horas abonadas (atestado/feriado)', horasDoPonto(t.abonado_min)],
      ['Saldo do banco de horas', saldoDoPonto(t.saldo_min)],
      ['Faltas', String(t.faltas)],
      ['Dias com batida faltando', String(t.dias_incompletos)],
      ['Horas extras a 50%', horasDoPonto(t.extra50_min || 0)],
      ['Horas extras a 100% (domingo/feriado)', horasDoPonto(t.extra100_min || 0)],
      ['Horas noturnas (22h–5h)', horasDoPonto(t.noturno_min || 0)],
      ['Atrasos e saídas antecipadas', horasDoPonto(t.atraso_min || 0)],
      ['Intervalo suprimido (art. 71)', horasDoPonto(t.intervalo_suprimido_min || 0)],
      ['Descanso entre jornadas abaixo de 11 h', horasDoPonto(t.interjornada_faltou_min || 0)],
      ['DSR perdidos por falta', String(t.dsr_perdidos || 0)],
    ];
    const pz = ident?.prazo?.porFuncionario?.[f.user_id];
    if (pz) {
      totais.push([`Banco: vencidas no prazo de ${ident.prazo.meses} meses (pagar como extra 50%)`, horasDoPonto(pz.vencidas_min)]);
      const logo = pz.a_vencer.reduce((s, c) => s + c.minutos, 0);
      if (logo) totais.push(['Banco: vence nos próximos 30 dias', horasDoPonto(logo)]);
    }
    for (const [rotulo, valor] of totais) {
      const y = doc.y;
      doc.fillColor('#111827').font(rotulo.startsWith('Saldo') ? 'Helvetica-Bold' : 'Helvetica').fontSize(9)
        .text(rotulo, X, y, { width: 200 })
        .text(valor, X + 200, y, { width: 70, align: 'right' });
      doc.y = y + 14;
    }
    if (temManual || temDesconsiderada) {
      doc.font('Helvetica').fontSize(7.5).fillColor('#6b7280').text(
        '* marcação incluída pelo gestor, com motivo. As desconsideradas continuam guardadas, como a Portaria 671 exige; o motivo de cada uma está entre parênteses.',
        X, doc.y + 4, { width: LARGURA });
    }
    if (doc.y + 70 > fundoDaPagina()) novaPagina();
    const yAssinatura = doc.y + 44;
    doc.moveTo(X, yAssinatura).lineTo(X + 220, yAssinatura)
      .moveTo(X + LARGURA - 220, yAssinatura).lineTo(X + LARGURA, yAssinatura)
      .lineWidth(0.7).strokeColor('#111827').stroke();
    doc.fillColor('#111827').font('Helvetica').fontSize(8.5)
      .text(f.nome, X, yAssinatura + 4, { width: 220, align: 'center' })
      .text('Responsável', X + LARGURA - 220, yAssinatura + 4, { width: 220, align: 'center' });
    doc.fontSize(7).fillColor('#6b7280')
      .text(`FireCheck · emitido em ${emitido}${parcial ? ' · parcial, sujeito a ajustes até o fechamento' : ''}.`, X, yAssinatura + 30, { width: LARGURA });
  });
  doc.end();
  return pronto;
}

const escHtml = (t) => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Corpo do e-mail: resumo por funcionário; o dia a dia vai nos anexos. */
function htmlDoFechamento(dados, { loja, inicio, fim, parcial }) {
  const td = 'padding:6px 10px;border-bottom:1px solid #e5e7eb;';
  const linhas = dados.funcionarios.map(f => {
    const t = f.totais;
    const cor = t.saldo_min === null ? '#6b7280' : t.saldo_min < 0 ? '#dc2626' : '#059669';
    return `<tr>
      <td style="${td}">${escHtml(f.nome)}${f.sem_escala ? '<br><span style="font-size:11px;color:#6b7280">sem escala vinculada</span>' : ''}</td>
      <td style="${td}text-align:right">${horasDoPonto(t.trabalhado_min)}</td>
      <td style="${td}text-align:right">${horasDoPonto(t.esperado_min)}</td>
      <td style="${td}text-align:right">${horasDoPonto(t.abonado_min)}</td>
      <td style="${td}text-align:right;font-weight:bold;color:${cor}">${saldoDoPonto(t.saldo_min)}</td>
      <td style="${td}text-align:right">${t.faltas}</td>
    </tr>`;
  }).join('');
  const incompletos = dados.funcionarios.filter(f => f.totais.dias_incompletos > 0).length;
  const th = 'padding:6px 10px;background:#f3f4f6;text-align:right;font-size:12px;';
  return `<!doctype html><html lang="pt-BR"><body style="font-family:Arial,Helvetica,sans-serif;color:#111827;margin:0;padding:24px">
  <h2 style="margin:0 0 4px 0;font-size:18px">${parcial ? 'Ponto parcial' : 'Fechamento do ponto'} — ${escHtml(loja)}</h2>
  <p style="margin:0 0 16px 0;color:#4b5563">Período: ${dataBRdoPonto(inicio)} a ${dataBRdoPonto(fim)}${parcial ? ' (parcial, o período ainda não fechou)' : ''}</p>
  <table style="border-collapse:collapse;font-size:13px;min-width:480px">
    <thead><tr><th style="${th}text-align:left">Funcionário</th><th style="${th}">Trabalhadas</th><th style="${th}">Esperadas</th><th style="${th}">Abonadas</th><th style="${th}">Saldo</th><th style="${th}">Faltas</th></tr></thead>
    <tbody>${linhas}</tbody>
  </table>
  ${incompletos ? `<p style="color:#b45309;font-size:13px">${incompletos} funcionário(s) com dia de batida faltando: as horas desses dias não entram no total até o gestor corrigir.</p>` : ''}
  <p style="font-size:13px">O espelho de ponto completo (dia a dia, com as batidas, abonos e totais de cada funcionário) vai anexo em <strong>PDF</strong>, e as mesmas linhas em <strong>CSV</strong> para abrir no Excel.</p>
  <p style="font-size:12px;color:#6b7280">Horas abonadas: atestado, falta justificada e feriado lançados pelo gestor. Para responder, é só responder este e-mail — a resposta vai para a loja.</p>
  <p style="font-size:12px;color:#6b7280">Enviado automaticamente pelo FireCheck.</p>
</body></html>`;
}

// O FireCheck não tinha envio de e-mail. Resend por fetch, sem SDK: o domínio
// firehubfood.com.br já está verificado no Resend do grupo. RESEND_API_URL só
// existe para o teste local apontar para um servidor falso.
async function enviarEmail({ para, assunto, html, anexos = [], responderPara }) {
  const chave = process.env.RESEND_API_KEY;
  if (!chave) {
    console.warn('[E-mail] RESEND_API_KEY ausente — e-mail não enviado:', assunto);
    return { ok: false, motivo: 'O envio de e-mail não está configurado no servidor (RESEND_API_KEY).' };
  }
  try {
    const r = await fetch(process.env.RESEND_API_URL || 'https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: process.env.EMAIL_FROM || 'FireCheck <noreply@firehubfood.com.br>',
        to: para,
        subject: assunto,
        html,
        ...(responderPara ? { reply_to: responderPara } : {}),
        attachments: anexos.map(a => ({ filename: a.nome, content: a.conteudo.toString('base64') })),
      }),
      signal: AbortSignal.timeout(20000),
    });
    const corpo = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, motivo: `O provedor de e-mail recusou o envio (${r.status}${corpo.message ? `: ${corpo.message}` : ''}).` };
    return { ok: true, id: corpo.id || null };
  } catch (e) {
    return { ok: false, motivo: `Não foi possível falar com o provedor de e-mail (${e.message}).` };
  }
}

/**
 * Monta e manda o fechamento de [inicio, fim] ao contador da loja.
 * automatico: o cron só manda se o período nunca saiu (ou se a última tentativa
 * falhou). O envio pelo botão manda sempre — é o dono pedindo de novo.
 */
async function enviarFechamentoDoPonto({ store, inicio, fim, parcial = false, enviadoPor, automatico = false }) {
  await garantirFechamentosEnviados();
  // Dono com e-mail do contador primeiro: é o cadastro que a tela de Configurações grava.
  const { rows: donos } = await pool.query(
    `SELECT store, COALESCE(NULLIF(TRIM(store_name), ''), store) AS loja, email, timezone, contador_email
       FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master')
      ORDER BY (role = 'admin') DESC, (COALESCE(TRIM(contador_email), '') <> '') DESC, id LIMIT 1`,
    [store]
  );
  const dono = donos[0];
  if (!dono) return { ok: false, status: 'erro', motivo: 'Loja não encontrada.' };
  const para = emailsDoContador(dono.contador_email);
  if (para.length === 0) {
    return { ok: false, status: 'sem_email', motivo: 'Nenhum e-mail de contador cadastrado: preencha "E-mail do Contador" em Configurações Gerais do ponto e salve.' };
  }
  const loja = dono.store;
  // Envio que falhou não apaga o registro de um envio que deu certo do mesmo período.
  const registrar = (status, motivo) => pool.query(
    `INSERT INTO ponto_fechamentos_enviados (store, inicio, fim, para, status, motivo, enviado_em, enviado_por)
     VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7)
     ON CONFLICT (store, inicio, fim) DO UPDATE
        SET para = EXCLUDED.para, status = EXCLUDED.status, motivo = EXCLUDED.motivo, enviado_em = NOW(), enviado_por = EXCLUDED.enviado_por
      WHERE NOT (ponto_fechamentos_enviados.status = 'enviado' AND EXCLUDED.status <> 'enviado')`,
    [loja, inicio, fim, para.join(', '), status, motivo || null, enviadoPor || null]
  );

  if (automatico) {
    // Reivindica o período antes de montar: duas rodadas do cron ao mesmo tempo
    // não mandam o mesmo fechamento duas vezes. 'enviando' parado há mais de 15
    // minutos é uma rodada que morreu no meio, e pode ser retomado.
    const { rows } = await pool.query(
      `INSERT INTO ponto_fechamentos_enviados (store, inicio, fim, para, status, enviado_por)
       VALUES ($1, $2, $3, $4, 'enviando', $5)
       ON CONFLICT (store, inicio, fim) DO UPDATE
          SET status = 'enviando', para = EXCLUDED.para, motivo = NULL, enviado_em = NOW(), enviado_por = EXCLUDED.enviado_por
        WHERE ponto_fechamentos_enviados.status = 'erro'
           OR (ponto_fechamentos_enviados.status = 'enviando' AND ponto_fechamentos_enviados.enviado_em < NOW() - INTERVAL '15 minutes')
       RETURNING id`,
      [loja, inicio, fim, para.join(', '), enviadoPor || null]
    );
    if (rows.length === 0) return { ok: false, status: 'ja_enviado', motivo: 'Este período já foi enviado ao contador.' };
  }

  try {
    const tz = fusoDaLoja(dono.timezone);
    const dados = await calcularBancoDeHoras(pool, loja, { inicio, fim, tz });
    if (!dados.funcionarios.some(f => f.dias.some(d => d.batidas.length > 0))) {
      const motivo = 'Nenhuma batida de ponto no período: não há o que mandar ao contador.';
      if (automatico) await registrar('ignorado', motivo);
      return { ok: false, status: 'ignorado', motivo };
    }
    const nomeDaLoja = dono.loja;
    const sufixo = `${String(nomeDaLoja).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'loja'}-${inicio}-a-${fim}`;
    const pdf = await pdfDoFechamento(dados, { loja: nomeDaLoja, inicio, fim, parcial, tz, ident: await identificacaoDoEspelho(loja, dados, tz) });
    const envio = await enviarEmail({
      para,
      assunto: `${parcial ? 'Ponto parcial' : 'Fechamento do ponto'} — ${nomeDaLoja} — ${textoDoPeriodo(inicio, fim)}`,
      html: htmlDoFechamento(dados, { loja: nomeDaLoja, inicio, fim, parcial }),
      anexos: [
        { nome: `espelho-ponto-${sufixo}.pdf`, conteudo: pdf },
        { nome: `ponto-${sufixo}.csv`, conteudo: csvDoFechamento(dados) },
      ],
      responderPara: dono.email || undefined,
    });
    await registrar(envio.ok ? 'enviado' : 'erro', envio.ok ? null : envio.motivo);
    if (!envio.ok) console.error('[Fechamento do ponto]', loja, inicio, fim, envio.motivo);
    return envio.ok
      ? { ok: true, status: 'enviado', para, inicio, fim }
      : { ok: false, status: 'erro', motivo: envio.motivo };
  } catch (e) {
    console.error('[Fechamento do ponto]', loja, inicio, fim, e);
    const motivo = `Erro ao montar o fechamento: ${e.message}`;
    await registrar('erro', motivo).catch(() => {});
    return { ok: false, status: 'erro', motivo };
  }
}


export default async function handler(req, res) {
  // ── CORS Restrito ──
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    // Permitir requests sem origin (ex: mobile apps, curl) mas sem cookie sharing
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGINS[0]);
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS,DELETE');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  // ── Headers de Segurança ──
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  if (req.method === 'OPTIONS') return res.status(200).end();

  if (!migrationsRun) {
    try {
      await pool.query('ALTER TABLE checklists ADD COLUMN IF NOT EXISTS tasks TEXT');
      await pool.query('ALTER TABLE checklists ADD COLUMN IF NOT EXISTS recurrence TEXT');
      await pool.query('ALTER TABLE checklists ADD COLUMN IF NOT EXISTS scheduled_date TEXT');
      await pool.query('ALTER TABLE checklists ADD COLUMN IF NOT EXISTS janela_dias INTEGER');
      await pool.query('ALTER TABLE checklists ADD COLUMN IF NOT EXISTS require_selfie BOOLEAN DEFAULT FALSE');
      await pool.query('ALTER TABLE checklists ADD COLUMN IF NOT EXISTS weekdays TEXT');
      await pool.query('ALTER TABLE checklist_submissions ADD COLUMN IF NOT EXISTS checklist_id INTEGER');
      await pool.query('ALTER TABLE checklist_submissions ADD COLUMN IF NOT EXISTS retry_count INTEGER DEFAULT 0');
      // Envio feito depois de a IA ter apontado o erro na tela do funcionário.
      // Fica em coluna própria, e não só dentro do JSON de feedback, porque o
      // painel precisa filtrar e contar isso sem abrir cada submissão.
      await pool.query('ALTER TABLE checklist_submissions ADD COLUMN IF NOT EXISTS enviado_ciente BOOLEAN DEFAULT FALSE');
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'active'");
      // Carimbo da última troca de senha. Todo token emitido antes dele deixa de
      // valer — é o que faz "redefinir a senha" realmente expulsar quem entrou
      // com um token roubado. Nulo em quem nunca trocou, e nulo não derruba nada.
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMP");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS photo TEXT");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS camera_expiration TIMESTAMP");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(50)");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS ponto_active BOOLEAN DEFAULT FALSE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS finance_active BOOLEAN DEFAULT FALSE");
      // ── O nome da loja deixa de ser duas coisas ao mesmo tempo ──
      // `store` é o que separa um cliente do outro: aparece em treze tabelas e em
      // setenta e oito consultas. Só que era também o nome que o lojista digita e
      // reedita no Perfil da Empresa — ou seja, a identidade da conta mudava toda
      // vez que ele resolvia caprichar no nome, e cada mudança tinha que ser
      // perseguida por todas as tabelas antes que algo ficasse para trás.
      //
      // Pior: como identidade, o nome não é confiável. Duas contas que digitem
      // "Teste" viram, para o banco, a mesma loja — uma passa a enxergar os
      // checklists da outra sem nunca ter feito nada de errado.
      //
      // A partir daqui `store` é chave e não muda mais; `store_name` é o rótulo
      // que o cliente vê e edita à vontade, inclusive repetido. Renomear a empresa
      // deixa de mexer em dado nenhum.
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS store_name TEXT");
      await pool.query("UPDATE users SET store_name = store WHERE store_name IS NULL AND store IS NOT NULL");

      // ── Ocorrências e descartes registrados pelo funcionário ──
      // O checklist cobre o que é previsto. O que sai da rotina — o freezer que
      // descongelou, a caixa de tomate que veio estragada — não tinha onde ser
      // dito, e virava conversa de corredor que não chega ao dono.
      //
      // As duas coisas moram na mesma tabela porque são o mesmo gesto (alguém no
      // chão relatando um fato, com foto opcional) e mudam só nos campos de
      // quantidade e valor. `tipo` separa as duas na leitura.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ocorrencias (
          id SERIAL PRIMARY KEY,
          store TEXT,
          tipo TEXT NOT NULL DEFAULT 'ocorrencia',
          employee_name TEXT,
          employee_id INTEGER,
          descricao TEXT,
          photo TEXT,
          item TEXT,
          quantidade TEXT,
          unidade TEXT,
          valor_estimado NUMERIC(10,2),
          motivo TEXT,
          resolvido BOOLEAN DEFAULT FALSE,
          created_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')
        )
      `);
      await pool.query('CREATE INDEX IF NOT EXISTS idx_ocorrencias_store_data ON ocorrencias (store, created_at DESC)');
      // ── Integração com o FireHub ──
      // Uma linha por loja do FireCheck ligada a uma loja do FireHub. A chave
      // foi gerada pelo FireHub e volta no Authorization de cada descarte.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS integracao_firehub (
          store TEXT PRIMARY KEY,
          firehub_loja_id TEXT NOT NULL,
          firehub_loja_nome TEXT,
          chave TEXT NOT NULL,
          url TEXT NOT NULL,
          conectado_por TEXT,
          conectado_em TIMESTAMPTZ DEFAULT now()
        )
      `);
      // 'enviado' ou 'erro: <motivo curto>'. Nulo = ainda não foi (ou a loja
      // não estava ligada). É o que o reenvio procura.
      await pool.query('ALTER TABLE ocorrencias ADD COLUMN IF NOT EXISTS firehub_status TEXT');
      // Avisos novos nascem ligados: quem acabou de registrar um descarte espera
      // que o dono saiba, e o dono desliga se não quiser.
      // Quando cada aviso de saúde do sistema foi mandado. Sem isto, um WhatsApp
      // fora do ar renderia um alerta a cada meia hora, e alerta que repete vira
      // alerta que se ignora.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS avisos_sistema (
          chave TEXT PRIMARY KEY,
          ultimo_envio TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      // Limpeza pontual: na estreia do vigia, em 29/08/2026 às 02:00, o carimbo
      // foi gravado antes do envio e o envio falhou. Aquele carimbo comprou seis
      // horas de silêncio para um aviso que nunca saiu, e precisa sumir para a
      // próxima passagem tentar de novo. A data no filtro faz esta linha deixar
      // de casar com qualquer coisa logo depois — pode ser removida a qualquer
      // momento.
      await pool.query(
        "DELETE FROM avisos_sistema WHERE chave = 'whatsapp_fora' AND ultimo_envio < TIMESTAMPTZ '2026-08-29 06:00:00+00'"
      );
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_ocorrencia BOOLEAN DEFAULT TRUE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_descarte BOOLEAN DEFAULT TRUE");
      // A Auditoria em Tempo Real (GET /api/submissions) lê estas duas colunas.
      // Antes só nasciam dentro de POST /api/resolve-submission: banco novo dava
      // 500 no dashboard até alguém dar a primeira baixa.
      await pool.query("ALTER TABLE checklist_submissions ADD COLUMN IF NOT EXISTS resolved_by VARCHAR(255)");
      await pool.query("ALTER TABLE checklist_submissions ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ");
      // ── Cota de Checklists ──
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS checklist_limit INTEGER DEFAULT 300");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS checklists_used INTEGER DEFAULT 0");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS quota_reset_date TIMESTAMP");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_creations_used INTEGER DEFAULT 0");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS upgrade_alert_sent BOOLEAN DEFAULT FALSE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS ponto_limit INTEGER DEFAULT 5");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS ponto_last_worked_day TIMESTAMP");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS cakto_subscription_id VARCHAR(100)");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS cakto_ponto_subscription_id VARCHAR(100)");
      // Código do afiliado da Cakto que trouxe o cliente pelo site (ver src/afiliado.js).
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS cakto_afiliado VARCHAR(40)");
      // ── Módulos pagos pelo boleto do FireHub (sincronizarComFirehub) ──
      // checklists_active só vale para quem segue o FireHub: as contas da Cakto
      // e dos códigos nunca tiveram chave de checklist e continuam como estão.
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS cobranca_firehub BOOLEAN DEFAULT FALSE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS checklists_active BOOLEAN DEFAULT TRUE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS firehub_motivo TEXT");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS firehub_sincronizado_em TIMESTAMPTZ");
      // Migrar limites de ponto para planos existentes
      await pool.query("UPDATE users SET ponto_limit = 15 WHERE plan IN ('pro', 'pro_mensal', 'mensal') AND (ponto_limit IS NULL OR ponto_limit = 5)");
      await pool.query("UPDATE users SET ponto_limit = 50 WHERE plan IN ('business', 'business_mensal', 'anual') AND (ponto_limit IS NULL OR ponto_limit = 5)");
      await pool.query("UPDATE users SET ponto_limit = 999999 WHERE plan = 'enterprise' OR role = 'master'");
      // Migrar planos existentes para os limites corretos
      await pool.query("UPDATE users SET checklist_limit = 600 WHERE plan IN ('mensal', 'pro', 'pro_mensal') AND checklist_limit = 300");
      await pool.query("UPDATE users SET checklist_limit = 1500 WHERE plan IN ('anual', 'business', 'business_mensal') AND checklist_limit = 300");
      await pool.query("UPDATE users SET checklist_limit = 999999 WHERE plan IN ('enterprise') OR role = 'master'");
      // Setar quota_reset_date para quem não tem
      await pool.query("UPDATE users SET quota_reset_date = NOW() + INTERVAL '30 days' WHERE quota_reset_date IS NULL AND role = 'admin'");
      // ── Integração Bill SaaS ──
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS bill_user_id TEXT");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS bill_token TEXT");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS bill_name TEXT");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS bill_plan TEXT");
      // ── Permissões do Gestor ──
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS permissions TEXT");
      // Fim do período de teste. Quando nulo, vale a regra antiga de 7 dias a
      // partir de created_at. Preenchido, permite estender o teste de um cliente
      // sem falsificar a data de criação da conta.
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMP");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS video_plays (
          id SERIAL PRIMARY KEY,
          ip VARCHAR(255),
          play_date DATE,
          UNIQUE(ip, play_date)
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS site_visits (
          id SERIAL PRIMARY KEY,
          ip VARCHAR(255),
          visit_date DATE,
          UNIQUE(ip, visit_date)
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS quiz_video_plays (
          id SERIAL PRIMARY KEY,
          ip VARCHAR(255),
          play_date DATE,
          UNIQUE(ip, play_date)
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS live_pings (
          ip VARCHAR(255) PRIMARY KEY,
          last_ping TIMESTAMP,
          device_type VARCHAR(50) DEFAULT 'unknown'
        )
      `);
      await pool.query("ALTER TABLE site_visits ADD COLUMN IF NOT EXISTS device_type VARCHAR(50) DEFAULT 'unknown'");
      await pool.query("ALTER TABLE live_pings ADD COLUMN IF NOT EXISTS device_type VARCHAR(50) DEFAULT 'unknown'");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS quiz_responses (
          id SERIAL PRIMARY KEY,
          session_id VARCHAR(255) UNIQUE,
          ip VARCHAR(255),
          created_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo'),
          last_updated_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo'),
          last_step INTEGER DEFAULT -1,
          q1_answer VARCHAR(255),
          q2_answer VARCHAR(255),
          q3_answer VARCHAR(255),
          q4_answer VARCHAR(255),
          completed BOOLEAN DEFAULT FALSE,
          clicked_cta BOOLEAN DEFAULT FALSE
        )
      `);
      await pool.query("ALTER TABLE quiz_responses ADD COLUMN IF NOT EXISTS clicked_cta BOOLEAN DEFAULT FALSE");
      await pool.query("ALTER TABLE quiz_responses ADD COLUMN IF NOT EXISTS clicked_button VARCHAR(255)");
      // Painel de conversão do site (21/11/2026): clicked_button guarda só o ÚLTIMO
      // clique (o play do vídeo apagava o "assinar"); estas colunas não se perdem.
      await pool.query("ALTER TABLE quiz_responses ADD COLUMN IF NOT EXISTS checkout_plan VARCHAR(40)");
      await pool.query("ALTER TABLE quiz_responses ADD COLUMN IF NOT EXISTS clicou_planos BOOLEAN DEFAULT FALSE");
      await pool.query("ALTER TABLE quiz_responses ADD COLUMN IF NOT EXISTS clicou_whatsapp BOOLEAN DEFAULT FALSE");
      await pool.query("ALTER TABLE quiz_responses ADD COLUMN IF NOT EXISTS anuncio VARCHAR(150)");
      await pool.query("ALTER TABLE quiz_responses ADD COLUMN IF NOT EXISTS deu_play BOOLEAN DEFAULT FALSE");
      await pool.query("ALTER TABLE quiz_responses ADD COLUMN IF NOT EXISTS video_ate_o_fim BOOLEAN DEFAULT FALSE");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS behavior_events (
          id SERIAL PRIMARY KEY,
          session_id VARCHAR(255),
          ip VARCHAR(255),
          event_type VARCHAR(100),
          event_data TEXT,
          page VARCHAR(255),
          device_type VARCHAR(50) DEFAULT 'unknown',
          created_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')
        )
      `);
      // ── Tabela de Ponto ──
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ponto_records (
          id SERIAL PRIMARY KEY,
          user_id INTEGER,
          user_name VARCHAR(255),
          store VARCHAR(255),
          type VARCHAR(10),
          timestamp TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo'),
          latitude DECIMAL(10, 8),
          longitude DECIMAL(11, 8),
          accuracy DECIMAL(10, 2),
          selfie_url TEXT,
          address TEXT,
          device_info TEXT
        )
      `);
      // ── Migrar colunas com nomes antigos da tabela ponto_records ──
      await pool.query(`
        DO $$ 
        BEGIN
          -- Se punch_type existe, dropar type duplicado e renomear punch_type -> type
          IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ponto_records' AND column_name = 'punch_type') THEN
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ponto_records' AND column_name = 'type') THEN
              ALTER TABLE ponto_records DROP COLUMN type;
            END IF;
            ALTER TABLE ponto_records RENAME COLUMN punch_type TO type;
          END IF;
          -- Se punch_timestamp existe, dropar timestamp duplicado e renomear
          IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ponto_records' AND column_name = 'punch_timestamp') THEN
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'ponto_records' AND column_name = 'timestamp') THEN
              ALTER TABLE ponto_records DROP COLUMN "timestamp";
            END IF;
            ALTER TABLE ponto_records RENAME COLUMN punch_timestamp TO "timestamp";
          END IF;
        END $$;
      `);
      // ── Garantir TODAS as colunas na tabela ponto_records ──
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS user_id INTEGER");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS user_name VARCHAR(255)");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS store VARCHAR(255)");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS type VARCHAR(10)");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS \"timestamp\" TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS latitude DECIMAL(10, 8)");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS longitude DECIMAL(11, 8)");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS accuracy DECIMAL(10, 2)");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS selfie_url TEXT");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS address TEXT");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS device_info TEXT");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS is_manual BOOLEAN DEFAULT FALSE");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS notes TEXT");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS edited_by TEXT");
      await pool.query("ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP");
      // ── Dropar colunas antigas que sobraram (sem dados relevantes) ──
      await pool.query("ALTER TABLE ponto_records DROP COLUMN IF EXISTS punch_type");
      await pool.query("ALTER TABLE ponto_records DROP COLUMN IF EXISTS punch_timestamp");
      // ── Registro fiel (Portaria MTP 671/2021, arts. 74, 79, 81 e 82) ──
      // A marcação original nunca é alterada nem apagada: o tratamento
      // (corrigir, excluir, incluir) marca a original como desconsiderada e
      // grava a incluída como outra linha (fonte 'I'), cada uma com motivo,
      // quem e quando — como o AEJ pede (tpMarc "D", fonteMarc "I"). A original
      // ganha NSR por empregador e o hash SHA-256 encadeado do AFD (tipo 7);
      // `linha_afd` é a linha exata gravada no momento da marcação.
      for (const col of [
        'nsr BIGINT', 'hash TEXT', 'linha_afd TEXT', 'marcado_em TIMESTAMPTZ', 'gravado_em TIMESTAMPTZ',
        'coletor VARCHAR(2)', 'offline BOOLEAN DEFAULT FALSE', 'cpf VARCHAR(11)', "fonte VARCHAR(1) DEFAULT 'O'",
        'motivo TEXT', 'desconsiderada BOOLEAN DEFAULT FALSE', 'desconsiderada_motivo TEXT',
        'desconsiderada_por TEXT', 'desconsiderada_em TIMESTAMPTZ', 'substitui_id INTEGER',
      ]) await pool.query(`ALTER TABLE ponto_records ADD COLUMN IF NOT EXISTS ${col}`);
      // As manuais de antes desta mudança são inclusões do gestor.
      await pool.query("UPDATE ponto_records SET fonte = 'I' WHERE is_manual = TRUE AND nsr IS NULL AND fonte = 'O'");
      await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS ponto_records_nsr_loja ON ponto_records (LOWER(TRIM(store)), nsr) WHERE nsr IS NOT NULL');
      await pool.query(`CREATE TABLE IF NOT EXISTS ponto_nsr (
        store TEXT PRIMARY KEY, ultimo BIGINT NOT NULL DEFAULT 0, ultimo_hash TEXT
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS ponto_afd_eventos (
        id SERIAL PRIMARY KEY, store TEXT NOT NULL, nsr BIGINT NOT NULL, tipo SMALLINT NOT NULL,
        gravado_em TIMESTAMPTZ NOT NULL DEFAULT now(), dados JSONB NOT NULL, UNIQUE (store, nsr)
      )`);
      await pool.query(`CREATE TABLE IF NOT EXISTS ponto_tratamentos (
        id SERIAL PRIMARY KEY, store TEXT NOT NULL, record_id INTEGER, user_id INTEGER, acao TEXT NOT NULL,
        antes JSONB, depois JSONB, motivo TEXT, por TEXT, em TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await pool.query('CREATE INDEX IF NOT EXISTS ponto_tratamentos_loja ON ponto_tratamentos (store, em DESC)');
      // Identificação que a Portaria 671 exige no comprovante, no espelho, no
      // AFD e no AEJ: do empregador (na linha do dono) e do trabalhador.
      for (const col of [
        'ponto_feriados_nacionais BOOLEAN DEFAULT TRUE', 'ponto_regime VARCHAR(10)', 'ponto_banco_meses INTEGER',
        'cpf VARCHAR(11)', 'pis VARCHAR(11)', 'cargo TEXT', 'data_admissao DATE', 'matricula_esocial TEXT',
        'empregador_tipo VARCHAR(1)', 'empregador_doc VARCHAR(14)', 'razao_social TEXT', 'local_prestacao TEXT', 'cno_caepf VARCHAR(14)',
      ]) await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${col}`);
      // ── Tabela de Câmeras ──
      await pool.query(`
        CREATE TABLE IF NOT EXISTS store_cameras (
          id SERIAL PRIMARY KEY,
          store VARCHAR(255),
          name VARCHAR(255),
          url TEXT,
          username VARCHAR(255),
          password VARCHAR(255),
          ai_commands TEXT,
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      // ── FCM Token para Push Notifications ──
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS fcm_token TEXT");
      // ── Fuso Horário da Loja ──
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS timezone VARCHAR(50) DEFAULT 'America/Sao_Paulo'");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS contador_email VARCHAR(255)");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS fechamento_dia VARCHAR(50) DEFAULT 'ultimo_dia'");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS ponto_hora_entrada VARCHAR(5) DEFAULT '08:00'");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS ponto_hora_saida VARCHAR(5) DEFAULT '18:00'");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS ponto_tolerancia INTEGER DEFAULT 15");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp_active BOOLEAN DEFAULT TRUE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp_phone VARCHAR(50)");
      // WhatsApp da própria loja (instância no servidor de WhatsApp) e os números
      // extras que recebem os avisos — moram no dono. Ver enviarWhatsapp.
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp_loja JSONB");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_destinos TEXT");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_ponto_atraso BOOLEAN DEFAULT TRUE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_checklist_reprovado BOOLEAN DEFAULT TRUE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_checklist_atrasado BOOLEAN DEFAULT TRUE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_ponto_diario BOOLEAN DEFAULT TRUE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_ponto_ausencia BOOLEAN DEFAULT TRUE");
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS wa_checklist_aprovado BOOLEAN DEFAULT TRUE");
      // Quando o telefone (ou o WhatsApp) do cadastro mudou pela última vez: o
      // "esqueci minha senha" não manda senha para um número trocado há pouco.
      await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_changed_at TIMESTAMPTZ");
      // ── Tabela de Veículos e melhorias de checklists ──
      await pool.query(`
        CREATE TABLE IF NOT EXISTS vehicles (
          id SERIAL PRIMARY KEY,
          store VARCHAR(255),
          plate VARCHAR(50),
          model VARCHAR(255),
          brand VARCHAR(255),
          color VARCHAR(50),
          year INTEGER,
          current_km DECIMAL(10, 2),
          photo_url TEXT,
          status VARCHAR(50) DEFAULT 'ativo',
          employee_id INTEGER,
          tasks TEXT,
          schedule_type VARCHAR(50) DEFAULT 'manual',
          schedule_data TEXT,
          last_requested_at TIMESTAMP,
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      await pool.query("ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS employee_id INTEGER");
      await pool.query("ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS tasks TEXT");
      await pool.query("ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS schedule_type VARCHAR(50) DEFAULT 'manual'");
      await pool.query("ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS schedule_data TEXT");
      await pool.query("ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS last_requested_at TIMESTAMP");
      await pool.query("ALTER TABLE checklists ADD COLUMN IF NOT EXISTS category VARCHAR(100) DEFAULT 'geral'");
      await pool.query("ALTER TABLE checklists ADD COLUMN IF NOT EXISTS assigned_to TEXT");
      await pool.query("ALTER TABLE checklists ADD COLUMN IF NOT EXISTS require_signature BOOLEAN DEFAULT FALSE");
      await pool.query("ALTER TABLE checklists ADD COLUMN IF NOT EXISTS asset_link_type VARCHAR(100)");
      await pool.query("ALTER TABLE checklist_submissions ADD COLUMN IF NOT EXISTS vehicle_id INTEGER");
      await pool.query("ALTER TABLE checklist_submissions ADD COLUMN IF NOT EXISTS signature TEXT");
      // ── Normalização de Atribuição de Checklists/Listas de Compras ──
      await pool.query("UPDATE checklists SET assigned_to = NULL WHERE assigned_to = 'todos' OR assigned_to = '\"todos\"' OR assigned_to = 'pendente' OR assigned_to = '[]' OR assigned_to = 'null' OR assigned_to = '\"null\"' OR assigned_to = ''");
      await pool.query("UPDATE shopping_lists SET assigned_to = NULL WHERE assigned_to = 'todos' OR assigned_to = '\"todos\"' OR assigned_to = 'pendente' OR assigned_to = '[]' OR assigned_to = 'null' OR assigned_to = '\"null\"' OR assigned_to = ''");
      // ── Tabela de Conversas WhatsApp (Chatbot) ──
      await pool.query(`
        CREATE TABLE IF NOT EXISTS wa_conversations (
          id SERIAL PRIMARY KEY,
          phone VARCHAR(50) NOT NULL,
          user_id INTEGER,
          store VARCHAR(255),
          role VARCHAR(20),
          messages JSONB DEFAULT '[]',
          last_intent VARCHAR(100),
          context JSONB DEFAULT '{}',
          updated_at TIMESTAMP DEFAULT NOW(),
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      await pool.query("CREATE INDEX IF NOT EXISTS idx_wa_conv_phone ON wa_conversations(phone)");
      // ── Tabela de Listas de Compras (Módulo de Compras) ──
      await pool.query(`
        CREATE TABLE IF NOT EXISTS shopping_lists (
          id SERIAL PRIMARY KEY,
          store VARCHAR(255) NOT NULL,
          title VARCHAR(255) NOT NULL,
          recurrence VARCHAR(50) DEFAULT 'weekly',
          weekdays TEXT,
          scheduled_date TEXT,
          assigned_to TEXT,
          category VARCHAR(100) DEFAULT 'compras',
          active BOOLEAN DEFAULT TRUE,
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS shopping_items (
          id SERIAL PRIMARY KEY,
          shopping_list_id INTEGER REFERENCES shopping_lists(id) ON DELETE CASCADE,
          name VARCHAR(255) NOT NULL,
          unit VARCHAR(50) DEFAULT 'un',
          min_stock DECIMAL(10,2) DEFAULT 0,
          current_stock DECIMAL(10,2),
          category VARCHAR(100) DEFAULT 'geral',
          sort_order INTEGER DEFAULT 0
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS shopping_submissions (
          id SERIAL PRIMARY KEY,
          shopping_list_id INTEGER REFERENCES shopping_lists(id),
          store VARCHAR(255),
          employee_name VARCHAR(255),
          items JSONB,
          below_minimum JSONB,
          notes TEXT,
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS work_schedules (
          id SERIAL PRIMARY KEY,
          store VARCHAR(255) NOT NULL,
          name VARCHAR(100) NOT NULL,
          type VARCHAR(20) DEFAULT 'fixed',
          hora_entrada VARCHAR(5) DEFAULT '08:00',
          hora_saida VARCHAR(5) DEFAULT '18:00',
          intervalo_inicio VARCHAR(5),
          intervalo_fim VARCHAR(5),
          tolerancia INTEGER DEFAULT 15,
          cycle_work_days INTEGER,
          cycle_off_days INTEGER,
          saturday_active BOOLEAN DEFAULT TRUE,
          sunday_active BOOLEAN DEFAULT FALSE,
          color VARCHAR(7) DEFAULT '#3B82F6',
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS schedule_weekdays (
          id SERIAL PRIMARY KEY,
          schedule_id INTEGER REFERENCES work_schedules(id) ON DELETE CASCADE,
          weekday INTEGER NOT NULL,
          is_workday BOOLEAN DEFAULT TRUE,
          hora_entrada VARCHAR(5),
          hora_saida VARCHAR(5),
          intervalo_inicio VARCHAR(5),
          intervalo_fim VARCHAR(5)
        )
      `);
      await pool.query(`
        ALTER TABLE users ADD COLUMN IF NOT EXISTS schedule_id INTEGER;
      `);
      migrationsRun = true;

      // ── Webhook da Evolution API: segue o estado do chatbot ──
      //
      // Este bloco roda a cada partida a frio. Enquanto mandava enabled:true
      // fixo, desligar o webhook no painel da Evolution não durava: a próxima
      // requisição religava sozinha. Agora ele obedece a WHATSAPP_CHATBOT.
      //
      // Os avisos não passam por aqui: são POST /message/sendText, de saída.
      // Mexer no webhook não os afeta.
      try {
        const evoUrl = process.env.EVOLUTION_API_URL;
        const evoKey = process.env.EVOLUTION_API_KEY;
        const evoInstance = process.env.EVOLUTION_INSTANCE || 'firecheck';
        if (evoUrl && evoKey) {
          const alvo = process.env.WHATSAPP_WEBHOOK_SECRET
            ? 'https://www.firecheckapp.com.br/api/webhooks/whatsapp?secret=' + encodeURIComponent(process.env.WHATSAPP_WEBHOOK_SECRET)
            : 'https://www.firecheckapp.com.br/api/webhooks/whatsapp';
          const eventos = ['MESSAGES_UPSERT'];

          // A v2 da Evolution quer os campos dentro de um objeto `webhook`; a v1
          // queria no primeiro nível. Este servidor respondia
          // `instance requires property "webhook"` a cada tentativa — ou seja, o
          // webhook do chatbot nunca chegou a ser configurado — e o log dizia
          // "configurado com sucesso" porque ninguém olhava o status da resposta.
          //
          // Tenta o formato novo e cai para o antigo, que é o único jeito de
          // servir as duas versões sem saber de antemão qual está do outro lado.
          const formatos = [
            { webhook: { enabled: chatbotWhatsAppLigado, url: alvo, byEvents: false, base64: false, events: eventos } },
            { enabled: chatbotWhatsAppLigado, url: alvo, webhookByEvents: false, webhook_by_events: false, events: eventos },
          ];

          let configurado = false;
          let ultimoErro = '';
          for (const corpo of formatos) {
            const resposta = await fetch(`${evoUrl}/webhook/set/${evoInstance}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'apikey': evoKey },
              body: JSON.stringify(corpo),
            });
            // O `await fetch` só lança quando a rede cai. Instância inexistente e
            // apikey trocada voltam como 404/401, e antes as duas eram
            // anunciadas como sucesso.
            if (resposta.ok) { configurado = true; break; }
            ultimoErro = `HTTP ${resposta.status}: ${(await resposta.text().catch(() => '')).slice(0, 250)}`;
          }

          if (configurado) {
            console.log(chatbotWhatsAppLigado
              ? '[Evolution] Webhook ligado em /api/webhooks/whatsapp (chatbot ativo)'
              : '[Evolution] Webhook desligado — o número só dispara notificação');
          } else {
            console.error(`[Evolution] Não consegui ${chatbotWhatsAppLigado ? 'ligar' : 'desligar'} o webhook na instância "${evoInstance}" — ${ultimoErro}`);
          }
        }
      } catch (whErr) { console.error('[Evolution] Erro ao configurar webhook:', whErr.message); }


    } catch (e) { console.error('Migration error:', e); }
  }

  try {
    const { method } = req;
    const url = req.url || '';
    const searchParams = new URL(url, `http://${req.headers.host}`).searchParams;

    // --- LOGIN / AUTH (SEGURO: bcrypt + JWT + Rate Limiting) ---
    if (url.includes('/api/auth')) {
      if (method === 'POST') {
        const { email, password } = req.body;
        if (!email || !password) return res.status(400).json({ status: 'error', error: 'E-mail e senha são obrigatórios.' });

        // Rate limiting por conta + origem, contando apenas falhas.
        //
        // O primeiro elemento de x-forwarded-for é o que o CLIENTE mandou —
        // usá-lo permitia trocar de balde a cada tentativa e nunca ser barrado.
        const clientIp = origemDaRequisicao(req);
        const rlKey = rateLimitKey(clientIp, email);
        if (!checkRateLimit(rlKey)) {
          const faltam = segundosDeEspera(rlKey);
          const minutos = Math.ceil(faltam / 60);
          return res.status(429).json({
            status: 'error',
            error: minutos > 1
              ? `Muitas tentativas de login. Aguarde ${minutos} minutos e tente novamente.`
              : 'Muitas tentativas de login. Aguarde 1 minuto e tente novamente.',
            retryAfter: faltam,
          });
        }

        // Buscar usuário SEM comparar senha na query (bcrypt faz isso em memória)
        const { rows } = await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email]);
        if (rows.length > 0) {
          const user = rows[0];
          
          // Comparar senha com bcrypt (suporta senha legacy plaintext durante migração)
          let passwordMatch = false;
          if (user.password && user.password.startsWith('$2')) {
            // Senha já hasheada com bcrypt
            passwordMatch = await bcrypt.compare(password, user.password);
          } else {
            // Senha legado em plaintext — comparar direto e hashear para o futuro
            passwordMatch = (password === user.password);
            if (passwordMatch) {
              // Auto-migrar: hashear a senha para bcrypt
              const hash = await bcrypt.hash(password, 12);
              await pool.query('UPDATE users SET password = $1 WHERE id = $2', [hash, user.id]);
            }
          }

          // Dono de loja do FireHub: a senha de lá também entra (senhaDoFirehubConfere).
          if (!passwordMatch) passwordMatch = await senhaDoFirehubConfere(user, password);

          if (!passwordMatch) {
            registerLoginFailure(rlKey);
            return res.status(401).json({ status: 'error', error: 'E-mail ou senha incorretos.' });
          }

          const saida = await concluirLogin(user);
          if (saida.status !== 200) return res.status(saida.status).json(saida.corpo);

          // Autenticou: zera o histórico de falhas dessa origem para este e-mail.
          clearLoginFailures(rlKey);
          // Quem acerta a senha sai do castigo do freio de tentativas.
          limparFreioDaConta(rlKey);
          return res.status(200).json(saida.corpo);
        }
        // E-mail não existe: conta como falha, senão a enumeração de e-mails fica ilimitada.
        registerLoginFailure(rlKey);
        return res.status(401).json({ status: 'error', error: 'E-mail ou senha incorretos.' });
      }
    }


    // ── Sugestões e avaliação ─────────────────────────────────────────────
    // POST: quem está logado manda (a loja e o nome saem do cadastro, não do
    // corpo). GET: o master vê todas; os outros, só as que eles mesmos mandaram.
    if (url.includes('/api/sugestoes')) {
      const quem = await autenticarComLojaAtual(req);
      if (!quem) return res.status(401).json({ error: 'Token inválido ou ausente. Faça login novamente.' });
      await garantirSugestoes();
      if (method === 'POST') {
        const tipo = String(req.body?.tipo || '');
        const texto = String(req.body?.texto || '').trim();
        const nota = req.body?.nota == null || req.body?.nota === '' ? null : Number(req.body.nota);
        if (!['sugestao', 'problema', 'elogio'].includes(tipo)) return res.status(400).json({ error: 'Escolha se é sugestão, problema ou elogio.' });
        if (texto.length < 3) return res.status(400).json({ error: 'Escreva o que você quer contar.' });
        if (texto.length > 2000) return res.status(400).json({ error: 'O texto passou de 2.000 letras. Encurte um pouco.' });
        if (nota !== null && !(Number.isInteger(nota) && nota >= 1 && nota <= 5)) return res.status(400).json({ error: 'A nota vai de 1 a 5.' });
        const { rows: [recentes] } = await pool.query(
          "SELECT COUNT(*)::int AS n FROM sugestoes WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour'",
          [quem.id]
        );
        if (recentes.n >= 10) return res.status(429).json({ error: 'Recebemos muitas mensagens suas na última hora. Tente de novo mais tarde.' });
        const { rows: [eu] } = await pool.query('SELECT name FROM users WHERE id = $1', [quem.id]);
        await pool.query(
          'INSERT INTO sugestoes (store, user_id, user_name, user_role, tipo, nota, texto) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [quem.store || null, quem.id, eu?.name || quem.email || null, quem.role, tipo, nota, texto]
        );
        return res.status(201).json({ ok: true });
      }
      if (method !== 'GET') return res.status(405).json({ error: 'Método não permitido.' });
      if (quem.role === 'master') {
        const { rows } = await pool.query(
          `SELECT s.id, s.store, COALESCE(NULLIF(TRIM(d.store_name), ''), s.store) AS loja, s.user_name, s.user_role, s.tipo, s.nota, s.texto, s.created_at
             FROM sugestoes s
             LEFT JOIN LATERAL (SELECT store_name FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM(s.store)) AND role = 'admin' LIMIT 1) d ON TRUE
            ORDER BY s.created_at DESC LIMIT 500`
        );
        return res.status(200).json(rows);
      }
      const { rows } = await pool.query(
        'SELECT id, tipo, nota, texto, created_at FROM sugestoes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20',
        [quem.id]
      );
      return res.status(200).json(rows);
    }

    // ── Várias lojas do mesmo dono (api/_multiloja.js) ──────────────────
    // GET lista as lojas do grupo de quem está logado; POST /trocar devolve o
    // login da outra loja, pela mesma régua do login com senha (concluirLogin:
    // loja bloqueada ou vencida não entra). Juntar e separar contas é só do
    // master: cada loja é uma assinatura separada (Douglas, 09/12).
    if (url.includes('/api/minhas-lojas')) {
      const quem = await autenticarComLojaAtual(req);
      if (!quem) return res.status(401).json({ error: 'Token inválido ou ausente. Faça login novamente.' });
      await garantirMultiloja();

      if (url.includes('/api/minhas-lojas/trocar')) {
        if (method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
        const alvoId = Number(req.body?.id);
        if (quem.role !== 'admin' || !(await podeTrocar(pool, quem.id, alvoId))) {
          console.warn(`[multiloja] troca recusada: conta ${quem.id} (${quem.role}) pediu a conta ${req.body?.id}.`);
          return res.status(403).json({ error: 'Você não tem acesso a essa loja.' });
        }
        const { rows: [alvo] } = await pool.query("SELECT * FROM users WHERE id = $1 AND role = 'admin'", [alvoId]);
        if (!alvo) return res.status(404).json({ error: 'Essa loja não existe mais.' });
        const saida = await concluirLogin(alvo);
        if (saida.status === 200) console.log(`[multiloja] conta ${quem.id} trocou para a loja ${alvo.store} (conta ${alvo.id}).`);
        return res.status(saida.status).json(saida.corpo);
      }

      if (url.includes('/api/minhas-lojas/vincular') || url.includes('/api/minhas-lojas/desvincular')) {
        if (method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
        if (quem.role !== 'master') return res.status(403).json({ error: 'Só a equipe do FireCheck junta lojas.' });
        const contaId = Number(req.body?.conta);
        if (url.includes('/desvincular')) {
          const r = await desvincular(pool, contaId, Number(req.body?.alvo));
          return r.ok ? res.status(200).json({ ok: true, lojas: await lojasDoGrupo(pool, contaId) }) : res.status(400).json({ error: r.erro });
        }
        const email = String(req.body?.email || '').trim();
        if (!email) return res.status(400).json({ error: 'Informe o e-mail do dono da outra loja.' });
        const { rows: [alvo] } = await pool.query("SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND role = 'admin' LIMIT 1", [email]);
        if (!alvo) return res.status(404).json({ error: 'Não achei conta de dono com esse e-mail.' });
        const r = await vincular(pool, contaId, alvo.id);
        if (!r.ok) return res.status(400).json({ error: r.erro });
        console.log(`[multiloja] master ${quem.email} juntou as contas ${contaId} e ${alvo.id}.`);
        return res.status(200).json({ ok: true, lojas: await lojasDoGrupo(pool, contaId) });
      }

      if (method !== 'GET') return res.status(405).json({ error: 'Método não permitido.' });
      // O master consulta o grupo de um cliente (?conta=); o dono, o dele.
      const conta = quem.role === 'master' && searchParams.get('conta') ? Number(searchParams.get('conta')) : quem.id;
      const lojas = (quem.role === 'admin' || quem.role === 'master') ? await lojasDoGrupo(pool, conta) : [];
      return res.status(200).json({
        atual: conta,
        lojas: lojas.map((l) => ({ id: l.id, nome: l.nome, status: l.status, ...(quem.role === 'master' ? { email: l.email } : {}) })),
      });
    }

    if (url.includes('/api/stats')) {
      const authUser = await autenticarComLojaAtual(req);
      if (!authUser) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      let store = authUser.role === 'master' ? searchParams.get('store') : authUser.store;
      if (authUser.role !== 'master') {
        const { rows: userRows } = await pool.query('SELECT store FROM users WHERE id = $1', [authUser.id]);
        if (userRows.length > 0) store = userRows[0].store;
      }
      // Sem loja no cadastro, o filtro de loja sumia e as contas somavam TODAS as
      // lojas. Só o master olha sem escolher uma.
      if (authUser.role !== 'master' && (!store || store === 'undefined' || store === 'null')) {
        return res.status(200).json({ checklistsHoje: 0, concluidos: 0, alertasIA: 0, colaboradores: 0, conformidade: 100 });
      }
      const start = searchParams.get('start');
      const end = searchParams.get('end');
      let params = [];
      let dateQuery = '';
      let storeQuery = '';
      if (start && end) {
        dateQuery = ' WHERE created_at BETWEEN $1 AND $2';
        params = [inicioDoDiaEmUTC(start), fimDoDiaEmUTC(end)];
      }
      if (store && store !== 'undefined' && store !== 'null') {
        storeQuery = (params.length > 0 ? ' AND' : ' WHERE') + ' LOWER(TRIM(store)) = LOWER(TRIM($' + (params.length + 1) + '))';
        params.push(store);
      }
      const subQuery = await pool.query('SELECT feedback_info, resolved FROM checklist_submissions' + dateQuery + storeQuery, params);
      let alertasCount = 0;
      subQuery.rows.forEach(row => {
        if (row.resolved) return;
        try {
          const feedback = typeof row.feedback_info === 'string' ? JSON.parse(row.feedback_info) : (row.feedback_info || {});
          if (Object.values(feedback).some(f => f.status === 'warning' || f.status === 'error')) alertasCount++;
        } catch (e) { }
      });
      // Calcular checklists de hoje — o dia de SÃO PAULO, não o de UTC
      let todayParams = [inicioDoDiaSPemUTC(), fimDoDiaSPemUTC()];
      let todayStoreQuery = '';
      if (store && store !== 'undefined' && store !== 'null') {
        todayStoreQuery = ' AND LOWER(TRIM(store)) = LOWER(TRIM($3))';
        todayParams.push(store);
      }
      const todayCount = await pool.query('SELECT COUNT(*) FROM checklist_submissions WHERE created_at BETWEEN $1 AND $2' + todayStoreQuery, todayParams);
      // Contar colaboradores
      let colabParams = [];
      let colabQuery = "SELECT COUNT(*) FROM users WHERE (role = 'funcionario' OR role = 'employee' OR role = 'gestor')";
      if (store && store !== 'undefined' && store !== 'null') {
        colabQuery += ' AND LOWER(TRIM(store)) = LOWER(TRIM($1))';
        colabParams.push(store);
      }
      const colabCount = await pool.query(colabQuery, colabParams);
      // Conformidade de cada um dos últimos 7 dias de SP (colunas do velocímetro do
      // painel). Mesma régua do período: apontado pela IA e sem baixa = não conforme.
      const temLoja = store && store !== 'undefined' && store !== 'null';
      const seteDiasAtras = new Date(diaDeSaoPaulo() + 'T00:00:00-03:00');
      seteDiasAtras.setUTCDate(seteDiasAtras.getUTCDate() - 6);
      const semana = await pool.query(
        'SELECT feedback_info, resolved, created_at FROM checklist_submissions WHERE created_at BETWEEN $1 AND $2' + (temLoja ? ' AND LOWER(TRIM(store)) = LOWER(TRIM($3))' : ''),
        [inicioDoDiaEmUTC(seteDiasAtras.toISOString().slice(0, 10)), fimDoDiaSPemUTC(), ...(temLoja ? [store] : [])]
      );
      const porDia = {};
      for (let i = 0; i < 7; i++) {
        const d = new Date(seteDiasAtras); d.setUTCDate(d.getUTCDate() + i);
        porDia[d.toISOString().slice(0, 10)] = { total: 0, alertas: 0 };
      }
      semana.rows.forEach(row => {
        const dia = new Date(row.created_at).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
        if (!porDia[dia]) return;
        porDia[dia].total++;
        if (row.resolved) return;
        try {
          const feedback = typeof row.feedback_info === 'string' ? JSON.parse(row.feedback_info) : (row.feedback_info || {});
          if (Object.values(feedback).some(f => f?.status === 'warning' || f?.status === 'error')) porDia[dia].alertas++;
        } catch (e) { }
      });
      const ultimos7 = Object.entries(porDia).map(([dia, d]) => ({
        dia, total: d.total, conformidade: d.total > 0 ? Math.round(((d.total - d.alertas) / d.total) * 100) : null,
      }));
      return res.status(200).json({
        checklistsHoje: parseInt(todayCount.rows[0].count),
        concluidos: subQuery.rows.length,
        alertasIA: alertasCount,
        colaboradores: parseInt(colabCount.rows[0].count),
        conformidade: subQuery.rows.length > 0 ? Math.round(((subQuery.rows.length - alertasCount) / subQuery.rows.length) * 100) : 100,
        ultimos7,
      });
    }

    if (url.includes('/api/checklists')) {
      const authUser = await autenticarComLojaAtual(req);
      if (!authUser) return res.status(401).json({ error: 'Token inválido ou ausente.' });

      // Verificar se é uma operação em um checklist específico (ex: DELETE /api/checklists/:id)
      const match = url.match(/\/api\/checklists\/([^\/?]+)/);
      if (match) {
        const checklistId = match[1];
        if (method === 'DELETE') {
          // A mesma regra do POST logo abaixo: excluir é ato de gestão. Sem
          // isto, qualquer funcionário com token apagava os checklists da loja.
          if (!['admin', 'master', 'gestor'].includes(authUser.role)) {
            return res.status(403).json({ error: 'Somente o administrador ou gestor pode excluir checklists.' });
          }
          if (authUser.role !== 'master') {
            const { rows: target } = await pool.query('SELECT store FROM checklists WHERE id = $1', [checklistId]);
            if (target.length > 0 && String(target[0].store).toLowerCase() !== String(authUser.store).toLowerCase()) {
              return res.status(403).json({ error: 'Você só pode remover checklists da sua própria loja.' });
            }
          }
          await pool.query('DELETE FROM checklists WHERE id = $1', [checklistId]);
          return res.status(200).json({ success: true });
        }
        return res.status(405).json({ error: 'Método não permitido.' });
      }

      if (method === 'POST') {
        const { id, title, store, tasks, recurrence, scheduledDate, requireSelfie, weekdays, category, requireSignature, assetLinkType, assignedTo, janelaDias } = req.body;

        // Criar e editar checklist é ação de quem administra. Antes bastava um
        // token válido de qualquer papel — um funcionário podia reescrever
        // checklists, inclusive removendo a própria restrição de acesso.
        if (!['admin', 'master', 'gestor'].includes(authUser.role)) {
          return res.status(403).json({ error: 'Somente o administrador ou gestor pode criar ou editar checklists.' });
        }
        if (authUser.role !== 'master' && await checklistDesligadoNaLoja(authUser.store)) {
          return res.status(403).json({ checklistDesligado: true, error: MENSAGEM_CHECKLIST_DESLIGADO });
        }

        // A loja vem do token, nunca do corpo — exceto para master, que opera
        // qualquer loja. Sem isto, dava para criar checklist dentro de outro cliente.
        const lojaDono = authUser.role === 'master' ? await lojaCanonica(store || authUser.store) : authUser.store;

        // Ao editar, confirma que o checklist é mesmo da loja de quem está editando.
        // O UPDATE abaixo filtra apenas por id, e os ids são sequenciais: sem esta
        // checagem dava para alterar o checklist de qualquer outro cliente.
        let atribuidosAntes = null;
        if (id) {
          const { rows: dono } = await pool.query('SELECT store, assigned_to FROM checklists WHERE id = $1', [id]);
          atribuidosAntes = dono[0]?.assigned_to ?? null;
          if (dono.length === 0) {
            return res.status(404).json({ error: 'Checklist não encontrado.' });
          }
          if (authUser.role !== 'master') {
            const mesmaLoja = String(dono[0].store || '').trim().toLowerCase() === String(authUser.store || '').trim().toLowerCase();
            if (!mesmaLoja) {
              return res.status(403).json({ error: 'Você só pode editar checklists da sua própria loja.' });
            }
          }
        }

        let assignedToVal = null;
        if (assignedTo && assignedTo !== 'todos' && assignedTo !== 'pendente') {
          if (Array.isArray(assignedTo) && assignedTo.length > 0) {
            assignedToVal = JSON.stringify(assignedTo);
          } else if (typeof assignedTo === 'string' && assignedTo.trim().length > 0) {
            try {
              const parsed = JSON.parse(assignedTo);
              if (Array.isArray(parsed) && parsed.length > 0) {
                assignedToVal = JSON.stringify(parsed);
              }
            } catch(e) {
              // JSON quebrado virava "toda a equipe" em silêncio: o checklist de
              // uma pessoa passava a aparecer para todos. Recusa em vez de adivinhar.
              return res.status(400).json({ error: 'assignedTo inválido: envie uma lista de e-mails.' });
            }
          }
        }

        if (id) {
          const { rows } = await pool.query(
            'UPDATE checklists SET title = $1, store = $2, tasks = $3, recurrence = $4, scheduled_date = $5, require_selfie = $6, weekdays = $7, category = $8, require_signature = $9, asset_link_type = $10, assigned_to = $12, janela_dias = $13 WHERE id = $11 RETURNING *',
            [title, lojaDono, JSON.stringify(tasks), recurrence, scheduledDate, requireSelfie || false, weekdays ? JSON.stringify(weekdays) : null, category || 'geral', requireSignature || false, assetLinkType || null, id, assignedToVal, janelaDiasValida(janelaDias)]
          );
          await avisarNovosAtribuidos({ store: lojaDono, antes: atribuidosAntes, depois: assignedToVal, titulo: title, tipo: 'checklist' });
          return res.status(200).json(rows[0]);
        } else {
          const { rows } = await pool.query(
            'INSERT INTO checklists (title, store, tasks, recurrence, scheduled_date, require_selfie, weekdays, category, require_signature, asset_link_type, assigned_to, janela_dias) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *',
            [title, lojaDono, JSON.stringify(tasks), recurrence, scheduledDate, requireSelfie || false, weekdays ? JSON.stringify(weekdays) : null, category || 'geral', requireSignature || false, assetLinkType || null, assignedToVal, janelaDiasValida(janelaDias)]
          );
          await avisarNovosAtribuidos({ store: lojaDono, antes: null, depois: assignedToVal, titulo: title, tipo: 'checklist' });
          return res.status(200).json(rows[0]);
        }
      }
      const store = authUser.role === 'master' ? searchParams.get('store') : authUser.store;
      if (!store && authUser.role !== 'master') {
        return res.status(200).json([]);
      }

      let checklistsQuery = 'SELECT * FROM checklists';
      let checklistsParams = [];
      let todaySubsQuery = 'SELECT checklist_id, employee_name FROM checklist_submissions WHERE created_at >= $1';
      let todaySubsParams = [inicioDoDiaSPemUTC()];
      let everSubsQuery = 'SELECT checklist_id, MAX(employee_name) as employee_name FROM checklist_submissions GROUP BY checklist_id';
      let everSubsParams = [];

      if (store) {
        checklistsQuery += ' WHERE LOWER(TRIM(store)) = LOWER(TRIM($1))';
        checklistsParams.push(store);
        
        todaySubsQuery = 'SELECT checklist_id, employee_name FROM checklist_submissions WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND created_at >= $2';
        todaySubsParams = [store, inicioDoDiaSPemUTC()];
        
        everSubsQuery = 'SELECT checklist_id, MAX(employee_name) as employee_name FROM checklist_submissions WHERE LOWER(store) = LOWER($1) GROUP BY checklist_id';
        everSubsParams = [store];
      }

      checklistsQuery += ' ORDER BY id DESC';

      const { rows: checklists } = await pool.query(checklistsQuery, checklistsParams);
      const { rows: todaySubs } = await pool.query(todaySubsQuery, todaySubsParams);
      const { rows: everSubs } = await pool.query(everSubsQuery, everSubsParams);

      // Checklist com janela de preenchimento vale por vários dias: quem já enviou
      // dentro da janela atual não precisa enviar de novo. Olha os últimos 31 dias.
      const desdeJanelaUTC = diaDeSaoPaulo(new Date(Date.now() - 31 * 86400000)) + ' 03:00:00';
      const { rows: janelaSubs } = await pool.query(
        store
          ? 'SELECT checklist_id, employee_name, created_at FROM checklist_submissions WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND created_at >= $2'
          : 'SELECT checklist_id, employee_name, created_at FROM checklist_submissions WHERE created_at >= $1',
        store ? [store, desdeJanelaUTC] : [desdeJanelaUTC]
      );

      const dayMap = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab'];
      // O dia da semana é o de SÃO PAULO: com getDay() (UTC na Vercel), a
      // partir das 21h a lista escondia o checklist de hoje e mostrava o de
      // amanhã — o turno da noite não conseguia executar o do próprio dia.
      const todayWeekday = dayMap[new Date(diaDeSaoPaulo() + 'T12:00:00Z').getUTCDay()];
      // ── Identidade usada para filtrar ────────────────────────────────────
      // No "Modo Simulação" o painel troca o perfil guardado no navegador, mas a
      // requisição continua levando o token de quem administra — e por isso a
      // simulação mostrava TODOS os checklists da loja, não a visão real do
      // colaborador. Com verComo, o administrador pede explicitamente a visão de
      // alguém da sua própria loja, e o filtro passa a valer como se fosse ele.
      let identidade = { id: authUser.id, email: authUser.email, role: authUser.role };
      const verComo = searchParams.get('verComo');
      if (verComo && ['admin', 'master', 'gestor'].includes(authUser.role)) {
        try {
          const { rows: alvo } = await pool.query(
            'SELECT id, name, email, role, store FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
            [verComo]
          );
          if (alvo.length > 0) {
            const mesmaLoja = String(alvo[0].store || '').trim().toLowerCase() === String(authUser.store || '').trim().toLowerCase();
            // Master enxerga qualquer loja; os demais, apenas a própria.
            if (authUser.role === 'master' || mesmaLoja) {
              identidade = { id: alvo[0].id, email: alvo[0].email, role: alvo[0].role, nome: alvo[0].name };
            }
          }
        } catch (e) {
          console.error('Falha ao resolver verComo:', e);
        }
      }

      const filterToday = searchParams.get('todayOnly') === 'true' || identidade.role === 'funcionario' || identidade.role === 'employee';

      // O JWT carrega apenas { id, email, role, store }. Atribuições antigas foram gravadas
      // pelo nome do colaborador, então buscamos o nome para que elas continuem casando.
      let authUserName = identidade.nome ? String(identidade.nome).toLowerCase().trim() : '';
      if (filterToday && !authUserName) {
        try {
          const { rows: me } = await pool.query('SELECT name FROM users WHERE id = $1', [identidade.id]);
          if (me.length > 0 && me[0].name) authUserName = String(me[0].name).toLowerCase().trim();
        } catch (e) {
          console.error('Falha ao obter nome do usuário para filtro de atribuição:', e);
        }
      }

      // Data de hoje no fuso da loja, para comparar com as âncoras de recorrência.
      const hojeISO = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const [hAno, hMes, hDia] = hojeISO.split('-').map(Number);
      const ultimoDiaDoMes = new Date(Date.UTC(hAno, hMes, 0)).getUTCDate();

      // Data de referência de um checklist: a de execução escolhida pelo lojista
      // ou, na falta dela, a de criação.
      const ancoraDe = (r) => {
        const bruta = r.scheduled_date || r.scheduleddate || r.created_at;
        if (!bruta) return null;
        const iso = String(bruta).slice(0, 10);
        return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : null;
      };

      return res.status(200).json(checklists.map(r => {
        // Janela de preenchimento (semanal/mensal/trimestral/semestral com N dias):
        // aparece do dia da repetição até N dias depois, e só some quando fecha.
        let inicioJanela = null;
        const comJanela = !!janelaDiasValida(r.janela_dias) && ['weekly', 'monthly', 'quarterly', 'semiannual'].includes(r.recurrence) && !!ancoraDe(r);
        if (comJanela) {
          inicioJanela = inicioDaJanela({ recurrence: r.recurrence, ancoraISO: ancoraDe(r), janelaDias: r.janela_dias, hojeISO });
          if (filterToday && !inicioJanela) return null;
        }

        if (filterToday && r.recurrence === 'weekdays') {
          let dias = [];
          try {
            dias = typeof r.weekdays === 'string' ? JSON.parse(r.weekdays || '[]') : (r.weekdays || []);
          } catch(e) { dias = []; }
          if (Array.isArray(dias) && dias.length > 0 && !dias.includes(todayWeekday)) return null;
        }

        // ── Recorrências que antes não tinham efeito nenhum ──────────────────
        // 'weekly' e 'monthly' eram aceitos no editor mas nunca filtrados: os três
        // se comportavam como 'daily', e o lojista via todo dia um checklist que
        // configurou como semanal ou mensal. O mesmo valia para a "Data de
        // Execução", que era obrigatória e ignorada.
        if (filterToday && !comJanela && ['weekly', 'monthly', 'quarterly', 'semiannual'].includes(r.recurrence)) {
          const ancora = ancoraDe(r);
          if (ancora) {
            const [aAno, aMes, aDia] = ancora.split('-').map(Number);
            if (r.recurrence === 'weekly') {
              const diaSemanaAncora = new Date(Date.UTC(aAno, aMes - 1, aDia)).getUTCDay();
              const diaSemanaHoje = new Date(Date.UTC(hAno, hMes - 1, hDia)).getUTCDay();
              if (diaSemanaAncora !== diaSemanaHoje) return null;
            } else {
              // Mensal: mesmo dia do mês. Em mês mais curto (dia 31 em fevereiro),
              // cai no último dia, para o checklist não sumir naquele mês.
              const diaEsperado = Math.min(aDia, ultimoDiaDoMes);
              if (hDia !== diaEsperado) return null;
              // Trimestral e semestral: o mesmo dia, a cada 3 ou 6 meses contados
              // a partir do mês da data de referência (e nunca antes dela).
              const aCada = r.recurrence === 'quarterly' ? 3 : r.recurrence === 'semiannual' ? 6 : 1;
              const mesesDesde = (hAno * 12 + hMes) - (aAno * 12 + aMes);
              if (aCada > 1 && (mesesDesde < 0 || mesesDesde % aCada !== 0)) return null;
            }
          }
        }

        // Único com data marcada: aparece a partir dela, e não antes. Continua
        // visível nos dias seguintes até ser concluído, para não se perder caso
        // o funcionário não abra o app naquele dia exato.
        if (filterToday && (r.recurrence === 'unico' || !r.recurrence)) {
          const marcada = String(r.scheduled_date || r.scheduleddate || '').slice(0, 10);
          if (/^\d{4}-\d{2}-\d{2}$/.test(marcada) && marcada > hojeISO) return null;
        }

        // Safe parse assigned_to
        let assignedList = null;
        if (r.assigned_to) {
          if (typeof r.assigned_to === 'string') {
            try {
              assignedList = JSON.parse(r.assigned_to);
            } catch(e) {
              assignedList = null;
            }
          } else {
            assignedList = r.assigned_to;
          }
        }

        // Filtrar por assigned_to: apenas funcionários são restringidos.
        // 'gestor' é intencionalmente isento — ele administra a equipe e enxerga a loja inteira.
        // assigned_to nulo ou vazio significa "toda a equipe" e alcança qualquer colaborador.
        if (filterToday && assignedList && Array.isArray(assignedList) && assignedList.length > 0) {
          // Usa a identidade resolvida acima: em simulação, é a do colaborador.
          const userEmail = (identidade.email || '').toLowerCase().trim();
          const userName = authUserName;
          const userId = String(identidade.id || '');

          const matchesUser = assignedList.some(item => {
            if (!item) return false;
            const str = String(item).toLowerCase().trim();
            return (userEmail && str === userEmail) || (userName && str === userName) || (userId && str === userId);
          });

          if (!matchesUser) {
            return null; // Não atribuído a este funcionário
          }
        }

        let isCompleted = false;
        let completedBy = null;
        if (r.recurrence === 'unico' || r.recurrence === '') {
          const sub = everSubs.find(s => s.checklist_id === r.id);
          if (sub) { isCompleted = true; completedBy = sub.employee_name; }
        } else if (inicioJanela) {
          const desde = inicioJanela + ' 03:00:00';
          const sub = janelaSubs.find(s => s.checklist_id === r.id && (s.created_at instanceof Date ? s.created_at.toISOString().replace('T', ' ') : String(s.created_at)) >= desde);
          if (sub) { isCompleted = true; completedBy = sub.employee_name; }
        } else {
          const sub = todaySubs.find(s => s.checklist_id === r.id);
          if (sub) { isCompleted = true; completedBy = sub.employee_name; }
        }

        let wk = [];
        try {
          wk = typeof r.weekdays === 'string' ? JSON.parse(r.weekdays || '[]') : (r.weekdays || []);
        } catch(e) { wk = []; }

        let tasksParsed = [];
        try {
          tasksParsed = typeof r.tasks === 'string' ? JSON.parse(r.tasks) : (r.tasks || []);
        } catch(e) { tasksParsed = []; }

        return { 
          ...r, 
          tasks: tasksParsed, 
          weekdays: wk, 
          completedToday: isCompleted, 
          completedBy, 
          assigned_to: assignedList,
          janelaDias: janelaDiasValida(r.janela_dias),
          janelaInicio: inicioJanela
        };
      }).filter(Boolean));
    }

    if (url.includes('/api/vehicles/solicit')) {
      const authUser = await autenticarComLojaAtual(req);
      if (!authUser) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      if (method === 'POST') {
        const { vehicleId } = req.body;
        if (!vehicleId) return res.status(400).json({ error: 'vehicleId obrigatório.' });
        // O veículo tem que ser da loja de quem pede: com o id solto, qualquer
        // conta marcava a solicitação em veículo de outro cliente.
        const { rowCount: veiculoDaLoja } = authUser.role === 'master'
          ? await pool.query('UPDATE vehicles SET last_requested_at = NOW() WHERE id = $1', [vehicleId])
          : await pool.query('UPDATE vehicles SET last_requested_at = NOW() WHERE id = $1 AND LOWER(TRIM(store)) = LOWER(TRIM($2))', [vehicleId, authUser.store || '']);
        if (veiculoDaLoja === 0) return res.status(404).json({ error: 'Veículo não encontrado nesta loja.' });
        return res.status(200).json({ success: true });
      }
      return res.status(405).json({ error: 'Método não permitido.' });
    }

    if (url.includes('/api/vehicles')) {
      const authUser = await autenticarComLojaAtual(req);
      if (!authUser) return res.status(401).json({ error: 'Token inválido ou ausente.' });

      // Funcionário consulta a frota (precisa escolher o veículo na vistoria), mas
      // não cadastra, edita nem exclui. Antes bastava um token válido de qualquer
      // papel, e a única checagem era a loja — nunca o cargo.
      // /api/vehicles/solicit é a solicitação de uso, tratada em rota própria acima.
      if (method !== 'GET' && !['admin', 'master', 'gestor'].includes(authUser.role)) {
        return res.status(403).json({ error: 'Somente o administrador ou gestor pode alterar a frota.' });
      }

      const match = url.match(/\/api\/vehicles\/([^\/?]+)/);
      if (match) {
        const vehicleId = match[1];
        if (method === 'DELETE') {
          if (authUser.role !== 'master') {
            const { rows: target } = await pool.query('SELECT store FROM vehicles WHERE id = $1', [vehicleId]);
            if (target.length > 0 && String(target[0].store).toLowerCase() !== String(authUser.store).toLowerCase()) {
              return res.status(403).json({ error: 'Você só pode remover veículos da sua própria loja.' });
            }
          }
          await pool.query('DELETE FROM vehicles WHERE id = $1', [vehicleId]);
          return res.status(200).json({ success: true });
        }
        return res.status(405).json({ error: 'Método não permitido.' });
      }

      if (method === 'POST') {
        const { id, plate, model, brand, color, year, currentKm, photoUrl, status, employeeId, tasks, scheduleType, scheduleData } = req.body;
        const store = authUser.role === 'master' ? req.body.store : authUser.store;
        if (!store) return res.status(400).json({ error: 'Loja obrigatória.' });

        const empId = employeeId ? parseInt(employeeId) : null;
        const tsk = tasks ? (typeof tasks === 'string' ? tasks : JSON.stringify(tasks)) : null;
        const schedType = scheduleType || 'manual';
        const schedData = scheduleData ? (typeof scheduleData === 'string' ? scheduleData : JSON.stringify(scheduleData)) : null;

        if (id) {
          const { rows } = await pool.query(
            'UPDATE vehicles SET plate = $1, model = $2, brand = $3, color = $4, year = $5, current_km = $6, photo_url = $7, status = $8, employee_id = $9, tasks = $10, schedule_type = $11, schedule_data = $12 WHERE id = $13 AND LOWER(store) = LOWER($14) RETURNING *',
            [plate, model, brand, color, year ? parseInt(year) : null, currentKm ? parseFloat(currentKm) : null, photoUrl || null, status || 'ativo', empId, tsk, schedType, schedData, id, store]
          );
          return res.status(200).json(rows[0]);
        } else {
          const { rows } = await pool.query(
            'INSERT INTO vehicles (store, plate, model, brand, color, year, current_km, photo_url, status, employee_id, tasks, schedule_type, schedule_data) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *',
            [store, plate, model, brand, color, year ? parseInt(year) : null, currentKm ? parseFloat(currentKm) : null, photoUrl || null, status || 'ativo', empId, tsk, schedType, schedData]
          );
          return res.status(200).json(rows[0]);
        }
      }

      const store = authUser.role === 'master' ? searchParams.get('store') : authUser.store;
      if (!store && authUser.role !== 'master') {
        return res.status(200).json([]);
      }
      
      const todayStart = inicioDoDiaSPemUTC();
      let queryStr = `
        SELECT v.*, u.name as employee_name,
               (SELECT cs.employee_name FROM checklist_submissions cs WHERE cs.vehicle_id = v.id AND LOWER(TRIM(cs.store)) = LOWER(TRIM(v.store)) AND cs.created_at >= $1 LIMIT 1) as completed_by,
               EXISTS(SELECT 1 FROM checklist_submissions cs WHERE cs.vehicle_id = v.id AND LOWER(TRIM(cs.store)) = LOWER(TRIM(v.store)) AND cs.created_at >= $1) as completed_today
        FROM vehicles v 
        LEFT JOIN users u ON v.employee_id = u.id
      `;
      let queryParams = [todayStart];
      let paramCount = 1;

      if (store) {
        paramCount++;
        queryStr += ` WHERE LOWER(v.store) = LOWER($${paramCount})`;
        queryParams.push(store);
      }

      const employeeIdFilter = searchParams.get('employeeId');
      if (employeeIdFilter) {
        paramCount++;
        if (store) {
          queryStr += ` AND v.employee_id = $${paramCount}`;
        } else {
          queryStr += ` WHERE v.employee_id = $${paramCount}`;
        }
        queryParams.push(parseInt(employeeIdFilter));
      }

      queryStr += ' ORDER BY v.id DESC';
      const { rows } = await pool.query(queryStr, queryParams);
      
      const formattedRows = rows.map(r => ({
        ...r,
        tasks: typeof r.tasks === 'string' ? JSON.parse(r.tasks) : (r.tasks || []),
        schedule_data: typeof r.schedule_data === 'string' ? JSON.parse(r.schedule_data) : (r.schedule_data || null),
        completed_today: r.completed_today || false,
        completed_by: r.completed_by || null
      }));

      return res.status(200).json(formattedRows);
    }

    // ── MÓDULO DE COMPRAS / ESTOQUE ──────────────────────────────
    if (url.includes('/api/shopping')) {
      const authUser = await autenticarComLojaAtual(req);
      
      // ── Submissão (preenchimento pelo funcionário) ──
      if (url.includes('/api/shopping/submit') && method === 'POST') {
        // A loja saía de req.body quando não havia token — ou seja, sem token
        // qualquer um gravava contagem de estoque na loja que quisesse, só
        // escrevendo o nome dela no corpo.
        if (!authUser) return res.status(401).json({ error: 'Token inválido ou ausente.' });
        const { shoppingListId, items, employeeName, notes } = req.body;
        const store = authUser.role === 'master' ? (req.body.store || authUser.store) : authUser.store;

        // A lista tem que ser DESTA loja: os ids são sequenciais, e sem esta
        // conferência a submissão gravava estoque dentro de outro cliente.
        if (authUser.role !== 'master') {
          const { rows: dona } = await pool.query('SELECT store FROM shopping_lists WHERE id = $1', [shoppingListId]);
          const mesma = dona.length > 0 && String(dona[0].store || '').trim().toLowerCase() === String(store || '').trim().toLowerCase();
          if (!mesma) return res.status(403).json({ error: 'Lista não encontrada nesta loja.' });
        }

        // Guarda de duplicata no SERVIDOR (a tela também bloqueia, mas um
        // formulário aberto em outro aparelho antes da conferência do colega
        // passava por ela): segunda conferência do dia sobrescreveria a
        // contagem e dispararia outro WhatsApp para o gestor.
        const { rows: jaFeita } = await pool.query(
          'SELECT employee_name FROM shopping_submissions WHERE shopping_list_id = $1 AND created_at >= $2 LIMIT 1',
          [shoppingListId, inicioDoDiaSPemUTC()]
        );
        if (jaFeita.length > 0) {
          return res.status(409).json({ error: `Esta lista já foi conferida hoje por ${jaFeita[0].employee_name}.` });
        }

        // Calcular itens abaixo do mínimo
        const belowMinimum = (items || []).filter(item => 
          item.currentStock !== null && item.currentStock !== undefined && 
          item.minStock !== null && item.minStock !== undefined &&
          parseFloat(item.currentStock) < parseFloat(item.minStock)
        );

        // Salvar submissão
        const { rows } = await pool.query(
          'INSERT INTO shopping_submissions (shopping_list_id, store, employee_name, items, below_minimum, notes) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
          [shoppingListId, store, employeeName, JSON.stringify(items), JSON.stringify(belowMinimum), notes || null]
        );

        // Atualizar estoque atual nos itens — SÓ itens da própria lista já
        // validada acima: item.id vem do corpo e, solto, atualizava o
        // shopping_items de qualquer outra loja.
        //
        // A contagem também entra no histórico de movimentações, com o saldo
        // de antes: é o que mostra a diferença entre o que entrou e o que a
        // equipe encontrou na prateleira.
        await garantirMovimentosDeEstoque().catch(e => console.error('[Estoque] tabela:', e.message));
        for (const item of (items || [])) {
          if (item.id && item.currentStock !== null && item.currentStock !== undefined) {
            const { rows: contado } = await pool.query(
              `UPDATE shopping_items si SET current_stock = $1
                 FROM (SELECT current_stock AS antes FROM shopping_items WHERE id = $2) a
               WHERE si.id = $2 AND si.shopping_list_id = $3
               RETURNING a.antes, si.name, si.unit`,
              [parseFloat(item.currentStock), item.id, shoppingListId]
            );
            if (contado.length > 0) {
              await pool.query(
                `INSERT INTO estoque_movimentos (store, shopping_list_id, item_nome, unidade, tipo, quantidade, saldo_antes, saldo_depois, usuario)
                 VALUES ($1, $2, $3, $4, 'contagem', $5, $6, $5, $7)`,
                [store, shoppingListId, contado[0].name, contado[0].unit, parseFloat(item.currentStock), contado[0].antes, employeeName || authUser.name || 'Equipe']
              ).catch(e => console.error('[Estoque] histórico da contagem:', e.message));
            }
          }
        }

        // ── Enviar Notificação WhatsApp para os Donos/Gestores ──
        try {
          const { rows: gestores } = await pool.query(
            "SELECT * FROM users WHERE LOWER(store) = LOWER($1) AND (role = 'admin' OR role = 'master' OR role = 'gestor') AND whatsapp_active = TRUE",
            [store]
          );
          // O alerta de estoque abaixo do mínimo também vai para os números
          // extras da aba Notificações, como os demais avisos da loja.
          const admins = await comNumerosExtras(store, gestores);

          if (admins.length > 0) {
            const { rows: listInfo } = await pool.query('SELECT title FROM shopping_lists WHERE id = $1', [shoppingListId]);
            const listTitle = listInfo[0]?.title || 'Checklist de Compras';
            const dataHoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
            const horaHoje = new Date().toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });

            const evoUrl = process.env.EVOLUTION_API_URL;
            const evoKey = process.env.EVOLUTION_API_KEY;

            let msg = '';
            if (belowMinimum.length > 0) {
              msg = `🛒 *FireCheck - Alerta de Checklist de Compras*\n\n` +
                    `📋 Checklist: *${listTitle}*\n` +
                    `👤 Colaborador: *${employeeName}*\n` +
                    `🏪 Loja: *${await nomeDaLoja(store)}*\n` +
                    `📅 Data: *${dataHoje} às ${horaHoje}*\n\n` +
                    `⚠️ *ITENS QUE PRECISEM SER COMPRADOS (${belowMinimum.length}):*\n` +
                    `━━━━━━━━━━━━━━━━━━\n`;

              belowMinimum.forEach((item, i) => {
                const diff = (parseFloat(item.minStock) - parseFloat(item.currentStock)).toFixed(1);
                msg += `🔴 *${item.name}*\n`;
                msg += `   • Estoque Atual: *${item.currentStock} ${item.unit || 'un'}*\n`;
                msg += `   • Mínimo Exigido: *${item.minStock} ${item.unit || 'un'}*\n`;
                msg += `   • 🚨 *Faltam: ${diff} ${item.unit || 'un'}*\n\n`;
              });

              msg += `━━━━━━━━━━━━━━━━━━\n` +
                     `🛒 *Por favor, providencie a compra desses itens!*`;
            } else {
              msg = `✅ *FireCheck - Checklist de Compras OK*\n\n` +
                    `📋 Checklist: *${listTitle}*\n` +
                    `👤 Colaborador: *${employeeName}*\n` +
                    `🏪 Loja: *${await nomeDaLoja(store)}*\n` +
                    `📅 Data: *${dataHoje} às ${horaHoje}*\n\n` +
                    `Status: *✅ Todos os itens estão com estoque acima do mínimo!*\n` +
                    `Nenhum item precisa ser comprado no momento. 🚀`;
            }

            for (const admin of admins) {
              const phone = admin.whatsapp_phone || admin.phone;
              if (!phone) continue;
              const cleanPhone = phone.replace(/\D/g, '');
              const fullPhone = numeroWhatsapp(cleanPhone).numero || cleanPhone;

              if (evoUrl && evoKey) {
                await enviarWhatsapp({
                  telefone: fullPhone,
                  texto: msg,
                  contexto: 'Shopping',
                  loja: store,
                });
              }
            }
          }
        } catch (waErr) { console.error('[Shopping] Erro ao notificar WhatsApp:', waErr.message); }

        return res.status(200).json({ success: true, submission: rows[0], belowMinimum });
      }

      // ── Histórico de submissões ──
      if (url.includes('/api/shopping/submissions') && method === 'GET') {
        if (!authUser) return res.status(401).json({ error: 'Token inválido.' });
        const store = authUser.role === 'master' ? searchParams.get('store') : authUser.store;
        const listId = searchParams.get('listId');
        let q = 'SELECT ss.*, sl.title as list_title FROM shopping_submissions ss LEFT JOIN shopping_lists sl ON ss.shopping_list_id = sl.id WHERE ss.store = $1';
        const params = [store];
        if (listId) { q += ' AND ss.shopping_list_id = $2'; params.push(listId); }
        q += ' ORDER BY ss.created_at DESC LIMIT 50';
        const { rows } = await pool.query(q, params);
        return res.status(200).json(rows);
      }

      // ── Estoque: lançar entrada ou saída de um item ──
      if (url.includes('/api/shopping/movimento') && !url.includes('/api/shopping/movimentos') && method === 'POST') {
        if (!authUser) return res.status(401).json({ error: 'Token inválido.' });
        if (!(await podeMovimentarEstoque(authUser))) return res.status(403).json({ error: 'Sem permissão para lançar no estoque. Peça ao gestor para liberar.' });
        const { itemId, tipo, quantidade, custoUnitario, observacao } = req.body || {};
        if (!['entrada', 'saida'].includes(tipo)) return res.status(400).json({ error: 'Tipo deve ser entrada ou saída.' });
        const qtd = parseFloat(String(quantidade ?? '').replace(',', '.'));
        if (!Number.isFinite(qtd) || qtd <= 0) return res.status(400).json({ error: 'Informe uma quantidade maior que zero.' });
        const custo = custoUnitario === '' || custoUnitario == null ? null : parseFloat(String(custoUnitario).replace(',', '.'));
        if (custo !== null && (!Number.isFinite(custo) || custo < 0)) return res.status(400).json({ error: 'Custo inválido.' });

        // O item não guarda a loja; a lista guarda. Sem o JOIN, um itemId
        // qualquer mexia no estoque de outro cliente.
        const { rows: achado } = authUser.role === 'master'
          ? await pool.query('SELECT si.*, sl.store AS loja FROM shopping_items si JOIN shopping_lists sl ON sl.id = si.shopping_list_id WHERE si.id = $1', [itemId])
          : await pool.query(
              'SELECT si.*, sl.store AS loja FROM shopping_items si JOIN shopping_lists sl ON sl.id = si.shopping_list_id WHERE si.id = $1 AND LOWER(TRIM(sl.store)) = LOWER(TRIM($2))',
              [itemId, authUser.store]
            );
        if (achado.length === 0) return res.status(404).json({ error: 'Item não encontrado nesta loja.' });
        const item = achado[0];
        const lojaDoItem = item.loja;

        const delta = tipo === 'entrada' ? qtd : -qtd;
        // Saída maior que o saldo deixaria o estoque negativo: quase sempre é
        // contagem desatualizada, e o certo é a equipe recontar.
        const { rows: atualizado } = await pool.query(
          `UPDATE shopping_items SET current_stock = COALESCE(current_stock, 0) + $1::numeric
            WHERE id = $2 AND ($1::numeric >= 0 OR COALESCE(current_stock, 0) + $1::numeric >= 0)
            RETURNING current_stock`,
          [delta, item.id]
        );
        if (atualizado.length === 0) {
          return res.status(400).json({ error: `Saída maior que o saldo (${parseFloat(item.current_stock || 0)} ${item.unit || 'un'}). Confira a contagem do estoque.` });
        }
        const antes = item.current_stock === null ? 0 : parseFloat(item.current_stock);
        const depois = parseFloat(atualizado[0].current_stock);

        const { rows: quem } = await pool.query('SELECT name FROM users WHERE id = $1', [authUser.id]).catch(() => ({ rows: [] }));
        const usuario = (quem[0]?.name || '').trim() || authUser.email || 'Gestor';
        await garantirMovimentosDeEstoque();
        const { rows: mov } = await pool.query(
          `INSERT INTO estoque_movimentos (store, shopping_list_id, item_nome, unidade, tipo, quantidade, saldo_antes, saldo_depois, custo_unitario, observacao, usuario)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
          [lojaDoItem, item.shopping_list_id, item.name, item.unit, tipo, qtd, antes, depois, custo, String(observacao || '').trim().slice(0, 300) || null, usuario]
        );

        // Só avisa quando ESTA saída cruzou o mínimo: quem já estava abaixo
        // recebeu o aviso na contagem, e repetir a cada saída vira ruído.
        const minimo = parseFloat(item.min_stock || 0);
        if (tipo === 'saida' && minimo > 0 && depois < minimo && antes >= minimo) {
          await avisarEstoqueAbaixoDoMinimo(lojaDoItem, item, depois, usuario);
        }
        return res.status(200).json({ success: true, saldo: depois, movimento: mov[0] });
      }

      // ── Estoque: histórico de movimentações de uma lista ──
      if (url.includes('/api/shopping/movimentos') && method === 'GET') {
        if (!authUser) return res.status(401).json({ error: 'Token inválido.' });
        const listId = searchParams.get('listId');
        if (!listId) return res.status(400).json({ error: 'listId obrigatório.' });
        if (!(await podeMovimentarEstoque(authUser))) return res.status(403).json({ error: 'Sem permissão para ver o estoque.' });
        await garantirMovimentosDeEstoque();
        const { rows } = authUser.role === 'master'
          ? await pool.query('SELECT * FROM estoque_movimentos WHERE shopping_list_id = $1 ORDER BY created_at DESC, id DESC LIMIT 200', [listId])
          : await pool.query(
              'SELECT * FROM estoque_movimentos WHERE shopping_list_id = $1 AND LOWER(TRIM(store)) = LOWER(TRIM($2)) ORDER BY created_at DESC, id DESC LIMIT 200',
              [listId, authUser.store]
            );
        return res.status(200).json(rows);
      }

      // ── CRUD Itens de uma lista ──
      if (url.includes('/api/shopping/items') && method === 'GET') {
        if (!authUser) return res.status(401).json({ error: 'Token inválido.' });
        const listId = searchParams.get('listId');
        if (!listId) return res.status(400).json({ error: 'listId obrigatório.' });

        // Os itens não guardam a loja; quem guarda é a lista. Sem passar pela
        // lista, um listId qualquer devolvia o estoque de outra empresa — o que
        // ela compra, quanto e a que preço.
        const { rows } = authUser.role === 'master'
          ? await pool.query('SELECT * FROM shopping_items WHERE shopping_list_id = $1 ORDER BY sort_order ASC, id ASC', [listId])
          : await pool.query(
              'SELECT si.* FROM shopping_items si JOIN shopping_lists sl ON sl.id = si.shopping_list_id WHERE si.shopping_list_id = $1 AND LOWER(TRIM(sl.store)) = LOWER(TRIM($2)) ORDER BY si.sort_order ASC, si.id ASC',
              [listId, authUser.store]
            );
        return res.status(200).json(rows);
      }

      // ── Delete lista ──
      if (method === 'DELETE') {
        const pathname = new URL(url, `http://${req.headers.host}`).pathname;
        const deleteMatch = pathname.match(/\/api\/shopping\/(\d+)/);
        if (deleteMatch) {
          if (!authUser) return res.status(401).json({ error: 'Token inválido.' });
          // Desativar lista é ato de gestão (como excluir checklist): antes bastava
          // um token de funcionário para sumir com todas as listas da loja.
          if (!['admin', 'master', 'gestor'].includes(authUser.role)) {
            return res.status(403).json({ error: 'Somente o administrador ou gestor pode excluir listas de compras.' });
          }
          // Apagava por id, sem olhar de quem era a lista.
          //
          // E é DESATIVAÇÃO, não DELETE: lista que já teve conferência tem
          // shopping_submissions apontando para ela — o DELETE estourava a FK
          // com "erro interno" e a lista ficava impossível de remover da tela.
          // O GET já filtra active = TRUE, então desativar some da tela e
          // preserva o histórico das conferências feitas.
          const alvo = authUser.role === 'master'
            ? await pool.query('UPDATE shopping_lists SET active = FALSE WHERE id = $1 RETURNING id', [deleteMatch[1]])
            : await pool.query('UPDATE shopping_lists SET active = FALSE WHERE id = $1 AND LOWER(TRIM(store)) = LOWER(TRIM($2)) RETURNING id', [deleteMatch[1], authUser.store]);
          if (alvo.rowCount === 0) return res.status(404).json({ error: 'Lista não encontrada nesta loja.' });
          return res.status(200).json({ success: true });
        }
      }

      // ── POST: criar/editar lista com itens ──
      if (method === 'POST') {
        if (!authUser) return res.status(401).json({ error: 'Token inválido.' });
        // Criar e editar lista (itens, mínimos) é ato de gestão. A contagem do
        // funcionário é /api/shopping/submit e a movimentação de estoque tem
        // rota e permissão próprias (perm_estoque), acima.
        if (!['admin', 'master', 'gestor'].includes(authUser.role)) {
          return res.status(403).json({ error: 'Somente o administrador ou gestor pode criar ou editar listas de compras.' });
        }
        const { id, title, recurrence, weekdays, scheduledDate, assignedTo, items, category } = req.body;
        const store = authUser.role === 'master' ? req.body.store : authUser.store;
        if (!store) return res.status(400).json({ error: 'Loja obrigatória.' });

        // Editar por id sem conferir o dono deixava reescrever (e apagar os
        // itens de) a lista de compras de QUALQUER loja — os ids são
        // sequenciais. Mesma regra do DELETE logo acima.
        if (id && authUser.role !== 'master') {
          const { rows: dona } = await pool.query('SELECT store FROM shopping_lists WHERE id = $1', [id]);
          if (dona.length === 0) return res.status(404).json({ error: 'Lista não encontrada.' });
          const mesma = String(dona[0].store || '').trim().toLowerCase() === String(authUser.store || '').trim().toLowerCase();
          if (!mesma) return res.status(403).json({ error: 'Você só pode editar listas da sua própria loja.' });
        }

        const assignedStr = assignedTo ? (typeof assignedTo === 'string' ? assignedTo : JSON.stringify(assignedTo)) : null;
        const weekdaysStr = weekdays ? (typeof weekdays === 'string' ? weekdays : JSON.stringify(weekdays)) : null;

        // Mínimo que não é número derrubava a edição NO MEIO (erro 22P02 depois de
        // apagar os itens): a lista ficava vazia. Confere antes de tocar em qualquer coisa.
        if (Array.isArray(items) && items.some(it => it && it.minStock !== undefined && it.minStock !== null && it.minStock !== '' && !Number.isFinite(Number(it.minStock)))) {
          return res.status(400).json({ error: 'O estoque mínimo de cada item precisa ser um número.' });
        }

        let atribuidosDaListaAntes = null;
        if (id) {
          const { rows: antiga } = await pool.query('SELECT assigned_to FROM shopping_lists WHERE id = $1', [id]);
          atribuidosDaListaAntes = antiga[0]?.assigned_to ?? null;
        }
        let listId;
        // Editar é "apagar os itens e reinseri-los": vai numa transação, para uma
        // falha no meio (ou um item ruim) não deixar a lista vazia ou pela metade.
        const cliente = await pool.connect();
        try {
          await cliente.query('BEGIN');
          // Estoque já conferido pelos funcionários, guardado antes de recriar os itens.
          // Editar a lista apaga e reinsere tudo, e a tela de edição não reenvia esses
          // valores — sem isto, um simples ajuste no nome de um item jogava fora a
          // contagem que a equipe tinha acabado de fazer.
          const estoqueAnterior = new Map();
          if (id) {
            const { rows: antigos } = await cliente.query(
              'SELECT name, current_stock FROM shopping_items WHERE shopping_list_id = $1',
              [id]
            );
            for (const a of antigos) {
              if (a.current_stock !== null && a.current_stock !== undefined) {
                estoqueAnterior.set(String(a.name || '').trim().toLowerCase(), a.current_stock);
              }
            }
            await cliente.query(
              'UPDATE shopping_lists SET title=$1, recurrence=$2, weekdays=$3, scheduled_date=$4, assigned_to=$5, category=$6 WHERE id=$7',
              [title, recurrence || 'weekly', weekdaysStr, scheduledDate || null, assignedStr, category || 'compras', id]
            );
            listId = id;
            // Remover itens antigos e inserir novos
            await cliente.query('DELETE FROM shopping_items WHERE shopping_list_id = $1', [listId]);
          } else {
            const { rows: newList } = await cliente.query(
              'INSERT INTO shopping_lists (store, title, recurrence, weekdays, scheduled_date, assigned_to, category) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
              [store, title, recurrence || 'weekly', weekdaysStr, scheduledDate || null, assignedStr, category || 'compras']
            );
            listId = newList[0].id;
          }

          // Inserir itens
          if (items && items.length > 0) {
            for (let i = 0; i < items.length; i++) {
              const item = items[i];
              // Mantém o estoque conferido quando o item já existia e a tela não o enviou.
              const enviado = item.currentStock;
              const temEnviado = enviado !== undefined && enviado !== null && enviado !== '';
              const estoqueFinal = temEnviado
                ? enviado
                : (estoqueAnterior.has(String(item.name || '').trim().toLowerCase())
                    ? estoqueAnterior.get(String(item.name || '').trim().toLowerCase())
                    : null);
              await cliente.query(
                'INSERT INTO shopping_items (shopping_list_id, name, unit, min_stock, current_stock, category, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7)',
                [listId, item.name, item.unit || 'un', item.minStock || 0, estoqueFinal, item.category || 'geral', i]
              );
            }
          }

          await cliente.query('COMMIT');
        } catch (erroDaEdicao) {
          await cliente.query('ROLLBACK').catch(() => {});
          throw erroDaEdicao;
        } finally {
          cliente.release();
        }

        const { rows: result } = await pool.query('SELECT * FROM shopping_lists WHERE id = $1', [listId]);
        const { rows: resultItems } = await pool.query('SELECT * FROM shopping_items WHERE shopping_list_id = $1 ORDER BY sort_order', [listId]);
        await avisarNovosAtribuidos({ store: result[0]?.store || store, antes: atribuidosDaListaAntes, depois: assignedStr, titulo: title, tipo: 'lista' });
        return res.status(200).json({ ...result[0], items: resultItems });
      }

      // ── GET: listar listas de compras ──
      if (method === 'GET') {
        if (!authUser) return res.status(401).json({ error: 'Token inválido.' });
        const store = (authUser.role === 'master' || !authUser.store) ? (searchParams.get('store') || authUser.store) : authUser.store;
        const { rows } = await pool.query(
          `SELECT sl.*,
                  (SELECT COUNT(*) FROM shopping_items si WHERE si.shopping_list_id = sl.id) as item_count, 
                  (SELECT COUNT(*) FROM shopping_items si WHERE si.shopping_list_id = sl.id AND si.current_stock IS NOT NULL AND si.current_stock < si.min_stock) as below_min_count,
                  EXISTS(SELECT 1 FROM shopping_submissions ss WHERE ss.shopping_list_id = sl.id AND ss.created_at >= $2) as completed_today,
                  (SELECT employee_name FROM shopping_submissions ss WHERE ss.shopping_list_id = sl.id AND ss.created_at >= $2 ORDER BY ss.id DESC LIMIT 1) as completed_by
           FROM shopping_lists sl 
           WHERE LOWER(TRIM(sl.store)) = LOWER(TRIM($1)) AND sl.active = TRUE 
           ORDER BY sl.id DESC`,
          [store, inicioDoDiaSPemUTC()]
        );
        
        // Parsear assigned_to e weekdays
        const formatted = rows.map(r => ({
          ...r,
          assigned_to: typeof r.assigned_to === 'string' ? (() => { try { return JSON.parse(r.assigned_to); } catch(e) { return r.assigned_to; }})() : r.assigned_to,
          weekdays: typeof r.weekdays === 'string' ? (() => { try { return JSON.parse(r.weekdays); } catch(e) { return r.weekdays; }})() : r.weekdays
        }));
        
        return res.status(200).json(formatted);
      }
    }

    // Helper para cancelamento automático de assinatura na Cakto via API
    const cancelCaktoSubscription = async (subscriptionId) => {
      const clientId = process.env.CAKTO_CLIENT_ID;
      const clientSecret = process.env.CAKTO_CLIENT_SECRET;
      if (!clientId || !clientSecret || !subscriptionId) {
        console.log('[CAKTO CANCEL] Chaves ou subscriptionId ausentes. Cancelamento automático ignorado.');
        return false;
      }
      try {
        console.log(`[CAKTO CANCEL] Solicitando token OAuth2 para cancelamento...`);
        const tokenRes = await fetch('https://api.cakto.com.br/oauth/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'client_credentials',
            client_id: clientId,
            client_secret: clientSecret,
            scope: 'subscriptions'
          })
        });
        if (!tokenRes.ok) {
          console.error(`[CAKTO CANCEL] Erro ao obter Token: ${tokenRes.status} ${tokenRes.statusText}`);
          return false;
        }
        const tokenData = await tokenRes.json();
        const token = tokenData.access_token;
        if (!token) return false;

        console.log(`[CAKTO CANCEL] Enviando requisição de cancelamento da assinatura ${subscriptionId}...`);
        const cancelRes = await fetch(`https://api.cakto.com.br/v1/subscriptions/${subscriptionId}/cancel`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          }
        });
        if (cancelRes.ok) {
          console.log(`[CAKTO CANCEL] Assinatura ${subscriptionId} cancelada com sucesso na Cakto!`);
          return true;
        }
        console.error(`[CAKTO CANCEL] Falha no cancelamento. Status: ${cancelRes.status}`);
        return false;
      } catch (err) {
        console.error(`[CAKTO CANCEL ERROR] Erro no cancelamento:`, err.message);
        return false;
      }
    };

    // ── Webhook CAKTO (Bloqueio Automático) ──────────────────────────
    if (url.includes('/api/webhooks/cakto')) {
      if (method === 'POST') {
        try {
          // Corpo sem Content-Type JSON chega como texto: sem isto o segredo do
          // corpo some e a requisição volta 401.
          let payload = req.body;
          if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { /* segue como veio */ } }

          // ── Autenticação do webhook ────────────────────────────────────────
          // Sem isto, qualquer POST da internet ativa um plano pago para si ou
          // cancela o de um cliente. Aceita o segredo por cabeçalho ou por query,
          // porque cada gateway envia de um jeito.
          //
          // Sem CAKTO_WEBHOOK_SECRET no ambiente a rota recusa tudo: o segredo
          // é a única coisa que separa a Cakto de um estranho. Configure o mesmo
          // valor na Cakto e no ambiente do servidor.
          const segredoWebhook = process.env.CAKTO_WEBHOOK_SECRET;
          if (!segredoWebhook) {
            // ── Interruptor, e não corte seco ────────────────────────────────
            //
            // Aberta, esta rota ativa plano pago para quem quiser e cancela o de
            // um cliente pagante. Mas fechada com o segredo ainda não cadastrado
            // do lado da Cakto, nenhuma venda libera conta — e o cliente que
            // acabou de pagar fica sem acesso, o que custa igual e demora mais
            // para alguém diagnosticar.
            //
            // Como o segredo nunca chegou a ser configurado, fechar agora
            // trocaria uma porta aberta por uma operação parada. A porta fecha
            // sozinha no instante em que CAKTO_WEBHOOK_SECRET existir.
            console.warn(
              '[CAKTO WEBHOOK] ⚠️ CAKTO_WEBHOOK_SECRET não configurada — requisição aceita SEM verificação. ' +
              'Qualquer pessoa que conheça esta URL ativa um plano pago ou cancela o de um cliente. ' +
              'Defina CAKTO_WEBHOOK_SECRET na Vercel e o mesmo valor na Cakto para fechar.'
            );
          } else {
            // Vale se QUALQUER lugar trouxer o segredo. Antes pegava só o primeiro
            // preenchido: a Cakto manda o segredo no corpo e, se um desses
            // cabeçalhos viesse com outra coisa, o corpo nem era comparado e toda
            // renovação voltava 401 (Batata da Paz 22/09, Pet Nature 03/10).
            const candidatos = [
              req.headers['x-cakto-signature'],
              req.headers['x-webhook-secret'],
              req.headers['x-hub-signature'],
              String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, ''),
              searchParams.get('secret'),
              payload?.secret,
            ].filter(Boolean);
            if (!candidatos.some(c => comparaSegredo(String(c), segredoWebhook))) {
              console.error('[CAKTO WEBHOOK] Assinatura inválida. Requisição recusada. Cabeçalhos:', Object.keys(req.headers).join(','), '| secret no corpo:', typeof payload?.secret);
              return res.status(401).json({ error: 'Assinatura inválida.' });
            }
          }

          // O segredo do webhook viaja no corpo (payload.secret): não pode ir para
          // o log da Vercel nem para o banco, de onde quem lesse o forjaria.
          const payloadParaLog = payload && typeof payload === 'object'
            ? { ...payload, secret: undefined, ...(payload.data && typeof payload.data === 'object' ? { data: { ...payload.data, secret: undefined } } : {}) }
            : payload;
          console.log('[CAKTO WEBHOOK] Recebido:', JSON.stringify(payloadParaLog));
          // Guarda o que a Cakto mandou. Sem isto não havia como saber o nome do
          // produto quando uma venda não liberava o plano certo (Pet Nature, 03/10).
          try {
            await pool.query('INSERT INTO webhook_logs (payload, created_at) VALUES ($1, NOW())', [JSON.stringify(payloadParaLog ?? null)]);
          } catch (erroDoLog) {
            console.warn('[CAKTO WEBHOOK] Não gravei o payload em webhook_logs:', erroDoLog?.message);
          }

          // Order bump do checkout (Kit Advertência, guia do imposto) é material
          // avulso, não plano. Sem isto a compra dele gravava o plano 'pro' por
          // cima do plano certo, e o reembolso só do material bloqueava a conta.
          const produtoDoEvento = `${payload?.data?.product?.name || payload?.product?.name || ''} ${payload?.data?.offer?.name || payload?.offer?.name || ''}`;
          if (/kit advert[eê]ncia|patr[aã]o protegido|pagar menos imposto|reduzir seu imposto/i.test(produtoDoEvento)) {
            return res.status(200).json({ ok: true, ignorado: 'order bump' });
          }

          // A Cakto envia dados de diferentes formas dependendo do evento.
          // Tentamos capturar o email do comprador
          const customerEmail =payload?.data?.customer?.email || payload?.customer?.email || payload?.email;
          const status = payload?.data?.status || payload?.status || payload?.event;
          const subscriptionId = payload?.data?.subscription?.id || payload?.subscription?.id || payload?.data?.subscription_id || payload?.subscription_id;

          if (!customerEmail) {
            return res.status(400).json({ error: 'E-mail não encontrado no payload' });
          }

          // Garante que a coluna status exista na tabela
          await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'active'");

          // Regra de Bloqueio/Liberação
          // Se o pagamento for aprovado, pago, ou assinatura ativa
          const activeStatuses = ['paid', 'approved', 'authorized', 'active'];
          const blockedStatuses = ['refunded', 'chargeback', 'chargedback', 'refused', 'canceled', 'cancelled', 'overdue'];

          // O status é comparado por PALAVRA inteira (o evento da Cakto vem como
          // "purchase_approved", "charge.paid", "subscription.canceled"...). Com
          // substring, "unpaid", "disapproved", "unauthorized" e "inactive"
          // ativavam a conta e renovavam 30/365 dias: contêm "paid", "approved",
          // "authorized" e "active".
          const palavrasDoStatus = String(status).toLowerCase().split(/[^a-z]+/).filter(Boolean);

          let newStatus = null;
          if (activeStatuses.some(s => palavrasDoStatus.includes(s))) newStatus = 'active';
          if (blockedStatuses.some(s => palavrasDoStatus.includes(s))) newStatus = 'blocked';

          // Adiciona a coluna para expiração do módulo de câmeras se não existir
          await pool.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS camera_expiration TIMESTAMP");

          if (newStatus === 'active') {
            const productName = payload?.data?.product?.name || payload?.product?.name || '';
            // O plano está no nome da OFERTA (data.offer.name): todas as ofertas do FireCheck
            // ficam no produto "FireCheck Assinatura" — "FireCheck - Anual", "FireCheck Até 10
            // pessoas - Mensal"... Só com o nome do produto, o anual valia 30 dias e o plano
            // caía no padrão 'pro' (15 colaboradores em vez de 30).
            const nomeDaOferta = payload?.data?.offer?.name || payload?.offer?.name || '';
            const isCameraModule = String(productName).toLowerCase().includes('camera') || String(productName).toLowerCase().includes('câmera');

            // Verifica se o usuário já existe
            const { rows: existingUsers } = await pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [customerEmail]);

            if (existingUsers.length === 0) {
              if (!isCameraModule) {
                const customerName = payload?.data?.customer?.name || payload?.customer?.name || payload?.name || 'Cliente';
                const customerPhone = payload?.data?.customer?.phone || payload?.customer?.phone || payload?.phone || '';
                
                let detectedPlan = 'pro';
                const lowerProduct = `${productName} ${nomeDaOferta}`.toLowerCase();
                // Reconhece PRIMEIRO os produtos vendidos hoje na landing page.
                // Sem isto, "Combo Tudo em 1" e "Só Ponto Eletrônico" nao casavam com
                // nenhuma regra e caiam no padrao 'pro': quem comprava o Combo ficava
                // sem o modulo de Ponto, e quem comprava So Ponto recebia um plano de
                // checklist sem Ponto nenhum.
                const ehAnual = lowerProduct.includes('anual');
                const ehCombo = lowerProduct.includes('combo') || lowerProduct.includes('tudo em 1') || lowerProduct.includes('completo');
                const ehSoPonto = !ehCombo && (lowerProduct.includes('ponto eletr') || lowerProduct.includes('so ponto') || lowerProduct.includes('só ponto') || lowerProduct.includes('ponto ia'));
                const ehSoChecklist = !ehCombo && !ehSoPonto && (lowerProduct.includes('checklist') || lowerProduct.includes('firecheck assinatura'));

                // Plano de entrada (R$ 67): o produto da Cakto tem "10 pessoas" no nome.
                const pessoas = pessoasDaOferta(lowerProduct);
                if (pessoas || /at[eé] 10\b/.test(lowerProduct)) detectedPlan = ehAnual ? 'checklists10_anual' : 'checklists10_mensal';
                else if (ehCombo) detectedPlan = ehAnual ? 'combo_anual' : 'combo_mensal';
                else if (ehSoPonto) detectedPlan = ehAnual ? 'ponto_anual' : 'ponto_mensal';
                else if (ehSoChecklist) detectedPlan = ehAnual ? 'checklists_anual' : 'checklists_mensal';
                // ── Chaves legadas, para produtos antigos ainda ativos na Cakto ──
                else if (lowerProduct.includes('ponto_starter') || lowerProduct.includes('ponto starter')) detectedPlan = 'ponto_starter';
                else if (lowerProduct.includes('ponto_pro') || lowerProduct.includes('ponto pro')) detectedPlan = 'ponto_pro';
                else if (lowerProduct.includes('ponto_business') || lowerProduct.includes('ponto business')) detectedPlan = 'ponto_business';
                // Qualquer outro produto com "ponto" no nome é o módulo de Ponto. O de R$ 67
                // mensal que a Pet Nature comprou (09/10/2026) não casava com nenhuma regra
                // acima e caía no padrão 'pro': gravava checklists e deixava o Ponto desligado.
                else if (/ponto/.test(lowerProduct)) detectedPlan = ehAnual ? 'ponto_anual' : 'ponto_mensal';
                else if (lowerProduct.includes('starter') || lowerProduct.includes('start')) detectedPlan = 'starter';
                else if (lowerProduct.includes('business')) detectedPlan = 'business';
                
                const isAnnual = lowerProduct.includes('anual');
                
                // Senha aleatória por conta. Antes toda conta criada pelo webhook
                // nascia com '123456' — uma senha pública, igual para todos os
                // clientes, que dava acesso a qualquer conta recém-comprada.
                const senhaInicial = crypto.randomBytes(4).toString('hex').toUpperCase();
                const defaultPasswordHash = await bcrypt.hash(senhaInicial, 12);
                
                // A loja é a CHAVE que separa um cliente do outro. Com 'Minha Empresa'
                // fixa, dois compradores sem cadastro prévio caíam na mesma loja e
                // viam checklists, equipe, ponto e câmeras um do outro. Cada conta
                // nasce com a sua, como no cadastro e no código de ativação; o
                // cliente renomeia depois no Perfil. Ponto e limites saem do plano,
                // como em /api/ativar: sem isso o Só Ponto/Combo nascia com o ponto
                // desligado e os crons e o quiosque ignoravam a loja.
                const nomeDaLojaNova = `Loja de ${String(customerName).trim() || 'Cliente'}`;
                const chaveDaLojaNova = await gerarChaveDeLoja(nomeDaLojaNova);
                const pontoDoPlano = detectedPlan.startsWith('combo') || detectedPlan.startsWith('ponto');
                await pool.query(`
                  INSERT INTO users (name, email, password, role, store, store_name, status, phone, plan, expiration_date, cakto_subscription_id, ponto_active, ponto_limit, checklist_limit)
                  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW() + CASE WHEN $10 = true THEN INTERVAL '365 days' ELSE INTERVAL '30 days' END, $11, $12, $13, $14)
                `, [
                  customerName,
                  customerEmail,
                  defaultPasswordHash,
                  'admin',
                  chaveDaLojaNova,
                  nomeDaLojaNova,
                  'active',
                  customerPhone,
                  detectedPlan,
                  isAnnual,
                  subscriptionId,
                  pontoDoPlano,
                  pessoas > 10 ? pessoas : COLABORADORES_POR_PLANO[detectedPlan] || 5,
                  getPlanLimit(detectedPlan)
                ]);
                console.log(`[CAKTO] Usuário ${customerEmail} não existia e foi criado automaticamente.`);

                // Entrega a senha ao dono da conta. Sem isto ele não conseguiria
                // entrar, já que a senha agora é aleatória e não mais fixa.
                const evoUrlNovo = process.env.EVOLUTION_API_URL;
                const evoKeyNovo = process.env.EVOLUTION_API_KEY;
                const evoInstNovo = process.env.EVOLUTION_INSTANCE || 'firecheck';
                const foneNovo = String(customerPhone || '').replace(/\D/g, '');
                // A entrega é AGUARDADA (com teto): numa função serverless, o que
                // fica pendente quando a resposta sai pode ser congelado, e a
                // senha nunca chegava. E o WhatsApp do sistema vem desligado por
                // padrão, então o e-mail da compra é a segunda via.
                let senhaEntregue = false;
                if (evoUrlNovo && evoKeyNovo && foneNovo) {
                  const foneCompleto = numeroWhatsapp(foneNovo).numero || foneNovo;
                  const envio = await comTeto(enviarWhatsapp({
                    telefone: foneCompleto,
                    texto: `🔥 *Bem-vindo ao FireCheck!*\n\nSua conta já está ativa.\n\n📧 E-mail: *${customerEmail}*\n🔑 Senha: *${senhaInicial}*\n\nEntre em https://www.firecheckapp.com.br e altere sua senha no primeiro acesso.`,
                    contexto: 'CAKTO', instancia: evoInstNovo,
                  }), 15000, 'CAKTO senha');
                  senhaEntregue = !!envio && envio.ok !== false;
                }
                // E-mail SEMPRE (não só quando o WhatsApp falha): desde 21/11/2026 a
                // compra vai direto para a Cakto, e este é o único jeito de o cliente
                // receber o acesso. O WhatsApp do sistema pode estar fora do ar.
                if (process.env.RESEND_API_KEY) {
                  const porEmail = await enviarEmail({
                    para: customerEmail,
                    assunto: 'Bem-vindo ao FireCheck - seus dados de acesso',
                    html: `<p>Olá, ${escHtml(String(customerName).split(' ')[0])}! Sua conta do FireCheck já está ativa.</p><p>E-mail: <strong>${escHtml(customerEmail)}</strong><br>Senha temporária: <strong>${senhaInicial}</strong></p><p>Entre em <a href="https://www.firecheckapp.com.br">firecheckapp.com.br</a> e troque a senha no primeiro acesso.</p>`,
                  });
                  senhaEntregue = senhaEntregue || porEmail.ok === true;
                }
                if (!senhaEntregue) {
                  console.warn(`[CAKTO] Conta ${customerEmail} criada, mas a senha não foi entregue (sem WhatsApp do sistema e sem e-mail configurado). O cliente precisará usar "Esqueci minha senha".`);
                }
              } else {
                console.log(`[CAKTO] Usuário ${customerEmail} comprou o módulo de câmera, mas a conta principal não existe.`);
              }
            } else {
              if (isCameraModule) {
                await pool.query(`
                   UPDATE users 
                   SET camera_expiration = NOW() + INTERVAL '30 days'
                   WHERE LOWER(email) = LOWER($1)
                 `, [customerEmail]);
                console.log(`[CAKTO] Usuário ${customerEmail} teve o MÓDULO DE CÂMERAS renovado por 30 dias!`);
              } else {
                let detectedPlan = 'pro';
                const lowerProduct = `${productName} ${nomeDaOferta}`.toLowerCase();
                // Reconhece PRIMEIRO os produtos vendidos hoje na landing page.
                // Sem isto, "Combo Tudo em 1" e "Só Ponto Eletrônico" nao casavam com
                // nenhuma regra e caiam no padrao 'pro': quem comprava o Combo ficava
                // sem o modulo de Ponto, e quem comprava So Ponto recebia um plano de
                // checklist sem Ponto nenhum.
                const ehAnual = lowerProduct.includes('anual');
                const ehCombo = lowerProduct.includes('combo') || lowerProduct.includes('tudo em 1') || lowerProduct.includes('completo');
                const ehSoPonto = !ehCombo && (lowerProduct.includes('ponto eletr') || lowerProduct.includes('so ponto') || lowerProduct.includes('só ponto') || lowerProduct.includes('ponto ia'));
                const ehSoChecklist = !ehCombo && !ehSoPonto && (lowerProduct.includes('checklist') || lowerProduct.includes('firecheck assinatura'));

                // Plano de entrada (R$ 67): o produto da Cakto tem "10 pessoas" no nome.
                const pessoas = pessoasDaOferta(lowerProduct);
                if (pessoas || /at[eé] 10\b/.test(lowerProduct)) detectedPlan = ehAnual ? 'checklists10_anual' : 'checklists10_mensal';
                else if (ehCombo) detectedPlan = ehAnual ? 'combo_anual' : 'combo_mensal';
                else if (ehSoPonto) detectedPlan = ehAnual ? 'ponto_anual' : 'ponto_mensal';
                else if (ehSoChecklist) detectedPlan = ehAnual ? 'checklists_anual' : 'checklists_mensal';
                // ── Chaves legadas, para produtos antigos ainda ativos na Cakto ──
                else if (lowerProduct.includes('ponto_starter') || lowerProduct.includes('ponto starter')) detectedPlan = 'ponto_starter';
                else if (lowerProduct.includes('ponto_pro') || lowerProduct.includes('ponto pro')) detectedPlan = 'ponto_pro';
                else if (lowerProduct.includes('ponto_business') || lowerProduct.includes('ponto business')) detectedPlan = 'ponto_business';
                // Qualquer outro produto com "ponto" no nome é o módulo de Ponto. O de R$ 67
                // mensal que a Pet Nature comprou (09/10/2026) não casava com nenhuma regra
                // acima e caía no padrão 'pro': gravava checklists e deixava o Ponto desligado.
                else if (/ponto/.test(lowerProduct)) detectedPlan = ehAnual ? 'ponto_anual' : 'ponto_mensal';
                else if (lowerProduct.includes('starter') || lowerProduct.includes('start')) detectedPlan = 'starter';
                else if (lowerProduct.includes('business')) detectedPlan = 'business';

                // Sem isto, o ramo de usuário existente não detectava compra anual:
                // o CASE do UPDATE comparava detectedPlan com 'anual', valor que ele
                // nunca assume, então quem renovava por um ano recebia 30 dias.
                const isAnnual = lowerProduct.includes('anual');

                // Usa a mesma tabela do resto do sistema, que já conhece os planos
                // atuais como ilimitados. O limitMap local ignorava essas chaves e
                // devolvia 300 checklists a quem comprou "ilimitado".
                const newChecklistLimit = getPlanLimit(detectedPlan);

                // Teto de colaboradores: 50 no Combo, 30 nos planos individuais.
                let newPontoLimit = 5;
                if (detectedPlan.startsWith('combo')) newPontoLimit = 50;
                else if (detectedPlan.startsWith('checklists10')) newPontoLimit = 10;
                else if (detectedPlan === 'ponto_mensal' || detectedPlan === 'ponto_anual' || detectedPlan === 'checklists_mensal' || detectedPlan === 'checklists_anual') newPontoLimit = 30;
                else if (detectedPlan === 'ponto_starter') newPontoLimit = 5;
                else if (detectedPlan === 'ponto_pro' || detectedPlan === 'pro') newPontoLimit = 15;
                else if (detectedPlan === 'ponto_business' || detectedPlan === 'business') newPontoLimit = 50;

                // O Combo dá checklists E ponto. O código só sabia tratar um ou
                // outro, então quem comprava o pacote completo ficava sem o Ponto.
                const ehPlanoCombo = detectedPlan.startsWith('combo');
                const isPontoPlan = !ehPlanoCombo && (detectedPlan.startsWith('ponto_') || detectedPlan === 'ponto_mensal' || detectedPlan === 'ponto_anual');

                const { rows: existingDetails } = await pool.query('SELECT name, store, plan, status, phone, whatsapp_phone, checklist_limit, ponto_limit, ponto_active, cakto_subscription_id, cakto_ponto_subscription_id FROM users WHERE LOWER(email) = LOWER($1)', [customerEmail]);
                // Pagou e não tem conta que case? Isso é dinheiro entrando sem
                // ninguém ser ativado — tem que gritar no log, nunca passar mudo.
                if (existingDetails.length === 0) {
                  console.error(`[CAKTO] ALERTA: pagamento aprovado para ${customerEmail}, mas nenhuma conta casa com esse e-mail — ninguém foi ativado!`);
                }
                if (existingDetails.length > 0) {
                  const oldUser = existingDetails[0];
                  const oldPlan = oldUser.plan;
                  const oldStatus = oldUser.status;
                  const oldSubId = isPontoPlan ? oldUser.cakto_ponto_subscription_id : oldUser.cakto_subscription_id;

                  const isTrialTransition = oldStatus === 'trial';
                  const checklistsResetQuery = isTrialTransition ? ', checklists_used = 0, upgrade_alert_sent = FALSE' : '';

                  // O nome da coluna sai de um booleano interno, nunca da requisição.
                  const subscriptionIdColumn = isPontoPlan ? 'cakto_ponto_subscription_id' : 'cakto_subscription_id';

                  let updateQuery = '';
                  let updateParams = [];
                  // O id da assinatura vem do corpo do webhook e por isso entra como
                  // parâmetro, nunca interpolado no texto do SQL.
                  if (ehPlanoCombo) {
                    // Pacote completo: libera checklists E ponto na mesma gravação.
                    updateQuery = `
                      UPDATE users
                      SET status = 'active',
                          plan = $2,
                          checklist_limit = $3,
                          ponto_limit = $4,
                          ponto_active = TRUE,
                          expiration_date = NOW() + CASE WHEN $5 = true THEN INTERVAL '365 days' ELSE INTERVAL '30 days' END
                          ${checklistsResetQuery}
                          ${subscriptionId ? `, ${subscriptionIdColumn} = $6` : ''}
                      WHERE LOWER(email) = LOWER($1)
                    `;
                    updateParams = subscriptionId
                      ? [customerEmail, detectedPlan, newChecklistLimit, newPontoLimit, isAnnual, subscriptionId]
                      : [customerEmail, detectedPlan, newChecklistLimit, newPontoLimit, isAnnual];
                  } else if (isPontoPlan) {
                    // O plano também é regravado, mas só quando a conta ainda não
                    // tem um plano pago vigente (teste, pendente, bloqueada ou um
                    // plano que não é de venda): quem já assina Checklists e soma o
                    // Ponto continua com o plano que tinha. Sem isto, quem se
                    // cadastrou com outro plano no corpo do signup (ex.: enterprise)
                    // e pagou o mais barato ficava com o plano que escolheu.
                    updateQuery = `
                      UPDATE users
                      SET status = 'active',
                          ponto_limit = $2,
                          ponto_active = TRUE,
                          expiration_date = NOW() + CASE WHEN $3 = true THEN INTERVAL '365 days' ELSE INTERVAL '30 days' END,
                          plan = CASE WHEN status IS DISTINCT FROM 'active' OR plan IS NULL OR plan NOT IN ('checklists_mensal', 'checklists_anual', 'combo_mensal', 'combo_anual', 'ponto_mensal', 'ponto_anual', 'enterprise', 'starter', 'starter_mensal', 'start', 'pro', 'pro_mensal', 'mensal', 'business', 'business_mensal', 'anual', 'ponto_starter', 'ponto_pro', 'ponto_business') THEN $4 ELSE plan END
                          ${checklistsResetQuery}
                          ${subscriptionId ? `, ${subscriptionIdColumn} = $5` : ''}
                      WHERE LOWER(email) = LOWER($1)
                    `;
                    updateParams = subscriptionId
                      ? [customerEmail, newPontoLimit, isAnnual, detectedPlan, subscriptionId]
                      : [customerEmail, newPontoLimit, isAnnual, detectedPlan];
                  } else {
                    updateQuery = `
                      UPDATE users
                      SET status = 'active',
                          plan = $2,
                          checklist_limit = $3,
                          expiration_date = NOW() + CASE WHEN $4 = true THEN INTERVAL '365 days' ELSE INTERVAL '30 days' END
                          ${pessoas > 10 ? `, ponto_limit = ${pessoas}` : ''}
                          ${checklistsResetQuery}
                          ${subscriptionId ? `, ${subscriptionIdColumn} = $5` : ''}
                      WHERE LOWER(email) = LOWER($1)
                    `;
                    updateParams = subscriptionId
                      ? [customerEmail, detectedPlan, newChecklistLimit, isAnnual, subscriptionId]
                      : [customerEmail, detectedPlan, newChecklistLimit, isAnnual];
                  }
                  await pool.query(updateQuery, updateParams);

                  console.log(`[CAKTO] Usuário ${customerEmail} atualizado para ACTIVE com plano ${detectedPlan}!`);

                  // A ativação alcança a EQUIPE: gestor/funcionário criados no
                  // trial guardam status próprio 'trial' — o webhook ativava só
                  // a linha do comprador e o paywall do painel continuava
                  // travando os colaboradores de uma loja que JÁ paga.
                  if (oldUser.store) {
                    await pool.query(
                      `UPDATE users SET status = 'active'
                        WHERE LOWER(TRIM(store)) = LOWER(TRIM($1))
                          AND role IN ('gestor', 'funcionario', 'employee')
                          AND status IN ('trial', 'pending')`,
                      [oldUser.store]
                    );
                  }

                  const isUpgrade = oldSubId && oldSubId !== subscriptionId;

                  if (isUpgrade && oldStatus === 'active') {
                    let isAutoCancelled = false;
                    if (oldSubId) {
                      isAutoCancelled = await cancelCaktoSubscription(oldSubId);
                    }

                    const evoUrl = process.env.EVOLUTION_API_URL;
                    const evoKey = process.env.EVOLUTION_API_KEY;

                    if (evoUrl && evoKey) {
                      const { rows: masters } = await pool.query("SELECT phone, whatsapp_phone FROM users WHERE role = 'master' LIMIT 1");
                      if (masters.length > 0) {
                        const masterPhone = masters[0].whatsapp_phone || masters[0].phone;
                        if (masterPhone) {
                          const cleanMasterPhone = masterPhone.replace(/\D/g, '');
                          const fullMasterPhone = numeroWhatsapp(cleanMasterPhone).numero || cleanMasterPhone;

                          const planNameFriendly = isPontoPlan ? `Ponto ${detectedPlan.replace('ponto_', '').toUpperCase()}` : detectedPlan.toUpperCase();

                          const masterMsg = isAutoCancelled 
                            ? `🔄 *UPGRADE DE PLANO AUTOMÁTICO* 🔄\n\n` +
                              `O cliente *${oldUser.name}* (Loja: *${oldUser.store}*), e-mail *${customerEmail}*, mudou para o plano *${planNameFriendly}*.\n` +
                              `✅ A assinatura anterior (*${oldSubId}*) foi cancelada automaticamente na Cakto.`
                            : `🔄 *UPGRADE DE PLANO DETECTADO* 🔄\n\n` +
                              `O cliente *${oldUser.name}* (Loja: *${oldUser.store}*), e-mail *${customerEmail}*, mudou para o plano *${planNameFriendly}*.\n` +
                              `⚠️ *Atenção:* Por favor, verifique no painel da Cakto e cancele a assinatura anterior dele para evitar cobranças duplicadas!`;

                          enviarWhatsapp({
                            telefone: fullMasterPhone,
                            texto: masterMsg,
                            contexto: 'Webhook Cakto - Alert Master',
                          });
                        }
                      }

                      const clientPhone = oldUser.whatsapp_phone || oldUser.phone;
                      if (clientPhone) {
                        const cleanClientPhone = clientPhone.replace(/\D/g, '');
                        const fullClientPhone = numeroWhatsapp(cleanClientPhone).numero || cleanClientPhone;

                        const planNameFriendly = isPontoPlan ? `Ponto ${detectedPlan.replace('ponto_', '').toUpperCase()}` : detectedPlan.toUpperCase();

                        const clientMsg = isAutoCancelled
                          ? `🎉 *Upgrade de Plano Confirmado!* 🎉\n\n` +
                            `Olá, *${oldUser.name?.split(' ')[0]}*!\n\n` +
                            `Confirmamos a alteração do seu plano para *${planNameFriendly}*.\n\n` +
                            `✅ A sua assinatura do plano anterior foi cancelada automaticamente para evitar cobranças duplicadas.`
                          : `🎉 *Upgrade de Plano Confirmado!* 🎉\n\n` +
                            `Olá, *${oldUser.name?.split(' ')[0]}*!\n\n` +
                            `Confirmamos a alteração do seu plano para *${planNameFriendly}*.\n\n` +
                            `⚠️ *Importante:* Se você tinha uma assinatura ativa do plano anterior, lembre-se de cancelá-la no seu painel da Cakto ou entrar em contato com o suporte para garantir que não ocorra nenhuma cobrança dupla.`;

                        enviarWhatsapp({
                          telefone: fullClientPhone,
                          texto: clientMsg,
                          contexto: 'Webhook Cakto - Alert Cliente',
                        });
                      }
                    }
                  }
                }
              }
            }
          } else if (newStatus) {
            // ── Cancelamento / bloqueio ────────────────────────────────────────
            // Bloquear direto por e-mail derrubava a conta inteira mesmo quando o
            // cancelamento era de OUTRA assinatura. Quem tem dois planos
            // (checklists e ponto) perdia o acesso ao cancelar apenas um.
            const { rows: contaAlvo } = await pool.query(
              'SELECT id, cakto_subscription_id, cakto_ponto_subscription_id, cobranca_firehub FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
              [customerEmail]
            );

            if (contaAlvo.length === 0) {
              console.warn(`[CAKTO] Cancelamento recebido para ${customerEmail}, mas a conta não existe.`);
            } else if (contaAlvo[0].cobranca_firehub === true) {
              // Quem paga pelo boleto do FireHub segue o FireHub: o cancelamento
              // de uma assinatura antiga da Cakto não pode parar a loja.
              console.log(`[CAKTO] ${customerEmail}: cancelamento ignorado, a conta é paga pelo FireHub.`);
            } else {
              const conta = contaAlvo[0];
              const idChecklists = conta.cakto_subscription_id;
              const idPonto = conta.cakto_ponto_subscription_id;

              if (subscriptionId && idPonto && String(subscriptionId) === String(idPonto)) {
                // Cancelou só o módulo de ponto: desliga o módulo, mantém a conta.
                await pool.query(
                  'UPDATE users SET ponto_active = FALSE, cakto_ponto_subscription_id = NULL WHERE id = $1',
                  [conta.id]
                );
                console.log(`[CAKTO] ${customerEmail}: módulo de Ponto cancelado. A conta segue ativa.`);
              } else if (subscriptionId && idChecklists && String(subscriptionId) !== String(idChecklists)) {
                // O id veio, mas não é nenhuma assinatura registrada nesta conta.
                // Bloquear aqui seria punir o cliente por um evento que não é dele.
                console.warn(`[CAKTO] ${customerEmail}: cancelamento da assinatura ${subscriptionId}, que não corresponde à registrada (${idChecklists}). Nada foi alterado.`);
              } else {
                await pool.query('UPDATE users SET status = $1 WHERE id = $2', [newStatus, conta.id]);
                console.log(`[CAKTO] Usuário ${customerEmail} teve status atualizado para: ${newStatus}`);
              }
            }
          }

          return res.status(200).json({ received: true });
        } catch (error) {
          console.error('[CAKTO ERROR]', error);
          return res.status(500).json({ error: error.message });
        }
      }
    }

    // ── Resgate do código de ativação (venda no Mercado Livre) ──────────────
    //
    // Sem token: quem resgata pode não ter conta, ou ter uma vencida (o login
    // recusa conta vencida). Conta existente prova a senha aqui mesmo.
    //
    // Força bruta: cada código errado conta contra a origem, no banco; passou de
    // FALHAS_DE_CODIGO em 15 minutos, espera. A senha errada cai no mesmo freio
    // do login, para isto não virar um atalho de adivinhar senha.
    if (url.includes('/api/ativar') && method === 'POST') {
      await garantirCodigos();
      const b = req.body || {};
      const origem = origemDaRequisicao(req);
      const recusa = (http, error) => res.status(http).json({ status: 'error', error });

      const { rows: [{ n: falhas }] } = await pool.query(
        "SELECT COUNT(*)::int AS n FROM codigos_ativacao_falhas WHERE origem = $1 AND criado_em > NOW() - INTERVAL '15 minutes'",
        [origem]
      );
      if (falhas >= FALHAS_DE_CODIGO) return recusa(429, 'Muitas tentativas com código errado. Aguarde 15 minutos e tente de novo.');
      const falhou = async (http, error) => {
        await pool.query('INSERT INTO codigos_ativacao_falhas (origem) VALUES ($1)', [origem]);
        await pool.query("DELETE FROM codigos_ativacao_falhas WHERE criado_em < NOW() - INTERVAL '1 day'");
        return recusa(http, error);
      };

      const codigo = normalizarCodigo(b.codigo);
      if (!codigo) return falhou(400, 'Esse não é um código do FireCheck. Ele tem o formato FC-CHK-XXXX-XXXX ou FC-PNT-XXXX-XXXX.');
      const { rows: [cod] } = await pool.query('SELECT * FROM codigos_ativacao WHERE codigo = $1', [codigo]);
      if (!cod) return falhou(404, 'Código não encontrado. Confira letra por letra o código que veio na sua compra.');
      if (cod.usado_em) return falhou(409, `Este código já foi usado em ${fmtDia(cod.usado_em)}. Cada código ativa uma conta uma vez só.`);
      if (b.produto && PRODUTOS[b.produto] && b.produto !== cod.produto) {
        return recusa(409, `Este código é do ${PRODUTOS[cod.produto].nome}, não do ${PRODUTOS[b.produto].nome}. Confira se é o código da compra certa.`);
      }
      const produto = cod.produto;
      const nomeDoProduto = PRODUTOS[produto].nome;

      // Marca o código e grava a conta na MESMA transação: dois cliques (ou duas
      // abas) com o mesmo código não ativam duas contas. Com max:1 na Vercel, o
      // que precisa de pool.query (chave da loja, hash) vem antes do connect.
      const aplicar = async (gravarConta) => {
        const cliente = await pool.connect();
        try {
          await cliente.query('BEGIN');
          const { rowCount } = await cliente.query('UPDATE codigos_ativacao SET usado_em = NOW() WHERE id = $1 AND usado_em IS NULL', [cod.id]);
          if (rowCount === 0) { await cliente.query('ROLLBACK'); return null; }
          const { conta, efeito } = await gravarConta(cliente);
          await cliente.query(
            `UPDATE codigos_ativacao SET usado_por_user_id = $2, usado_por_store = $3, usado_por_email = $4,
                    plano_antes = $5, plano_depois = $6, validade_depois = $7 WHERE id = $1`,
            [cod.id, conta.id, conta.store, conta.email, efeito.plano_antes, efeito.plano_depois, efeito.validade_depois]
          );
          await cliente.query('COMMIT');
          return conta;
        } catch (e) {
          await cliente.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          cliente.release();
        }
      };
      const entrou = (conta, efeito) => {
        const { password: _, ...contaSemSenha } = conta;
        const token = jwt.sign({ id: conta.id, email: conta.email, role: conta.role, store: conta.store }, JWT_SECRET, { expiresIn: JWT_EXPIRY });
        console.log(`[CÓDIGO] ${codigo} (${produto}, ${cod.dias} dias) → ${conta.email}: ${efeito.plano_antes || 'conta nova'} → ${efeito.plano_depois}, até ${efeito.validade_depois ? fmtDia(efeito.validade_depois) : 'sem vencimento'}`);
        return res.status(200).json({
          status: 'success', token, user: contaSemSenha,
          resumo: { produto, nomeDoProduto, dias: cod.dias, plano: efeito.plano_depois, nomeDoPlano: nomeDoPlano(efeito.plano_depois), validade: efeito.validade_depois, explicacao: efeito.explicacao },
        });
      };

      if (b.modo === 'nova') {
        const empresa = String(b.empresa || '').trim();
        const nome = String(b.nome || '').trim();
        const email = String(b.email || '').trim().toLowerCase();
        const senha = String(b.senha || '');
        const whatsapp = String(b.whatsapp || '').replace(/\D/g, '');
        if (!empresa || !nome) return recusa(400, 'Preencha o nome da empresa e o seu nome.');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return recusa(400, 'E-mail inválido.');
        if (senha.length < 6) return recusa(400, 'A senha precisa ter pelo menos 6 caracteres.');
        if (whatsapp.length < 10 || whatsapp.length > 13) return recusa(400, 'WhatsApp inválido: use DDD + número, ex.: 21999998888.');
        const { rows: jaExiste } = await pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]);
        if (jaExiste.length > 0) return recusa(409, 'Este e-mail já tem conta no FireCheck. Escolha "Já tenho conta" e entre com a sua senha.');

        const hash = await bcrypt.hash(senha, 12);
        const chaveDaLoja = await gerarChaveDeLoja(empresa);
        const efeito = codigoNaConta({ status: 'pending', plan: null }, produto, cod.dias);
        let conta;
        try {
          conta = await aplicar(async (cliente) => {
            const { rows: [nova] } = await cliente.query(
              `INSERT INTO users (name, email, password, role, store, store_name, status, phone, plan, expiration_date, ponto_active, ponto_limit, checklist_limit)
               VALUES ($1, $2, $3, 'admin', $4, $5, 'active', $6, $7, $8, $9, $10, $11) RETURNING *`,
              [nome, email, hash, chaveDaLoja, empresa, whatsapp, efeito.plano_depois, efeito.validade_depois, efeito.ponto_depois, efeito.ponto_limit, efeito.checklist_limit]
            );
            return { conta: nova, efeito };
          });
        } catch (e) {
          if (e.code === '23505') return recusa(409, 'Este e-mail já tem conta no FireCheck. Escolha "Já tenho conta" e entre com a sua senha.');
          throw e;
        }
        if (!conta) return recusa(409, 'Este código acabou de ser usado. Cada código ativa uma conta uma vez só.');
        return entrou(conta, efeito);
      }

      // ── Conta existente ──
      const email = String(b.email || '').trim();
      const senha = String(b.senha || '');
      if (!email || !senha) return recusa(400, 'Informe o e-mail e a senha da sua conta.');
      const rlKey = rateLimitKey(origem, email);
      if (!checkRateLimit(rlKey)) {
        const minutos = Math.max(1, Math.ceil(segundosDeEspera(rlKey) / 60));
        return recusa(429, `Muitas tentativas de senha. Aguarde ${minutos} minuto${minutos > 1 ? 's' : ''} e tente novamente.`);
      }
      const { rows: [user] } = await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [email]);
      const senhaConfere = user && user.password && (user.password.startsWith('$2') ? await bcrypt.compare(senha, user.password) : senha === user.password);
      if (!senhaConfere) {
        registerLoginFailure(rlKey);
        return recusa(401, 'E-mail ou senha incorretos.');
      }
      clearLoginFailures(rlKey);
      limparFreioDaConta(rlKey);
      if (user.role === 'master') return recusa(403, 'Conta master não usa código de ativação.');
      if (user.role !== 'admin') return recusa(403, 'Só o dono da conta (quem cadastrou a empresa) pode ativar o código. Peça para ele entrar aqui.');

      const efeito = codigoNaConta(user, produto, cod.dias);
      if (efeito.caktoDoMesmo) {
        return recusa(409, `Sua conta já paga o ${nomeDoProduto} pela assinatura do site. Para você não pagar duas vezes pelo mesmo período, o código NÃO foi usado e continua valendo: use em outra conta ou fale com o suporte do FireCheck para trocar a assinatura pelo código.`);
      }
      if (!b.confirmar) {
        return res.status(200).json({
          status: 'previa', produto, nomeDoProduto, dias: cod.dias,
          antes: { plano: user.plan, nomeDoPlano: nomeDoPlano(user.plan), validade: user.status === 'trial' ? fimDoTeste(user) : user.expiration_date, status: user.status },
          depois: { plano: efeito.plano_depois, nomeDoPlano: nomeDoPlano(efeito.plano_depois), validade: efeito.validade_depois },
          explicacao: efeito.explicacao,
        });
      }
      const conta = await aplicar(async (cliente) => {
        const { rows: [atualizada] } = await cliente.query(
          `UPDATE users SET status = 'active', plan = $2, expiration_date = $3, ponto_active = $4, ponto_limit = $5, checklist_limit = $6
                  ${efeito.saiDoTeste ? ', checklists_used = 0, upgrade_alert_sent = FALSE' : ''}
            WHERE id = $1 RETURNING *`,
          [user.id, efeito.plano_depois, efeito.validade_depois, efeito.ponto_depois, efeito.ponto_limit, efeito.checklist_limit]
        );
        // A equipe criada no teste (ou com o pagamento pendente) guarda status
        // próprio; sem isto a loja paga e os colaboradores continuam travados.
        if (user.store) {
          await cliente.query(
            `UPDATE users SET status = 'active' WHERE LOWER(TRIM(store)) = LOWER(TRIM($1))
               AND role IN ('gestor', 'funcionario', 'employee') AND status IN ('trial', 'pending')`,
            [user.store]
          );
        }
        return { conta: atualizada, efeito };
      });
      if (!conta) return recusa(409, 'Este código acabou de ser usado. Cada código ativa uma conta uma vez só.');
      return entrou(conta, efeito);
    }

    // ── Lotes de códigos pela tela do master ──
    if (url.includes('/api/codigos-ativacao')) {
      const autor = await autenticarComLojaAtual(req);
      if (!autor) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      if (autor.role !== 'master') return res.status(403).json({ error: 'Sem permissão para esta ação.' });
      await garantirCodigos();
      if (method === 'POST') {
        const { produto, quantidade, dias, lote } = req.body || {};
        try {
          const r = await gerarLote(pool, { produto, quantidade: Number(quantidade), dias: Number(dias || 30), lote, criadoPor: autor.email });
          return res.status(200).json(r);
        } catch (e) {
          return res.status(400).json({ error: e.message });
        }
      }
      const lote = searchParams.get('lote');
      if (lote) {
        const { rows } = await pool.query(
          'SELECT codigo, produto, dias, usado_em, usado_por_email, usado_por_store FROM codigos_ativacao WHERE lote = $1 ORDER BY id',
          [lote]
        );
        return res.status(200).json({ lote, codigos: rows });
      }
      const { rows } = await pool.query(`
        SELECT lote, produto, dias, origem, COUNT(*)::int AS total, COUNT(usado_em)::int AS usados, MIN(criado_em) AS criado_em
          FROM codigos_ativacao GROUP BY lote, produto, dias, origem ORDER BY MIN(criado_em) DESC LIMIT 100`);
      return res.status(200).json({ lotes: rows });
    }

    if (url.includes('/api/signup')) {
      if (method === 'POST') {
        const { name, email, password, store, phone, plan } = req.body;
        // Afiliado da Cakto que trouxe o cliente: vai no link de pagamento quando ele assinar.
        const caktoAfiliado = /^[A-Za-z0-9_-]{4,40}$/.test(String(req.body.afiliado || '')) ? String(req.body.afiliado) : null;

        // Verificar email duplicado
        const { rows: existing } = await pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]);
        if (existing.length > 0) {
          return res.status(400).json({ status: 'error', error: 'Este e-mail já está cadastrado. Faça login ou use outro e-mail.' });
        }

        // Teste grátis SÓ quando o cliente pediu teste grátis. Qualquer outro plano
        // é uma intenção de compra e nasce aguardando pagamento — o webhook da
        // Cakto ativa a conta quando o pagamento entra.
        //
        // A regra anterior listava apenas 'mensal' e 'anual', chaves antigas: todos
        // os planos atuais (combo_anual, checklists_mensal, ponto_anual...) caíam no
        // else e viravam teste grátis. Quem clicava em "Quero o Combo Completo"
        // ganhava 7 dias de graça e, se abandonasse o checkout, ficava com acesso
        // sem nunca ter pago.
        const planoEscolhido = String(plan || 'trial').toLowerCase();
        // O plano do corpo é só a INTENÇÃO de compra (o checkout leva ao pagamento
        // certo); quem define o plano da conta é o pagamento. Só entra um plano que
        // o checkout vende: com 'enterprise' (ilimitado) ou um texto qualquer no
        // corpo, a conta nascia com esse plano e, pagando o mais barato, ficava com
        // ele. 'enterprise' e 'master' são negociados e concedidos só pelo suporte.
        if (planoEscolhido !== 'trial' && (!Object.prototype.hasOwnProperty.call(PLAN_LIMITS, planoEscolhido) || ['enterprise', 'master'].includes(planoEscolhido))) {
          return res.status(400).json({ status: 'error', error: 'Plano inválido. Escolha um plano na página de preços.' });
        }
        const querTesteGratis = planoEscolhido === 'trial' || planoEscolhido === '';
        // Sem teste grátis desde 21/11/2026 (Douglas): o cadastro só nasce com plano pago
        // e fica "pendente" até a Cakto confirmar o pagamento.
        if (querTesteGratis) {
          return res.status(400).json({ status: 'error', error: 'O FireCheck não tem teste grátis. Escolha um plano na página de preços.' });
        }
        const initialStatus = querTesteGratis ? 'trial' : 'pending';

        // Hash da senha com bcrypt
        const hashedPassword = await bcrypt.hash(password, 12);
        // A chave da conta nasce aqui e não muda mais. O nome que o cliente
        // digitou vai inteiro para store_name; se outra empresa já ocupa essa
        // chave, o desempate fica só na chave e ele nunca vê a diferença.
        const chaveDaLoja = await gerarChaveDeLoja(store);
        const { rows } = await pool.query(
          'INSERT INTO users (name, email, password, role, store, store_name, status, phone, plan, cakto_afiliado) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id, name, email, role, store, store_name, status, phone, created_at, cakto_afiliado',
          [name, email, hashedPassword, 'admin', chaveDaLoja, store, initialStatus, phone, planoEscolhido || 'trial', caktoAfiliado]
        );

        // ── WhatsApp de Boas-Vindas do Suporte no Trial (fire and forget) ──
        if (phone && initialStatus === 'trial') {
          sendTrialWelcomeMessage(phone, name, store).catch(e => console.error('[WhatsApp Signup Error]', e));
        }

        // Devolve o token junto com a conta: sem ele o cliente recém-cadastrado
        // chegava ao painel sem credencial, toda requisição respondia 401 e ele era
        // jogado de volta para a tela de login logo após pagar. O Checkout já
        // guarda este campo quando ele existe.
        const novaConta = rows[0];

        // Token só para quem já pode usar o sistema. Conta aguardando pagamento não
        // recebe credencial: ela seria uma porta de entrada sem passar pelo caixa.
        // Quem escolheu um plano pago é levado ao checkout logo em seguida e entra
        // depois, com o próprio login, quando o pagamento for confirmado.
        const tokenNovaConta = querTesteGratis
          ? jwt.sign(
              { id: novaConta.id, email: novaConta.email, role: novaConta.role, store: novaConta.store },
              JWT_SECRET,
              { expiresIn: JWT_EXPIRY }
            )
          : undefined;

        return res.status(200).json({ status: 'success', user: novaConta, token: tokenNovaConta });
      }
    }

    // ── Endpoint Manual/Disparo de Teste para Boas-Vindas do Trial ──
    if (url.includes('/api/send-trial-welcome')) {
      // Manda mensagem de WhatsApp pelo número da empresa, para qualquer telefone
      // que vier no corpo. Aberta, é um disparador de spam com a nossa marca — e a
      // conta da Evolution é quem paga. Só o próprio sistema chama isto.
      if (!autorizarChamadaInterna(req, res)) return;
      try {
        let targetEmail = searchParams.get('email');
        let targetPhone = searchParams.get('phone');
        let targetName = searchParams.get('name');
        let targetStore = searchParams.get('store');

        if (req.method === 'POST' && req.body) {
          targetEmail = req.body.email || targetEmail;
          targetPhone = req.body.phone || targetPhone;
          targetName = req.body.name || targetName;
          targetStore = req.body.store || targetStore;
        }

        if (targetEmail) {
          const { rows } = await pool.query('SELECT name, phone, store FROM users WHERE LOWER(email) = LOWER($1)', [targetEmail]);
          if (rows.length > 0) {
            targetName = targetName || rows[0].name;
            targetPhone = targetPhone || rows[0].phone;
            targetStore = targetStore || rows[0].store;
          }
        }

        const result = await sendTrialWelcomeMessage(targetPhone, targetName, targetStore);
        return res.status(200).json({ status: 'success', result });
      } catch (err) {
        return res.status(500).json({ status: 'error', error: err.message });
      }
    }







    // ── Trocar a própria senha (conta logada) ────────────────────────────────
    //
    // POST /api/change-password  { currentPassword, newPassword }  (+ Bearer)
    //   200 { success: true, token }   o token NOVO precisa substituir o guardado:
    //                                  trocar a senha derruba os tokens antigos
    //   400 { error }                  nova senha curta (< 8) ou igual à atual
    //   401 { error }                  sem token / senha atual errada
    //   429 { error, retryAfter }      muitas tentativas
    // Antes não existia troca: só o "esqueci minha senha" gravava senha, e a senha
    // temporária que ele manda não tinha como ser trocada por uma escolhida.
    if (url.includes('/api/change-password')) {
      if (method === 'POST') {
        const quem = await autenticarComLojaAtual(req);
        if (!quem) return res.status(401).json({ error: 'Token inválido ou ausente. Faça login novamente.' });
        const atual = String(req.body?.currentPassword ?? req.body?.senhaAtual ?? '');
        const nova = String(req.body?.newPassword ?? req.body?.novaSenha ?? '');
        if (!atual) return res.status(400).json({ error: 'Informe a senha atual.' });
        if (nova.length < 8) return res.status(400).json({ error: 'A nova senha precisa ter pelo menos 8 caracteres.' });
        if (nova.length > 128) return res.status(400).json({ error: 'A nova senha é longa demais (máximo 128 caracteres).' });
        if (nova === atual) return res.status(400).json({ error: 'A nova senha precisa ser diferente da atual.' });

        // Mesmo freio do login: quem tem um token roubado não pode descobrir a
        // senha atual por tentativa e erro por aqui.
        const chaveTroca = rateLimitKey(origemDaRequisicao(req), `troca-senha:${quem.id}`);
        if (!checkRateLimit(chaveTroca)) {
          const faltam = segundosDeEspera(chaveTroca);
          return res.status(429).json({ error: `Muitas tentativas. Aguarde ${Math.max(1, Math.ceil(faltam / 60))} minuto(s) e tente novamente.`, retryAfter: faltam });
        }
        const { rows: [conta] } = await pool.query('SELECT id, email, role, store, password FROM users WHERE id = $1', [quem.id]);
        if (!conta) return res.status(401).json({ error: 'Token inválido ou ausente. Faça login novamente.' });
        const confere = conta.password && conta.password.startsWith('$2')
          ? await bcrypt.compare(atual, conta.password)
          : atual === conta.password;
        if (!confere) {
          registerLoginFailure(chaveTroca);
          return res.status(401).json({ error: 'A senha atual está incorreta.' });
        }
        clearLoginFailures(chaveTroca);
        limparFreioDaConta(chaveTroca);
        const novoHash = await bcrypt.hash(nova, 12);
        // O carimbo vem do relógio do servidor que emite o token novo: um relógio
        // de banco adiantado derrubaria a sessão de quem acabou de trocar.
        await pool.query('UPDATE users SET password = $1, password_changed_at = $2 WHERE id = $3', [novoHash, new Date(), conta.id]);
        const token = jwt.sign({ id: conta.id, email: conta.email, role: conta.role, store: conta.store }, JWT_SECRET, { expiresIn: JWT_EXPIRY });
        return res.status(200).json({ success: true, token });
      }
    }

    // ── Esqueci Minha Senha ──────────────────────────────────────────
    if (url.includes('/api/forgot-password')) {
      if (method === 'POST') {
        const { email } = req.body;

        // A resposta é sempre a mesma, exista o e-mail ou não: revelar a diferença
        // permitiria descobrir quem tem conta no sistema.
        const RESPOSTA_GENERICA = {
          status: 'success',
          message: 'Se o e-mail estiver cadastrado, enviaremos uma senha temporária para o WhatsApp ou para o e-mail do cadastro. Se não receber em alguns minutos, fale com o administrador da sua loja.',
        };

        if (!email) return res.status(400).json({ status: 'error', error: 'Informe o e-mail.' });

        // Sem limite, esta rota redefine senhas em massa e vira negação de serviço.
        const ipRecup = origemDaRequisicao(req);
        const chaveRecup = rateLimitKey(ipRecup, `recuperacao:${email}`);
        if (!checkRateLimit(chaveRecup)) {
          const faltamRecup = segundosDeEspera(chaveRecup);
          const minutosRecup = Math.ceil(faltamRecup / 60);
          return res.status(429).json({
            status: 'error',
            error: minutosRecup > 1
              ? `Muitas solicitações. Aguarde ${minutosRecup} minutos e tente novamente.`
              : 'Muitas solicitações. Aguarde 1 minuto e tente novamente.',
            retryAfter: faltamRecup,
          });
        }
        registerLoginFailure(chaveRecup);

        const { rows } = await pool.query('SELECT id, name, email, phone, phone_changed_at FROM users WHERE LOWER(email) = LOWER($1)', [email]);
        if (rows.length === 0) return res.status(200).json(RESPOSTA_GENERICA);

        const evoUrl = process.env.EVOLUTION_API_URL;
        const evoKey = process.env.EVOLUTION_API_KEY;
        const telefone = (rows[0].phone || '').replace(/\D/g, '');

        // Telefone trocado há pouco NÃO recebe senha: foi assim que alguém com
        // acesso à ficha (um gestor, um token roubado) trocava o telefone do dono
        // pelo próprio e pedia a recuperação. Nas primeiras 48 h só o e-mail vale.
        const trocouOTelefoneHaPouco = !!rows[0].phone_changed_at
          && Date.now() - new Date(rows[0].phone_changed_at).getTime() < 48 * 3600 * 1000;
        if (trocouOTelefoneHaPouco) console.warn(`[Recuperacao de senha] telefone de ${rows[0].email} trocado há menos de 48 h: WhatsApp não será usado.`);
        const podePorWhatsapp = !!(evoUrl && evoKey && telefone) && !trocouOTelefoneHaPouco;
        // Segundo canal: o e-mail do cadastro (Resend). Sem RESEND_API_KEY o
        // comportamento é o de antes, só pelo WhatsApp.
        const podePorEmail = !!process.env.RESEND_API_KEY;
        if (!podePorEmail) console.warn('[Recuperacao de senha] RESEND_API_KEY ausente: sem e-mail como segunda via de entrega da senha temporária.');

        // Só redefine a senha se existir canal para entregá-la ao dono da conta.
        // Redefinir sem conseguir entregar apenas tranca o usuário para fora — e
        // devolver a senha na resposta HTTP entregaria a conta a quem pediu.
        if (!podePorWhatsapp && !podePorEmail) {
          return res.status(200).json(RESPOSTA_GENERICA);
        }

        const tempPass = crypto.randomBytes(4).toString('hex').toUpperCase();
        const hashedTemp = await bcrypt.hash(tempPass, 12);

        // ENTREGAR PRIMEIRO, trocar depois. Na ordem inversa, um WhatsApp com
        // sessão podre (enviarWhatsapp devolve {ok:false}, nunca lança) matava
        // a senha atual sem entregar a nova: o cliente via "enviamos!" na
        // tela, ficava trancado para fora e cada nova tentativa piorava.
        let entregue = false;
        if (podePorWhatsapp) {
          const fullPhone = numeroWhatsapp(telefone).numero || telefone;
          const entrega = await enviarWhatsapp({
            telefone: fullPhone,
            texto: `🔒 *FireCheck - Recuperação de Senha*\n\nSua nova senha temporária é: *${tempPass}*\n\nUse ela para fazer login e altere sua senha depois.`,
            contexto: 'Recuperacao de senha',
          });
          entregue = !!entrega && entrega.ok !== false;
        }
        // O WhatsApp do sistema vem desligado por padrão (WHATSAPP_DO_SISTEMA_ENVIA)
        // e, sem ele, ninguém conseguia recuperar a senha: o e-mail cobre.
        if (!entregue && podePorEmail) {
          const nomeDele = String(rows[0].name || '').split(' ')[0] || 'tudo bem';
          const porEmail = await enviarEmail({
            para: rows[0].email,
            assunto: 'FireCheck - sua senha temporária',
            html: `<p>Olá, ${escHtml(nomeDele)}!</p><p>Sua senha temporária do FireCheck é: <strong>${tempPass}</strong></p><p>Use-a para entrar e troque a senha em seguida. Se não foi você quem pediu, ignore este e-mail: sua senha só muda quando esta mensagem chega.</p>`,
          });
          entregue = porEmail.ok === true;
        }
        if (!entregue) {
          // A senha atual continua valendo — erro honesto em vez de sucesso falso.
          return res.status(503).json({
            error: 'Não conseguimos enviar a senha agora. Sua senha atual continua valendo — tente de novo em alguns minutos ou fale com o suporte.',
          });
        }

        // O carimbo derruba todas as sessões abertas com a senha anterior. Quem
        // pede recuperação normalmente está justamente tentando expulsar alguém.
        await pool.query(
          'UPDATE users SET password = $1, password_changed_at = NOW() WHERE id = $2',
          [hashedTemp, rows[0].id]
        );

        // A senha nunca volta no corpo da resposta.
        return res.status(200).json(RESPOSTA_GENERICA);
      }
    }

    if (url.match(/\/api\/users\/([^\/?]+)/)) {
      // ── Proteção JWT: Somente admin/master pode editar usuários ──
      const authUser = await autenticarComLojaAtual(req);
      if (!authUser) return res.status(401).json({ error: 'Token inválido ou ausente. Faça login novamente.' });
      if (authUser.role !== 'admin' && authUser.role !== 'master' && authUser.role !== 'gestor') {
        return res.status(403).json({ error: 'Sem permissão para esta ação.' });
      }

      const match = url.match(/\/api\/users\/([^\/?]+)/);
      const id = match[1];
      if (method === 'DELETE') {
        // Ninguém apaga a própria conta por aqui, nem o master. Sem esta guarda,
        // o master ficava a um clique de excluir a conta que administra o sistema,
        // sem nenhuma forma de recriá-la pela aplicação.
        if (String(id) === String(authUser.id)) {
          return res.status(403).json({ error: 'Você não pode excluir a sua própria conta.' });
        }
        // Admin/Gestor só pode deletar usuários da própria loja (master pode deletar qualquer)
        if (authUser.role !== 'master') {
          const { rows: target } = await pool.query('SELECT store, role FROM users WHERE id = $1', [id]);
          if (target.length > 0) {
            if (target[0].store?.toLowerCase() !== authUser.store?.toLowerCase()) {
              return res.status(403).json({ error: 'Você só pode remover usuários da sua própria loja.' });
            }
            if (authUser.role === 'gestor' && target[0].role === 'admin') {
              return res.status(403).json({ error: 'Gestores não podem excluir a conta do proprietário.' });
            }
          }
        }
        const { rows: [saindo] } = await pool.query('SELECT name, store, cpf FROM users WHERE id = $1', [id]);
        await pool.query('DELETE FROM users WHERE id = $1', [id]);
        // As marcações dele ficam (a Portaria pede 5 anos); o AFD registra a saída.
        if (saindo?.cpf) {
          const { rows: [quem] } = await pool.query('SELECT cpf FROM users WHERE id = $1', [authUser.id]);
          await registrarEventoDoAfd(saindo.store, 5, { operacao: 'E', cpf: saindo.cpf, nome: saindo.name, cpfResponsavel: quem?.cpf || '' });
        }
        // A biometria sai junto com a pessoa (LGPD: dado sensível não fica
        // guardado depois que o funcionário deixa a empresa).
        await garantirPontoFacial();
        await pool.query('DELETE FROM ponto_rostos WHERE user_id = $1', [id]);
        return res.status(200).json({ success: true });
      }
      if (method === 'PUT') {
        const { name, store: storeName, storeKey, plan, status, ponto_active, finance_active, checklist_limit, ponto_limit, timezone, contador_email, fechamento_dia, ponto_hora_entrada, ponto_hora_saida, ponto_tolerancia, phone, whatsapp_active, whatsapp_phone, wa_ponto_atraso, wa_checklist_reprovado, wa_checklist_atrasado, wa_ponto_diario, wa_checklist_aprovado, wa_ocorrencia, wa_descarte, role, schedule_id, permissions, expiration_date } = req.body;
        const { rows: current } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
        if (current.length === 0) return res.status(404).json({ error: 'Usuário não encontrado' });
        const user = current[0];

        // Fuso inválido é recusado ANTES de gravar qualquer coisa (ver fusoDaLoja).
        if (timezone !== undefined && timezone !== null && timezone !== '' && fusoDaLoja(timezone) !== timezone) {
          return res.status(400).json({ error: 'Fuso horário inválido. Use um nome como America/Sao_Paulo.' });
        }

        // Admin/Gestor só pode editar usuários da própria loja (ou a si mesmo)
        if (authUser.role !== 'master' && String(user.id) !== String(authUser.id) && user.store?.toLowerCase() !== authUser.store?.toLowerCase()) {
          return res.status(403).json({ error: 'Sem permissão para editar usuários de outra loja.' });
        }

        // Funcionário só mexe no próprio cadastro, e sem cargo nem permissões:
        // sem esta trava ele se promovia a gestor (ou ligava o próprio acesso
        // ao estoque) mandando role/permissions no corpo. Nenhuma tela do
        // funcionário edita usuário.
        if (authUser.role === 'funcionario') {
          if (String(user.id) !== String(authUser.id)) {
            return res.status(403).json({ error: 'Sem permissão para editar outros usuários.' });
          }
          const mudouCargo = role !== undefined && role !== user.role;
          const mudouPermissoes = permissions !== undefined &&
            JSON.stringify(lerPermissoes(permissions)) !== JSON.stringify(lerPermissoes(user.permissions));
          if (mudouCargo || mudouPermissoes) {
            return res.status(403).json({ error: 'Só o gestor altera cargo e permissões.' });
          }
        }

        // Escala, tolerância e horários da jornada decidem o saldo e as faltas:
        // são da chefia do ponto. Antes, o próprio funcionário (ou um gestor
        // sem permissão de ponto) tirava a escala e zerava as faltas dele.
        const mexeuNaJornada = [
          ['schedule_id', schedule_id], ['ponto_tolerancia', ponto_tolerancia],
          ['ponto_hora_entrada', ponto_hora_entrada], ['ponto_hora_saida', ponto_hora_saida],
          ['ponto_last_worked_day', req.body.ponto_last_worked_day],
        ].some(([campo, valor]) => valor !== undefined && String(valor ?? '').slice(0, 10) !== String(user[campo] ?? '').slice(0, 10)
          && !(campo === 'ponto_last_worked_day' && user[campo] && valor && new Date(valor).toISOString().slice(0, 10) === new Date(user[campo]).toISOString().slice(0, 10)));
        if (mexeuNaJornada && !(await podeGerirPonto(authUser))) {
          return res.status(403).json({ error: 'Escala e jornada só podem ser alteradas por quem gerencia o ponto.' });
        }
        // A escala tem que ser da loja do funcionário: com um schedule_id de outra
        // empresa, a jornada, a tolerância e o banco de horas dele passavam a vir
        // de uma escala alheia (carregarEscalaDoFuncionario não filtra loja).
        if (schedule_id !== undefined && schedule_id !== null && schedule_id !== '' && authUser.role !== 'master') {
          const { rows: escalaAlvo } = await pool.query('SELECT store FROM work_schedules WHERE id = $1', [schedule_id]);
          if (escalaAlvo.length === 0 || !mesmaLoja(escalaAlvo[0].store, user.store)) {
            return res.status(403).json({ error: 'Essa escala não pertence à loja do funcionário.' });
          }
        }

        // Gestor não pode alterar campos sensíveis de um admin
        if (authUser.role === 'gestor' && user.role === 'admin') {
          // Gestor pode editar dados básicos do admin mas não campos de controle
          if (role !== undefined && role !== user.role) {
            return res.status(403).json({ error: 'Gestores não podem alterar o cargo do proprietário.' });
          }
          if (status !== undefined && status !== user.status) {
            return res.status(403).json({ error: 'Gestores não podem alterar o status do proprietário.' });
          }
          // Os campos de contato e de aviso do dono também ficam com ele. O
          // telefone é para onde vai a senha temporária do "esqueci minha senha":
          // um gestor que o trocasse pelo próprio celular e pedisse a recuperação
          // entrava como dono da loja.
          const camposDoDono = { phone, whatsapp_phone, contador_email, timezone, fechamento_dia };
          for (const [campo, valor] of Object.entries(camposDoDono)) {
            if (valor !== undefined && String(valor ?? '') !== String(user[campo] ?? '')) {
              return res.status(403).json({ error: `Gestores não podem alterar o campo ${campo} do proprietário.` });
            }
          }
        }

        // ── Renomear a empresa não mexe em dado nenhum ──────────────────────
        // O nome que o lojista edita no Perfil é rótulo, e rótulo mora em
        // store_name. A chave da conta (`store`) fica onde está: é ela que aparece
        // nas treze tabelas e nas setenta e oito consultas, e mudá-la era o que
        // fazia checklists sumirem do painel quando o cliente caprichava no nome.
        //
        // O rótulo vale para a loja inteira, não só para quem clicou em salvar —
        // o funcionário também vê o nome da empresa na tela dele.
        if (storeName !== undefined && storeName !== (user.store_name || user.store) && user.store) {
          await pool.query(
            'UPDATE users SET store_name = $1 WHERE LOWER(TRIM(store)) = LOWER(TRIM($2))',
            [storeName, user.store]
          );
        }

        // ── Trocar a CHAVE da loja: manutenção, nunca fluxo normal ──────────
        // Só o master, e só mandando `storeKey` de propósito. Serve para consolidar
        // dados que ficaram numa chave antiga — foi o que aconteceu com um cliente
        // cujos checklists nasceram sob o nome anterior da empresa.
        //
        // Correções acumuladas aqui. Primeira: faltavam seis tabelas (vehicles,
        // work_schedules, ponto_config, cameras, checklist_executions,
        // wa_conversations) — a frota, as escalas e a configuração de ponto ficavam
        // órfãs com o nome antigo e sumiam do painel após a renomeação.
        //
        // Segunda: a comparação era por igualdade exata, mas o mesmo nome aparece no
        // banco com variações de espaço e caixa (há lojas gravadas como "Pet Nature"
        // e "Pet Nature "). As consultas de leitura normalizam com LOWER(TRIM()), e o
        // rename não normalizava — as linhas divergentes ficavam para trás.
        //
        // Terceira, e a razão de este bloco não ter mais uma lista escrita à mão: a
        // lista só está certa enquanto alguém lembrar de acrescentar cada tabela nova
        // que ganhar uma coluna `store`. Esquecer uma não dá erro nem aviso — os dados
        // dela só somem do painel do cliente na próxima vez que a chave mudar, e
        // ninguém liga uma coisa à outra. Quem sabe quais tabelas têm a coluna é o
        // banco, então é a ele que se pergunta.
        //
        // Vai tudo numa transação: uma troca pela metade deixa parte da empresa com a
        // chave nova e parte com a antiga, que é exatamente o estado que se quer
        // evitar. Se falhar, nada muda e a requisição devolve erro.
        if (storeKey !== undefined && storeKey !== user.store && user.store) {
          if (authUser.role !== 'master') {
            return res.status(403).json({ error: 'Somente o suporte pode trocar a chave de uma loja.' });
          }
          const oldStore = user.store;
          // Rede de segurança para o caso de o catálogo não responder.
          const TABELAS_CONHECIDAS = [
            'users', 'checklists', 'checklist_submissions', 'checklist_executions',
            'store_cameras', 'cameras', 'ponto_records', 'ponto_config',
            'shopping_lists', 'shopping_submissions', 'vehicles', 'work_schedules',
            'wa_conversations',
          ];
          const cliente = await pool.connect();
          try {
            let tabelas = [];
            try {
              const { rows } = await cliente.query(`
                SELECT c.table_name
                  FROM information_schema.columns c
                  JOIN information_schema.tables t
                    ON t.table_schema = c.table_schema AND t.table_name = c.table_name
                 WHERE c.table_schema = 'public'
                   AND c.column_name = 'store'
                   AND t.table_type = 'BASE TABLE'
              `);
              tabelas = rows.map(r => r.table_name);
            } catch (err) {
              console.error('[Rename loja] Catálogo indisponível, usando a lista conhecida:', err.message);
            }
            if (tabelas.length === 0) tabelas = TABELAS_CONHECIDAS;

            // O nome vem do catálogo do próprio banco, nunca da requisição; ainda
            // assim só passa identificador simples, e entre aspas.
            const seguras = tabelas.filter(t => /^[a-z_][a-z0-9_]*$/.test(t));

            await cliente.query('BEGIN');
            for (const tabela of seguras) {
              await cliente.query(
                `UPDATE "${tabela}" SET store = $1 WHERE LOWER(TRIM(store)) = LOWER(TRIM($2))`,
                [storeKey, oldStore]
              );
            }
            await cliente.query('COMMIT');
            console.log(`[Chave da loja] "${oldStore}" → "${storeKey}" em ${seguras.length} tabelas.`);
          } catch (err) {
            try { await cliente.query('ROLLBACK'); } catch { /* a conexão já pode ter caído */ }
            console.error('[Chave da loja] Falhou, nada foi alterado:', err.message);
            return res.status(500).json({
              error: 'Não foi possível trocar a chave da loja agora. Nada foi alterado — tente novamente em instantes.',
            });
          } finally {
            cliente.release();
          }
        }

        const finalName = name !== undefined ? name : user.name;
        // A chave só muda pelo caminho de manutenção acima; o campo que o Perfil
        // envia é rótulo e vai para store_name.
        const finalStore = storeKey !== undefined ? storeKey : user.store;
        const finalStoreName = storeName !== undefined ? storeName : (user.store_name || user.store);
        const finalPlan = plan !== undefined ? plan : user.plan;
        const finalStatus = status !== undefined ? status : user.status;
        const finalPonto = ponto_active !== undefined ? ponto_active : user.ponto_active;
        const finalFinance = finance_active !== undefined ? finance_active : user.finance_active;
        const finalLimit = checklist_limit !== undefined ? checklist_limit : user.checklist_limit;
        const finalPontoLimit = ponto_limit !== undefined ? ponto_limit : user.ponto_limit;
        const finalTz = timezone !== undefined ? timezone : user.timezone;
        const finalContador = contador_email !== undefined ? contador_email : user.contador_email;
        const finalFechamento = fechamento_dia !== undefined ? fechamento_dia : user.fechamento_dia;
        const finalScheduleId = schedule_id !== undefined ? schedule_id : user.schedule_id;
        const finalHoraEntrada = (schedule_id !== undefined && schedule_id !== null) ? null : (ponto_hora_entrada !== undefined ? ponto_hora_entrada : user.ponto_hora_entrada);
        const finalHoraSaida = (schedule_id !== undefined && schedule_id !== null) ? null : (ponto_hora_saida !== undefined ? ponto_hora_saida : user.ponto_hora_saida);
        const finalTolerancia = ponto_tolerancia !== undefined ? ponto_tolerancia : user.ponto_tolerancia;
        const finalPhone = phone !== undefined ? phone : user.phone;
        const finalWhatsappActive = whatsapp_active !== undefined ? whatsapp_active : user.whatsapp_active;
        const finalWhatsappPhone = whatsapp_phone !== undefined ? whatsapp_phone : user.whatsapp_phone;
        const finalWaPontoAtraso = wa_ponto_atraso !== undefined ? wa_ponto_atraso : user.wa_ponto_atraso;
        const finalWaChecklistReprovado = wa_checklist_reprovado !== undefined ? wa_checklist_reprovado : user.wa_checklist_reprovado;
        const finalWaChecklistAtrasado = wa_checklist_atrasado !== undefined ? wa_checklist_atrasado : user.wa_checklist_atrasado;
        const finalWaPontoDiario = wa_ponto_diario !== undefined ? wa_ponto_diario : user.wa_ponto_diario;
        const finalWaChecklistAprovado = wa_checklist_aprovado !== undefined ? wa_checklist_aprovado : user.wa_checklist_aprovado;
        const finalWaOcorrencia = wa_ocorrencia !== undefined ? wa_ocorrencia : user.wa_ocorrencia;
        const finalWaDescarte = wa_descarte !== undefined ? wa_descarte : user.wa_descarte;
        // Promoção a 'master' nunca vem do corpo da requisição: só um master
        // concede esse papel. Sem esta trava, qualquer admin ou gestor se
        // promovia a master editando o próprio cadastro.
        let finalRole = role !== undefined ? role : user.role;
        if (finalRole === 'master' && authUser.role !== 'master') {
          return res.status(403).json({ error: 'Somente um usuário master pode conceder o papel de master.' });
        }
        // E ninguém rebaixa um master, exceto outro master.
        if (user.role === 'master' && finalRole !== 'master' && authUser.role !== 'master') {
          return res.status(403).json({ error: 'Somente um usuário master pode alterar o papel de outro master.' });
        }
        // 'admin' é o DONO da conta: só admin/master concede — a mesma regra
        // que o POST de criação já aplica. Sem isto, um gestor promovia a si
        // mesmo (ou a um comparsa) a admin e tomava a conta do dono.
        if (finalRole === 'admin' && user.role !== 'admin' && !['admin', 'master'].includes(authUser.role)) {
          return res.status(403).json({ error: 'Somente o administrador pode conceder o papel de administrador.' });
        }
        // Plano, status, validade e limites são o CONTRATO da conta: quem os
        // define é o master (ou o webhook de pagamento). Sem esta trava, o
        // próprio cliente prorrogava a validade e subia os limites editando
        // o cadastro pelo painel.
        if (authUser.role !== 'master') {
          // Recusa ANTES de gravar qualquer campo: a checagem mais abaixo ficava
          // depois do UPDATE e devolvia 403 com o resto do corpo já salvo.
          if (req.body.trialDays !== undefined || req.body.trialEndsAt !== undefined) {
            return res.status(403).json({ error: 'O período de teste só pode ser alterado pelo suporte FireCheck.' });
          }
          const contratuais = { plan, status, checklist_limit, ponto_limit };
          for (const [campo, valor] of Object.entries(contratuais)) {
            if (valor !== undefined && String(valor) !== String(user[campo] ?? '')) {
              return res.status(403).json({ error: `O campo ${campo} só pode ser alterado pelo suporte FireCheck.` });
            }
          }
          // O módulo de ponto do DONO também é contrato (Cakto, código ou boleto
          // do FireHub): sem esta trava, o próprio admin ligava o ponto pelo
          // cadastro sem pagar. Comparado como sim/não: nulo e falso são o mesmo.
          if (user.role === 'admin' && ponto_active !== undefined && Boolean(ponto_active) !== Boolean(user.ponto_active)) {
            return res.status(403).json({ error: 'O módulo de ponto só pode ser ligado pelo suporte FireCheck ou pelo pagamento.' });
          }
          // Data comparada como instante — o corpo manda texto e o banco
          // devolve Date; comparar como string acusaria mudança onde não há.
          if (expiration_date !== undefined && expiration_date !== null) {
            const antes = user.expiration_date ? new Date(user.expiration_date).getTime() : null;
            const depois = new Date(expiration_date).getTime();
            if (antes !== depois) {
              return res.status(403).json({ error: 'A validade da conta só pode ser alterada pelo suporte FireCheck.' });
            }
          }
        }
        
        const finalPermissions = permissions === undefined ? user.permissions
          : (role !== undefined ? role : user.role) === 'funcionario' ? JSON.stringify(permissoesDoFuncionario(permissions))
          : (typeof permissions === 'string' ? permissions : JSON.stringify(permissions));
        let finalPhoto = user.photo;
        if (req.body.photo && req.body.photo.startsWith('data:image')) {
            finalPhoto = await uploadImage(req.body.photo, 'users/' + finalStore);
        } else if (req.body.photo === null || req.body.photo === '') {
            finalPhoto = null;
        }


        // Trocou o turno: os dias antes da data de início continuam com o antigo.
        if (schedule_id !== undefined && String(finalScheduleId || '') !== String(user.schedule_id || '')) {
          await guardarEscalaAnterior(pool, user.id, user.store, diaDeInicioDaEscala(req.body.vale_a_partir_de));
        }

        if (finalStatus === 'active' && user.status !== 'active') {
          const resetChecklists = user.status === 'trial' ? ', checklists_used = 0, upgrade_alert_sent = FALSE' : '';
          await pool.query(`
            UPDATE users SET plan = $1, status = $2, ponto_active = $3, finance_active = $4, checklist_limit = $5, timezone = $6, contador_email = $7, fechamento_dia = $8,
            ponto_hora_entrada = $9, ponto_hora_saida = $10, ponto_tolerancia = $11, phone = $12, whatsapp_active = $13, whatsapp_phone = $14,
            wa_ponto_atraso = $15, wa_checklist_reprovado = $16, wa_checklist_atrasado = $17, wa_ponto_diario = $18, wa_checklist_aprovado = $19,
            name = $21, store = $22, store_name = $29, wa_ocorrencia = $30, wa_descarte = $31, ponto_limit = $23, role = $24, schedule_id = $25, photo = $27,
            expiration_date = COALESCE($28, NOW() + CASE WHEN $1 = 'anual' OR $1 = 'business' THEN INTERVAL '365 days' ELSE INTERVAL '30 days' END),
            quota_reset_date = COALESCE(quota_reset_date, NOW() + INTERVAL '30 days'),
            permissions = $26
            ${resetChecklists}
            WHERE id = $20
          `, [finalPlan, finalStatus, finalPonto || false, finalFinance || false, finalLimit, finalTz, finalContador, finalFechamento, finalHoraEntrada, finalHoraSaida, finalTolerancia, finalPhone, finalWhatsappActive, finalWhatsappPhone, finalWaPontoAtraso, finalWaChecklistReprovado, finalWaChecklistAtrasado, finalWaPontoDiario, finalWaChecklistAprovado, id, finalName, finalStore, finalPontoLimit, finalRole, finalScheduleId, finalPermissions, finalPhoto, expiration_date, finalStoreName, finalWaOcorrencia, finalWaDescarte]);
        } else {
          await pool.query('UPDATE users SET plan = $1, status = $2, ponto_active = $3, finance_active = $4, checklist_limit = $5, timezone = $6, contador_email = $7, fechamento_dia = $8, ponto_hora_entrada = $9, ponto_hora_saida = $10, ponto_tolerancia = $11, phone = $12, whatsapp_active = $13, whatsapp_phone = $14, wa_ponto_atraso = $15, wa_checklist_reprovado = $16, wa_checklist_atrasado = $17, wa_ponto_diario = $18, wa_checklist_aprovado = $19, name = $21, store = $22, store_name = $29, ponto_limit = $23, role = $24, schedule_id = $25, permissions = $26, photo = $27, expiration_date = COALESCE($28, expiration_date), wa_ocorrencia = $30, wa_descarte = $31 WHERE id = $20', [finalPlan, finalStatus, finalPonto || false, finalFinance || false, finalLimit, finalTz, finalContador, finalFechamento, finalHoraEntrada, finalHoraSaida, finalTolerancia, finalPhone, finalWhatsappActive, finalWhatsappPhone, finalWaPontoAtraso, finalWaChecklistReprovado, finalWaChecklistAtrasado, finalWaPontoDiario, finalWaChecklistAprovado, id, finalName, finalStore, finalPontoLimit, finalRole, finalScheduleId, finalPermissions, finalPhoto, expiration_date, finalStoreName, finalWaOcorrencia, finalWaDescarte]);
        }

        // ── Último dia trabalhado (escala 12x36) ─────────────────────────────
        // A tela enviava este campo e a coluna existe, mas ela não estava em
        // nenhuma das consultas de UPDATE acima: o valor era descartado em
        // silêncio e o app confirmava que havia salvo. A escala 12x36 ficava sem
        // referência para calcular os dias de folga.
        if (String(finalPhone ?? '') !== String(user.phone ?? '') || String(finalWhatsappPhone ?? '') !== String(user.whatsapp_phone ?? '')) {
          await pool.query('UPDATE users SET phone_changed_at = NOW() WHERE id = $1', [id]);
        }
        if (req.body.ponto_last_worked_day !== undefined) {
          await pool.query('UPDATE users SET ponto_last_worked_day = $1 WHERE id = $2', [
            req.body.ponto_last_worked_day || null,
            id,
          ]);
        }

        // ── Extensão do período de teste ─────────────────────────────────────
        // Atualização própria, fora das consultas gigantes acima, para manter a
        // mudança pequena e auditável. Aceita um número de dias a partir de agora
        // (trialDays) ou uma data final explícita (trialEndsAt); null limpa o
        // campo e devolve a conta à regra padrão de 7 dias desde a criação.
        if (req.body.trialDays !== undefined || req.body.trialEndsAt !== undefined) {
          // Só o suporte (master) estende teste. Com 'admin' na lista, o próprio
          // dono em teste mandava trialDays/trialEndsAt para a sua conta e nunca
          // pagava: o bloqueio dos campos contratuais acima não cobre trial_ends_at.
          if (authUser.role !== 'master') {
            return res.status(403).json({ error: 'O período de teste só pode ser alterado pelo suporte FireCheck.' });
          }
          if (req.body.trialDays !== undefined) {
            const dias = parseInt(req.body.trialDays, 10);
            if (Number.isNaN(dias) || dias < 0 || dias > 365) {
              return res.status(400).json({ error: 'Informe entre 0 e 365 dias de teste.' });
            }
            await pool.query(
              `UPDATE users SET trial_ends_at = NOW() + ($1 || ' days')::interval WHERE id = $2`,
              [String(dias), id]
            );
          } else {
            await pool.query('UPDATE users SET trial_ends_at = $1 WHERE id = $2', [req.body.trialEndsAt || null, id]);
          }
        }

        // ── Enviar mensagem de confirmação via WhatsApp quando ativar notificações ──
        const wasWhatsappOff = !user.whatsapp_active || !user.whatsapp_phone;
        const isWhatsappNowOn = finalWhatsappActive && finalWhatsappPhone;
        const phoneChanged = finalWhatsappPhone && finalWhatsappPhone !== user.whatsapp_phone;

        if (finalWhatsappActive && finalWhatsappPhone) {
          const evoUrl = process.env.EVOLUTION_API_URL;
          const evoKey = process.env.EVOLUTION_API_KEY;

          if (evoUrl && evoKey) {
            const cleanPhone = finalWhatsappPhone.replace(/\D/g, '');
            const fullPhone = numeroWhatsapp(cleanPhone).numero || cleanPhone;
            const storeName = (await nomeDaLoja(user.store)) || 'sua loja';
            const confirmMsg =
              `✅ *Notificações do FireCheck salvas com sucesso!*\n\n` +
              `Olá, ${user.name?.split(' ')[0] || 'tudo bem'}! 👋\n\n` +
              `A partir de agora, você receberá os alertas da loja *${storeName}* diretamente neste número pelo WhatsApp:\n\n` +
              `🔔 Atrasos de colaboradores no ponto\n` +
              `📋 Checklists com irregularidades\n` +
              `⏰ Checklists pendentes/atrasados\n` +
              `📊 Fechamento diário de ponto\n\n` +
              `💡 *Salve este contato* para não perder nenhuma notificação importante!\n\n` +
              `— Equipe FireCheck 🔥`;

            await enviarWhatsapp({
              telefone: fullPhone,
              texto: confirmMsg,
              contexto: 'Confirmacao de notificacoes',
              loja: user.store,
            });
          }
        }

        return res.status(200).json({ success: true });
      }
    } else if (url.includes('/api/schedules')) {
      const authUser = await autenticarComLojaAtual(req);
      if (!authUser) return res.status(401).json({ error: 'Token inválido' });

      const idMatch = url.match(/\/api\/schedules\/(\d+)/);
      const scheduleId = idMatch ? idMatch[1] : null;
      const store = authUser.store;

      if (method === 'GET') {
        const { rows } = await pool.query('SELECT * FROM work_schedules WHERE LOWER(store) = LOWER($1) ORDER BY name', [store]);
        for (let i = 0; i < rows.length; i++) {
          const { rows: wds } = await pool.query('SELECT * FROM schedule_weekdays WHERE schedule_id = $1 ORDER BY weekday', [rows[i].id]);
          rows[i].weekdays = wds;
        }
        // A data da última troca (dos últimos 30 dias, ou marcada para depois), para a
        // tela mostrar a que foi salva e não sempre a de hoje.
        await garantirHistoricoDeEscala(pool);
        const { rows: trocas } = await pool.query(
          `SELECT u.schedule_id, to_char(MAX(h.valido_ate), 'YYYY-MM-DD') AS desde FROM ponto_escala_historico h JOIN users u ON u.id = h.user_id
           WHERE LOWER(u.store) = LOWER($1) AND h.valido_ate >= $2 GROUP BY u.schedule_id`, [store, inicioDaJanelaDeTroca()]);
        for (const r of rows) r.troca_desde = trocas.find(x => String(x.schedule_id) === String(r.id))?.desde || null;
        return res.status(200).json(rows);
      }

      // Ler a escala todo funcionário lê (a tela de bater ponto mostra o horário
      // do dia). Criar, mudar e apagar é do gestor: as rotas não olhavam o papel
      // e qualquer funcionário logado alterava ou apagava as escalas da loja —
      // e com elas o cálculo de atraso, falta e banco de horas de todo mundo.
      if (['POST', 'PUT', 'DELETE'].includes(method) && !(await podeGerirPonto(authUser))) {
        return res.status(403).json({ error: 'Somente o administrador ou gestor pode alterar as escalas.' });
      }

      if (method === 'POST') {
        const { name, type, hora_entrada, hora_saida, intervalo_inicio, intervalo_fim, tolerancia, cycle_work_days, cycle_off_days, saturday_active, sunday_active, color, weekdays } = req.body;
        const { rows } = await pool.query(
          `INSERT INTO work_schedules (store, name, type, hora_entrada, hora_saida, intervalo_inicio, intervalo_fim, tolerancia, cycle_work_days, cycle_off_days, saturday_active, sunday_active, color)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
          [store, name, type || 'fixed', hora_entrada || '08:00', hora_saida || '18:00', intervalo_inicio, intervalo_fim, tolerancia || 15, cycle_work_days, cycle_off_days, saturday_active !== false, sunday_active === true, color || '#3B82F6']
        );
        const newSchedule = rows[0];
        
        if (weekdays && Array.isArray(weekdays)) {
          for (const wd of weekdays) {
            await pool.query(
              `INSERT INTO schedule_weekdays (schedule_id, weekday, is_workday, hora_entrada, hora_saida, intervalo_inicio, intervalo_fim)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [newSchedule.id, wd.weekday, wd.is_workday !== false, wd.hora_entrada, wd.hora_saida, wd.intervalo_inicio, wd.intervalo_fim]
            );
          }
        }
        const { rows: savedWds } = await pool.query('SELECT * FROM schedule_weekdays WHERE schedule_id = $1 ORDER BY weekday', [newSchedule.id]);
        newSchedule.weekdays = savedWds;
        return res.status(200).json(newSchedule);
      }

      if (method === 'PUT' && scheduleId) {
        const { name, type, hora_entrada, hora_saida, intervalo_inicio, intervalo_fim, tolerancia, cycle_work_days, cycle_off_days, saturday_active, sunday_active, color, weekdays } = req.body;
        const { rows: salvas } = await pool.query('SELECT * FROM work_schedules WHERE id = $1 AND LOWER(store) = LOWER($2)', [scheduleId, store]);
        const { rows: diasSalvos } = await pool.query('SELECT * FROM schedule_weekdays WHERE schedule_id = $1', [scheduleId]);
        const soAData = !!salvas[0] && mesmaEscala(salvas[0], diasSalvos, req.body);
        await guardarEscalaDeQuemUsa(pool, scheduleId, store, diaDeInicioDaEscala(req.body.vale_a_partir_de), soAData);
        const { rows } = await pool.query(
          `UPDATE work_schedules SET name = $1, type = $2, hora_entrada = $3, hora_saida = $4, intervalo_inicio = $5, intervalo_fim = $6, tolerancia = $7, cycle_work_days = $8, cycle_off_days = $9, saturday_active = $10, sunday_active = $11, color = $12
           WHERE id = $13 AND LOWER(store) = LOWER($14) RETURNING *`,
          [name, type, hora_entrada, hora_saida, intervalo_inicio, intervalo_fim, tolerancia, cycle_work_days, cycle_off_days, saturday_active, sunday_active, color, scheduleId, store]
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Escala não encontrada' });
        const updatedSchedule = rows[0];

        await pool.query('DELETE FROM schedule_weekdays WHERE schedule_id = $1', [scheduleId]);
        if (weekdays && Array.isArray(weekdays)) {
          for (const wd of weekdays) {
            await pool.query(
              `INSERT INTO schedule_weekdays (schedule_id, weekday, is_workday, hora_entrada, hora_saida, intervalo_inicio, intervalo_fim)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [updatedSchedule.id, wd.weekday, wd.is_workday !== false, wd.hora_entrada, wd.hora_saida, wd.intervalo_inicio, wd.intervalo_fim]
            );
          }
        }
        const { rows: savedWds } = await pool.query('SELECT * FROM schedule_weekdays WHERE schedule_id = $1 ORDER BY weekday', [updatedSchedule.id]);
        updatedSchedule.weekdays = savedWds;
        return res.status(200).json(updatedSchedule);
      }
      
      if (method === 'DELETE' && scheduleId) {
        // Primeiro a exclusão COM o filtro de loja; só se ela realmente
        // aconteceu é que se desvincula alguém. Na ordem antiga, um id de
        // outra loja zerava o schedule_id dos funcionários DELA (o UPDATE não
        // filtrava loja) e o DELETE depois não apagava nada — estrago alheio
        // com resposta de sucesso.
        await guardarEscalaDeQuemUsa(pool, scheduleId, store, diaDeInicioDaEscala());
        const r = await pool.query('DELETE FROM work_schedules WHERE id = $1 AND LOWER(store) = LOWER($2) RETURNING id', [scheduleId, store]);
        if (r.rowCount === 0) return res.status(404).json({ error: 'Escala não encontrada nesta loja.' });
        await pool.query('UPDATE users SET schedule_id = NULL WHERE schedule_id = $1 AND LOWER(TRIM(store)) = LOWER(TRIM($2))', [scheduleId, store]);
        return res.status(200).json({ success: true });
      }

    } else if (url.includes('/api/users')) {
      // ── Proteção JWT ──
      const authUser = await autenticarComLojaAtual(req);
      if (!authUser) return res.status(401).json({ error: 'Token inválido ou ausente. Faça login novamente.' });

      if (method === 'POST') {
        if (authUser.role !== 'admin' && authUser.role !== 'master' && authUser.role !== 'gestor') {
          return res.status(403).json({ error: 'Sem permissão para criar usuários.' });
        }
        const { name, email, password, role: roleBruto, store: storeBruta, plan, phone, permissions } = req.body;

        // Papel e loja não são aceitos como vieram. Sem estas travas, um gestor
        // criava um master, ou cadastrava alguém dentro da loja de outro cliente.
        const role = roleBruto === 'master' && authUser.role !== 'master' ? 'funcionario' : roleBruto;
        if (roleBruto === 'master' && authUser.role !== 'master') {
          return res.status(403).json({ error: 'Somente um usuário master pode criar outro master.' });
        }
        if (roleBruto === 'admin' && !['admin', 'master'].includes(authUser.role)) {
          return res.status(403).json({ error: 'Somente o proprietário ou o master pode criar outro administrador.' });
        }
        // Master pode escolher a loja; os demais criam sempre dentro da sua.
        const store = authUser.role === 'master' ? await lojaCanonica(storeBruta || authUser.store) : authUser.store;

        // Empresa nova com nome já ocupado: recusa em vez de adivinhar.
        //
        // A chave da loja é o que separa um cliente do outro. Se o suporte cadastra
        // um cliente novo com um nome que já existe, ele entra dentro da empresa
        // alheia e passa a ver os checklists dela — em silêncio. As duas intenções
        // possíveis ("é outra empresa com nome parecido" e "é mais um dono da mesma
        // empresa") são indistinguíveis daqui, então quem decide é quem está
        // cadastrando, e não este código.
        if (role === 'admin' && storeBruta) {
          const { rows: jaExiste } = await pool.query(
            "SELECT name, email FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master') LIMIT 1",
            [store]
          );
          if (jaExiste.length > 0) {
            return res.status(400).json({
              error: `Já existe uma empresa chamada "${store}" (de ${jaExiste[0].name} — ${jaExiste[0].email}). Use um nome diferente, ou cadastre esta pessoa como colaborador daquela empresa.`,
            });
          }
        }

        // Verificar email duplicado antes de inserir
        const { rows: existingEmail } = await pool.query('SELECT id, name, store FROM users WHERE LOWER(email) = LOWER($1)', [email]);
        if (existingEmail.length > 0) {
          return res.status(400).json({ error: `Este e-mail já está cadastrado no sistema (pertence a "${existingEmail[0].name}" da loja "${existingEmail[0].store}"). Use outro e-mail.` });
        }

        if (role === 'funcionario' || role === 'gestor') {
          const { rows: admins } = await pool.query("SELECT id, plan, status, ponto_limit, role FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master') LIMIT 1", [store]);
          if (admins.length > 0) {
            const admin = admins[0];
            const { rows: countRes } = await pool.query("SELECT COUNT(*) FROM users WHERE store = $1 AND (role = 'funcionario' OR role = 'gestor')", [store]);
            const currentCount = parseInt(countRes[0].count);
            const limit = tetoDeColaboradores(admin);

            const isUnlimited = limit >= 999999 || admin.status === 'trial' || admin.role === 'master';
            if (!isUnlimited && currentCount >= limit) {
              // A mensagem falava em "plano de Ponto eletrônico", mas este teto
              // vale para qualquer plano — quem assina Só Checklists também tem
              // um número de colaboradores, e lia um texto sobre um módulo que
              // não comprou.
              return res.status(400).json({ error: `Seu plano permite ${limit} colaboradores e você já cadastrou todos. Para cadastrar mais, mude para um plano com limite maior.` });
            }
          }
        }

        // Hash da senha do novo funcionário
        const hashedPassword = await bcrypt.hash(password, 12);
        
        // Herdar status do admin da loja (gestor/funcionário herda o status active do admin que pagou)
        let inheritedStatus = 'trial'; // default
        if (role === 'funcionario' || role === 'gestor') {
          const { rows: adminRows } = await pool.query(
            "SELECT status FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master') LIMIT 1",
            [store]
          );
          if (adminRows.length > 0 && (adminRows[0].status === 'active' || adminRows[0].status === 'trial')) {
            inheritedStatus = adminRows[0].status;
          }
        }
        
        // Funcionário: o que aparece na tela dele e o estoque (permissoesDoFuncionario).
        const permissionsJson = (role === 'gestor' && permissions) ? JSON.stringify(permissions)
          : (role === 'funcionario' && permissions) ? JSON.stringify(permissoesDoFuncionario(permissions))
          : null;
        // O colaborador entra na loja já existente: herda a chave e também o rótulo
        // dela. Sem o rótulo, ele veria a chave da conta no lugar do nome da empresa.
        const { rows: rotuloDaLoja } = await pool.query(
          'SELECT store_name FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND store_name IS NOT NULL LIMIT 1',
          [store]
        );
        const storeNameHerdado = rotuloDaLoja.length > 0 ? rotuloDaLoja[0].store_name : store;
        const { rows } = await pool.query('INSERT INTO users (name, email, password, role, store, store_name, plan, phone, status, permissions) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id, name, email, role, store, store_name, phone, status, permissions', [name, email, hashedPassword, role, store, storeNameHerdado, plan, phone || null, inheritedStatus, permissionsJson]);
        
        // NÃO propagar o novo colaborador para checklists restritos.
        // Um checklist com assigned_to preenchido é uma restrição explícita do lojista;
        // injetar o novo e-mail nela dissolveria a restrição a cada contratação.
        // Checklists destinados à equipe inteira têm assigned_to = NULL e já alcançam
        // qualquer colaborador futuro sem nenhuma escrita adicional.

        return res.status(200).json(rows[0]);
      }
      // GET users: admin vê só da sua loja, master vê tudo
      let store = authUser.role === 'master' ? searchParams.get('store') : authUser.store;
      if (authUser.role !== 'master') {
        const { rows: userRows } = await pool.query('SELECT store FROM users WHERE id = $1', [authUser.id]);
        if (userRows.length > 0) store = userRows[0].store;
      }
      const { rows } = await pool.query(`
        SELECT u.id, u.name, u.email, u.role, u.store, COALESCE(u.store_name, u.store) AS store_name, u.plan, u.phone, u.status, u.created_at, u.expiration_date, u.camera_expiration, u.ponto_active, u.finance_active, u.checklist_limit, u.checklists_used, u.quota_reset_date, u.timezone, u.contador_email, u.fechamento_dia, u.ponto_hora_entrada, u.ponto_hora_saida, u.ponto_tolerancia, u.whatsapp_active, u.whatsapp_phone, u.wa_ponto_atraso, u.wa_checklist_reprovado, u.wa_checklist_atrasado, u.wa_ponto_diario, u.wa_checklist_aprovado, u.wa_ocorrencia, u.wa_descarte, u.schedule_id, u.ponto_last_worked_day, u.permissions, u.photo, u.trial_ends_at, u.ponto_limit,
               u.cobranca_firehub, u.checklists_active, u.firehub_motivo,
               ws.name AS schedule_name, ws.color AS schedule_color,
               -- Quantas pessoas a loja tem cadastradas. É este número, e não o de
               -- checklists, que os planos limitam: a página de vendas anuncia
               -- "até 30 colaboradores" e checklists ilimitados.
               (SELECT COUNT(*) FROM users c
                 WHERE LOWER(TRIM(c.store)) = LOWER(TRIM(u.store))
                   AND c.role IN ('funcionario', 'gestor')) AS colaboradores
        FROM users u
        LEFT JOIN work_schedules ws ON u.schedule_id = ws.id
        ${store ? 'WHERE LOWER(u.store) = LOWER($1)' : ''}
        ORDER BY u.created_at DESC
      `, store ? [store] : []);
      // Funcionário não é gestão: recebe só o essencial para as telas dele
      // (nomes e fotos da equipe). A resposta completa carrega telefone do
      // dono, plano, validade e permissões — ficha que não é da conta dele.
      if (['funcionario', 'employee'].includes(authUser.role)) {
        // Do dono vão também `ponto_active` e o "em teste": é por eles que a
        // Tela de Execução mostra o "Bater ponto" e que /ponto deixa entrar
        // (EmployeeDashboard e PontoPage procuram o admin com o ponto ligado).
        // Sem os dois, de 04/09 a 11/10/2026 o funcionário de loja paga não
        // conseguia bater o ponto.
        return res.status(200).json(rows.map(u => ({
          id: u.id, name: u.name, role: u.role, photo: u.photo, store: u.store,
          // Da própria ficha, só o que aparece na tela dele e se o estoque está liberado.
          ...(String(u.id) === String(authUser.id) ? permissoesDoFuncionario(u.permissions) : {}),
          ...((u.role === 'admin' || u.role === 'master')
            ? {
                ponto_active: u.ponto_active === true, ...(u.status === 'trial' ? { status: 'trial' } : {}),
                // Conta paga pelo FireHub só com o ponto: a tela esconde os checklists.
                ...(u.cobranca_firehub === true && u.checklists_active === false ? { checklists_active: false } : {}),
              }
            : {}),
        })));
      }
      // O teto sai do plano, não da coluna: senão a tela mostraria "0/5" para
      // quem comprou até 30. A regra mora num lugar só, aqui.
      return res.status(200).json(rows.map(u => ({
        ...u,
        // O Modo Simulação abre a tela do funcionário com o token do dono e lê
        // daqui o que aparece para ele; sem isto, a simulação ignorava a ficha
        // (Pet Nature, 22/10/2026: "Entrada e saída" marcada e nada aparecia).
        ...(u.role === 'funcionario' ? permissoesDoFuncionario(u.permissions) : {}),
        colaboradores: Number(u.colaboradores || 0),
        colaboradores_limite: tetoDeColaboradores(u),
      })));
    }


    // Endpoints de tracking duplicados removidos daqui

    // ── Endpoint de Cota ─────────────────────────────────────────
    if (url.includes('/api/quota')) {
      // A cota é dado comercial da loja: plano contratado, quanto já usou, se
      // está bloqueada. Lendo a loja da query, qualquer um enumerava o cadastro
      // inteiro de clientes trocando um parâmetro.
      const authQuota = await autenticarComLojaAtual(req);
      if (!authQuota) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      const store = lojaPermitida(authQuota, searchParams.get('store'));
      if (!store) return res.status(403).json({ error: 'Você só pode consultar a cota da sua própria loja.' });
      const { rows: admins } = await pool.query(
        "SELECT id, checklist_limit, checklists_used, quota_reset_date, status, plan, ai_creations_used FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master') LIMIT 1",
        [store]
      );
      if (admins.length === 0) return res.status(404).json({ error: 'Loja não encontrada' });
      const admin = admins[0];
      // Check e reset automático
      const wasReset = await checkAndResetQuota(pool, admin.id, admin.quota_reset_date);
      const used = wasReset ? 0 : (admin.checklists_used || 0);
      const limit = limiteDeChecklists(admin);
      const remaining = Math.max(0, limit - used);
      const resetDate = wasReset ? new Date(new Date().setDate(new Date().getDate() + 30)).toISOString().split('T')[0] : (admin.quota_reset_date ? new Date(admin.quota_reset_date).toISOString().split('T')[0] : null);
      
      const aiLimit = getAiCreationLimit(admin.plan);
      const aiUsed = wasReset ? 0 : (admin.ai_creations_used || 0);

      return res.status(200).json({
        limit: limit >= 999999 ? 'ilimitado' : limit,
        used,
        remaining: limit >= 999999 ? 'ilimitado' : remaining,
        resetDate,
        percentUsed: limit >= 999999 ? 0 : Math.round((used / limit) * 100),
        plan: admin.plan,
        isUnlimited: limit >= 999999 || admin.status === 'trial',
        aiLimit: aiLimit >= 999999 ? 'ilimitado' : aiLimit,
        aiUsed,
        aiRemaining: aiLimit >= 999999 ? 'ilimitado' : Math.max(0, aiLimit - aiUsed)
      });
    }

    if (url.includes('/api/finalize')) {
      if (method === 'POST') {
        // Sem token, qualquer um na internet gravava submissões em qualquer loja e
        // em nome de qualquer funcionário. O app já envia Authorization aqui,
        // inclusive na sincronização da fila offline.
        const autorFinalize = await autenticarComLojaAtual(req);
        if (!autorFinalize) return res.status(401).json({ error: 'Token inválido ou ausente. Faça login novamente.' });

        const { employeeName, tasks, feedbackInfo, selfie, checklistId, vehicleId, signature, startedAt } = req.body;
        // A loja sai do token. Antes vinha do corpo, então dava para lançar
        // submissão dentro da loja de outro cliente.
        const store = autorFinalize.role === 'master' ? await lojaCanonica(req.body.store || autorFinalize.store) : autorFinalize.store;
        if (autorFinalize.role !== 'master' && await checklistDesligadoNaLoja(store)) {
          return res.status(403).json({ checklistDesligado: true, error: MENSAGEM_CHECKLIST_DESLIGADO });
        }

        // Envio sem nenhuma tarefa (checklist inteiro atribuído a outra pessoa,
        // aberto como "0 de 0") virava uma auditoria em branco no painel.
        if (!Array.isArray(tasks) || tasks.length === 0) {
          return res.status(400).json({ message: 'Este checklist não tem nenhuma tarefa para você. Peça ao gestor para revisar as atribuições.' });
        }

        // checklistId e vehicleId vêm do corpo: um id de OUTRA loja marcava o veículo
        // alheio como inspecionado (a lista calcula "feito hoje" pelo vehicle_id) e
        // fazia o WhatsApp mostrar o título do checklist de outro cliente. Id que
        // não existe mais (apagado depois de entrar na fila offline) segue aceito.
        if (autorFinalize.role !== 'master') {
          for (const [tabela, id] of [['checklists', checklistId], ['vehicles', vehicleId]]) {
            if (!Number.isInteger(parseInt(id))) continue;
            const { rows: dono } = await pool.query(`SELECT store FROM ${tabela} WHERE id = $1`, [parseInt(id)]);
            if (dono.length > 0 && !mesmaLoja(dono[0].store, store)) {
              return res.status(403).json({ message: 'Este checklist ou veículo não pertence à sua loja.', error: 'Este checklist ou veículo não pertence à sua loja.' });
            }
          }
        }

        // ── VERIFICAÇÃO DE COTA ──────────────────────────────────
        const { rows: storeAdmins } = await pool.query(
          "SELECT id, checklist_limit, checklists_used, quota_reset_date, status, plan, role, fcm_token FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master') LIMIT 1",
          [store]
        );
        if (storeAdmins.length > 0) {
          const admin = storeAdmins[0];
          // Reset automático se necessário
          await checkAndResetQuota(pool, admin.id, admin.quota_reset_date);
          // Re-fetch após possível reset
          const { rows: freshAdmin } = await pool.query('SELECT checklists_used, checklist_limit, plan, status FROM users WHERE id = $1', [admin.id]);
          const fa = freshAdmin[0];
          const limit = limiteDeChecklists(fa);
          const used = fa.checklists_used || 0;
          // Trial é ilimitado, master é ilimitado
          const isUnlimited = limit >= 999999 || fa.status === 'trial' || admin.role === 'master';
          if (!isUnlimited && used >= limit) {
            return res.status(403).json({
              status: 'error',
              quota_exceeded: true,
              error: `Sua empresa atingiu o limite de ${limit} checklists deste mês. Faça upgrade do plano para continuar.`,
              used,
              limit
            });
          }
        }
        // ─────────────────────────────────────────────────────────

        // --- INTEGRAÇÃO FIREBASE STORAGE ---
        // Faz o upload das fotos das tasks (suportando múltiplas fotos no array task.photos)
        const updatedTasks = await Promise.all(tasks.map(async (task) => {
          if (task.photos && Array.isArray(task.photos)) {
            const uploadedPhotos = await Promise.all(task.photos.map(async (p) => {
              if (p && p.startsWith('data:image')) {
                return await uploadImage(p, `tasks/${store}`);
              }
              return p;
            }));
            return { ...task, photos: uploadedPhotos };
          }
          if (task.photo && task.photo.startsWith('data:image')) {
            const firebaseUrl = await uploadImage(task.photo, `tasks/${store}`);
            return { ...task, photo: firebaseUrl };
          }
          return task;
        }));

        // Faz o upload da selfie
        let finalSelfie = selfie;
        if (selfie && selfie.startsWith('data:image')) {
          finalSelfie = await uploadImage(selfie, `selfies/${store}`);
        }

        // Faz o upload da assinatura digital
        let finalSignature = signature;
        if (signature && signature.startsWith('data:image')) {
          finalSignature = await uploadImage(signature, `signatures/${store}`);
        }
        // ------------------------------------

        // O guarda de duplicata usa o dia de SÃO PAULO: com o corte em UTC,
        // o fechamento de ontem à noite bloqueava o de hoje até as 21h com
        // "já foi realizado hoje" — a loja ficava sem conseguir fechar o dia.
        //
        // E a chave é o PAR checklist+veículo (IS NOT DISTINCT FROM trata os
        // nulos): comparando só checklist_id, a vistoria da rota do veículo
        // (checklist_id nulo) nunca era barrada — a mesma vistoria entrava
        // várias vezes — e um checklist de categoria veículo compartilhado
        // fazia o inverso: inspecionar UM veículo bloqueava todos os outros.
        if (checklistId || vehicleId) {
          const checkDupe = await pool.query(
            'SELECT employee_name FROM checklist_submissions WHERE checklist_id IS NOT DISTINCT FROM $1 AND vehicle_id IS NOT DISTINCT FROM $4 AND store = $2 AND created_at >= $3',
            [checklistId || null, store, inicioDoDiaSPemUTC(), vehicleId || null]
          );
          if (checkDupe.rows.length > 0) return res.status(400).json({ message: `Este checklist já foi realizado hoje por ${checkDupe.rows[0].employee_name}.` });
        }

        const { rows } = await pool.query(
          'INSERT INTO checklist_submissions (employee_name, store, tasks, feedback_info, selfie, checklist_id, vehicle_id, signature) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id',
          [
            employeeName,
            store,
            JSON.stringify(updatedTasks),
            JSON.stringify(feedbackInfo || {}),
            finalSelfie || null,
            checklistId ? parseInt(checklistId) : null,
            vehicleId ? parseInt(vehicleId) : null,
            finalSignature || null
          ]
        );

        // ── Envio feito com ciência da reprovação ───────────────────────────
        // O funcionário leu o motivo na tela, pôde refazer e confirmou mesmo
        // assim. Marca em coluna própria e avisa quem manda na loja.
        //
        // A marca é derivada do próprio feedback recebido, e não de um campo
        // solto que o aplicativo mande à parte: quem descreve o que aconteceu é
        // o veredito de cada tarefa, e ele já vem aqui.
        try {
          const fb = feedbackInfo && typeof feedbackInfo === 'object' ? feedbackInfo : {};
          const conscientes = Object.entries(fb)
            .filter(([chave, v]) => !String(chave).startsWith('_') && v && v.enviado_ciente === true)
            .map(([chave, v]) => {
              const tarefa = (Array.isArray(tasks) ? tasks : []).find(t => String(t.id) === String(chave));
              return {
                taskId: chave,
                texto: (tarefa?.text || 'Tarefa').slice(0, 80),
                motivo: String(v.message || v.mensagem || 'sem detalhe').slice(0, 120),
                justificativa: v.justificativa ? String(v.justificativa).slice(0, 200) : '',
              };
            });

          if (conscientes.length > 0) {
            await pool.query('UPDATE checklist_submissions SET enviado_ciente = TRUE WHERE id = $1', [rows[0].id]);
            // Sem await: o checklist já está gravado, e um WhatsApp lento não
            // pode segurar a tela de quem está terminando o turno.
            avisarEnvioConsciente(store, employeeName, conscientes)
              .catch(e => console.error('[Envio consciente] falhou:', e.message));
          }
        } catch (cienciaErr) {
          console.error('[Envio consciente] Falha ao registrar:', cienciaErr.message);
        }

        // (A limpeza automática de 90 dias NÃO roda mais aqui: era um DELETE global,
        // de todas as lojas, a cada checklist enviado, no caminho da resposta ao
        // funcionário. Agora é feita uma vez por dia pelo cron do resumo do ponto.)

        // ── INCREMENTAR COTA ──────────────────────────────────
        if (storeAdmins && storeAdmins.length > 0) {
          const adminId = storeAdmins[0].id;
          await pool.query('UPDATE users SET checklists_used = COALESCE(checklists_used, 0) + 1 WHERE id = $1', [adminId]);

          const { rows: freshAdminDetails } = await pool.query('SELECT name, email, store, plan, status, checklist_limit, checklists_used, upgrade_alert_sent, phone, whatsapp_phone FROM users WHERE id = $1', [adminId]);
          if (freshAdminDetails.length > 0) {
            const admin = freshAdminDetails[0];
            const limit = limiteDeChecklists(admin);
            const used = admin.checklists_used || 0;
            const threshold = limit * 0.9;

            if (used >= threshold && !admin.upgrade_alert_sent && admin.status === 'active') {
              let nextPlan = '';
              let upgradeLink = '';
              let cleanPlan = (admin.plan || '').toLowerCase();

              nextPlan = 'Combo Completo (Checklist Ilimitado + Ponto IA)';
              upgradeLink = 'https://pay.cakto.com.br/pavdwiz_869704';

              if (nextPlan && upgradeLink) {
                await pool.query('UPDATE users SET upgrade_alert_sent = TRUE WHERE id = $1', [adminId]);

                const clientPhone = admin.whatsapp_phone || admin.phone;
                if (clientPhone) {
                  const cleanPhone = clientPhone.replace(/\D/g, '');
                  const fullPhone = numeroWhatsapp(cleanPhone).numero || cleanPhone;

                  const upgradeMsg = 
                    `⚠️ *ALERTA DE USO DE CRÉDITOS* ⚠️\n\n` +
                    `Olá, *${admin.name?.split(' ')[0]}*!\n\n` +
                    `Sua equipe utilizou *${used} de ${limit}* checklists disponíveis no seu plano atual (*${(used / limit * 100).toFixed(0)}%* de uso).\n\n` +
                    `Para garantir a continuidade das suas auditorias diárias, recomendamos fazer o upgrade para o plano *${nextPlan}* agora mesmo:\n` +
                    `👉 Link de Upgrade: ${upgradeLink}?email=${encodeURIComponent(admin.email || '')}\n\n` +
                    `*não deixe sua equipe sem creditos faça o upgrade antes que acabe* 🚀`;

                  const evoUrl = process.env.EVOLUTION_API_URL;
                  const evoKey = process.env.EVOLUTION_API_KEY;

                  if (evoUrl && evoKey) {
                    enviarWhatsapp({
                      telefone: fullPhone,
                      texto: upgradeMsg,
                      contexto: 'WhatsApp Upgrade Alert',
                    });
                  }
                }
              }
            }
          }
        }

        // ── PUSH NOTIFICATION ─────────────────────────────────
        try {
          const feedbackParsed = typeof feedbackInfo === 'string' ? JSON.parse(feedbackInfo) : (feedbackInfo || {});
          const hasWarnings = Object.values(feedbackParsed).some(f => f.status === 'warning' || f.status === 'error');
          if (hasWarnings && storeAdmins && storeAdmins.length > 0) {
            const adminToken = storeAdmins[0].fcm_token;
            if (adminToken) {
              await admin.messaging().send({
                token: adminToken,
                notification: {
                  title: '⚠️ Alerta na Operação',
                  body: `Irregularidade detectada na ${store} por ${employeeName}. Verifique o painel.`
                },
                data: { url: '/admin' },
                apns: { payload: { aps: { sound: 'default', badge: 1 } } }
              });
            }
          }
        } catch (pushErr) { console.error('Erro push notification:', pushErr); }
        // ─────────────────────────────────────────────────────────

        // ── NOTIFICAÇÃO VIA WHATSAPP (DONO E FUNCIONÁRIO) ───────
        // Os envios saem juntos e a resposta espera no máximo 12 s por todos: um
        // gateway lento (ou a fila de destinatários, um a um) segurava a tela do
        // funcionário depois de o checklist já estar gravado, e o app reenviava.
        const enviosDoFinalize = [];
        try {
          const evoUrl = process.env.EVOLUTION_API_URL;
          const evoKey = process.env.EVOLUTION_API_KEY;

          // Buscar título do checklist
          let checklistTitle = 'Checklist';
          if (checklistId) {
            const { rows: clRows } = await pool.query('SELECT title FROM checklists WHERE id = $1', [checklistId]);
            if (clRows.length > 0) checklistTitle = clRows[0].title;
          }

          // Formatar data e horários
          const now = new Date();
          const dataHoje = now.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
          const horaFim = now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
          let horaInicio = '—';
          if (startedAt) {
            const startDate = new Date(startedAt);
            horaInicio = startDate.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
          }

          if (evoUrl && evoKey) {
            // Verificar discrepâncias de estoque/quantidade em updatedTasks
            const stockDiscrepancies = [];
            const tasksList = Array.isArray(updatedTasks) ? updatedTasks : (typeof updatedTasks === 'string' ? JSON.parse(updatedTasks) : []);
            tasksList.forEach(t => {
              if (t && t.done !== null && t.done !== undefined && t.done !== '') {
                const val = parseFloat(t.done);
                if (!isNaN(val)) {
                  const hasMin = (t.minStock !== undefined && t.minStock !== '' && t.minStock !== null) || (t.minQuantity !== undefined && t.minQuantity !== '' && t.minQuantity !== null);
                  const minVal = parseFloat(t.minStock !== undefined && t.minStock !== '' && t.minStock !== null ? t.minStock : (t.minQuantity || 0));
                  const hasMax = t.maxQuantity !== undefined && t.maxQuantity !== '' && t.maxQuantity !== null;
                  const maxVal = parseFloat(t.maxQuantity || 0);

                  if (hasMin && val < minVal) {
                    const diff = (minVal - val).toFixed(1);
                    stockDiscrepancies.push(`🔻 *${t.text || 'Item'}*: Apurado *${val} ${t.unit || 'un'}* (Mínimo: ${minVal} ${t.unit || 'un'} — Faltam *${diff} ${t.unit || 'un'}*)`);
                  } else if (hasMax && val > maxVal) {
                    const excess = (val - maxVal).toFixed(1);
                    stockDiscrepancies.push(`🔺 *${t.text || 'Item'}*: Apurado *${val} ${t.unit || 'un'}* (Máximo: ${maxVal} ${t.unit || 'un'} — Excesso: *${excess} ${t.unit || 'un'}*)`);
                  }
                }
              }
            });

            const feedbackParsed = typeof feedbackInfo === 'string' ? JSON.parse(feedbackInfo) : (feedbackInfo || {});
            const hasAiWarnings = Object.values(feedbackParsed).some(f => f.status === 'warning' || f.status === 'error');
            const hasWarnings = hasAiWarnings || stockDiscrepancies.length > 0;

             // 1. Notificação para os Donos e Gestores (Admin/Master/Gestor)
             const { rows: soAdmins } = await pool.query(
               "SELECT phone, role, whatsapp_active, whatsapp_phone, wa_checklist_reprovado, wa_checklist_aprovado, name FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master' OR role = 'gestor')",
               [store]
             );
             const adminDetails = await comNumerosExtras(store, soAdmins);
             for (const adm of adminDetails) {
               const isWhatsappActive = adm.whatsapp_active !== false;
               const targetPhone = adm.whatsapp_phone || adm.phone;

               if (isWhatsappActive && targetPhone) {
                 const cleanPhone = targetPhone.replace(/\D/g, '');
                 const fullPhone = numeroWhatsapp(cleanPhone).numero || cleanPhone;

                 // Notificação de checklist APROVADO (sem irregularidades e sem discrepância de estoque)
                 if (!hasWarnings && adm.wa_checklist_aprovado !== false) {
                   const successMsg = `✅ *FireCheck - Checklist Concluído com Sucesso*\n\n` +
                     `📋 *${checklistTitle}*\n` +
                     `👤 Colaborador: *${employeeName}*\n` +
                     `🏪 Loja: *${await nomeDaLoja(store)}*\n` +
                     `📅 Data: *${dataHoje}*\n` +
                     `🕐 Início: *${horaInicio}* → Fim: *${horaFim}*\n\n` +
                     `Status: *✅ Tudo em Conformidade*\n` +
                     `Nenhuma irregularidade ou falta de estoque encontrada. Operação segura! 🚀`;

                   enviosDoFinalize.push(enviarWhatsapp({
                     telefone: fullPhone,
                     texto: successMsg,
                     contexto: 'WhatsApp Admin Aprovado',
                     loja: store,
                   }));
                 }

                 // Notificação de checklist REPROVADO ou com Alerta de Estoque
                 if (hasWarnings && adm.wa_checklist_reprovado !== false) {
                   let stockDetailsMsg = '';
                   if (stockDiscrepancies.length > 0) {
                     stockDetailsMsg = `\n\n🚨 *ALERTAS DE ESTOQUE / QUANTIDADE:*\n` + stockDiscrepancies.join('\n');
                   }

                   const textMsg = `⚠️ *FireCheck - Alerta de Checklist & Estoque*\n\n` +
                     `📋 *${checklistTitle}*\n` +
                     `👤 Colaborador: *${employeeName}*\n` +
                     `🏪 Loja: *${await nomeDaLoja(store)}*\n` +
                     `📅 Data: *${dataHoje}*\n` +
                     `🕐 Início: *${horaInicio}* → Fim: *${horaFim}*\n\n` +
                     `Status: *⚠️ Irregularidade / Estoque Fora do Limite*` +
                     stockDetailsMsg + `\n\n` +
                     `Acesse o painel em firecheckapp.com.br/login para ver o relatório completo. 🔥`;

                   enviosDoFinalize.push(enviarWhatsapp({
                     telefone: fullPhone,
                     texto: textMsg,
                     contexto: 'WhatsApp Admin',
                     loja: store,
                   }));
                 }
               }
             }

            // 2. Notificação para o Colaborador que finalizou (Funcionário/Gestor/Dono)
            const { rows: employeeDetails } = await pool.query(
              "SELECT phone, whatsapp_active, whatsapp_phone FROM users WHERE store = $1 AND name = $2 LIMIT 1",
              [store, employeeName]
            );
            if (employeeDetails.length > 0) {
              const emp = employeeDetails[0];
              const isWhatsappActive = emp.whatsapp_active !== false;
              const targetPhone = emp.whatsapp_phone || emp.phone;

              if (isWhatsappActive && targetPhone) {
                const cleanPhone = targetPhone.replace(/\D/g, '');
                const fullPhone = numeroWhatsapp(cleanPhone).numero || cleanPhone;

                const textMsg = `✅ *FireCheck - Checklist Enviado*\n\n` +
                  `📋 *${checklistTitle}*\n` +
                  `Olá, *${employeeName}*! Seu checklist da loja *${await nomeDaLoja(store)}* foi finalizado com sucesso.\n` +
                  `📅 Data: *${dataHoje}*\n` +
                  `🕐 Início: *${horaInicio}* → Fim: *${horaFim}*\n\n` +
                  `Obrigado por manter nossa operação segura! 🚀`;

                enviosDoFinalize.push(enviarWhatsapp({
                  telefone: fullPhone,
                  texto: textMsg,
                  contexto: 'WhatsApp Funcionario',
                  loja: store,
                }));
              }
            }
          }
        } catch (waErr) {
          console.error('Erro geral ao processar notificações do WhatsApp:', waErr);
        }
        if (enviosDoFinalize.length > 0) await comTeto(Promise.allSettled(enviosDoFinalize), 12000, 'WhatsApp do finalize');
        // ─────────────────────────────────────────────────────────

        return res.status(200).json({ success: true, id: rows[0].id });
      }
    }

    // ── Cron de Checklists Atrasados ─────────────────────────────────
    // ── Cron de Ponto - Notificação de Ausência/Falta ─────────────────────────────────
    if (url.includes('/api/cron/ponto-ausencia')) {
      if (!autorizarChamadaInterna(req, res)) return;
      try {
        const evoUrl = process.env.EVOLUTION_API_URL;
        const evoKey = process.env.EVOLUTION_API_KEY;

        if (!evoUrl || !evoKey) {
          return res.status(500).json({ error: 'Evolution API não configurada.' });
        }

        // Buscar todas as lojas que têm ponto ativo
        const { rows: adminsWithPonto } = await pool.query(
          "SELECT DISTINCT store, ponto_hora_entrada, ponto_hora_saida, ponto_tolerancia, timezone, wa_ponto_ausencia, status, created_at, expiration_date, trial_ends_at FROM users WHERE (role = 'admin' OR role = 'master') AND (ponto_active = TRUE OR status = 'trial')"
        );

        let alertasEnviados = 0;
        const enviosAusencia = [];

        // 'lojaPonto', nunca 'admin': o nome antigo sombreava o módulo
        // firebase-admin e o push de ausência lá embaixo chamava
        // admin.messaging() numa linha de banco — nenhum push saía.
        for (const lojaPonto of adminsWithPonto) {
          // Uma loja com dado ruim (fuso, escala, telefone) não pode derrubar o
          // aviso das lojas seguintes: o erro fica no log e o laço segue.
          try {
          const storeName = lojaPonto.store;
          if (!storeName) continue;

          const isAusenciaActive = lojaPonto.wa_ponto_ausencia !== false;
          if (!isAusenciaActive) continue;

          // Teste vencido, plano expirado, pendente ou bloqueada: nem push,
          // nem WhatsApp. Ver contaEmDia.
          if (!contaEmDia(lojaPonto)) continue;

          const tz = fusoDaLoja(lojaPonto.timezone);
          const agora = new Date();
          const horaAtual = agora.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: tz });
          const [hAtual, mAtual] = horaAtual.split(':').map(Number);
          const atualMinutos = hAtual * 60 + mAtual;

          const horaEntrada = lojaPonto.ponto_hora_entrada || '08:00';
          const tolerancia = lojaPonto.ponto_tolerancia || 15;
          const [hEntrada, mEntrada] = horaEntrada.split(':').map(Number);
          const limiteMinutos = hEntrada * 60 + mEntrada + tolerancia + 30; // 30 min extra de margem

          // Só verificar se já passou do horário limite
          if (atualMinutos < limiteMinutos) continue;

          // Ponto que ninguém usa não gera cobrança: sem NENHUMA batida nos
          // últimos 7 dias, a loja não está usando o módulo — avisar "fulano
          // não bateu ponto" todo dia só ensina o gestor a bloquear o número.
          const { rows: usoRecente } = await pool.query(
            "SELECT 1 FROM ponto_records WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND timestamp >= (NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '7 days' LIMIT 1",
            [storeName]
          );
          if (usoRecente.length === 0) continue;

          // Buscar todos os funcionários da loja
          const today = agora.toLocaleDateString('en-CA', { timeZone: tz });
          const { rows: employees } = await pool.query(
            "SELECT id, name, ponto_hora_entrada, ponto_tolerancia FROM users WHERE store = $1 AND (role = 'funcionario' OR role = 'gestor')",
            [storeName]
          );

          // Buscar quem JÁ bateu entrada hoje
          const { rows: pontoHoje } = await pool.query(
            "SELECT DISTINCT user_id FROM ponto_records WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND type = 'entrada' AND timestamp::date = $2 AND desconsiderada IS NOT TRUE",
            [storeName, today]
          );
          const quemBateu = new Set(pontoHoje.map(r => r.user_id));

          // Feriado da loja ou atestado/abono lançado para hoje: não é ausência.
          // Sem isto, quem estava de atestado gerava "não bateu ponto" o dia todo.
          let abonadosHoje = new Set();
          try {
            await garantirAbonosDePonto();
            const { rows: abonosHoje } = await pool.query(
              'SELECT user_id FROM ponto_abonos WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND data <= $2 AND COALESCE(data_fim, data) >= $2',
              [storeName, today]
            );
            if (abonosHoje.some(a => a.user_id === null)) continue; // feriado
            abonadosHoje = new Set(abonosHoje.map(a => a.user_id));
          } catch (e) { console.error('[Ausência] abonos:', e.message); }

          // Filtrar quem faltou
          const ausentes = [];
          for (const emp of employees) {
            if (quemBateu.has(emp.id)) continue;
            if (abonadosHoje.has(emp.id)) continue;
            
            const configData = await getEmployeeScheduleForDay(pool, emp.id, agora);
            if (!configData.isWorkday) continue;

            const empEntrada = configData.horaEntrada || '08:00';
            const empTolerancia = configData.tolerancia || 15;
            const [hEmp, mEmp] = empEntrada.split(':').map(Number);
            const limiteEmp = hEmp * 60 + mEmp + empTolerancia + 30;
            if (atualMinutos >= limiteEmp) {
               ausentes.push(emp);
            }
          }

          if (ausentes.length === 0) continue;

          // O mesmo conjunto de ausentes no mesmo dia avisa UMA vez; quem faltar
          // depois (a segunda rodada do dia) gera outro aviso.
          if (!(await reservarAviso(storeName, today, 'ponto_ausencia:' + ausentes.map(a => a.id).sort((x, y) => x - y).join(',')))) continue;

          // Buscar gestores/admins da loja para notificar
          const { rows: soRecipients } = await pool.query(
            "SELECT fcm_token, name, role, whatsapp_active, whatsapp_phone, phone FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master' OR role = 'gestor')",
            [storeName]
          );
          const recipients = await comNumerosExtras(storeName, soRecipients);

          const listaAusentes = ausentes.map(a => `  • ${a.name}`).join('\n');
          const textMsg = `🚨 *FireCheck - Alerta de Ausência/Falta*\n\n` +
            `Na loja *${await nomeDaLoja(storeName)}*, os seguintes colaboradores *não registraram entrada* até agora (${horaAtual}):\n\n` +
            `${listaAusentes}\n\n` +
            `Horário esperado: *${horaEntrada}* (tolerância: ${tolerancia}min)\n` +
            `Verifique com a equipe! ⚠️`;

          for (const recipient of recipients) {
            // Push notification
            if (recipient.fcm_token) {
              try {
                await admin.messaging().send({
                  token: recipient.fcm_token,
                  notification: {
                    title: '🚨 Alerta de Ausência',
                    body: `${ausentes.length} colaborador(es) não bateram ponto em ${storeName}`
                  },
                  data: { url: '/admin' },
                  apns: { payload: { aps: { sound: 'default', badge: 1 } } }
                }).catch(e => console.error('[Push Ausencia] Erro:', e.message));
              } catch (pushErr) {
                console.error('[Push Ausencia] Erro:', pushErr.message);
              }
            }

            // WhatsApp
            const isWhatsappActive = recipient.whatsapp_active !== false;
            const targetPhone = recipient.whatsapp_phone || recipient.phone;
            if (isWhatsappActive && targetPhone) {
              const cleanPhone = targetPhone.replace(/\D/g, '');
              const fullPhone = numeroWhatsapp(cleanPhone).numero || cleanPhone;
              // Guardar a promessa: sem esperar, a Vercel congela a instância
              // quando a resposta sai e a mensagem não chega (mesma falha que o
              // aviso de checklist atrasado já teve).
              enviosAusencia.push(enviarWhatsapp({
                telefone: fullPhone,
                texto: textMsg,
                contexto: 'WhatsApp Ausencia',
                loja: storeName,
              }));
            }
            alertasEnviados++;
          }
          } catch (erroDaLoja) {
            console.error(`[Ausência] falha na loja "${lojaPonto.store}", seguindo para a próxima:`, erroDaLoja.message);
          }
        }

        if (enviosAusencia.length) await comTeto(Promise.allSettled(enviosAusencia), 25000, 'WhatsApp Ausencia');
        return res.status(200).json({ success: true, alertasEnviados });
      } catch (cronErr) {
        console.error('Erro no cron de ausência de ponto:', cronErr);
        return res.status(500).json({ error: cronErr.message });
      }
    }

    // ── Cron do resumo diário do ponto no WhatsApp ──
    // Roda de manhã (vercel.json) com o dia anterior. Ver textoDoResumoDoPonto.
    if (url.includes('/api/cron/ponto-diario')) {
      if (!autorizarChamadaInterna(req, res)) return;
      try {
        await garantirResumosDoPonto();
        // Limpeza de 90 dias das submissões de checklist, UMA vez por dia. Ficava no
        // /api/finalize (um DELETE global a cada checklist enviado); aqui roda no
        // cron diário e só na primeira chamada do dia.
        try {
          const hojeDaLimpeza = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
          if (await reservarAviso('_sistema', hojeDaLimpeza, 'limpeza_submissoes_90_dias')) {
            const noventaDiasAtras = new Date();
            noventaDiasAtras.setDate(noventaDiasAtras.getDate() - 90);
            const { rowCount } = await pool.query('DELETE FROM checklist_submissions WHERE created_at < $1', [noventaDiasAtras]);
            if (rowCount) console.log(`[Limpeza] ${rowCount} submissões com mais de 90 dias removidas.`);
          }
        } catch (erroDaLimpeza) { console.error('[Limpeza] falhou:', erroDaLimpeza.message); }
        const { rows: lojas } = await pool.query(
          `SELECT DISTINCT ON (LOWER(TRIM(store))) store, timezone, status, created_at, expiration_date, trial_ends_at
             FROM users
            WHERE role IN ('admin', 'master') AND store IS NOT NULL AND (ponto_active = TRUE OR status = 'trial')
            ORDER BY LOWER(TRIM(store)), (role = 'admin') DESC, id`
        );
        const envios = [];
        let resumos = 0;
        for (const loja of lojas) {
          // Falha numa loja não derruba o resumo das outras.
          try {
          if (!contaEmDia(loja)) continue;
          const tz = fusoDaLoja(loja.timezone);
          const ontem = somarDias(new Date().toLocaleDateString('en-CA', { timeZone: tz }), -1);

          // Quem recebe: dono e gestores com a chave ligada, mais os números extras.
          const { rows: pessoas } = await pool.query(
            "SELECT role, phone, whatsapp_active, whatsapp_phone, wa_ponto_diario FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role IN ('admin', 'master', 'gestor')",
            [loja.store]
          );
          const destinos = (await comNumerosExtras(loja.store, pessoas))
            .filter(p => p.wa_ponto_diario !== false && p.whatsapp_active !== false && (p.whatsapp_phone || p.phone));
          if (!destinos.length) continue;

          const { funcionarios } = await calcularBancoDeHoras(pool, loja.store, { inicio: ontem, fim: ontem, tz });
          const texto = textoDoResumoDoPonto(await nomeDaLoja(loja.store), ontem, funcionarios);
          if (!texto) continue;

          // Uma vez por loja e dia, mesmo que a Vercel chame o cron duas vezes.
          const { rowCount } = await pool.query(
            'INSERT INTO ponto_resumos_enviados (store_chave, dia) VALUES (LOWER(TRIM($1)), $2) ON CONFLICT DO NOTHING',
            [loja.store, ontem]
          );
          if (!rowCount) continue;
          resumos++;

          for (const p of destinos) {
            const limpo = String(p.whatsapp_phone || p.phone).replace(/\D/g, '');
            envios.push(enviarWhatsapp({
              telefone: numeroWhatsapp(limpo).numero || limpo,
              texto,
              contexto: 'WhatsApp Ponto Diário',
              loja: loja.store,
            }));
          }
          } catch (erroDaLoja) {
            console.error(`[Resumo do ponto] falha na loja "${loja.store}", seguindo para a próxima:`, erroDaLoja.message);
          }
        }
        // Esperar os envios: na Vercel a instância congela quando a resposta sai.
        if (envios.length) await comTeto(Promise.allSettled(envios), 25000, 'WhatsApp Ponto Diário');
        return res.status(200).json({ success: true, lojas: lojas.length, resumos, mensagens: envios.length });
      } catch (cronErr) {
        console.error('Erro no cron do resumo diário do ponto:', cronErr);
        return res.status(500).json({ error: cronErr.message });
      }
    }

    // ── Cron do fechamento do ponto: espelho para o e-mail do contador ──
    // Roda de manhã (vercel.json). Ver enviarFechamentoDoPonto.
    if (url.includes('/api/cron/ponto-fechamento')) {
      if (!autorizarChamadaInterna(req, res)) return;
      try {
        // Sem a chave do Resend nada sai — e não se grava "erro" em toda loja:
        // quando a chave entrar, os períodos dos últimos dias ainda saem.
        if (!process.env.RESEND_API_KEY) {
          console.warn('[Fechamento do ponto] RESEND_API_KEY ausente — nenhum fechamento enviado.');
          return res.status(200).json({ success: false, motivo: 'O envio de e-mail não está configurado no servidor (RESEND_API_KEY).' });
        }
        const { rows: lojas } = await pool.query(
          `SELECT DISTINCT ON (LOWER(TRIM(store))) store, fechamento_dia, timezone, status, created_at, expiration_date, trial_ends_at
             FROM users
            WHERE role = 'admin' AND store IS NOT NULL AND (ponto_active = TRUE OR status = 'trial')
              AND COALESCE(TRIM(contador_email), '') <> ''
            ORDER BY LOWER(TRIM(store)), id`
        );
        const resultados = [];
        for (const loja of lojas) {
          // Falha numa loja não derruba o fechamento das outras.
          try {
          // Teste vencido, plano expirado, pendente ou bloqueada: nada sai em nome da loja.
          if (!contaEmDia(loja)) continue;
          const hoje = new Date().toLocaleDateString('en-CA', { timeZone: fusoDaLoja(loja.timezone) });
          const periodo = ultimoPeriodoFechado(loja.fechamento_dia, hoje);
          if (somarDias(periodo.fim, DIAS_PARA_O_FECHAMENTO_SAIR) < hoje) continue;
          const r = await enviarFechamentoDoPonto({ store: loja.store, ...periodo, enviadoPor: 'automático', automatico: true });
          if (r.status !== 'ja_enviado') resultados.push({ store: loja.store, ...periodo, status: r.status, motivo: r.motivo || null });
          } catch (erroDaLoja) {
            console.error(`[Fechamento do ponto] falha na loja "${loja.store}", seguindo para a próxima:`, erroDaLoja.message);
          }
        }
        return res.status(200).json({ success: true, lojas: lojas.length, resultados });
      } catch (cronErr) {
        console.error('Erro no cron de fechamento do ponto:', cronErr);
        return res.status(500).json({ error: cronErr.message });
      }
    }

    if (url.includes('/api/cron/checklists-delayed')) {
      if (!autorizarChamadaInterna(req, res)) return;
      try {
        const evoUrl = process.env.EVOLUTION_API_URL;
        const evoKey = process.env.EVOLUTION_API_KEY;

        if (!evoUrl || !evoKey) {
          return res.status(500).json({ error: 'Evolution API não configurada.' });
        }

        // De carona: este cron roda a cada meia hora e é o lugar mais barato
        // para descobrir que o canal caiu antes de um cliente descobrir.
        //
        // Com await: sem ele, nas duas primeiras passagens (01:00 e 01:30) o
        // cron respondeu 200 e nada do vigia apareceu no log — a instância
        // congela quando a resposta sai e leva junto o que ficou pendente. Era
        // exatamente o defeito que este commit foi corrigir, repetido aqui.
        // O vigia agora reinicia a sessão e acompanha por até vinte e um
        // segundos até ela subir. Com teto de seis, e depois de vinte e cinco,
        // a reconexão era cortada no meio e o log nunca dizia se funcionou.
        await comTeto(
          vigiarConexaoWhatsapp().catch(e => console.error('[Vigia da conexao]', e.message)),
          40000,
          'Vigia da conexao',
        );
        await comTeto(
          conferirWhatsappDasLojas(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }))
            .catch(e => console.error('[WhatsApp da loja] conferência:', e.message)),
          15000,
          'WhatsApp das lojas',
        );

        // ── Devolver à fila o que a queda da IA carimbou ─────────────────
        //
        // Quando os créditos do Gemini zeraram, cada passagem do processador
        // queimava uma das quinze tentativas de toda submissão pendente. Em
        // poucas horas, checklists perfeitamente auditáveis esgotaram as chances
        // e ficaram marcados "revisão manual" — e a busca de pendentes filtra por
        // `retry_count < 15`, então eles nunca mais voltariam sozinhos.
        //
        // A marca não descrevia o checklist; descrevia uma queda de serviço que já
        // passou. Aqui no cron, e não na rota que o painel chama de minuto em
        // minuto, porque é uma varredura e meia hora de espera basta.
        try {
          const { rowCount: devolvidas } = await pool.query(`
            UPDATE checklist_submissions
               SET feedback_info = NULL, retry_count = 0
             WHERE created_at > NOW() - INTERVAL '7 days'
               AND feedback_info::text LIKE '%revisao_manual%'
               AND feedback_info::text LIKE '%IA indispon%'
          `);
          if (devolvidas > 0) {
            console.log(`[Auditoria IA] ${devolvidas} submissões marcadas por indisponibilidade voltaram para a fila.`);
          }
        } catch (e) {
          console.error('[Auditoria IA] falha ao devolver submissões à fila:', e.message);
        }

        // 1. Obter dia da semana atual em português (seg, ter...)
        //
        // O dia da semana TAMBÉM é o de São Paulo: com getDay() (UTC na
        // Vercel), a partir das 21h o cron achava que já era amanhã — cobrava
        // o checklist do dia errado e pulava o de hoje.
        const diasSemanaMap = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab'];
        const agora = new Date();
        const dataHoje = agora.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }); // YYYY-MM-DD
        const diaSemanaAtual = diasSemanaMap[new Date(dataHoje + 'T12:00:00Z').getUTCDay()];
        const horaMinutosAtual = agora.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });
        const [hAtual, mAtual] = horaMinutosAtual.split(':').map(Number);
        const minutosAtual = hAtual * 60 + mAtual;

        // 2. Checklists com HORA LIMITE.
        //
        // A hora vive em cada tarefa (campo "Hora Limite" do editor, que a IA
        // também preenche quando o lojista fala um horário). Até 30/10/2026 o
        // cron lia `scheduled_date` como "HH:MM", mas o editor grava ali a DATA
        // de execução (YYYY-MM-DD): o split(':') dava NaN e nenhum checklist
        // criado pela tela jamais avisou atraso. O "HH:MM" antigo em
        // scheduled_date continua valendo, se algum checklist tiver.
        const { rows: checklists } = await pool.query(
          `SELECT id, title, store, recurrence, scheduled_date, weekdays, tasks, assigned_to FROM checklists
            WHERE tasks ~ '"timeLimit": ?"[0-9]' OR scheduled_date ~ '^[0-9]{1,2}:[0-9]{2}'`
        );

        let alertasEnviados = 0;
        let lembretesAoColaborador = 0;
        const enviosPendentes = [];

        for (const cl of checklists) {
          // Um checklist com dado ruim não derruba o aviso dos demais.
          try {
          if (!checklistCaiHoje(cl, dataHoje, diaSemanaAtual)) continue;

          const prazo = horaLimiteDoChecklist(cl);
          if (!prazo) continue;
          const minutosProg = prazo.minutos;

          // O cron passa a cada 30 minutos (:00 e :30). Cada hora limite cai em
          // UMA rodada só, a primeira depois dela (limite 08:00 → aviso 08:30;
          // 08:10 → 08:30). Janela maior mandava o MESMO alerta 2-3 vezes, e
          // alerta repetido é alerta que o gestor silencia.
          // A rodada de :00/:30 não é pontual (a Vercel atrasa e pula chamadas) e
          // o aviso de cada checklist sai UMA vez por dia (reservarAviso abaixo),
          // então a janela ganhou folga de duas horas: um minuto de atraso na
          // execução não perde mais o aviso para sempre.
          // O colaborador recebe também 30 minutos ANTES ('antes'); o dono e os
          // gestores, só no atraso ('atraso', a mesma janela de sempre).
          const momento = momentoDoLembrete(minutosAtual, minutosProg, JANELA_DO_ATRASO_DO_CHECKLIST_MIN);
          if (momento) {
            // Já houve submissão HOJE? "Hoje" no dia de SÃO PAULO expresso no
            // relógio UTC do banco — com created_at::date (UTC), o checklist
            // preenchido depois das 21h contava como amanhã: o cron cobrava
            // um checklist já feito e mascarava o atraso real do dia seguinte.
            const { rows: submissoes } = await pool.query(
              "SELECT id FROM checklist_submissions WHERE checklist_id = $1 AND created_at >= $2 AND created_at <= $3 LIMIT 1",
              [cl.id, inicioDoDiaSPemUTC(), fimDoDiaSPemUTC()]
            );

            if (submissoes.length === 0) {
              lembretesAoColaborador += await lembrarColaboradoresDoChecklist(cl, prazo, momento, dataHoje).catch((e) => {
                console.error(`[Lembrete do checklist] falha no checklist ${cl.id}:`, e.message);
                return 0;
              });
            }

            if (submissoes.length === 0 && momento === 'atraso') {
              // Checklist atrasado! Buscar dados dos Donos e Gestores
              const { rows: adminRows } = await pool.query(
                "SELECT role, status, created_at, expiration_date, trial_ends_at, phone, whatsapp_active, whatsapp_phone, wa_checklist_atrasado FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master' OR role = 'gestor')",
                [cl.store]
              );

              // A conta da loja é a do admin/master; gestor herda. Teste
              // vencido ou plano expirado: ninguém da loja recebe. Ver contaEmDia.
              const contaDaLoja = adminRows.find(r => r.role === 'admin' || r.role === 'master') || adminRows[0];
              if (!contaEmDia(contaDaLoja)) continue;

              // WhatsApp da loja fora do ar: não gasta o aviso do dia. Antes o
              // aviso era marcado como enviado e o envio falhava calado (Pizzaria
              // 17, 07–10/12/2026: alerta "registrado" todo dia, nada chegava).
              // Assim, se a loja reconectar dentro da janela, o aviso ainda sai.
              if (!centralCobreLojas() && !(await instanciaDaLoja(cl.store))) {
                console.warn(`[Checklist atrasado] ${cl.store}: WhatsApp da loja desconectado; aviso do checklist ${cl.id} fica para a próxima rodada.`);
                continue;
              }

              // Já avisei hoje sobre este checklist? Chamada repetida do cron
              // (ou a rodada seguinte, agora que a janela é maior) não reenvia.
              if (!(await reservarAviso(cl.store, dataHoje, 'checklist_atrasado:' + cl.id))) continue;

              for (const adminData of await comNumerosExtras(cl.store, adminRows)) {
                const isWaChecklistAtrasadoActive = adminData.wa_checklist_atrasado !== false;
                const isWhatsappActive = adminData.whatsapp_active !== false;
                const targetPhone = adminData.whatsapp_phone || adminData.phone;

                if (isWaChecklistAtrasadoActive && isWhatsappActive && targetPhone) {
                  const cleanPhone = targetPhone.replace(/\D/g, '');
                  const fullPhone = numeroWhatsapp(cleanPhone).numero || cleanPhone;

                  const textMsg = `⏰ *FireCheck - Checklist Atrasado*\n\n` +
                    `O checklist *"${cl.title}"* da loja *${await nomeDaLoja(cl.store)}* ainda não foi preenchido hoje.\n\n` +
                    `Hora limite: *${prazo.hora}*` + (prazo.tarefa ? ` (tarefa "${prazo.tarefa}")` : '') + ` ⚠️`;

                  // Guardar a promessa: na Vercel a instância congela quando a
                  // resposta sai — disparar sem await reportava sucesso com a
                  // mensagem ainda no ar, e nada chegava no WhatsApp.
                  enviosPendentes.push(
                    enviarWhatsapp({
                      telefone: fullPhone,
                      texto: textMsg,
                      contexto: 'Cron WhatsApp Atraso',
                      loja: cl.store,
                    })
                  );

                  alertasEnviados++;
                }
              }
            }
          }
          } catch (erroDoChecklist) {
            console.error(`[Checklist atrasado] falha no checklist ${cl.id}, seguindo para o próximo:`, erroDoChecklist.message);
          }
        }

        if (enviosPendentes.length > 0) {
          await comTeto(Promise.allSettled(enviosPendentes), 25000, 'Cron WhatsApp Atraso');
        }

        return res.status(200).json({ success: true, alerts_sent: alertasEnviados, reminders_sent: lembretesAoColaborador });
      } catch (err) {
        console.error('Erro na rota de Cron de checklists:', err);
        return res.status(500).json({ error: err.message });
      }
    }

    // ── Health Check da IA ──────────────────────────────────────────
    if (url.includes('/api/health')) {
      const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
      if (!apiKey) return res.status(200).json({ ai: false, reason: 'API Key ausente' });
      try {
        const genAI = new GoogleGenerativeAI(apiKey);
        const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
        const result = await model.generateContent("Responda apenas: OK");
        const text = (await result.response).text();
        return res.status(200).json({ ai: true, response: text.substring(0, 20) });
      } catch (e) {
        // O erro do Gemini traz o que resolve o problema — cota estourada, chave
        // recusada, modelo aposentado são coisas diferentes com conserto
        // diferente. Cortado em 100 caracteres, o texto parava em
        // "Error fetching from https://generativelanguage.googleapis.com/v1beta/mod",
        // que não diz nada. Vai inteiro para o log, que é onde se investiga.
        console.error('[Health IA] Gemini recusou:', e.message);
        return res.status(200).json({ ai: false, reason: diagnosticoGemini(e.message) });
      }
    }

    // ── Auto-Processador de Pendentes (Piggyback) ─────────────────
    // Roda silenciosamente em CADA request ao backend, sem depender do admin
    if (url.includes('/api/auto-process-pending')) {
      const quemChama = await autorizarUsuarioOuInterno(req, res);
      if (!quemChama) return;
      // Sessão de usuário só toca as submissões da PRÓPRIA loja (o master e o
      // agendador varrem tudo): cada chamada queima uma das 15 tentativas.
      const soDaLoja = quemChama !== true && quemChama.role !== 'master';
      try {
        const { rows: pending } = await pool.query(
          `SELECT id FROM checklist_submissions
           WHERE (feedback_info IS NULL OR feedback_info = '{}' OR feedback_info::text = 'null'
                  OR feedback_info::text ~ '"resultado":\\s*"nao_conferido"')
           AND retry_count < 15
           AND created_at > NOW() - INTERVAL '7 days'
           ${soDaLoja ? 'AND LOWER(TRIM(store)) = LOWER(TRIM($1))' : ''}
           ORDER BY created_at DESC LIMIT 3`,
          soDaLoja ? [quemChama.store || ''] : []
        );
        const processed = [];
        for (const row of pending) {
          try {
            const innerRes = await processAuditForSubmission(pool, row.id);
            if (innerRes.processed > 0) processed.push(row.id);
          } catch (e) { console.error(`[Auto-Process] Falha no id=${row.id}:`, e.message); }
        }
        return res.status(200).json({ success: true, checked: pending.length, processed });
      } catch (e) {
        return res.status(200).json({ success: false, error: e.message });
      }
    }

    if (url.includes('/api/process-audit-background')) {
      if (method === 'POST') {
        // Reprocessa a auditoria de IA de uma submissão pelo id. Aberta, era uma
        // torneira de custo: um laço de POSTs queima a cota do Gemini com o
        // cartão da empresa, e ninguém repara até a fatura.
        const quemChama = await autorizarUsuarioOuInterno(req, res);
        if (!quemChama) return;
        const { submissionId } = req.body;
        // Com sessão de usuário, a submissão tem que ser da loja dele: com ids
        // sequenciais, um laço de POSTs gastava o Gemini e consumia as 15
        // tentativas de submissões ALHEIAS (que viravam "revisão manual").
        if (quemChama !== true && quemChama.role !== 'master') {
          const { rows: dona } = await pool.query('SELECT store FROM checklist_submissions WHERE id = $1', [submissionId]);
          if (dona.length === 0 || !mesmaLoja(dona[0].store, quemChama.store)) {
            return res.status(403).json({ error: 'Você só pode reprocessar auditorias da sua própria loja.' });
          }
        }
        const result = await processAuditForSubmission(pool, submissionId);
        return res.status(200).json(result);
      }
    }

    if (url.includes('/api/submissions')) {
      const authUser = await autenticarComLojaAtual(req);
      if (!authUser) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      const store = authUser.role === 'master' ? searchParams.get('store') : authUser.store;
      // Sem loja, o filtro some e a consulta devolveria as submissões de TODAS as lojas.
      if (!store && authUser.role !== 'master') return res.status(200).json([]);
      
      // resolved_by_nome: baixas antigas gravaram o e-mail de quem deu baixa;
      // o painel mostra o nome do cadastro no lugar.
      // checklist_title: o painel buscava o título na lista de checklists da
      // loja e, quando não achava (checklist apagado ou fora da lista), a
      // auditoria aparecia sem nome.
      let queryStr = 'SELECT cs.*, ck.title as checklist_title, (SELECT TRIM(ru.name) FROM users ru WHERE LOWER(ru.email) = LOWER(cs.resolved_by) AND LENGTH(TRIM(ru.name)) > 0 LIMIT 1) as resolved_by_nome, v.plate as vehicle_plate, v.model as vehicle_model, v.brand as vehicle_brand, v.color as vehicle_color FROM checklist_submissions cs LEFT JOIN vehicles v ON cs.vehicle_id = v.id LEFT JOIN checklists ck ON ck.id = cs.checklist_id';
      let queryParams = [];
      const condicoes = [];
      if (store) {
        // TRIM junto com LOWER: loja gravada com espaço na ponta batia numa
        // query e falhava na outra — checklists apareciam e o histórico vinha vazio.
        condicoes.push(`LOWER(TRIM(cs.store)) = LOWER(TRIM($${queryParams.length + 1}))`);
        queryParams.push(store);
      }
      // O painel manda ?start=&end= ('YYYY-MM-DD') no filtro de período — e
      // esta rota os ignorava: a tela dizia "filtrado" mostrando sempre as
      // mesmas últimas 50. O corte usa o dia de SP no relógio UTC do banco.
      const inicioFiltro = searchParams.get('start');
      const fimFiltro = searchParams.get('end');
      if (/^\d{4}-\d{2}-\d{2}$/.test(inicioFiltro || '')) {
        condicoes.push(`cs.created_at >= $${queryParams.length + 1}`);
        queryParams.push(inicioDoDiaEmUTC(inicioFiltro));
      }
      if (/^\d{4}-\d{2}-\d{2}$/.test(fimFiltro || '')) {
        condicoes.push(`cs.created_at <= $${queryParams.length + 1}`);
        queryParams.push(fimDoDiaEmUTC(fimFiltro));
      }
      if (condicoes.length > 0) queryStr += ' WHERE ' + condicoes.join(' AND ');
      // Detalhe de uma submissão: devolve o registro completo, com as imagens.
      const idPedido = searchParams.get('id');
      if (idPedido) {
        const { rows: um } = await pool.query(
          `SELECT cs.*, ck.title as checklist_title, (SELECT TRIM(ru.name) FROM users ru WHERE LOWER(ru.email) = LOWER(cs.resolved_by) AND LENGTH(TRIM(ru.name)) > 0 LIMIT 1) as resolved_by_nome, v.plate as vehicle_plate, v.model as vehicle_model, v.brand as vehicle_brand, v.color as vehicle_color
           FROM checklist_submissions cs LEFT JOIN vehicles v ON cs.vehicle_id = v.id LEFT JOIN checklists ck ON ck.id = cs.checklist_id
           WHERE cs.id = $1${store ? ' AND LOWER(cs.store) = LOWER($2)' : ''}`,
          store ? [idPedido, store] : [idPedido]
        );
        if (um.length === 0) return res.status(404).json({ error: 'Submissão não encontrada.' });
        const r = um[0];
        return res.status(200).json({
          ...r,
          tasks: typeof r.tasks === 'string' ? JSON.parse(r.tasks) : r.tasks,
          feedback_info: typeof r.feedback_info === 'string' ? JSON.parse(r.feedback_info) : r.feedback_info,
        });
      }

      // Com período pedido, o teto sobe: 50 cortava o mês pela metade e o
      // ranking/relatório saía calculado sobre um pedaço. 500 ainda protege o
      // payload (as fotos já são enxugadas logo abaixo).
      queryStr += ` ORDER BY cs.created_at DESC LIMIT ${inicioFiltro || fimFiltro ? 500 : 50}`;

      const { rows } = await pool.query(queryStr, queryParams);

      // Quando o envio ao Firebase falha, a imagem inteira em base64 acaba gravada
      // no banco. Esta lista é recarregada a cada 10 segundos pelo painel, e sem
      // enxugar aqui o lojista baixava dezenas de MB a cada atualização.
      // O marcador continua sendo um valor "verdadeiro", então toda a lógica de
      // tela que só verifica a existência da foto segue funcionando; a imagem real
      // é buscada por ?id= quando o detalhe é aberto.
      const MARCADOR = '[imagem]';
      const enxugar = (v) => (typeof v === 'string' && v.startsWith('data:image') ? MARCADOR : v);

      return res.status(200).json(rows.map(r => {
        const tasks = typeof r.tasks === 'string' ? JSON.parse(r.tasks) : r.tasks;
        const tasksLeves = Array.isArray(tasks)
          ? tasks.map(t => (t && typeof t === 'object'
              ? { ...t, photo: enxugar(t.photo), photos: Array.isArray(t.photos) ? t.photos.map(enxugar) : t.photos }
              : t))
          : tasks;
        return {
          ...r,
          tasks: tasksLeves,
          selfie: enxugar(r.selfie),
          signature: enxugar(r.signature),
          feedback_info: typeof r.feedback_info === 'string' ? JSON.parse(r.feedback_info) : r.feedback_info,
        };
      }));
    }

    if (url.includes('/api/cameras')) {
      const authUser = await autenticarComLojaAtual(req);
      if (!authUser) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      const store = authUser.role === 'master' ? searchParams.get('store') : authUser.store;
      if (method === 'GET') {
        // Sem loja, o filtro sumia e a consulta devolvia as câmeras de TODAS as
        // lojas. Só o master lista sem escolher uma.
        if (!store && authUser.role !== 'master') return res.status(200).json([]);
        const { rows } = await pool.query('SELECT * FROM store_cameras' + (store ? ' WHERE store = $1' : '') + ' ORDER BY id DESC', store ? [store] : []);
        // Usuário e senha da câmera só voltam para quem a administra: eles
        // ficam em texto no banco e o funcionário só precisa do nome e da regra.
        const administraCameras = ['admin', 'master', 'gestor'].includes(authUser.role);
        return res.status(200).json(rows.map(({ username, password, ...r }) => ({
          ...r,
          ...(administraCameras ? { username, password } : {}),
          ai_commands: typeof r.ai_commands === 'string' ? JSON.parse(r.ai_commands) : r.ai_commands,
        })));
      }
      // Escrever câmera é ato de gestão, e a loja NUNCA vem do corpo (só o
      // master escolhe loja): o corpo dizia a loja no POST/PUT e o DELETE
      // apagava por id solto — os ids são sequenciais, dava para mexer na
      // câmera de qualquer cliente.
      if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
        if (!['admin', 'master', 'gestor'].includes(authUser.role)) {
          return res.status(403).json({ error: 'Somente o administrador ou gestor pode alterar câmeras.' });
        }
      }
      const lojaCamera = authUser.role === 'master' ? (req.body?.store || store) : authUser.store;
      if (method === 'POST') {
        const { name, url: camUrl, username, password, ai_commands } = req.body;
        await pool.query('INSERT INTO store_cameras (store, name, url, username, password, ai_commands) VALUES ($1, $2, $3, $4, $5, $6)',
          [lojaCamera, name, camUrl, username, password, JSON.stringify(ai_commands || [])]);
        return res.status(200).json({ success: true });
      }
      if (method === 'PUT') {
        const { id, name, url: camUrl, ai_commands } = req.body;
        const r = await pool.query('UPDATE store_cameras SET name = $1, url = $2, ai_commands = $3 WHERE id = $4 AND LOWER(TRIM(store)) = LOWER(TRIM($5)) RETURNING id',
          [name, camUrl, JSON.stringify(ai_commands || []), id, lojaCamera]);
        if (r.rowCount === 0) return res.status(404).json({ error: 'Câmera não encontrada nesta loja.' });
        return res.status(200).json({ success: true });
      }
      if (method === 'DELETE') {
        const camId = url.split('/').pop().split('?')[0];
        const r = authUser.role === 'master'
          ? await pool.query('DELETE FROM store_cameras WHERE id = $1 RETURNING id', [camId])
          : await pool.query('DELETE FROM store_cameras WHERE id = $1 AND LOWER(TRIM(store)) = LOWER(TRIM($2)) RETURNING id', [camId, authUser.store]);
        if (r.rowCount === 0) return res.status(404).json({ error: 'Câmera não encontrada nesta loja.' });
        return res.status(200).json({ success: true });
      }
    }

    if (url.includes('/api/process-camera-ai')) {
      if (method === 'POST') {
        // Cada chamada aqui manda uma imagem para o Gemini na conta da empresa.
        // Sem token, qualquer um na internet gasta essa cota à vontade.
        const authCamera = await autenticarComLojaAtual(req);
        if (!authCamera) return res.status(401).json({ error: 'Token inválido ou ausente.' });
        const { cameraName, photoBase64, commands } = req.body;
        const store = lojaPermitida(authCamera, req.body?.store);
        if (!store) return res.status(403).json({ error: 'Você só pode analisar câmeras da sua própria loja.' });

        const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
        if (!apiKey) return res.status(500).json({ error: 'API Key ausente' });

        try {
          const genAI = new GoogleGenerativeAI(apiKey);
          const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

          const base64Data = photoBase64.split(',')[1] || photoBase64;
          const prompt = `Você é um sistema de monitoramento de segurança e auditoria operacional em tempo real.
          Sua tarefa é analisar o frame atual da câmera "${cameraName}" e verificar as seguintes regras operacionais:
          ${commands.map((cmd, i) => `${i + 1}. ${cmd}`).join('\n')}
          
          Responda ESTRITAMENTE em formato JSON com uma lista de alertas. 
          Se uma regra for DESCUMPRIDA ou o evento solicitado ESTIVER ACONTECENDO (ex: "tem muito lixo", "porta aberta"), adicione um alerta.
          Se estiver tudo normal, retorne um array vazio [].
          Formato: [{"command": "A regra quebrada", "alert": "O que você viu na imagem que quebra a regra"}]`;

          const result = await model.generateContent([prompt, { inlineData: { data: base64Data, mimeType: "image/jpeg" } }]);
          const response = await result.response;
          const aiResponse = JSON.parse(response.text().match(/\[[\s\S]*\]/)?.[0] || '[]');

          return res.status(200).json({ alerts: aiResponse });
        } catch (error) {
          console.error('Erro na IA da Câmera:', error);
          return res.status(500).json({ error: 'Falha no processamento da IA' });
        }
      }
    }

    if (url.includes('/api/generate-checklist-ai') && !url.includes('/api/generate-checklist-ai-v2') && !url.includes('/api/generate-checklist-ai-audio')) {
      if (method === 'POST') {
        // Gera checklist com o Gemini na conta da empresa. As irmãs desta rota
        // (-v2, -audio, transcribe) já exigiam token; esta ficou para trás.
        const authGeraChecklist = await autenticarComLojaAtual(req);
        if (!authGeraChecklist) return res.status(401).json({ error: 'Token inválido ou ausente.' });
        const { prompt } = req.body;
        const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
        if (!apiKey) return res.status(500).json({ error: 'API Key ausente' });

        try {
          const genAI = new GoogleGenerativeAI(apiKey);
          const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

          const aiPrompt = `Você é um especialista em auditoria operacional e criação de checklists empresariais.
          O dono de um negócio descreveu o seguinte processo que ele quer auditar: "${prompt}"

          Crie um checklist profissional e completo para auditar esse processo. Siga estas regras:
          1. Gere entre 4 e 8 tarefas relevantes e específicas para o processo descrito.
          2. Pelo menos 2 tarefas devem exigir foto como prova (requirePhoto: true).
          3. Inclua pelo menos 1 tarefa do tipo "rating" (avaliação 1-5) e 1 do tipo "multiple" (múltipla escolha com opções).
          4. Cada tarefa deve ter: text (descrição clara), type (boolean/check/rating/numeric/multiple/text), requirePhoto (boolean), options (array de strings, só para type multiple).
          5. Dê um título profissional e curto para o checklist.

          Responda ESTRITAMENTE em JSON no formato:
          {"title": "string", "tasks": [{"text": "string", "type": "string", "requirePhoto": boolean, "options": []}]}`;

          const result = await model.generateContent(aiPrompt);
          const response = await result.response;
          const text = response.text();
          const jsonMatch = text.match(/\{[\s\S]*\}/);
          const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : text);

          return res.status(200).json(parsed);
        } catch (error) {
          console.error('Erro ao gerar checklist com IA:', error);
          return res.status(500).json({ error: 'Falha na geração com IA' });
        }
      }
    }

    // ── Transcrição de Áudio via Gemini (STT) ──────────────────────
    if (url.includes('/api/transcribe-audio')) {
      if (method === 'POST') {
        const { audio, mimeType } = req.body;
        if (!audio) return res.status(400).json({ error: 'Nenhum áudio enviado' });

        const authUser = await autenticarComLojaAtual(req);
        if (!authUser) return res.status(401).json({ error: 'Não autenticado' });

        const { rows: admins } = await pool.query(
          "SELECT id, quota_reset_date, plan, ai_creations_used FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master') LIMIT 1",
          [authUser.store]
        );
        const admin = admins[0];
        if (admin) {
          const wasReset = await checkAndResetQuota(pool, admin.id, admin.quota_reset_date);
          const used = wasReset ? 0 : (admin.ai_creations_used || 0);
          const limit = getAiCreationLimit(admin.plan);
          if (used >= limit) {
            return res.status(403).json({
              quota_exceeded: true,
              error: `Sua empresa atingiu o limite de ${limit} criações de checklist por IA este mês. Faça upgrade do plano para continuar.`
            });
          }
        }

        const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
        if (!apiKey) return res.status(500).json({ error: 'API Key ausente' });

        try {
          const genAI = new GoogleGenerativeAI(apiKey);
          const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });

          const result = await model.generateContent([
            {
              inlineData: {
                mimeType: mimeType || 'audio/webm',
                data: audio,
              },
            },
            { text: 'Transcreva exatamente o que foi dito neste áudio em português brasileiro. Retorne APENAS o texto transcrito, sem explicações, sem aspas, sem formatação. Se não houver fala, retorne uma string vazia.' },
          ]);

          const response = await result.response;
          const text = (response.text() || '').trim();
          console.log(`🎤 STT FireCheck: "${text.substring(0, 80)}..."`);
          return res.status(200).json({ text });
        } catch (error) {
          console.error('Erro na transcrição de áudio:', error);
          return res.status(500).json({ error: 'Falha na transcrição do áudio' });
        }
      }
    }

    // ── Geração de Checklist com IA v2 (Conversacional) ────────────
    if (url.includes('/api/generate-checklist-ai-v2')) {
      if (method === 'POST') {
        const { description, conversation = [] } = req.body;
        if (!description && conversation.length === 0) {
          return res.status(400).json({ error: 'Descrição ou conversa obrigatória' });
        }

        const authUser = await autenticarComLojaAtual(req);
        if (!authUser) return res.status(401).json({ error: 'Não autenticado' });

        const { rows: admins } = await pool.query(
          "SELECT id, quota_reset_date, plan, ai_creations_used FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master') LIMIT 1",
          [authUser.store]
        );
        const admin = admins[0];
        if (!admin) return res.status(404).json({ error: 'Administrador da loja não encontrado' });

        const wasReset = await checkAndResetQuota(pool, admin.id, admin.quota_reset_date);
        const used = wasReset ? 0 : (admin.ai_creations_used || 0);
        const limit = getAiCreationLimit(admin.plan);
        if (used >= limit) {
          return res.status(403).json({
            quota_exceeded: true,
            error: `Sua empresa atingiu o limite de ${limit} criações de checklist por IA este mês. Faça upgrade do plano para continuar.`
          });
        }

        const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
        if (!apiKey) return res.status(500).json({ error: 'API Key ausente' });

        try {
          const genAI = new GoogleGenerativeAI(apiKey);
          const model = genAI.getGenerativeModel({
            model: "gemini-2.5-flash",
            generationConfig: { responseMimeType: "application/json" }
          });

          // Monta o histórico de conversa para contexto
          const conversationContext = conversation.length > 0
            ? '\n\nHistórico da conversa até agora:\n' + conversation.map(m => `${m.role === 'user' ? 'Usuário' : 'Bill'}: ${m.content}`).join('\n')
            : '';

          const userStoreName = authUser.store || 'não informada';

          const aiPrompt = `Você é o Bill, um consultor operacional EXPERT em processos de negócios. Você ajuda donos de negócios a criar checklists operacionais perfeitos.

A loja/empresa do usuário se chama: "${userStoreName}"

Última mensagem do usuário:
"${description}"
${conversationContext}

═══════════════════════════════════════════
 REGRA #1 — ESCUTE COM ATENÇÃO TOTAL E PRESERVE OS TERMOS
═══════════════════════════════════════════
- CADA PALAVRA importa. Preste atenção em TODOS os detalhes específicos.
- Se ele mencionou "geladeira", use "geladeira" — NÃO transforme em "equipamento de refrigeração".
- Se ele disse "antes de abrir", entenda que é um processo de ABERTURA.
- Se ele mencionou produtos específicos (ex: "Coca-Cola, pão francês"), USE esses nomes exatos nas tarefas.
- Se ele falou de horários, USE esses horários no timeLimit.
- NUNCA invente detalhes ou tarefas que o usuário NÃO mencionou.
- A linguagem pode ser informal (vinda de áudio) — interprete o SIGNIFICADO, não julgue a forma.

═══════════════════════════════════════════
 REGRA #2 — DIAGNÓSTICO E PERGUNTAS SIMPLES E DIRETAS (OBRIGATÓRIO)
═══════════════════════════════════════════
Você deve seguir este fluxo conversacional estritamente:
1. Se a conversa acabou de começar ou se é a primeira vez na conversa que o usuário descreve/pede um checklist específico (mesmo que ele já tenha mandado saudações antes ou que esta não seja a primeira mensagem do histórico):
   - Você NÃO PODE, sob nenhuma circunstância, gerar o checklist ainda.
   - Você DEVE retornar "needsMoreInfo": true.
   - Primeiro, confirme que entendeu o pedido em uma única frase curta e simpática (ex: "Entendi! Você quer um checklist para retirada de itens da geladeira.").
   - Depois, faça no máximo 1 ou 2 perguntas extremamente curtas, diretas e simples (sem rodeios, textos longos ou explicações de por que a pergunta importa). Seja objetivo para facilitar o dia a dia do empresário.
   - Responda no formato:
     {"needsMoreInfo": true, "message": "sua mensagem curta confirmando que entendeu + perguntas", "questions": ["pergunta1", "pergunta2"]}

2. Se o usuário já respondeu a perguntas suas na conversa sobre o checklist solicitado:
   - Analise se você já tem detalhes suficientes.
   - Se ainda faltarem detalhes críticos, faça no máximo 1 pergunta focada e muito curta.
   - Se as informações já forem suficientes e claras, então GERE o checklist completo ("needsMoreInfo": false).

═══════════════════════════════════════════
 REGRA #3 — PERGUNTAS OBJETIVAS E CONTEXTUAIS
═══════════════════════════════════════════
- Pergunte coisas simples e diretamente relacionadas ao processo (ex: "Quais os principais itens?" ou "Tem algum horário específico?").
- NUNCA explique por que a pergunta é importante. Vá direto ao assunto.
- NUNCA faça perguntas longas ou acadêmicas. Use linguagem simples de quem está no chão de fábrica/operação.

═══════════════════════════════════════════
 REGRA #4 — CHECKLIST DE QUALIDADE (QUANDO FOR GERAR)
═══════════════════════════════════════════
Quando gerar o checklist (somente quando needsMoreInfo for false), siga estas regras:
- Gere entre 5 e 15 tarefas na ORDEM LÓGICA de execução.
- Use os TERMOS EXATOS que o usuário mencionou.
- Pelo menos 2-3 tarefas com requirePhoto: true (para auditoria visual).
- Use tipos variados: "boolean" (sim/não), "check" (feito), "rating" (1-5 estrelas), "numeric" (contagem), "multiple" (opções), "text" (texto livre), "itemlist" (lista de itens pra conferir).
- Para tipo "multiple" ou "itemlist", inclua as opções no array "options".
- Se o usuário mencionou horários, use-os no campo timeLimit (formato "HH:MM").

FORMATO DE RESPOSTA (JSON puro, sem markdown, sem blocos de código):

Se precisar de mais informações:
{"needsMoreInfo": true, "message": "sua mensagem amigável mostrando que entendeu", "questions": ["pergunta1", "pergunta2"]}

Se pronto para gerar:
{"needsMoreInfo": false, "title": "título curto e descritivo", "tasks": [{"text": "descrição clara usando termos do usuário", "type": "boolean|check|rating|numeric|multiple|text|itemlist", "requirePhoto": true/false, "timeLimit": "HH:MM ou vazio", "options": []}]}

Responda APENAS com JSON válido.`;

          const result = await model.generateContent(aiPrompt);
          const response = await result.response;
          const text = response.text().trim();

          // Tenta extrair JSON da resposta e higienizar caracteres de controle inválidos
          const jsonMatch = text.match(/\{[\s\S]*\}/);
          const rawJson = jsonMatch ? jsonMatch[0] : text;
          const cleanJson = cleanJsonString(rawJson);
          const parsed = JSON.parse(cleanJson);

          if (parsed && !parsed.needsMoreInfo && parsed.title && parsed.tasks?.length > 0) {
            await pool.query('UPDATE users SET ai_creations_used = COALESCE(ai_creations_used, 0) + 1 WHERE id = $1', [admin.id]);
          }

          return res.status(200).json(parsed);
        } catch (error) {
          console.error('Erro ao gerar checklist v2 com IA:', error);
          return res.status(500).json({ error: 'Falha na geração com IA' });
        }
      }
    }

    // ── Geração de Lista de Compras com IA ──────────────────────
    if (url.includes('/api/generate-shopping-ai')) {
      if (method === 'POST') {
        const { description, conversation = [], audio, mimeType } = req.body;
        const authUser = await autenticarComLojaAtual(req);
        if (!authUser) return res.status(401).json({ error: 'Não autenticado' });

        const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
        if (!apiKey) return res.status(500).json({ error: 'API Key ausente' });

        try {
          const genAI = new GoogleGenerativeAI(apiKey);
          const model = genAI.getGenerativeModel({
            model: "gemini-2.5-flash",
            generationConfig: { responseMimeType: "application/json" }
          });

          let userText = description || '';

          // Se veio áudio, transcrever primeiro
          if (audio && !userText) {
            const tModel = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
            const tResult = await tModel.generateContent([
              { inlineData: { mimeType: mimeType || 'audio/webm', data: audio } },
              'Transcreva este áudio em português brasileiro. Retorne APENAS o texto transcrito.'
            ]);
            userText = tResult.response.text().trim();
          }

          if (!userText) return res.status(400).json({ error: 'Nenhum texto ou áudio enviado' });

          const conversationContext = conversation.length > 0
            ? '\n\nHistórico da conversa:\n' + conversation.map(m => `${m.role === 'user' ? 'Usuário' : 'Bill'}: ${m.content}`).join('\n')
            : '';

          const aiPrompt = `Você é o Bill, um assistente expert em gestão de compras e estoque para negócios. Você ajuda donos de negócios a criar LISTAS DE COMPRAS com controle de estoque.

A empresa do usuário: "${authUser.store || 'não informada'}"

Última mensagem do usuário:
"${userText}"
${conversationContext}

═══════════════════════════════════════════
 REGRA #1 — CONTEXTO: LISTA DE COMPRAS
═══════════════════════════════════════════
Você está ajudando a criar uma LISTA DE COMPRAS com:
- Nome dos produtos/itens
- Unidade de medida (un, kg, L, cx, pct, dz)
- Estoque mínimo (quantidade mínima que deve ter no estoque)

═══════════════════════════════════════════
 REGRA #2 — FLUXO CONVERSACIONAL
═══════════════════════════════════════════
1. Se é a primeira mensagem ou o usuário está descrevendo o que precisa:
   - Confirme que entendeu em 1 frase curta
   - Faça 1-2 perguntas rápidas (ex: "Quais itens principais?", "Tem algum item com estoque mínimo definido?")
   - Retorne: {"needsMoreInfo": true, "message": "...", "questions": ["..."]}

2. Se o usuário já respondeu e você tem info suficiente:
   - GERE a lista de compras completa
   - Retorne: {"needsMoreInfo": false, "title": "nome da lista", "items": [...]}

═══════════════════════════════════════════
 REGRA #3 — GERAÇÃO DA LISTA
═══════════════════════════════════════════
Quando gerar (needsMoreInfo = false):
- Use os termos EXATOS do usuário
- Cada item: {"name": "Nome do Produto", "unit": "un|kg|L|cx|pct|dz", "minStock": 5, "category": "categoria"}
- Categorias possíveis: "limpeza", "alimentos", "bebidas", "embalagens", "descartáveis", "escritório", "higiene", "manutenção", "geral"
- Defina estoque mínimo com bom senso (baseado no tipo de negócio)
- Agrupe logicamente os itens

FORMATO DE RESPOSTA (JSON puro):

Se precisar mais info:
{"needsMoreInfo": true, "message": "mensagem amigável", "questions": ["pergunta1"]}

Se pronto para gerar:
{"needsMoreInfo": false, "title": "título da lista", "recurrence": "daily|weekly|monthly", "items": [{"name": "Produto", "unit": "un", "minStock": 5, "category": "geral"}]}

Responda APENAS com JSON válido.`;

          const result = await model.generateContent(aiPrompt);
          const text = result.response.text().trim();

          const jsonMatch = text.match(/\{[\s\S]*\}/);
          const rawJson = jsonMatch ? jsonMatch[0] : text;
          const cleanJson = cleanJsonString(rawJson);
          const parsed = JSON.parse(cleanJson);

          // Se veio áudio, retorna a transcrição junto
          if (audio) parsed._transcription = userText;

          return res.status(200).json(parsed);
        } catch (error) {
          console.error('Erro ao gerar lista de compras com IA:', error);
          return res.status(500).json({ error: 'Falha na geração com IA' });
        }
      }
    }

    // ── Geração de Checklist com IA via Áudio Direto ────────────
    if (url.includes('/api/generate-checklist-ai-audio')) {
      if (method === 'POST') {
        const { audio, mimeType, conversation = [] } = req.body;
        if (!audio) {
          return res.status(400).json({ error: 'Nenhum áudio enviado' });
        }

        const authUser = await autenticarComLojaAtual(req);
        if (!authUser) return res.status(401).json({ error: 'Não autenticado' });

        const { rows: admins } = await pool.query(
          "SELECT id, quota_reset_date, plan, ai_creations_used FROM users WHERE store = $1 AND (role = 'admin' OR role = 'master') LIMIT 1",
          [authUser.store]
        );
        const admin = admins[0];
        if (!admin) return res.status(404).json({ error: 'Administrador da loja não encontrado' });

        const wasReset = await checkAndResetQuota(pool, admin.id, admin.quota_reset_date);
        const used = wasReset ? 0 : (admin.ai_creations_used || 0);
        const limit = getAiCreationLimit(admin.plan);
        if (used >= limit) {
          return res.status(403).json({
            quota_exceeded: true,
            error: `Sua empresa atingiu o limite de ${limit} criações de checklist por IA este mês. Faça upgrade do plano para continuar.`
          });
        }

        const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
        if (!apiKey) return res.status(500).json({ error: 'API Key ausente' });

        try {
          const genAI = new GoogleGenerativeAI(apiKey);
          const model = genAI.getGenerativeModel({
            model: "gemini-2.5-flash",
            generationConfig: { responseMimeType: "application/json" }
          });

          const userStoreName = authUser.store || 'não informada';

          const conversationHistory = conversation.filter(m => m.content !== '🎤 [Áudio enviado]');
          const conversationContext = conversationHistory.length > 0
            ? '\n\nHistórico da conversa até agora:\n' + conversationHistory.map(m => `${m.role === 'user' ? 'Usuário' : 'Bill'}: ${m.content}`).join('\n')
            : '';

          const systemPrompt = `Você é o Bill, um consultor operacional EXPERT em processos de negócios. O usuário está explicando por ÁUDIO o que precisa — a linguagem é informal, coloquial, e pode ter repetições ou pausas.

A loja/empresa do usuário se chama: "${userStoreName}"
${conversationContext}

═══════════════════════════════════════════
 INSTRUÇÕES PARA ÁUDIO
═══════════════════════════════════════════
- Escute o áudio com ATENÇÃO TOTAL a cada detalhe.
- Capture TODOS os termos específicos, nomes de produtos, horários, locais mencionados.
- A linguagem é falada — interprete o SIGNIFICADO, ignore hesitações e repetições.
- Inclua na sua resposta uma transcrição resumida do que entendeu (campo "transcription").

═══════════════════════════════════════════
 REGRA #1 — ESCUTE COM ATENÇÃO TOTAL E PRESERVE OS TERMOS
═══════════════════════════════════════════
- CADA PALAVRA importa. Se ele mencionou "geladeira", use "geladeira" — NÃO transforme em "equipamento de refrigeração".
- Se ele disse "antes de abrir", entenda que é ABERTURA.
- Se mencionou produtos específicos, USE esses nomes exatos.
- NUNCA invente detalhes ou tarefas que o usuário NÃO mencionou.

═══════════════════════════════════════════
 REGRA #2 — DIAGNÓSTICO E PERGUNTAS SIMPLES E DIRETAS (OBRIGATÓRIO)
═══════════════════════════════════════════
Você deve seguir este fluxo conversacional estritamente:
1. Se a conversa acabou de começar ou se é a primeira vez na conversa que o usuário descreve/pede um checklist específico por áudio (mesmo que ele já tenha mandado saudações antes ou que esta não seja a primeira mensagem do histórico):
   - Você NÃO PODE, sob nenhuma circunstância, gerar o checklist ainda.
   - Você DEVE retornar "needsMoreInfo": true.
   - Primeiro, confirme que entendeu o pedido em uma única frase curta e simpática (no campo "transcription").
   - Depois, faça no máximo 1 ou 2 perguntas extremamente curtas, diretas e simples (sem rodeios, textos longos ou explicações de por que a pergunta importa). Seja objetivo para facilitar o dia a dia do empresário.
   - Responda no formato:
     {"needsMoreInfo": true, "transcription": "resumo do áudio", "message": "sua mensagem curta confirmando que entendeu + perguntas", "questions": ["pergunta1", "pergunta2"]}

2. Se o usuário já respondeu a perguntas suas na conversa sobre o checklist solicitado:
   - Analise se você já tem detalhes suficientes.
   - Se ainda faltarem detalhes críticos, faça no máximo 1 pergunta focada e muito curta.
   - Se as informações já forem suficientes e claras, então GERE o checklist completo ("needsMoreInfo": false).

═══════════════════════════════════════════
 REGRA #3 — PERGUNTAS OBJETIVAS E CONTEXTUAIS
═══════════════════════════════════════════
- Pergunte coisas simples e diretamente relacionadas ao processo (ex: "Quais os principais itens?" ou "Tem algum horário específico?").
- NUNCA explique por que a pergunta é importante. Vá direto ao assunto.
- NUNCA faça perguntas longas ou acadêmicas. Use linguagem simples de quem está no chão de fábrica/operação.

═══════════════════════════════════════════
 REGRA #4 — CHECKLIST DE QUALIDADE (QUANDO FOR GERAR)
═══════════════════════════════════════════
Quando gerar o checklist (somente quando needsMoreInfo for false), siga estas regras:
- 5 a 15 tarefas na ORDEM LÓGICA de execução.
- Termos EXATOS do usuário.
- 2-3 tarefas com requirePhoto: true.
- Tipos variados: boolean, check, rating, numeric, multiple, text, itemlist.
- Para multiple/itemlist, inclua opções no array "options".
- Se o usuário mencionou horários, use-os no campo timeLimit (formato "HH:MM").

FORMATO (JSON puro, sem markdown, sem blocos de código):
Se precisar mais info:
{"needsMoreInfo": true, "transcription": "resumo do áudio", "message": "mensagem", "questions": ["p1", "p2"]}

Se pronto:
{"needsMoreInfo": false, "transcription": "resumo do áudio", "title": "título", "tasks": [{"text": "desc", "type": "boolean", "requirePhoto": false, "timeLimit": "", "options": []}]}

Responda APENAS com JSON válido.`;

          const result = await model.generateContent([
            {
              inlineData: {
                mimeType: mimeType || 'audio/webm',
                data: audio,
              },
            },
            { text: systemPrompt },
          ]);

          const response = await result.response;
          const text = response.text().trim();
          console.log(`🎤🤖 Audio AI Checklist: "${text.substring(0, 120)}..."`);

          const jsonMatch = text.match(/\{[\s\S]*\}/);
          const rawJson = jsonMatch ? jsonMatch[0] : text;
          const cleanJson = cleanJsonString(rawJson);
          const parsed = JSON.parse(cleanJson);

          if (parsed && !parsed.needsMoreInfo && parsed.title && parsed.tasks?.length > 0) {
            await pool.query('UPDATE users SET ai_creations_used = COALESCE(ai_creations_used, 0) + 1 WHERE id = $1', [admin.id]);
          }

          return res.status(200).json(parsed);
        } catch (error) {
          console.error('Erro ao gerar checklist via áudio:', error);
          return res.status(500).json({ error: 'Falha na geração com IA via áudio' });
        }
      }
    }

    // ── Integração com Bill SaaS ───────────────────────────────────
    if (url.includes('/api/bill/link')) {
      if (method === 'POST') {
        const user = await autenticarComLojaAtual(req);
        if (!user) return res.status(401).json({ error: 'Não autenticado' });

        const { email, password } = req.body;
        if (!email || !password) return res.status(400).json({ error: 'Email e senha obrigatórios' });

        try {
          // Tenta autenticar no Bill SaaS
          const billRes = await fetch('https://backend-grupohakim.vercel.app/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password }),
          });

          if (!billRes.ok) {
            const errData = await billRes.json().catch(() => ({}));
            return res.status(401).json({ error: errData.error || 'Credenciais do Bill inválidas' });
          }

          const billData = await billRes.json();
          const billUser = billData.user || {};
          const billToken = billData.token;

          // Salva a vinculação no banco
          await pool.query(
            `UPDATE users SET bill_user_id = $1, bill_token = $2, bill_name = $3, bill_plan = $4 WHERE id = $5`,
            [billUser.id || email, billToken, billUser.name || email, billUser.plan || 'starter', user.id]
          );

          return res.status(200).json({
            linked: true,
            billUser: { name: billUser.name || email, plan: billUser.plan || 'starter' }
          });
        } catch (error) {
          console.error('Erro ao vincular Bill:', error);
          return res.status(500).json({ error: 'Falha ao conectar com o Bill. Verifique sua conexão.' });
        }
      }
    }

    if (url.includes('/api/bill/unlink')) {
      if (method === 'POST') {
        const user = await autenticarComLojaAtual(req);
        if (!user) return res.status(401).json({ error: 'Não autenticado' });

        try {
          await pool.query(
            `UPDATE users SET bill_user_id = NULL, bill_token = NULL, bill_name = NULL, bill_plan = NULL WHERE id = $1`,
            [user.id]
          );
          return res.status(200).json({ unlinked: true });
        } catch (error) {
          console.error('Erro ao desvincular Bill:', error);
          return res.status(500).json({ error: 'Falha ao desvincular' });
        }
      }
    }

    if (url.includes('/api/bill/status')) {
      if (method === 'GET') {
        const user = await autenticarComLojaAtual(req);
        if (!user) return res.status(401).json({ error: 'Não autenticado' });

        try {
          const result = await pool.query(
            `SELECT bill_user_id, bill_name, bill_plan FROM users WHERE id = $1`,
            [user.id]
          );
          const row = result.rows[0];
          if (row && row.bill_user_id) {
            return res.status(200).json({
              linked: true,
              billUser: { name: row.bill_name, plan: row.bill_plan }
            });
          }
          return res.status(200).json({ linked: false });
        } catch (error) {
          console.error('Erro ao checar status Bill:', error);
          return res.status(200).json({ linked: false });
        }
      }
    }




    if (url.includes('/api/resolve-submission')) {
      if (method === 'POST') {
        const autorResolve = await autenticarComLojaAtual(req);
        if (!autorResolve) return res.status(401).json({ error: 'Token inválido ou ausente.' });
        // Dar baixa é conferência do gestor: o funcionário não pode marcar o
        // próprio checklist como verificado.
        if (!['admin', 'master', 'gestor'].includes(autorResolve.role)) {
          return res.status(403).json({ error: 'Somente o administrador ou gestor pode dar baixa.' });
        }
        const { id } = req.body;
        if (!id) return res.status(400).json({ error: 'id é obrigatório.' });
        await pool.query('ALTER TABLE checklist_submissions ADD COLUMN IF NOT EXISTS resolved_by VARCHAR(255)');
        // A hora da baixa aparece no painel ("Verificado por X em ...").
        await pool.query('ALTER TABLE checklist_submissions ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ');

        // Quem resolveu é quem está logado, não o que o corpo diz. O campo
        // resolvedBy vinha do cliente e ia direto para o banco: dava para
        // encerrar uma pendência assinando com o nome de outra pessoa.
        // O token nem sempre traz o nome, e aí o painel mostrava o e-mail do
        // dono em "Verificado por". O nome vem do cadastro.
        const { rows: quemResolve } = await pool.query('SELECT name FROM users WHERE id = $1', [autorResolve.id]).catch(() => ({ rows: [] }));
        const resolvedBy = (quemResolve[0]?.name || '').trim() || autorResolve.name || autorResolve.email || 'Gestor';

        // O WHERE levava só o id. Um id de outra loja era aceito do mesmo jeito,
        // e a pendência dela sumia do painel do dono.
        const alvo = autorResolve.role === 'master'
          ? await pool.query('UPDATE checklist_submissions SET resolved = true, resolved_by = $2, resolved_at = NOW() WHERE id = $1 RETURNING id, resolved_by, resolved_at', [id, resolvedBy])
          : await pool.query('UPDATE checklist_submissions SET resolved = true, resolved_by = $2, resolved_at = NOW() WHERE id = $1 AND LOWER(TRIM(store)) = LOWER(TRIM($3)) RETURNING id, resolved_by, resolved_at', [id, resolvedBy, autorResolve.store]);
        if (alvo.rowCount === 0) return res.status(404).json({ error: 'Registro não encontrado nesta loja.' });
        return res.status(200).json({ success: true, resolved_by: alvo.rows[0].resolved_by, resolved_at: alvo.rows[0].resolved_at });
      }
    }
    // ── Integração com o FireHub ───────────────────────────────────────────────
    //
    // conectar e desconectar são chamadas pelo SERVIDOR do FireHub, não por uma
    // tela daqui: não há token de usuário do FireCheck. conectar se prova com o
    // e-mail e a senha do dono; desconectar, com a chave que o próprio FireHub
    // gerou na ligação.
    // ── Módulos pelo boleto do FireHub (sincronizarComFirehub) ─────────────────
    //
    // criar-conta: o FireHub cria a conta do dono que ainda não tem FireCheck.
    // Não há senha para provar quem pede; a prova é a chave: daqui se pergunta
    // ao FireHub (só firehubfood.com.br, urlDoFirehubPermitida) se ela é dele e
    // de qual loja. A conta nasce parada ('desligado') e só funciona quando um
    // módulo for ligado lá — senão seria uma conta sem vencimento de graça.
    //
    // Desde 30/10/2026 a conta não tem senha própria: o dono entra com a do
    // FireHub (senhaDoFirehubConfere) ou pelo "Abrir o FireCheck" de lá. A senha
    // daqui é sorteada e não sai para ninguém.
    //
    // E-mail que já tem conta aqui: se ela já é desta mesma loja do FireHub
    // (o FireHub perdeu a ligação e pede de novo), só troca a chave. De outra
    // loja ou sem ligação, recusa: o FireHub não confirma o e-mail no cadastro,
    // e ligar só pelo e-mail entregaria a conta de alguém a quem cadastrasse
    // uma loja lá com esse e-mail. O dono prova uma vez com a senha daqui, no
    // quadro "Conectar o FireCheck" (/firehub/conectar).
    if (url.includes('/api/integracoes/firehub/criar-conta')) {
      if (method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
      const { chave, firehubLojaId, urlDoFirehub } = req.body || {};
      const idLojaFirehub = firehubLojaId != null ? String(firehubLojaId).trim() : '';
      if (!idLojaFirehub) return res.status(400).json({ error: 'firehubLojaId é obrigatório.' });
      if (typeof chave !== 'string' || chave.length < 32 || chave.length > 1000) return res.status(400).json({ error: 'chave inválida.' });
      const urlFirehub = urlDoFirehubPermitida(urlDoFirehub);
      if (!urlFirehub) return res.status(400).json({ error: 'urlDoFirehub não permitida.' });

      const m = await lerModulosNoFirehub({ url: urlFirehub, chave });
      if (!m || m.recusou || String(m.lojaId) !== idLojaFirehub) return res.status(401).json({ error: 'O FireHub não confirmou esta chave.' });
      const email = String(m.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'A loja do FireHub está sem e-mail válido.' });
      const { rows: jaExiste } = await pool.query('SELECT id, role, store, store_name FROM users WHERE LOWER(email) = LOWER($1)', [email]);
      if (jaExiste.length > 0) {
        const conta = jaExiste[0];
        const daMesmaLoja = conta.role === 'admin' && conta.store
          ? (await pool.query(
              'UPDATE integracao_firehub SET chave = $3, url = $4 WHERE firehub_loja_id = $1 AND LOWER(TRIM(store)) = LOWER(TRIM($2)) RETURNING store',
              [idLojaFirehub, conta.store, chave, urlFirehub]
            )).rows[0]
          : null;
        if (daMesmaLoja) {
          console.log(`[FireHub] conta "${daMesmaLoja.store}" (${email}) religada pelo FireHub à loja ${idLojaFirehub}.`);
          return res.status(200).json({ ok: true, store: daMesmaLoja.store, storeName: conta.store_name || daMesmaLoja.store, email });
        }
        return res.status(409).json({ contaExiste: true, error: `O e-mail ${email} já tem conta no FireCheck. Para ligar, confirme uma vez a senha do FireCheck no quadro "Conectar o FireCheck", acima.` });
      }
      const { rows: ligada } = await pool.query('SELECT store FROM integracao_firehub WHERE firehub_loja_id = $1 LIMIT 1', [idLojaFirehub]);
      if (ligada.length > 0) return res.status(409).json({ error: 'Esta loja do FireHub já está conectada a um FireCheck.' });

      const nomeDaLoja = String(m.loja || '').trim().slice(0, 200) || 'Minha loja';
      const hash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
      const store = await gerarChaveDeLoja(nomeDaLoja);
      try {
        await pool.query(
          `INSERT INTO users (name, email, password, role, store, store_name, status, cobranca_firehub, firehub_motivo, checklists_active, ponto_active)
           VALUES ($1, $2, $3, 'admin', $4, $5, 'blocked', TRUE, 'desligado', FALSE, FALSE)`,
          [nomeDaLoja, email, hash, store, nomeDaLoja]
        );
      } catch (e) {
        if (e.code === '23505') return res.status(409).json({ contaExiste: true, error: `O e-mail ${email} já tem conta no FireCheck. Conecte com a senha dela.` });
        throw e;
      }
      await pool.query(
        `INSERT INTO integracao_firehub (store, firehub_loja_id, firehub_loja_nome, chave, url, conectado_por)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [store, idLojaFirehub, nomeDaLoja, chave, urlFirehub, email]
      );
      console.log(`[FireHub] conta "${store}" (${email}) criada pelo FireHub para a loja ${idLojaFirehub}.`);
      return res.status(200).json({ ok: true, store, storeName: nomeDaLoja, email });
    }

    // link-de-entrada: o servidor do FireHub pede o bilhete do "Abrir o
    // FireCheck" (chave da ligação no Bearer). O bilhete leva a marca da última
    // leitura do FireHub (firehub_sincronizado_em) do dono; /firehub/entrar
    // troca a marca ao usar, e o mesmo bilhete não entra duas vezes.
    if (url.includes('/api/integracoes/firehub/link-de-entrada')) {
      if (method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
      const chave = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
      if (chave.length < 32) return res.status(401).json({ error: 'Chave ausente ou inválida.' });
      const { rows: integ } = await pool.query('SELECT store FROM integracao_firehub WHERE chave = $1 LIMIT 1', [chave]);
      if (integ.length === 0) return res.status(401).json({ error: 'Ligação não encontrada.' });
      const { rows: donos } = await pool.query(
        "SELECT id, firehub_sincronizado_em::text AS marca FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role = 'admin' LIMIT 1",
        [integ[0].store]
      );
      if (!donos[0]) return res.status(404).json({ error: 'A conta do FireCheck desta ligação não existe mais.' });
      const bilhete = jwt.sign({ id: donos[0].id, marca: donos[0].marca }, SEGREDO_DA_ENTRADA_PELO_FIREHUB, { expiresIn: '2m' });
      return res.status(200).json({ ok: true, bilhete });
    }

    // entrar: o navegador troca o bilhete pelo login do dono, com a mesma
    // régua do login com senha (concluirLogin: relê o FireHub, conta parada
    // não entra).
    if (url.includes('/api/integracoes/firehub/entrar')) {
      if (method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
      const vencido = { status: 'error', error: 'Este link do FireHub já foi usado ou venceu. Volte ao painel do FireHub e clique em "Abrir o FireCheck" de novo.' };
      let p;
      try { p = jwt.verify(String((req.body || {}).bilhete || ''), SEGREDO_DA_ENTRADA_PELO_FIREHUB); } catch { return res.status(401).json(vencido); }
      // Uso único: só passa quem ainda tem a marca de quando o bilhete saiu.
      const { rows: [user] } = await pool.query(
        `UPDATE users SET firehub_sincronizado_em = NOW()
          WHERE id = $1 AND role = 'admin' AND firehub_sincronizado_em::text IS NOT DISTINCT FROM $2
          RETURNING *`,
        [p.id, p.marca ?? null]
      );
      if (!user) return res.status(401).json(vencido);
      const saida = await concluirLogin(user);
      if (saida.status === 200) console.log(`[FireHub] ${user.email} entrou pelo painel do FireHub.`);
      return res.status(saida.status).json(saida.corpo);
    }

    // conta: o FireHub confere, antes de ligar um módulo, se ele já é pago
    // pela Cakto (pagaria duas vezes). Mesma régua do código de ativação.
    if (url.includes('/api/integracoes/firehub/conta')) {
      if (method !== 'GET') return res.status(405).json({ error: 'Método não permitido.' });
      const chave = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
      if (chave.length < 32) return res.status(401).json({ error: 'Chave ausente ou inválida.' });
      const { rows: integ } = await pool.query('SELECT store FROM integracao_firehub WHERE chave = $1 LIMIT 1', [chave]);
      if (integ.length === 0) return res.status(401).json({ error: 'Ligação não encontrada.' });
      const { rows: donos } = await pool.query(
        "SELECT * FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master') ORDER BY (role = 'admin') DESC LIMIT 1",
        [integ[0].store]
      );
      const dono = donos[0];
      if (!dono) return res.status(404).json({ error: 'A conta do FireCheck desta ligação não existe mais.' });
      const pelaCakto = (produto) => !dono.cobranca_firehub && codigoNaConta(dono, produto, 0).caktoDoMesmo;
      return res.status(200).json({
        ok: true, store: dono.store, email: dono.email, status: dono.status,
        cakto: { checklists: pelaCakto('checklists'), ponto: pelaCakto('ponto') },
      });
    }

    // sincronizar: o FireHub avisa que algo mudou lá; daqui se relê na hora.
    if (url.includes('/api/integracoes/firehub/sincronizar')) {
      if (method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
      const chave = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
      if (chave.length < 32) return res.status(401).json({ error: 'Chave ausente ou inválida.' });
      const { rows: integ } = await pool.query('SELECT store FROM integracao_firehub WHERE chave = $1 LIMIT 1', [chave]);
      if (integ.length === 0) return res.status(401).json({ error: 'Ligação não encontrada.' });
      const status = await sincronizarComFirehub(integ[0].store);
      return res.status(200).json({ ok: true, status });
    }

    if (url.includes('/api/integracoes/firehub/conectar')) {
      if (method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
      const { email, senha, firehubLojaId, firehubLojaNome, chave, urlDoFirehub } = req.body || {};

      if (!email || !senha) return res.status(400).json({ error: 'E-mail e senha do FireCheck são obrigatórios.' });
      const idLojaFirehub = firehubLojaId != null ? String(firehubLojaId).trim() : '';
      if (!idLojaFirehub) return res.status(400).json({ error: 'firehubLojaId é obrigatório.' });
      if (typeof chave !== 'string' || chave.length < 32 || chave.length > 1000) {
        return res.status(400).json({ error: 'chave inválida: precisa ser um texto de 32 caracteres ou mais.' });
      }
      const urlFirehub = urlDoFirehubPermitida(urlDoFirehub);
      if (!urlFirehub) return res.status(400).json({ error: 'urlDoFirehub não permitida.' });
      const nomeLojaFirehub = firehubLojaNome != null ? String(firehubLojaNome).trim().slice(0, 200) || null : null;

      // Mesmo freio de força bruta do login: este endpoint também responde
      // "senha certa / senha errada", e as falhas contam na mesma conta.
      const rlKey = rateLimitKey(origemDaRequisicao(req), email);
      if (!checkRateLimit(rlKey)) {
        const minutos = Math.max(1, Math.ceil(segundosDeEspera(rlKey) / 60));
        return res.status(429).json({ error: `Muitas tentativas com este e-mail. Aguarde ${minutos} minuto(s) e tente de novo.` });
      }

      const { rows: achados } = await pool.query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [String(email).trim()]);
      const user = achados[0];
      let senhaConfere = false;
      if (user && user.password) {
        if (user.password.startsWith('$2')) {
          senhaConfere = await bcrypt.compare(String(senha), user.password);
        } else {
          // Senha legada em texto puro: mesma migração que o login faz.
          senhaConfere = String(senha) === user.password;
          if (senhaConfere) {
            const hash = await bcrypt.hash(String(senha), 12);
            await pool.query('UPDATE users SET password = $1 WHERE id = $2', [hash, user.id]);
          }
        }
      }
      if (!senhaConfere) {
        registerLoginFailure(rlKey);
        return res.status(401).json({ error: 'E-mail ou senha do FireCheck incorretos.' });
      }
      limparFreioDaConta(rlKey);

      // Conta vencida ou bloqueada também conecta quando o dono vai ligar o
      // módulo pelo boleto do FireHub: é exatamente para voltar a funcionar.
      const parada = await motivoDeContaParada(user);
      if (parada && (req.body || {}).paraLigarModulo !== true) return res.status(403).json({ error: parada });

      if (!['admin', 'master', 'gestor'].includes(user.role)) {
        return res.status(403).json({ error: 'Só o dono ou gestor do FireCheck pode conectar' });
      }
      if (!user.store) return res.status(400).json({ error: 'Esta conta do FireCheck não está ligada a nenhuma loja.' });

      // A chave da linha é a grafia que já está lá, se a loja já tiver ligação;
      // senão, a do cadastro de quem está conectando.
      const atual = await integracaoFirehubDaLoja(user.store);
      if (atual && String(atual.firehub_loja_id) !== idLojaFirehub) {
        return res.status(409).json({
          error: `Este FireCheck já está conectado à loja ${atual.firehub_loja_nome || atual.firehub_loja_id} do FireHub. Desconecte lá antes.`,
        });
      }
      const store = atual ? atual.store : user.store;

      // Reconectar a mesma loja do FireHub troca a chave e mantém a data da
      // ligação. O WHERE do ON CONFLICT segura a corrida de duas lojas do
      // FireHub conectando ao mesmo tempo: a segunda não sobrescreve a primeira.
      const { rows: gravada } = await pool.query(
        `INSERT INTO integracao_firehub (store, firehub_loja_id, firehub_loja_nome, chave, url, conectado_por)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (store) DO UPDATE
            SET firehub_loja_nome = EXCLUDED.firehub_loja_nome,
                chave = EXCLUDED.chave,
                url = EXCLUDED.url,
                conectado_por = EXCLUDED.conectado_por
          WHERE integracao_firehub.firehub_loja_id = EXCLUDED.firehub_loja_id
         RETURNING store`,
        [store, idLojaFirehub, nomeLojaFirehub, chave, urlFirehub, user.email]
      );
      if (gravada.length === 0) {
        const outra = await integracaoFirehubDaLoja(store);
        return res.status(409).json({
          error: `Este FireCheck já está conectado à loja ${(outra && (outra.firehub_loja_nome || outra.firehub_loja_id)) || 'outra'} do FireHub. Desconecte lá antes.`,
        });
      }

      // Uma loja do FireHub conversa com UM FireCheck. Se ela estava ligada a
      // outra loja daqui, aquela ligação ficou velha (a chave dela o FireHub já
      // trocou) e só serviria para mostrar "vai para o FireHub" numa loja cujos
      // descartes não chegam mais lá.
      await pool.query(
        'DELETE FROM integracao_firehub WHERE firehub_loja_id = $1 AND LOWER(TRIM(store)) <> LOWER(TRIM($2))',
        [idLojaFirehub, store]
      );

      const { rows: donoDaLoja } = await pool.query(
        `SELECT COALESCE(NULLIF(TRIM(store_name), ''), store) AS nome
           FROM users
          WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master')
          ORDER BY (role = 'admin') DESC
          LIMIT 1`,
        [store]
      );
      const storeName = donoDaLoja[0]?.nome || user.store_name || store;

      console.log(`[FireHub] loja "${store}" conectada à loja ${idLojaFirehub} (${nomeLojaFirehub || 'sem nome'}) do FireHub por ${user.email}`);
      return res.status(200).json({ ok: true, store, storeName, email: user.email });
    }

    if (url.includes('/api/integracoes/firehub/desconectar')) {
      if (method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });
      const chave = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
      if (chave.length < 32) return res.status(401).json({ error: 'Chave ausente ou inválida.' });
      const { rows: desfeitas } = await pool.query('DELETE FROM integracao_firehub WHERE chave = $1 RETURNING store', [chave]);
      if (desfeitas.length > 0) console.log(`[FireHub] ${desfeitas.length} ligação(ões) desfeita(s) pelo FireHub.`);
      // Conta que o FireHub pagava: sem a ligação, ninguém mais diz o que está pago.
      for (const d of desfeitas) await bloquearSemFirehub(d.store, 'desconectado');
      // Idempotente: sem ligação com esta chave também é sucesso.
      return res.status(200).json({ ok: true });
    }

    // As duas abaixo são das telas do FireCheck, com o token de sempre.
    if (url.includes('/api/integracoes/firehub/status')) {
      if (method !== 'GET') return res.status(405).json({ error: 'Método não permitido.' });
      const autor = await autenticarComLojaAtual(req);
      if (!autor) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      const loja = autor.role === 'master' ? await lojaCanonica(searchParams.get('store') || autor.store) : autor.store;
      try {
        const integ = await integracaoFirehubDaLoja(loja);
        return res.status(200).json({
          conectado: !!integ,
          firehubLojaNome: integ ? (integ.firehub_loja_nome || null) : null,
          conectadoEm: integ ? integ.conectado_em : null,
        });
      } catch (e) {
        console.error('[FireHub] falha ao ler a ligação:', e.message);
        return res.status(200).json({ conectado: false, firehubLojaNome: null, conectadoEm: null });
      }
    }

    if (url.includes('/api/integracoes/firehub/itens')) {
      if (method !== 'GET') return res.status(405).json({ error: 'Método não permitido.' });
      const autor = await autenticarComLojaAtual(req);
      if (!autor) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      const loja = autor.role === 'master' ? await lojaCanonica(searchParams.get('store') || autor.store) : autor.store;
      try {
        const integ = await integracaoFirehubDaLoja(loja);
        if (!integ) return res.status(200).json({ itens: [] });
        const resp = await fetch(`${integ.url}/api/integracoes/firecheck/itens`, {
          headers: { Authorization: `Bearer ${integ.chave}` },
          signal: AbortSignal.timeout(4000),
        });
        if (!resp.ok) {
          console.warn(`[FireHub] itens da loja "${loja}": HTTP ${resp.status}`);
          return res.status(200).json({ itens: [] });
        }
        const dados = await resp.json().catch(() => null);
        return res.status(200).json({ itens: Array.isArray(dados?.itens) ? dados.itens : [] });
      } catch (e) {
        console.warn(`[FireHub] itens da loja "${loja}" indisponíveis:`, e.message);
        return res.status(200).json({ itens: [] });
      }
    }

    // ── Ocorrências e descartes ────────────────────────────────────────────────
    if (url.includes('/api/ocorrencias')) {
      const autorOc = await autenticarComLojaAtual(req);
      if (!autorOc) return res.status(401).json({ error: 'Token inválido ou ausente.' });

      if (method === 'POST') {
        const { tipo, descricao, photo, item, quantidade, unidade, valorEstimado, motivo } = req.body;
        const ehDescarte = String(tipo || '').toLowerCase() === 'descarte';

        // Um registro sem conteúdo não avisa nada a ninguém e ainda dispara
        // WhatsApp: para descarte basta o item, para ocorrência basta o relato.
        const temConteudo = ehDescarte ? !!String(item || '').trim() : !!String(descricao || '').trim();
        if (!temConteudo) {
          return res.status(400).json({
            error: ehDescarte ? 'Diga qual item foi descartado.' : 'Escreva o que aconteceu.',
          });
        }

        // A loja sai do cadastro de quem está registrando, nunca do corpo.
        const lojaDoRegistro = autorOc.role === 'master' ? await lojaCanonica(req.body.store || autorOc.store) : autorOc.store;

        let fotoFinal = photo || null;
        if (fotoFinal && typeof fotoFinal === 'string' && fotoFinal.startsWith('data:image')) {
          try {
            fotoFinal = await uploadImage(fotoFinal, `ocorrencias/${lojaDoRegistro}`);
          } catch (upErr) {
            // Foto é opcional: se o upload falhar, o relato não pode ser perdido.
            console.error('[Ocorrência] Falha ao subir a foto:', upErr.message);
            fotoFinal = null;
          }
        }

        const { rows: quem } = await pool.query('SELECT name FROM users WHERE id = $1', [autorOc.id]);
        const nomeAutor = quem[0]?.name || autorOc.email || 'Colaborador';

        const { rows } = await pool.query(
          `INSERT INTO ocorrencias (store, tipo, employee_name, employee_id, descricao, photo, item, quantidade, unidade, valor_estimado, motivo)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
          [
            lojaDoRegistro,
            ehDescarte ? 'descarte' : 'ocorrencia',
            nomeAutor,
            autorOc.id,
            descricao || null,
            fotoFinal,
            ehDescarte ? (item || null) : null,
            ehDescarte ? (quantidade != null ? String(quantidade) : null) : null,
            ehDescarte ? (unidade || null) : null,
            ehDescarte && valorEstimado !== '' && valorEstimado != null && Number.isFinite(Number(String(valorEstimado).replace(',', '.'))) ? Number(String(valorEstimado).replace(',', '.')) : null,
            ehDescarte ? (motivo || null) : null,
          ]
        );

        // Espera até quatro segundos pelo aviso. Antes não esperava nada, com a
        // justificativa de não segurar a tela — mas numa função serverless o
        // envio pendente morre junto com a resposta, e o registro do freezer
        // quebrado ficava no banco sem ninguém ser avisado. O registro já está
        // gravado de qualquer forma; o teto garante que a tela solta.
        //
        // O descarte de loja ligada ao FireHub segue para lá no mesmo teto, em
        // paralelo com o aviso. Falhar ali não desfaz nada aqui: o resultado fica
        // em firehub_status e o próximo descarte da loja reenvia.
        await comTeto(
          Promise.all([
            avisarOcorrencia(lojaDoRegistro, rows[0])
              .catch(e => console.error('[Ocorrência] aviso falhou:', e.message)),
            ehDescarte
              ? sincronizarDescartesComFirehub(lojaDoRegistro, rows[0].id)
                  .catch(e => console.error('[FireHub] envio do descarte falhou:', e.message))
              : null,
          ]),
          4000,
          'Ocorrência',
        );

        return res.status(200).json({ success: true, ocorrencia: rows[0] });
      }

      if (method === 'GET') {
        const lojaConsulta = autorOc.role === 'master' ? (searchParams.get('store') || null) : autorOc.store;
        const tipoFiltro = searchParams.get('tipo');

        // O painel manda o mesmo ?start=&end= que usa nas outras abas.
        const inicio = searchParams.get('start');
        const fim = searchParams.get('end');

        const condicoes = [];
        const valores = [];
        if (lojaConsulta) { valores.push(lojaConsulta); condicoes.push(`LOWER(TRIM(store)) = LOWER(TRIM($${valores.length}))`); }
        if (tipoFiltro === 'descarte' || tipoFiltro === 'ocorrencia') { valores.push(tipoFiltro); condicoes.push(`tipo = $${valores.length}`); }
        // ocorrencias.created_at guarda a hora de PAREDE de São Paulo (e não UTC,
        // como checklist_submissions): o corte do dia é 00:00–23:59 do próprio
        // dia. Com o corte em UTC (03:00), o que acontece de 00:00 às 02:59
        // aparecia no dia anterior e sumia do dia certo.
        if (inicio) { valores.push(inicio + ' 00:00:00'); condicoes.push(`created_at >= $${valores.length}`); }
        if (fim) { valores.push(fim + ' 23:59:59.999'); condicoes.push(`created_at <= $${valores.length}`); }

        const { rows } = await pool.query(
          `SELECT * FROM ocorrencias ${condicoes.length ? 'WHERE ' + condicoes.join(' AND ') : ''} ORDER BY created_at DESC LIMIT 200`,
          valores
        );
        return res.status(200).json(rows);
      }

      if (method === 'DELETE') {
        const m = url.match(/\/api\/ocorrencias\/(\d+)/);
        if (!m) return res.status(400).json({ error: 'Informe qual registro remover.' });
        if (!['admin', 'master', 'gestor'].includes(autorOc.role)) {
          return res.status(403).json({ error: 'Somente quem administra pode remover registros.' });
        }
        // O WHERE leva a loja junto: só por id, um id sequencial alcançaria o
        // registro de outro cliente.
        const filtroLoja = autorOc.role === 'master' ? '' : 'AND LOWER(TRIM(store)) = LOWER(TRIM($2))';
        const params = autorOc.role === 'master' ? [m[1]] : [m[1], autorOc.store];
        await pool.query(`DELETE FROM ocorrencias WHERE id = $1 ${filtroLoja}`, params);
        return res.status(200).json({ success: true });
      }

      return res.status(405).json({ error: 'Método não permitido.' });
    }

    // ── Teste da IA na página de vendas (Douglas 11/12/2026) ─────────────────
    // O visitante escreve a tarefa, tira uma foto e vê a mesma conferência que a
    // equipe dele vai ter (conferirFotosComIa). Rota aberta, então: 5 testes por IP
    // por hora e 300 por dia no total, para não virar moedor da chave do Gemini. A foto
    // não é guardada; a linha em testes_da_ia é o que o painel conta por dia.
    if (url.includes('/api/teste-da-ia') && method === 'POST') {
      const tarefa = String(req.body?.tarefa || '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 200);
      const foto = String(req.body?.foto || '');
      const sessionId = String(req.body?.sessionId || '').slice(0, 64) || null;
      if (tarefa.length < 4) return res.status(400).json({ error: 'Escreva a tarefa antes da foto.' });
      if (!/^data:image\/(jpeg|png|webp);base64,/.test(foto) || foto.length > 4_000_000) return res.status(400).json({ error: 'Foto inválida. Tire outra.' });
      const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
      if (!apiKey) return res.status(503).json({ error: 'O teste está fora do ar agora. Tente em alguns minutos.' });
      const ip = origemDaRequisicao(req).slice(0, 64);
      await pool.query(`CREATE TABLE IF NOT EXISTS testes_da_ia (
        id SERIAL PRIMARY KEY, session_id VARCHAR(64), ip VARCHAR(64), tarefa VARCHAR(200),
        resultado VARCHAR(20), mensagem TEXT,
        created_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo'))`);
      const { rows: [uso] } = await pool.query(`
        SELECT COUNT(*) FILTER (WHERE ip = $1 AND created_at > (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '1 hour')::int AS do_ip,
               COUNT(*) FILTER (WHERE created_at::date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date)::int AS do_dia
          FROM testes_da_ia`, [ip]);
      if (uso.do_ip >= 5 || uso.do_dia >= 300) return res.status(429).json({ error: 'Você já testou bastante por agora. Tente de novo daqui a pouco.' });
      try {
        const model = new GoogleGenerativeAI(apiKey).getGenerativeModel({ model: 'gemini-2.5-flash' });
        const { resultado, mensagem } = await conferirFotosComIa(model, tarefa, '', { resposta: 'marcou como FEITA', nFotos: 1 },
          [{ inlineData: { data: foto.split(',')[1], mimeType: foto.slice(5, foto.indexOf(';')) } }]);
        await pool.query('INSERT INTO testes_da_ia (session_id, ip, tarefa, resultado, mensagem) VALUES ($1, $2, $3, $4, $5)',
          [sessionId, ip, tarefa, resultado, String(mensagem || '').slice(0, 500)]);
        return res.status(200).json({ resultado, mensagem });
      } catch (e) {
        console.error('[teste-da-ia]', e.message);
        return res.status(502).json({ error: 'A IA não respondeu agora. Tente de novo.' });
      }
    }

    if (url.includes('/api/audit')) {
      if (method === 'POST') {
        // ── Conferência de UMA foto, na hora ────────────────────────────────
        // Esta rota existia pronta e nenhuma tela a chamava. Agora ela é o que o
        // funcionário vê enquanto preenche o checklist, então mudam três coisas:
        //
        // 1. Passa a exigir login. Analisar imagem custa dinheiro e a chave já
        //    vazou uma vez neste projeto; aberta, era um moedor de cota grátis.
        //
        // 2. Aceita o critério escrito pelo gestor. Sem ele a IA só tem a frase
        //    da tarefa — "Limpar a bancada" — e julga por conta própria o que
        //    conta como limpo. Reprovação assim é chute, e aqui o chute vai
        //    aparecer na cara de quem fez o trabalho.
        //
        // 3. Deixa de responder no vocabulário aprovado/reprovado. Errar
        //    aprovando deixa passar uma sujeira; errar reprovando acusa alguém
        //    que fez o serviço certo, e neste fluxo ainda registra para o chefe
        //    que a pessoa "enviou sabendo". Os custos não são simétricos, então
        //    a dúvida tem nome próprio: `nao_conferido` não acusa ninguém, não
        //    trava o envio e cai na auditoria de fundo que já existe.
        const autorAudit = await autenticarComLojaAtual(req);
        if (!autorAudit) return res.status(401).json({ error: 'Token inválido ou ausente.' });

        const { taskId, taskText, photoBase64, criteria } = req.body;
        // A resposta do funcionário (sim/não, quantidade, opção), montada aqui a
        // partir de tipo e valor da tarefa, como na auditoria de fundo.
        const resposta = respostaDoFuncionario(req.body.tarefa);
        // photosBase64: todas as fotos da tarefa (o app manda desde 11/12/2026);
        // photoBase64 sozinho é o app antigo, que ainda está nos celulares.
        const fotosDaTarefa = (Array.isArray(req.body.photosBase64) ? req.body.photosBase64 : [photoBase64])
          .filter(f => typeof f === 'string' && f).slice(0, 4);

        if (!fotosDaTarefa.length) {
          return res.status(200).json({ resultado: 'nao_conferido', mensagem: 'Sem foto para conferir.', approved: true });
        }

        const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;

        if (!apiKey) {
          // Sem chave, a conferência não existe — e não existir nunca pode virar
          // acusação. Segue como não conferido.
          return res.status(200).json({
            resultado: 'nao_conferido',
            mensagem: 'A conferência automática está indisponível no momento.',
            approved: true,
          });
        }

        let retries = 2;
        let lastError = '';

        while (retries > 0) {
          try {
            const genAI = new GoogleGenerativeAI(apiKey);
            const model = genAI.getGenerativeModel({
              model: "gemini-2.5-flash",
              safetySettings: [
                { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
                { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
                { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
                { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
              ]
            });

            // A régua é a mesma da auditoria de fundo (promptDaConferencia).
            const { resultado, mensagem, confianca } = await conferirFotosComIa(model, taskText, criteria, {
              resposta,
              nFotos: fotosDaTarefa.length,
              naoFeita: req.body.tarefa?.type === 'boolean' && req.body.tarefa?.done === false,
            }, fotosDaTarefa.map(f => ({ inlineData: { data: f.split(',')[1] || f, mimeType: "image/jpeg" } })));

            return res.status(200).json({
              taskId,
              resultado,
              mensagem,
              confianca: confianca || 'media',
              // Mantido para quem ainda leia o formato antigo.
              approved: resultado !== 'reprovado',
              message: mensagem,
            });

          } catch (error) {
            lastError = error.message || 'Erro desconhecido';
            retries--;
            if (retries === 0) {
              console.error('Falha definitiva na auditoria SDK:', error);
              // Falha de infraestrutura não é falha do funcionário: antes isto
              // voltava como approved:false, ou seja, a tela diria que ele errou
              // porque o Gemini estava fora do ar.
              return res.status(200).json({
                taskId,
                resultado: 'nao_conferido',
                mensagem: 'Não deu para conferir agora. Sua foto foi mantida.',
                confianca: 'baixa',
                approved: true,
                message: 'Não deu para conferir agora.',
              });
            }
          }
        }
      }
    }
    // --- Tracking Endpoints ---
    if (url.includes('/api/ping')) {
      const clientIp = ipDoVisitante(req);
      const userAgent = req.headers['user-agent'] || '';
      const isMobile = /mobile|android|iphone|ipad|phone/i.test(userAgent);
      const deviceType = isMobile ? 'mobile' : 'desktop';

      await pool.query('INSERT INTO live_pings (ip, last_ping, device_type) VALUES ($1, NOW(), $2) ON CONFLICT (ip) DO UPDATE SET last_ping = NOW(), device_type = $2', [clientIp, deviceType]);
      await pool.query("INSERT INTO site_visits (ip, visit_date, device_type) VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date, $2) ON CONFLICT (ip, visit_date) DO NOTHING", [clientIp, deviceType]);
      return res.status(200).json({ success: true });
    }

    if (url.includes('/api/track-video')) {
      if (method === 'POST') {
        const clientIp = ipDoVisitante(req);
        await pool.query("INSERT INTO video_plays (ip, play_date) VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date) ON CONFLICT (ip, play_date) DO NOTHING", [clientIp]);
        return res.status(200).json({ success: true });
      }
    }

    if (url.includes('/api/track-quiz-video')) {
      if (method === 'POST') {
        const clientIp = ipDoVisitante(req);
        await pool.query("INSERT INTO quiz_video_plays (ip, play_date) VALUES ($1, (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date) ON CONFLICT (ip, play_date) DO NOTHING", [clientIp]);
        return res.status(200).json({ success: true });
      }
    }

    if (url.includes('/api/live-visitors')) {
      // Painel do suporte: o número de visitantes do site não é de nenhum cliente.
      const quemVe = await autenticarComLojaAtual(req);
      if (!quemVe) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      if (quemVe.role !== 'master') return res.status(403).json({ error: 'Sem permissão para esta ação.' });
      await pool.query(`DELETE FROM live_pings WHERE last_ping < NOW() - INTERVAL '30 seconds'`);
      const { rows: live } = await pool.query("SELECT COUNT(*) FROM live_pings");
      const { rows: today } = await pool.query("SELECT COUNT(*) FROM site_visits WHERE visit_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date");
      const { rows: todayMobile } = await pool.query("SELECT COUNT(*) FROM site_visits WHERE visit_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date AND device_type = 'mobile'");
      const { rows: todayDesktop } = await pool.query("SELECT COUNT(*) FROM site_visits WHERE visit_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date AND device_type = 'desktop'");
      const { rows: video } = await pool.query("SELECT COUNT(*) FROM video_plays WHERE play_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date");
      return res.status(200).json({
        visitors: parseInt(live[0].count),
        today: parseInt(today[0].count),
        todayMobile: parseInt(todayMobile[0].count),
        todayDesktop: parseInt(todayDesktop[0].count),
        videoPlays: parseInt(video[0].count)
      });
    }
    // --- Quiz Analytics ---
    if (url.includes('/api/track-quiz')) {
      if (method === 'POST') {
        const { sessionId, step, q1, q2, q3, q4, completed, clickedCta, clickedButton, checkoutPlan } = req.body;
        // Anúncio de onde a visita veio (utm_content do link do Meta = nome do anúncio).
        const anuncio = String(req.body.anuncio || '').replace(/\p{Cc}/gu, '').trim().slice(0, 150) || null;
        const clientIp = ipDoVisitante(req);
        const planoDoCheckout = /^[a-z0-9_]{3,40}$/.test(String(checkoutPlan || '')) ? String(checkoutPlan) : null;
        const botao = String(clickedButton || '');
        const viuPlanos = !!planoDoCheckout || /ver planos|assinar/i.test(botao);
        const chamouNoZap = /whatsapp|consultor/i.test(botao);
        // Vídeo da página: o clicked_button guarda só o último clique, então play e fim têm coluna própria.
        const deuPlay = /^video_(play|fim)$/.test(botao);
        const viuAteOFim = botao === 'video_fim';

        await pool.query(`
          INSERT INTO quiz_responses (session_id, ip, last_step, q1_answer, q2_answer, q3_answer, q4_answer, completed, clicked_cta, clicked_button, checkout_plan, clicou_planos, clicou_whatsapp, anuncio, deu_play, video_ate_o_fim)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
          ON CONFLICT (session_id) DO UPDATE SET
            checkout_plan = COALESCE($11, quiz_responses.checkout_plan),
            anuncio = COALESCE(quiz_responses.anuncio, $14),
            deu_play = COALESCE(quiz_responses.deu_play, FALSE) OR $15,
            video_ate_o_fim = COALESCE(quiz_responses.video_ate_o_fim, FALSE) OR $16,
            clicou_planos = COALESCE(quiz_responses.clicou_planos, FALSE) OR $12,
            clicou_whatsapp = COALESCE(quiz_responses.clicou_whatsapp, FALSE) OR $13,
            last_updated_at = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo'),
            last_step = $3,
            q1_answer = COALESCE($4, quiz_responses.q1_answer),
            q2_answer = COALESCE($5, quiz_responses.q2_answer),
            q3_answer = COALESCE($6, quiz_responses.q3_answer),
            q4_answer = COALESCE($7, quiz_responses.q4_answer),
            completed = $8,
            clicked_cta = COALESCE($9, quiz_responses.clicked_cta),
            clicked_button = COALESCE($10, quiz_responses.clicked_button)
        `, [sessionId, clientIp, step, q1, q2, q3, q4, completed, clickedCta, clickedButton, planoDoCheckout, viuPlanos, chamouNoZap, anuncio, deuPlay, viuAteOFim]);

        return res.status(200).json({ success: true });
      }
    }

    // ── Conversão do site (painel Master, 21/11/2026) ─────────────────────
    //   GET /api/conversao-do-site?de=AAAA-MM-DD&ate=AAAA-MM-DD  (dias de São Paulo)
    // Funil: acessos → ficaram 10 s ou mais → viram os planos → foram ao checkout
    // (o "Assinar" leva direto à Cakto) → compraram (webhook da Cakto, webhook_logs).
    if (url.includes('/api/conversao-do-site')) {
      // O painel da Precificação, no FireHub, também lê estes números (aba FireCheck, 09/12/2026).
      // Ele manda um passe de 60 s assinado com o segredo dele; quem confere o passe é o
      // próprio FireHub (endereço fixo), então não existe chave nova guardada aqui.
      const passe = String(req.headers['x-passe-do-firehub'] || '');
      let doPainelFirehub = false;
      if (/^\d{10,13}\.[a-f0-9]{64}$/.test(passe)) {
        try {
          const r = await fetch('https://firehubfood.com.br/api/painel-precificacao/passe', {
            headers: { 'x-passe-do-firehub': passe }, signal: AbortSignal.timeout(5000),
          });
          doPainelFirehub = r.ok && (await r.json())?.ok === true;
        } catch { doPainelFirehub = false; }
      }
      if (!doPainelFirehub) {
        const quemVe = await autenticarComLojaAtual(req);
        if (!quemVe) return res.status(401).json({ error: 'Token inválido ou ausente.' });
        if (quemVe.role !== 'master') return res.status(403).json({ error: 'Sem permissão para esta ação.' });
      }
      const diaSP = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      const hojeSP = diaSP(Date.now());
      const dia = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : hojeSP);
      let de = dia(searchParams.get('de')), ate = dia(searchParams.get('ate'));
      if (de > ate) [de, ate] = [ate, de];

      // Visitas: created_at já é hora de São Paulo (default da tabela).
      const { rows: visitas } = await pool.query(`
        SELECT EXTRACT(EPOCH FROM (last_updated_at - created_at))::int AS seg,
               clicked_button, checkout_plan, clicou_planos, clicou_whatsapp, anuncio, deu_play, video_ate_o_fim,
               to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') || '-03:00' AS quando,
               (last_updated_at >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '2 minutes') AS agora
          FROM quiz_responses
         WHERE last_step = 0 AND created_at::date BETWEEN $1::date AND $2::date
         ORDER BY created_at DESC
      `, [de, ate]);
      // Planos: o "Assinar" guarda plano_ciclo. Antes disso só havia o nome do botão
      // (sem o ciclo): esses cliques entram como "_sem_ciclo".
      const planoDaVisita = (v) => v.checkout_plan
        || (/até 10 pessoas: assinar/i.test(v.clicked_button || '') ? 'checklists10_sem_ciclo'
          : /até 30 pessoas: assinar/i.test(v.clicked_button || '') ? 'checklists_sem_ciclo' : null);
      // Quem clicou em algo é gente, mesmo saindo antes de 10 s (o Assinar sai da página na hora).
      const ficaram = visitas.filter(v => v.seg >= 10 || planoDaVisita(v) || v.clicou_planos || v.clicou_whatsapp || v.clicked_button);
      const tempos = ficaram.map(v => Math.min(v.seg, 7200));
      // Pedido do Douglas (09/12): o painel da Precificação mostra quem está na página agora, a mediana do tempo e as últimas visitas.
      const ordenados = [...tempos].sort((a, b) => a - b);
      const meio = Math.floor(ordenados.length / 2);
      const tempoMedianaSeg = !ordenados.length ? 0 : ordenados.length % 2 ? ordenados[meio] : Math.round((ordenados[meio - 1] + ordenados[meio]) / 2);
      const noSiteAgora = visitas.filter(v => v.agora).length;
      const ultimasVisitas = visitas.slice(0, 80).map(v => ({
        quando: v.quando, seg: Math.min(Math.max(v.seg, 0), 7200), anuncio: v.anuncio || null,
        play: !!(v.deu_play || /^video_(play|fim)$/.test(v.clicked_button || '')), fim: !!v.video_ate_o_fim,
        planos: !!(v.clicou_planos || v.checkout_plan), checkout: !!v.checkout_plan, zap: !!v.clicou_whatsapp,
      }));
      const porPlano = {};
      const linha = (k) => (porPlano[k] ||= { cliques: 0, compras: 0, valor: 0 });
      // Por anúncio: o nome vem do utm_content (visitas) e da URL do checkout gravada pela Cakto (compras).
      const SEM_ANUNCIO = 'Sem anúncio (direto, Google, orgânico)';
      const porAnuncio = {};
      // O utm_content chega às vezes ainda codificado ("AD1+%E2%80%94+V+Fez+mesmo"): decodifica para juntar com o nome.
      const nomeDoAnuncio = (k) => { if (!k) return null; try { return decodeURIComponent(String(k).replace(/\+/g, ' ')).trim(); } catch { return String(k); } };
      const doAnuncio = (k) => (porAnuncio[nomeDoAnuncio(k) || SEM_ANUNCIO] ||= { acessos: 0, checkout: 0, compras: 0, valor: 0 });
      let checkout = 0, viramPlanos = 0, whatsapp = 0, deramPlay = 0, videoAteOFim = 0;
      for (const v of visitas) {
        const p = planoDaVisita(v);
        // Antes da coluna deu_play só sobrava o play de quem não clicou em mais nada depois.
        if (v.deu_play || /^video_(play|fim)$/.test(v.clicked_button || '')) deramPlay++;
        if (v.video_ate_o_fim) videoAteOFim++;
        doAnuncio(v.anuncio).acessos++;
        if (p) { checkout++; linha(p).cliques++; doAnuncio(v.anuncio).checkout++; }
        if (p || v.clicou_planos || /ver planos/i.test(v.clicked_button || '')) viramPlanos++;
        if (v.clicou_whatsapp || /whatsapp|consultor/i.test(v.clicked_button || '')) whatsapp++;
      }

      // Compras: o que a Cakto mandou ao webhook. A tabela só existe em produção;
      // sem ela o painel mostra o funil do site e avisa que as compras não vieram.
      // A Cakto guarda a URL do checkout com as UTMs que o site repassa (comOrigem em
      // src/afiliado.js). O formato do payload varia: procura utm_content como campo
      // ("utm_content":"AD4 — ...") ou dentro de uma URL (utm_content=AD4+%E2%80%94...).
      const anuncioDaVenda = (d) => {
        const m = JSON.stringify(d).match(/utm_content(?:"\s*:\s*"|=)([^"&]+)/i);
        if (!m) return null;
        try { return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim().slice(0, 150) || null; } catch { return m[1].slice(0, 150); }
      };
      // Origem da venda: de onde veio o clique para o checkout (utm_source do link). Anúncio nosso = utm_content preenchido
      // ou utm_source de rede social; o resto é venda sem anúncio (ChatGPT, Google, indicação, link direto).
      const fonteDaVenda = (d) => {
        const m = JSON.stringify(d).match(/utm_source(?:"\s*:\s*"|=)([^"&]+)/i);
        if (!m) return null;
        try { return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim().slice(0, 60) || null; } catch { return m[1].slice(0, 60); }
      };
      const vendas = { compras: 0, valor: 0, lista: [], listaRenovacoes: [], renovacoes: 0, valorRenovacoes: 0, pixGerado: 0, abandonos: 0, recusadas: 0, reembolsos: 0 };
      let comprasOk = true;
      try {
        const dias = Math.max(2, Math.round((Date.now() - new Date(`${de}T00:00:00-03:00`).getTime()) / 86400000) + 2);
        const { rows: logs } = await pool.query(
          `SELECT id, payload, created_at FROM webhook_logs WHERE created_at > NOW() - make_interval(days => $1::int) ORDER BY id`, [dias]);
        const vistos = new Set();
        for (const l of logs) {
          let p; try { p = typeof l.payload === 'string' ? JSON.parse(l.payload) : l.payload; } catch { continue; }
          if (!p || typeof p !== 'object') continue;
          const d = (p.data && typeof p.data === 'object') ? p.data : p;
          const quando = d.paidAt || d.createdAt || l.created_at;
          const diaDaVenda = diaSP(quando);
          if (diaDaVenda < de || diaDaVenda > ate) continue;
          const evento = String(p.event || '').toLowerCase();
          const palavras = String(d.status || p.status || evento).toLowerCase().split(/[^a-z]+/).filter(Boolean);
          const tipo = /renew/.test(evento) ? 'renovacao'
            : /pix_gerado|boleto_gerado|_gerado$/.test(evento) ? 'pix'
            : /abandon/.test(evento) ? 'abandono'
            : /refus/.test(evento) ? 'recusada'
            : /refund|chargeback/.test(evento) ? 'reembolso'
            : (evento === 'purchase_approved' || (!evento && palavras.some(s => ['paid', 'approved'].includes(s)))) ? 'compra'
            : null;
          if (!tipo) continue;
          const chave = `${tipo}:${d.id || d.refId || `log${l.id}`}`;
          if (vistos.has(chave)) continue;
          vistos.add(chave);
          const valor = Number(d.amount ?? d.baseAmount ?? d.offer?.price) || 0;
          if (tipo === 'compra') {
            const nome = `${d.product?.name || ''} ${d.offer?.name || ''}`.trim();
            const n = nome.toLowerCase();
            const plano = /10 pessoas|at[eé] 10/.test(n) ? `checklists10_${n.includes('anual') ? 'anual' : 'mensal'}`
              : /firecheck|checklist/.test(n) ? `checklists_${n.includes('anual') ? 'anual' : 'mensal'}` : 'outro';
            vendas.compras++; vendas.valor += valor;
            linha(plano).compras++; linha(plano).valor += valor;
            const anuncio = anuncioDaVenda(d);
            doAnuncio(anuncio).compras++; doAnuncio(anuncio).valor += valor;
            const fonte = fonteDaVenda(d);
            const dosAnuncios = !!anuncio || /^(meta|facebook|fb|ig|instagram)/i.test(fonte || '');
            vendas.lista.push({ quando: new Date(quando).toISOString(), oferta: d.offer?.name || d.product?.name || 'Compra', plano, valor, metodo: d.paymentMethod || null, cliente: String(d.customer?.name || '').split(' ')[0] || null, anuncio, fonte, dosAnuncios });
          } else if (tipo === 'renovacao') {
            vendas.renovacoes++; vendas.valorRenovacoes += valor;
            vendas.listaRenovacoes.push({ quando: new Date(quando).toISOString(), valor, cliente: String(d.customer?.name || '').split(' ').slice(0, 2).join(' ') || null, oferta: d.offer?.name || d.product?.name || 'Renovação' });
          }
          else if (tipo === 'pix') vendas.pixGerado++;
          else if (tipo === 'abandono') vendas.abandonos++;
          else if (tipo === 'recusada') vendas.recusadas++;
          else vendas.reembolsos++;
        }
        vendas.lista.sort((a, b) => b.quando.localeCompare(a.quando));
        vendas.listaRenovacoes.sort((a, b) => b.quando.localeCompare(a.quando));
      } catch (erro) {
        comprasOk = false;
        console.warn('[CONVERSAO] webhook_logs indisponível:', erro?.message);
      }

      // Quem testou a IA com uma foto na página (POST /api/teste-da-ia), pessoas e testes.
      let testaramComFoto = 0, testesComFoto = 0;
      try {
        const { rows: [t] } = await pool.query(`
          SELECT COUNT(DISTINCT COALESCE(session_id, ip))::int AS pessoas, COUNT(*)::int AS testes
            FROM testes_da_ia WHERE created_at::date BETWEEN $1::date AND $2::date`, [de, ate]);
        testaramComFoto = t.pessoas; testesComFoto = t.testes;
      } catch { /* tabela nasce no primeiro teste */ }

      return res.status(200).json({
        testaramComFoto, testesComFoto,
        de, ate,
        acessos: visitas.length,
        ficaram: ficaram.length,
        tempoMedioSeg: tempos.length ? Math.round(tempos.reduce((a, b) => a + b, 0) / tempos.length) : 0,
        tempoMedianaSeg, noSiteAgora, ultimasVisitas,
        deramPlay, videoAteOFim, viramPlanos, checkout, whatsapp, porPlano, porAnuncio, comprasOk, ...vendas,
      });
    }

    if (url.includes('/api/quiz-stats')) {
      // Devolvia SELECT * de quiz_responses (com o IP de cada visitante) para qualquer um, sem login.
      const quemVe = await autenticarComLojaAtual(req);
      if (!quemVe) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      if (quemVe.role !== 'master') return res.status(403).json({ error: 'Sem permissão para esta ação.' });
      const { rows } = await pool.query(`
        SELECT *, 
               to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') as created_at_local,
               to_char(last_updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') as last_updated_at_local 
        FROM quiz_responses 
        ORDER BY last_updated_at DESC
      `);
      const { rows: online } = await pool.query("SELECT COUNT(*) FROM quiz_responses WHERE last_updated_at > (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '45 seconds'");
      const { rows: quizVideo } = await pool.query("SELECT COUNT(*) FROM quiz_video_plays WHERE play_date = (CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo')::date");
      return res.status(200).json({ stats: rows, online: parseInt(online[0].count), quizVideoPlays: parseInt(quizVideo[0].count) });
    }

    // --- Rastreamento Comportamental (Espião) ---
    if (url.includes('/api/track-event')) {
      if (method === 'POST') {
        const { sessionId, eventType, eventData, page, deviceType } = req.body;
        const clientIp = ipDoVisitante(req);
        // Rota pública: sem teto, qualquer um gravava megabytes por chamada.
        const dadosDoEvento = JSON.stringify(eventData);
        if (dadosDoEvento && dadosDoEvento.length > 8000) return res.status(413).json({ error: 'Evento grande demais.' });
        await pool.query(`
          INSERT INTO behavior_events (session_id, ip, event_type, event_data, page, device_type)
          VALUES ($1, $2, $3, $4, $5, $6)
        `, [sessionId, clientIp, eventType, dadosDoEvento, page, deviceType]);
        return res.status(200).json({ success: true });
      }
    }

    // ── Rosto do funcionário (o gestor cadastra, na ficha do ponto) ──────
    //   GET    /api/rostos               → { termo, funcionarios: [{ user_id, nome, ponto_modo, rosto }] }
    //   POST   /api/rostos               { userId, descritor[128], consentimento: true, modelo }
    //   DELETE /api/rostos?userId=
    //   PUT    /api/rostos/modo          { userId, modo: 'conta' | 'loja' | 'ambos' }
    // (O nome não começa com /api/ponto de propósito: aquele bloco abaixo
    // pega tudo que contém "/api/ponto".)
    if (url.includes('/api/rostos')) {
      const gestorRosto = await autenticarComLojaAtual(req);
      if (!gestorRosto) return res.status(401).json({ error: 'Token inválido ou ausente. Faça login novamente.' });
      if (!(await podeGerirPonto(gestorRosto))) return res.status(403).json({ error: 'Somente o administrador ou gestor cadastra o rosto da equipe.' });
      const store = lojaPermitida(gestorRosto, searchParams.get('store') || req.body?.store);
      if (!store) return res.status(403).json({ error: 'Você só pode mexer na equipe da sua própria loja.' });
      await garantirPontoFacial();
      const alvoDaLoja = async (id) => {
        if (!id) return null;
        const { rows } = await pool.query('SELECT id, name, store, role FROM users WHERE id = $1', [id]);
        return rows[0] && rows[0].role !== 'master' && mesmaLoja(rows[0].store, store) ? rows[0] : null;
      };

      if (method === 'GET') {
        const { rows } = await pool.query(
          `SELECT u.id AS user_id, u.name AS nome, u.ponto_modo, (u.ponto_pin_hash IS NOT NULL) AS tem_pin, r.cadastrado_em, r.cadastrado_por
             FROM users u LEFT JOIN ponto_rostos r ON r.user_id = u.id
            WHERE LOWER(TRIM(u.store)) = LOWER(TRIM($1)) AND u.role <> 'master'
            ORDER BY u.name`,
          [store]
        );
        const { rows: nomeDaLoja } = await pool.query("SELECT store_name FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role = 'admin' LIMIT 1", [store]);
        return res.status(200).json({
          termo: termoDoRosto(nomeDaLoja[0]?.store_name || store),
          funcionarios: rows.map(r => ({
            user_id: r.user_id,
            nome: r.nome,
            ponto_modo: modoDePonto(r.ponto_modo),
            pin: !!r.tem_pin,
            rosto: r.cadastrado_em ? { cadastrado_em: r.cadastrado_em, cadastrado_por: r.cadastrado_por } : null,
          })),
        });
      }

      // PIN da maquininha: POST { userId } sorteia um novo (aparece só nesta
      // resposta, para o gestor passar à pessoa); DELETE ?userId= tira.
      if (url.includes('/api/rostos/pin')) {
        const alvo = await alvoDaLoja(searchParams.get('userId') || req.body?.userId);
        if (!alvo) return res.status(404).json({ error: 'Funcionário não encontrado nesta loja.' });
        if (method === 'POST') {
          for (let tentativa = 0; tentativa < 30; tentativa++) {
            const pin = String(crypto.randomInt(0, 10000)).padStart(4, '0');
            try {
              await pool.query('UPDATE users SET ponto_pin_hash = $1 WHERE id = $2', [hashDoPin(alvo.store, pin), alvo.id]);
              return res.status(200).json({ success: true, pin });
            } catch (e) {
              if (e.code !== '23505') throw e; // PIN de um colega: sorteia outro
            }
          }
          return res.status(409).json({ error: 'Não achei um PIN livre. Tente de novo.' });
        }
        if (method === 'DELETE') {
          await pool.query('UPDATE users SET ponto_pin_hash = NULL WHERE id = $1', [alvo.id]);
          // Sem PIN e sem rosto, "só no ponto da loja" trancaria a pessoa fora.
          await pool.query("UPDATE users SET ponto_modo = NULL WHERE id = $1 AND ponto_modo = 'loja' AND NOT EXISTS (SELECT 1 FROM ponto_rostos WHERE user_id = $1)", [alvo.id]);
          return res.status(200).json({ success: true });
        }
        return res.status(405).json({ error: 'Método não suportado.' });
      }

      if (url.includes('/api/rostos/modo') && method === 'PUT') {
        const { userId, modo } = req.body || {};
        if (!MODOS_DE_PONTO.includes(modo)) return res.status(400).json({ error: 'Escolha como o funcionário bate o ponto.' });
        const alvo = await alvoDaLoja(userId);
        if (!alvo) return res.status(404).json({ error: 'Funcionário não encontrado nesta loja.' });
        // "Só no ponto da loja" sem rosto cadastrado trancaria a pessoa fora
        // do ponto: nem a conta dela, nem o tablet aceitariam a batida.
        if (modo === 'loja') {
          const { rows: temRosto } = await pool.query(
            'SELECT 1 FROM users u WHERE u.id = $1 AND (u.ponto_pin_hash IS NOT NULL OR EXISTS (SELECT 1 FROM ponto_rostos r WHERE r.user_id = u.id))', [alvo.id]);
          if (temRosto.length === 0) return res.status(400).json({ error: 'Cadastre o rosto ou gere o PIN da maquininha antes de deixar o funcionário só no ponto da loja.' });
        }
        await pool.query('UPDATE users SET ponto_modo = $1 WHERE id = $2', [modo, alvo.id]);
        return res.status(200).json({ success: true, ponto_modo: modo });
      }

      if (method === 'POST') {
        const { userId, descritor, consentimento, modelo } = req.body || {};
        if (consentimento !== true) return res.status(400).json({ error: 'Marque que o funcionário leu e autorizou o uso do rosto.' });
        if (!descritorValido(descritor)) return res.status(400).json({ error: 'Não deu para ler o rosto desta foto. Tire outra, de frente e com boa luz.' });
        const alvo = await alvoDaLoja(userId);
        if (!alvo) return res.status(404).json({ error: 'Funcionário não encontrado nesta loja.' });
        // O mesmo rosto em duas pessoas faria o tablet bater o ponto na errada
        // (foto trocada na hora do cadastro, por exemplo).
        const { rows: outros } = await pool.query(
          `SELECT r.user_id, u.name, r.descritor FROM ponto_rostos r JOIN users u ON u.id = r.user_id
            WHERE LOWER(TRIM(r.store)) = LOWER(TRIM($1)) AND r.user_id <> $2`,
          [alvo.store, alvo.id]
        );
        const repetido = outros.find(o => distanciaDosRostos(descritor, typeof o.descritor === 'string' ? JSON.parse(o.descritor) : o.descritor) < ROSTO_REPETIDO);
        if (repetido) return res.status(409).json({ error: `Este rosto é muito parecido com o de ${repetido.name}, que já está cadastrado. Confira se a foto é mesmo de ${alvo.name}.` });
        const { rows: nomeDaLoja } = await pool.query("SELECT store_name FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role = 'admin' LIMIT 1", [alvo.store]);
        const { rows } = await pool.query(
          `INSERT INTO ponto_rostos (user_id, store, descritor, modelo, consentimento_texto, consentimento_em, cadastrado_por, cadastrado_em)
           VALUES ($1, $2, $3, $4, $5, NOW(), $6, NOW())
           ON CONFLICT (user_id) DO UPDATE SET store = EXCLUDED.store, descritor = EXCLUDED.descritor, modelo = EXCLUDED.modelo,
             consentimento_texto = EXCLUDED.consentimento_texto, consentimento_em = NOW(),
             cadastrado_por = EXCLUDED.cadastrado_por, cadastrado_em = NOW(), aceite_funcionario_em = NULL
           RETURNING cadastrado_em, cadastrado_por`,
          [alvo.id, alvo.store, JSON.stringify(descritor), String(modelo || 'face-api').slice(0, 60),
           termoDoRosto(nomeDaLoja[0]?.store_name || alvo.store), gestorRosto.email || 'Gestor']
        );
        return res.status(200).json({ success: true, rosto: rows[0] });
      }

      if (method === 'DELETE') {
        const alvo = await alvoDaLoja(searchParams.get('userId') || req.body?.userId);
        if (!alvo) return res.status(404).json({ error: 'Funcionário não encontrado nesta loja.' });
        await pool.query('DELETE FROM ponto_rostos WHERE user_id = $1', [alvo.id]);
        // Sem rosto, "só no ponto da loja" deixaria a pessoa sem ter onde
        // bater: volta a valer a própria conta.
        await pool.query("UPDATE users SET ponto_modo = NULL WHERE id = $1 AND ponto_modo = 'loja' AND ponto_pin_hash IS NULL", [alvo.id]);
        return res.status(200).json({ success: true });
      }
      return res.status(405).json({ error: 'Método não suportado.' });
    }

    // ── Ponto da loja: aparelhos e batida pelo rosto ─────────────────
    //   (gestor, token de login)
    //   GET    /api/quiosque/aparelhos          → aparelhos ativos da loja
    //   POST   /api/quiosque/aparelhos          { nome } → { token } (só aparece aqui)
    //   DELETE /api/quiosque/aparelhos?id=      revoga
    //   (aparelho, token do quiosque "fcq_...")
    //   GET    /api/quiosque/rostos             → { loja, aparelho, funcionarios: [{ id, nome, descritor }] }
    //   GET    /api/quiosque/proxima?userId=    → { tipo, rotulo }
    //   POST   /api/quiosque/bater              { userId, descritor, selfie, latitude, longitude, accuracy, address, deviceInfo }
    //   POST   /api/quiosque/sair               { email, senha } do dono/gestor; revoga o aparelho
    if (url.includes('/api/quiosque')) {
      await garantirPontoFacial();

      if (url.includes('/api/quiosque/aparelhos')) {
        const gestorQ = await autenticarComLojaAtual(req);
        if (!gestorQ) return res.status(401).json({ error: 'Token inválido ou ausente. Faça login novamente.' });
        if (!(await podeGerirPonto(gestorQ))) return res.status(403).json({ error: 'Somente o administrador ou gestor cuida do ponto da loja.' });
        const store = gestorQ.store;
        if (url.includes('/api/quiosque/aparelhos/codigo') && method === 'POST') {
          const nomeAp = String(req.body?.nome || '').trim().slice(0, 80) || 'Maquininha';
          const codigo = String(crypto.randomInt(0, 100000000)).padStart(8, '0');
          await pool.query(
            `INSERT INTO ponto_codigos_aparelho (store, nome, codigo_hash, criado_por, expira_em) VALUES ($1, $2, $3, $4, NOW() + INTERVAL '10 minutes')`,
            [store, nomeAp, hashDoCodigoDoAparelho(codigo), gestorQ.email || 'Gestor']
          );
          return res.status(200).json({ codigo, minutos: 10 });
        }
        if (method === 'GET') {
          const { rows } = await pool.query(
            `SELECT id, nome, COALESCE(tipo, 'tablet') AS tipo, criado_por, criado_em, ultimo_uso_em FROM ponto_quiosques
              WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND revogado_em IS NULL ORDER BY criado_em DESC`,
            [store]
          );
          return res.status(200).json(rows);
        }
        if (method === 'POST') {
          const nome = String(req.body?.nome || '').trim().slice(0, 80) || 'Ponto da loja';
          const token = 'fcq_' + crypto.randomBytes(32).toString('hex');
          const hash = crypto.createHash('sha256').update(token).digest('hex');
          const { rows } = await pool.query(
            'INSERT INTO ponto_quiosques (store, nome, token_hash, criado_por) VALUES ($1, $2, $3, $4) RETURNING id, nome',
            [store, nome, hash, gestorQ.email || 'Gestor']
          );
          return res.status(200).json({ ...rows[0], token, store });
        }
        if (method === 'DELETE') {
          const id = searchParams.get('id') || req.body?.id;
          const r = await pool.query(
            `UPDATE ponto_quiosques SET revogado_em = NOW(), revogado_por = $3
              WHERE id = $1 AND LOWER(TRIM(store)) = LOWER(TRIM($2)) AND revogado_em IS NULL RETURNING id`,
            [id, store, gestorQ.email || 'Gestor']
          );
          if (r.rowCount === 0) return res.status(404).json({ error: 'Aparelho não encontrado nesta loja.' });
          return res.status(200).json({ success: true });
        }
        return res.status(405).json({ error: 'Método não suportado.' });
      }

      // A maquininha troca o código de 8 números pelo token do aparelho (uma vez).
      if (url.includes('/api/quiosque/parear') && method === 'POST') {
        const ip = origemDaRequisicao(req);
        const chave = rateLimitKey(ip, `parear:${ip}`);
        if (!checkRateLimit(chave)) return res.status(429).json({ error: 'Muitos códigos errados. Aguarde alguns minutos.' });
        const codigo = String(req.body?.codigo || '').replace(/\D/g, '');
        const { rows: usados } = codigo.length !== 8 ? { rows: [] } : await pool.query(
          `UPDATE ponto_codigos_aparelho SET usado_em = NOW()
            WHERE id = (SELECT id FROM ponto_codigos_aparelho WHERE codigo_hash = $1 AND usado_em IS NULL AND expira_em > NOW() ORDER BY criado_em DESC LIMIT 1)
              AND usado_em IS NULL
            RETURNING store, nome, criado_por`,
          [hashDoCodigoDoAparelho(codigo)]
        );
        if (usados.length === 0) {
          registerLoginFailure(chave);
          return res.status(404).json({ error: 'Código errado, vencido ou já usado. Gere outro no FireCheck (Ponto › Ponto da loja).' });
        }
        const { store, nome, criado_por } = usados[0];
        const token = 'fcq_' + crypto.randomBytes(32).toString('hex');
        await pool.query(
          "INSERT INTO ponto_quiosques (store, nome, token_hash, criado_por, tipo) VALUES ($1, $2, $3, $4, 'maquininha')",
          [store, nome, crypto.createHash('sha256').update(token).digest('hex'), criado_por]
        );
        const { rows: lojas } = await pool.query(
          "SELECT COALESCE(NULLIF(TRIM(store_name), ''), store) AS nome FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role IN ('admin', 'master') ORDER BY (role = 'admin') DESC LIMIT 1",
          [store]
        );
        return res.status(200).json({ token, aparelho: nome, loja: lojas[0]?.nome || store });
      }

      const aparelho = await quiosqueDoToken(req);
      if (!aparelho) return res.status(401).json({ error: 'Este aparelho não é mais o ponto da loja. Peça ao gestor para ativar de novo.', quiosqueRevogado: true });

      // A loja precisa estar em dia e com o ponto ligado — a mesma regra que
      // barra o login do funcionário quando a conta da empresa está suspensa.
      const { rows: donos } = await pool.query(
        `SELECT status, expiration_date, trial_ends_at, created_at, ponto_active, timezone, store_name FROM users
          WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role IN ('admin', 'master') ORDER BY (role = 'admin') DESC LIMIT 1`,
        [aparelho.store]
      );
      const dono = donos[0];

      if (url.includes('/api/quiosque/sair') && method === 'POST') {
        // Sair do modo quiosque pede a senha de quem manda na loja: o tablet
        // fica na recepção, e o funcionário não pode transformá-lo de volta
        // num aparelho comum (nem apagar o ponto da loja) sozinho.
        // Mesmo freio do login: por origem e por "conta" (aqui, o aparelho).
        const chave = rateLimitKey(origemDaRequisicao(req), `quiosque:${aparelho.id}`);
        if (!checkRateLimit(chave)) return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos.' });
        const { email, senha } = req.body || {};
        const { rows: quem } = await pool.query('SELECT id, email, password, role, store, permissions FROM users WHERE LOWER(email) = LOWER($1)', [String(email || '').trim()]);
        const u = quem[0];
        let confere = false;
        if (u && u.password && senha) {
          confere = u.password.startsWith('$2') ? await bcrypt.compare(String(senha), u.password) : String(senha) === u.password;
        }
        // O dono da loja ligada ao FireHub sabe a senha de lá, não a daqui.
        if (!confere && u && senha) confere = await senhaDoFirehubConfere(u, senha);
        const daLoja = u && (u.role === 'master' || mesmaLoja(u.store, aparelho.store));
        if (!confere || !daLoja || !(await podeGerirPonto({ id: u.id, role: u.role }))) {
          registerLoginFailure(chave);
          return res.status(403).json({ error: 'E-mail ou senha do dono/gestor da loja não conferem.' });
        }
        limparFreioDaConta(chave);
        await pool.query('UPDATE ponto_quiosques SET revogado_em = NOW(), revogado_por = $2 WHERE id = $1', [aparelho.id, u.email]);
        return res.status(200).json({ success: true });
      }

      if (!dono || !contaEmDia(dono) || !(dono.ponto_active || dono.status === 'trial')) {
        return res.status(403).json({ error: 'O ponto desta loja não está ativo. Fale com o dono da loja.' });
      }
      const tz = fusoDaLoja(dono.timezone);

      // O funcionário que o aparelho diz ter reconhecido: tem que ser desta
      // loja, ter rosto cadastrado e bater no ponto da loja.
      const funcionarioDoQuiosque = async (id) => {
        if (!id) return null;
        const { rows } = await pool.query(
          `SELECT u.id, u.name, u.store, u.role, u.ponto_modo, r.descritor
             FROM users u JOIN ponto_rostos r ON r.user_id = u.id
            WHERE u.id = $1`,
          [id]
        );
        const f = rows[0];
        if (!f || f.role === 'master' || !mesmaLoja(f.store, aparelho.store) || modoDePonto(f.ponto_modo) === 'conta') return null;
        return f;
      };

      // A próxima batida pelo que já foi batido: hoje termina em entrada →
      // saída; nada hoje mas um turno aberto há menos de 16 h (noturno que
      // passou da meia-noite) → saída; senão, entrada.
      const proximaDoFuncionario = (userId) => proximaBatidaDoFuncionario(userId, tz);

      if (url.includes('/api/quiosque/loja') && method === 'GET') {
        return res.status(200).json({ loja: dono.store_name || aparelho.store, aparelho: aparelho.nome });
      }

      // Batida na maquininha: o PIN diz quem é. O resto é o caminho do tablet
      // (tipo pela sequência, trava de 60 s, comprovante) e a resposta traz o
      // comprovante para a maquininha imprimir na bobina.
      if (url.includes('/api/quiosque/bater-pin') && method === 'POST') {
        const chave = rateLimitKey(origemDaRequisicao(req), `pin:${aparelho.id}`);
        if (!checkRateLimit(chave)) {
          return res.status(429).json({ error: `Muitos PINs errados. Espere ${Math.max(1, Math.ceil(segundosDeEspera(chave) / 60))} min e tente de novo.` });
        }
        const { pin, selfie, deviceInfo } = req.body || {};
        const digitado = String(pin || '').replace(/\D/g, '');
        if (digitado.length !== 4) return res.status(400).json({ error: 'Digite os 4 números do seu PIN.' });
        const { rows: achados } = await pool.query(
          'SELECT id, name, store, role, ponto_modo FROM users WHERE ponto_pin_hash = $1',
          [hashDoPin(aparelho.store, digitado)]
        );
        const f = achados[0];
        if (!f || f.role === 'master' || !mesmaLoja(f.store, aparelho.store)) {
          registerLoginFailure(chave);
          return res.status(403).json({ error: 'PIN não encontrado. Confira e digite de novo.' });
        }
        if (modoDePonto(f.ponto_modo) === 'conta') {
          return res.status(403).json({ error: `${f.name}, o seu ponto é batido pela sua conta no app, não na maquininha.` });
        }
        const { rows: recente } = await pool.query(
          `SELECT 1 FROM ponto_records WHERE user_id = $1 AND marcado_em > now() - INTERVAL '60 seconds' AND ${VALIDA} LIMIT 1`,
          [f.id]
        );
        if (recente.length > 0) return res.status(409).json({ error: `${f.name}, o seu ponto acabou de ser registrado.` });
        const { tipo, rotulo } = await proximaDoFuncionario(f.id);
        // registrarBatidaDePonto responde sozinha; aqui a resposta é guardada
        // para ir junto com o comprovante.
        let situacao = 200;
        let corpo = null;
        const resposta = { status(c) { situacao = c; return resposta; }, json(b) { corpo = b; return resposta; } };
        await registrarBatidaDePonto(resposta, {
          userId: f.id, userName: f.name, store: f.store, type: tipo,
          latitude: null, longitude: null, accuracy: null,
          selfie: typeof selfie === 'string' && selfie.startsWith('data:image') ? selfie : null, address: null,
          deviceInfo: JSON.stringify({ ...(deviceInfo && typeof deviceInfo === 'object' ? deviceInfo : {}), quiosque: aparelho.nome, maquininha: true, metodo: 'pin', rotulo }),
          origem: 'quiosque', quiosqueId: aparelho.id,
        });
        if (situacao !== 200 || !corpo?.record) return res.status(situacao).json(corpo || { error: 'Não deu para registrar o ponto.' });
        // Zera o freio só com a batida gravada: zerar ao achar o PIN deixava
        // alternar 3 palpites com o próprio PIN e tentar o dos colegas sem fim.
        limparFreioDaConta(chave);
        return res.status(200).json({ success: true, nome: f.name, tipo, rotulo, comprovante: await dadosDoComprovante(corpo.record) });
      }

      if (url.includes('/api/quiosque/rostos') && method === 'GET') {
        const { rows } = await pool.query(
          `SELECT u.id, u.name AS nome, r.descritor
             FROM users u JOIN ponto_rostos r ON r.user_id = u.id
            WHERE LOWER(TRIM(u.store)) = LOWER(TRIM($1)) AND u.role <> 'master'
              AND COALESCE(u.ponto_modo, 'ambos') <> 'conta'`,
          [aparelho.store]
        );
        return res.status(200).json({ loja: dono.store_name || aparelho.store, aparelho: aparelho.nome, funcionarios: rows });
      }

      if (url.includes('/api/quiosque/proxima') && method === 'GET') {
        const f = await funcionarioDoQuiosque(searchParams.get('userId'));
        if (!f) return res.status(404).json({ error: 'Funcionário não encontrado no ponto da loja.' });
        return res.status(200).json(await proximaDoFuncionario(f.id));
      }

      if (url.includes('/api/quiosque/bater') && method === 'POST') {
        const { userId, descritor, selfie, latitude, longitude, accuracy, address, deviceInfo } = req.body || {};
        const f = await funcionarioDoQuiosque(userId);
        if (!f) return res.status(404).json({ error: 'Funcionário não encontrado no ponto da loja.' });
        // Segunda conferência, aqui: o aparelho pode ter sido adulterado, e o
        // id sozinho deixaria bater o ponto de qualquer colega da loja.
        if (!descritorValido(descritor)) return res.status(400).json({ error: 'Rosto não lido. Olhe para a câmera e tente de novo.' });
        const cadastrado = typeof f.descritor === 'string' ? JSON.parse(f.descritor) : f.descritor;
        const distancia = distanciaDosRostos(descritor, cadastrado);
        if (!(distancia <= LIMIAR_DO_ROSTO_NO_SERVIDOR)) {
          return res.status(403).json({ error: 'O rosto não confere com o cadastro. Chegue mais perto ou use a sua própria conta.' });
        }
        // O tablet recebe os descritores do cadastro para reconhecer na hora;
        // mandar de volta o descritor do cadastro, idêntico, dava distância 0 e
        // batia o ponto de qualquer colega sem rosto nenhum na frente da câmera.
        // Duas leituras de um rosto de verdade nunca saem idênticas.
        if (distancia < 0.01) {
          return res.status(403).json({ error: 'Leitura do rosto inválida. Olhe para a câmera e tente de novo.' });
        }
        // Dois toques no Confirmar (ou duas pessoas na fila e o mesmo rosto
        // de novo) não podem virar entrada e saída no mesmo minuto.
        const { rows: recente } = await pool.query(
          `SELECT 1 FROM ponto_records WHERE user_id = $1 AND marcado_em > now() - INTERVAL '60 seconds' AND ${VALIDA} LIMIT 1`,
          [f.id]
        );
        if (recente.length > 0) return res.status(409).json({ error: `${f.name}, o seu ponto acabou de ser registrado.` });
        const { tipo, rotulo } = await proximaDoFuncionario(f.id);
        // GPS do tablet é opcional: o aparelho foi autorizado pelo gestor e
        // fica na loja; tablet sem GPS (só Wi-Fi) não pode travar o ponto.
        const temGps = Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude)) && latitude !== null && longitude !== null;
        return registrarBatidaDePonto(res, {
          userId: f.id, userName: f.name, store: f.store, type: tipo,
          latitude: temGps ? latitude : null, longitude: temGps ? longitude : null, accuracy: temGps ? accuracy : null,
          selfie, address: address || null,
          deviceInfo: JSON.stringify({ ...(deviceInfo && typeof deviceInfo === 'object' ? deviceInfo : {}), quiosque: aparelho.nome, rotulo }),
          origem: 'quiosque', quiosqueId: aparelho.id, distancia: Math.round(distancia * 1000) / 1000,
        });
      }
      return res.status(404).json({ error: 'Rota do ponto da loja não encontrada.' });
    }

    // ── CONTROLE DE PONTO ────────────────────────────────────────────
    // Todo este bloco estava sem verificação de token: qualquer um batia ponto
    // por qualquer funcionário, lia o espelho de qualquer loja e exportava o
    // relatório inteiro. O front já enviava Authorization em todas as chamadas,
    // então exigir o token aqui não muda nada para quem usa o app.
    let authPonto = null;
    if (url.includes('/api/ponto')) {
      authPonto = await autenticarComLojaAtual(req);
      const dl = searchParams.get('dl');
      if (!authPonto && dl && method === 'GET') {
        const caminho = url.replace(/[?&]dl=[^&]*/, '').replace(/\?$/, '');
        const uid = ARQUIVOS_COM_LINK.test(caminho) ? lerLinkDoPonto(dl, caminho) : null;
        if (uid) {
          const { rows: [quem] } = await pool.query('SELECT id, email, role, store FROM users WHERE id = $1', [uid]);
          if (quem) authPonto = { id: quem.id, email: quem.email, role: quem.role, store: quem.store };
        }
      }
      if (!authPonto) return res.status(401).json({ error: 'Token inválido ou ausente. Faça login novamente.' });
      // A loja vem do token, não do cliente. Só o master consulta outras lojas.
      if (authPonto.role !== 'master') {
        // As DUAS origens são conferidas: com "query || corpo", uma query certa
        // escondia um corpo apontando para outra loja, e o handler (que lê o
        // corpo) gravava a batida na loja alheia.
        for (const lojaPedida of [searchParams.get('store'), req.body && req.body.store]) {
          if (lojaPedida && String(lojaPedida).trim().toLowerCase() !== String(authPonto.store || '').trim().toLowerCase()) {
            return res.status(403).json({ error: 'Você só pode acessar dados de ponto da sua própria loja.' });
          }
        }
      }
    }

    // ── Identificação, comprovante, AFD, AEJ e trilha (Portaria 671) ──────────
    const lojaDoPonto = authPonto && (authPonto.role === 'master'
      ? await lojaCanonica(searchParams.get('store') || req.body?.store || authPonto.store)
      : authPonto.store);

    // Empregador: CNPJ/CPF, razão social, local de prestação (AFD 1 e 2, AEJ 01,
    // comprovante e espelho). Mudou: vira um registro tipo 2 no AFD.
    if (url.includes('/api/ponto/empresa')) {
      if (method === 'GET') {
        if (!(await podeGerirPonto(authPonto))) return res.status(403).json({ error: 'Somente quem gerencia o ponto vê estes dados.' });
        const rep = dadosDoRep();
        return res.status(200).json({ empresa: await empresaDaLoja(lojaDoPonto), rep: { inpi: rep.inpi || null, desenvolvedor: rep.nomeDesenvolvedor, temDesenvolvedor: !!rep.docDesenvolvedor } });
      }
      if (method === 'PUT') {
        if (!['admin', 'master'].includes(authPonto.role)) return res.status(403).json({ error: 'Só o dono da empresa altera a identificação do empregador.' });
        const b = req.body || {};
        const doc = digitos(b.doc);
        const tipo = doc.length === 11 ? '2' : '1';
        if (tipo === '1' ? !cnpjValido(doc) : !cpfValido(doc)) return res.status(400).json({ error: 'CNPJ (ou CPF do empregador pessoa física) inválido.' });
        const razao = String(b.razaoSocial || '').trim().slice(0, 150);
        if (razao.length < 3) return res.status(400).json({ error: 'Informe a razão social (ou o nome do empregador).' });
        const local = String(b.local || '').trim().slice(0, 100);
        const cnoCaepf = digitos(b.cnoCaepf).slice(0, 14) || null;
        const regime = b.regime === 'extra' ? 'extra' : 'banco';
        const feriados = b.feriadosNacionais !== false;
        // 6 meses no acordo individual escrito; 1 ano com acordo/convenção coletiva (art. 59 §§ 2º e 5º).
        const bancoMeses = Number(b.bancoMeses) === 12 ? 12 : 6;
        const { rowCount } = await pool.query(
          `UPDATE users SET empregador_tipo = $2, empregador_doc = $3, razao_social = $4, local_prestacao = $5, cno_caepf = $6,
                  ponto_regime = $7, ponto_feriados_nacionais = $8, ponto_banco_meses = $9
            WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND role = 'admin'`,
          [lojaDoPonto, tipo, doc, razao, local || null, cnoCaepf, regime, feriados, bancoMeses]
        );
        if (rowCount === 0) return res.status(404).json({ error: 'Conta do dono da loja não encontrada.' });
        const { rows: [quem] } = await pool.query('SELECT cpf FROM users WHERE id = $1', [authPonto.id]);
        await registrarEventoDoAfd(lojaDoPonto, 2, { tipoDoc: tipo, doc, cnoCaepf, razaoSocial: razao, local, cpfResponsavel: quem?.cpf || '' });
        return res.status(200).json({ success: true, empresa: await empresaDaLoja(lojaDoPonto) });
      }
    }

    // Trabalhador: CPF (o identificador do AFD desde a Portaria 671), PIS, cargo,
    // admissão e matrícula do eSocial. Mudou CPF ou nome: registro tipo 5.
    if (url.includes('/api/ponto/identificacao')) {
      const alvoId = method === 'GET' ? searchParams.get('userId') : req.body?.userId;
      if (!alvoId) return res.status(400).json({ error: 'userId obrigatório' });
      const { rows: [alvo] } = await pool.query('SELECT id, name, store, role, cpf, pis, cargo, data_admissao, matricula_esocial FROM users WHERE id = $1', [alvoId]);
      if (!alvo || (authPonto.role !== 'master' && !mesmaLoja(alvo.store, authPonto.store))) return res.status(404).json({ error: 'Funcionário não encontrado nesta loja.' });
      const ehGestor = await podeGerirPonto(authPonto);
      if (method === 'GET') {
        if (!ehGestor && String(alvo.id) !== String(authPonto.id)) return res.status(403).json({ error: 'Sem permissão.' });
        return res.status(200).json({ cpf: alvo.cpf, pis: alvo.pis, cargo: alvo.cargo, dataAdmissao: alvo.data_admissao ? new Date(alvo.data_admissao).toISOString().slice(0, 10) : null, matriculaEsocial: alvo.matricula_esocial });
      }
      if (method === 'PUT') {
        if (!ehGestor) return res.status(403).json({ error: 'Somente quem gerencia o ponto altera a identificação do funcionário.' });
        const b = req.body || {};
        const cpf = digitos(b.cpf);
        if (cpf && !cpfValido(cpf)) return res.status(400).json({ error: 'CPF inválido.' });
        if (cpf) {
          const { rows: repetido } = await pool.query('SELECT name FROM users WHERE cpf = $1 AND id <> $2 AND LOWER(TRIM(store)) = LOWER(TRIM($3)) LIMIT 1', [cpf, alvo.id, alvo.store]);
          if (repetido.length) return res.status(409).json({ error: `Este CPF já está no cadastro de ${repetido[0].name}.` });
        }
        const pis = digitos(b.pis).slice(0, 11) || null;
        const admissao = /^\d{4}-\d{2}-\d{2}$/.test(String(b.dataAdmissao || '')) ? b.dataAdmissao : null;
        await pool.query(
          'UPDATE users SET cpf = $2, pis = $3, cargo = $4, data_admissao = $5, matricula_esocial = $6 WHERE id = $1',
          [alvo.id, cpf || null, pis, String(b.cargo || '').trim().slice(0, 100) || null, admissao, String(b.matriculaEsocial || '').trim().slice(0, 30) || null]
        );
        if ((cpf || null) !== (alvo.cpf || null) && cpf) {
          const { rows: [quem] } = await pool.query('SELECT cpf FROM users WHERE id = $1', [authPonto.id]);
          await registrarEventoDoAfd(alvo.store, 5, { operacao: alvo.cpf ? 'A' : 'I', cpf, nome: alvo.name, cpfResponsavel: quem?.cpf || '' });
        }
        return res.status(200).json({ success: true });
      }
    }

    if (url.includes('/api/ponto/link-de-download') && method === 'POST') {
      const caminho = String(req.body?.caminho || '');
      if (!ARQUIVOS_COM_LINK.test(caminho)) return res.status(400).json({ error: 'Arquivo não permitido.' });
      return res.status(200).json({ token: assinarLinkDoPonto(authPonto.id, caminho) });
    }

    // Prazo do banco de horas: o que vence logo e o que já venceu (vira extra a pagar).
    if (url.includes('/api/ponto/banco-prazo') && method === 'GET') {
      const gestor = await podeGerirPonto(authPonto);
      const pedido = searchParams.get('userId') ? Number(searchParams.get('userId')) : null;
      const userId = gestor ? pedido : Number(authPonto.id);
      const prazo = await prazoDoBancoDaLoja(lojaDoPonto, { userId });
      if (!prazo) return res.status(200).json({ regime: 'extra', funcionarios: [] });
      return res.status(200).json({ regime: 'banco', meses: prazo.meses, desde: prazo.desde, funcionarios: Object.values(prazo.porFuncionario) });
    }

    // O próprio funcionário aceita (ou recusa) o uso do rosto no ponto da loja.
    // Recusou: o rosto sai na hora, e ele passa a bater pelo app.
    if (url.includes('/api/ponto/consentimento-rosto') && method === 'POST') {
      await garantirPontoFacial();
      const aceito = req.body?.aceito === true;
      const { rowCount } = aceito
        ? await pool.query('UPDATE ponto_rostos SET aceite_funcionario_em = NOW() WHERE user_id = $1', [authPonto.id])
        : await pool.query('DELETE FROM ponto_rostos WHERE user_id = $1', [authPonto.id]);
      if (!aceito) await pool.query("UPDATE users SET ponto_modo = 'conta' WHERE id = $1", [authPonto.id]);
      return res.status(200).json({ success: true, aceito, alterado: rowCount > 0 });
    }

    // Os comprovantes do próprio trabalhador (a Portaria pede os das últimas 48 h
    // disponíveis; aqui ficam os de 31 dias).
    if (url.includes('/api/ponto/comprovantes') && method === 'GET') {
      const tz = await fusoDaLojaPorNome(lojaDoPonto);
      const { rows } = await pool.query(
        `SELECT id, nsr, type, hash, to_char(timestamp, 'DD/MM/YYYY HH24:MI') AS quando, desconsiderada
           FROM ponto_records WHERE user_id = $1 AND nsr IS NOT NULL AND marcado_em > now() - INTERVAL '31 days'
          ORDER BY nsr DESC`,
        [authPonto.id]
      );
      return res.status(200).json({ comprovantes: rows, timezone: tz });
    }

    // Comprovante de Registro de Ponto do Trabalhador (art. 79): PDF, ou JSON
    // para a tela mostrar na hora.
    if (url.includes('/api/ponto/comprovante') && method === 'GET') {
      const id = searchParams.get('id');
      const { rows: [m] } = await pool.query('SELECT * FROM ponto_records WHERE id = $1', [id]);
      if (!m || (authPonto.role !== 'master' && !mesmaLoja(m.store, authPonto.store))) return res.status(404).json({ error: 'Marcação não encontrada.' });
      if (String(m.user_id) !== String(authPonto.id) && !(await podeGerirPonto(authPonto))) return res.status(403).json({ error: 'Este comprovante é de outro trabalhador.' });
      if (!m.nsr) return res.status(404).json({ error: 'Só a marcação feita no ponto tem comprovante (esta foi incluída pelo gestor).' });
      const dados = await dadosDoComprovante(m);
      if (searchParams.get('formato') === 'json') return res.status(200).json(dados);
      const { default: PDFDocument } = await import('pdfkit');
      const doc = new PDFDocument({ size: [226, 420], margin: 14 });
      const partes = [];
      doc.on('data', (c) => partes.push(c));
      const fim = new Promise((ok) => doc.on('end', ok));
      const fmtDoc = (d, t) => !d ? 'não informado' : t === '2' ? d.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4') : d.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, '$1.$2.$3/$4-$5');
      doc.font('Helvetica-Bold').fontSize(9.5).text(dados.titulo, { align: 'center' });
      doc.moveDown(0.6).font('Helvetica').fontSize(8);
      const linha = (rot, val) => { doc.font('Helvetica-Bold').text(rot, { continued: true }).font('Helvetica').text(` ${val}`); };
      linha('NSR:', dados.nsr);
      doc.moveDown(0.4);
      linha('Empregador:', dados.empregador.nome);
      linha(dados.empregador.tipoDoc === '2' ? 'CPF:' : 'CNPJ:', fmtDoc(dados.empregador.doc, dados.empregador.tipoDoc));
      if (dados.empregador.local) linha('Local:', dados.empregador.local);
      doc.moveDown(0.4);
      linha('Trabalhador:', dados.trabalhador.nome);
      linha('CPF:', fmtDoc(dados.trabalhador.cpf, '2'));
      doc.moveDown(0.4);
      linha('Data e hora:', dados.quando);
      linha('Marcação:', `${dados.tipo} (${dados.coletor})`);
      doc.moveDown(0.4);
      doc.font('Helvetica').fontSize(7).text(dados.rep);
      doc.moveDown(0.4).font('Helvetica-Bold').fontSize(7).text('Código hash (SHA-256):');
      doc.font('Courier').fontSize(6.5).text(dados.hash || '');
      if (dados.desconsiderada) doc.moveDown(0.4).font('Helvetica-Bold').fontSize(7).fillColor('#B91C1C').text('Marcação desconsiderada pelo empregador (tratamento registrado).');
      doc.end();
      await fim;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename=comprovante-${dados.nsr}.pdf`);
      return res.status(200).send(Buffer.concat(partes));
    }

    // Período dos arquivos fiscais: ?inicio=AAAA-MM-DD&fim=AAAA-MM-DD (padrão: o mês corrente).
    const periodoDoArquivo = (tz) => {
      const hoje = new Date().toLocaleDateString('en-CA', { timeZone: tz });
      const ok = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
      const inicio = ok(searchParams.get('inicio')) ? searchParams.get('inicio') : `${hoje.slice(0, 8)}01`;
      const fim = ok(searchParams.get('fim')) ? searchParams.get('fim') : hoje;
      return { inicio, fim };
    };

    // AFD (art. 81): as marcações originais (tipo 7, a linha gravada no momento),
    // os cadastros (2 e 5), em ordem de NSR. Entregue ao Auditor-Fiscal quando pedido.
    if (url.includes('/api/ponto/afd') && method === 'GET') {
      if (!(await podeGerirPonto(authPonto))) return res.status(403).json({ error: 'Somente quem gerencia o ponto gera o AFD.' });
      const empresa = await empresaDaLoja(lojaDoPonto);
      const { inicio, fim } = periodoDoArquivo(empresa.tz);
      const { rows: marcacoes } = await pool.query(
        `SELECT nsr, linha_afd AS linha FROM ponto_records
          WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND nsr IS NOT NULL
            AND (marcado_em AT TIME ZONE $4)::date BETWEEN $2 AND $3`,
        [lojaDoPonto, inicio, fim, empresa.tz]
      );
      const { rows: eventos } = await pool.query(
        `SELECT nsr, tipo, gravado_em, dados FROM ponto_afd_eventos
          WHERE store = $1 AND (gravado_em AT TIME ZONE $4)::date BETWEEN $2 AND $3`,
        [chaveDoEmpregador(lojaDoPonto), inicio, fim, empresa.tz]
      );
      const rep = dadosDoRep();
      const texto = montarAfd({
        empresa, rep, inicio, fim, tz: empresa.tz,
        eventos: [
          ...marcacoes.map((m) => ({ tipo: 7, nsr: Number(m.nsr), linha: m.linha })),
          ...eventos.map((e) => ({ ...(typeof e.dados === 'string' ? JSON.parse(e.dados) : e.dados), tipo: Number(e.tipo), nsr: Number(e.nsr), gravadoEm: e.gravado_em })),
        ],
      });
      res.setHeader('Content-Type', 'text/plain; charset=iso-8859-1');
      res.setHeader('Content-Disposition', `attachment; filename=${nomeDoAfd(rep, empresa)}`);
      return res.status(200).send(Buffer.from(texto, 'latin1'));
    }

    // AEJ (arts. 82 e 83): o que o programa de tratamento fez com as marcações —
    // horário contratual, marcações E/S/D com a fonte (O original, I incluída)
    // e o motivo, faltas, DSR e o banco de horas.
    if (url.includes('/api/ponto/aej') && method === 'GET') {
      if (!(await podeGerirPonto(authPonto))) return res.status(403).json({ error: 'Somente quem gerencia o ponto gera o AEJ.' });
      const empresa = await empresaDaLoja(lojaDoPonto);
      const { inicio, fim } = periodoDoArquivo(empresa.tz);
      const apuracao = await calcularBancoDeHoras(pool, lojaDoPonto, { inicio, fim, tz: empresa.tz });
      const { rows: marcas } = await pool.query(
        `SELECT user_id, type, fonte, desconsiderada, COALESCE(desconsiderada_motivo, motivo, notes) AS motivo,
                COALESCE(marcado_em, timestamp AT TIME ZONE $4) AS instante, to_char(timestamp, 'YYYY-MM-DD') AS dia
           FROM ponto_records WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND timestamp::date BETWEEN $2 AND $3
          ORDER BY timestamp ASC, id ASC`,
        [lojaDoPonto, inicio, fim, empresa.tz]
      );
      const vinculos = [];
      for (const f of apuracao.funcionarios) {
        const { rows: [pessoa] } = await pool.query('SELECT cpf, matricula_esocial FROM users WHERE id = $1', [f.user_id]);
        const escala = await carregarEscalaDoFuncionario(pool, f.user_id);
        const s = escala?.schedule;
        const horario = s && s.hora_entrada && s.hora_saida ? {
          codigo: `E${s.id}`,
          minutos: minutosEsperadosDaJornada({ isWorkday: true, horaEntrada: s.hora_entrada, horaSaida: s.hora_saida, intervaloInicio: s.intervalo_inicio, intervaloFim: s.intervalo_fim }),
          pares: s.intervalo_inicio && s.intervalo_fim ? [[s.hora_entrada, s.intervalo_inicio], [s.intervalo_fim, s.hora_saida]] : [[s.hora_entrada, s.hora_saida]],
        } : null;
        const marcacoes = [];
        const porDia = {};
        for (const m of marcas.filter((x) => x.user_id === f.user_id)) {
          const st = (porDia[m.dia] ||= { seq: 0, entrou: false });
          if (m.desconsiderada) { marcacoes.push({ instante: m.instante, tipo: 'D', seq: Math.max(1, st.seq), fonte: m.fonte === 'I' ? 'I' : 'O', motivo: m.motivo }); continue; }
          if (m.type === 'entrada') st.seq += 1;
          marcacoes.push({ instante: m.instante, tipo: m.type === 'entrada' ? 'E' : 'S', seq: Math.max(1, st.seq), fonte: m.fonte === 'I' ? 'I' : 'O', motivo: m.motivo, primeiraEntrada: m.type === 'entrada' && !st.entrou });
          if (m.type === 'entrada') st.entrou = true;
        }
        const ausencias = [];
        const semanaComDsr = new Set();
        for (const d of f.dias) {
          if (d.em_andamento) continue;
          if (d.falta) ausencias.push({ tipo: 2, data: d.data });
          if (d.folga) {
            const dt = new Date(`${d.data}T12:00:00Z`);
            const semana = new Date(dt.getTime() - dt.getUTCDay() * 86400000).toISOString().slice(0, 10);
            if (!semanaComDsr.has(semana)) { semanaComDsr.add(semana); ausencias.push({ tipo: 1, data: d.data }); }
          }
          if (empresa.regime === 'banco' && d.saldo_min) ausencias.push({ tipo: 3, data: d.data, minutos: Math.abs(d.saldo_min), movimento: d.saldo_min > 0 ? 1 : 2 });
        }
        vinculos.push({ id: vinculos.length + 1, cpf: pessoa?.cpf || '', nome: f.nome, matricula: pessoa?.matricula_esocial || null, horario, marcacoes, ausencias });
      }
      const rep = dadosDoRep();
      const texto = montarAej({
        empresa, rep, inicio, fim, tz: empresa.tz, vinculos,
        ptrp: { nome: 'FireCheck', versao: '2.0', tipoDoc: rep.tipoDocDesenvolvedor, doc: rep.docDesenvolvedor, razaoSocial: rep.nomeDesenvolvedor, email: rep.emailDesenvolvedor },
      });
      res.setHeader('Content-Type', 'text/plain; charset=iso-8859-1');
      res.setHeader('Content-Disposition', `attachment; filename=AEJ_${digitos(empresa.doc) || 'sem-cnpj'}_${inicio}_${fim}.txt`);
      return res.status(200).send(Buffer.from(texto, 'latin1'));
    }

    if (url.includes('/api/ponto/espelho') && method === 'GET') {
      const gestor = await podeGerirPonto(authPonto);
      const pedido = searchParams.get('userId') ? Number(searchParams.get('userId')) : null;
      const userId = gestor ? pedido : Number(authPonto.id);
      if (!gestor && pedido && pedido !== Number(authPonto.id)) return res.status(403).json({ error: 'Você só pode baixar o seu próprio espelho.' });
      const empresa = await empresaDaLoja(lojaDoPonto);
      const { inicio, fim } = periodoDoArquivo(empresa.tz);
      const dados = await calcularBancoDeHoras(pool, lojaDoPonto, { userId, inicio, fim, tz: empresa.tz });
      const pdf = await pdfDoFechamento(dados, { loja: empresa.nome, inicio: dados.inicio, fim: dados.fim, parcial: dados.fim >= new Date().toLocaleDateString('en-CA', { timeZone: empresa.tz }), tz: empresa.tz, ident: await identificacaoDoEspelho(lojaDoPonto, dados, empresa.tz) });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename=espelho-de-ponto-${inicio}-a-${fim}.pdf`);
      return res.status(200).send(pdf);
    }

    // A trilha do tratamento (quem desconsiderou, incluiu ou corrigiu, quando e por quê).
    if (url.includes('/api/ponto/tratamentos') && method === 'GET') {
      if (!(await podeGerirPonto(authPonto))) return res.status(403).json({ error: 'Somente quem gerencia o ponto vê a trilha.' });
      const userId = searchParams.get('userId');
      const { rows } = await pool.query(
        `SELECT id, record_id, user_id, acao, antes, depois, motivo, por, em FROM ponto_tratamentos
          WHERE store = $1 AND ($2::int IS NULL OR user_id = $2) ORDER BY em DESC LIMIT 500`,
        [chaveDoEmpregador(lojaDoPonto), userId ? Number(userId) : null]
      );
      return res.status(200).json({ tratamentos: rows });
    }

    if (url.includes('/api/ponto/today')) {
      const userId = searchParams.get('userId');
      const store = searchParams.get('store');
      if (!userId) return res.status(400).json({ error: 'userId obrigatório' });

      // O guard de /api/ponto compara a loja pedida com a do token, mas esta
      // rota identifica o alvo por userId — e sem store na query não havia o que
      // comparar. Qualquer conta válida lia a jornada de qualquer funcionário de
      // qualquer empresa passando um id.
      if (authPonto.role !== 'master' && String(userId) !== String(authPonto.id)) {
        const { rows: dono } = await pool.query('SELECT store FROM users WHERE id = $1', [userId]);
        if (dono.length === 0 || !mesmaLoja(dono[0].store, authPonto.store)) {
          return res.status(403).json({ error: 'Você só pode consultar o ponto da sua própria loja.' });
        }
        // As batidas de um colega trazem selfie e GPS: são da chefia.
        if (!(await podeGerirPonto(authPonto))) {
          return res.status(403).json({ error: 'Você só pode consultar o seu próprio ponto.' });
        }
      }
      // Buscar timezone da loja
      const tz = await fusoDaLojaPorNome(store || authPonto.store);
      const today = new Date().toLocaleDateString('en-CA', { timeZone: tz });
      // hora_local vem formatada pelo próprio Postgres. A coluna timestamp é
      // "without time zone" e já guarda a hora de parede da loja
      // (padrão CURRENT_TIMESTAMP AT TIME ZONE 'America/Sao_Paulo'). Ao ler esse
      // valor, o driver o interpreta no fuso do processo Node — que na Vercel é
      // UTC — e converter de novo tirava 3 horas: 08:00 virava 05:00. Formatando
      // no banco, o fuso do processo deixa de influenciar.
      const { rows } = await pool.query(
        `SELECT *, to_char(timestamp, 'HH24:MI') AS hora_local
         FROM ponto_records WHERE user_id = $1 AND timestamp::date = $2 AND ${VALIDA} ORDER BY timestamp ASC`,
        [userId, today]
      );
      const entrada = rows.find(r => r.type === 'entrada');
      const saida = rows.find(r => r.type === 'saida');
      // Com intervalo na escala de hoje e longe do fim da jornada, a 2ª batida é
      // "Saída almoço" (e não a saída do turno). A tela usa isto para dar nome
      // às batidas e ao botão (ver almocoAgora).
      const jornadaHoje = await getEmployeeScheduleForDay(pool, userId, today).catch(() => null);
      // Como ele bate ponto (ficha do gestor): 'loja' esconde o botão de bater
      // pela própria conta e manda para o tablet.
      await garantirPontoFacial();
      const { rows: modoDele } = await pool.query('SELECT ponto_modo FROM users WHERE id = $1', [userId]);
      const { rows: [rostoDele] } = await pool.query('SELECT consentimento_texto, aceite_funcionario_em FROM ponto_rostos WHERE user_id = $1', [userId]);
      return res.status(200).json({
        modo: modoDePonto(modoDele[0]?.ponto_modo),
        rosto: { cadastrado: !!rostoDele, aceito: !!rostoDele?.aceite_funcionario_em, texto: rostoDele?.consentimento_texto || null },
        entrada: entrada ? entrada.hora_local : null,
        saida: saida ? saida.hora_local : null,
        entradaRecord: entrada || null,
        saidaRecord: saida || null,
        records: rows,
        comAlmoco: almocoAgora(jornadaHoje, tz),
        timezone: tz
      });
    }

    if (url.includes('/api/ponto/export')) {
      // A folha da loja inteira (horários, GPS e endereço de todos) é do
      // gestor. Sem esta checagem, qualquer funcionário logado baixava o CSV.
      if (!(await podeGerirPonto(authPonto))) {
        return res.status(403).json({ error: 'Somente o administrador ou gestor pode exportar a folha de ponto.' });
      }
      const store = searchParams.get('store');
      const month = searchParams.get('month'); // yyyy-mm
      if (!store || !month) return res.status(400).json({ error: 'store e month obrigatórios' });
      // Buscar timezone da loja
      const tz = await fusoDaLojaPorNome(store);
      const startDate = `${month}-01`;
      const endDate = new Date(parseInt(month.split('-')[0]), parseInt(month.split('-')[1]), 0).toISOString().split('T')[0];
      // Data e hora formatadas no banco: o valor guardado já é a hora de parede da
      // loja, e reconvertê-lo no Node deslocava a folha inteira em 3 horas.
      // Esta planilha vai para a contabilidade — o horário precisa ser o real.
      const { rows } = await pool.query(
        `SELECT *, to_char(timestamp, 'DD/MM/YYYY') AS data_local, to_char(timestamp, 'HH24:MI') AS hora_local
         FROM ponto_records WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND timestamp::date BETWEEN $2 AND $3 AND ${VALIDA} ORDER BY timestamp ASC`,
        [store, startDate, endDate]
      );
      // Gerar CSV
      let csv = 'Funcionário,Tipo,Data,Horário,Origem,Justificativa/Observação,Latitude,Longitude,Endereço\n';
      rows.forEach(r => {
        const tipoStr = r.type === 'entrada' ? 'Entrada' : (r.type === 'saida' ? 'Saída' : r.type);
        const origemStr = r.is_manual ? 'Ajuste Manual (Gestor)' : r.origem === 'quiosque' ? 'Ponto da loja (rosto)' : 'Aplicativo (Selfie/GPS)';
        const notesStr = (r.notes || '').replace(/"/g, "'");
        csv += `"${r.user_name}","${tipoStr}","${r.data_local}","${r.hora_local}","${origemStr}","${notesStr}","${r.latitude || ''}","${r.longitude || ''}","${(r.address || '').replace(/"/g, "'")}"`;
        csv += '\n';
      });
      // Atestados, faltas justificadas e feriados lançados pelo gestor vão
      // junto: sem eles, o contador via o dia vazio e descontava como falta.
      await garantirAbonosDePonto();
      const { rows: abonosDoMes } = await pool.query(
        `SELECT user_name, tipo, observacao, to_char(data, 'DD/MM/YYYY') AS de, to_char(COALESCE(data_fim, data), 'DD/MM/YYYY') AS ate
           FROM ponto_abonos WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND data <= $3 AND COALESCE(data_fim, data) >= $2 ORDER BY data`,
        [store, startDate, endDate]
      );
      abonosDoMes.forEach(a => {
        const quem = a.user_name || 'Toda a equipe';
        const quando = a.de === a.ate ? a.de : `${a.de} a ${a.ate}`;
        csv += `"${quem.replace(/"/g, "'")}","${TIPOS_DE_ABONO[a.tipo] || a.tipo}","${quando}","","Lançamento do gestor","${(a.observacao || '').replace(/"/g, "'")}","","",""\n`;
      });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename=folha-ponto-${store}-${month}.csv`);
      return res.status(200).send(csv);
    }

    // ── Lançamento Manual de Ponto (Gestor) ──────────────────────────
    if (url.includes('/api/ponto/manual') && method === 'POST') {
      // Lançar batida manual é ato de chefia — sem esta checagem, o próprio
      // funcionário fabricava o espelho de ponto que a contabilidade assina.
      if (!(await podeGerirPonto(authPonto))) {
        return res.status(403).json({ error: 'Somente o administrador ou gestor pode lançar ponto manual.' });
      }
      const { userId, userName, type, timestamp, notes } = req.body;
      // A loja do lançamento é a do token; só o master informa outra.
      const store = authPonto.role === 'master' ? req.body.store : authPonto.store;
      if (!userId || !userName || !store || !type || !timestamp) {
        return res.status(400).json({ error: 'userId, userName, store, type e timestamp são obrigatórios' });
      }
      if (!['entrada', 'saida'].includes(type)) return res.status(400).json({ error: 'type deve ser entrada ou saida' });
      // O alvo tem que ser da MINHA loja: userId é sequencial e, solto,
      // alcançava o ponto de funcionário de outra empresa.
      if (authPonto.role !== 'master') {
        const { rows: alvo } = await pool.query('SELECT store FROM users WHERE id = $1', [userId]);
        if (alvo.length === 0 || !mesmaLoja(alvo[0].store, authPonto.store)) {
          return res.status(403).json({ error: 'Você só pode lançar ponto de funcionários da sua própria loja.' });
        }
      }
      // Marcação incluída pelo gestor (AEJ: fonte "I"): o motivo é obrigatório.
      const motivo = String(notes || '').trim();
      if (motivo.length < 3) return res.status(400).json({ error: 'Informe o motivo da inclusão (ex.: "esqueceu de bater a saída").' });
      const record = await incluirMarcacao({ userId, userName, store, type, timestamp, motivo, por: authPonto.email || 'Gestor' });
      return res.status(200).json({ success: true, record });
    }

    // ── Banco de horas: saldo parcial por funcionário ─────────────────
    // A Pet Nature pediu "emitir saldo parcial do banco de horas" e imprimir
    // a folha de cada um. Padrão: do início do período de fechamento da loja
    // (users.fechamento_dia do dono) até hoje.
    if (url.includes('/api/ponto/saldo') && method === 'GET') {
      if (!(await podeGerirPonto(authPonto))) {
        return res.status(403).json({ error: 'Somente o administrador ou gestor pode ver o banco de horas.' });
      }
      const store = authPonto.role === 'master' ? (searchParams.get('store') || authPonto.store) : authPonto.store;
      const { rows: donos } = await pool.query(
        "SELECT timezone, fechamento_dia FROM users WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master') ORDER BY (role = 'admin') DESC LIMIT 1",
        [store]
      );
      const tz = fusoDaLoja(donos[0]?.timezone);
      const hoje = new Date().toLocaleDateString('en-CA', { timeZone: tz });
      const ehData = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
      const inicio = ehData(searchParams.get('inicio')) ? searchParams.get('inicio') : inicioDoPeriodoDeFechamento(donos[0]?.fechamento_dia, hoje);
      const fim = ehData(searchParams.get('fim')) ? searchParams.get('fim') : hoje;
      if (inicio > fim) return res.status(400).json({ error: 'A data inicial é depois da final.' });
      if (diasEntre(inicio, fim).length > 186) return res.status(400).json({ error: 'Escolha um período de até 6 meses.' });
      const userId = searchParams.get('userId') ? Number(searchParams.get('userId')) : null;
      const saldo = await calcularBancoDeHoras(pool, store, { userId, inicio, fim, tz });
      return res.status(200).json({ ...saldo, fechamento_dia: donos[0]?.fechamento_dia || 'ultimo_dia' });
    }

    // ── Fechamento para o contador: situação (GET) e "Enviar agora" (POST) ──
    // GET: para quem vai, quando sai o próximo automático e os últimos envios.
    // POST { periodo: 'fechado' | 'parcial' }: o último período fechado (o que o
    // contador usa na folha) ou o período atual até ontem.
    if (url.includes('/api/ponto/fechamento')) {
      if (!(await podeGerirPonto(authPonto))) {
        return res.status(403).json({ error: 'Somente o administrador ou gestor pode ver e enviar o fechamento do ponto.' });
      }
      await garantirFechamentosEnviados();
      const lojaPedida = authPonto.role === 'master' ? (searchParams.get('store') || req.body?.store || authPonto.store) : authPonto.store;
      const { rows: donos } = await pool.query(
        `SELECT store, timezone, fechamento_dia, contador_email FROM users
          WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND (role = 'admin' OR role = 'master')
          ORDER BY (role = 'admin') DESC, (COALESCE(TRIM(contador_email), '') <> '') DESC, id LIMIT 1`,
        [lojaPedida]
      );
      if (donos.length === 0) return res.status(404).json({ error: 'Loja não encontrada.' });
      const dono = donos[0];
      const hoje = new Date().toLocaleDateString('en-CA', { timeZone: fusoDaLoja(dono.timezone) });
      const atual = { inicio: inicioDoPeriodoDeFechamento(dono.fechamento_dia, hoje), fim: fimDoPeriodoDeFechamento(dono.fechamento_dia, hoje) };
      const fechado = ultimoPeriodoFechado(dono.fechamento_dia, hoje);
      const ontem = somarDias(hoje, -1);
      const parcial = ontem >= atual.inicio ? { inicio: atual.inicio, fim: ontem } : null;

      if (method === 'GET') {
        const { rows: historico } = await pool.query(
          `SELECT to_char(inicio, 'YYYY-MM-DD') AS inicio, to_char(fim, 'YYYY-MM-DD') AS fim, para, status, motivo, enviado_em, enviado_por
             FROM ponto_fechamentos_enviados WHERE LOWER(TRIM(store)) = LOWER(TRIM($1))
            ORDER BY enviado_em DESC LIMIT 10`,
          [dono.store]
        );
        return res.status(200).json({
          para: emailsDoContador(dono.contador_email),
          fechamento_dia: dono.fechamento_dia || 'ultimo_dia',
          periodo_atual: atual,
          proximo_envio: somarDias(atual.fim, 1),
          ultimo_fechado: fechado,
          parcial,
          envio_configurado: !!process.env.RESEND_API_KEY,
          historico,
        });
      }

      if (method === 'POST') {
        const periodo = req.body?.periodo === 'parcial' ? parcial : fechado;
        if (!periodo) return res.status(400).json({ error: 'O período atual começou hoje: ainda não há dias para mandar.' });
        const r = await enviarFechamentoDoPonto({
          store: dono.store, ...periodo, parcial: periodo === parcial, enviadoPor: authPonto.email || authPonto.role,
        });
        if (!r.ok) return res.status(400).json({ error: r.motivo, status: r.status });
        return res.status(200).json({ success: true, ...r });
      }
      return res.status(405).json({ error: 'Método não suportado.' });
    }

    // ── Abonos e feriados (lançados pelo gestor) ──────────────────────
    if (url.includes('/api/ponto/abonos')) {
      if (!(await podeGerirPonto(authPonto))) {
        return res.status(403).json({ error: 'Somente o administrador ou gestor pode lançar abonos e feriados.' });
      }
      await garantirAbonosDePonto();
      const store = authPonto.role === 'master' ? (searchParams.get('store') || req.body?.store || authPonto.store) : authPonto.store;

      if (method === 'GET') {
        const ehData = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
        const inicio = ehData(searchParams.get('inicio')) ? searchParams.get('inicio') : '1900-01-01';
        const fim = ehData(searchParams.get('fim')) ? searchParams.get('fim') : '2999-12-31';
        const { rows } = await pool.query(
          `SELECT id, user_id, user_name, tipo, observacao, arquivo_url, criado_por,
                  to_char(data, 'YYYY-MM-DD') AS data, to_char(data_fim, 'YYYY-MM-DD') AS data_fim
             FROM ponto_abonos
            WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND data <= $3 AND COALESCE(data_fim, data) >= $2
            ORDER BY data DESC, id DESC`,
          [store, inicio, fim]
        );
        return res.status(200).json(rows.map(r => ({ ...r, rotulo: TIPOS_DE_ABONO[r.tipo] || r.tipo })));
      }

      if (method === 'POST') {
        const { tipo, userId, data, dataFim, observacao, arquivo } = req.body || {};
        const tipoDoLancamento = tipoParaNovoAbono(tipo);
        if (!tipoDoLancamento) return res.status(400).json({ error: 'Tipo inválido.' });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(data || '')) return res.status(400).json({ error: 'Informe a data.' });
        const ate = /^\d{4}-\d{2}-\d{2}$/.test(dataFim || '') && dataFim !== data ? dataFim : null;
        if (ate && ate < data) return res.status(400).json({ error: 'A data final é antes da inicial.' });
        let alvo = { id: null, name: null };
        if (tipoDoLancamento !== 'feriado') {
          if (!userId) return res.status(400).json({ error: 'Escolha o funcionário.' });
          const { rows: u } = await pool.query('SELECT id, name, store FROM users WHERE id = $1', [userId]);
          if (u.length === 0 || !mesmaLoja(u[0].store, store)) {
            return res.status(403).json({ error: 'Funcionário não encontrado nesta loja.' });
          }
          alvo = u[0];
        }
        // Foto/PDF do atestado: o mesmo upload das selfies do ponto.
        let arquivoUrl = null;
        if (arquivo && String(arquivo).startsWith('data:')) {
          // O upload publica o arquivo e tira a extensão do MIME do próprio texto:
          // com "data:text/html" (ou svg) dava para hospedar página no bucket.
          // Só foto (o que o seletor da tela oferece: image/*, menos SVG, que carrega
          // script) e PDF de atestado.
          if (!/^data:(image\/(?!svg)[a-z0-9.+-]+|application\/pdf);base64,/i.test(String(arquivo).slice(0, 80))) {
            return res.status(400).json({ error: 'O anexo precisa ser uma foto ou um PDF.' });
          }
          arquivoUrl = await uploadImage(arquivo, `atestados/${store}`).catch(() => null);
        }
        const { rows } = await pool.query(
          `INSERT INTO ponto_abonos (store, user_id, user_name, tipo, data, data_fim, observacao, arquivo_url, criado_por)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [store, alvo.id, alvo.name, tipoDoLancamento, data, ate, observacao || null, arquivoUrl, authPonto.email || 'Gestor']
        );
        return res.status(200).json({ success: true, id: rows[0].id });
      }

      if (method === 'DELETE') {
        const id = searchParams.get('id') || req.body?.id;
        if (!id) return res.status(400).json({ error: 'id é obrigatório' });
        const r = await pool.query('DELETE FROM ponto_abonos WHERE id = $1 AND LOWER(TRIM(store)) = LOWER(TRIM($2)) RETURNING id', [id, store]);
        if (r.rowCount === 0) return res.status(404).json({ error: 'Lançamento não encontrado nesta loja.' });
        return res.status(200).json({ success: true });
      }
      return res.status(405).json({ error: 'Método não suportado.' });
    }

    // ── Edição ou Exclusão de Registro de Ponto ───────────────────────
    if (url.includes('/api/ponto/record')) {
      // Corrigir marcação é ato de chefia, e fica registrado em edited_by.
      const podeEditarPonto = await podeGerirPonto(authPonto);

      // O UPDATE e o DELETE levavam só o id, e o id é sequencial. Amarrar à loja
      // do token é o que impede alcançar o ponto de outra empresa. Duas consultas
      // em vez de SQL montado por concatenação: o master enxerga tudo, o resto
      // enxerga a própria loja, e nenhum nome de loja entra na string da query.
      // Corrigir ou excluir nunca mexe na marcação original (Portaria 671,
      // art. 74): ela fica guardada como "desconsiderada", com motivo, e a
      // correção entra como marcação incluída (fonte "I"), apontando para a
      // que substitui. O PUT e o DELETE de sempre continuam funcionando para
      // a tela, mas agora fazem o tratamento.
      const id = method === 'DELETE' ? (searchParams.get('id') || req.body?.id) : req.body?.id;
      if ((method === 'PUT' || method === 'DELETE') && !podeEditarPonto) {
        return res.status(403).json({ error: 'Sem permissão para corrigir registros de ponto.' });
      }
      if (method === 'PUT' || method === 'DELETE') {
        if (!id) return res.status(400).json({ error: 'id do registro é obrigatório' });
        const { rows: achada } = authPonto.role === 'master'
          ? await pool.query('SELECT * FROM ponto_records WHERE id = $1', [id])
          : await pool.query('SELECT * FROM ponto_records WHERE id = $1 AND LOWER(TRIM(store)) = LOWER(TRIM($2))', [id, authPonto.store]);
        const original = achada[0];
        if (!original) return res.status(404).json({ error: 'Registro não encontrado nesta loja.' });
        if (original.desconsiderada) return res.status(409).json({ error: 'Esta marcação já foi desconsiderada.' });
        const por = authPonto.email || 'Gestor';

        if (method === 'DELETE') {
          const motivo = String(searchParams.get('motivo') || req.body?.motivo || '').trim() || 'Desconsiderada pelo gestor';
          await desconsiderarMarcacao(original, motivo, por);
          return res.status(200).json({ success: true, desconsiderada: true });
        }

        const { type, timestamp, notes } = req.body;
        if (type && !['entrada', 'saida'].includes(type)) return res.status(400).json({ error: 'type deve ser entrada ou saida' });
        const novoTipo = type || original.type;
        // O horário vem como "AAAA-MM-DDTHH:MM:SS" (hora de parede da loja).
        const { rows: [atual] } = await pool.query("SELECT to_char(timestamp, 'YYYY-MM-DD\"T\"HH24:MI:SS') AS t FROM ponto_records WHERE id = $1", [original.id]);
        const novoHorario = timestamp || atual.t;
        if (novoTipo === original.type && novoHorario.slice(0, 16) === String(atual.t).slice(0, 16)) {
          return res.status(400).json({ error: 'Nada mudou: escolha outro horário ou outro tipo.' });
        }
        const motivo = String(notes || '').trim() || 'Corrigida pelo gestor';
        await desconsiderarMarcacao(original, motivo, por);
        const record = await incluirMarcacao({
          userId: original.user_id, userName: original.user_name, store: original.store,
          type: novoTipo, timestamp: novoHorario, motivo, por, substitui: original.id,
        });
        return res.status(200).json({ success: true, record });
      }
    }

    if (url.includes('/api/ponto')) {
      if (method === 'POST') {
        const { type, latitude, longitude, accuracy, selfie, address, deviceInfo } = req.body;
        // A loja da batida também é a do token (só o master escolhe): o app manda
        // a loja no corpo por hábito, mas ela nunca decide onde a batida cai.
        const store = authPonto.role === 'master' ? req.body.store : authPonto.store;
        // A identidade da batida é a do TOKEN, nunca a do corpo: com
        // userId/userName vindos do cliente, qualquer funcionário batia ponto
        // em nome de outro (o espelho vai para a contabilidade). Ajuste em nome
        // de terceiro é papel de /api/ponto/manual, que exige chefia.
        const userId = authPonto.id;
        await garantirPontoFacial();
        const { rows: euMesmo } = await pool.query('SELECT name, ponto_modo FROM users WHERE id = $1', [userId]);
        const userName = euMesmo[0]?.name || authPonto.email || 'Colaborador';
        if (!userId || !store) return res.status(400).json({ error: 'userId e store obrigatórios' });
        // O gestor escolheu, na ficha, que este funcionário bate só no ponto
        // da loja (tablet com reconhecimento facial).
        if (modoDePonto(euMesmo[0]?.ponto_modo) === 'loja') {
          return res.status(403).json({ error: 'Seu ponto é batido no ponto da loja (reconhecimento facial), não pela sua conta. Fale com o seu gestor se precisar mudar.' });
        }
        // Validar GPS
        if (!latitude || !longitude) return res.status(400).json({ error: 'Geolocalização obrigatória. Ative o GPS.' });
        if (accuracy && accuracy > 200) return res.status(400).json({ error: `Precisão do GPS muito baixa (${Math.round(accuracy)}m). Vá para um local aberto.` });
        // Dois toques no botão não viram entrada e saída no mesmo minuto.
        const { rows: recente } = await pool.query(
          `SELECT 1 FROM ponto_records WHERE user_id = $1 AND marcado_em > now() - INTERVAL '60 seconds' AND ${VALIDA} LIMIT 1`, [userId]
        );
        if (recente.length > 0) return res.status(409).json({ error: 'Seu ponto acabou de ser registrado.' });
        // O tipo é o da sequência (como no tablet), não o do botão: o botão
        // deixava duas entradas seguidas. `type` do corpo é só a dica da tela.
        const { tipo } = await proximaBatidaDoFuncionario(userId, await fusoDaLojaPorNome(store));
        if (type && type !== tipo) console.log(`[ponto] ${userName}: a tela pediu ${type}, a sequência manda ${tipo}.`);
        return registrarBatidaDePonto(res, { userId, userName, store, type: tipo, latitude, longitude, accuracy, selfie, address, deviceInfo });
      }
      // GET — listar registros
      // O espelho da loja inteira (selfies, GPS e endereço de cada batida) é
      // do gestor: funcionário só vê as próprias batidas, por /api/ponto/today.
      // Antes, qualquer conta da loja listava as fotos e a localização dos colegas.
      if (!(await podeGerirPonto(authPonto))) {
        return res.status(403).json({ error: 'Somente o administrador ou gestor pode ver o espelho de ponto da loja.' });
      }
      const store = searchParams.get('store');
      const date = searchParams.get('date');
      const month = searchParams.get('month');
      if (!store) return res.status(400).json({ error: 'store obrigatória' });
      // hora_local e data_local vêm prontas do banco: o timestamp guardado já é a
      // hora de parede da loja, e reconvertê-lo no Node ou no navegador deslocava
      // tudo em 3 horas. O frontend deve exibir estes campos como estão.
      let query = `SELECT *, to_char(timestamp, 'HH24:MI') AS hora_local, to_char(timestamp, 'DD/MM/YYYY') AS data_local FROM ponto_records WHERE LOWER(TRIM(store)) = LOWER(TRIM($1))`
        + (searchParams.get('todas') === '1' ? '' : ` AND ${VALIDA}`);
      let qParams = [store];
      if (date) {
        query += ' AND timestamp::date = $2';
        qParams.push(date);
      } else if (month) {
        const startDate = `${month}-01`;
        const endDate = new Date(parseInt(month.split('-')[0]), parseInt(month.split('-')[1]), 0).toISOString().split('T')[0];
        query += ' AND timestamp::date BETWEEN $2 AND $3';
        qParams.push(startDate, endDate);
      }
      query += ' ORDER BY timestamp DESC';
      const { rows } = await pool.query(query, qParams);
      return res.status(200).json(rows);
    }

    // ── Registrar FCM Token para Push ─────────────────────────────
    if (url.includes('/api/register-token')) {
      if (method === 'POST') {
        // Sem autenticação, bastava registrar o próprio aparelho no cadastro de
        // outra pessoa para passar a receber as notificações dela.
        const donoToken = await autenticarComLojaAtual(req);
        if (!donoToken) return res.status(401).json({ error: 'Token inválido ou ausente. Faça login novamente.' });

        const { token, fcmToken } = req.body;
        const finalToken = token || fcmToken;
        // O dispositivo é sempre associado a quem está autenticado, nunca ao id
        // ou e-mail vindos do corpo da requisição.
        const finalUserId = donoToken.id;
        const finalEmail = donoToken.email;
        if (finalToken && (finalUserId || finalEmail)) {
          if (finalUserId) {
            await pool.query('UPDATE users SET fcm_token = $1 WHERE id = $2', [finalToken, finalUserId]);
          } else {
            await pool.query('UPDATE users SET fcm_token = $1 WHERE LOWER(email) = LOWER($2)', [finalToken, finalEmail]);
          }
          return res.status(200).json({ success: true });
        }
        return res.status(400).json({ error: 'userId/email e token obrigatórios' });
      }
    }

    // ── Teste do WhatsApp, feito pelo próprio lojista ──────────────────────
    //
    // "Cadastrei meu número e não recebo nada" é o chamado mais caro que existe:
    // o número pode estar sem DDD, o interruptor pode estar desligado, o
    // WhatsApp do sistema pode estar fora do ar — e nenhum desses três casos
    // aparecia em lugar nenhum, porque o envio era disparado e esquecido.
    //
    // Esta rota manda uma mensagem de verdade, espera a resposta e devolve o
    // motivo em português. Quem não recebe passa a saber o porquê sem abrir
    // chamado, e quem recebe confirma que o canal está de pé.
    // ── O painel precisa saber que o canal caiu ────────────────────────────
    //
    // Na madrugada de 29/08 as duas instâncias estavam fora: a `firecheck`, que
    // manda os alertas, e a `evopdv`, que era por onde o aviso de queda ia sair.
    // Sem nenhum canal de WhatsApp de pé, o único lugar que sobra para contar
    // isso é a própria tela — e ela é, aliás, onde o lojista está quando
    // repara que parou de receber.
    //
    // Sem esta rota, o silêncio dura até alguém abrir um chamado. Foi o que
    // aconteceu, e a cliente passou dias achando que o erro era dela.
    // ── Religar o WhatsApp do sistema na hora ──────────────────────
    //
    // O cron já tenta religar de meia em meia hora, mas quem está olhando a
    // faixa vermelha no painel não quer esperar meia hora — e nem abrir o
    // servidor da Evolution para descobrir que bastava um restart.
    // ── Parear o número do sistema sem sair do painel ──────────────────────
    //
    // Quando o restart não traz a sessão de volta — ela volta a `close` em vez
    // de fechar o handshake — as credenciais foram invalidadas: o aparelho
    // desvinculou o dispositivo, ou a instância nunca chegou a ser pareada.
    // Não há conserto remoto: alguém precisa parear de novo.
    //
    // O que dá para evitar é a viagem até o servidor da Evolution. A própria
    // rota de conexão devolve o QR Code e, na v2, também um código de oito
    // dígitos para digitar no WhatsApp — que é bem mais fácil de usar pelo
    // celular do que apontar a câmera para outra tela.
    // ── WhatsApp DA LOJA: conectar pelo QR, estado, números que recebem ─────
    //
    //   GET    /api/whatsapp-loja             → { conectado, numero, destinos, centralCobre, podeMexer }
    //   POST   /api/whatsapp-loja/conectar    → { conectado } ou { qr, codigo }
    //   POST   /api/whatsapp-loja/desconectar
    //   PUT    /api/whatsapp-loja/destinos    { destinos: [{ nome, numero }] }
    //
    // Só o dono (admin) conecta, desconecta e muda os números; o gestor vê.
    // Ver enviarWhatsapp: o aviso de loja sai pela instância dela.
    if (url.includes('/api/whatsapp-loja')) {
      const autorLoja = await autenticarComLojaAtual(req);
      if (!autorLoja) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      if (!['admin', 'gestor'].includes(autorLoja.role)) return res.status(403).json({ error: 'Sem permissão para esta ação.' });
      const podeMexer = autorLoja.role === 'admin';
      const dono = await donoDaLoja(autorLoja.store);
      if (!dono) return res.status(404).json({ error: 'Loja não encontrada.' });
      const { evoUrl, evoKey } = gatewayDasLojas();
      const cabecalhos = { 'Content-Type': 'application/json', apikey: evoKey };
      const conexao = lerJson(dono.whatsapp_loja, null) || {};
      // A instância em uso é a gravada: ela muda de nome a cada conexão nova
      // (ver /conectar). Sem nada gravado, o nome-base da loja.
      const instancia = conexao.instancia || instanciaDoDono(dono.id);
      const lerCorpo = async (resp) => { const bruto = await resp.text(); try { return JSON.parse(bruto); } catch { return { bruto }; } };

      /** Pergunta ao servidor se a instância da loja está aberta e grava o que mudou. */
      const conferirEstado = async () => {
        if (!evoUrl || !evoKey || !conexao.instancia) return { conectado: false };
        try {
          const r = await fetch(`${evoUrl}/instance/connectionState/${instancia}`, { headers: cabecalhos, signal: AbortSignal.timeout(10000) });
          if (r.status === 404) return { conectado: false, apagada: true };
          const c = await lerCorpo(r);
          const aberto = (c?.instance?.state || c?.state) === 'open';
          let numero = conexao.numero || null;
          if (aberto && !numero) {
            // O número que conectou: a Evolution dá o "dono" da instância na listagem.
            const f = await fetch(`${evoUrl}/instance/fetchInstances?instanceName=${encodeURIComponent(instancia)}`, { headers: cabecalhos, signal: AbortSignal.timeout(10000) }).catch(() => null);
            const lista = f && f.ok ? await lerCorpo(f) : null;
            const item = Array.isArray(lista) ? lista[0] : lista;
            const jid = item?.ownerJid || item?.owner || item?.instance?.owner || item?.instance?.ownerJid || '';
            numero = String(jid).split('@')[0].replace(/\D/g, '') || null;
          }
          if (aberto !== !!conexao.conectado || numero !== (conexao.numero || null)) {
            await marcarConexaoDaLoja(autorLoja.store, aberto
              ? { instancia, conectado: true, numero, conectadoEm: conexao.conectadoEm || new Date().toISOString() }
              : { conectado: false, desconectadoEm: new Date().toISOString() });
          }
          return { conectado: aberto, numero };
        } catch (e) {
          // Servidor de WhatsApp fora: devolve o último estado conhecido.
          console.error('[WhatsApp da loja] estado:', e.message);
          return { conectado: !!conexao.conectado, numero: conexao.numero || null, semResposta: true };
        }
      };

      if (method === 'GET') {
        const estado = await conferirEstado();
        return res.status(200).json({
          ...estado,
          ...(estado.conectado && conexao.ultimaFalhaEm ? { ultimaFalhaEm: conexao.ultimaFalhaEm, ultimaFalha: conexao.ultimaFalha || null, ultimaFalhaPara: conexao.ultimaFalhaPara || null } : {}),
          destinos: lerDestinos(dono.wa_destinos),
          avisoDeTarefa: await avisoDeTarefaLigado(dono.id),
          lembreteDoChecklist: await lembreteDoChecklistLigado(dono.id),
          centralCobre: centralCobreLojas(),
          podeMexer,
        });
      }

      if (!podeMexer) return res.status(403).json({ error: 'Só o dono da loja muda o WhatsApp da loja.' });

      if (url.includes('/api/whatsapp-loja/aviso-de-tarefa') && method === 'PUT') {
        const ligado = req.body?.ligado !== false;
        await garantirColunaDoAvisoDeTarefa();
        await pool.query('UPDATE users SET wa_aviso_atribuicao = $1 WHERE id = $2', [ligado, dono.id]);
        return res.status(200).json({ ok: true, ligado });
      }

      if (url.includes('/api/whatsapp-loja/lembrete-de-checklist') && method === 'PUT') {
        const ligado = req.body?.ligado !== false;
        await garantirColunaDoAvisoDeTarefa();
        await pool.query('UPDATE users SET wa_lembrete_checklist = $1 WHERE id = $2', [ligado, dono.id]);
        return res.status(200).json({ ok: true, ligado });
      }

      if (url.includes('/api/whatsapp-loja/destinos') && method === 'PUT') {
        const entrada = Array.isArray(req.body?.destinos) ? req.body.destinos : [];
        if (entrada.length > 10) return res.status(400).json({ error: 'No máximo 10 números.' });
        const invalidos = entrada.filter(d => String(d?.numero || '').trim() && !numeroWhatsapp(String(d.numero)).numero);
        if (invalidos.length) return res.status(400).json({ error: `Número inválido: ${invalidos.map(d => d.numero).join(', ')}. Use DDD + número.` });
        const destinos = lerDestinos(entrada);
        await pool.query('UPDATE users SET wa_destinos = $1 WHERE id = $2', [JSON.stringify(destinos), dono.id]);
        return res.status(200).json({ ok: true, destinos });
      }

      if (!evoUrl || !evoKey) return res.status(200).json({ ok: false, motivo: 'O servidor de WhatsApp não está configurado.' });

      // Apaga uma instância no servidor: logout e delete, sem esperar sucesso.
      // A Evolution recusa o delete de uma sessão que ela ainda acha "aberta".
      const apagarInstancia = async (nome) => {
        for (const [verbo, caminho] of [['DELETE', `/instance/logout/${nome}`], ['DELETE', `/instance/delete/${nome}`]]) {
          await fetch(`${evoUrl}${caminho}`, { method: verbo, headers: cabecalhos, signal: AbortSignal.timeout(10000) }).catch(() => null);
        }
      };

      if (url.includes('/api/whatsapp-loja/conectar') && method === 'POST') {
        try {
          // Já está de pé e a tela sabe disso: nada a fazer — a não ser que o
          // dono peça um QR novo ("novo": a sessão diz aberta, mas não entrega).
          if (req.body?.novo !== true && conexao.instancia && conexao.conectado) {
            const estado = await fetch(`${evoUrl}/instance/connectionState/${instancia}`, { headers: cabecalhos, signal: AbortSignal.timeout(10000) });
            const c = estado.ok ? await lerCorpo(estado) : null;
            if ((c?.instance?.state || c?.state) === 'open') return res.status(200).json({ ok: true, conectado: true });
          }
          // Conectar SEMPRE começa do zero, numa instância com nome novo. Antes
          // reaproveitava a mesma: quando a sessão tinha morrido do lado do
          // WhatsApp mas a Evolution ainda a dava como "open" (e recusava
          // apagá-la), o botão "passava direto" para conectado, sem QR Code, e
          // nenhum aviso saía (Pet Nature, 21–22/10/2026).
          const velhas = [...new Set([conexao.instancia, conexao.instanciaAntiga, instanciaDoDono(dono.id)].filter(Boolean))];
          for (const nome of velhas) await apagarInstancia(nome);
          const nova = `${instanciaDoDono(dono.id)}_${Date.now().toString(36)}`;
          const criar = await fetch(`${evoUrl}/instance/create`, {
            method: 'POST', headers: cabecalhos, signal: AbortSignal.timeout(15000),
            body: JSON.stringify({ instanceName: nova, qrcode: true, integration: 'WHATSAPP-BAILEYS' }),
          });
          const criada = await lerCorpo(criar);
          if (!criar.ok) {
            const detalhe = criada?.response?.message || criada?.message || criada?.bruto || '';
            console.error(`[WhatsApp da loja] criar ${nova} (HTTP ${criar.status}): ${JSON.stringify(detalhe).slice(0, 200)}`);
            return res.status(200).json({ ok: false, motivo: 'O servidor de WhatsApp não aceitou criar a conexão da loja. Tente de novo em alguns segundos.' });
          }
          await marcarConexaoDaLoja(autorLoja.store, { instancia: nova, instanciaAntiga: null, conectado: false, numero: null, ultimaFalhaEm: null, ultimaFalha: null, ultimaFalhaPara: null, pedidoEm: new Date().toISOString() });
          // O create da Evolution v2 já devolve o QR; o connect é a segunda chance.
          let qrBruto = criada?.qrcode?.base64 || criada?.base64 || null;
          let codigo = criada?.qrcode?.pairingCode || criada?.pairingCode || null;
          if (!qrBruto && !codigo) {
            const r = await fetch(`${evoUrl}/instance/connect/${nova}`, { headers: cabecalhos, signal: AbortSignal.timeout(15000) });
            const c = await lerCorpo(r);
            qrBruto = c?.base64 || c?.qrcode?.base64 || null;
            codigo = c?.pairingCode || c?.qrcode?.pairingCode || null;
          }
          const qr = qrBruto ? (String(qrBruto).startsWith('data:') ? qrBruto : `data:image/png;base64,${qrBruto}`) : null;
          if (!qr && !codigo) return res.status(200).json({ ok: false, motivo: 'O servidor não devolveu o QR Code desta vez. Tente de novo em alguns segundos.' });
          return res.status(200).json({ ok: true, conectado: false, qr, codigo });
        } catch (e) {
          console.error('[WhatsApp da loja] conectar:', e.message);
          return res.status(200).json({ ok: false, motivo: `Não foi possível falar com o servidor de WhatsApp (${e.message}).` });
        }
      }

      if (url.includes('/api/whatsapp-loja/desconectar') && method === 'POST') {
        await apagarInstancia(instancia);
        // O nome fica guardado: se a Evolution não apagou, a próxima conexão apaga.
        await marcarConexaoDaLoja(autorLoja.store, { instancia: null, instanciaAntiga: instancia, conectado: false, numero: null, ultimaFalhaEm: null, ultimaFalha: null, ultimaFalhaPara: null, desconectadoEm: new Date().toISOString() });
        return res.status(200).json({ ok: true });
      }

      return res.status(405).json({ error: 'Método não suportado.' });
    }

    if (url.includes('/api/whatsapp/parear') && method === 'POST') {
      const autorPar = await autenticarComLojaAtual(req);
      if (!autorPar) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      if (autorPar.role !== 'master') return res.status(403).json({ error: 'Sem permissão para esta ação.' });

      const evoUrl = process.env.EVOLUTION_API_URL;
      const evoKey = process.env.EVOLUTION_API_KEY;
      if (!evoUrl || !evoKey) return res.status(200).json({ ok: false, motivo: 'A integração de WhatsApp não está configurada no servidor.' });

      const inst = String(req.body?.instancia || '') === (process.env.EVOLUTION_SUPPORT_INSTANCE || 'evopdv')
        ? (process.env.EVOLUTION_SUPPORT_INSTANCE || 'evopdv')
        : (process.env.EVOLUTION_INSTANCE || 'firecheck');

      // Número no formato E.164 sem o +, quando se quer o código de pareamento
      // em vez do QR. Vem do corpo porque o número do sistema não está no banco.
      const telefone = String(req.body?.telefone || '').trim();
      const { numero } = telefone ? numeroWhatsapp(telefone) : { numero: null };

      try {
        const endereco = `${evoUrl}/instance/connect/${inst}` + (numero ? `?number=${encodeURIComponent(numero)}` : '');
        const resp = await fetch(endereco, { headers: { apikey: evoKey } });
        const bruto = await resp.text();
        let corpo = null;
        try { corpo = JSON.parse(bruto); } catch { /* a Evolution nem sempre devolve JSON no erro */ }

        if (!resp.ok) {
          const detalhe = corpo?.response?.message || corpo?.message || bruto.slice(0, 200);
          console.error(`[Pareamento] "${inst}" recusou (HTTP ${resp.status}): ${detalhe}`);
          return res.status(200).json({ ok: false, motivo: traduzirFalhaWhatsapp(resp.status, String(detalhe || ''), inst) });
        }

        // A instância já pareada não devolve QR nenhum — devolve o estado.
        const estado = corpo?.instance?.state || corpo?.state || '';
        if (estado === 'open') {
          cacheEstadoWa = { quando: 0, valor: null };
          return res.status(200).json({ ok: true, jaConectada: true, instancia: inst });
        }

        const qr = corpo?.base64 || corpo?.qrcode?.base64 || null;
        const codigo = corpo?.pairingCode || corpo?.qrcode?.pairingCode || null;

        if (!qr && !codigo) {
          console.error(`[Pareamento] "${inst}" respondeu sem QR nem código: ${bruto.slice(0, 300)}`);
          return res.status(200).json({ ok: false, motivo: 'O servidor não devolveu o QR Code desta vez. Tente de novo em alguns segundos.' });
        }

        console.log(`[Pareamento] "${inst}" gerou ${codigo ? 'código de pareamento' : 'QR Code'}.`);
        return res.status(200).json({ ok: true, instancia: inst, qr, codigo });
      } catch (e) {
        console.error('[Pareamento] falhou:', e.message);
        return res.status(200).json({ ok: false, motivo: `Não foi possível falar com o servidor de WhatsApp (${e.message}).` });
      }
    }

    if (url.includes('/api/whatsapp/reconectar') && method === 'POST') {
      const autorRec = await autenticarComLojaAtual(req);
      if (!autorRec) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      if (autorRec.role !== 'master') return res.status(403).json({ error: 'Sem permissão para esta ação.' });

      const principal = process.env.EVOLUTION_INSTANCE || 'firecheck';
      const suporte = process.env.EVOLUTION_SUPPORT_INSTANCE || 'evopdv';

      const r1 = await reconectarWhatsapp(principal);
      // O canal de suporte mora no mesmo servidor e cai junto; religar só um
      // deixaria o alerta de queda sem por onde sair da próxima vez.
      const jaOk = (await estadoWhatsapp(suporte)).conectado;
      const r2 = jaOk ? { ok: true } : await reconectarWhatsapp(suporte);

      // A resposta invalida o cache, senão a faixa continuaria na tela por até
      // três minutos depois de a conexão ter voltado.
      cacheEstadoWa = { quando: 0, valor: null };

      return res.status(200).json({
        ok: r1.ok,
        principal: { instancia: principal, ok: r1.ok, motivo: r1.motivo || null },
        suporte: { instancia: suporte, ok: r2.ok, motivo: r2.motivo || null },
      });
    }

    if (url.includes('/api/whatsapp/estado') && method === 'GET') {
      const autorEstado = await autenticarComLojaAtual(req);
      if (!autorEstado) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      if (!['admin', 'gestor', 'master'].includes(autorEstado.role)) {
        // Funcionário não configura notificação e não tem o que fazer com isto.
        return res.status(200).json({ conectado: true });
      }

      // O número do sistema não é usado para nada que o master acompanhe
      // (Douglas, 12/10/2026: avisos, senha e cobrança não saem por ele): sem
      // faixa vermelha para o master.
      if (autorEstado.role === 'master') return res.status(200).json({ conectado: true });

      // O lojista não depende mais do número do sistema: o aviso dele sai do
      // WhatsApp da própria loja. A faixa diz se ESSE está conectado.
      if (autorEstado.role !== 'master' && !centralCobreLojas()) {
        if (await instanciaDaLoja(autorEstado.store)) return res.status(200).json({ conectado: true });
        return res.status(200).json({
          conectado: false,
          lojaSemWhatsapp: true,
          podeConectar: autorEstado.role === 'admin',
          motivo: autorEstado.role === 'admin'
            ? 'Para receber as notificações no WhatsApp, conecte o WhatsApp da sua empresa e cadastre os números que vão receber os avisos.'
            : 'Para receber as notificações no WhatsApp, o dono da loja precisa conectar o WhatsApp da empresa na aba Notificações.',
        });
      }

      const conexao = await estadoWhatsappComCache();
      if (!conexao.conhecido || conexao.conectado) return res.status(200).json({ conectado: true });

      // O master recebe o diagnóstico e o que fazer; o lojista recebe a verdade
      // sem o vocabulário de servidor, que não o ajuda em nada.
      return res.status(200).json({
        sistema: autorEstado.role === 'master',
        conectado: false,
        motivo: autorEstado.role === 'master'
          ? conexao.motivo
          : 'Os avisos por WhatsApp estão temporariamente fora do ar e já estamos reconectando. Nada do que sua equipe registra se perde — tudo continua no painel.',
      });
    }

    if (url.includes('/api/whatsapp/testar') && method === 'POST') {
      const autorTeste = await autenticarComLojaAtual(req);
      if (!autorTeste) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      // O teste manda mensagem para o número do corpo pelo WhatsApp da empresa.
      // Funcionário não configura notificações, e com um token qualquer a rota
      // virava disparador para terceiros (foi assim que o número já foi banido).
      if (!['admin', 'gestor', 'master'].includes(autorTeste.role)) {
        return res.status(403).json({ error: 'Somente o administrador ou gestor pode testar as notificações.' });
      }

      const { rows } = await pool.query(
        'SELECT name, phone, whatsapp_phone, whatsapp_active, store FROM users WHERE id = $1',
        [autorTeste.id]
      );
      if (rows.length === 0) return res.status(404).json({ error: 'Conta não encontrada.' });
      const eu = rows[0];

      // O número do corpo permite testar antes de salvar — é o momento em que a
      // pessoa está justamente digitando e querendo saber se está certo.
      const telefone = String(req.body?.telefone || '').trim() || eu.whatsapp_phone || eu.phone;

      const { numero, motivo: motivoNumero } = numeroWhatsapp(telefone);
      if (!numero) {
        return res.status(200).json({
          ok: false,
          motivo: motivoNumero || 'Nenhum telefone cadastrado. Preencha o campo com DDD (ex.: 21999998888) e salve.',
        });
      }

      // Um limite bobo, mas suficiente: sem ele a rota vira um disparador de
      // mensagens para qualquer número, na conta do WhatsApp do sistema.
      const agora = Date.now();
      const ultimo = testesWhatsapp.get(autorTeste.id) || 0;
      if (agora - ultimo < 20000) {
        return res.status(429).json({
          ok: false,
          motivo: 'Espere alguns segundos antes de enviar outro teste.',
        });
      }
      testesWhatsapp.set(autorTeste.id, agora);

      // Se a conexão do sistema está caida, o envio falharia com uma mensagem
      // muito mais obscura. Melhor dizer logo qual é o problema — e que não é
      // o número de quem está testando.
      // (Com o WhatsApp da loja conectado o teste sai por ele: o do sistema não importa.)
      const conexao = ((await instanciaDaLoja(eu.store)) || !centralCobreLojas()) ? { conhecido: false } : await estadoWhatsapp();
      if (conexao.conhecido && !conexao.conectado) {
        return res.status(200).json({ ok: false, motivo: conexao.motivo, numero });
      }

      const primeiroNome = (eu.name || '').split(' ')[0] || 'tudo bem';
      const resultado = await enviarWhatsapp({
        telefone: numero,
        texto:
          `🔥 *FireCheck — teste de notificação*\n\n` +
          `Olá, ${primeiroNome}! Se você está lendo isto, o WhatsApp da loja ` +
          `*${(await nomeDaLoja(eu.store)) || 'sua loja'}* está funcionando e os alertas vão chegar neste número.\n\n` +
          `_Mensagem enviada por você mesmo, pelo botão de teste no painel._`,
        contexto: 'Teste do lojista',
        loja: eu.store,
      });

      if (!resultado.ok) {
        return res.status(200).json({ ok: false, motivo: resultado.motivo, numero });
      }

      const avisos = [];
      if (eu.whatsapp_active === false) {
        avisos.push('A mensagem saiu, mas "Habilitar Disparos no WhatsApp" está desmarcado — os alertas automáticos continuam desligados.');
      }
      if (!eu.whatsapp_phone && eu.phone) {
        avisos.push('O campo de WhatsApp está vazio, então o sistema usa o telefone do seu perfil.');
      }
      // Testar um número que ainda não foi salvo é justamente o caso comum, e
      // sair da tela achando que está configurado é o pior desfecho possível.
      const salvo = numeroWhatsapp(eu.whatsapp_phone || eu.phone).numero;
      if (salvo !== numero) {
        avisos.push('Este número ainda não está salvo. Clique em "Salvar Configurações de Notificações" para os alertas passarem a vir para ele.');
      }

      return res.status(200).json({ ok: true, numero, avisos });
    }

    // ── Endpoint de Teste de Push Notification ─────────────────────
    if (url.includes('/api/test-push') && method === 'POST') {
      // Rota de diagnóstico: manda push para a conta de um e-mail qualquer.
      // Aberta, confirmava se um e-mail tem conta aqui e enchia o celular do
      // dono de notificações. Só o master, que é quem dá suporte, usa isto.
      const authPush = await autenticarComLojaAtual(req);
      if (!authPush) return res.status(401).json({ error: 'Token inválido ou ausente.' });
      if (authPush.role !== 'master') return res.status(403).json({ error: 'Sem permissão para esta ação.' });
      const { email } = req.body;
      if (!email) return res.status(400).json({ error: 'email obrigatório' });
      const { rows } = await pool.query("SELECT id, name, fcm_token FROM users WHERE LOWER(email) = LOWER($1)", [email]);
      if (rows.length === 0) return res.status(404).json({ error: 'Usuário não encontrado' });
      if (!rows[0].fcm_token) return res.status(400).json({ error: 'Usuário sem token FCM registrado. Abra o app nativo e aceite as notificações.' });
      try {
        await admin.messaging().send({
          token: rows[0].fcm_token,
          notification: {
            title: '🔥 FireCheck - Teste',
            body: `Olá ${rows[0].name}! Esta é uma notificação de teste.`
          },
          data: { url: '/admin' },
          apns: { payload: { aps: { sound: 'default', badge: 1 } } }
        });
        return res.status(200).json({ success: true, message: `Notificação enviada para ${rows[0].name}` });
      } catch (pushErr) {
        return res.status(500).json({ error: 'Erro ao enviar push', details: pushErr.message });
      }
    }

    // ── WHATSAPP CHATBOT — BILL VIA WHATSAPP ─────────────────────
    if (url.includes('/api/webhooks/whatsapp')) {
      if (method === 'POST') {
        // Trava dupla. Mesmo com o webhook desligado na Evolution, uma
        // instância antiga ou um reenvio na fila ainda pode bater aqui — e
        // todo caminho abaixo termina em sendWAReply. Com o chatbot desligado
        // a mensagem morre nesta linha, sem resposta ao lojista.
        if (!chatbotWhatsAppLigado) {
          return res.status(200).json({ ignored: 'chatbot_desligado' });
        }

        const segredoWa = process.env.WHATSAPP_WEBHOOK_SECRET;
        if (segredoWa) {
          const enviadoWa = searchParams.get('secret') || req.headers['x-webhook-secret'] || '';
          if (!comparaSegredo(String(enviadoWa), segredoWa)) {
            console.error('[WhatsApp Webhook] Segredo inválido — requisição recusada.');
            return res.status(401).json({ error: 'Não autorizado.' });
          }
        } else {
          console.warn('[WhatsApp Webhook] WHATSAPP_WEBHOOK_SECRET não configurado — a rota aceita qualquer requisição.');
        }
        try {
          const body = req.body || {};
          
          // Evolution API envia diferentes formatos de evento (messages.upsert, MESSAGES_UPSERT, etc.)
          const rawEvent = (body.event || body.type || '').toString().toLowerCase().replace(/[^a-z]/g, '');
          
          // Se houver nome de evento especificado, ignorar apenas se for explicitamente um evento não relacionado a mensagens
          if (rawEvent && !rawEvent.includes('messagesupsert') && !rawEvent.includes('messageset') && !rawEvent.includes('sendmessage')) {
            return res.status(200).json({ ignored: true, reason: 'event_type' });
          }

          // Extrair mensagem de body.data (pode ser objeto ou array) ou do próprio body
          let msgData = body.data || body;
          if (Array.isArray(msgData)) msgData = msgData[0];

          if (!msgData) return res.status(200).json({ ignored: true, reason: 'no_data' });

          const key = msgData.key || msgData.messageKey || {};
          const message = msgData.message || msgData.msg || {};

          if (!key.remoteJid || !message) {
            return res.status(200).json({ ignored: true, reason: 'missing_key_or_message' });
          }

          // Ignorar mensagens próprias e de grupos
          if (key.fromMe) return res.status(200).json({ ignored: 'own_message' });
          if (key.remoteJid.includes('@g.us')) return res.status(200).json({ ignored: 'group' });

          // Extrair telefone limpo (remover sufixos como :12@s.whatsapp.net ou @c.us)
          const remoteJid = key.remoteJid;
          const phoneClean = remoteJid.split('@')[0].split(':')[0].replace(/\D/g, '');
          const phoneRaw = phoneClean;

          let incomingText = message.conversation
            || message.extendedTextMessage?.text
            || message.imageMessage?.caption
            || '';

          // ── Suporte a ÁUDIO (voice notes / áudio) ──
          if (!incomingText.trim() && (message.audioMessage || message.pttMessage)) {
            try {
              const evoUrlAudio = process.env.EVOLUTION_API_URL;
              const evoKeyAudio = process.env.EVOLUTION_API_KEY;
              const evoInstAudio = process.env.EVOLUTION_INSTANCE || 'firecheck';

              const audioResp = await fetch(`${evoUrlAudio}/chat/getBase64FromMediaMessage/${evoInstAudio}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'apikey': evoKeyAudio },
                body: JSON.stringify({ message: msgData, convertToMp4: false })
              });

              if (audioResp.ok) {
                const audioData = await audioResp.json();
                const audioBase64 = audioData.base64;
                const mimeType = audioData.mimetype || message.audioMessage?.mimetype || 'audio/ogg';

                if (audioBase64) {
                  const transcribeKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
                  if (transcribeKey) {
                    const tGenAI = new GoogleGenerativeAI(transcribeKey);
                    let tModel;
                    try {
                      tModel = tGenAI.getGenerativeModel({ model: "gemini-1.5-flash" });
                    } catch(e) {
                      tModel = tGenAI.getGenerativeModel({ model: "gemini-2.0-flash" });
                    }
                    const tResult = await tModel.generateContent([
                      { inlineData: { mimeType, data: audioBase64 } },
                      'Transcreva este áudio em português brasileiro. Retorne APENAS o texto transcrito, sem formatação.'
                    ]);
                    incomingText = tResult.response.text().trim();
                  }
                }
              }
            } catch (audioErr) {
              console.error('[WA Bot] Erro ao processar áudio:', audioErr.message);
            }
          }

          if (!incomingText.trim()) return res.status(200).json({ ignored: 'no_text' });

          // Rate limiting simples — máx 20 msgs/minuto por telefone
          const rateLimitKey = `wa_rate_${phoneRaw}`;
          if (!global._waRateLimit) global._waRateLimit = {};
          const now = Date.now();
          const userRate = global._waRateLimit[rateLimitKey] || { count: 0, resetAt: now + 60000 };
          if (now > userRate.resetAt) { userRate.count = 0; userRate.resetAt = now + 60000; }
          userRate.count++;
          global._waRateLimit[rateLimitKey] = userRate;
          if (userRate.count > 20) return res.status(200).json({ ignored: 'rate_limited' });

          const evoUrl = process.env.EVOLUTION_API_URL;
          const evoKey = process.env.EVOLUTION_API_KEY;
          const evoInstance = process.env.EVOLUTION_INSTANCE || 'firecheck';

          // Função auxiliar para enviar resposta via WhatsApp
          const sendWAReply = async (text) => {
            if (evoInstance === instanciaDoSistema() && !sistemaEnvia()) return;
            if (!evoUrl || !evoKey) {
              console.error('[WA Bot] EVOLUTION_API_URL ou EVOLUTION_API_KEY não configurado.');
              return;
            }
            try {
              const replyResp = await fetch(`${evoUrl}/message/sendText/${evoInstance}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'apikey': evoKey },
                body: JSON.stringify({ number: phoneRaw, text })
              });
              if (!replyResp.ok) {
                const replyText = await replyResp.text();
                console.error('[WA Bot] Erro ao responder via Evolution API:', replyResp.status, replyText);
              }
            } catch (e) {
              console.error('[WA Bot] Exceção ao responder:', e.message);
            }
          };

          // ── 1. IDENTIFICAR USUÁRIO (SUPORTE COMPLETO A DDD/9º DÍGITO NO BRASIL) ──
          const getPhoneVariants = (raw) => {
            const digits = raw.replace(/\D/g, '');
            const variants = new Set([digits]);

            let local = digits;
            if (digits.startsWith('55') && digits.length >= 12) {
              local = digits.slice(2);
            }
            variants.add(local);
            variants.add('55' + local);
            variants.add('+' + digits);
            variants.add('+55' + local);

            if (local.length === 10) {
              const withNine = local.slice(0, 2) + '9' + local.slice(2);
              variants.add(withNine);
              variants.add('55' + withNine);
              variants.add('+' + withNine);
              variants.add('+55' + withNine);
            } else if (local.length === 11 && local[2] === '9') {
              const withoutNine = local.slice(0, 2) + local.slice(3);
              variants.add(withoutNine);
              variants.add('55' + withoutNine);
              variants.add('+' + withoutNine);
              variants.add('+55' + withoutNine);
            }
            return Array.from(variants);
          };

          const variantsList = getPhoneVariants(phoneRaw);
          let foundUser = null;

          const { rows: matchedUsers } = await pool.query(
            `SELECT * FROM users 
             WHERE REPLACE(REPLACE(REPLACE(whatsapp_phone, ' ', ''), '-', ''), '+', '') = ANY($1::text[])
                OR REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '+', '') = ANY($1::text[])
             LIMIT 1`,
            [variantsList]
          );

          if (matchedUsers.length > 0) {
            foundUser = matchedUsers[0];
          }

          // ── 1.1 VINCULAÇÃO AUTOMÁTICA DE CONTA VIA E-MAIL ──
          if (!foundUser) {
            const emailMatch = incomingText.trim().match(/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/);
            if (emailMatch) {
              const inputEmail = emailMatch[0].toLowerCase();
              const { rows: emailUsers } = await pool.query(
                "SELECT * FROM users WHERE LOWER(email) = $1 LIMIT 1", [inputEmail]
              );
              if (emailUsers.length > 0) {
                foundUser = emailUsers[0];
                await pool.query(
                  "UPDATE users SET whatsapp_phone = $1, whatsapp_active = true WHERE id = $2",
                  [phoneRaw, foundUser.id]
                );
                await sendWAReply(
                  `🎉 *WhatsApp Vinculado com Sucesso!*\n\n` +
                  `Olá, *${foundUser.name}*! Seu número foi vinculado à sua conta do *FireCheck* (${foundUser.store}).\n\n` +
                  `Eu sou o *Bill*, seu assistente inteligente. Agora você pode me enviar mensagens aqui para:\n` +
                  `📋 Criar checklists e tarefas\n` +
                  `🛒 Criar e consultar listas de compras\n` +
                  `📊 Ver resumos da sua loja e ponto\n` +
                  `👥 Cadastrar funcionários\n\n` +
                  `Como posso te ajudar hoje? 🔥`
                );
                return res.status(200).json({ handled: true, reason: 'user_linked' });
              } else {
                await sendWAReply(
                  `⚠️ Não encontrei nenhuma conta no FireCheck com o e-mail *${inputEmail}*.\n\n` +
                  `Verifique se digitou corretamente ou acesse *firecheckapp.com.br* para criar sua conta.`
                );
                return res.status(200).json({ handled: true, reason: 'email_not_found' });
              }
            }

            await sendWAReply(
              `Olá! 👋 Eu sou o *Bill*, assistente inteligente do *FireCheck*.\n\n` +
              `Ainda não encontrei seu WhatsApp vinculado a uma conta no sistema.\n\n` +
              `👉 *Para vincular agora:* Responda a esta mensagem enviando apenas o seu *e-mail de cadastro* no FireCheck (ex: *seuemail@empresa.com*).\n\n` +
              `Ou configure seu WhatsApp no painel em *Configurações > WhatsApp* 📱`
            );
            return res.status(200).json({ handled: true, reason: 'user_not_found' });
          }

          // ── 2. CARREGAR/CRIAR SESSÃO DE CONVERSA ──
          let { rows: convRows } = await pool.query(
            'SELECT * FROM wa_conversations WHERE phone = $1', [phoneRaw]
          );
          let conversation;
          let isFirstInteraction = false;
          if (convRows.length === 0) {
            const { rows: newConv } = await pool.query(
              'INSERT INTO wa_conversations (phone, user_id, store, role, messages) VALUES ($1, $2, $3, $4, $5) RETURNING *',
              [phoneRaw, foundUser.id, foundUser.store, foundUser.role, JSON.stringify([])]
            );
            conversation = newConv[0];
            isFirstInteraction = true;
          } else {
            conversation = convRows[0];
          }

          // ── 3. BUSCAR DADOS DA LOJA PARA CONTEXTO ──
          const userStore = foundUser.store;
          let storeContext = '';

          try {
            // Stats do dia

            const { rows: todaySubs } = await pool.query(
              "SELECT COUNT(*) as total, COUNT(CASE WHEN feedback_info::text LIKE '%warning%' OR feedback_info::text LIKE '%error%' THEN 1 END) as alerts FROM checklist_submissions WHERE store = $1 AND created_at >= $2",
              [userStore, inicioDoDiaSPemUTC()]
            );
            const { rows: allChecklists } = await pool.query(
              'SELECT id, title, recurrence, weekdays, scheduled_date, category FROM checklists WHERE LOWER(store) = LOWER($1)', [userStore]
            );
            const { rows: todayPonto } = await pool.query(
              "SELECT user_name, type, timestamp FROM ponto_records WHERE LOWER(TRIM(store)) = LOWER(TRIM($1)) AND timestamp::date = $2 AND desconsiderada IS NOT TRUE ORDER BY timestamp ASC",
              [userStore, todayDate]
            );
            const { rows: employees } = await pool.query(
              "SELECT id, name, email, role, phone FROM users WHERE store = $1 AND (role = 'funcionario' OR role = 'gestor')", [userStore]
            );
            const { rows: adminData } = await pool.query(
              "SELECT ponto_hora_entrada, ponto_hora_saida, ponto_tolerancia, checklist_limit, checklists_used, plan, timezone FROM users WHERE id = $1",
              [foundUser.role === 'funcionario' ? (await pool.query("SELECT id FROM users WHERE store = $1 AND (role='admin' OR role='master') LIMIT 1", [userStore])).rows[0]?.id : foundUser.id]
            );

            storeContext = `
DADOS DA LOJA "${userStore}" — HOJE (${todayDate}):
- Checklists concluídos hoje: ${todaySubs[0]?.total || 0} (${todaySubs[0]?.alerts || 0} com alertas)
- Total de templates de checklist: ${allChecklists.length}
- Checklists cadastrados: ${allChecklists.map(c => `"${c.title}" (${c.recurrence || 'único'})`).join(', ') || 'nenhum'}
- Registros de ponto hoje: ${todayPonto.length > 0 ? todayPonto.map(p => `${p.user_name}: ${p.type} às ${new Date(p.timestamp).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })}`).join('; ') : 'nenhum registro'}
- Funcionários: ${employees.length > 0 ? employees.map(e => `${e.name} (${e.email})`).join(', ') : 'nenhum cadastrado'}
- Configuração de ponto: Entrada ${adminData[0]?.ponto_hora_entrada || '08:00'}, Saída ${adminData[0]?.ponto_hora_saida || '18:00'}, Tolerância ${adminData[0]?.ponto_tolerancia || 15}min
- Plano: ${adminData[0]?.plan || 'starter'}, Checklists usados: ${adminData[0]?.checklists_used || 0}/${adminData[0]?.checklist_limit || 300}
`;
          } catch (ctxErr) {
            console.error('[WA Bot] Erro ao buscar contexto:', ctxErr.message);
            storeContext = 'Dados da loja indisponíveis no momento.';
          }

          // ── 4. MONTAR HISTÓRICO DA CONVERSA ──
          let msgHistory = [];
          try { msgHistory = typeof conversation.messages === 'string' ? JSON.parse(conversation.messages) : (conversation.messages || []); } catch(e) { msgHistory = []; }

          // Manter últimas 10 mensagens
          if (msgHistory.length > 10) msgHistory = msgHistory.slice(-10);

          // Adicionar mensagem do usuário
          msgHistory.push({ role: 'user', content: incomingText, ts: new Date().toISOString() });

          const conversationText = msgHistory.map(m =>
            m.role === 'user' ? `USUÁRIO: ${m.content}` : `BILL: ${m.content}`
          ).join('\n');

          // ── 5. PROCESSAR COM GEMINI ──
          const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
          if (!apiKey) {
            await sendWAReply('⚠️ Sistema de IA temporariamente indisponível. Tente novamente em alguns minutos.');
            return res.status(200).json({ error: 'no_api_key' });
          }

          const isAdmin = foundUser.role === 'admin' || foundUser.role === 'master';
          const userRoleDesc = isAdmin ? 'ADMINISTRADOR/DONO da loja' : 'FUNCIONÁRIO da loja';

          const systemPrompt = `Você é o BILL, o assistente inteligente com Inteligência Artificial avançada do FireCheck via WhatsApp.
Sua personalidade: Extremamente simpático, amigável, inteligente, fluido e conversacional. Responda com respostas ricas, humanas e coerentes, como se fosse um colega especializado e prestativo!

USUÁRIO: ${foundUser.name} (${foundUser.email}) — ${userRoleDesc}
LOJA: ${userStore}
${isFirstInteraction ? 'NOTA: Esta é a primeira mensagem do usuário nesta conversa. Cumprimente-o com entusiasmo como Bill, assistente do FireCheck, e responda diretamente ao que ele disse!' : ''}
${storeContext}

HISTÓRICO DA CONVERSA:
${conversationText}

═══════════════════════════════════════════
 SUAS CAPACIDADES DE AÇÃO
═══════════════════════════════════════════

Você pode executar AÇÕES retornando JSON com o campo "action". As ações disponíveis são:

${isAdmin ? `
AÇÕES DE ADMIN:
1. CRIAR CHECKLIST: {"action": "create_checklist", "title": "Nome", "tasks": [{"text": "tarefa", "type": "boolean"}], "recurrence": "daily|weekdays|weekly|monthly|quarterly|semiannual|unique", "weekdays": ["seg","ter",...], "category": "geral"}
   - Tipos de task: boolean (sim/não), check (checkbox), rating (1-5 estrelas), numeric (número), multiple (múltipla escolha com options), text (texto livre), itemlist (lista de itens com options)
   - Para multiple/itemlist, inclua o campo "options": ["opção1", "opção2", ...]
   - Máximo 15 tarefas, mínimo 3
   - Se o usuário pedir para criar, CONVERSE com ele para entender o que precisa antes de gerar. Faça 1-2 perguntas curtas.
   
2. CRIAR LISTA DE COMPRAS: {"action": "create_shopping_list", "title": "Nome da Lista", "items": [{"name": "Produto", "unit": "un|kg|L|cx|pct|dz", "minStock": 5, "category": "geral"}], "recurrence": "daily|weekly|monthly"}
   - Categorias de itens: "limpeza", "alimentos", "bebidas", "embalagens", "descartáveis", "escritório", "higiene", "manutenção", "geral"
   - Se o usuário pedir uma lista de compras, CONVERSE para entender os itens antes de gerar.

3. CRIAR FUNCIONÁRIO: {"action": "create_employee", "name": "Nome", "email": "email@x.com", "password": "senha123"}

4. ALTERAR CONFIGURAÇÃO DE PONTO: {"action": "update_config", "field": "ponto_hora_entrada|ponto_hora_saida|ponto_tolerancia", "value": "09:00"}

5. CONSULTAR DADOS: {"action": "query", "type": "stats|checklists|ponto|employees|submissions|quota"}
` : `
AÇÕES DE FUNCIONÁRIO:
1. CONSULTAR DADOS: {"action": "query", "type": "my_checklists|my_ponto|pending"}
`}

═══════════════════════════════════════════
 FORMATO DE RESPOSTA (JSON OBRIGATÓRIO)
═══════════════════════════════════════════
SEMPRE responda em JSON puro com este formato:
{
  "reply": "Texto para enviar ao usuário no WhatsApp (use *negrito*, _itálico_, emojis)",
  "action": null ou objeto com a ação a executar,
  "intent": "saudacao|consulta|criar_checklist|criar_funcionario|configuracao|ajuda|conversa"
}

═══════════════════════════════════════════
 REGRAS DE OURO
═══════════════════════════════════════════
1. Responda de forma fluida, coerente, simpática e natural a QUALQUER conversa do usuário (saudações, perguntas gerais ou comandos do FireCheck).
2. NUNCA invente dados. Use APENAS os dados fornecidos no contexto acima para informações da loja.
3. Seja agradável e conversacional, usando marcações de WhatsApp (*negrito*, _itálico_) e emojis para deixar a leitura leve.
4. Para CRIAR CHECKLIST ou LISTAS: converse amigavelmente primeiro para entender o que o usuário precisa.
5. Se a mensagem for social (ex: "tudo bem com você?"), responda calorosamente e pergunte como pode ajudar na operação da loja!`;

          try {
            const genAI = new GoogleGenerativeAI(apiKey);
            let result;
            const modelNames = ["gemini-2.0-flash", "gemini-1.5-flash", "gemini-1.5-pro"];
            let lastModelErr = null;

            for (const mName of modelNames) {

              try {
                const model = genAI.getGenerativeModel({
                  model: mName,
                  generationConfig: { responseMimeType: "application/json" }
                });
                result = await model.generateContent(systemPrompt);
                if (result && result.response) break;
              } catch(mErr) {
                lastModelErr = mErr;
              }
            }
            if (!result || !result.response) {
              throw lastModelErr || new Error('Não foi possível gerar resposta com o Gemini');
            }
            const responseText = result.response.text();
            let parsed;
            try {
              parsed = JSON.parse(responseText);
            } catch (parseErr) {
              // Tentar extrair JSON de resposta malformada
              const jsonMatch = responseText.match(/\{[\s\S]*\}/);
              if (jsonMatch) parsed = JSON.parse(jsonMatch[0]);
              else throw new Error('Resposta da IA não é JSON válido');
            }

            let finalReply = parsed.reply || 'Desculpe, não consegui processar sua mensagem. Tente novamente.';

            // ── 6. EXECUTAR AÇÃO (se houver) ──
            if (parsed.action && typeof parsed.action === 'object') {
              try {
                if (parsed.action.action === 'create_checklist' || parsed.action.type === 'create_checklist') {
                  const act = parsed.action;
                  const clTitle = act.title;
                  // Toda tarefa nasce com id: o editor de checklists usa o id
                  // como chave — tarefa sem id fazia a digitação numa espelhar
                  // nas outras e a edição corrompia o checklist inteiro.
                  const clTasks = (act.tasks || []).map((t, i) => ({
                    id: t && t.id ? t.id : String(Date.now()) + '-' + i,
                    ...t,
                  }));
                  // O robô fala inglês ('unique'), a listagem fala português
                  // ('unico'): sem a tradução, o checklist avulso criado pelo
                  // WhatsApp reaparecia como pendente TODO dia, para sempre.
                  const clRecurrence = (act.recurrence === 'unique' ? 'unico' : act.recurrence) || 'daily';
                  const clWeekdays = act.weekdays || null;
                  const clCategory = act.category || 'geral';

                  if (clTitle && clTasks.length > 0) {
                    const { rows: newCl } = await pool.query(
                      'INSERT INTO checklists (title, store, tasks, recurrence, weekdays, category) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
                      [clTitle, userStore, JSON.stringify(clTasks), clRecurrence, clWeekdays ? JSON.stringify(clWeekdays) : null, clCategory]
                    );
                    finalReply += `\n\n✅ Checklist *"${clTitle}"* criado com ${clTasks.length} tarefas! Já está disponível para a equipe.`;
                  }
                }

                else if (parsed.action.action === 'create_employee' || parsed.action.type === 'create_employee') {
                  if (!isAdmin) {
                    finalReply = '⚠️ Apenas administradores podem cadastrar funcionários.';
                  } else {
                    const act = parsed.action;
                    const empName = act.name;
                    const empEmail = act.email;
                    const empPass = act.password || 'fire' + Math.random().toString(36).slice(-4);
                    const bcrypt = await import('bcryptjs');
                    const hashedPass = await bcrypt.hash(empPass, 10);
                    
                    // Verificar se email já existe
                    const { rows: existing } = await pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [empEmail]);
                    if (existing.length > 0) {
                      finalReply = `⚠️ Já existe um usuário com o email *${empEmail}*.`;
                    } else {
                      await pool.query(
                        "INSERT INTO users (name, email, password, role, store, status) VALUES ($1, $2, $3, 'funcionario', $4, 'active')",
                        [empName, empEmail, hashedPass, userStore]
                      );
                      finalReply = `✅ Funcionário *${empName}* cadastrado!\n📧 Email: ${empEmail}\n🔑 Senha: ${empPass}\n\nEle já pode acessar o app.`;
                    }
                  }
                }

                else if (parsed.action.action === 'update_config' || parsed.action.type === 'update_config') {
                  if (!isAdmin) {
                    finalReply = '⚠️ Apenas administradores podem alterar configurações.';
                  } else {
                    const act = parsed.action;
                    const field = act.field;
                    const value = act.value;
                    const allowedFields = ['ponto_hora_entrada', 'ponto_hora_saida', 'ponto_tolerancia'];
                    if (allowedFields.includes(field)) {
                      await pool.query(`UPDATE users SET ${field} = $1 WHERE id = $2`, [value, foundUser.id]);
                      const fieldNames = { ponto_hora_entrada: 'Horário de entrada', ponto_hora_saida: 'Horário de saída', ponto_tolerancia: 'Tolerância' };
                      finalReply = `✅ *${fieldNames[field]}* atualizado para *${value}${field === 'ponto_tolerancia' ? ' minutos' : ''}*.`;
                    }
                  }
                }

                else if (parsed.action.action === 'create_shopping_list' || parsed.action.type === 'create_shopping_list') {
                  if (!isAdmin) {
                    finalReply = '⚠️ Apenas administradores podem criar listas de compras.';
                  } else {
                    const act = parsed.action;
                    const slTitle = act.title;
                    const slItems = act.items || [];
                    const slRecurrence = act.recurrence || 'weekly';

                    if (slTitle && slItems.length > 0) {
                      const { rows: newSl } = await pool.query(
                        'INSERT INTO shopping_lists (store, title, recurrence, category) VALUES ($1, $2, $3, $4) RETURNING *',
                        [userStore, slTitle, slRecurrence, 'geral']
                      );
                      const listId = newSl[0].id;

                      for (let i = 0; i < slItems.length; i++) {
                        const item = slItems[i];
                        await pool.query(
                          'INSERT INTO shopping_items (shopping_list_id, name, unit, min_stock, current_stock, category, sort_order) VALUES ($1, $2, $3, $4, $5, $6, $7)',
                          [listId, item.name, item.unit || 'un', item.minStock || 0, null, item.category || 'geral', i]
                        );
                      }

                      finalReply += `\n\n✅ Lista de compras *"${slTitle}"* criada com ${slItems.length} itens! Já está disponível na seção Compras e Estoques do app. 🛒`;
                    } else {
                      finalReply += '\n\n⚠️ Não foi possível criar a lista. Informe o nome da lista e os itens desejados.';
                    }
                  }
                }

                // Ações de consulta não precisam de execução extra — dados já estão no contexto do Gemini
              } catch (actionErr) {
                console.error('[WA Bot] Erro ao executar ação:', actionErr.message);
                finalReply += '\n\n⚠️ Houve um problema ao executar a ação. Tente novamente.';
              }
            }

            // ── 7. SALVAR HISTÓRICO E RESPONDER ──
            msgHistory.push({ role: 'bill', content: finalReply, ts: new Date().toISOString() });
            if (msgHistory.length > 20) msgHistory = msgHistory.slice(-20);

            await pool.query(
              'UPDATE wa_conversations SET messages = $1, last_intent = $2, updated_at = NOW() WHERE phone = $3',
              [JSON.stringify(msgHistory), parsed.intent || 'conversa', phoneRaw]
            );

            await sendWAReply(finalReply);
            return res.status(200).json({ handled: true, intent: parsed.intent });

          } catch (aiErr) {
            console.error('[WA Bot] Erro Gemini:', aiErr.message);
            await sendWAReply('⚠️ Estou com um probleminha técnico agora. Tente novamente em alguns segundos! 🔧');
            return res.status(200).json({ error: aiErr.message });
          }

        } catch (webhookErr) {
          console.error('[WA Bot] Erro geral webhook:', webhookErr.message);
          return res.status(200).json({ error: webhookErr.message });
        }
      }
      return res.status(200).json({ status: 'webhook_ready' });
    }

    return res.status(200).json({ status: 'online' });
  } catch (err) {
    // Tratar erros de constraint do PostgreSQL com mensagens amigáveis
    if (err.code === '23505') {
      // Unique violation — ex: email duplicado
      if (err.constraint?.includes('email')) {
        return res.status(400).json({ error: 'Este e-mail já está cadastrado no sistema. Use outro e-mail.' });
      }
      return res.status(400).json({ error: 'Este registro já existe no sistema. Verifique os dados e tente novamente.' });
    }
    // O detalhe vai para o log, não para a resposta: err.message de uma falha do
    // Postgres traz nome de tabela, coluna e trecho da consulta.
    console.error('[api] erro não tratado:', err);
    return res.status(500).json({ message: 'Erro interno do servidor. Tente novamente em instantes.' });
  }
}
