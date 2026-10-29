// Baixa um arquivo do ponto (comprovante, espelho, AFD, AEJ). Essas rotas
// exigem o token no cabeçalho, então um <a href> direto não serve: busca com
// Authorization, vira blob e baixa com o nome que o servidor manda no
// Content-Disposition (ou o nome padrão, se o cabeçalho não vier).
import API_URL from '../api';
import { Capacitor } from '@capacitor/core';

const noAppInstalado = () => { try { return Capacitor.isNativePlatform(); } catch { return false; } };

export async function baixarArquivoDoPonto(caminho, nomePadrao) {
  // No app instalado o WebView não trata download de blob: o servidor dá um
  // link assinado (5 min, só este arquivo) e o app abre no navegador do
  // aparelho, que mostra ou salva o PDF. Sem plugin nativo novo.
  if (noAppInstalado()) {
    const comConsulta = caminho.includes('?') ? caminho : `${caminho}?v=1`;
    const r = await fetch(`${API_URL}/api/ponto/link-de-download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '') },
      body: JSON.stringify({ caminho: comConsulta }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.token) throw new Error(d.error || 'Não foi possível abrir o arquivo.');
    window.location.href = `${API_URL}${comConsulta}&dl=${encodeURIComponent(d.token)}`;
    return nomePadrao;
  }
  const res = await fetch(`${API_URL}${caminho}`, {
    headers: { 'Authorization': 'Bearer ' + (localStorage.getItem('firecheck_token') || '') },
  });
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    throw new Error(d.error || 'Não foi possível baixar o arquivo.');
  }
  const blob = await res.blob();
  const nome = (res.headers.get('Content-Disposition') || '').match(/filename="?([^";]+)"?/)?.[1] || nomePadrao;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nome;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revogar na hora cancelava o download em alguns celulares.
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return nome;
}

/** Primeiro e último dia do mês 'AAAA-MM' (o último limitado a hoje, se for o mês corrente). */
export function periodoDoMes(mes, hoje = new Date().toLocaleDateString('en-CA')) {
  const [a, m] = mes.split('-').map(Number);
  const ultimo = `${mes}-${String(new Date(a, m, 0).getDate()).padStart(2, '0')}`;
  const inicio = `${mes}-01`;
  return { inicio, fim: ultimo > hoje && hoje >= inicio ? hoje : ultimo };
}
