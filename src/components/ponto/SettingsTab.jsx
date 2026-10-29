import React, { useState, useEffect } from 'react';
import { Mail, Clock, CheckCircle, Building2, FileDown, AlertTriangle } from 'lucide-react';
import API_URL from '../../api';
import FechamentoContador from './FechamentoContador';
import { baixarArquivoDoPonto } from '../../utils/pontoArquivos';

const autorizacao = (json) => ({
  ...(json ? { 'Content-Type': 'application/json' } : {}),
  'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '')
});
const so = (v) => String(v || '').replace(/\D/g, '');
// CNPJ com 14 números, CPF (empregador pessoa física) com 11: a máscara segue o tamanho.
const mascaraDoc = (v) => {
  const d = so(v).slice(0, 14);
  if (d.length <= 11) {
    return d.replace(/^(\d{3})(\d)/, '$1.$2').replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3').replace(/\.(\d{3})(\d{1,2})$/, '.$1-$2');
  }
  return d.replace(/^(\d{2})(\d)/, '$1.$2').replace(/^(\d{2})\.(\d{3})(\d)/, '$1.$2.$3').replace(/\.(\d{3})(\d)/, '.$1/$2').replace(/(\d{4})(\d{1,2})$/, '$1-$2');
};

// ── Dados do empregador (Portaria 671) ──
// CNPJ/CPF, razão social e local de prestação aparecem no comprovante de cada
// batida, no espelho, no AFD e no AEJ. Só o dono altera; o gestor vê.
function DadosDoEmpregador({ podeAlterar, empresa, onSalvo }) {
  const [form, setForm] = useState(null);
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState('');
  const [ok, setOk] = useState('');

  useEffect(() => {
    if (!empresa) return;
    setForm({
      doc: mascaraDoc(empresa.doc), razaoSocial: empresa.razaoSocial || '', local: empresa.local || '',
      cnoCaepf: empresa.cnoCaepf || '', regime: empresa.regime === 'extra' ? 'extra' : 'banco',
      feriadosNacionais: empresa.feriadosNacionais !== false, bancoMeses: empresa.bancoMeses === 12 ? 12 : 6,
    });
  }, [empresa]);

  const salvar = async () => {
    setErro('');
    setOk('');
    setSalvando(true);
    try {
      const res = await fetch(`${API_URL}/api/ponto/empresa`, {
        method: 'PUT', headers: autorizacao(true),
        body: JSON.stringify({ ...form, doc: so(form.doc), cnoCaepf: so(form.cnoCaepf) }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setErro(d.error || 'Não foi possível salvar.'); return; }
      setOk('Dados do empregador salvos.');
      setTimeout(() => setOk(''), 3000);
      onSalvo(d.empresa);
    } catch {
      setErro('Erro de conexão.');
    } finally {
      setSalvando(false);
    }
  };

  const opcao = (ativo) => ({
    flex: 1, padding: '10px', borderRadius: '10px', cursor: podeAlterar ? 'pointer' : 'default', fontSize: '0.88rem', fontWeight: 600,
    border: ativo ? '2px solid var(--primary)' : '1px solid var(--border-color)',
    background: ativo ? 'rgba(255, 136, 0, 0.08)' : 'transparent', color: ativo ? 'var(--primary)' : 'var(--text-muted)',
  });

  return (
    <div className="card" data-testid="dados-do-empregador" style={{ padding: '24px' }}>
      <h3 style={{ marginBottom: '8px', fontSize: '1.2rem', display: 'flex', alignItems: 'center', gap: '8px', color: '#0EA5E9' }}>
        <Building2 size={20} /> Dados do empregador (Portaria 671)
      </h3>
      <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', marginBottom: '16px' }}>
        Saem no comprovante de cada batida, no espelho de ponto e nos arquivos da fiscalização.
      </p>
      {/* Avisa sem travar: o ponto funciona, mas os documentos saem sem o CNPJ. */}
      {empresa && !empresa.completa && (
        <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', backgroundColor: 'rgba(245, 158, 11, 0.1)', border: '1px solid rgba(245, 158, 11, 0.35)', borderRadius: '10px', padding: '10px 12px', marginBottom: '16px', fontSize: '0.85rem', color: '#B45309' }}>
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
          <span>Faltam o CNPJ e a razão social da empresa. O ponto continua funcionando, mas o comprovante, o espelho e os arquivos da fiscalização saem sem a identificação do empregador.</span>
        </div>
      )}
      {!form ? (
        <p style={{ color: 'var(--text-muted)', margin: 0 }}>Carregando…</p>
      ) : (
        <fieldset disabled={!podeAlterar || salvando} style={{ border: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div>
            <label className="input-label">CNPJ (ou CPF, se o empregador for pessoa física)</label>
            <input className="input-field" inputMode="numeric" placeholder="00.000.000/0000-00" value={form.doc} onChange={e => setForm({ ...form, doc: mascaraDoc(e.target.value) })} />
          </div>
          <div>
            <label className="input-label">Razão social</label>
            <input className="input-field" placeholder="Como está no cartão do CNPJ" value={form.razaoSocial} onChange={e => setForm({ ...form, razaoSocial: e.target.value })} />
          </div>
          <div>
            <label className="input-label">Local de prestação do serviço</label>
            <input className="input-field" placeholder="Ex.: Rua das Flores, 100 — Centro, São Paulo/SP" value={form.local} onChange={e => setForm({ ...form, local: e.target.value })} />
          </div>
          <div>
            <label className="input-label">CNO ou CAEPF (opcional)</label>
            <input className="input-field" inputMode="numeric" placeholder="Só se a empresa tiver" value={form.cnoCaepf} onChange={e => setForm({ ...form, cnoCaepf: so(e.target.value).slice(0, 14) })} />
          </div>
          <div>
            <label className="input-label">Hora a mais vira</label>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button type="button" style={opcao(form.regime === 'banco')} onClick={() => setForm({ ...form, regime: 'banco' })}>Banco de horas</button>
              <button type="button" style={opcao(form.regime === 'extra')} onClick={() => setForm({ ...form, regime: 'extra' })}>Hora extra paga</button>
            </div>
          </div>
          {/* Prazo para compensar (CLT art. 59): o que passa dele vira extra a pagar. */}
          {form.regime === 'banco' && (
            <div>
              <label className="input-label">Prazo para compensar o banco</label>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button type="button" style={opcao(form.bancoMeses === 6)} onClick={() => setForm({ ...form, bancoMeses: 6 })}>6 meses (acordo individual)</button>
                <button type="button" style={opcao(form.bancoMeses === 12)} onClick={() => setForm({ ...form, bancoMeses: 12 })}>1 ano (acordo coletivo)</button>
              </div>
              <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>Hora do banco que não for compensada no prazo tem de ser paga como extra (50%). O banco de horas avisa antes de vencer.</span>
            </div>
          )}
          <label style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', fontSize: '0.9rem', cursor: podeAlterar ? 'pointer' : 'default' }}>
            <input type="checkbox" checked={form.feriadosNacionais} onChange={e => setForm({ ...form, feriadosNacionais: e.target.checked })} style={{ width: '18px', height: '18px', marginTop: '2px', accentColor: 'var(--primary)' }} />
            <span><strong>Feriados nacionais automáticos</strong><br /><span style={{ color: 'var(--text-muted)', fontSize: '0.82rem' }}>O dia vira feriado sozinho (Natal, Tiradentes…). Trabalhou no feriado, conta extra a 100%. Feriado da cidade ou do estado você lança em "Atestados e Feriados".</span></span>
          </label>
          {erro && <div style={{ color: 'var(--error)', fontSize: '0.88rem' }}>{erro}</div>}
          {ok && <div style={{ color: 'var(--success)', fontSize: '0.88rem', display: 'flex', alignItems: 'center', gap: '6px' }}><CheckCircle size={14} /> {ok}</div>}
          {podeAlterar ? (
            <button type="button" className="btn-primary" onClick={salvar} style={{ padding: '12px', borderRadius: '12px', fontWeight: 'bold' }}>
              {salvando ? 'Salvando...' : 'Salvar dados do empregador'}
            </button>
          ) : (
            <p style={{ margin: 0, fontSize: '0.85rem', color: 'var(--text-muted)' }}>Só o dono da conta altera estes dados.</p>
          )}
        </fieldset>
      )}
    </div>
  );
}

// ── Arquivos para a fiscalização ──
// AFD e AEJ são os arquivos que o Auditor-Fiscal do Trabalho pode pedir.
// O gestor escolhe o período e baixa; o nome do arquivo vem do servidor.
function ArquivosFiscais({ rep }) {
  const hoje = new Date().toLocaleDateString('en-CA');
  const [inicio, setInicio] = useState(`${hoje.slice(0, 8)}01`);
  const [fim, setFim] = useState(hoje);
  const [baixando, setBaixando] = useState(null);
  const [erro, setErro] = useState('');

  const baixar = async (tipo) => {
    setErro('');
    if (!inicio || !fim || inicio > fim) { setErro('Escolha um período válido (a data inicial antes da final).'); return; }
    setBaixando(tipo);
    try {
      await baixarArquivoDoPonto(`/api/ponto/${tipo}?inicio=${inicio}&fim=${fim}`, `${tipo.toUpperCase()}_${inicio}_${fim}.txt`);
    } catch (e) {
      setErro(e.message);
    } finally {
      setBaixando(null);
    }
  };

  const botao = { flex: 1, minWidth: '140px', padding: '12px', borderRadius: '10px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', fontWeight: 600 };

  return (
    <div className="card" data-testid="arquivos-fiscais" style={{ padding: '24px' }}>
      <h3 style={{ marginBottom: '8px', fontSize: '1.2rem', display: 'flex', alignItems: 'center', gap: '8px', color: '#8B5CF6' }}>
        <FileDown size={20} /> Arquivos para a fiscalização
      </h3>
      <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', marginBottom: '16px' }}>
        Se um fiscal do trabalho pedir, é só escolher o período e baixar.
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
          <div>
            <label className="input-label">De</label>
            <input type="date" className="input-field" value={inicio} onChange={e => setInicio(e.target.value)} />
          </div>
          <div>
            <label className="input-label">Até</label>
            <input type="date" className="input-field" value={fim} onChange={e => setFim(e.target.value)} />
          </div>
        </div>
        <ul style={{ margin: 0, paddingLeft: '18px', fontSize: '0.85rem', color: 'var(--text-muted)', display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <li><strong style={{ color: 'var(--text-main)' }}>AFD</strong>: todas as batidas como foram feitas no relógio, na ordem, sem nenhuma correção.</li>
          <li><strong style={{ color: 'var(--text-main)' }}>AEJ</strong>: as jornadas já tratadas — correções do gestor com o motivo, faltas, folgas e banco de horas.</li>
        </ul>
        {erro && <div style={{ color: 'var(--error)', fontSize: '0.88rem' }}>{erro}</div>}
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
          <button type="button" className="btn-secondary" style={botao} onClick={() => baixar('afd')} disabled={!!baixando}>
            <FileDown size={16} /> {baixando === 'afd' ? 'Gerando…' : 'Baixar AFD'}
          </button>
          <button type="button" className="btn-secondary" style={botao} onClick={() => baixar('aej')} disabled={!!baixando}>
            <FileDown size={16} /> {baixando === 'aej' ? 'Gerando…' : 'Baixar AEJ'}
          </button>
        </div>
        <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-muted)' }}>
          {/* Sem certificado ICP-Brasil não há REP-P (Portaria 671, art. 88): os arquivos seguem o leiaute
              oficial, mas sem assinatura. Douglas, 29/10/2026: não vamos comprar o certificado A1. */}
          {rep?.inpi
            ? <>Relógio de ponto: REP-P FireCheck · registro no INPI nº <strong>{rep.inpi}</strong></>
            : 'Os arquivos seguem o leiaute oficial, mas o FireCheck não é um relógio certificado (REP-P). Empresa com mais de 20 funcionários precisa de um ponto certificado (CLT, art. 74).'}
        </p>
      </div>
    </div>
  );
}

export default function SettingsTab({ userProfile }) {
  const [pontoHoraEntrada, setPontoHoraEntrada] = useState('08:00');
  const [pontoHoraSaida, setPontoHoraSaida] = useState('18:00');
  const [pontoTolerancia, setPontoTolerancia] = useState(15);
  const [contadorEmail, setContadorEmail] = useState('');
  const [fechamentoDia, setFechamentoDia] = useState('ultimo_dia');
  const [pontoTimezone, setPontoTimezone] = useState('America/Sao_Paulo');
  
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState('');
  // Muda a cada gravação: o quadro de envio ao contador relê o e-mail e o dia de fechamento salvos.
  const [versaoSalva, setVersaoSalva] = useState(0);
  // Identificação do empregador e o REP-P (Portaria 671).
  const [empresa, setEmpresa] = useState(null);
  const [rep, setRep] = useState(null);
  const [erroEmpresa, setErroEmpresa] = useState('');

  useEffect(() => {
    let vivo = true;
    (async () => {
      try {
        const res = await fetch(`${API_URL}/api/ponto/empresa`, { headers: autorizacao() });
        const d = await res.json().catch(() => ({}));
        if (!vivo) return;
        if (!res.ok) { setErroEmpresa(d.error || 'Não deu para carregar os dados do empregador.'); return; }
        setEmpresa(d.empresa);
        setRep(d.rep);
      } catch {
        if (vivo) setErroEmpresa('Erro de conexão.');
      }
    })();
    return () => { vivo = false; };
  }, []);

  useEffect(() => {
    if (userProfile) {
      setPontoHoraEntrada(userProfile.ponto_hora_entrada || '08:00');
      setPontoHoraSaida(userProfile.ponto_hora_saida || '18:00');
      setPontoTolerancia(userProfile.ponto_tolerancia ?? 15);
      setContadorEmail(userProfile.contador_email || '');
      setFechamentoDia(userProfile.fechamento_dia || 'ultimo_dia');
      setPontoTimezone(userProfile.timezone || 'America/Sao_Paulo');
    }
  }, [userProfile]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await fetch(`${API_URL}/api/users/${userProfile.id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '')
        },
        body: JSON.stringify({
          ponto_hora_entrada: pontoHoraEntrada,
          ponto_hora_saida: pontoHoraSaida,
          ponto_tolerancia: pontoTolerancia,
          contador_email: contadorEmail,
          fechamento_dia: fechamentoDia,
          timezone: pontoTimezone
        })
      });
      if (res.ok) {
        setToast('Configurações salvas com sucesso!');
        setVersaoSalva(v => v + 1);
        setTimeout(() => setToast(''), 3000);
      }
    } catch (err) {
      console.error(err);
    }
    setSaving(false);
  };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '24px' }}>
       {toast && (
         <div style={{ position: 'fixed', bottom: '20px', right: '20px', backgroundColor: 'var(--success)', color: 'white', padding: '12px 24px', borderRadius: '8px', display: 'flex', alignItems: 'center', gap: '8px', zIndex: 9999, boxShadow: '0 4px 12px rgba(0,0,0,0.1)' }}>
           <CheckCircle size={18} /> {toast}
         </div>
       )}

       {/* Horários e Tolerância do Ponto */}
       <div className="card" style={{ padding: '24px' }}>
          <h3 style={{ marginBottom: '16px', fontSize: '1.2rem', display: 'flex', alignItems: 'center', gap: '8px', color: '#3b82f6' }}>
             <Clock size={20} /> Horários Padrão e Tolerância
          </h3>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', marginBottom: '20px' }}>
             Defina o horário base da loja e a tolerância de atraso. Isso será usado caso o funcionário não tenha uma escala específica vinculada.
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
             <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                   <label className="input-label">Entrada Padrão</label>
                   <input type="time" className="input-field" value={pontoHoraEntrada} onChange={e => setPontoHoraEntrada(e.target.value)} />
                </div>
                <div>
                   <label className="input-label">Saída Padrão</label>
                   <input type="time" className="input-field" value={pontoHoraSaida} onChange={e => setPontoHoraSaida(e.target.value)} />
                </div>
             </div>
             <div>
                <label className="input-label">Tolerância de Atraso</label>
                <select className="input-field" value={pontoTolerancia} onChange={e => setPontoTolerancia(Number(e.target.value))}>
                   <option value={0}>Sem tolerância</option>
                   <option value={5}>5 minutos</option>
                   <option value={10}>10 minutos</option>
                   <option value={15}>15 minutos</option>
                   <option value={20}>20 minutos</option>
                   <option value={30}>30 minutos</option>
                   <option value={60}>1 hora</option>
                </select>
             </div>
             <div style={{ backgroundColor: 'rgba(59, 130, 246, 0.06)', borderRadius: '10px', padding: '12px 16px', border: '1px solid rgba(59, 130, 246, 0.15)' }}>
                <p style={{ margin: 0, fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                   📲 Se o funcionário bater ponto após <strong>{pontoHoraEntrada}</strong> + <strong>{pontoTolerancia}min</strong>, você receberá uma notificação push.
                </p>
             </div>
             <button className="btn-primary hover-lift" onClick={handleSave} disabled={saving} style={{ marginTop: '16px', width: '100%', padding: '14px', fontSize: '1.05rem', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', borderRadius: '12px', boxShadow: '0 4px 12px rgba(255, 136, 0, 0.25)', fontWeight: 'bold' }}>
                <CheckCircle size={20} />
                {saving ? 'Salvando Alterações...' : 'Salvar Regras'}
             </button>
          </div>
       </div>

       {/* Automação Contábil + Timezone */}
       <div className="card" style={{ padding: '24px' }}>
          <h3 style={{ marginBottom: '16px', fontSize: '1.2rem', display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--primary)' }}>
             <Mail size={20} /> Automação Contábil e Região
          </h3>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.9rem', marginBottom: '20px' }}>
             Configure o fuso horário da sua loja e automatize o envio da folha de ponto para o contador.
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
             <div>
                <label className="input-label">Fuso Horário Local</label>
                <select className="input-field" value={pontoTimezone} onChange={e => setPontoTimezone(e.target.value)}>
                   <option value="America/Sao_Paulo">Brasília, SP, RJ, MG, Sul (BRT)</option>
                   <option value="America/Manaus">Manaus, MT, MS (AMT)</option>
                   <option value="America/Rio_Branco">Acre (ACT)</option>
                   <option value="America/Noronha">Fernando de Noronha (FNT)</option>
                </select>
             </div>
             <div>
                <label className="input-label">E-mail do Contador</label>
                <input type="email" multiple className="input-field" placeholder="contabilidade@empresa.com.br" value={contadorEmail} onChange={e => setContadorEmail(e.target.value)} />
             </div>
             <div>
                <label className="input-label">Fechamento e Envio Automático</label>
                <select className="input-field" value={fechamentoDia} onChange={e => setFechamentoDia(e.target.value)}>
                   <option value="ultimo_dia">Último dia do Mês</option>
                   <option value="dia_1">Todo Dia 1</option>
                   <option value="dia_5">Todo Dia 5</option>
                   <option value="dia_10">Todo Dia 10</option>
                </select>
             </div>
             <button className="btn-secondary" onClick={handleSave} disabled={saving} style={{ marginTop: '8px', padding: '12px' }}>
               {saving ? 'Salvando...' : 'Salvar Automação'}
             </button>
             <FechamentoContador userProfile={userProfile} versao={versaoSalva} />
          </div>
       </div>

       {erroEmpresa ? (
         <div className="card" style={{ padding: '24px', color: 'var(--error)' }}>{erroEmpresa}</div>
       ) : (
         <DadosDoEmpregador podeAlterar={['admin', 'master'].includes(userProfile?.role)} empresa={empresa} onSalvo={setEmpresa} />
       )}
       <ArquivosFiscais rep={rep} />
    </div>
  );
}
