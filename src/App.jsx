import { BrowserRouter as Router, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import React, { Component, useEffect, lazy, Suspense } from 'react';
import { Capacitor } from '@capacitor/core';
import Login from './pages/Login';
import ChecklistExecution from './pages/ChecklistExecution';
import ShoppingExecution from './pages/ShoppingExecution';
import EmployeeDashboard from './pages/EmployeeDashboard';
import PontoPage from './pages/PontoPage';
import CentralDeTutoriais from './components/tutoriais/CentralDeTutoriais';
import { lerQuiosque } from './utils/quiosque';

// O ponto da loja carrega o reconhecimento facial: fica num pedaço à parte
// do app, que só baixa quem abre essa tela.
const PontoDaLojaPage = lazy(() => import('./pages/PontoDaLojaPage'));

// Telas que o funcionário não usa (painel do dono, criador, site de vendas, checkout...)
// ficam em pedaços à parte: quem só faz checklist não baixa o código do painel.
// Login, dashboard do funcionário, execução, compras e ponto continuam no pedaço
// principal porque precisam funcionar sem internet.
const AdminDashboard = lazy(() => import('./pages/AdminDashboard'));
const ChecklistCreator = lazy(() => import('./pages/ChecklistCreator'));
const LandingPage = lazy(() => import('./pages/LandingPage'));
const Checkout = lazy(() => import('./pages/Checkout'));
const PrivacyPolicy = lazy(() => import('./pages/PrivacyPolicy'));
const QuizFunnel = lazy(() => import('./pages/QuizFunnel'));
const QuizDaDor = lazy(() => import('./pages/QuizDaDor'));
const TermsOfUse = lazy(() => import('./pages/TermsOfUse'));
const RenewPlan = lazy(() => import('./pages/RenewPlan'));
const AtivarCodigo = lazy(() => import('./pages/AtivarCodigo'));
const ThankYou = lazy(() => import('./pages/ThankYou'));
const ResellerPage = lazy(() => import('./pages/ResellerPage'));

class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, errorInfo) {
    console.error('[ErrorBoundary caught error]:', error, errorInfo);
  }

  handleReset = () => {
    try {
      // Se a quebra pegou o gestor em Modo Simulação, apagar só o backup o
      // deixaria preso no perfil do colaborador — sem a faixa de aviso e sem o
      // botão de voltar, e tudo que ele preenchesse entraria como execução
      // oficial em nome do funcionário. Por isso o backup volta para 'user'
      // antes de sair, o mesmo caminho do "Voltar para a minha conta" da
      // BarraDeAcessoRemoto.
      const backup = localStorage.getItem('firecheck_admin_backup');
      if (backup) localStorage.setItem('user', backup);
      localStorage.removeItem('firecheck_admin_backup');
      localStorage.removeItem('firecheck_impersonated');
    } catch {}
    window.location.reload();
  };

  handleFullClear = () => {
    try {
      // Remoção cirúrgica em vez de localStorage.clear(): a fila offline
      // (firecheck_offline_queue) guarda checklists já preenchidos esperando
      // internet e as chaves firecheck_draft_* guardam rascunhos em andamento —
      // um clear() aqui destruiria esse trabalho para sempre, logo abaixo de
      // uma mensagem que promete "Seus dados continuam seguros". Só sai o que
      // é sessão; o resto o login recria ou sincroniza sozinho.
      [
        'user',
        'firecheck_token',
        'firecheck_admin_backup',
        'firecheck_impersonated',
        'firecheck_email',
        'admin_active_tab'
      ].forEach((chave) => localStorage.removeItem(chave));
      sessionStorage.clear();
    } catch {}
    window.location.href = '/login';
  };

  render() {
    if (this.state.hasError) {
      return (
        <div style={{
          minHeight: '100vh',
          backgroundColor: '#0f172a',
          color: '#f8fafc',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
          fontFamily: 'system-ui, -apple-system, sans-serif'
        }}>
          <div style={{
            maxWidth: '480px',
            width: '100%',
            backgroundColor: '#1e293b',
            border: '1px solid #334155',
            borderRadius: '16px',
            padding: '32px',
            textAlign: 'center',
            boxShadow: '0 20px 25px -5px rgba(0,0,0,0.5)'
          }}>
            <div style={{
              width: '56px',
              height: '56px',
              backgroundColor: 'rgb(var(--primary-rgb) / 0.15)',
              borderRadius: '50%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              margin: '0 auto 20px',
              fontSize: '1.8rem'
            }}>
              🔥
            </div>
            <h2 style={{ fontSize: '1.4rem', fontWeight: 'bold', marginBottom: '10px' }}>
              Atualização ou Falha Temporária
            </h2>
            <p style={{ color: '#94a3b8', fontSize: '0.9rem', lineHeight: '1.5', marginBottom: '24px' }}>
              Houve uma instabilidade momentânea no carregamento da tela. Seus dados continuam seguros.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <button
                onClick={this.handleReset}
                style={{
                  backgroundColor: 'var(--primary)',
                  color: 'white',
                  border: 'none',
                  borderRadius: '10px',
                  padding: '12px 20px',
                  fontWeight: 'bold',
                  fontSize: '0.95rem',
                  cursor: 'pointer'
                }}
              >
                🔄 Recarregar Sistema
              </button>
              <button
                onClick={this.handleFullClear}
                style={{
                  backgroundColor: 'transparent',
                  color: '#94a3b8',
                  border: '1px solid #475569',
                  borderRadius: '10px',
                  padding: '10px 20px',
                  fontSize: '0.85rem',
                  cursor: 'pointer'
                }}
              >
                Limpar Cache e Fazer Login Novamente
              </button>
              {/* Sem esta linha o funcionário com checklists na fila offline
                  não tem como saber se o botão apaga o trabalho dele — e a
                  dúvida faria ele não tocar nem quando precisa. */}
              <p style={{ color: '#64748b', fontSize: '0.75rem', margin: 0, lineHeight: '1.4' }}>
                Checklists aguardando envio e rascunhos em andamento são mantidos.
              </p>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function RouteTracker() {
  const location = useLocation();

  useEffect(() => {
    if (window.fbq) {
      window.fbq('track', 'PageView');
    }
  }, [location]);

  return null;
}

// Aparelho em modo "ponto da loja" (tablet da recepção) não sai dessa tela:
// qualquer outro endereço volta para ela. Sair do modo pede a senha do
// dono/gestor, na própria tela do ponto da loja.
function TravaDoPontoDaLoja() {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (location.pathname !== '/ponto-loja' && lerQuiosque()) navigate('/ponto-loja', { replace: true });
  }, [location.pathname, navigate]);
  return null;
}

function App() {
  return (
    <ErrorBoundary>
      <Router>
        <RouteTracker />
        <TravaDoPontoDaLoja />
        {/* Tutoriais em vídeo: abre sozinha uma vez depois do login e pelo botão "Tutoriais em vídeo" */}
        <CentralDeTutoriais />
        <Suspense fallback={<div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)', fontSize: '0.9rem' }}>Carregando...</div>}>
        <Routes>
          {/* Site Institucional de Vendas */}
          <Route path="/privacy" element={<PrivacyPolicy />} />
          <Route path="/privacy.html" element={<PrivacyPolicy />} />
          <Route path="/terms" element={<TermsOfUse />} />
          
          {/* Se for App (Nativo), abre no Login. Se for Web, abre na Landing Page */}
          <Route path="/" element={Capacitor.isNativePlatform() ? <Navigate to="/login" /> : <LandingPage />} />
          <Route path="/checkout" element={<Checkout />} />
          <Route path="/quiz" element={<QuizFunnel />} />
          {/* Quiz da dor (12/12/2026): só para criativo de curiosidade, que não diz o que é o produto. */}
          <Route path="/diagnostico" element={<QuizDaDor />} />
          <Route path="/obrigado" element={<ThankYou />} />
          
          {/* Programa de Revenda / Afiliados */}
          <Route path="/revenda" element={<ResellerPage />} />
          <Route path="/revendedor" element={<ResellerPage />} />
          <Route path="/afiliados" element={<ResellerPage />} />
          
          {/* Tela de Login do Sistema */}
          <Route path="/login" element={<Login />} />
          <Route path="/renovar" element={<RenewPlan />} />
          <Route path="/ativar" element={<AtivarCodigo />} />
          
          {/* Painel do Dono */}
          <Route path="/admin" element={<AdminDashboard />} />
          <Route path="/admin/creator" element={<ChecklistCreator />} />
          <Route path="/admin/creator/:id" element={<ChecklistCreator />} />

          {/* Visão do Funcionário na Loja */}
          <Route path="/funcionario" element={<EmployeeDashboard />} />
          <Route path="/ponto" element={<PontoPage />} />
          <Route path="/ponto-loja" element={<Suspense fallback={null}><PontoDaLojaPage /></Suspense>} />
          <Route path="/execucao/:id" element={<ChecklistExecution />} />
          <Route path="/execucao/veiculo/:vehicleId" element={<ChecklistExecution />} />
          <Route path="/execucao/compras/:shoppingListId" element={<ShoppingExecution />} />
          <Route path="/shopping/execucao/:shoppingListId" element={<ShoppingExecution />} />

          {/* Rota 404 — redireciona para a página inicial */}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        </Suspense>
      </Router>
    </ErrorBoundary>
  );
}

export default App;
