import { useState, useRef, useCallback, useEffect } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Camera, CheckCircle, AlertTriangle, Send, X, AlertCircle, Star, PenLine, FileText, Trophy, ArrowLeft, Flame, ShieldAlert, Image } from 'lucide-react';
import API_URL from '../api';
import { vendeNoApp } from '../vendaNoApp';
import BotaoTutorial from '../components/tutoriais/BotaoTutorial';

const getAuthHeaders = () => ({
  'Content-Type': 'application/json',
  'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '')
});

// O editor grava minQuantity/maxQuantity como string vazia em TODA tarefa criada.
// Testar apenas `!== undefined` faria o campo numérico aparecer em todas elas e
// sobrescrever a resposta real do funcionário. Vazio significa "sem limite".
const temLimite = (v) => v !== undefined && v !== null && v !== '';

// Dia operacional no fuso de São Paulo — a MESMA régua do servidor, que grava
// created_at em UTC e corta o dia com helpers de SP. toISOString() vira o dia
// às 21h de SP: rascunho e submissão de hoje "sumiam" bem na hora do fechamento.
const diaDeSaoPaulo = (valor) =>
  (valor ? new Date(valor) : new Date()).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });

const handle401 = (res, navigate) => {
  if (res.status === 401) {
    localStorage.removeItem('user');
    localStorage.removeItem('firecheck_token');
    navigate('/login');
  }
  return res;
};

export default function ChecklistExecution() {
  const navigate = useNavigate();
  const { id, vehicleId, shoppingListId } = useParams();
  const [searchParams] = useSearchParams();
  const isPreview = searchParams.get('preview') === 'true';
  const [tasks, setTasks] = useState([]);
  const [title, setTitle] = useState('Carregando...');
  const [isShoppingMode, setIsShoppingMode] = useState(false);
  
  const [isImpersonating] = useState(() => Boolean(localStorage.getItem('firecheck_admin_backup')));
  const isReadOnly = isPreview;
  const [isSimulationFinished, setIsSimulationFinished] = useState(false);
  // Trava de envio: sem ela, um duplo toque no botão Finalizar grava o checklist
  // duas vezes (a checagem de duplicidade do backend não pega vistoria de veículo,
  // porque nela checklist_id é NULL e em SQL NULL nunca casa com NULL).
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleReturnToAdmin = () => {
    const backup = localStorage.getItem('firecheck_admin_backup');
    if (backup) {
      localStorage.setItem('user', backup);
      localStorage.removeItem('firecheck_admin_backup');
      localStorage.removeItem('firecheck_impersonated');
      navigate('/admin');
    } else {
      navigate('/admin');
    }
  };

  const handleLogout = () => {
    localStorage.removeItem('user');
    localStorage.removeItem('firecheck_token');
    navigate('/login');
  };

  const [activeCameraTaskId, setActiveCameraTaskId] = useState(null);
  const [selfie, setSelfie] = useState(null);
  // O botão do modal diz "Capturar e Finalizar": capturada a selfie, o envio tem
  // que continuar sozinho. Não dá para chamar handleFinish no próprio clique — o
  // closure ainda veria selfie = null e reabriria a câmera. O flag é consumido
  // por um efeito que roda no render seguinte, já com a selfie no estado.
  const [finalizarAposSelfie, setFinalizarAposSelfie] = useState(false);
  const [showSelfieModal, setShowSelfieModal] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [loading, setLoading] = useState(true);
  const [aiFeedback, setAIFeedback] = useState({});
  // Fotos em conferência agora, e o gate que aparece ao finalizar com reprovação.
  const [conferindo, setConferindo] = useState({});
  const [aguardandoConferencia, setAguardandoConferencia] = useState(false);
  const [gateReprovacao, setGateReprovacao] = useState(null);
  const [justificativa, setJustificativa] = useState('');
  // O envio precisa ler o estado NO momento do clique. Dentro de uma função
  // assíncrona, o valor capturado pelo closure é o do render em que ela nasceu —
  // e é justamente durante a espera que os vereditos chegam.
  const conferindoRef = useRef({});
  const aiFeedbackRef = useRef({});
  const [userProfile, setUserProfile] = useState(null);
  const [showSummary, setShowSummary] = useState(false);
  const [startedAt] = useState(() => new Date().toISOString());
  const [draftSavedStatus, setDraftSavedStatus] = useState(false);

  // Estados novos: Assinatura e Veículos
  const [category, setCategory] = useState('geral');
  const [requireSignature, setRequireSignature] = useState(false);
  const [signature, setSignature] = useState(null);
  const [vehicles, setVehicles] = useState([]);
  const [selectedVehicleId, setSelectedVehicleId] = useState('');
  const [isDrawing, setIsDrawing] = useState(false);
  const sigCanvasRef = useRef(null);

  // Carregar usuário logado
  useEffect(() => {
    const savedUser = localStorage.getItem('user');
    if (!savedUser) {
      navigate('/login');
      return;
    }
    setUserProfile(JSON.parse(savedUser));
  }, [navigate]);

  const EMPLOYEE = {
    name: userProfile?.name || 'Colaborador',
    store: userProfile?.store || 'Loja Exemplo'
  };

  const [currentChecklistId, setCurrentChecklistId] = useState(null);
  const [completedTodayInfo, setCompletedTodayInfo] = useState(null);
  const [requireSelfie, setRequireSelfie] = useState(false);

  // Carregar checklists ou listas de compras da loja
  useEffect(() => {
    setTasks([]);
    const profile = JSON.parse(localStorage.getItem('user') || '{}');
    
    if (shoppingListId) {
      setIsShoppingMode(true);
      const storeParam = profile.store ? `?store=${encodeURIComponent(profile.store)}` : '';
      
      // Buscar título da lista de compras
      fetch(`${API_URL}/api/shopping${storeParam}`, {
        headers: { 'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '') }
      })
      .then(res => res.json())
      .then(lists => {
        if (Array.isArray(lists)) {
          const list = lists.find(l => String(l.id) === String(shoppingListId));
          if (list) {
            setTitle(`Checklist de Compras — ${list.title}`);
            if (list.completed_today) {
              setCompletedTodayInfo(list.completed_by);
              setSubmitted(true);
            }
          }
        }
      })
      .catch(() => {});

      // Buscar itens da lista de compras
      fetch(`${API_URL}/api/shopping/items?listId=${shoppingListId}`, {
        headers: { 'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '') }
      })
      .then(res => { handle401(res, navigate); return res.json(); })
      .then(items => {
        if (Array.isArray(items)) {
          setCategory('compras');
          setRequireSelfie(false);
          setRequireSignature(false);

          const today = diaDeSaoPaulo();
          const draftKey = profile.id ? `firecheck_draft_shopping_${profile.id}_${shoppingListId}_${today}` : null;
          let savedDraft = null;
          if (draftKey) {
            try {
              const raw = localStorage.getItem(draftKey);
              if (raw) savedDraft = JSON.parse(raw);
            } catch(e) {}
          }

          setTasks(items.map(item => {
            const savedItem = savedDraft?.tasks?.find(dt => String(dt.id) === String(item.id) || dt.text === item.name);
            return {
              id: item.id,
              text: item.name,
              unit: item.unit || 'un',
              minStock: parseFloat(item.min_stock || 0),
              done: savedItem && savedItem.done !== undefined && savedItem.done !== '' ? savedItem.done : (item.current_stock !== null && item.current_stock !== undefined ? parseFloat(item.current_stock) : ''),
              type: 'stock',
              category: item.category || 'geral'
            };
          }));
        }
        setLoading(false);
      })
      .catch(err => {
        console.error('Erro ao buscar itens de compras:', err);
        setLoading(false);
      });
      return;
    }

    if (vehicleId) {
      // Carregar vistorias específicas de veículo
      fetch(`${API_URL}/api/vehicles?employeeId=${profile.id}`, {
        headers: { 'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '') }
      })
      .then(res => { handle401(res, navigate); return res.json(); })
      .then(vData => {
        if (Array.isArray(vData)) {
          const vehicle = vData.find(v => String(v.id) === String(vehicleId));
          if (vehicle) {
            setTitle(`Vistoria - ${vehicle.brand} ${vehicle.model} (${vehicle.plate})`);
            setCategory('veiculo');
            setRequireSignature(true); // Exigir assinatura por padrão nas vistorias de veículos
            setRequireSelfie(false);
            
            if (vehicle.completed_today) {
              setCompletedTodayInfo(vehicle.completed_by);
              setSubmitted(true);
            }
            
            const today = diaDeSaoPaulo();
            const draftKey = profile.id ? `firecheck_draft_vehicle_${profile.id}_${vehicleId}_${today}` : null;
            let savedDraft = null;
            if (draftKey && !vehicle.completed_today) {
              try {
                const raw = localStorage.getItem(draftKey);
                if (raw) savedDraft = JSON.parse(raw);
              } catch(e) {}
            }

            const myTasks = vehicle.tasks || [];
            setTasks(myTasks.map((t, idx) => {
              const tid = t.id || `vtask-${idx}`;
              const savedItem = savedDraft?.tasks?.find(dt => dt.id === tid || dt.text === t.text);
              return {
                ...t,
                id: tid,
                done: savedItem && savedItem.done !== undefined ? savedItem.done : null,
                photo: savedItem ? savedItem.photo : null,
                photos: savedItem ? (Array.isArray(savedItem.photos) ? savedItem.photos : (savedItem.photo ? [savedItem.photo] : [])) : [],
                forceOverride: savedItem ? savedItem.forceOverride : false
              };
            }));
            if (savedDraft?.signature) setSignature(savedDraft.signature);
            
            // Buscar os detalhes da submissão se já estiver concluído
            if (vehicle.completed_today) {
              const authHeaders = { 'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '') };
              fetch(`${API_URL}/api/submissions?store=${encodeURIComponent(profile.store)}`, {
                headers: authHeaders
              })
              .then(res => res.json())
              .then(subs => {
                // O dia é comparado no fuso de SP: o servidor marca completed_today
                // pela régua de SP, mas created_at chega em UTC — depois das 21h o
                // prefixo UTC já é "amanhã" e a vistoria feita hoje abria em branco.
                const hoje = diaDeSaoPaulo();
                const mySub = Array.isArray(subs)
                  ? subs.find(s => s.vehicle_id === vehicle.id && diaDeSaoPaulo(s.created_at) === hoje)
                  : null;
                if (!mySub) return null;
                // A listagem troca fotos/assinatura pelo marcador "[imagem]" para não
                // pesar; as imagens reais só vêm no detalhe por ?id=.
                return fetch(`${API_URL}/api/submissions?id=${mySub.id}`, { headers: authHeaders })
                  .then(r => r.ok ? r.json() : mySub)
                  .catch(() => mySub);
              })
              .then(sub => {
                if (!sub) return;
                setTasks(sub.tasks);
                setAIFeedback(sub.feedback_info || {});
                setSelfie(sub.selfie);
                setSignature(sub.signature);
              })
              .catch(() => {});
            }
          }
        }
        setLoading(false);
      })
      .catch(err => {
        console.error('Erro ao buscar veículo:', err);
        setLoading(false);
      });
      return;
    }

    const paramsBusca = new URLSearchParams();
    if (profile.store) paramsBusca.set('store', profile.store);
    // Em simulação o token é o de quem administra; sem verComo, esta tela abriria
    // checklists que o colaborador simulado não enxerga de verdade.
    if (localStorage.getItem('firecheck_admin_backup') && profile.email) {
      paramsBusca.set('verComo', profile.email);
    }
    const storeParam = paramsBusca.toString() ? `?${paramsBusca.toString()}` : '';

    fetch(`${API_URL}/api/checklists${storeParam}`, {
        headers: { 'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '') }
      })
      .then(res => { handle401(res, navigate); return res.json(); })
      .then(data => {
        if (Array.isArray(data) && data.length > 0) {
          // Se houver um ID na URL, busca esse específico. Senão pega o primeiro.
          const cl = id ? data.find(c => c && String(c.id) === String(id)) : data.find(c => Boolean(c));
          
          if (cl) {
            setCurrentChecklistId(cl.id);
            setTitle(cl.title);
            setRequireSelfie(cl.require_selfie || false);
            setCategory(cl.category || 'geral');
            setRequireSignature(cl.require_signature || false);
            
            if (cl.category === 'veiculo') {
              fetch(`${API_URL}/api/vehicles?store=${encodeURIComponent(profile.store)}`, {
                headers: { 'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '') }
              })
              .then(res => res.json())
              .then(vData => {
                if (Array.isArray(vData)) setVehicles(vData.filter(v => v.status === 'ativo'));
              })
              .catch(() => {});
            }
            
            if (cl.completedToday) {
              setCompletedTodayInfo(cl.completedBy);
              setSubmitted(true);
            }

            const today = diaDeSaoPaulo();
            const draftKey = profile.id ? `firecheck_draft_checklist_${profile.id}_${cl.id}_${today}` : null;
            let savedDraft = null;
            if (draftKey && !cl.completedToday) {
              try {
                const raw = localStorage.getItem(draftKey);
                if (raw) savedDraft = JSON.parse(raw);
              } catch(e) {}
            }

            // Filtrar tarefas: se for admin/gestor/preview/impersonating, mostra todas. Se for funcionário, compara por e-mail ou nome (case-insensitive)
            const userEmail = (profile.email || '').toLowerCase().trim();
            const userName = (profile.name || '').toLowerCase().trim();
            const isAdminView = isPreview || isImpersonating || profile.role === 'admin' || profile.role === 'master' || profile.role === 'gestor';

            const myTasks = (cl.tasks || []).filter(t => {
              if (!t) return false;
              if (isAdminView) return true;
              const assign = t.assignee ? String(t.assignee).toLowerCase().trim() : '';
              if (!assign || assign === 'pendente' || assign === 'todos' || assign === 'null' || assign === 'undefined') return true;
              return assign === userEmail || assign === userName;
            });

            setTasks(myTasks.map((t, idx) => {
              const tid = t.id || `task-${idx}`;
              const savedItem = savedDraft?.tasks?.find(dt => dt.id === tid || dt.text === t.text);
              return {
                ...t,
                id: tid,
                done: savedItem && savedItem.done !== undefined ? savedItem.done : null,
                photo: savedItem ? savedItem.photo : null,
                photos: savedItem ? (Array.isArray(savedItem.photos) ? savedItem.photos : (savedItem.photo ? [savedItem.photo] : [])) : [],
                forceOverride: savedItem ? savedItem.forceOverride : false
              };
            }));
            if (savedDraft?.selfie) setSelfie(savedDraft.selfie);
            if (savedDraft?.signature) setSignature(savedDraft.signature);

            // Buscar os detalhes da submissão se já estiver concluído
            if (cl.completedToday) {
              const authHeaders = { 'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '') };
              fetch(`${API_URL}/api/submissions?store=${encodeURIComponent(profile.store)}`, {
                  headers: authHeaders
                })
                .then(res => { handle401(res, navigate); return res.json(); })
                .then(subs => {
                  // Dia comparado no fuso de SP: completedToday vem da régua de SP do
                  // servidor, mas created_at é UTC — depois das 21h o prefixo UTC já é
                  // "amanhã" e o checklist concluído abria sem as respostas.
                  const hoje = diaDeSaoPaulo();
                  const mySub = Array.isArray(subs)
                    ? subs.find(s => s.checklist_id === cl.id && diaDeSaoPaulo(s.created_at) === hoje)
                    : null;
                  if (!mySub) return null;
                  // A listagem troca as fotos pelo marcador "[imagem]"; as imagens
                  // reais só vêm no detalhe por ?id=.
                  return fetch(`${API_URL}/api/submissions?id=${mySub.id}`, { headers: authHeaders })
                    .then(r => r.ok ? r.json() : mySub)
                    .catch(() => mySub);
                })
                .then(sub => {
                  if (!sub) return;
                  setTasks(sub.tasks);
                  setAIFeedback(sub.feedback_info || {});
                  setSelfie(sub.selfie);
                })
                .catch(() => {});
            }
          } else {
            // O checklist do link não está entre os liberados para este
            // funcionário (atribuído a outra pessoa, fora do dia). A tela ficava
            // em "Carregando..." sem tarefas e com o botão Finalizar, e o toque
            // gravava uma auditoria vazia, sem checklist, no painel do gestor.
            setTitle('Checklist indisponível para você');
          }
        } else {
          setTitle('Checklist indisponível para você');
        }
        setLoading(false);
      })
      .catch((err) => {
        console.error('Erro ao buscar checklists:', err);
        setLoading(false);
      });
  }, [id, navigate]);

  // ─── Auto-salvamento de Rascunho no localStorage ────────
  useEffect(() => {
    if (loading || submitted || isReadOnly || !userProfile?.id) return;

    const today = diaDeSaoPaulo();
    let key = null;
    if (shoppingListId) {
      key = `firecheck_draft_shopping_${userProfile.id}_${shoppingListId}_${today}`;
    } else if (vehicleId) {
      key = `firecheck_draft_vehicle_${userProfile.id}_${vehicleId}_${today}`;
    } else if (currentChecklistId) {
      key = `firecheck_draft_checklist_${userProfile.id}_${currentChecklistId}_${today}`;
    }

    if (!key) return;

    const hasProgress = tasks.some(t => {
      if (t.type === 'itemlist') return Array.isArray(t.done) && t.done.length > 0;
      if (t.type === 'stock') return t.done !== '' && t.done !== null && t.done !== undefined;
      // "Não" (false) em pergunta Sim/Não é resposta dada: sem esta linha, um
      // rascunho só com "Não" nunca era salvo e o preenchimento se perdia.
      if (t.type === 'boolean') return t.done === true || t.done === false;
      return t.done !== null && t.done !== undefined && t.done !== '' && t.done !== false;
    }) || Boolean(selfie) || Boolean(signature);

    if (hasProgress) {
      const draftData = {
        tasks,
        selfie,
        signature,
        updatedAt: new Date().toISOString()
      };
      // O rascunho guarda as fotos em base64 e enche o armazenamento do navegador.
      // Sem try/catch, o QuotaExceededError estourava dentro do efeito e derrubava
      // a tela — o funcionário perdia o checklist que estava preenchendo.
      try {
        localStorage.setItem(key, JSON.stringify(draftData));
        setDraftSavedStatus(true);
      } catch (err) {
        console.warn('Não foi possível salvar o rascunho:', err?.name || err);
        setDraftSavedStatus(false);
        // Libera espaço descartando rascunhos de outros dias e tenta uma vez mais.
        try {
          const hoje = diaDeSaoPaulo();
          for (let i = localStorage.length - 1; i >= 0; i--) {
            const k = localStorage.key(i);
            if (k && k.startsWith('firecheck_draft_') && !k.endsWith(hoje)) localStorage.removeItem(k);
          }
          localStorage.setItem(key, JSON.stringify(draftData));
          setDraftSavedStatus(true);
        } catch {
          // Segue sem rascunho: o preenchimento continua na tela e o envio funciona.
        }
      }
      const timer = setTimeout(() => setDraftSavedStatus(false), 2000);
      return () => clearTimeout(timer);
    }
  }, [tasks, selfie, signature, loading, submitted, isReadOnly, userProfile, shoppingListId, vehicleId, currentChecklistId]);

  // Helper para limpar rascunho ao finalizar
  const clearCurrentDraft = () => {
    const today = diaDeSaoPaulo();
    if (userProfile?.id) {
      if (shoppingListId) {
        localStorage.removeItem(`firecheck_draft_shopping_${userProfile.id}_${shoppingListId}_${today}`);
      } else if (vehicleId) {
        localStorage.removeItem(`firecheck_draft_vehicle_${userProfile.id}_${vehicleId}_${today}`);
      } else if (currentChecklistId) {
        localStorage.removeItem(`firecheck_draft_checklist_${userProfile.id}_${currentChecklistId}_${today}`);
      }
    }
  };

  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);

  // ─── Câmera ───────────────────────────────────────────
  const startCamera = async (taskId) => {
    try {
      setActiveCameraTaskId(taskId);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach(t => t.stop());
        streamRef.current = null;
      }
      const constraintsList = [
        { video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } },
        { video: { facingMode: 'environment' } },
        { video: { facingMode: { ideal: 'user' } } },
        { video: true }
      ];

      let stream = null;
      for (const constraints of constraintsList) {
        try {
          stream = await navigator.mediaDevices.getUserMedia(constraints);
          if (stream) break;
        } catch (e) {
          continue;
        }
      }

      if (!stream) {
        throw new Error('Não foi possível obter a transmissão da câmera');
      }

      streamRef.current = stream;
      setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
      }, 100);
    } catch (err) {
      console.warn('Câmera WebRTC indisponível. Abrindo seletor nativo de arquivo/câmera:', err);
      setActiveCameraTaskId(null);
      const fileInput = document.getElementById(`file-input-${taskId}`);
      if (fileInput) {
        fileInput.click();
      } else {
        alert('Erro ao acessar a câmera ao vivo. Por favor, utilize o botão de selecionar foto.');
      }
    }
  };

  const handleFileUpload = (taskId, e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      const img = new window.Image();
      img.onload = () => {
        const canvas = canvasRef.current || document.createElement('canvas');
        const maxWidth = 800;
        let width = img.width;
        let height = img.height;
        if (width > maxWidth) {
          height = Math.round((maxWidth / width) * height);
          width = maxWidth;
        }
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const photoUrl = canvas.toDataURL('image/jpeg', 0.6);
        // A tarefa sai da lista ATUAL, não de dentro do setTasks: o React 19
        // roda aquela função depois, e o `alvo` preenchido lá dentro chegava
        // vazio aqui — a IA nunca conferia a foto na hora (de 24/08 a 11/10/2026).
        const alvo = tasks.find(t => t.id === taskId);
        setTasks(prev => prev.map(t => {
          if (t.id === taskId) {
            const currentPhotos = Array.isArray(t.photos) ? [...t.photos] : [];
            currentPhotos.push(photoUrl);
            return { ...t, photos: currentPhotos, photo: photoUrl, forceOverride: false };
          }
          return t;
        }));
        if (alvo) { esquecerVeredito(taskId); conferirFoto(alvo, photoUrl); }
      };
      img.src = event.target.result;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const stopCamera = useCallback(() => {
    if (streamRef.current) { streamRef.current.getTracks().forEach(t => t.stop()); streamRef.current = null; }
    setActiveCameraTaskId(null);
  }, []);

  const takePhoto = async (taskId, taskText) => {
    if (!videoRef.current || !canvasRef.current) return;
    const video = videoRef.current, canvas = canvasRef.current;
    // Câmera que ainda não entregou imagem (tela preta) gerava uma foto vazia:
    // quebrada na tela, e o envio do checklist dava erro (Dany Vet, 31/12/2026).
    if (!video.videoWidth || !video.videoHeight) {
      alert('A câmera ainda não mostrou a imagem. Espere aparecer e toque de novo. Se a tela ficar preta, feche a câmera e envie a foto pela câmera do celular.');
      return;
    }
    const maxWidth = 800;
    let width = video.videoWidth;
    let height = video.videoHeight;
    if (width > maxWidth) {
      height = Math.round((maxWidth / width) * height);
      width = maxWidth;
    }
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(video, 0, 0, width, height);
    const photoUrl = canvas.toDataURL('image/jpeg', 0.6);
    // Ver handleFileUpload: a tarefa sai da lista atual, não de dentro do setTasks.
    const alvo = tasks.find(t => t.id === taskId);
    setTasks(prev => prev.map(t => {
      if (t.id === taskId) {
        const currentPhotos = Array.isArray(t.photos) ? [...t.photos] : [];
        currentPhotos.push(photoUrl);
        return { ...t, photos: currentPhotos, photo: photoUrl, forceOverride: false };
      }
      return t;
    }));
    if (alvo) { esquecerVeredito(taskId); conferirFoto({ ...alvo, text: alvo.text || taskText }, photoUrl); }
    stopCamera();
  };

  const forceAcceptPhoto = (taskId) =>
    setTasks(prev => prev.map(t => t.id === taskId ? { ...t, forceOverride: true } : t));

  // ── Conferência da foto pela IA, na hora ────────────────────────────────
  //
  // Roda em segundo plano: quem tirou a foto continua respondendo o checklist
  // enquanto o veredito não chega. Travar a tela aqui seria trocar um problema
  // de qualidade por um problema de espera, e a foto seguinte já estaria sendo
  // tirada quando a resposta viesse.
  //
  // Nada aqui pode impedir o envio. Se a IA não responde, se a chave acabou, se
  // a loja está sem sinal — o resultado é "não conferido", que não acusa
  // ninguém e cai na auditoria de fundo que já existia.
  const conferirFoto = useCallback(async (task, photoUrl) => {
    if (!photoUrl) return;
    setConferindo(prev => ({ ...prev, [task.id]: true }));
    try {
      const res = await fetch(`${API_URL}/api/audit`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          taskId: task.id,
          taskText: task.text,
          criteria: task.aiCriteria || task.criteria || '',
          photoBase64: photoUrl,
          // Todas as fotos da tarefa e a resposta dele: conferida sozinha, a foto 1
          // de "Abastecer as 2 geladeiras" reprovava por não mostrar a da foto 2, e
          // a foto do lugar vazio de quem contou 0 reprovava (Pizzaria 17, 12/2026).
          photosBase64: [...(Array.isArray(task.photos) ? task.photos : []).filter(f => f !== photoUrl), photoUrl].slice(-4),
          tarefa: { type: task.type, done: task.done, unit: task.unit, options: task.options },
        }),
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      const data = await res.json();
      const resultado = data.resultado || (data.approved === false ? 'reprovado' : 'aprovado');
      setAIFeedback(prev => ({
        ...prev,
        [task.id]: {
          status: resultado === 'aprovado' ? 'success' : resultado === 'reprovado' ? 'warning' : 'neutro',
          resultado,
          message: data.mensagem || data.message || '',
          conferidoEm: new Date().toISOString(),
        },
      }));
    } catch {
      // Falha de rede não vira acusação, e nem sequer aparece como aviso: a
      // foto continua valendo e a auditoria de fundo confere depois.
      setAIFeedback(prev => ({
        ...prev,
        [task.id]: { status: 'neutro', resultado: 'nao_conferido', message: 'Não deu para conferir agora.' },
      }));
    } finally {
      setConferindo(prev => {
        const copia = { ...prev };
        delete copia[task.id];
        return copia;
      });
    }
  }, []);

  // Reprovou e depois a pessoa mudou a resposta (ex.: marcou "não deu tempo"
  // depois da foto): confere de novo com a resposta nova.
  const respostaConferidaRef = useRef({});
  useEffect(() => {
    for (const t of tasks) {
      const fb = aiFeedback[t.id];
      const ultima = Array.isArray(t.photos) && t.photos.length ? t.photos[t.photos.length - 1] : t.photo;
      if (!fb || fb.resultado !== 'reprovado' || !ultima || conferindo[t.id]) continue;
      const chave = JSON.stringify(t.done ?? null);
      if (respostaConferidaRef.current[t.id] === undefined) { respostaConferidaRef.current[t.id] = chave; continue; }
      if (respostaConferidaRef.current[t.id] !== chave) {
        respostaConferidaRef.current[t.id] = chave;
        conferirFoto(t, ultima);
      }
    }
  }, [tasks, aiFeedback, conferindo, conferirFoto]);

  useEffect(() => { conferindoRef.current = conferindo; }, [conferindo]);
  useEffect(() => { aiFeedbackRef.current = aiFeedback; }, [aiFeedback]);

  // Foto trocada ou apagada invalida o veredito anterior — senão o funcionário
  // refaz a foto e continua vendo na tela a reprovação da foto antiga.
  const esquecerVeredito = useCallback((taskId) => {
    setAIFeedback(prev => {
      if (!prev[taskId]) return prev;
      const copia = { ...prev };
      delete copia[taskId];
      return copia;
    });
  }, []);

  const handleBoolean = (id, value) =>
    setTasks(prev => prev.map(t => t.id === id ? { ...t, done: value } : t));

  const handleRating = (id, stars) =>
    setTasks(prev => prev.map(t => t.id === id ? { ...t, done: stars } : t));

  const handleNumeric = (id, value) =>
    setTasks(prev => prev.map(t => t.id === id ? { ...t, done: value } : t));

  const handleMultiple = (id, option) =>
    setTasks(prev => prev.map(t => t.id === id ? { ...t, done: option } : t));

  const handleText = (id, value) =>
    setTasks(prev => prev.map(t => t.id === id ? { ...t, done: value } : t));

  const handleItemList = (taskId, itemIndex, checked) =>
    setTasks(prev => prev.map(t => {
      if (t.id !== taskId) return t;
      const checkedItems = Array.isArray(t.done) ? [...t.done] : [];
      if (checked) {
        if (!checkedItems.includes(itemIndex)) checkedItems.push(itemIndex);
      } else {
        const pos = checkedItems.indexOf(itemIndex);
        if (pos !== -1) checkedItems.splice(pos, 1);
      }
      return { ...t, done: checkedItems.length === (t.options || []).length && checkedItems.length > 0 ? checkedItems : checkedItems };
    }));

  const handleToggle = (id) =>
    setTasks(prev => prev.map(t => t.id === id ? { ...t, done: !t.done } : t));

  // ─── Selfie de Conclusão ──────────────────────────────
  const takeSelfie = async () => {
    if (!videoRef.current || !canvasRef.current) return;
    const video = videoRef.current, canvas = canvasRef.current;
    // Câmera que ainda não entregou imagem (tela preta) gerava uma foto vazia:
    // quebrada na tela, e o envio do checklist dava erro (Dany Vet, 31/12/2026).
    if (!video.videoWidth || !video.videoHeight) {
      alert('A câmera ainda não mostrou a imagem. Espere aparecer e toque de novo. Se a tela ficar preta, feche a câmera e envie a foto pela câmera do celular.');
      return;
    }
    const maxWidth = 600;
    let width = video.videoWidth;
    let height = video.videoHeight;
    if (width > maxWidth) {
      height = Math.round((maxWidth / width) * height);
      width = maxWidth;
    }
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(video, 0, 0, width, height);
    const photoUrl = canvas.toDataURL('image/jpeg', 0.6);
    setSelfie(photoUrl);
    setShowSelfieModal(false);
    stopCamera();
    setFinalizarAposSelfie(true);
  };

  const startSelfieCamera = async () => {
    try {
      setShowSelfieModal(true);
      if (streamRef.current) {
        streamRef.current.getTracks().forEach(t => t.stop());
        streamRef.current = null;
      }
      const constraintsList = [
        { video: { facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 } } },
        { video: { facingMode: 'user' } },
        { video: true }
      ];

      let stream = null;
      for (const constraints of constraintsList) {
        try {
          stream = await navigator.mediaDevices.getUserMedia(constraints);
          if (stream) break;
        } catch (e) {
          continue;
        }
      }

      if (stream) {
        streamRef.current = stream;
        setTimeout(() => {
          if (videoRef.current) { videoRef.current.srcObject = stream; videoRef.current.play().catch(() => {}); }
        }, 100);
      }
    } catch {
      console.warn('Câmera frontal WebRTC indisponível. Utilize o envio por arquivo.');
    }
  };

  const handleSelfieFileUpload = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      const img = new window.Image();
      img.onload = () => {
        const canvas = canvasRef.current || document.createElement('canvas');
        const maxWidth = 600;
        let width = img.width;
        let height = img.height;
        if (width > maxWidth) {
          height = Math.round((maxWidth / width) * height);
          width = maxWidth;
        }
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        const photoUrl = canvas.toDataURL('image/jpeg', 0.6);
        setSelfie(photoUrl);
        setShowSelfieModal(false);
        stopCamera();
        setFinalizarAposSelfie(true);
      };
      img.src = event.target.result;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  // ─── Funções de Desenho / Assinatura Canvas ───────────────────
  const startDrawing = (e) => {
    const canvas = sigCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#000000';
    
    const rect = canvas.getBoundingClientRect();
    const clientX = e.clientX || (e.touches && e.touches[0].clientX);
    const clientY = e.clientY || (e.touches && e.touches[0].clientY);
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    
    ctx.beginPath();
    ctx.moveTo(x, y);
    setIsDrawing(true);
  };

  const draw = (e) => {
    if (!isDrawing) return;
    const canvas = sigCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const rect = canvas.getBoundingClientRect();
    const clientX = e.clientX || (e.touches && e.touches[0].clientX);
    const clientY = e.clientY || (e.touches && e.touches[0].clientY);
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    
    ctx.lineTo(x, y);
    ctx.stroke();
    e.preventDefault();
  };

  const stopDrawing = () => {
    setIsDrawing(false);
  };

  const clearSignature = () => {
    const canvas = sigCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    setSignature(null);
  };

  const saveSignature = () => {
    const canvas = sigCanvasRef.current;
    if (!canvas) return;
    const dataUrl = canvas.toDataURL('image/png');
    setSignature(dataUrl);
    alert('🖋️ Assinatura capturada com sucesso!');
  };

  // `opcoes` chega como evento de clique no uso normal; só o modal de confirmação
  // passa um objeto de verdade, e um evento nunca tem esta chave.
  const handleFinish = async (opcoes) => {
    const cienteConfirmado = !!(opcoes && opcoes.cienteConfirmado === true);
    if (isReadOnly) {
      alert('Modo de visualização. Não é possível submeter.');
      return;
    }
    if (isSubmitting) return;

    // ── Validações obrigatórias ──────────────────────────────────────────
    // Valem para o funcionário real, não apenas na simulação. Antes elas viviam
    // dentro do bloco isImpersonating, então "Exigir assinatura" e "Exigir selfie"
    // não tinham efeito nenhum em uso de verdade.
    if (!shoppingListId) {
      // Checklist com todas as tarefas atribuídas a outra pessoa abre como
      // "0 de 0" para este funcionário. Finalizar assim gravava um envio sem
      // nenhuma resposta, que o gestor abria em branco na auditoria.
      if (tasks.length === 0) {
        alert('Nenhuma tarefa deste checklist está atribuída a você. Peça ao gestor para revisar o checklist antes de finalizar.');
        return;
      }
      // Contagem com resposta 0 não tem o que fotografar (Pizzaria 17, 09/12/2026):
      // "0 caixas de tomate" travava o envio pedindo a foto de nada.
      const contagemZerada = (t) => (t.type === 'stock' || t.type === 'numeric') && t.done !== '' && t.done !== null && t.done !== undefined && Number(t.done) === 0;
      const semFoto = tasks.filter(t => t.requirePhoto && !contagemZerada(t) && !t.photo && (!t.photos || t.photos.length === 0));
      if (semFoto.length > 0) {
        alert('É obrigatório enviar a foto das tarefas exigidas antes de finalizar.');
        return;
      }
      // Pela rota do veículo (/execucao/veiculo/:id) o veículo JÁ está na URL
      // e o seletor nem é renderizado — exigir selectedVehicleId aqui era um
      // beco sem saída: "Selecione o veículo" sem seletor nenhum na tela.
      if (category === 'veiculo' && !vehicleId && !selectedVehicleId) {
        alert('Selecione o veículo inspecionado antes de finalizar.');
        return;
      }
      if (requireSignature && !signature) {
        alert('Assine digitalmente e confirme a assinatura antes de finalizar.');
        return;
      }
      if (requireSelfie && !selfie) {
        startSelfieCamera();
        return;
      }
    }

    // Simulação: passa pelas mesmas validações acima, mas não grava nada.
    if (isImpersonating) {
      setIsSimulationFinished(true);
      setSubmitted(true);
      return;
    }

    if (shoppingListId) {
      const items = tasks.map(t => ({
        id: t.id,
        name: t.text,
        unit: t.unit || 'un',
        minStock: t.minStock !== undefined ? t.minStock : (t.minQuantity || 0),
        currentStock: t.done !== '' && t.done !== null && t.done !== undefined ? parseFloat(t.done) : 0
      }));
      const belowMinimum = items.filter(i => parseFloat(i.currentStock) < parseFloat(i.minStock));

      try {
        const res = await fetch(`${API_URL}/api/shopping/submit`, {
          method: 'POST',
          headers: getAuthHeaders(),
          body: JSON.stringify({
            shoppingListId: parseInt(shoppingListId),
            store: EMPLOYEE.store,
            employeeName: EMPLOYEE.name,
            items,
            belowMinimum
          })
        });
        if (res.ok) {
          setSubmitted(true);
        } else {
          alert('Erro ao enviar o checklist de compras.');
        }
      } catch (err) {
        console.error('Erro ao enviar checklist de compras:', err);
        alert('Erro de conexão ao enviar checklist de compras.');
      }
      return;
    }

    // A trava fecha ANTES da espera da conferência, não só na hora do fetch: era
    // nesta janela, com o botão ainda ativo mostrando "Conferindo as fotos…", que
    // o segundo toque disparava um segundo envio quase simultâneo — e o guarda de
    // duplicata do servidor não pega, porque o primeiro INSERT ainda não existe.
    setIsSubmitting(true);

    // ── Porta de saída: nada reprovado passa sem ele saber ──────────────────
    //
    // Espera pelas conferências que ainda estão voltando. Sem isto, quem termina
    // o checklist três segundos depois da última foto escapa do aviso — e o
    // veredito chegaria quando a tela já tivesse fechado. A espera é curta e tem
    // fim: passou de seis segundos, o que não voltou vira "não conferido" e
    // segue para a auditoria de fundo, como já era antes desta tela existir.
    if (Object.keys(conferindoRef.current).length > 0) {
      setAguardandoConferencia(true);
      const limite = Date.now() + 6000;
      while (Object.keys(conferindoRef.current).length > 0 && Date.now() < limite) {
        await new Promise(r => setTimeout(r, 250));
      }
      setAguardandoConferencia(false);
    }

    const reprovadas = tasks.filter(t => aiFeedbackRef.current[t.id]?.resultado === 'reprovado');
    if (reprovadas.length > 0 && !cienteConfirmado) {
      // A decisão volta para o funcionário: o botão precisa destravar para ele
      // poder refazer a foto e finalizar de novo.
      setIsSubmitting(false);
      setJustificativa('');
      setGateReprovacao(reprovadas.map(t => ({
        id: t.id,
        texto: t.text,
        motivo: aiFeedbackRef.current[t.id]?.message || '',
      })));
      return;
    }

    // Confirmou mesmo com reprovação: a ciência vai carimbada em cada tarefa
    // reprovada, e é dela que o servidor tira o aviso para o responsável.
    const feedbackParaEnviar = { ...aiFeedback };
    if (cienteConfirmado) {
      for (const t of reprovadas) {
        feedbackParaEnviar[t.id] = {
          ...(feedbackParaEnviar[t.id] || {}),
          enviado_ciente: true,
          justificativa: justificativa.trim().slice(0, 200),
          cienteEm: new Date().toISOString(),
        };
      }
    }

    const payload = {
      employeeName: EMPLOYEE.name,
      store: EMPLOYEE.store,
      tasks,
      feedbackInfo: feedbackParaEnviar, 
      selfie,
      checklistId: currentChecklistId,
      vehicleId: vehicleId ? parseInt(vehicleId) : (selectedVehicleId ? parseInt(selectedVehicleId) : null),
      signature,
      startedAt
    };

    // Só falha de rede genuína cai no modo offline. Antes, qualquer exceção dentro
    // do bloco — inclusive um res.json() sobre resposta não-JSON — era interpretada
    // como "sem internet": o checklist ia para a fila local e o funcionário via
    // "salvo, será enviado depois" mesmo quando o servidor o havia recusado.
    const salvarOffline = () => {
      try {
        const fila = JSON.parse(localStorage.getItem('firecheck_offline_queue') || '[]');
        fila.push({ ...payload, offline: true, createdAt: new Date().toISOString() });
        localStorage.setItem('firecheck_offline_queue', JSON.stringify(fila));
        clearCurrentDraft();
        setSubmitted(true);
        alert('📡 Checklist salvo localmente! Você está sem internet. Os dados serão enviados automaticamente assim que você se reconectar.');
      } catch (err) {
        // localStorage cheio (fotos em base64 ocupam muito espaço).
        console.error('Falha ao salvar offline:', err);
        alert('Não foi possível enviar nem salvar o checklist neste aparelho: o armazenamento local está cheio. Libere espaço ou conecte-se à internet antes de finalizar.');
      }
    };

    try {
      let res;
      try {
        res = await fetch(`${API_URL}/api/finalize`, {
          method: 'POST',
          headers: getAuthHeaders(),
          body: JSON.stringify(payload)
        });
      } catch {
        salvarOffline();
        return;
      }

      // A partir daqui o servidor respondeu: qualquer problema é dele, não da rede.
      const corpo = await res.text().catch(() => '');
      let data = null;
      try { data = corpo ? JSON.parse(corpo) : null; } catch { data = null; }

      if (res.ok) {
        clearCurrentDraft();
        setSubmitted(true);
        // Dispara a IA em background com retry resiliente (fire and forget)
        if (data?.id) {
          const auditWithRetry = async (attempt = 1) => {
            try {
              const res2 = await fetch(`${API_URL}/api/process-audit-background`, {
                method: 'POST',
                headers: getAuthHeaders(),
                body: JSON.stringify({ submissionId: data.id })
              });
              const result = await res2.json();
              if (!result.success && attempt < 3) {
                console.log(`[Audit] Tentativa ${attempt} falhou, retentando em 5s...`);
                setTimeout(() => auditWithRetry(attempt + 1), 5000);
              }
            } catch (e) {
              console.error(`[Audit] Erro tentativa ${attempt}:`, e);
              if (attempt < 3) setTimeout(() => auditWithRetry(attempt + 1), 5000);
            }
          };
          auditWithRetry();
          // Safety net: aciona auto-processador após 30s como garantia final
          setTimeout(() => {
            fetch(`${API_URL}/api/auto-process-pending`, {
              headers: { 'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '') }
            }).catch(() => {});
          }, 30000);
        }
      } else if (data?.quota_exceeded) {
        alert(vendeNoApp
          ? '⚠️ Sua empresa atingiu o limite de checklists do plano deste mês. Fale com o seu gerente para fazer upgrade.'
          : '⚠️ Sua empresa atingiu o limite de checklists deste mês. Fale com o seu gerente.');
      } else {
        // O servidor recusou. O checklist continua aberto para nova tentativa —
        // não vai para a fila offline, senão seria reenviado e recusado sem fim.
        alert(data?.message || data?.error || `Não foi possível enviar (erro ${res.status}). O checklist continua aqui — tente novamente.`);
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  // Retoma o envio prometido pelo "Capturar e Finalizar" da selfie. Roda num
  // efeito porque só aqui a selfie recém-capturada já está no estado — dentro de
  // takeSelfie o handleFinish ainda a veria como null e reabriria a câmera.
  useEffect(() => {
    if (finalizarAposSelfie && selfie) {
      setFinalizarAposSelfie(false);
      handleFinish();
    }
  }, [finalizarAposSelfie, selfie]);

  const completedCount = tasks.filter(t => {
    if (t.type === 'itemlist') return Array.isArray(t.done) && t.done.length > 0;
    // Em pergunta Sim/Não, "Não" (false) é resposta dada. Descontá-la do
    // progresso empurrava o funcionário a trocar um "Não" honesto por "Sim"
    // só para ver a barra chegar a 100% — exatamente o dado que não pode mentir.
    if (t.type === 'boolean') return t.done === true || t.done === false;
    return t.done !== null && t.done !== false && t.done !== '';
  }).length;
  const progress = Math.round((completedCount / (tasks.length || 1)) * 100);

  // Redirecionamento automático após sucesso
  useEffect(() => {
    if (submitted && !completedTodayInfo) {
      const timer = setTimeout(() => {
        navigate('/funcionario');
      }, 5000);
      return () => clearTimeout(timer);
    }
  }, [submitted, completedTodayInfo, navigate]);

  if (submitted) return (
    <div className="page-container" style={{ maxWidth: '600px', textAlign: 'center', paddingTop: isSimulationFinished ? '30px' : '80px' }}>
      {isSimulationFinished ? (
        <div className="card animate-scale" style={{ padding: '36px 24px', borderRadius: '20px', borderTop: '6px solid #f59e0b', backgroundColor: '#ffffff', boxShadow: '0 8px 30px rgba(0,0,0,0.06)' }}>
          <div style={{ width: '72px', height: '72px', borderRadius: '50%', backgroundColor: 'rgba(245, 158, 11, 0.15)', color: '#d97706', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 20px' }}>
            <span style={{ fontSize: '2.4rem' }}>🧪</span>
          </div>
          <h1 style={{ fontSize: '1.6rem', marginBottom: '8px', color: '#92400e' }}>
            Simulação de Teste Concluída!
          </h1>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.95rem', marginBottom: '24px' }}>
            Você testou e validou o fluxo do checklist <strong>"{title}"</strong> com sucesso!
          </p>

          <div style={{ backgroundColor: '#fef3c7', border: '1px solid #fcd34d', borderRadius: '12px', padding: '16px', marginBottom: '24px', textAlign: 'left' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#92400e', fontWeight: 'bold', marginBottom: '6px', fontSize: '0.9rem' }}>
              <span>ℹ️</span> <span>Aviso de Simulação (Não entra no sistema)</span>
            </div>
            <p style={{ margin: 0, fontSize: '0.82rem', color: '#78350f', lineHeight: '1.4' }}>
              Esta foi uma simulação para você conferir a ordem das tarefas, perguntas e regras. <strong>Ela NÃO foi gravada no banco de dados e NÃO consumiu cotas.</strong> Para uma auditoria oficial válida no dia a dia, cada colaborador deve fazer login com seu próprio usuário e senha.
            </p>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <button className="btn" style={{ width: '100%', padding: '14px', backgroundColor: '#f59e0b', border: 'none', color: 'white', fontWeight: 'bold', fontSize: '0.95rem' }} onClick={() => navigate('/funcionario')}>
              🧪 Testar Outro Checklist (Simulação)
            </button>
            <button className="btn-secondary" style={{ width: '100%', padding: '14px', fontWeight: 'bold', fontSize: '0.95rem' }} onClick={handleReturnToAdmin}>
              🛡️ Voltar ao Painel do Administrador
            </button>
          </div>
        </div>
      ) : (
        <>
          <Trophy size={80} color="var(--primary)" style={{ marginBottom: '24px' }} />
          <h1 style={{ fontSize: '2rem', marginBottom: '12px' }}>
            {completedTodayInfo ? 'Checklist Concluído!' : 'Checklist Enviado!'}
          </h1>
          <p style={{ color: 'var(--text-muted)', marginBottom: '32px' }}>
            {completedTodayInfo 
              ? `Este checklist já foi realizado hoje por ${completedTodayInfo}.` 
              : `Parabéns, ${EMPLOYEE.name}! O seu checklist foi registrado com sucesso.`
            }
          </p>
          {selfie && <img src={selfie} alt="Selfie de Conclusão" style={{ border: '4px solid var(--primary)', borderRadius: '12px', maxWidth: '300px', marginBottom: '24px', boxShadow: '0 8px 32px rgb(var(--primary-rgb) / 0.2)' }} />}
          
          <div style={{ marginBottom: '24px' }}>
            <button 
              className="btn-secondary" 
              style={{ width: '100%', marginBottom: '12px', padding: '12px' }}
              onClick={() => setShowSummary(!showSummary)}
            >
              {showSummary ? 'Ocultar Detalhes' : 'Ver Detalhes do Envio'}
            </button>

            {showSummary && (
              <div className="animate-fade" style={{ textAlign: 'left', backgroundColor: 'var(--bg-inset)', borderRadius: '12px', padding: '16px', border: '1px solid var(--border-color)', maxHeight: '400px', overflowY: 'auto' }}>
                {tasks.map((task, idx) => (
                  <div key={idx} style={{ marginBottom: '16px', paddingBottom: '16px', borderBottom: '1px solid var(--border-color)' }}>
                    <p style={{ fontSize: '0.9rem', marginBottom: '8px', fontWeight: 'bold' }}>{idx + 1}. {task.text}</p>
                    <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
                      <span style={{ fontSize: '0.8rem', backgroundColor: task.done === true ? 'var(--success)' : 'var(--error)', color: 'var(--text-main)', padding: '2px 8px', borderRadius: '4px' }}>
                        {task.done === true ? 'Sim' : task.done === false ? 'Não' : task.done || 'Não respondido'}
                      </span>
                      {aiFeedback[task.id] && (
                        <span style={{ fontSize: '0.75rem', color: aiFeedback[task.id].status === 'success' ? 'var(--success)' : aiFeedback[task.id].status === 'warning' ? 'var(--warning)' : 'var(--text-muted)' }}>
                          {aiFeedback[task.id].status === 'success' ? '✓ Auditado' : aiFeedback[task.id].status === 'warning' ? '⚠ Atenção' : '· Não conferido'}
                        </span>
                      )}
                    </div>
                    {task.photo && <img src={task.photo} alt="Evidência" style={{ width: '100px', height: '100px', objectFit: 'cover', borderRadius: '6px', marginTop: '8px', border: '1px solid var(--border-color)' }} />}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div style={{ padding: '16px', backgroundColor: 'var(--bg-inset)', borderRadius: '12px' }}>
            <p style={{ color: 'var(--success)', fontWeight: 'bold' }}>✅ Tarefas encerradas para este turno.</p>
            {!completedTodayInfo && <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '8px' }}>Retornando em 5 segundos...</p>}
          </div>
          <button className="btn" style={{ marginTop: '24px', width: '100%', padding: '16px' }} onClick={() => navigate('/funcionario')}>
             Voltar para a Lista
          </button>
        </>
      )}
    </div>
  );

  return (
    <div className="page-container" style={{ maxWidth: '600px' }}>
      {isPreview && (
        <div style={{
          backgroundColor: 'var(--ink)',
          color: 'white',
          padding: '12px 18px',
          borderRadius: '12px',
          marginBottom: '20px',
          display: 'flex',
          alignItems: 'center',
          justify: 'space-between',
          fontWeight: 'bold',
          fontSize: '0.88rem',
          boxShadow: '0 4px 14px rgb(var(--info-rgb) / 0.25)',
          flexWrap: 'wrap',
          gap: '10px'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{ fontSize: '1.2rem' }}>👁️</span>
            <span>Modo Preview — Visualizando como o funcionário vê este checklist</span>
          </div>
          <button
            onClick={() => navigate('/admin')}
            style={{
              backgroundColor: '#ffffff',
              color: 'var(--ink)',
              border: 'none',
              padding: '8px 16px',
              borderRadius: '8px',
              fontWeight: 'bold',
              fontSize: '0.82rem',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              boxShadow: '0 2px 6px rgba(0,0,0,0.1)'
            }}
          >
            <ArrowLeft size={16} color="var(--ink)" /> Voltar ao Painel
          </button>
        </div>
      )}

      {isImpersonating && (
        <div style={{
          backgroundColor: '#fef3c7',
          border: '2px solid #f59e0b',
          color: '#78350f',
          padding: '14px 18px',
          borderRadius: '14px',
          marginBottom: '20px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          fontWeight: 'bold',
          fontSize: '0.88rem',
          boxShadow: '0 4px 14px rgba(245, 158, 11, 0.15)',
          flexWrap: 'wrap',
          gap: '10px'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: 1, minWidth: '240px' }}>
            <span style={{ fontSize: '1.4rem' }}>🧪</span>
            <div>
              <span style={{ display: 'block', fontSize: '0.95rem', fontWeight: '800', color: '#92400e' }}>Modo Simulação & Testes</span>
              <span style={{ fontWeight: 'normal', fontSize: '0.8rem', color: '#78350f' }}>
                Preencha e teste as respostas e fotos livremente. Nenhuma auditoria oficial será gravada.
              </span>
            </div>
          </div>
          <button
            onClick={handleReturnToAdmin}
            style={{
              backgroundColor: '#b45309',
              color: '#ffffff',
              border: 'none',
              padding: '8px 14px',
              borderRadius: '8px',
              fontWeight: 'bold',
              fontSize: '0.8rem',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              boxShadow: '0 2px 6px rgba(0,0,0,0.1)'
            }}
          >
            <ShieldAlert size={16} color="#ffffff" /> Voltar ao Painel
          </button>
        </div>
      )}

      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '24px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
           <div style={{ backgroundColor: 'var(--primary)', padding: '6px', borderRadius: '6px' }}>
              <Flame size={18} color="white" />
           </div>
           <h2 style={{ fontSize: '1.2rem', margin: 0 }}>FireCheck</h2>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        {/* "Tutorial": como preencher um checklist (src/tutoriais/telas.js). */}
        <BotaoTutorial tela={vehicleId ? '/execucao/veiculo' : '/execucao'} encolhe />
        <button onClick={() => navigate('/funcionario')} style={{ background: 'none', border: 'none', color: 'var(--primary)', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.9rem', fontWeight: 'bold' }}>
           <ArrowLeft size={16} /> Voltar
        </button>
        </div>
      </header>

      <header style={{ textAlign: 'center', marginBottom: '24px' }}>
        <h1 className="page-title" style={{ marginBottom: '4px', fontSize: '1.5rem' }}>{title}</h1>
        <p style={{ color: 'var(--text-muted)', marginBottom: '16px' }}>Responsável: {EMPLOYEE.name}</p>
        
        {category === 'veiculo' && !completedTodayInfo && !vehicleId && (
          <div className="card" style={{ padding: '16px', marginBottom: '20px', border: '1px solid var(--primary)' }}>
            <label className="input-label" style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--primary)', fontWeight: 'bold' }}>
              🚗 Veículo Inspecionado
            </label>
            <select 
              className="input-field" 
              value={selectedVehicleId} 
              onChange={e => setSelectedVehicleId(e.target.value)}
              disabled={isReadOnly}
              style={{ marginTop: '8px' }}
            >
              <option value="">-- Selecione o Veículo (Placa) --</option>
              {vehicles.map(v => (
                <option key={v.id} value={v.id}>{v.model} ({v.plate})</option>
              ))}
            </select>
          </div>
        )}

        <div style={{ backgroundColor: '#1A1C23', borderRadius: '100px', height: '8px', overflow: 'hidden' }}>
          <div style={{ width: `${progress}%`, height: '100%', backgroundColor: progress === 100 ? 'var(--success)' : 'var(--primary)', transition: 'width 0.4s ease' }} />
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '6px' }}>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: 0 }}>{completedCount}/{tasks.length} tarefas concluídas ({progress}%)</p>
          {draftSavedStatus && (
            <span className="animate-fade" style={{ fontSize: '0.75rem', color: '#10b981', fontWeight: 'bold', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              💾 Rascunho salvo
            </span>
          )}
        </div>
      </header>

      {!loading && !isReadOnly && tasks.length === 0 && (
        <div className="card" style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)', marginBottom: '16px' }}>
          Nenhuma tarefa deste checklist está liberada para você agora. Volte para a lista ou peça ao gestor para revisar as atribuições.
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {tasks.map((task, index) => {
          // "Não" numa pergunta Sim/Não é resposta dada: o card ganha o visto
          // verde igual, senão parece tarefa esquecida (mesma regra do progresso).
          const isDone = task.type === 'boolean'
            ? (task.done === true || task.done === false)
            : (task.done !== null && task.done !== false && task.done !== '');
          const prevTask = index > 0 ? tasks[index - 1] : null;
          const showSectionHeader = task.section && (!prevTask || prevTask.section !== task.section);
          
          return (
            <div key={task.id} id={`tarefa-${task.id}`}>
              {showSectionHeader && (
                <div style={{ margin: '24px 0 12px 0', padding: '10px 14px', backgroundColor: 'rgb(var(--info-rgb) / 0.08)', borderLeft: '3px solid var(--primary)', borderRadius: '0 8px 8px 0', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '1rem' }}>📁</span>
                  <h4 style={{ margin: 0, fontSize: '0.9rem', color: 'var(--text-main)', textTransform: 'uppercase', letterSpacing: '0.5px', fontWeight: 'bold' }}>
                    Seção: {task.section}
                  </h4>
                </div>
              )}
              <div className="card" style={{ padding: '20px', borderLeft: isDone ? '4px solid var(--success)' : '4px solid var(--border-color)', marginBottom: '16px' }}>
                <h3 style={{ fontSize: '1rem', marginBottom: '16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span>{index + 1}. {task.text}</span>
                  {isDone && <CheckCircle size={20} color="var(--success)" />}
                </h3>

              {task.type === 'boolean' && (
                <div style={{ display: 'flex', gap: '8px', marginBottom: '8px' }}>
                  <button className="btn" style={{ flex: 1, backgroundColor: task.done === true ? 'var(--success)' : 'transparent', border: '1px solid var(--success)', color: task.done === true ? 'white' : 'var(--success)', boxShadow: 'none' }} onClick={() => handleBoolean(task.id, true)} disabled={isReadOnly}>Sim</button>
                  <button className="btn" style={{ flex: 1, backgroundColor: task.done === false ? 'var(--error)' : 'transparent', border: '1px solid var(--error)', color: task.done === false ? 'white' : 'var(--error)', boxShadow: 'none' }} onClick={() => handleBoolean(task.id, false)} disabled={isReadOnly}>Não</button>
                </div>
              )}

              {(task.type === 'check' || task.type === 'toggle') && (
                <button
                  className="btn animate-scale"
                  style={{
                    width: '100%',
                    backgroundColor: task.done === true ? 'var(--success)' : 'transparent',
                    border: '1px solid var(--border-color)',
                    color: task.done === true ? 'white' : 'var(--text-muted)',
                    boxShadow: 'none',
                    padding: '12px',
                    borderRadius: '8px',
                    fontWeight: 'bold',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '8px'
                  }}
                  onClick={() => handleToggle(task.id)}
                  disabled={isReadOnly}
                >
                  <CheckCircle size={18} /> {task.done === true ? 'Feito' : 'Marcar como Feito'}
                </button>
              )}

              {task.type === 'rating' && (
                <div style={{ display: 'flex', gap: '8px', marginBottom: '8px', justifyContent: 'center', backgroundColor: 'var(--bg-card)', padding: '12px', borderRadius: '8px', border: '1px solid var(--border-color)' }}>
                  {[1, 2, 3, 4, 5].map(stars => (
                    <button
                      key={stars}
                      type="button"
                      style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '4px' }}
                      onClick={() => handleRating(task.id, stars)}
                      disabled={isReadOnly}
                    >
                      <Star
                        size={32}
                        fill={stars <= (task.done || 0) ? 'var(--primary)' : 'none'}
                        color={stars <= (task.done || 0) ? 'var(--primary)' : 'var(--text-muted)'}
                      />
                    </button>
                  ))}
                </div>
              )}

              {(task.type === 'stock' || task.type === 'numeric' || temLimite(task.minStock) || temLimite(task.minQuantity) || temLimite(task.maxQuantity)) && (
                <div style={{ marginBottom: '12px' }}>
                  {/* Banner de Limites Mínimo/Máximo TRAVADOS */}
                  {(temLimite(task.minStock) || temLimite(task.minQuantity) || temLimite(task.maxQuantity)) && (
                    <div style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      backgroundColor: 'rgba(15, 23, 42, 0.05)',
                      border: '1px solid var(--border-color)',
                      padding: '10px 14px',
                      borderRadius: '8px',
                      marginBottom: '10px',
                      flexWrap: 'wrap',
                      gap: '8px'
                    }}>
                      <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span style={{ fontSize: '1rem' }}>🔒</span> Limites Configurados:
                      </span>
                      <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                        {(task.minStock !== undefined && task.minStock !== '' || task.minQuantity !== undefined && task.minQuantity !== '') && (
                          <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--primary)', backgroundColor: 'var(--bg-card)', padding: '2px 8px', borderRadius: '6px', border: '1px solid var(--border-color)' }}>
                            Min: {task.minStock !== undefined && task.minStock !== '' ? task.minStock : task.minQuantity} {task.unit || 'un'}
                          </span>
                        )}
                        {task.maxQuantity !== undefined && task.maxQuantity !== '' && (
                          <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#7c3aed', backgroundColor: 'var(--bg-card)', padding: '2px 8px', borderRadius: '6px', border: '1px solid var(--border-color)' }}>
                            Max: {task.maxQuantity} {task.unit || 'un'}
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Input do valor/quantidade */}
                  <label className="input-label" style={{ display: 'block', marginBottom: '6px', fontSize: '0.85rem', fontWeight: '600' }}>
                    {task.type === 'stock' ? 'Informe a Quantidade Apurada:' : 'Informe o Valor Numérico:'}
                  </label>
                  <input
                    type="number"
                    step="any"
                    className="input-field"
                    style={{ width: '100%', padding: '12px', borderRadius: '8px', fontSize: '1rem', fontWeight: 'bold' }}
                    value={task.done !== null && task.done !== undefined ? task.done : ''}
                    onChange={e => handleNumeric(task.id, e.target.value === '' ? '' : parseFloat(e.target.value))}
                    placeholder={`Digite a quantidade em ${task.unit || 'un'}...`}
                    disabled={isReadOnly}
                  />

                  {/* Feedback dinâmico de Validação */}
                  {task.done !== '' && task.done !== null && task.done !== undefined && (() => {
                    const current = parseFloat(task.done);
                    const hasMin = (task.minStock !== undefined && task.minStock !== '') || (task.minQuantity !== undefined && task.minQuantity !== '');
                    const minVal = parseFloat(task.minStock !== undefined && task.minStock !== '' ? task.minStock : (task.minQuantity || 0));
                    const hasMax = task.maxQuantity !== undefined && task.maxQuantity !== '';
                    const maxVal = parseFloat(task.maxQuantity || 0);

                    if (hasMin && current < minVal) {
                      const diff = (minVal - current).toFixed(1);
                      return (
                        <div style={{ marginTop: '8px', padding: '10px 14px', borderRadius: '8px', backgroundColor: 'rgba(239, 68, 68, 0.1)', border: '1px solid #ef4444', color: '#ef4444', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 'bold' }}>
                          <AlertCircle size={16} />
                          <span>⚠️ Abaixo do Mínimo! Faltam <strong>{diff} {task.unit || 'un'}</strong> para o estoque/quantidade ideal.</span>
                        </div>
                      );
                    } else if (hasMax && current > maxVal) {
                      const excess = (current - maxVal).toFixed(1);
                      return (
                        <div style={{ marginTop: '8px', padding: '10px 14px', borderRadius: '8px', backgroundColor: 'rgba(245, 158, 11, 0.1)', border: '1px solid #f59e0b', color: '#b45309', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 'bold' }}>
                          <AlertCircle size={16} />
                          <span>⚠️ Acima do Máximo! Excesso de <strong>{excess} {task.unit || 'un'}</strong> em relação ao limite.</span>
                        </div>
                      );
                    } else if (hasMin || hasMax) {
                      return (
                        <div style={{ marginTop: '8px', padding: '8px 12px', borderRadius: '8px', backgroundColor: 'rgba(34, 197, 94, 0.1)', border: '1px solid #22c55e', color: '#22c55e', fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <CheckCircle size={14} />
                          <span>Quantidade em conformidade (OK).</span>
                        </div>
                      );
                    }
                    return null;
                  })()}
                </div>
              )}

              {task.type === 'multiple' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '8px' }}>
                  {(task.options || []).map((opt, idx) => {
                    const isSelected = task.done === opt;
                    return (
                      <button
                        key={idx}
                        className="btn-secondary"
                        style={{
                          width: '100%',
                          textAlign: 'left',
                          padding: '12px 16px',
                          borderRadius: '8px',
                          border: isSelected ? '2px solid var(--primary)' : '1px solid var(--border-color)',
                          backgroundColor: isSelected ? 'rgb(var(--primary-rgb) / 0.1)' : 'transparent',
                          color: isSelected ? 'var(--primary)' : 'var(--text-main)',
                          fontWeight: isSelected ? 'bold' : 'normal',
                          boxShadow: 'none'
                        }}
                        onClick={() => handleMultiple(task.id, opt)}
                        disabled={isReadOnly}
                      >
                        {opt}
                      </button>
                    );
                  })}
                </div>
              )}

              {task.type === 'text' && (
                <div style={{ marginBottom: '8px' }}>
                  <textarea
                    className="input-field"
                    style={{ width: '100%', minHeight: '80px', padding: '12px', borderRadius: '8px', resize: 'vertical' }}
                    value={task.done !== null && task.done !== undefined ? task.done : ''}
                    onChange={e => handleText(task.id, e.target.value)}
                    placeholder="Escreva sua resposta..."
                    disabled={isReadOnly}
                  />
                </div>
              )}

              {task.type === 'itemlist' && (
                <div style={{ marginBottom: '8px' }}>
                  <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: '10px' }}>
                    Marque cada item que foi conferido:
                  </p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    {(task.options || []).map((item, idx) => {
                      const checkedItems = Array.isArray(task.done) ? task.done : [];
                      const isChecked = checkedItems.includes(idx);
                      return (
                        <label
                          key={idx}
                          onClick={() => !isReadOnly && handleItemList(task.id, idx, !isChecked)}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '12px',
                            padding: '12px 14px',
                            borderRadius: '8px',
                            border: isChecked ? '1.5px solid var(--success)' : '1px solid var(--border-color)',
                            backgroundColor: isChecked ? 'rgba(16, 185, 129, 0.08)' : 'var(--bg-color)',
                            cursor: 'pointer',
                            transition: 'all 0.15s ease',
                            userSelect: 'none',
                          }}
                        >
                          <div style={{
                            width: '22px',
                            height: '22px',
                            borderRadius: '6px',
                            border: isChecked ? '2px solid var(--success)' : '2px solid var(--border-color)',
                            backgroundColor: isChecked ? 'var(--success)' : 'transparent',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                            transition: 'all 0.15s ease',
                          }}>
                            {isChecked && (
                              <svg width="13" height="10" viewBox="0 0 13 10" fill="none">
                                <path d="M1 4.5L4.5 8.5L12 1" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
                              </svg>
                            )}
                          </div>
                          <span style={{
                            fontSize: '0.95rem',
                            color: isChecked ? 'var(--text-main)' : 'var(--text-muted)',
                            fontWeight: isChecked ? '600' : 'normal',
                            textDecoration: isChecked ? 'none' : 'none',
                            flex: 1,
                          }}>
                            {item}
                          </span>
                          {isChecked && (
                            <CheckCircle size={16} color="var(--success)" style={{ flexShrink: 0 }} />
                          )}
                        </label>
                      );
                    })}
                  </div>
                  {(task.options || []).length > 0 && (
                    <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '10px', textAlign: 'right' }}>
                      {Array.isArray(task.done) ? task.done.length : 0}/{task.options.length} itens conferidos
                    </p>
                  )}
                </div>
              )}

              {task.requirePhoto && (
                <div style={{ marginTop: '16px', paddingTop: '16px', borderTop: '1px solid var(--border-color)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--primary)', fontSize: '0.9rem', fontWeight: 'bold' }}>
                      <AlertTriangle size={16} /> {(task.type === 'stock' || task.type === 'numeric') && task.done !== '' && task.done !== null && task.done !== undefined && Number(task.done) === 0
                        ? 'Contagem 0: a foto não é obrigatória'
                        : `Obrigatório: Foto ao vivo (${Array.isArray(task.photos) ? task.photos.length : (task.photo ? 1 : 0)}/${task.maxPhotos || 1})`}
                    </div>
                  </div>

                  {/* Grid de Fotos Existentes */}
                  {((task.photos && task.photos.length > 0) || task.photo) && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: '12px', marginBottom: '16px' }}>
                      {(task.photos || (task.photo ? [task.photo] : [])).map((pic, pIdx) => (
                        <div key={pIdx} style={{ position: 'relative', aspectRatio: '1/1', borderRadius: '8px', overflow: 'hidden', border: '1px solid var(--border-color)' }}>
                          <img src={pic} alt={`Foto ${pIdx + 1}`} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                          {!completedTodayInfo && (
                            <button
                              style={{ position: 'absolute', top: 5, right: 5, padding: '4px', borderRadius: '50%', backgroundColor: 'rgba(0,0,0,0.7)', border: 'none', color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                              onClick={() => {
                                setTasks(prev => prev.map(t => {
                                  if (t.id === task.id) {
                                    const nextPhotos = (t.photos || []).filter((_, i) => i !== pIdx);
                                    return { ...t, photos: nextPhotos, photo: nextPhotos[nextPhotos.length - 1] || null };
                                  }
                                  return t;
                                }));
                                esquecerVeredito(task.id);
                              }}
                              disabled={isReadOnly}
                            >
                              <X size={12} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {/* ── Veredito da conferência automática ──────────────────
                      Fica colado nas fotos, e não num resumo no fim, porque o
                      objetivo é que ele refaça a foto agora — com o problema à
                      vista e a câmera a um toque. */}
                  {conferindo[task.id] && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 12px', marginBottom: '12px', borderRadius: '8px', backgroundColor: 'var(--bg-inset)', border: '1px solid var(--border-color)', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                      <span className="animate-pulse">🤖</span> Conferindo a foto...
                    </div>
                  )}
                  {!conferindo[task.id] && aiFeedback[task.id] && (
                    <div style={{
                      padding: '12px', marginBottom: '12px', borderRadius: '8px', fontSize: '0.85rem',
                      backgroundColor: aiFeedback[task.id].resultado === 'reprovado' ? 'rgba(239, 68, 68, 0.08)'
                        : aiFeedback[task.id].resultado === 'aprovado' ? 'rgba(34, 197, 94, 0.08)' : 'var(--bg-color)',
                      border: `1px solid ${aiFeedback[task.id].resultado === 'reprovado' ? 'rgba(239, 68, 68, 0.35)'
                        : aiFeedback[task.id].resultado === 'aprovado' ? 'rgba(34, 197, 94, 0.35)' : 'var(--border-color)'}`,
                    }}>
                      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
                        <span style={{ fontSize: '1rem', lineHeight: 1.2 }}>
                          {aiFeedback[task.id].resultado === 'reprovado' ? '⚠️' : aiFeedback[task.id].resultado === 'aprovado' ? '✅' : 'ℹ️'}
                        </span>
                        <div style={{ flex: 1 }}>
                          <strong style={{ display: 'block', marginBottom: '2px', color: aiFeedback[task.id].resultado === 'reprovado' ? '#b91c1c' : 'var(--text-main)' }}>
                            {aiFeedback[task.id].resultado === 'reprovado' ? 'A foto não passou na conferência'
                              : aiFeedback[task.id].resultado === 'aprovado' ? 'Foto conferida' : 'Não deu para conferir'}
                          </strong>
                          <span style={{ color: 'var(--text-muted)' }}>{aiFeedback[task.id].message}</span>
                          {aiFeedback[task.id].resultado === 'reprovado' && (
                            <div style={{ marginTop: '10px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                              <button
                                className="btn"
                                style={{ padding: '8px 14px', fontSize: '0.82rem' }}
                                onClick={() => {
                                  // Tira a última foto e devolve a câmera: refazer
                                  // tem que ser mais fácil do que insistir.
                                  setTasks(prev => prev.map(t => {
                                    if (t.id !== task.id) return t;
                                    const restantes = (t.photos || []).slice(0, -1);
                                    return { ...t, photos: restantes, photo: restantes[restantes.length - 1] || null };
                                  }));
                                  esquecerVeredito(task.id);
                                  startCamera(task.id);
                                }}
                                disabled={isReadOnly}
                              >
                                <Camera size={15} /> Refazer a foto
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Câmera Ativa */}
                  {activeCameraTaskId === task.id ? (
                    <div style={{ width: '100%', backgroundColor: '#000', borderRadius: '8px', overflow: 'hidden', position: 'relative' }}>
                      <video ref={videoRef} style={{ width: '100%', maxHeight: '400px', objectFit: 'cover' }} autoPlay playsInline></video>
                      <canvas ref={canvasRef} style={{ display: 'none' }}></canvas>
                      <div style={{ display: 'flex', gap: '8px', padding: '16px', position: 'absolute', bottom: 0, left: 0, right: 0, background: 'linear-gradient(transparent, rgba(0,0,0,0.8))' }}>
                        <button className="btn" style={{ flex: 2, backgroundColor: '#ffffff', color: '#18181B', fontWeight: 'bold', boxShadow: '0 2px 10px rgba(0,0,0,0.3)' }} onClick={() => takePhoto(task.id, task.text)}>
                          <Camera size={20} /> Capturar Foto {(task.photos || []).length + 1}
                        </button>
                        <button className="btn-secondary" style={{ flex: 1, backgroundColor: 'var(--bg-card)', border: 'none', color: 'var(--text-main)' }} onClick={stopCamera}>
                          Cancelar
                        </button>
                      </div>
                    </div>
                  ) : (
                    // Botão para Tirar Foto (só se não atingiu o limite de maxPhotos)
                    (!task.photos || task.photos.length < (task.maxPhotos || 1)) && !completedTodayInfo && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', width: '100%' }}>
                        <input 
                          type="file" 
                          id={`file-input-${task.id}`} 
                          accept="image/*" 
                          capture="environment" 
                          onChange={(e) => handleFileUpload(task.id, e)} 
                          style={{ display: 'none' }} 
                          disabled={isReadOnly}
                        />
                        
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', width: '100%' }}>
                          <button 
                            className="btn btn-pulse animate-fade" 
                            style={{ flex: 'none', backgroundColor: 'rgb(var(--primary-rgb) / 0.1)', border: '1px solid var(--primary)', color: 'var(--primary)', padding: '14px', fontSize: '0.95rem', display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '8px', borderRadius: '12px', transition: 'all 0.2s ease', fontWeight: '600' }} 
                            onClick={() => startCamera(task.id)}
                            disabled={isReadOnly}
                          >
                            <Camera size={20} /> Tirar foto
                          </button>

                          <button 
                            className="btn-secondary" 
                            style={{ flex: 'none', padding: '8px', fontSize: '0.8rem', display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '6px', borderRadius: '10px', border: 'none', color: 'var(--text-muted)', textDecoration: 'underline' }} 
                            onClick={() => document.getElementById(`file-input-${task.id}`)?.click()}
                            disabled={isReadOnly}
                          >
                            <Camera size={16} /> Se não abrir, use a câmera do celular
                          </button>
                        </div>
                        <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', textAlign: 'center' }}>
                          Foto {(task.photos || []).length + 1} de {task.maxPhotos || 1}
                        </span>
                      </div>
                    )
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })}
      </div>

      {showSelfieModal && (
        <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.9)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '20px' }}>
          <div className="card" style={{ width: '100%', maxWidth: '500px', padding: '0', overflow: 'hidden' }}>
            <div style={{ padding: '20px', borderBottom: '1px solid var(--border-color)' }}>
              <h3 style={{ margin: 0, display: 'flex', gap: '8px', alignItems: 'center' }}>
                <Camera size={20} color="var(--primary)" /> Selfie de Conclusão
              </h3>
              <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', marginTop: '4px' }}>Sorria! Precisamos de uma foto sua para finalizar.</p>
            </div>
            
            <input 
              type="file" 
              id="selfie-file-input" 
              accept="image/*" 
              capture="user" 
              onChange={handleSelfieFileUpload} 
              style={{ display: 'none' }} 
            />

            <div style={{ width: '100%', backgroundColor: '#000', position: 'relative', aspectRatio: '3/4' }}>
              <video ref={videoRef} style={{ width: '100%', height: '100%', objectFit: 'cover', transform: 'scaleX(-1)' }} autoPlay playsInline></video>
              <canvas ref={canvasRef} style={{ display: 'none' }}></canvas>
            </div>

            <div style={{ padding: '20px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button className="btn-secondary" style={{ flex: 1 }} onClick={() => { stopCamera(); setShowSelfieModal(false); }}>Cancelar</button>
              <button className="btn-secondary" style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4px' }} onClick={() => document.getElementById('selfie-file-input')?.click()}>
                <Camera size={16} /> Câmera Nativa
              </button>
              <button className="btn" style={{ flex: 2 }} onClick={takeSelfie}>Capturar e Finalizar</button>
            </div>
          </div>
        </div>
      )}

      {requireSignature && !completedTodayInfo && (
        <div className="card" style={{ padding: '20px', marginTop: '24px', border: '1px solid var(--border-color)' }}>
          <h3 style={{ fontSize: '1rem', marginBottom: '12px', display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--primary)' }}>
            🖋️ Assinatura Digital Obrigatória
          </h3>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: '12px' }}>
            Assine no quadro abaixo usando o seu dedo ou caneta:
          </p>
          <div style={{ position: 'relative', border: '1px solid var(--border-color)', borderRadius: '8px', overflow: 'hidden', backgroundColor: '#FFFFFF', height: '150px' }}>
            <canvas
              ref={sigCanvasRef}
              width="500"
              height="150"
              style={{ width: '100%', height: '100%', cursor: 'crosshair', touchAction: 'none' }}
              onMouseDown={!isReadOnly ? startDrawing : undefined}
              onMouseMove={!isReadOnly ? draw : undefined}
              onMouseUp={!isReadOnly ? stopDrawing : undefined}
              onMouseLeave={!isReadOnly ? stopDrawing : undefined}
              onTouchStart={!isReadOnly ? startDrawing : undefined}
              onTouchMove={!isReadOnly ? draw : undefined}
              onTouchEnd={!isReadOnly ? stopDrawing : undefined}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '12px' }}>
            <button className="btn-secondary" style={{ padding: '6px 12px', fontSize: '0.85rem' }} onClick={clearSignature} disabled={isReadOnly}>
              Limpar
            </button>
            <button className="btn" style={{ padding: '6px 12px', fontSize: '0.85rem', backgroundColor: signature ? 'var(--success)' : 'var(--primary)', color: 'white', border: 'none' }} onClick={saveSignature} disabled={isReadOnly}>
              {signature ? '✓ Assinatura Confirmada' : 'Confirmar Assinatura'}
            </button>
          </div>
        </div>
      )}

      <button 
        className="btn" 
        style={{ 
          width: '100%', 
          marginTop: '32px', 
          padding: '16px',
          backgroundColor: isImpersonating ? '#f59e0b' : 'var(--primary)',
          fontSize: '1rem',
          fontWeight: 'bold',
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          gap: '8px'
        }} 
        onClick={handleFinish}
        disabled={isReadOnly || isSubmitting || (!loading && tasks.length === 0)}
      >
        {isReadOnly ? '🔒 Somente visualização' : aguardandoConferencia ? 'Conferindo as fotos…' : isSubmitting ? 'Enviando…' : (
          isImpersonating ? (
            requireSelfie && !selfie ? <><Camera size={20} /> Tirar Selfie e Validar Simulação</> : <>🧪 Finalizar e Validar Simulação</>
          ) : (
            requireSelfie && !selfie ? <><Camera size={20} /> Tirar Selfie e Finalizar</> : <><CheckCircle size={20} /> Finalizar e Enviar</>
          )
        )}
      </button>

      {/* ── Pergunta final: enviar mesmo com a foto reprovada? ────────────────
          Aparece só quando há reprovação, e o caminho de menor esforço é voltar
          e refazer. Enviar assim mesmo continua possível — uma falha da IA nunca
          pode impedir alguém de fechar o turno —, mas é uma escolha consciente,
          e quem manda na loja fica sabendo que ela foi feita. */}
      {gateReprovacao && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 10000, backgroundColor: 'rgba(0,0,0,0.6)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px',
          overflowY: 'auto',
        }}>
          <div className="card animate-scale" style={{ width: '100%', maxWidth: '460px', padding: '24px', borderRadius: '16px', borderTop: '6px solid var(--error, #ef4444)', maxHeight: '90vh', overflowY: 'auto' }}>
            <h2 style={{ fontSize: '1.2rem', margin: '0 0 6px 0', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <ShieldAlert size={22} color="#ef4444" />
              {gateReprovacao.length === 1 ? 'Uma foto não passou' : `${gateReprovacao.length} fotos não passaram`}
            </h2>
            <p style={{ color: 'var(--text-muted)', fontSize: '0.88rem', margin: '0 0 16px 0' }}>
              Dá para voltar e refazer agora. Se enviar assim mesmo, seu gestor será avisado de que você viu o aviso e enviou.
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '18px' }}>
              {gateReprovacao.map(item => (
                <div key={item.id} style={{ padding: '12px', borderRadius: '10px', backgroundColor: 'rgba(239, 68, 68, 0.07)', border: '1px solid rgba(239, 68, 68, 0.25)' }}>
                  <strong style={{ display: 'block', fontSize: '0.88rem', marginBottom: '4px' }}>{item.texto}</strong>
                  <span style={{ fontSize: '0.83rem', color: 'var(--text-muted)' }}>{item.motivo}</span>
                </div>
              ))}
            </div>

            <label className="input-label" style={{ fontSize: '0.82rem' }}>
              Quer explicar por quê? (opcional — vai junto para o gestor)
            </label>
            <textarea
              className="input-field"
              rows={2}
              maxLength={200}
              value={justificativa}
              onChange={e => setJustificativa(e.target.value)}
              placeholder="Ex.: a lâmpada queimou e escureceu a foto"
              style={{ resize: 'vertical', marginBottom: '18px' }}
            />

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <button
                className="btn"
                style={{ width: '100%', padding: '14px', fontWeight: 'bold' }}
                onClick={() => {
                  const primeira = gateReprovacao[0];
                  setGateReprovacao(null);
                  const alvo = document.getElementById(`tarefa-${primeira.id}`);
                  if (alvo) alvo.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }}
              >
                <Camera size={18} /> Voltar e refazer
              </button>
              <button
                className="btn-secondary"
                style={{ width: '100%', padding: '13px', fontSize: '0.9rem' }}
                onClick={() => {
                  setGateReprovacao(null);
                  handleFinish({ cienteConfirmado: true });
                }}
                disabled={isSubmitting}
              >
                Enviar mesmo assim e avisar o gestor
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}
