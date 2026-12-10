import { useEffect, useState } from 'react';
import { Star, MessageSquare } from 'lucide-react';

// Sugestões e avaliação (POST/GET /api/sugestoes). Quem usa o app fala com a
// equipe do FireCheck; o master lê tudo em "Sugestões dos clientes".

const cabecalho = () => ({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + (localStorage.getItem('firecheck_token') || '') });
const TIPOS = [
  { valor: 'sugestao', rotulo: 'Sugestão' },
  { valor: 'problema', rotulo: 'Problema' },
  { valor: 'elogio', rotulo: 'Elogio' },
];
const rotuloDoTipo = (v) => TIPOS.find((t) => t.valor === v)?.rotulo || v;
const quando = (d) => new Date(d).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });

function Estrelas({ nota, onNota, tamanho = 22 }) {
  return (
    <div style={{ display: 'flex', gap: '4px' }}>
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          aria-label={`Nota ${n}`}
          disabled={!onNota}
          onClick={() => onNota(nota === n ? null : n)}
          style={{ background: 'none', border: 'none', padding: '2px', cursor: onNota ? 'pointer' : 'default' }}
        >
          <Star size={tamanho} color={n <= (nota || 0) ? 'var(--primary)' : 'var(--border-color)'} fill={n <= (nota || 0) ? 'var(--primary)' : 'none'} />
        </button>
      ))}
    </div>
  );
}

/** Formulário curto: tipo, nota opcional e texto. */
export function FormularioDeSugestao({ apiUrl, semCartao = false }) {
  const [tipo, setTipo] = useState('sugestao');
  const [nota, setNota] = useState(null);
  const [texto, setTexto] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [aviso, setAviso] = useState(null);
  const [minhas, setMinhas] = useState([]);

  const carregar = () => fetch(`${apiUrl}/api/sugestoes`, { headers: cabecalho() })
    .then((r) => (r.ok ? r.json() : [])).then((d) => setMinhas(Array.isArray(d) ? d : [])).catch(() => {});
  useEffect(() => { carregar(); }, [apiUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  const enviar = async (e) => {
    e.preventDefault();
    if (enviando || texto.trim().length < 3) return;
    setEnviando(true); setAviso(null);
    try {
      const res = await fetch(`${apiUrl}/api/sugestoes`, { method: 'POST', headers: cabecalho(), body: JSON.stringify({ tipo, nota, texto }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Não deu para enviar. Tente de novo.');
      setTexto(''); setNota(null);
      setAviso({ ok: true, texto: 'Recebemos. Obrigado por contar para a gente.' });
      carregar();
    } catch (err) { setAviso({ ok: false, texto: err.message }); }
    setEnviando(false);
  };

  const corpo = (
    <>
      <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px', fontSize: '1.05rem', fontWeight: 600 }}>
        <MessageSquare size={18} /> Fale com a equipe do FireCheck
      </h3>
      <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', marginBottom: '18px', lineHeight: 1.5 }}>
        Uma ideia, algo que não funcionou ou um elogio. Quem lê é a equipe que faz o FireCheck.
      </p>
      <form onSubmit={enviar} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div>
          <label className="input-label">É sobre</label>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {TIPOS.map((t) => (
              <button
                key={t.valor}
                type="button"
                onClick={() => setTipo(t.valor)}
                className={tipo === t.valor ? 'btn' : 'btn btn-secondary'}
                style={{ padding: '8px 16px', fontSize: '0.88rem' }}
              >
                {t.rotulo}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="input-label">Sua nota para o FireCheck (opcional)</label>
          <Estrelas nota={nota} onNota={setNota} />
        </div>
        <div>
          <label className="input-label">O que você quer contar</label>
          <textarea
            className="input-field"
            rows={4}
            maxLength={2000}
            value={texto}
            onChange={(e) => setTexto(e.target.value)}
            placeholder={tipo === 'problema' ? 'O que aconteceu e em qual tela?' : tipo === 'elogio' ? 'O que está ajudando a sua loja?' : 'O que faria o FireCheck ficar melhor para você?'}
            style={{ resize: 'vertical' }}
          />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <button className="btn" type="submit" disabled={enviando || texto.trim().length < 3}>{enviando ? 'Enviando...' : 'Enviar'}</button>
          {aviso && <span style={{ fontSize: '0.88rem', color: aviso.ok ? 'var(--ok)' : 'var(--bad)' }}>{aviso.texto}</span>}
        </div>
      </form>
      {minhas.length > 0 && (
        <div style={{ marginTop: '24px' }}>
          <div className="input-label">O que você já mandou</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {minhas.map((m) => (
              <div key={m.id} style={{ padding: '10px 14px', borderRadius: '10px', background: 'var(--bg-inset)', fontSize: '0.88rem' }}>
                <div style={{ color: 'var(--text-muted)', fontSize: '0.78rem', marginBottom: '4px' }}>{rotuloDoTipo(m.tipo)} · {quando(m.created_at)}{m.nota ? ` · nota ${m.nota}` : ''}</div>
                <div style={{ whiteSpace: 'pre-wrap' }}>{m.texto}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  );
  return semCartao ? corpo : <div className="card" style={{ padding: '24px', maxWidth: '760px' }}>{corpo}</div>;
}

/** Master: tudo o que chegou, com filtro por tipo e a média das notas. */
export function SugestoesDosClientes({ apiUrl }) {
  const [lista, setLista] = useState(null);
  const [filtro, setFiltro] = useState('');
  useEffect(() => {
    fetch(`${apiUrl}/api/sugestoes`, { headers: cabecalho() })
      .then((r) => (r.ok ? r.json() : [])).then((d) => setLista(Array.isArray(d) ? d : [])).catch(() => setLista([]));
  }, [apiUrl]);

  if (lista === null) return <div className="card" style={{ padding: '24px' }}>Carregando...</div>;
  const notas = lista.filter((s) => s.nota);
  const media = notas.length ? (notas.reduce((a, s) => a + s.nota, 0) / notas.length).toFixed(1).replace('.', ',') : null;
  const visiveis = filtro ? lista.filter((s) => s.tipo === filtro) : lista;

  return (
    <div className="card" style={{ padding: '24px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap', marginBottom: '16px' }}>
        <div style={{ fontSize: '0.9rem', color: 'var(--text-muted)' }}>
          {lista.length} mensagens{media ? ` · nota média ${media} (${notas.length} notas)` : ''}
        </div>
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
          {[{ valor: '', rotulo: 'Todas' }, ...TIPOS].map((t) => (
            <button key={t.valor} className={filtro === t.valor ? 'btn' : 'btn btn-secondary'} style={{ padding: '6px 14px', fontSize: '0.84rem' }} onClick={() => setFiltro(t.valor)}>
              {t.rotulo} ({t.valor ? lista.filter((s) => s.tipo === t.valor).length : lista.length})
            </button>
          ))}
        </div>
      </div>
      {visiveis.length === 0 ? (
        <p style={{ color: 'var(--text-muted)' }}>Nada por aqui ainda.</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {visiveis.map((s) => (
            <div key={s.id} style={{ padding: '14px 16px', borderRadius: '12px', background: 'var(--bg-inset)' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', marginBottom: '6px' }}>
                <span style={{ fontWeight: 600 }}>{s.loja || 'Sem loja'} <span style={{ fontWeight: 400, color: 'var(--text-muted)', fontSize: '0.85rem' }}>· {s.user_name} ({s.user_role})</span></span>
                <span style={{ fontSize: '0.8rem', color: s.tipo === 'problema' ? 'var(--bad)' : 'var(--text-muted)' }}>{rotuloDoTipo(s.tipo)} · {quando(s.created_at)}</span>
              </div>
              {s.nota && <div style={{ marginBottom: '6px' }}><Estrelas nota={s.nota} tamanho={15} /></div>}
              <div style={{ whiteSpace: 'pre-wrap', fontSize: '0.92rem' }}>{s.texto}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
