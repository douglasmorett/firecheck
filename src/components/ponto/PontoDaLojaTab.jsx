import React, { useState, useEffect, useCallback } from 'react';
import { Tablet, Trash2, CreditCard, KeyRound } from 'lucide-react';
import API_URL from '../../api';
import { GUARDA_DO_QUIOSQUE } from '../../utils/quiosque';

// Aba "Ponto da Loja" do módulo de ponto (gestor).
//
// Um aparelho da loja (tablet na recepção) vira o relógio de ponto: a equipe
// bate pelo rosto, sem entrar cada um na própria conta. Aqui o gestor ativa
// ESTE aparelho, vê os aparelhos ativos e desliga o que não deve mais bater
// ponto (perdeu, trocou, saiu da loja). O rosto de cada um se cadastra na
// ficha do funcionário.

const cabecalhos = (json) => ({
  ...(json ? { 'Content-Type': 'application/json' } : {}),
  'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '')
});
const dataHoraBR = (iso) => (iso ? new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
const NOME_DO_MODO = { ambos: 'conta e ponto da loja', conta: 'só pela conta', loja: 'só no ponto da loja' };

export default function PontoDaLojaTab() {
  const [aparelhos, setAparelhos] = useState([]);
  const [equipe, setEquipe] = useState([]);
  const [nome, setNome] = useState('Tablet da recepção');
  const [erro, setErro] = useState('');
  const [ativando, setAtivando] = useState(false);
  // Maquininha (Cielo, PagBank): o código de 8 números que liga o app
  // "FireCheck Ponto" a esta loja, e o PIN que acabou de ser gerado.
  const [nomeMaq, setNomeMaq] = useState('Maquininha do caixa');
  const [codigo, setCodigo] = useState(null); // { codigo, ate }
  const [gerandoCodigo, setGerandoCodigo] = useState(false);
  const [pinNovo, setPinNovo] = useState(null); // { userId, nome, pin }

  const carregar = useCallback(async () => {
    try {
      const [a, r] = await Promise.all([
        fetch(`${API_URL}/api/quiosque/aparelhos`, { headers: cabecalhos() }),
        fetch(`${API_URL}/api/rostos`, { headers: cabecalhos() }),
      ]);
      if (a.ok) setAparelhos(await a.json());
      if (r.ok) setEquipe((await r.json()).funcionarios || []);
      if (!a.ok || !r.ok) setErro('Não deu para carregar o ponto da loja.');
    } catch {
      setErro('Erro de conexão.');
    }
  }, []);

  useEffect(() => { carregar(); }, [carregar]);

  // Enquanto o código vale, a lista de aparelhos se atualiza: a maquininha
  // aparece aqui assim que alguém digita o código nela.
  useEffect(() => {
    if (!codigo) return undefined;
    const t = setInterval(() => {
      if (Date.now() > codigo.ate) { setCodigo(null); return; }
      carregar();
    }, 5000);
    return () => clearInterval(t);
  }, [codigo, carregar]);

  const gerarCodigo = async () => {
    setGerandoCodigo(true);
    setErro('');
    try {
      const res = await fetch(`${API_URL}/api/quiosque/aparelhos/codigo`, { method: 'POST', headers: cabecalhos(true), body: JSON.stringify({ nome: nomeMaq }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.codigo) setErro(d.error || 'Não deu para gerar o código.');
      else setCodigo({ codigo: d.codigo, ate: Date.now() + (d.minutos || 10) * 60000 });
    } catch {
      setErro('Erro de conexão.');
    }
    setGerandoCodigo(false);
  };

  const gerarPin = async (f) => {
    if (f.pin && !window.confirm(`Gerar um PIN novo para ${f.nome}? O PIN atual para de valer na hora.`)) return;
    setErro('');
    const res = await fetch(`${API_URL}/api/rostos/pin`, { method: 'POST', headers: cabecalhos(true), body: JSON.stringify({ userId: f.user_id }) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.pin) { setErro(d.error || 'Não deu para gerar o PIN.'); return; }
    setPinNovo({ userId: f.user_id, nome: f.nome, pin: d.pin });
    carregar();
  };

  const apagarPin = async (f) => {
    if (!window.confirm(`Tirar o PIN de ${f.nome}? A pessoa deixa de bater ponto na maquininha.`)) return;
    const res = await fetch(`${API_URL}/api/rostos/pin?userId=${f.user_id}`, { method: 'DELETE', headers: cabecalhos() });
    if (!res.ok) setErro((await res.json().catch(() => ({}))).error || 'Não deu para tirar o PIN.');
    if (pinNovo?.userId === f.user_id) setPinNovo(null);
    carregar();
  };

  const desativar = async (ap) => {
    if (!window.confirm(`Desativar "${ap.nome}"? Ele para de bater ponto na hora.`)) return;
    const res = await fetch(`${API_URL}/api/quiosque/aparelhos?id=${ap.id}`, { method: 'DELETE', headers: cabecalhos() });
    if (!res.ok) setErro((await res.json().catch(() => ({}))).error || 'Não deu para desativar.');
    carregar();
  };

  const ativarEsteAparelho = async () => {
    if (!window.confirm(
      'Este aparelho vai sair da sua conta e virar o ponto da loja: a tela fica só com a câmera para a equipe bater o ponto pelo rosto.\n\n' +
      'Para voltar ao normal, será preciso o e-mail e a senha do dono ou de um gestor.\n\nContinuar?'
    )) return;
    setAtivando(true);
    setErro('');
    try {
      const res = await fetch(`${API_URL}/api/quiosque/aparelhos`, { method: 'POST', headers: cabecalhos(true), body: JSON.stringify({ nome }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.token) { setErro(d.error || 'Não deu para ativar.'); setAtivando(false); return; }
      // A sessão do gestor NÃO fica no tablet da recepção: quem passar por ele
      // não pode abrir o painel. Fica só o token do quiosque, que só bate ponto.
      localStorage.setItem(GUARDA_DO_QUIOSQUE, JSON.stringify({ token: d.token, id: d.id, nome: d.nome }));
      ['user', 'firecheck_token', 'firecheck_admin_backup', 'firecheck_impersonated', 'admin_active_tab'].forEach(k => localStorage.removeItem(k));
      window.location.href = '/ponto-loja';
    } catch {
      setErro('Erro de conexão.');
      setAtivando(false);
    }
  };

  const comRosto = equipe.filter(f => f.rosto).length;

  return (
    <div className="pt-grade">
      <div className="card pt-card">
        <div className="pt-card-cab">
          <div>
            <span className="fc-olho-rot">Este aparelho</span>
            <h3>Ponto pelo rosto</h3>
            <p>
              Deixe um tablet ou celular da loja como relógio de ponto: a equipe olha para a câmera, o aparelho reconhece quem é e registra a batida com a selfie — ninguém precisa entrar na própria conta.
              Cadastre o rosto de cada um na ficha do funcionário (aba Funcionários).
            </p>
          </div>
        </div>
        {erro && <p className="pt-erro">{erro}</p>}
        <div>
          <label className="input-label">Nome deste aparelho</label>
          <input className="input-field" value={nome} onChange={e => setNome(e.target.value)} maxLength={80} />
        </div>
        <button type="button" className="fc-pilula" onClick={ativarEsteAparelho} disabled={ativando}>
          {ativando ? 'Ativando…' : 'Usar este aparelho como ponto da loja'} <i><Tablet size={15} /></i>
        </button>
        <p className="pt-dica" style={{ margin: 0 }}>Abra esta tela no próprio tablet que vai ficar na loja, logado como dono ou gestor.</p>
      </div>

      <div className="card pt-card" data-testid="cartao-maquininha">
        <div className="pt-card-cab">
          <div>
            <span className="fc-olho-rot">Maquininha</span>
            <h3>Ponto na maquininha (Cielo, PagBank)</h3>
            <p>
              A equipe bate o ponto na maquininha de cartão da loja com um PIN de 4 números, e o comprovante sai impresso na hora.
              Instale o app FireCheck Ponto na maquininha, gere o código aqui e digite nela. Depois gere o PIN de cada um na lista da equipe.
            </p>
          </div>
        </div>
        <div>
          <label className="input-label">Nome da maquininha</label>
          <input className="input-field" value={nomeMaq} onChange={e => setNomeMaq(e.target.value)} maxLength={80} />
        </div>
        {codigo ? (
          <div data-testid="codigo-maquininha">
            <span className="fc-olho-rot">Digite na maquininha</span>
            <div className="mono" style={{ fontSize: '30px', fontWeight: 600, letterSpacing: '6px', margin: '6px 0' }}>
              {codigo.codigo.slice(0, 4)} {codigo.codigo.slice(4)}
            </div>
            <p className="pt-dica" style={{ margin: 0 }}>Vale por 10 minutos e uma vez só. A maquininha aparece em "Aparelhos ativos" assim que for ligada.</p>
          </div>
        ) : (
          <button type="button" className="fc-pilula" onClick={gerarCodigo} disabled={gerandoCodigo}>
            {gerandoCodigo ? 'Gerando…' : 'Gerar código da maquininha'} <i><CreditCard size={15} /></i>
          </button>
        )}
      </div>

      <div className="card pt-card pt-lista" style={{ gap: '4px' }}>
        <div className="pt-card-cab" style={{ padding: '14px 14px 6px' }}>
          <div>
            <span className="fc-olho-rot">Aparelhos ativos · <span className="mono" style={{ letterSpacing: 0 }}>{aparelhos.length}</span></span>
          </div>
        </div>
        {aparelhos.length === 0 ? (
          <p className="pt-nota" style={{ padding: '4px 14px 10px' }}>Nenhum aparelho é ponto da loja agora.</p>
        ) : (
          <div data-testid="aparelhos">
            {aparelhos.map(ap => (
              <div key={ap.id} className="fc-lin pt-simples">
                <div style={{ minWidth: 0 }}>
                  <div className="fc-t"><span className="fc-selo" style={{ '--c': 'var(--ok)' }}><i /></span>{ap.nome}{ap.tipo === 'maquininha' ? ' · maquininha' : ''}</div>
                  <div className="fc-m">
                    Ativado em <span className="mono">{dataHoraBR(ap.criado_em)}</span>{ap.criado_por ? ` por ${ap.criado_por}` : ''} · último uso <span className="mono">{dataHoraBR(ap.ultimo_uso_em)}</span>
                  </div>
                </div>
                <button type="button" className="fc-mini-btn perigo" onClick={() => desativar(ap)}>
                  <Trash2 size={13} /> Desativar
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="pt-card-cab" style={{ padding: '18px 14px 6px', boxShadow: '0 -1px 0 var(--bg-inset)', marginTop: '6px' }}>
          <span className="fc-olho-rot">Equipe: <span className="mono" style={{ letterSpacing: 0 }}>{comRosto}</span> de <span className="mono" style={{ letterSpacing: 0 }}>{equipe.length}</span> com rosto cadastrado</span>
        </div>
        {pinNovo && (
          <div data-testid="pin-novo" style={{ margin: '4px 14px 8px', padding: '12px 14px', borderRadius: '12px', boxShadow: 'inset 3px 0 0 var(--ok), 0 0 0 1px var(--border-color)' }}>
            <div style={{ fontSize: '13px' }}>PIN de <strong>{pinNovo.nome}</strong>:</div>
            <div className="mono" style={{ fontSize: '26px', fontWeight: 600, letterSpacing: '8px', margin: '4px 0' }}>{pinNovo.pin}</div>
            <p className="pt-dica" style={{ margin: 0 }}>Passe para a pessoa agora: o PIN não aparece de novo. Se ela esquecer, gere outro.</p>
            <button type="button" className="fc-mini-btn" style={{ marginTop: '8px' }} onClick={() => setPinNovo(null)}>Já passei</button>
          </div>
        )}
        <div style={{ padding: '0 14px 8px' }}>
          {equipe.map(f => (
            <div key={f.user_id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', padding: '8px 0', fontSize: '13.5px', boxShadow: '0 -1px 0 var(--bg-inset)' }}>
              <span style={{ fontWeight: 500 }}>{f.nome}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span className="fc-selo" style={{ '--c': f.rosto || f.pin ? 'var(--ok)' : 'var(--text-muted)' }}>
                  <i /><span>{f.rosto ? 'rosto' : 'sem rosto'}{f.pin ? ' · PIN' : ''} · {NOME_DO_MODO[f.ponto_modo]}</span>
                </span>
                <button type="button" className="fc-mini-btn" onClick={() => gerarPin(f)}>
                  <KeyRound size={13} /> {f.pin ? 'Novo PIN' : 'Gerar PIN'}
                </button>
                {f.pin && (
                  <button type="button" className="fc-mini-btn perigo" onClick={() => apagarPin(f)}>Tirar PIN</button>
                )}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
