import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import API_URL from '../api';
import { anuncioDaOrigem } from '../afiliado';
import { EscolhaDoPlano, ZAP_MAIS_DE_10 } from './LandingPage';
import './LandingPage.css';
import './LandingVisualNovo.css';
import './QuizDaDor.css';
import { PRECO_DEZ, reais } from '../planos';

// Quiz da dor (/diagnostico), pedido do Douglas em 12/12/2026: só para criativo de curiosidade
// na dor, que não conta o que é o produto. As perguntas fazem o dono perceber o problema sozinho;
// o resultado usa SÓ os números que ele deu (nada de "IA analisando" nem risco inventado) e,
// se ele disser que nada acontece, a página diz que talvez ele não precise agora.
// O /quiz antigo (QuizFunnel.jsx) é de abril/2026 e dá "risco MUITO ALTO" para todo mundo.

const PERGUNTAS = [
  {
    id: 'saber',
    titulo: 'Quando você não está na loja, como sabe se a equipe fez o que tinha que fazer?',
    opcoes: ['Não sei. Só descubro quando chego', 'Pergunto no WhatsApp e confio na resposta', 'Peço foto, mas não dá tempo de olhar todas', 'Tenho alguém de confiança que confere'],
  },
  {
    id: 'vezes',
    titulo: 'Na última semana, quantas vezes você chegou e algo não estava feito?',
    ajuda: 'Limpeza, validade, reposição, fechamento, geladeira...',
    opcoes: ['Nenhuma', '1 ou 2 vezes', '3 a 5 vezes', 'Mais de 5 vezes'],
  },
  {
    id: 'desculpa',
    titulo: 'Quando você pergunta por que não foi feito, o que costuma ouvir?',
    opcoes: ['"Esqueci"', '"Achei que era outra pessoa"', '"Eu fiz sim", e você não tem como provar que não', 'Ninguém fala nada, eu que descubro', 'Isso não acontece aqui'],
  },
  {
    id: 'tempo',
    titulo: 'Quanto tempo por dia você gasta cobrando, conferindo ou repetindo a mesma ordem?',
    opcoes: ['Menos de 15 minutos', '15 a 30 minutos', '30 minutos a 1 hora', 'Mais de 1 hora'],
  },
  {
    id: 'prejuizo',
    titulo: 'Nos últimos 3 meses, o que já te deu prejuízo por algo que não foi feito?',
    ajuda: 'Pode marcar mais de uma.',
    multipla: true,
    nenhuma: 'Nada disso',
    opcoes: ['Produto ou comida no lixo (validade, geladeira aberta)', 'Cliente reclamou (sujeira, atraso, pedido errado)', 'Equipamento estragou por falta de cuidado', 'Multa ou problema com a vigilância sanitária', 'Nada disso'],
  },
  {
    id: 'valor',
    titulo: 'Num mês ruim, quanto você acha que perdeu com isso?',
    opcoes: ['Nada', 'Até R$ 300', 'R$ 300 a R$ 1.000', 'R$ 1.000 a R$ 3.000', 'Mais de R$ 3.000', 'Não sei dizer'],
  },
  {
    id: 'equipe',
    titulo: 'Quantas pessoas trabalham com você?',
    opcoes: ['Só eu ou mais 1', '2 a 5 pessoas', '6 a 10 pessoas', 'Mais de 10 pessoas'],
  },
];

// A conta só com o que ele respondeu: faixa da semana vezes 4 semanas, minutos do dia vezes 26 dias.
const VEZES_NO_MES = { '1 ou 2 vezes': '4 a 8 vezes', '3 a 5 vezes': '12 a 20 vezes', 'Mais de 5 vezes': 'mais de 20 vezes' };
const HORAS_NO_MES = { 'Menos de 15 minutos': 'até 6,5 horas', '15 a 30 minutos': '6,5 a 13 horas', '30 minutos a 1 hora': '13 a 26 horas', 'Mais de 1 hora': 'mais de 26 horas' };
// Faixas de perda que já passam do plano anual inteiro (R$ 297 no ano).
const PERDA_QUE_PAGA_O_ANO = ['R$ 300 a R$ 1.000', 'R$ 1.000 a R$ 3.000', 'Mais de R$ 3.000'];

export default function QuizDaDor() {
  const navigate = useNavigate();
  const [passo, setPasso] = useState(-1); // -1 capa, 0..6 perguntas, 7 resultado
  const [resp, setResp] = useState({});
  const [marcadas, setMarcadas] = useState([]);
  const [verMesmoAssim, setVerMesmoAssim] = useState(false);
  const [sessionId] = useState(() => Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15));
  const planosRef = useRef(null);
  const viuPlanos = useRef(false);
  const fim = PERGUNTAS.length;

  // A venda que sai do quiz cai separada no painel: o utm_content guardado ganha "QUIZ · ".
  const [anuncio] = useState(() => {
    try {
      const origem = JSON.parse(sessionStorage.getItem('fc_origem') || '[]');
      const i = origem.findIndex(([k]) => k === 'utm_content');
      if (i >= 0 && !String(origem[i][1]).startsWith('QUIZ · ')) origem[i][1] = 'QUIZ · ' + origem[i][1];
      if (i < 0) origem.push(['utm_content', 'QUIZ · direto']);
      sessionStorage.setItem('fc_origem', JSON.stringify(origem));
    } catch { /* sem sessionStorage: segue */ }
    return anuncioDaOrigem() || 'QUIZ · direto';
  });

  const respostas = (r) => ({
    q1: [r.saber, r.vezes].filter(Boolean).join(' | ') || null,
    q2: [r.desculpa, r.tempo].filter(Boolean).join(' | ') || null,
    q3: [(r.prejuizo || []).join(' + '), r.valor].filter(Boolean).join(' | ') || null,
    q4: r.equipe || null,
  });
  const rastrear = (extra = {}, r = resp, p = passo) => fetch(`${API_URL}/api/track-quiz`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
    body: JSON.stringify({ sessionId, step: Math.max(p + 1, 0), completed: p >= fim, clickedCta: false, ...respostas(r), anuncio, ...extra }),
  }).catch(() => {});

  // Visitante ao vivo e tempo na página, como na landing.
  useEffect(() => {
    const ping = () => { fetch(`${API_URL}/api/ping`).catch(() => {}); rastrear(); };
    ping();
    const t = setInterval(ping, 10000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [passo]);

  useEffect(() => { window.scrollTo(0, 0); }, [passo]);

  // "Viram os planos" no painel: quando os planos entram na tela.
  useEffect(() => {
    const alvo = planosRef.current;
    if (!alvo || viuPlanos.current) return;
    const marcar = () => { if (viuPlanos.current) return; viuPlanos.current = true; rastrear({ clickedButton: 'Ver planos' }); };
    if (!('IntersectionObserver' in window)) { marcar(); return; }
    const obs = new IntersectionObserver(([e]) => { if (e.isIntersecting) { marcar(); obs.disconnect(); } });
    obs.observe(alvo);
    return () => obs.disconnect();
  });

  const responder = (opcao) => {
    const q = PERGUNTAS[passo];
    const novas = { ...resp, [q.id]: opcao };
    setResp(novas);
    setPasso(passo + 1);
    rastrear({}, novas, passo + 1);
  };
  const marcar = (opcao) => {
    const q = PERGUNTAS[passo];
    if (opcao === q.nenhuma) { setMarcadas([opcao]); return; }
    setMarcadas((m) => (m.includes(opcao) ? m.filter((x) => x !== opcao) : [...m.filter((x) => x !== q.nenhuma), opcao]));
  };
  const voltar = () => {
    const anterior = PERGUNTAS[passo - 1];
    if (anterior?.multipla) setMarcadas(resp[anterior.id] || []);
    setPasso(passo - 1);
  };

  const assinar = (onde, ciclo = 'anual') => {
    const plano = `checklists10_${ciclo}`;
    try { window.fbq?.('track', 'InitiateCheckout', { content_name: plano, currency: 'BRL', value: PRECO_DEZ[ciclo] }); } catch { /* sem pixel: segue */ }
    rastrear({ clickedCta: true, clickedButton: 'Quiz: ' + onde, checkoutPlan: plano }, resp, fim);
    navigate(`/checkout?plan=${plano}`);
  };
  const zap = () => rastrear({ clickedButton: 'WhatsApp: mais de 10' }, resp, fim);

  const topo = (
    <header className="lp-top"><div className="lp-in">
      <div className="lp-logo qd-logo"><span>Diagnóstico da sua loja</span></div>
    </div></header>
  );

  // ── Capa: não diz o que é o produto (o criativo também não diz).
  if (passo < 0) {
    return (
      <div className="lp qd">
        {topo}
        <section className="lp-sec lp-hero"><div className="lp-in qd-caixa">
          <span className="lp-kicker">7 perguntas · 1 minuto</span>
          <h1 className="qd-h1">Quanto a sua loja perde quando você não está olhando?</h1>
          <p className="lp-sub">Responda 7 perguntas rápidas sobre a sua rotina e veja, com os seus números, onde o dinheiro está escapando.</p>
          <button className="lp-cta qd-cta" onClick={() => { setPasso(0); rastrear({ clickedButton: 'Quiz: começar' }, resp, 0); }}>Começar</button>
          <p className="qd-nota">Sem cadastro. Ninguém vai te ligar.</p>
        </div></section>
      </div>
    );
  }

  // ── Perguntas, uma por tela.
  if (passo < fim) {
    const q = PERGUNTAS[passo];
    return (
      <div className="lp qd">
        {topo}
        <section className="lp-sec"><div className="lp-in qd-caixa">
          <div className="qd-progresso" aria-label={`Pergunta ${passo + 1} de ${fim}`}><i style={{ width: `${((passo + 1) / fim) * 100}%` }} /></div>
          <p className="qd-conta-passo">Pergunta {passo + 1} de {fim}</p>
          <h2 className="qd-h2">{q.titulo}</h2>
          {q.ajuda && <p className="lp-lead">{q.ajuda}</p>}
          <div className="qd-opcoes">
            {q.opcoes.map((o) => (q.multipla
              ? <button key={o} className={'qd-opcao' + (marcadas.includes(o) ? ' on' : '')} aria-pressed={marcadas.includes(o)} onClick={() => marcar(o)}><span className="qd-caixinha" />{o}</button>
              : <button key={o} className="qd-opcao" onClick={() => responder(o)}>{o}</button>))}
          </div>
          {q.multipla && <button className="lp-cta qd-cta" disabled={!marcadas.length} onClick={() => { responder(marcadas); setMarcadas([]); }}>Continuar</button>}
          <button className="qd-voltar" onClick={passo === 0 ? () => setPasso(-1) : voltar}>Voltar</button>
        </div></section>
      </div>
    );
  }

  // ── Resultado: só o que ele respondeu.
  const prejuizos = (resp.prejuizo || []).filter((p) => p !== 'Nada disso');
  const semDor = resp.vezes === 'Nenhuma' && !prejuizos.length && ['Nada', 'Não sei dizer'].includes(resp.valor);
  const confiaEmAlguem = resp.saber === 'Tenho alguém de confiança que confere';
  const maisDe10 = resp.equipe === 'Mais de 10 pessoas';
  const desculpa = resp.desculpa && !['Isso não acontece aqui', 'Ninguém fala nada, eu que descubro'].includes(resp.desculpa) ? resp.desculpa : null;

  if (semDor && !verMesmoAssim) {
    return (
      <div className="lp qd">
        {topo}
        <section className="lp-sec"><div className="lp-in qd-caixa">
          <span className="lp-kicker">Seu resultado</span>
          <h2 className="qd-h2">Pelas suas respostas, sua equipe faz o que tem que fazer.</h2>
          <p className="lp-lead">Você não chegou e encontrou nada por fazer na última semana, e não lembrou de prejuízo nos últimos 3 meses. Então talvez você não precise de nada agora.</p>
          <p className="lp-lead">Guarde este link para quando a equipe crescer ou você começar a ficar menos na loja.</p>
          <button className="qd-voltar" onClick={() => setVerMesmoAssim(true)}>Mesmo assim, quero ver como outras lojas conferem a equipe</button>
        </div></section>
      </div>
    );
  }

  return (
    <div className="lp qd">
      {topo}
      <section className="lp-sec"><div className="lp-in qd-caixa">
        <span className="lp-kicker">Seu resultado</span>
        <h2 className="qd-h2">{confiaEmAlguem ? 'Sua loja só anda certo quando tem alguém olhando.' : 'Você descobre o problema depois que ele já custou dinheiro.'}</h2>
        <p className="lp-lead">A conta abaixo usa só o que você respondeu.</p>
        <div className="qd-contas">
          {VEZES_NO_MES[resp.vezes] && (
            <div className="qd-conta"><b>{VEZES_NO_MES[resp.vezes]}</b><span>por mês você chega e algo não está feito ({resp.vezes.toLowerCase()} por semana, vezes 4 semanas)</span></div>
          )}
          {HORAS_NO_MES[resp.tempo] && (
            <div className="qd-conta"><b>{HORAS_NO_MES[resp.tempo]}</b><span>por mês cobrando, conferindo e repetindo ordem ({resp.tempo.toLowerCase()} por dia, vezes 26 dias)</span></div>
          )}
          {resp.valor && !['Nada', 'Não sei dizer'].includes(resp.valor) && (
            <div className="qd-conta"><b>{resp.valor}</b><span>é o que você mesmo estimou perder num mês ruim{prejuizos.length ? ': ' + prejuizos.map((p) => p.split(' (')[0].toLowerCase()).join(', ') : ''}</span></div>
          )}
        </div>
        {desculpa && <p className="lp-lead">E quando você pergunta, ouve {desculpa.startsWith('"Eu fiz sim"') ? '"eu fiz sim"' : desculpa.toLowerCase()}. Sem prova, vira a palavra dele contra a sua.</p>}
        <p className="lp-lead"><b>O problema não é a equipe ser ruim.</b> É você só ficar sabendo depois: quando chega, quando o cliente reclama ou quando a mercadoria já foi para o lixo.</p>
      </div></section>

      <section className="lp-sec lp-cinza"><div className="lp-in qd-caixa">
        <span className="lp-kicker">O que resolve</span>
        <h2 className="qd-h2">Saber no mesmo minuto, com prova, sem precisar estar lá.</h2>
        <p className="lp-lead">É o que o <b>FireCheck</b> faz:</p>
        <ul className="qd-lista">
          <li><b>Foto em cada tarefa.</b> Seu funcionário marca "feito" e tira a foto ali na hora.</li>
          <li><b>A IA confere se fez mesmo.</b> Bancada suja, lixo cheio, geladeira bagunçada: ela reprova.</li>
          <li><b>Aviso no seu WhatsApp.</b> Passou da hora e ninguém fez? Você sabe na hora, não quando chegar.</li>
        </ul>
        <figure className="qd-print"><img src="/dentro/tela-7.jpg" alt="Tela do FireCheck com a IA reprovando a foto de uma tarefa" loading="lazy" /><figcaption>A IA reprovou a foto: a tarefa volta para o funcionário e você fica sabendo.</figcaption></figure>
        <p className="lp-lead qd-paga">
          {PERDA_QUE_PAGA_O_ANO.includes(resp.valor)
            ? <>Você disse que perde <b>{resp.valor}</b> num mês ruim. O plano anual inteiro custa <b>{reais(PRECO_DEZ.anual)}</b>. Um erro que ele pega já paga o ano.</>
            : <>Um erro que ele pega já paga o ano: o plano anual inteiro custa <b>{reais(PRECO_DEZ.anual)}</b>.</>}
        </p>
      </div></section>

      <section className="lp-sec" id="pricing" ref={planosRef}><div className="lp-in lp-precos">
        <h2>Comece hoje.</h2>
        {maisDe10
          ? <>
              <p className="lp-sub-centro">Com mais de 10 pessoas, a gente monta o preço pelo tamanho da sua equipe.</p>
              <div className="lp-botao-secao"><a className="lp-cta" href={ZAP_MAIS_DE_10} target="_blank" rel="noopener noreferrer" onClick={zap}>Falar no WhatsApp</a></div>
            </>
          : <>
              <p className="lp-sub-centro">Equipe de até 10 pessoas, tudo incluso. 7 dias de garantia, sem fidelidade.</p>
              <EscolhaDoPlano onAssinar={assinar} />
            </>}
      </div></section>
    </div>
  );
}
