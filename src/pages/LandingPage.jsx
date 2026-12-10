import { useState, useEffect, useRef } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import API_URL from '../api';
import { anuncioDaOrigem } from '../afiliado';
import './LandingPage.css';
import './LandingVisualNovo.css';
import { DemoModulo, IlustraPasso } from './DemoModulos';
import { ClipboardCheck, Users, MessageCircle, Truck, FileText, Headset } from 'lucide-react';
import { CAKTO_DEZ, PRECO_DEZ, ANUAL_POR_MES, ECONOMIA_ANUAL, DESCONTO_ANUAL_PCT, PARCELA_ANUAL_12X, reais } from '../planos';

// Página inicial do site (firecheckapp.com.br), feita para o celular primeiro:
// quem chega pelo anúncio vê a promessa, o vídeo e o botão sem rolar, e a barra
// fixa no pé mantém o botão à mão até o fim da página.
//
// 09/12/2026 (Douglas: "só 1 plano de 67 para até 10 pessoas e o anual 497", na régua do
// Kevones e da página da calculadora): um plano só, chave Mensal/Anual abrindo no anual
// com o valor de verdade; um texto de botão só, repetido no fim de cada seção; faixa de
// garantia; mais de 10 pessoas vira uma linha para o WhatsApp, sem cartão concorrente.

// A dor com a conta à mostra (exemplo, não dado de cliente): cada uma passa do plano anual.
const CONTAS = [
  { img: '/telas/conta-geladeira.jpg', dor: 'Quanto você perde toda vez que o funcionário deixa a geladeira aberta e ninguém te avisa?', valor: 583.70, calc: '13 kg de carne a R$ 44,90 o quilo, no lixo', cura: 'a temperatura entra no checklist de fechamento, com foto. Ninguém fez? O aviso chega no seu WhatsApp na hora.' },
  { img: '/telas/conta-lixo.jpg', dor: 'Quanto você perde toda vez que a comida vai para o lixo e ninguém anota?', valor: 520.50, calc: 'R$ 17,35 por dia, durante 30 dias: só um mês', cura: 'todo descarte é registrado com foto, motivo e valor. Você vê para onde vai o dinheiro e corta na raiz.' },
  { img: '/telas/conta-vazia.jpg', dor: 'Quanto você perde toda vez que dá um comando e, quando chega na loja, não foi cumprido?', valor: 942.30, calc: 'mandou fazer o pedido, ninguém fez, e o produto acabou no sábado: 27 pedidos de R$ 34,90 perdidos', cura: 'cada tarefa tem hora para ser feita, com foto. Passou da hora e ninguém fez? Você fica sabendo no WhatsApp antes de virar prejuízo.' },
];

// O mesmo texto em todo botão que rola até o preço (só os do plano levam ao pagamento).
// Douglas 09/12/2026: o cliente quer a solução, não o produto ("Quero o FireCheck" saiu).
const CTA = 'Quero ter o controle da minha operação';

// Faixa de segmentos (10/12/2026): saíram os nomes de empresa de exemplo; a prova real entra com os depoimentos.
const SEGMENTOS = ['Restaurantes e lanchonetes', 'Academias', 'Hotéis e pousadas', 'Transporte e frota', 'Clínicas', 'Padarias e mercados', 'Salões e estética', 'Pet shops', 'Franquias', 'Oficinas e concessionárias', 'Lojas e comércio', 'Sorveterias e cafés'];

const SETORES = [
  ['/dirty-grill.png', 'Cozinha Comercial', 'Crostas de gordura carbonizada na lateral direita da chapa. Refaça a limpeza.', 'Notificar funcionário'],
  ['/gym-treadmill.webp', 'Academia Fitness', 'Suor não higienizado no painel da esteira 3. Limpeza incompleta.', 'Notificar recepcionista'],
  ['/fleet-tire.webp', 'Logística e Frota', 'Desgaste excessivo detectado no pneu traseiro direito. Abaixo do indicador TWI.', 'Bloquear veículo'],
  ['/hotel-bed.webp', 'Hotelaria', 'Lençol amassado e travesseiros fora de esquadro. Arrumação fora do padrão da rede.', 'Notificar camareira'],
];

// Cada módulo, com o que ele faz hoje (conferido nas telas gravadas dos tutoriais do app).
const DETALHES = [
  {
    id: 'checklist', icone: '✅', nome: 'Checklist com IA',
    titulo: <>Checklist que a IA <em>monta e confere.</em></>,
    texto: 'Abertura, fechamento, limpeza, temperatura, segurança: qualquer rotina vira checklist no celular da equipe.',
    itens: [
      'Crie falando ou escrevendo: a IA faz perguntas e monta as tarefas',
      'Sim/não, número, estrelas, múltipla escolha, lista e texto',
      'Foto tirada na hora pela câmera do app (1 a 4 por tarefa)',
      'A IA confere a foto, reprova o que está fora do padrão e pede para refazer',
      'Repetição diária, semanal, mensal, trimestral ou semestral, para a equipe toda ou pessoas certas',
      'Hora limite por tarefa: passou da hora e ninguém fez, o aviso chega no WhatsApp',
      'Selfie e assinatura na finalização, se você quiser',
      'Resultado com fotos, análise da IA e PDF para guardar',
    ],
  },
  {
    id: 'estoque', icone: '📦', nome: 'Estoque',
    titulo: <>Controle de estoque <em>com estoque mínimo.</em></>,
    texto: 'Cada produto com o seu mínimo. A equipe conta pelo celular e o FireCheck mostra na hora o que está faltando.',
    itens: [
      'Lista de produtos com unidade (kg, L, un) e estoque mínimo',
      'A equipe digita quanto tem e vê "abaixo do mínimo, faltam X"',
      'Ao finalizar, o aviso com a lista de reposição vai para o seu WhatsApp',
      'Histórico de conferências: quem contou, quando e o que ficou abaixo',
      'Relatório item por item, com a observação deixada pela equipe',
      'Entrada e saída de produtos registradas pelo celular',
    ],
  },
  {
    id: 'compras', icone: '🛒', nome: 'Lista de compras',
    titulo: <>Lista de compras <em>que se monta sozinha.</em></>,
    texto: 'O que ficou abaixo do mínimo na contagem já aparece com a quantidade que falta. Você compra o certo, sem achismo.',
    itens: [
      'Listas por rotina: compras da semana, hortifrúti do dia',
      'Cada item com quanto precisa ter e quanto tem hoje',
      'Responsável e frequência de cada lista',
      'Aviso no WhatsApp quando algo fica abaixo do mínimo',
      'Histórico para saber o que mais falta e quando',
    ],
  },
  {
    id: 'frota', icone: '🚚', nome: 'Frota',
    titulo: <>Checklist de carro e moto <em>antes de sair.</em></>,
    texto: 'Os veículos da empresa com vistoria pelo celular do motorista. Pneu, óleo, lataria: tudo com foto e conferido pela IA.',
    itens: [
      'Cadastro do veículo com placa, modelo, km e foto',
      'Motorista vinculado: a vistoria aparece no celular dele',
      'Você escolhe o que conferir e com que frequência',
      'Pedir uma vistoria na hora, com um toque',
      'Foto de cada item analisada pela IA (ex.: pneus calibrados)',
      'Histórico das vistorias com a placa de cada veículo',
    ],
  },
  {
    id: 'perdas', icone: '🗑️', nome: 'Descarte e perdas',
    titulo: <>Descarte e perdas <em>com foto e valor.</em></>,
    texto: 'O que foi para o lixo deixa de sumir. A equipe registra na hora e o gestor recebe o aviso.',
    itens: [
      'O que foi descartado, quantidade e unidade',
      'Valor estimado em reais e o motivo (vencido, erro de preparo...)',
      'Foto do descarte, tirada na hora',
      'Ocorrências também: freezer parou, equipamento quebrou',
      'O gestor é avisado no WhatsApp a cada registro',
    ],
  },
  {
    id: 'whatsapp', icone: '💬', nome: 'Avisos no WhatsApp',
    titulo: <>Tudo chega no <em>seu WhatsApp.</em></>,
    texto: 'Conecte o WhatsApp da empresa lendo um QR Code. Os avisos saem do seu número para você, seu gerente e quem mais você cadastrar.',
    itens: [
      'Checklist reprovado pela IA, concluído ou atrasado',
      'Estoque abaixo do mínimo, com a lista de reposição',
      'Ocorrência e descarte registrados pela equipe',
      'Você escolhe quais avisos recebe',
    ],
  },
  {
    id: 'painel', icone: '📊', nome: 'Painel e ranking',
    titulo: <>Sua operação <em>numa tela só.</em></>,
    texto: 'Checklists do dia, conformidade, alertas da IA e o ranking da equipe, no celular ou no computador.',
    itens: [
      'Checklists de hoje e quantos foram concluídos',
      'Conformidade geral da loja',
      'Alertas da IA para você agir primeiro',
      'Auditoria em tempo real: quem fez, a que horas, com que foto',
      'Ranking da equipe com pódio e nota de cada um',
    ],
  },
];

function Modulos({ onTestar }) {
  const [ativo, setAtivo] = useState(DETALHES[0].id);
  const m = DETALHES.find((d) => d.id === ativo);
  return (
    <section className="lp-sec lp-cinza" id="modulos">
      <div className="lp-in">
        <h2>Tudo que a sua operação <em>precisa conferir.</em></h2>
        <p className="lp-lead">Um app só para checklist, estoque, compras, frota e perdas. Toque em cada um para ver como funciona.</p>
        <div className="lp-abas" role="tablist">
          {DETALHES.map((d) => (
            <button key={d.id} role="tab" aria-selected={d.id === ativo} className={d.id === ativo ? 'on' : ''} onClick={() => setAtivo(d.id)}>
              <span>{d.icone}</span>{d.nome}{d.opcional && <small> · opcional</small>}
            </button>
          ))}
        </div>
        <div className="lp-mod-det" key={m.id}>
          <div className="lp-mod-txt">
            <h3>{m.titulo}</h3>
            <p>{m.texto}</p>
            <ul>{m.itens.map((i) => <li key={i}>{i}</li>)}</ul>
            <button className="lp-cta" onClick={() => onTestar(`Módulo ${m.nome}: ver planos`)}>{CTA}</button>
          </div>
          <DemoModulo id={m.id} />
        </div>
      </div>
    </section>
  );
}

const FAQ = [
  ['Preciso montar tudo sozinho?', 'Não. Depois de assinar, chame a gente no WhatsApp e mande sua rotina do jeito que tiver (foto do papel, áudio ou lista): montamos os checklists com você.'],
  ['Como eu recebo o acesso?', 'Na hora. Assim que o pagamento passa, a senha chega no WhatsApp e no e-mail que você usou na compra.'],
  ['Funciona no celular da minha equipe?', 'Sim: Android, iPhone e pelo navegador. Você acompanha pelo celular ou pelo computador.'],
  ['Como chega o aviso no WhatsApp?', 'Você conecta o WhatsApp da sua empresa lendo um QR Code. Os avisos saem desse número para você e para quem você cadastrar.'],
  ['A IA confere mesmo a foto?', 'Sim. Ela compara a foto com o que a tarefa pede e escreve o motivo quando reprova. O funcionário refaz e manda de novo.'],
  ['Tenho mais de 10 pessoas. E agora?', 'Chame a gente no WhatsApp: montamos o preço pelo tamanho da sua equipe ou da sua rede.'],
  ['E se eu não gostar?', 'Você tem 7 dias de garantia: pede o cancelamento pelo WhatsApp e devolvemos o valor. Depois disso, cancela quando quiser, sem multa.'],
  ['Posso cancelar quando quiser?', 'Pode. Sem fidelidade e sem multa no plano mensal. No anual, ele só não renova.'],
];

// Selo da garantia em SVG (o mesmo desenho da página da calculadora do FireHub): o prazo é
// texto, então trocar a garantia é trocar DIAS aqui, na Cakto e nos textos, juntos.
function SeloDeGarantia({ tamanho = 150 }) {
  const DIAS = 7;
  return (
    <svg width={tamanho} height={tamanho} viewBox="0 0 200 200" role="img" aria-label={`Selo de garantia de ${DIAS} dias, ou seu dinheiro de volta`} style={{ flexShrink: 0, display: 'block', filter: 'drop-shadow(0 12px 26px rgba(0,0,0,.4))' }}>
      <defs>
        <linearGradient id="selo-ouro" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#F9E08B" /><stop offset=".5" stopColor="#D4A23A" /><stop offset="1" stopColor="#F3D27A" />
        </linearGradient>
        <path id="selo-arco-cima" d="M 34 100 A 66 66 0 0 1 166 100" />
        <path id="selo-arco-baixo" d="M 30 100 A 70 70 0 0 0 170 100" />
      </defs>
      <circle cx="100" cy="100" r="96" fill="url(#selo-ouro)" />
      <circle cx="100" cy="100" r="86" fill="#111827" />
      <circle cx="100" cy="100" r="80" fill="none" stroke="url(#selo-ouro)" strokeWidth="2" strokeDasharray="3 4" />
      <text fontSize="17" fontWeight="900" fill="url(#selo-ouro)" letterSpacing="3" fontFamily="Arial, sans-serif"><textPath href="#selo-arco-cima" startOffset="50%" textAnchor="middle">GARANTIA</textPath></text>
      <text x="100" y="128" textAnchor="middle" fontSize="78" fontWeight="900" fill="url(#selo-ouro)" fontFamily="Arial, sans-serif">{DIAS}</text>
      <text x="100" y="150" textAnchor="middle" fontSize="16" fontWeight="900" fill="#F9E08B" letterSpacing="2" fontFamily="Arial, sans-serif">DIAS</text>
      <text fontSize="11" fontWeight="800" fill="#F3D27A" letterSpacing="1.5" fontFamily="Arial, sans-serif"><textPath href="#selo-arco-baixo" startOffset="50%" textAnchor="middle">DINHEIRO DE VOLTA</textPath></text>
    </svg>
  );
}

// O plano único numa chave Mensal / Anual, um cartão por vez, como na página da calculadora.
// Abre no ANUAL (onde o Kevones faz a maior parte das vendas do produto de R$ 47/R$ 297)
// e mostra o valor de verdade: o total do ano, quanto dá por mês e a economia.
function EscolhaDoPlano({ ciclo, setCiclo, onAssinar }) {
  const anual = ciclo === 'anual';
  return (
    <div className="lp-escolha">
      <div className="lp-troca" role="tablist" aria-label="Plano">
        <button role="tab" aria-selected={!anual} className={!anual ? 'on' : ''} onClick={() => setCiclo('mensal')}>Mensal</button>
        <button role="tab" aria-selected={anual} className={anual ? 'on' : ''} onClick={() => setCiclo('anual')}>Anual · {DESCONTO_ANUAL_PCT}% off</button>
      </div>
      {anual ? (
        <div className="lp-plano lp-plano-unico">
          <span className="tag">{DESCONTO_ANUAL_PCT}% DE DESCONTO</span>
          {/* Douglas 09/12/2026: em destaque o valor por mês e a economia; o valor cheio, pequeno. */}
          <h3>Plano anual</h3>
          <p className="lp-plano-apenas">por apenas</p>
          {/* Os R$ 24,75 são no Pix (R$ 297 de uma vez): no cartão a Cakto põe juros e a parcela vai a R$ 30,58. */}
          <div className="pr"><b>{reais(ANUAL_POR_MES)}</b><span>/mês no Pix</span></div>
          <p className="lp-plano-eco">Você economiza <b>{reais(ECONOMIA_ANUAL)}</b> no ano</p>
          <p className="lp-plano-cheio">No Pix, pago uma única vez: {reais(PRECO_DEZ.anual)}. No cartão: 12x de {reais(PARCELA_ANUAL_12X)}.</p>
          <ul>
            <li>Até 10 pessoas na equipe</li>
            <li>Preço travado por 12 meses</li>
            <li>7 dias de garantia</li>
          </ul>
          <button className="lp-cta" onClick={() => onAssinar('Plano anual: assinar')}>Quero o plano anual</button>
        </div>
      ) : (
        <div className="lp-plano lp-plano-unico sec">
          <h3>Plano mensal</h3>
          <div className="pr"><b>{reais(PRECO_DEZ.mensal)}</b><span>/mês</span></div>
          <p className="lp-plano-mes">Sem fidelidade. Cancele quando quiser.</p>
          <ul>
            <li>Até 10 pessoas na equipe</li>
            <li>7 dias de garantia</li>
          </ul>
          <button className="lp-cta" onClick={() => onAssinar('Plano mensal: assinar')}>Quero o plano mensal</button>
          <button className="lp-plano-troca" onClick={() => setCiclo('anual')}>No anual você economiza <b>{reais(ECONOMIA_ANUAL)}</b>. Ver o anual</button>
        </div>
      )}
    </div>
  );
}

const ZAP = 'https://wa.me/5522981118514?text=Olá,%20estou%20no%20site%20do%20FireCheck%20e%20gostaria%20de%20tirar%20uma%20dúvida.';
const ZAP_MAIS_DE_10 = 'https://wa.me/5522981118514?text=Olá,%20tenho%20mais%20de%2010%20funcionários%20e%20gostaria%20de%20um%20plano%20personalizado%20do%20FireCheck.';

// QR ilustrativo (desenho fixo, não é um código de verdade).
function QrIlustrativo() {
  const n = 21, quadros = [];
  const canto = (x, y) => (x < 7 && y < 7) || (x >= n - 7 && y < 7) || (x < 7 && y >= n - 7);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    let on;
    if (canto(x, y)) { const cx = x < 7 ? x : x - (n - 7), cy = y < 7 ? y : y - (n - 7); on = cx === 0 || cx === 6 || cy === 0 || cy === 6 || (cx >= 2 && cx <= 4 && cy >= 2 && cy <= 4); }
    else on = ((x * 7 + y * 13 + x * y) % 5) < 2;
    if (on) quadros.push(<rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" />);
  }
  return <svg viewBox={`-1 -1 ${n + 2} ${n + 2}`} aria-hidden="true"><rect x="-1" y="-1" width={n + 2} height={n + 2} fill="#fff" /><g fill="#111">{quadros}</g></svg>;
}

export default function LandingPage() {
  const navigate = useNavigate();
  const [billingCycle, setBillingCycle] = useState('anual'); // 'mensal' ou 'anual': abre no anual, como a calculadora (09/12/2026)
  const [videoTocando, setVideoTocando] = useState(false);
  const [videoAcabou, setVideoAcabou] = useState(false);
  const [rodandoMudo, setRodandoMudo] = useState(false);
  const [barraVisivel, setBarraVisivel] = useState(false);
  const videoRef = useRef(null);
  const heroCtaRef = useRef(null);
  const [sessionId] = useState(() => Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15));

  const handleTrackAndNavigate = (buttonName, path, checkoutPlan) => {
    fetch(`${API_URL}/api/track-quiz`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // keepalive: o "Assinar" sai da página logo em seguida (vai para a Cakto).
      keepalive: true,
      body: JSON.stringify({ sessionId, step: 0, completed: false, clickedCta: true, clickedButton: buttonName, checkoutPlan }),
    }).catch(() => {});
    if (path) {
      if (path.startsWith('http')) window.open(path);
      else navigate(path);
    }
  };
  // Sem teste grátis desde 21/11/2026 (Douglas): os botões levam aos planos, e os planos ao pagamento.
  const testar = (onde) => { try { handleTrackAndNavigate(onde, '#pricing'); } catch { /* só rastreio */ } document.getElementById('pricing')?.scrollIntoView({ behavior: 'smooth' }); };
  // O plano_ciclo vai junto para o painel de conversão (Master › Site Principal), e o pixel
  // recebe o InitiateCheckout com o valor do plano (antes o caminho direto para a Cakto não
  // avisava a Meta de checkout nenhum, só a compra).
  const assinar = (onde) => {
    const plano = `checklists10_${billingCycle}`;
    try { window.fbq?.('track', 'InitiateCheckout', { content_name: plano, currency: 'BRL', value: PRECO_DEZ[billingCycle] }); } catch { /* sem pixel: segue */ }
    handleTrackAndNavigate(onde, `/checkout?plan=${plano}`, plano);
  };
  // Botão no fim de cada seção (como na calculadora): rola até o preço.
  const BotaoDaSecao = ({ onde }) => <div className="lp-botao-secao"><button className="lp-cta" onClick={() => testar(onde)}>{CTA}</button></div>;
  const zapClicado = () => handleTrackAndNavigate('WhatsApp: dúvida', null);
  const irPara = (id) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });

  // Visitante ao vivo e tempo na página (painel Master), como antes.
  useEffect(() => {
    const ping = () => {
      fetch(`${API_URL}/api/ping`).catch(() => {});
      fetch(`${API_URL}/api/track-quiz`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, step: 0, completed: false, clickedCta: false, q1: null, q2: null, q3: null, q4: null, anuncio: anuncioDaOrigem() }),
      }).catch(() => {});
    };
    ping();
    const interval = setInterval(ping, 10000);
    return () => clearInterval(interval);
  }, [sessionId]);

  // A barra do pé aparece quando o botão do topo sai da tela.
  useEffect(() => {
    const alvo = heroCtaRef.current;
    if (!alvo || !('IntersectionObserver' in window)) { setBarraVisivel(true); return; }
    const obs = new IntersectionObserver(([e]) => setBarraVisivel(!e.isIntersecting && e.boundingClientRect.top < 0));
    obs.observe(alvo);
    return () => obs.disconnect();
  }, []);

  // O clipe roda sozinho e sem som quando a página assenta (10/12/2026: com o botão, 1 play em 157 visitas).
  useEffect(() => {
    const v = videoRef.current;
    if (!v || navigator.connection?.saveData || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const t = setTimeout(() => {
      if (!v.paused) return;
      v.muted = true; v.loop = true;
      v.play().then(() => setRodandoMudo(true)).catch(() => {});
    }, 1500);
    return () => clearTimeout(t);
  }, []);

  const tocarVideo = () => {
    const v = videoRef.current;
    if (!v) return;
    v.loop = false;
    v.currentTime = 0;
    v.muted = false;
    setRodandoMudo(false);
    v.play().catch(() => {});
    setVideoTocando(true);
    handleTrackAndNavigate('video_play', null);
  };

  return (
    <div className="lp">
      <header className="lp-top">
        <div className="lp-in">
          <div className="lp-logo"><img src="/icon-192.png" alt="" /><span><b>Fire</b>Check</span></div>
          <nav className="lp-nav">
            <button className="lp-so-desk" onClick={() => irPara('como-funciona')}>Como funciona</button>
            <button className="lp-so-desk" onClick={() => irPara('pricing')}>Preço</button>
            <button className="lp-so-desk" onClick={() => navigate('/revenda')}>Revenda</button>
            <button className="lp-entrar" onClick={() => navigate('/login')}>Entrar</button>
          </nav>
        </div>
      </header>

      {/* Promessa + vídeo */}
      <section className="lp-sec lp-hero">
        <div className="lp-in lp-hero-grid">
          <div>
            <span className="lp-kicker">Checklist com IA para equipe de loja</span>
            <h1>Sua equipe faz. <em>A IA confere.</em> Você recebe no WhatsApp.</h1>
            <p className="lp-sub">Checklist, vistoria de frota, compras, estoque e perdas num app só. Foto pela câmera, inteligência artificial conferindo e o aviso no WhatsApp da sua empresa.</p>
            <div ref={heroCtaRef}>
              <button className="lp-cta" onClick={() => testar('Hero: ver planos')}>{CTA}</button>
              <p className="lp-fine">7 dias de garantia · sem fidelidade · Pix ou cartão · Android, iPhone e computador</p>
            </div>
          </div>
          <div className="lp-video">
            <video
              ref={videoRef}
              src="/firecheck-clipe-v3.mp4?v=anual"
              poster="/firecheck-clipe-v3-capa.jpg?v=anual"
              playsInline
              preload="none"
              controls={videoTocando}
              onEnded={() => { setVideoTocando(false); setVideoAcabou(true); handleTrackAndNavigate('video_fim', null); }}
            />
            {!videoTocando && !videoAcabou && (
              rodandoMudo ? (
                // Igual à home do FireHub e à Precificação: o vídeo inteiro é o botão, cartão
                // transparente no meio e o clipe rodando por trás (Douglas 10/12/2026).
                <button className="lp-som" onClick={tocarVideo} aria-label="Ouvir o vídeo com som, do começo">
                  <span className="lp-som-cartao">
                    <span className="lp-som-icone"><svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor" /></svg></span>
                    <span><b>Seu vídeo já começou</b>Toque para ativar o som</span>
                  </span>
                </button>
              ) : (
                <button className="lp-play" onClick={tocarVideo} aria-label="Ver o vídeo">
                  <span>▶ Veja funcionando · 33 s</span>
                </button>
              )
            )}
            {videoAcabou && (
              <div className="lp-video-fim">
                <button className="lp-cta" onClick={() => testar('Vídeo: assinar agora')}>Assinar agora</button>
                <button className="lp-video-rever" onClick={() => { setVideoAcabou(false); tocarVideo(); }}>↻ Ver de novo</button>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Empresas */}
      <div className="lp-logos">
        <h5>Para qualquer empresa com equipe e rotina</h5>
        <div className="lp-faixa">
          <div className="lp-trilho">
            {[...SEGMENTOS, ...SEGMENTOS].map((nome, i) => (
              <div className="lp-lg" key={i} aria-hidden={i >= SEGMENTOS.length}><div><b>{nome}</b></div></div>
            ))}
          </div>
        </div>
      </div>

      {/* Dor → cura → conta (Douglas 09/12/2026: "uma coisa que você achar de erro já equivale
          a um ano do nosso plano, e sobra; bater na dor, na solução, na cura, em todas as páginas").
          Os R$ são exemplo com a conta à mostra, nunca número medido de cliente. */}
      <section className="lp-sec" id="conta">
        <div className="lp-in">
          <span className="lp-olho">Faça a conta</span>
          <h2>Um erro que o FireCheck pega <em>já paga o ano inteiro.</em></h2>
          <p className="lp-lead">O plano anual sai por {reais(ANUAL_POR_MES)} por mês. Agora faça a conta do que um descuido só te custa:</p>
          <div className="lp-contas">
            {CONTAS.map((c) => (
              <div className="lp-conta" key={c.dor}>
                <img className="lp-conta-foto" src={c.img} alt="" width="720" height="540" loading="lazy" />
                <span className="lp-conta-dor">{c.dor}</span>
                <b className="lp-conta-valor">{reais(c.valor)}</b>
                <small className="lp-conta-calc">{c.calc}</small>
                <p><b>Com o FireCheck:</b> {c.cura}</p>
              </div>
            ))}
          </div>
          <p className="lp-conta-fecho">Pegou um desses uma vez só? <b>O ano já se pagou, e sobra.</b></p>
          <p className="lp-nota">Exemplos com a conta aberta. Ponha os preços da sua loja: a conta fecha igual.</p>
          <BotaoDaSecao onde="Conta: ver planos" />
        </div>
      </section>

      {/* A solução logo depois da dor (Douglas 09/12/2026: "diz que o FireCheck veio para resolver esse
          problema e explica como funciona de forma prática e fácil"). */}
      <section className="lp-sec lp-cinza" id="como-funciona">
        <div className="lp-in">
          <span className="lp-olho">Como funciona</span>
          <h2>O FireCheck veio para <em>resolver esse problema.</em></h2>
          <p className="lp-lead">Você não precisa estar na loja para saber se foi feito. Funciona assim, na prática:</p>
          <div className="lp-passos">
            <div className="lp-passo"><IlustraPasso n={1} /><i>1</i><div><b>Você fala o que tem que ser feito</b><small>Grave um áudio: "abertura às 8h: luzes, ar e bancada limpa com foto". A IA monta o checklist com horário. Prefere ajuda? A gente monta com você pelo WhatsApp.</small></div></div>
            <div className="lp-passo"><IlustraPasso n={2} /><i>2</i><div><b>A equipe faz pelo celular, com foto</b><small>Na hora certa, a tarefa aparece no celular de quem tem que fazer. A foto sai na hora, pela câmera do app. Saiu do padrão? A IA reprova e pede para refazer.</small></div></div>
            <div className="lp-passo"><IlustraPasso n={3} /><i>3</i><div><b>Você fica sabendo na hora, no WhatsApp</b><small>Passou da hora e ninguém fez? Reprovou? Faltou estoque? O aviso chega no seu WhatsApp e você resolve antes de virar prejuízo, não no dia seguinte.</small></div></div>
          </div>
          <div className="lp-sem"><span>Sem planilha</span><span>Sem ligar para a loja</span><span>Sem conferir foto por foto</span><span>No celular que a equipe já tem</span></div>
          <BotaoDaSecao onde="Como funciona: ver planos" />
        </div>
      </section>

      {/* A IA audita */}
      <section className="lp-sec">
        <div className="lp-in">
          <h2>A IA audita <em>qualquer padrão.</em></h2>
          <p className="lp-lead">Foto tirada na hora, pela câmera do app. A IA compara com o que a tarefa pede e escreve o motivo quando reprova.</p>
          <div className="lp-carro">
            {SETORES.map(([img, titulo, analise, botao]) => (
              <div className="lp-setor" key={titulo}>
                <div className="hd">← {titulo}</div>
                <div className="img"><img src={img} alt={titulo} loading="lazy" /><span>Reprovado</span></div>
                <div className="ia"><b>⚠️ Análise da IA</b>{analise}</div>
                <div className="bt">{botao}</div>
              </div>
            ))}
          </div>
          <p className="lp-nota lp-arraste">← arraste para ver os 4 setores</p>
          <div className="lp-selos"><span>📷 Foto pela câmera</span><span>🕚 Hora e quem fez</span><span>🤖 Motivo escrito pela IA</span><span>🔁 Refazer na hora</span></div>
          <BotaoDaSecao onde="IA audita: ver planos" />
        </div>
      </section>

      {/* WhatsApp da empresa */}
      <section className="lp-sec lp-escuro">
        <div className="lp-in lp-zap-grid">
          <div>
            <h2>Conecte o WhatsApp <em>da sua empresa.</em></h2>
            <p className="lp-lead">Os avisos saem do número da sua empresa para você, seu gerente e quem mais você cadastrar. Conecta em 1 minuto, lendo um QR Code.</p>
            <div className="lp-qr">
              <QrIlustrativo />
              <p><b>Abra o WhatsApp da empresa</b>Aparelhos conectados → Conectar um aparelho → aponte para o QR. Pronto: aparece "Conectado".</p>
            </div>
          </div>
          <div>
            <div className="lp-avisos">
                            <div><b>❌ Reprovado pela IA</b><br />Chapa: "crosta de gordura na lateral direita"</div>
              <div className="al"><b>📦 Estoque abaixo do mínimo</b><br />Molho de tomate: 4 L (mínimo 10)</div>
              <div className="ok"><b>✅ Checklist Concluído</b><br />Abertura da loja · Ana · 12/12 itens · fotos aprovadas</div>
            </div>
            <p className="lp-nota">Até 10 números extras, como sócio ou gerente. Você escolhe quais avisos cada um recebe.</p>
          </div>
        </div>
        <div className="lp-in"><BotaoDaSecao onde="WhatsApp: ver planos" /></div>
      </section>

      {/* Módulos, um por um */}
      <Modulos onTestar={testar} />

      {/* Preço: um plano só (09/12/2026) */}
      <section className="lp-sec" id="pricing">
        <div className="lp-in lp-precos">
          <h2>Um plano. <em>Tudo incluso.</em></h2>
          <p className="lp-sub-centro">Para equipes de até 10 pessoas, com tudo o que o FireCheck faz. Uma geladeira salva já paga o ano inteiro.</p>
          <div className="lp-oferta">
            <div className="lp-inclui">
              <h3>Tudo o que vem no plano</h3>
              <ul>
                <li><i><ClipboardCheck size={22} /></i><span><b>Checklists ilimitados</b>A IA monta e confere as fotos</span></li>
                <li><i><Users size={22} /></i><span><b>Até 10 pessoas na equipe</b>Android, iPhone e computador</span></li>
                <li><i><MessageCircle size={22} /></i><span><b>Avisos no WhatsApp</b>Saem do número da sua empresa</span></li>
                <li><i><Truck size={22} /></i><span><b>Frota, compras e estoque</b>Descarte, perdas e ranking também</span></li>
                <li><i><FileText size={22} /></i><span><b>PDF de cada checklist</b>Com foto, hora e quem fez</span></li>
                <li><i><Headset size={22} /></i><span><b>A gente monta com você</b>Seus checklists, pelo WhatsApp</span></li>
              </ul>
            </div>
            {CAKTO_DEZ[billingCycle] && <EscolhaDoPlano ciclo={billingCycle} setCiclo={setBillingCycle} onAssinar={assinar} />}
          </div>
          <p className="lp-mais">Mais de 10 pessoas ou várias lojas? <a href={ZAP_MAIS_DE_10} target="_blank" rel="noopener noreferrer" onClick={() => handleTrackAndNavigate('Falar com consultor (mais de 10)', null)}>Fale com a gente no WhatsApp</a></p>
        </div>
      </section>

      {/* Garantia em faixa própria */}
      <section className="lp-sec lp-escuro">
        <div className="lp-in lp-garantia">
          <SeloDeGarantia />
          <div>
            <span className="lp-olho">Garantia de 7 dias</span>
            <h2>Teste com tranquilidade.</h2>
            <p className="lp-lead">Não gostou? Peça pelo WhatsApp em até 7 dias e devolvemos tudo, sem perguntar o motivo. <b>Sem fidelidade:</b> cancela quando quiser.</p>
          </div>
        </div>
      </section>

      {/* Perguntas */}
      <section className="lp-sec lp-cinza">
        <div className="lp-in lp-faq">
          <h2>Perguntas frequentes</h2>
          <div style={{ marginTop: 12 }}>
            {FAQ.map(([p, r]) => <details key={p}><summary>{p}</summary><p>{r}</p></details>)}
          </div>
          <p className="lp-mais">Ficou com dúvida? <a href={ZAP} target="_blank" rel="noopener noreferrer" onClick={zapClicado}>Fale com a gente no WhatsApp</a></p>
        </div>
      </section>

      {/* Fechamento */}
      <section className="lp-sec lp-escuro lp-centro">
        <div className="lp-in" style={{ textAlign: 'center' }}>
          <h2>Um erro pego <em>já paga o ano.</em> E sobra.</h2>
          <p className="lp-lead" style={{ margin: '8px auto 0' }}>Monte o primeiro checklist em 2 minutos. A equipe recebe hoje.</p>
          <button className="lp-cta" onClick={() => testar('Rodapé: ver planos')}>{CTA}</button>
          <p className="lp-fine" style={{ color: '#9CA3AF' }}>7 dias de garantia · sem fidelidade · Pix ou cartão</p>
        </div>
      </section>

      <footer className="lp-rodape">
        <p>© 2026 FireCheck. Checklist inteligente para equipes.</p>
        <p><Link to="/privacy">Política de Privacidade</Link><Link to="/terms">Termos de Uso</Link><a onClick={() => navigate('/revenda')}>Revenda</a></p>
      </footer>

      <div className={`lp-fixa${barraVisivel ? ' on' : ''}`}>
        <small><b>{reais(ANUAL_POR_MES)}/mês no anual no Pix</b>ou {reais(PRECO_DEZ.mensal)} no mensal</small>
        <a className="lp-zap-mini" href={ZAP} target="_blank" rel="noopener noreferrer" aria-label="Tirar dúvida no WhatsApp" onClick={zapClicado}><svg viewBox="0 0 24 24" fill="currentColor"><path d="M.057 24l1.687-6.163c-1.041-1.804-1.588-3.849-1.587-5.946.003-6.556 5.338-11.891 11.893-11.891 3.181.001 6.167 1.24 8.413 3.488 2.245 2.248 3.481 5.236 3.48 8.414-.003 6.557-5.338 11.892-11.893 11.892-1.99-.001-3.951-.5-5.688-1.448l-6.305 1.654zm6.597-3.807c1.676.995 3.276 1.591 5.392 1.592 5.448 0 9.888-4.434 9.889-9.885.002-5.462-4.415-9.89-9.881-9.892-5.452 0-9.887 4.434-9.889 9.884-.001 2.225.651 3.891 1.746 5.634l-.999 3.648 3.742-.981zm11.387-5.464c-.074-.124-.272-.198-.57-.347-.297-.149-1.758-.868-2.031-.967-.272-.099-.47-.149-.669.149-.198.297-.768.967-.941 1.165-.173.198-.347.223-.644.074-.297-.149-1.255-.462-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.297-.347.446-.521.151-.172.2-.296.3-.495.099-.198.05-.372-.025-.521-.075-.148-.669-1.611-.916-2.206-.242-.579-.487-.501-.669-.51l-.57-.01c-.198 0-.52.074-.792.347-.272.297-1.04 1.016-1.04 2.479 0 1.463 1.065 2.876 1.213 3.074.149.198 2.095 3.2 5.076 4.487.709.306 1.263.489 1.694.626.712.226 1.36.194 1.872.118.571-.085 1.758-.719 2.006-1.413.248-.695.248-1.29.173-1.414z" /></svg></a>
        <button onClick={() => testar('Barra fixa: ver planos')}>{CTA}</button>
      </div>

      <a className="lp-zap" href={ZAP} target="_blank" rel="noopener noreferrer" title="Falar com o suporte pelo WhatsApp" aria-label="WhatsApp" onClick={zapClicado}>
        <svg viewBox="0 0 24 24" fill="currentColor"><path d="M.057 24l1.687-6.163c-1.041-1.804-1.588-3.849-1.587-5.946.003-6.556 5.338-11.891 11.893-11.891 3.181.001 6.167 1.24 8.413 3.488 2.245 2.248 3.481 5.236 3.48 8.414-.003 6.557-5.338 11.892-11.893 11.892-1.99-.001-3.951-.5-5.688-1.448l-6.305 1.654zm6.597-3.807c1.676.995 3.276 1.591 5.392 1.592 5.448 0 9.888-4.434 9.889-9.885.002-5.462-4.415-9.89-9.881-9.892-5.452 0-9.887 4.434-9.889 9.884-.001 2.225.651 3.891 1.746 5.634l-.999 3.648 3.742-.981zm11.387-5.464c-.074-.124-.272-.198-.57-.347-.297-.149-1.758-.868-2.031-.967-.272-.099-.47-.149-.669.149-.198.297-.768.967-.941 1.165-.173.198-.347.223-.644.074-.297-.149-1.255-.462-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.297-.347.446-.521.151-.172.2-.296.3-.495.099-.198.05-.372-.025-.521-.075-.148-.669-1.611-.916-2.206-.242-.579-.487-.501-.669-.51l-.57-.01c-.198 0-.52.074-.792.347-.272.297-1.04 1.016-1.04 2.479 0 1.463 1.065 2.876 1.213 3.074.149.198 2.095 3.2 5.076 4.487.709.306 1.263.489 1.694.626.712.226 1.36.194 1.872.118.571-.085 1.758-.719 2.006-1.413.248-.695.248-1.29.173-1.414z" /></svg>
      </a>
    </div>
  );
}
