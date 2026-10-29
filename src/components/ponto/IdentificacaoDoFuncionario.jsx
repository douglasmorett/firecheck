import React, { useState, useEffect } from 'react';
import { IdCard, CheckCircle, AlertTriangle } from 'lucide-react';
import API_URL from '../../api';

// Identificação do trabalhador que a Portaria 671 pede no AFD, no AEJ, no
// comprovante e no espelho. O CPF é o identificador do AFD: sem ele, a linha
// de cada batida sai com o campo vazio. Quem preenche é o gestor do ponto.

const cabecalhos = (json) => ({
  ...(json ? { 'Content-Type': 'application/json' } : {}),
  'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '')
});
const so = (v) => String(v || '').replace(/\D/g, '');
// Máscaras só para a tela; o servidor guarda os dígitos.
const mascaraCpf = (v) => so(v).slice(0, 11)
  .replace(/^(\d{3})(\d)/, '$1.$2')
  .replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3')
  .replace(/\.(\d{3})(\d{1,2})$/, '.$1-$2');
const mascaraPis = (v) => so(v).slice(0, 11)
  .replace(/^(\d{3})(\d)/, '$1.$2')
  .replace(/^(\d{3})\.(\d{5})(\d)/, '$1.$2.$3')
  .replace(/\.(\d{2})(\d)$/, '.$1-$2');

export default function IdentificacaoDoFuncionario({ employee }) {
  const [form, setForm] = useState({ cpf: '', pis: '', cargo: '', dataAdmissao: '', matriculaEsocial: '' });
  const [cpfSalvo, setCpfSalvo] = useState('');
  const [carregado, setCarregado] = useState(false);
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState('');
  const [ok, setOk] = useState('');

  useEffect(() => {
    let vivo = true;
    (async () => {
      try {
        const res = await fetch(`${API_URL}/api/ponto/identificacao?userId=${employee.id}`, { headers: cabecalhos() });
        const d = await res.json().catch(() => ({}));
        if (!vivo) return;
        if (!res.ok) { setErro(d.error || 'Não deu para carregar a identificação.'); return; }
        setForm({
          cpf: mascaraCpf(d.cpf), pis: mascaraPis(d.pis), cargo: d.cargo || '',
          dataAdmissao: d.dataAdmissao || '', matriculaEsocial: d.matriculaEsocial || '',
        });
        setCpfSalvo(so(d.cpf));
      } catch {
        if (vivo) setErro('Erro de conexão.');
      } finally {
        if (vivo) setCarregado(true);
      }
    })();
    return () => { vivo = false; };
  }, [employee.id]);

  const salvar = async () => {
    setErro('');
    setOk('');
    const cpf = so(form.cpf);
    if (cpf && cpf.length !== 11) { setErro('O CPF tem 11 números.'); return; }
    setSalvando(true);
    try {
      const res = await fetch(`${API_URL}/api/ponto/identificacao`, {
        method: 'PUT', headers: cabecalhos(true),
        body: JSON.stringify({ userId: employee.id, cpf, pis: so(form.pis), cargo: form.cargo, dataAdmissao: form.dataAdmissao, matriculaEsocial: form.matriculaEsocial }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setErro(d.error || 'Não foi possível salvar.'); return; }
      setCpfSalvo(cpf);
      setOk('Identificação salva.');
      setTimeout(() => setOk(''), 3000);
    } catch {
      setErro('Erro de conexão.');
    } finally {
      setSalvando(false);
    }
  };

  const campo = (rotulo, chave, props = {}) => (
    <div>
      <label className="input-label" style={{ fontSize: '0.85rem' }}>{rotulo}</label>
      <input
        className="input-field"
        value={form[chave]}
        onChange={e => setForm({ ...form, [chave]: props.mascara ? props.mascara(e.target.value) : e.target.value })}
        type={props.type || 'text'}
        inputMode={props.inputMode}
        placeholder={props.placeholder}
        style={{ backgroundColor: 'var(--bg-main)', border: '1px solid var(--border-color)', padding: '10px 12px', borderRadius: '10px' }}
      />
    </div>
  );

  return (
    <div className="card" data-testid="identificacao-funcionario" style={{ padding: '24px', borderRadius: '20px', borderTop: '4px solid #0EA5E9' }}>
      <h3 style={{ margin: '0 0 6px 0', fontSize: '1.1rem', display: 'flex', alignItems: 'center', gap: '10px' }}>
        <IdCard size={20} color="#0EA5E9" /> Identificação
      </h3>
      <p style={{ margin: '0 0 16px 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
        Exigida pela Portaria 671 (comprovante, espelho e arquivos para a fiscalização).
      </p>

      {/* Avisa sem travar: o ponto segue funcionando, mas o arquivo sai incompleto. */}
      {carregado && !cpfSalvo && (
        <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', backgroundColor: 'rgba(245, 158, 11, 0.1)', border: '1px solid rgba(245, 158, 11, 0.35)', borderRadius: '10px', padding: '10px 12px', marginBottom: '14px', fontSize: '0.8rem', color: '#B45309' }}>
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '1px' }} />
          <span>Falta o CPF. O ponto continua funcionando, mas sem CPF o AFD (arquivo da fiscalização) sai com o campo vazio nas batidas de {employee.name.split(' ')[0]}.</span>
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {campo('CPF', 'cpf', { mascara: mascaraCpf, inputMode: 'numeric', placeholder: '000.000.000-00' })}
        {campo('PIS', 'pis', { mascara: mascaraPis, inputMode: 'numeric', placeholder: '000.00000.00-0' })}
        {campo('Cargo', 'cargo', { placeholder: 'Ex.: Cozinheiro' })}
        {campo('Data de admissão', 'dataAdmissao', { type: 'date' })}
        {campo('Matrícula no eSocial (opcional)', 'matriculaEsocial')}
        {erro && <div style={{ color: 'var(--error)', fontSize: '0.85rem' }}>{erro}</div>}
        {ok && <div style={{ color: '#10B981', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '6px' }}><CheckCircle size={14} /> {ok}</div>}
        <button className="btn-secondary" onClick={salvar} disabled={salvando || !carregado} style={{ padding: '12px', borderRadius: '10px', fontWeight: 600 }}>
          {salvando ? 'Salvando...' : 'Salvar identificação'}
        </button>
      </div>
    </div>
  );
}
