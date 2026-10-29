// ── O ponto nas normas brasileiras: o que a lei manda, sem banco ─────────────
//
// Douglas, 28/10/2026: "uma geral no nosso controle de ponto segundo as normas
// do Brasil". A base:
//   - Portaria MTP 671/2021, arts. 73 a 101 (registro eletrônico de ponto). O
//     REP-P é programa em nuvem; o Arquivo Fonte de Dados (AFD) e o Arquivo
//     Eletrônico de Jornada (AEJ) seguem os leiautes publicados no gov.br
//     (inspeção do trabalho › fiscalização), conferidos em 28/10/2026:
//     AFD versão "004" (campos de posição fixa, CRC-16/KERMIT, hash SHA-256
//     encadeado na marcação do REP-P) e AEJ versão "002" (campos com "|").
//   - CLT: arts. 58 §1º (tolerância 5/10 min), 59 (extras e banco de horas),
//     66 (11 h entre jornadas), 71 (intervalo), 73 (noturno), Súmula 146 TST.
//
// Este arquivo é usado pela API (api/index.js) e pelos testes. O "_" no nome
// impede a Vercel de publicá-lo como uma função à parte.
import crypto from 'crypto';

// ── Formatos dos campos ──────────────────────────────────────────────────────

/** Só os dígitos. */
export const digitos = (v) => String(v ?? '').replace(/\D/g, '');

/** Campo alfanumérico: começa pela esquerda e completa com espaços (AFD, item 7). */
export function alfa(v, tamanho) {
  const s = semAcentoForaDoLatin1(String(v ?? '')).slice(0, tamanho);
  return s + ' '.repeat(tamanho - s.length);
}

/** Campo numérico com zeros à esquerda (NSR, CPF). Vazio = espaços. */
export function num(v, tamanho) {
  const d = digitos(v);
  if (!d) return ' '.repeat(tamanho);
  return d.slice(-tamanho).padStart(tamanho, '0');
}

// O arquivo é ISO-8859-1: o que não existe nessa tabela (emoji, aspas curvas)
// vira o equivalente simples em vez de um "?" no meio do nome.
function semAcentoForaDoLatin1(s) {
  return s
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
    .replace(/[^\u0000-ÿ]/g, '')
    .replace(/[\r\n|]/g, ' ');
}

/** O deslocamento do fuso naquele instante, no formato do leiaute: "-0300". */
export function deslocamento(instante, tz = 'America/Sao_Paulo') {
  const d = new Date(instante);
  const partes = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(d).reduce((o, p) => (o[p.type] = p.value, o), {});
  const local = Date.UTC(+partes.year, +partes.month - 1, +partes.day, +partes.hour, +partes.minute, +partes.second);
  const min = Math.round((local - d.getTime()) / 60000);
  const sinal = min < 0 ? '-' : '+';
  const a = Math.abs(min);
  return `${sinal}${String(Math.floor(a / 60)).padStart(2, '0')}${String(a % 60).padStart(2, '0')}`;
}

/** Data e hora local da loja, no formato DH do leiaute: "2021-04-27T16:44:00-0300" (segundos sempre 00). */
export function dh(instante, tz = 'America/Sao_Paulo') {
  const d = new Date(instante);
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(d).reduce((o, x) => (o[x.type] = x.value, o), {});
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00${deslocamento(d, tz)}`;
}

/** "AAAA-MM-dd" no fuso da loja. */
export function dia(instante, tz = 'America/Sao_Paulo') {
  return new Date(instante).toLocaleDateString('en-CA', { timeZone: tz });
}

/** CRC-16/KERMIT (CCITT-TRUE), exigido no AFD do REP-A e do REP-P: "123456789" → "2189". */
export function crc16Kermit(texto) {
  const bytes = Buffer.from(texto, 'latin1');
  let crc = 0x0000;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc & 1) ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

// ── Coletor e fonte ──────────────────────────────────────────────────────────

/** Identificador do coletor (AFD tipo 7, campo 6). */
export const COLETOR = { app: '01', navegador: '02', desktop: '03', dispositivo: '04', outro: '05' };

/** Coletor da batida pelo que o aparelho disse dele. Quiosque = dispositivo eletrônico da loja. */
export function coletorDaBatida(origem, deviceInfo) {
  if (origem === 'quiosque') return COLETOR.dispositivo;
  let info = deviceInfo;
  if (typeof info === 'string') { try { info = JSON.parse(info); } catch { info = {}; } }
  return info && info.nativo === true ? COLETOR.app : COLETOR.navegador;
}

// ── Marcação do REP-P (AFD tipo 7) e o hash encadeado ────────────────────────

/**
 * A linha do tipo 7 e o hash dela. O hash (SHA-256) é calculado sobre os
 * campos 1 a 7 como aparecem na linha mais o hash da marcação anterior da
 * mesma loja, se existir — assim, apagar ou trocar uma marcação no meio
 * quebra a corrente de todas as que vieram depois.
 */
export function marcacaoTipo7({ nsr, marcadoEm, cpf, gravadoEm, coletor, offline = false, hashAnterior = '', tz }) {
  const campos = num(nsr, 9) + '7' + dh(marcadoEm, tz) + num(cpf, 12) + dh(gravadoEm, tz) + num(coletor, 2) + (offline ? '1' : '0');
  const hash = crypto.createHash('sha256').update(campos + (hashAnterior || ''), 'latin1').digest('hex');
  return { linha: campos + hash, hash };
}

// ── AFD ─────────────────────────────────────────────────────────────────────

const comCrc = (linha) => linha + crc16Kermit(linha);

/**
 * O Arquivo Fonte de Dados do REP-P, pronto para gravar em latin1.
 * `eventos`: marcações (tipo 7, com nsr/marcadoEm/cpf/gravadoEm/coletor/offline/hash)
 * e eventos de cadastro (tipo 2: empresa; tipo 5: empregado I/A/E), em qualquer ordem.
 */
export function montarAfd({ empresa, rep, inicio, fim, geradoEm = new Date(), tz, eventos }) {
  const linhas = [];
  linhas.push(comCrc(
    '000000000' + '1' + (empresa.tipoDoc === '2' ? '2' : '1') + alfa(digitos(empresa.doc), 14) + num(empresa.cnoCaepf, 14)
    + alfa(empresa.razaoSocial, 150) + num(rep.inpi, 17) + inicio + fim + dh(geradoEm, tz) + '004'
    + (rep.tipoDocDesenvolvedor === '2' ? '2' : '1') + alfa(digitos(rep.docDesenvolvedor), 14) + alfa('', 30)
  ));
  const conta = { 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 7: 0 };
  for (const e of [...eventos].sort((a, b) => Number(a.nsr) - Number(b.nsr))) {
    if (e.tipo === 7) {
      // A linha é a gravada na hora da marcação (com o hash daquele momento):
      // refazer aqui a partir de dados de agora mudaria a prova.
      const linha = e.linha || marcacaoTipo7({ ...e, tz }).linha;
      linhas.push(linha);
    } else if (e.tipo === 2) {
      linhas.push(comCrc(
        num(e.nsr, 9) + '2' + dh(e.gravadoEm, tz) + num(e.cpfResponsavel, 14) + (e.tipoDoc === '2' ? '2' : '1')
        + alfa(digitos(e.doc), 14) + num(e.cnoCaepf, 14) + alfa(e.razaoSocial, 150) + alfa(e.local, 100)
      ));
    } else if (e.tipo === 5) {
      linhas.push(comCrc(
        num(e.nsr, 9) + '5' + dh(e.gravadoEm, tz) + alfa(e.operacao, 1) + num(e.cpf, 12) + alfa(e.nome, 52)
        + alfa(e.demais || '', 4) + num(e.cpfResponsavel, 11)
      ));
    } else if (e.tipo === 6) {
      linhas.push(num(e.nsr, 9) + '6' + dh(e.gravadoEm, tz) + num(e.evento, 2));
    } else continue;
    conta[e.tipo] += 1;
  }
  linhas.push('999999999' + [2, 3, 4, 5, 6, 7].map((t) => num(conta[t] || 0, 9)).join('') + '9');
  linhas.push(alfa('ASSINATURA_DIGITAL_EM_ARQUIVO_P7S', 100));
  return linhas.join('\r\n') + '\r\n';
}

/** Nome do arquivo: AFD + nº INPI + CNPJ/CPF do empregador + "REP_P". */
export function nomeDoAfd(rep, empresa) {
  return `AFD${digitos(rep.inpi) || '00000000000000000'}${digitos(empresa.doc) || '00000000000000'}REP_P.txt`;
}

// ── AEJ ─────────────────────────────────────────────────────────────────────

const campos = (...c) => c.map((v) => semAcentoForaDoLatin1(String(v ?? ''))).join('|');
const hhmm = (h) => String(h || '').replace(':', '').slice(0, 4);

/**
 * O Arquivo Eletrônico de Jornada, gerado pelo programa de tratamento.
 * `vinculos`: [{ id, cpf, nome, matricula?, horario: { codigo, minutos, pares:[[ent,sai],...] } | null,
 *               marcacoes: [{ instante, tipo:'E'|'S'|'D', seq, fonte:'O'|'I', primeiraEntrada, motivo }],
 *               ausencias: [{ tipo:1|2|3|4, data, minutos?, movimento?:1|2 }] }]
 */
export function montarAej({ empresa, rep, ptrp, inicio, fim, geradoEm = new Date(), tz, vinculos }) {
  const reg = { '01': 0, '02': 0, '03': 0, '04': 0, '05': 0, '06': 0, '07': 0, '08': 0 };
  const linhas = [];
  const add = (tipo, ...c) => { reg[tipo] += 1; linhas.push(campos(tipo, ...c)); };
  add('01', empresa.tipoDoc === '2' ? '2' : '1', digitos(empresa.doc), '', '', empresa.razaoSocial, inicio, fim, dh(geradoEm, tz), '002');
  add('02', '1', '3', num(rep.inpi, 17));
  const horarios = new Map();
  for (const v of vinculos) if (v.horario && !horarios.has(v.horario.codigo)) horarios.set(v.horario.codigo, v.horario);
  for (const v of vinculos) add('03', v.id, num(v.cpf, 11), v.nome);
  for (const h of horarios.values()) add('04', h.codigo, h.minutos, ...h.pares.flat().map(hhmm));
  for (const v of vinculos) {
    for (const m of v.marcacoes) {
      add('05', v.id, dh(m.instante, tz), m.fonte === 'O' ? '1' : '', m.tipo, String(m.seq || 1).padStart(3, '0'),
        m.fonte, m.primeiraEntrada && v.horario ? v.horario.codigo : '', (m.tipo === 'D' || m.fonte === 'I') ? (m.motivo || 'Ajuste') : '');
    }
  }
  for (const v of vinculos) if (v.matricula) add('06', v.id, v.matricula);
  for (const v of vinculos) {
    for (const a of v.ausencias || []) add('07', v.id, a.tipo, a.data, a.tipo === 3 ? a.minutos : '', a.tipo === 3 ? a.movimento : '');
  }
  add('08', ptrp.nome, ptrp.versao, ptrp.tipoDoc === '2' ? '2' : '1', digitos(ptrp.doc), ptrp.razaoSocial, ptrp.email);
  linhas.push(campos('99', ...Object.values(reg)));
  linhas.push(alfa('ASSINATURA_DIGITAL_EM_ARQUIVO_P7S', 100));
  return linhas.join('\r\n') + '\r\n';
}

// ── Documentos ──────────────────────────────────────────────────────────────

/** CPF válido (dígitos verificadores). */
export function cpfValido(v) {
  const c = digitos(v);
  if (c.length !== 11 || /^(\d)\1{10}$/.test(c)) return false;
  const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += +c[i] * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
  return dv(9) === +c[9] && dv(10) === +c[10];
}

/** CNPJ válido (dígitos verificadores). */
export function cnpjValido(v) {
  const c = digitos(v);
  if (c.length !== 14 || /^(\d)\1{13}$/.test(c)) return false;
  const dv = (n) => { const pesos = n === 12 ? [5,4,3,2,9,8,7,6,5,4,3,2] : [6,5,4,3,2,9,8,7,6,5,4,3,2]; let s = 0; for (let i = 0; i < n; i++) s += +c[i] * pesos[i]; const r = s % 11; return r < 2 ? 0 : 11 - r; };
  return dv(12) === +c[12] && dv(13) === +c[13];
}

// ── Feriados nacionais (Lei 662/1949, 6.802/1980, 14.759/2023) ───────────────

function pascoa(ano) {
  const a = ano % 19, b = Math.floor(ano / 100), c = ano % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31), diaDoMes = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(ano, mes - 1, diaDoMes));
}

/** Feriados nacionais do ano: [{ data: 'AAAA-MM-dd', nome }]. Carnaval e Corpus Christi são ponto facultativo e ficam de fora. */
export function feriadosNacionais(ano) {
  const sextaSanta = new Date(pascoa(ano).getTime() - 2 * 86400000).toISOString().slice(0, 10);
  const lista = [
    [`${ano}-01-01`, 'Confraternização Universal'],
    [sextaSanta, 'Sexta-feira Santa'],
    [`${ano}-04-21`, 'Tiradentes'],
    [`${ano}-05-01`, 'Dia do Trabalho'],
    [`${ano}-09-07`, 'Independência do Brasil'],
    [`${ano}-10-12`, 'Nossa Senhora Aparecida'],
    [`${ano}-11-02`, 'Finados'],
    [`${ano}-11-15`, 'Proclamação da República'],
    [`${ano}-12-25`, 'Natal'],
  ];
  if (ano >= 2024) lista.push([`${ano}-11-20`, 'Dia Nacional de Zumbi e da Consciência Negra']);
  return lista.map(([data, nome]) => ({ data, nome })).sort((a, b) => a.data.localeCompare(b.data));
}

// ── Apuração da jornada pela CLT ─────────────────────────────────────────────
//
// Os horários entram em "segundos de parede" (a hora local da loja contada como
// se fosse UTC, como o banco devolve com EXTRACT(EPOCH FROM timestamp)): assim
// a hora do relógio é (seg / 60) % 1440, sem fuso no meio.

const minutoDoRelogio = (seg) => Math.floor(seg / 60) % 1440;
const hm = (texto) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(texto || ''));
  return m ? +m[1] * 60 + +m[2] : null;
};

/** Minutos dentro do horário noturno urbano (22h às 5h, CLT art. 73 §2º) entre dois instantes. */
export function minutosNoturnos(iniSeg, fimSeg) {
  let n = 0;
  for (let s = iniSeg; s < fimSeg; s += 60) {
    const m = minutoDoRelogio(s);
    if (m >= 22 * 60 || m < 5 * 60) n += 1;
  }
  return n;
}

/** Intervalo mínimo do art. 71: mais de 6 h → 1 h; de 4 h a 6 h → 15 min; até 4 h → nenhum. */
export function intervaloExigido(trabalhadoMin) {
  if (trabalhadoMin > 6 * 60) return 60;
  if (trabalhadoMin > 4 * 60) return 15;
  return 0;
}

/**
 * Tolerância do art. 58 §1º: variações de até 5 min em cada marcação, somando
 * até 10 min no dia, não são descontadas nem viram hora extra. Passou disso,
 * conta o tempo todo (Súmula 366 do TST). Compara as batidas, em ordem, com os
 * horários previstos do dia (entrada, saída do intervalo, volta, saída).
 */
export function dentroDaTolerancia(marcacoesSeg, previstos, { porMarcacao = 5, diaria = 10 } = {}) {
  const alvo = previstos.filter((x) => x !== null);
  if (alvo.length === 0 || marcacoesSeg.length !== alvo.length) return false;
  let soma = 0;
  for (let i = 0; i < alvo.length; i++) {
    let d = Math.abs(minutoDoRelogio(marcacoesSeg[i]) - alvo[i]);
    d = Math.min(d, 1440 - d);
    if (d > porMarcacao) return false;
    soma += d;
  }
  return soma <= diaria;
}

/**
 * A apuração de um dia. `pares`: [{ ini, fim }] em segundos de parede.
 * `jornada`: { horaEntrada, horaSaida, intervaloInicio, intervaloFim } (texto "HH:MM") ou null.
 * `esperadoMin`: o que a escala manda trabalhar (já sem o intervalo); 0 em folga.
 * `domingoOuFeriado`: o dia é descanso (domingo de folga ou feriado) — extra a 100% (Súmula 146 TST).
 * Devolve minutos: trabalhado (com a hora noturna reduzida), noturno, extras 50/100, atraso,
 * intervalo feito e suprimido, e se passou do limite de 2 h extras (art. 59).
 */
export function apurarDia({ pares, jornada, esperadoMin, domingoOuFeriado = false, tolerancia }) {
  const ordenados = [...pares].sort((a, b) => a.ini - b.ini);
  const real = ordenados.reduce((s, p) => s + Math.round((p.fim - p.ini) / 60), 0);
  const noturno = ordenados.reduce((s, p) => s + minutosNoturnos(p.ini, p.fim), 0);
  // Hora noturna de 52'30": cada 52,5 min reais valem 60 (o acréscimo é 1/7).
  const reducao = Math.round(noturno / 7);
  const trabalhado = real + reducao;

  let intervalo = 0;
  for (let i = 1; i < ordenados.length; i++) intervalo += Math.max(0, Math.round((ordenados[i].ini - ordenados[i - 1].fim) / 60));
  const exigido = intervaloExigido(real);
  const intervaloSuprimido = ordenados.length === 0 ? 0 : Math.max(0, exigido - intervalo);

  let diferenca = trabalhado - (esperadoMin || 0);
  if (jornada && esperadoMin > 0) {
    const marcacoes = ordenados.flatMap((p) => [p.ini, p.fim]);
    const previstos = jornada.intervaloInicio && jornada.intervaloFim
      ? [hm(jornada.horaEntrada), hm(jornada.intervaloInicio), hm(jornada.intervaloFim), hm(jornada.horaSaida)]
      : [hm(jornada.horaEntrada), hm(jornada.horaSaida)];
    if (Math.abs(diferenca) <= (tolerancia?.diaria ?? 10) && dentroDaTolerancia(marcacoes, previstos, tolerancia)) diferenca = 0;
  }
  const extra = Math.max(0, diferenca);
  return {
    trabalhado_min: trabalhado,
    real_min: real,
    noturno_min: noturno,
    reducao_noturna_min: reducao,
    intervalo_min: intervalo,
    intervalo_exigido_min: exigido,
    intervalo_suprimido_min: intervaloSuprimido,
    diferenca_min: diferenca,
    extra50_min: domingoOuFeriado ? 0 : extra,
    extra100_min: domingoOuFeriado ? extra : 0,
    atraso_min: Math.max(0, -diferenca),
    acima_do_limite_de_extra: extra > 120,
  };
}

/** Descanso entre jornadas (art. 66): minutos entre a última saída de um dia e a primeira entrada do seguinte. */
export function descansoEntreJornadas(saidaSeg, entradaSeg) {
  return Math.round((entradaSeg - saidaSeg) / 60);
}

// ── Prazo do banco de horas (CLT art. 59 §§ 2º, 5º e 6º) ─────────────────────
//
// Hora a mais que vai para o banco tem prazo para ser compensada: 6 meses no
// acordo individual escrito, 1 ano no acordo ou convenção coletiva. O que não
// foi compensado no prazo deixa o banco e tem de ser pago como hora extra (50%).
// As compensações (dias com saldo negativo) usam primeiro as horas mais antigas.

const somarMeses = (dataISO, meses) => {
  const [a, m, d] = dataISO.split('-').map(Number);
  const alvo = new Date(Date.UTC(a, m - 1 + meses, 1));
  const ultimo = new Date(Date.UTC(alvo.getUTCFullYear(), alvo.getUTCMonth() + 1, 0)).getUTCDate();
  alvo.setUTCDate(Math.min(d, ultimo));
  return alvo.toISOString().slice(0, 10);
};

/**
 * `movimentos`: [{ data: 'AAAA-MM-DD', minutos }] em ordem de data (positivo
 * = crédito, negativo = compensação/débito). Devolve o saldo que vale no banco,
 * as horas vencidas (a pagar como extra) e as que vencem nos próximos 30 dias.
 */
export function prazoDoBanco(movimentos, meses = 6, hoje) {
  const fila = []; // créditos em aberto: { data, vence, minutos }
  const vencidas = [];
  let devendo = 0; // compensado a mais do que havia no banco
  const vencerAte = (dia) => {
    while (fila.length && fila[0].vence <= dia) {
      const c = fila.shift();
      if (c.minutos > 0) vencidas.push({ credito_em: c.data, venceu_em: c.vence, minutos: c.minutos });
    }
  };
  for (const mov of [...movimentos].sort((a, b) => a.data.localeCompare(b.data))) {
    vencerAte(mov.data);
    if (mov.minutos > 0) {
      let m = mov.minutos;
      if (devendo > 0) { const usa = Math.min(devendo, m); devendo -= usa; m -= usa; }
      if (m > 0) fila.push({ data: mov.data, vence: somarMeses(mov.data, meses), minutos: m });
    } else if (mov.minutos < 0) {
      let falta = -mov.minutos;
      while (falta > 0 && fila.length) {
        const usa = Math.min(falta, fila[0].minutos);
        fila[0].minutos -= usa;
        falta -= usa;
        if (fila[0].minutos === 0) fila.shift();
      }
      devendo += falta;
    }
  }
  vencerAte(hoje);
  const em30 = somarMeses(hoje, 1);
  const aberto = fila.reduce((s, c) => s + c.minutos, 0);
  return {
    meses,
    saldo_min: aberto - devendo,
    vencidas,
    vencidas_min: vencidas.reduce((s, v) => s + v.minutos, 0),
    a_vencer: fila.filter((c) => c.vence <= em30).map((c) => ({ credito_em: c.data, vence_em: c.vence, minutos: c.minutos })),
    proximo_vencimento: fila[0]?.vence || null,
  };
}
