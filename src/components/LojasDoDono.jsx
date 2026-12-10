import { useEffect, useState } from 'react';
import { Store, Link2, X } from 'lucide-react';

// Várias lojas do mesmo dono (api/_multiloja.js). Cada loja é uma conta de
// dono com assinatura própria; o dono só troca entre as que a equipe juntou.

const cabecalho = () => ({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + (localStorage.getItem('firecheck_token') || '') });
const WHATS_DA_EQUIPE = '5522981118514';
export const TEXTO_ASSINATURA_SEPARADA = 'Cada loja é uma assinatura separada, com a sua própria equipe, checklists e limite de funcionários.';

function linkContratarOutraLoja(usuario) {
  const loja = usuario?.store_name || usuario?.store || '';
  const msg = `Olá! Sou cliente do FireCheck (${loja} · ${usuario?.email || ''}) e quero contratar o FireCheck para outra loja, ligada a esta.`;
  return `https://wa.me/${WHATS_DA_EQUIPE}?text=${encodeURIComponent(msg)}`;
}

function useLojas(apiUrl, usuario) {
  const [lojas, setLojas] = useState([]);
  useEffect(() => {
    // Master acessando a conta de um cliente usa o token dele mesmo: nada a trocar.
    if (usuario?.role !== 'admin' || localStorage.getItem('firecheck_impersonated')) return;
    fetch(`${apiUrl}/api/minhas-lojas`, { headers: cabecalho() })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setLojas(Array.isArray(d?.lojas) ? d.lojas : []))
      .catch(() => {});
  }, [apiUrl, usuario?.id, usuario?.role]);
  return lojas;
}

async function trocarDeLoja(apiUrl, id) {
  const res = await fetch(`${apiUrl}/api/minhas-lojas/trocar`, { method: 'POST', headers: cabecalho(), body: JSON.stringify({ id }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.token) throw new Error(data.error || 'Não deu para abrir essa loja.');
  localStorage.setItem('firecheck_token', data.token);
  localStorage.setItem('user', JSON.stringify(data.user));
  localStorage.removeItem('admin_active_tab');
  window.location.href = '/admin';
}

/** No topo do painel do dono: escolhe a loja. Some quando ele tem uma só. */
export function SeletorDeLojas({ apiUrl, usuario }) {
  const lojas = useLojas(apiUrl, usuario);
  const [erro, setErro] = useState('');
  const [trocando, setTrocando] = useState(false);
  if (lojas.length < 2) return null;

  const escolher = async (e) => {
    const id = Number(e.target.value);
    if (!id || id === usuario?.id) return;
    setTrocando(true); setErro('');
    try { await trocarDeLoja(apiUrl, id); } catch (err) { setErro(err.message); setTrocando(false); }
  };

  return (
    <div className="fc-periodo" title={erro || TEXTO_ASSINATURA_SEPARADA} style={erro ? { boxShadow: '0 0 0 1px var(--bad)' } : undefined}>
      <Store size={15} color="var(--primary)" />
      <select
        aria-label="Trocar de loja"
        value={usuario?.id || ''}
        onChange={escolher}
        disabled={trocando}
        style={{ background: 'none', border: 'none', color: 'var(--text-main)', fontSize: '0.84rem', fontWeight: 600, outline: 'none', cursor: 'pointer', maxWidth: '220px' }}
      >
        {lojas.map((l) => (
          <option key={l.id} value={l.id}>{l.nome}</option>
        ))}
      </select>
      {erro && <span style={{ color: 'var(--bad)', fontSize: '0.75rem', maxWidth: '220px' }}>{erro}</span>}
    </div>
  );
}

/** Perfil da Empresa: as lojas do dono e o caminho para contratar outra. */
export function MinhasLojas({ apiUrl, usuario }) {
  const lojas = useLojas(apiUrl, usuario);
  const [erro, setErro] = useState('');
  if (usuario?.role !== 'admin') return null;

  return (
    <div className="card" style={{ padding: '24px' }}>
      <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', fontSize: '1.05rem', fontWeight: 600 }}>
        <Store size={18} /> Suas lojas
      </h3>
      <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', marginBottom: '16px', lineHeight: 1.5 }}>
        {TEXTO_ASSINATURA_SEPARADA} Com duas ou mais lojas, você troca de uma para a outra no topo do painel, sem sair da conta.
      </p>
      {lojas.length > 1 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '16px' }}>
          {lojas.map((l) => (
            <div key={l.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', padding: '10px 14px', borderRadius: '10px', background: 'var(--bg-inset)' }}>
              <span style={{ fontWeight: 600 }}>{l.nome}</span>
              {l.id === usuario?.id
                ? <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Você está nesta</span>
                : <button className="fc-mini-btn" onClick={() => trocarDeLoja(apiUrl, l.id).catch((e) => setErro(e.message))}>Abrir</button>}
            </div>
          ))}
        </div>
      )}
      {erro && <p style={{ color: 'var(--bad)', fontSize: '0.85rem', marginBottom: '12px' }}>{erro}</p>}
      <a className="btn btn-secondary" href={linkContratarOutraLoja(usuario)} target="_blank" rel="noopener noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', textDecoration: 'none' }}>
        Contratar o FireCheck para outra loja
      </a>
      <p style={{ color: 'var(--text-muted)', fontSize: '0.8rem', marginTop: '10px' }}>
        A nova loja tem o próprio plano. Depois da contratação, a equipe do FireCheck liga a loja nova a esta.
      </p>
    </div>
  );
}

/** Painel do master: juntar e separar as contas de dono de um cliente. */
export function LojasDoClienteMaster({ apiUrl, conta, onFechar }) {
  const [lojas, setLojas] = useState([]);
  const [email, setEmail] = useState('');
  const [aviso, setAviso] = useState(null);
  const [enviando, setEnviando] = useState(false);

  useEffect(() => {
    fetch(`${apiUrl}/api/minhas-lojas?conta=${conta.id}`, { headers: cabecalho() })
      .then((r) => r.json()).then((d) => setLojas(d.lojas || [])).catch(() => {});
  }, [apiUrl, conta.id]);

  const mandar = async (rota, corpo) => {
    setEnviando(true); setAviso(null);
    try {
      const res = await fetch(`${apiUrl}/api/minhas-lojas/${rota}`, { method: 'POST', headers: cabecalho(), body: JSON.stringify({ conta: conta.id, ...corpo }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Não deu certo.');
      setLojas(data.lojas || []);
      setEmail('');
      setAviso({ ok: true, texto: rota === 'vincular' ? 'Lojas juntadas.' : 'Loja separada.' });
    } catch (e) { setAviso({ ok: false, texto: e.message }); }
    setEnviando(false);
  };

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000, padding: '20px' }}>
      <div className="card" style={{ maxWidth: '520px', width: '100%', padding: '24px', position: 'relative' }}>
        <button onClick={onFechar} aria-label="Fechar" style={{ position: 'absolute', top: '16px', right: '16px', background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer' }}><X size={20} /></button>
        <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', fontSize: '1.05rem', fontWeight: 600 }}><Link2 size={18} /> Lojas do mesmo dono</h3>
        <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginBottom: '16px', lineHeight: 1.5 }}>
          {conta.store_name || conta.store} · {conta.email}. Junte só contas que já têm assinatura cada uma: {TEXTO_ASSINATURA_SEPARADA.charAt(0).toLowerCase() + TEXTO_ASSINATURA_SEPARADA.slice(1)}
        </p>
        {lojas.length > 1 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '16px' }}>
            {lojas.map((l) => (
              <div key={l.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', padding: '10px 14px', borderRadius: '10px', background: 'var(--bg-inset)' }}>
                <span><strong>{l.nome}</strong> <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>{l.email} · {l.status}</span></span>
                <button className="fc-mini-btn" disabled={enviando} onClick={() => mandar('desvincular', { alvo: l.id })}>Separar</button>
              </div>
            ))}
          </div>
        ) : <p style={{ fontSize: '0.85rem', marginBottom: '16px' }}>Esta conta não está junto com nenhuma outra.</p>}
        <form onSubmit={(e) => { e.preventDefault(); if (email.trim()) mandar('vincular', { email: email.trim() }); }} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <input className="input-field" style={{ flex: 1, minWidth: '220px' }} type="email" placeholder="E-mail do dono da outra loja" value={email} onChange={(e) => setEmail(e.target.value)} />
          <button className="btn" type="submit" disabled={enviando || !email.trim()}>Juntar</button>
        </form>
        {aviso && <p style={{ marginTop: '12px', fontSize: '0.85rem', color: aviso.ok ? 'var(--ok, #16A34A)' : 'var(--bad)' }}>{aviso.texto}</p>}
      </div>
    </div>
  );
}
