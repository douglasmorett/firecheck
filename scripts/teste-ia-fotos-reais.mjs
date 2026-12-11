// Roda a conferência da IA (Gemini de verdade) num conjunto de fotos reais e compara
// a régua antiga com a nova. Uso: node scripts/teste-ia-fotos-reais.mjs <pasta-do-conjunto> [api/index.js antigo]
// A pasta tem casos.json (texto, critério, tipo, done, fotos) e as fotos. Lê GEMINI_API_KEY do ambiente.
import fs from 'fs';
import { GoogleGenerativeAI } from '@google/generative-ai';
const [pasta, antigoPath] = process.argv.slice(2);
const pega = (s, n) => { const i = s.indexOf('function ' + n + '('); if (i < 0) return ''; let d = 0, j = s.indexOf('{', s.indexOf(')', i)); for (let k = j; k < s.length; k++) { if (s[k] === '`') { k = s.indexOf('`;', k + 1); continue; } if (s[k] === '{') d++; if (s[k] === '}') { d--; if (d === 0) return s.slice(i, k + 1); } } };
const carrega = (arq) => { const s = fs.readFileSync(arq, 'utf8').replace(/\r\n/g, '\n'); const conf = pega(s, 'conferirFotosComIa'); const f = new Function(pega(s, 'respostaDoFuncionario') + '\n' + pega(s, 'promptDaConferencia') + '\n' + pega(s, 'promptDaSegundaOpiniao') + '\n' + (conf ? 'async ' + conf : '') + '\n' + pega(s, 'lerVereditoDaIa') + '\nreturn {resp: typeof respostaDoFuncionario==="function"?respostaDoFuncionario:null, prompt: promptDaConferencia, ler: lerVereditoDaIa, conferir: typeof conferirFotosComIa==="function"?conferirFotosComIa:null};'); return f(); };
const novo = carrega('api/index.js');
const antigo = antigoPath ? carrega(antigoPath) : null;
const model = new GoogleGenerativeAI(process.env.GEMINI_API_KEY).getGenerativeModel({ model: 'gemini-2.5-flash' });
const casos = JSON.parse(fs.readFileSync(pasta + '/casos.json', 'utf8'));
const img = (n) => ({ inlineData: { data: fs.readFileSync(pasta + '/' + n).toString('base64'), mimeType: 'image/jpeg' } });
const roda = async (R, c, multi) => {
  const fotos = multi ? c.fotos : [c.fotos[c.fotos.length - 1]];
  const p = R.resp ? R.prompt(c.texto, c.criterio, { resposta: R.resp({ type: c.tipo, done: c.done, unit: c.unit, options: c.opcoes }), nFotos: fotos.length }) : R.prompt(c.texto, c.criterio);
  const ctx = R.resp ? { resposta: R.resp({ type: c.tipo, done: c.done, unit: c.unit, options: c.opcoes }), nFotos: fotos.length, naoFeita: c.tipo === 'boolean' && c.done === false } : null;
  for (let t = 0; t < 3; t++) { try { if (R.conferir) return await R.conferir(model, c.texto, c.criterio, ctx, fotos.map(img)); const r = await model.generateContent([p, ...fotos.map(img)]); return R.ler(r.response.text()); } catch (e) { if (t === 2) return { resultado: 'ERRO', mensagem: e.message.slice(0, 80) }; await new Promise(r => setTimeout(r, 3000)); } }
};
const linhas = [];
for (const c of casos) {
  const a = antigo ? await roda(antigo, c, false) : null;
  const n = await roda(novo, c, true);
  linhas.push({ i: c.i, esperado: c.esperado, antes: c.antes, antigo: a?.resultado, novo: n.resultado, msg: n.mensagem, tarefa: c.texto.slice(0, 55) });
  console.log(c.i, '| esperado:', c.esperado || '-', '| antes:', c.antes, '| antigo agora:', a?.resultado ?? '-', '| novo:', n.resultado, '|', c.texto.slice(0, 50), '|', n.mensagem);
}
const reprov = (k) => linhas.filter(l => l[k] === 'reprovado').length;
console.log(`\nreprovações  antes(produção): ${reprov('antes')}  antigo agora: ${antigo ? reprov('antigo') : '-'}  novo: ${reprov('novo')}`);
const comEsperado = linhas.filter(l => l.esperado);
const erros = linhas.filter(l => l.novo === 'ERRO').length;
if (erros) console.log(`❌ ${erros} chamada(s) da IA falharam: o teste não vale`);
const acertos = comEsperado.filter(l => l.novo !== 'ERRO' && (l.esperado === 'reprovar') === (l.novo === 'reprovado')).length;
console.log(`novo acerta ${acertos} de ${comEsperado.length} casos com gabarito`);
process.exit(erros || (comEsperado.length && acertos < comEsperado.length) ? 1 : 0);
