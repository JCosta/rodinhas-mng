import { createClient } from './vendor/supabase-js-2.119.2.mjs';   // alojado no próprio site (sem CDN de terceiros)
import { SUPABASE_URL, SUPABASE_KEY, DIAS_AVISO, HW_OPCOES, SESSAO_MINUTOS, SESSAO_MAX_HORAS } from './config.js?v=202612151745';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);

// ---------------------------------------------------------------- estado
const S = {
  subs: [],
  custos: [],
  waTemplate: '',
  sel: new Set(),   // ids selecionados na lista
  pagamentos: [],
  naoPagos: [],
  revend: [],       // revendedores
  comissoes: [],    // pagamentos com comissão e revendedor     // pagamentos registados como não pagos (todos)
  metodos: [],      // métodos de pagamento   // renovações dos últimos 12 meses (separador Financeiro)
  sort: { campo: 'payment_due_date', asc: true },
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ---------------------------------------------------------------- utilitários
const fmtNum = new Intl.NumberFormat('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const eur = (v) => fmtNum.format(Number(v) || 0);   // valores sem símbolo de moeda
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtData = (iso) => (iso ? iso.split('-').reverse().join('/') : '—');
const isoUTC = (dt) => dt.toISOString().slice(0, 10);
const hojeISO = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Soma meses a uma data ISO, limitando ao último dia do mês (igual ao Postgres). */
function somaMeses(iso, meses) {
  const [y, m, d] = iso.split('-').map(Number);
  const total = (m - 1) + meses;
  const ny = y + Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12;
  const ultimo = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return isoUTC(new Date(Date.UTC(ny, nm, Math.min(d, ultimo))));
}
/** Dias entre duas datas ISO (b − a). */
const diasEntre = (a, b) => Math.round((Date.UTC(...b.split('-').map((x, i) => (i === 1 ? x - 1 : +x))) - Date.UTC(...a.split('-').map((x, i) => (i === 1 ? x - 1 : +x)))) / 86400000);
const somaDiasISO = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); return isoUTC(new Date(Date.UTC(y, m - 1, d + n))); };
const mesesDe = (p) => (p === 'anual' ? 12 : 6);
const proximoVenc = (iso, p) => somaMeses(iso, mesesDe(p));

const ESTADOS = { ativo: 'Ativo', a_terminar: 'A vencer', em_atraso: 'Em atraso', desligado: 'Desligado', arquivado: 'Arquivado', cancelado: 'Cancelado' };
const LIGADOS = ['ativo', 'a_terminar', 'em_atraso'];   // continuam a ter serviço (e custo)
const badge = (e) => `<span class="badge ${e}">${ESTADOS[e] ?? e}</span>`;
const PER = { semestral: 'Semestral', anual: 'Anual' };
const titulo = (s) => s.owner ? `${s.code} · ${s.owner}` : s.code;

function textoDias(s) {
  if (s.status === 'cancelado') return '—';
  const d = s.days_left;
  if (d === null || d === undefined) return 'sem data';
  if (d === 0) return 'vence hoje';
  if (d < 0) return `há ${-d} dia${d === -1 ? '' : 's'}`;
  return `${d} dia${d === 1 ? '' : 's'}`;
}

function toast(msg, erro = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('erro', erro);
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), erro ? 6000 : 3000);
}

const unicos = (campo) => [...new Set(S.subs.map((s) => s[campo]).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt'));

// Cor por Type (definida em Configuração / tabela type_costs)
const corType = (t) => (t && S.custos.find((c) => c.type === t)?.color) || null;
const estiloType = (t) => { const c = corType(t); return c && /^#[0-9a-f]{3,8}$/i.test(c) ? ` style="--tc:${c}"` : ''; };
const INI_CORES = ['#257de0', '#f47230', '#00b894', '#6a4ce2', '#ee7fac', '#008a17', '#ec4647', '#f2a600'];
function avatar(nome) {
  const n = String(nome || '').trim();
  if (!n) return '';
  const p = n.split(/\s+/).filter((x) => /[\p{L}\d]/u.test(x));
  const ini = ((p[0]?.[0] || '') + (p.length > 1 ? p[p.length - 1][0] : (p[0]?.[1] || ''))).toUpperCase();
  let h = 0; for (const ch of n) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return `<span class="avatar" style="--av:${INI_CORES[h % INI_CORES.length]}" aria-hidden="true">${esc(ini)}</span>`;
}
const chipType = (t) => (t ? `<span class="tchip"${estiloType(t)}>${esc(t)}</span>` : '');

// ---------------------------------------------------------------- apagar com "Desfazer"
// A eliminação só é enviada ao fim de alguns segundos; até lá pode ser anulada.
const DESFAZER_MS = 8000;
let pendente = null;   // { executar, timer }
function comDesfazer(msg, esconder, executar) {
  if (pendente) { clearTimeout(pendente.timer); pendente.executar(); }   // confirma a anterior
  esconder();
  const t = $('#toast-desfazer');
  t.innerHTML = `<span>${esc(msg)}</span><button class="btn sm" type="button">Desfazer</button><i style="animation-duration:${DESFAZER_MS}ms"></i>`;
  t.classList.remove('hidden');
  const fim = () => { t.classList.add('hidden'); pendente = null; };
  const p = {
    executar: async () => { fim(); const erro = await executar(); if (erro) toast('Erro ao apagar: ' + erro.message, true); carregar(); },
    timer: null,
  };
  p.timer = setTimeout(p.executar, DESFAZER_MS);
  $('button', t).onclick = () => { clearTimeout(p.timer); fim(); toast('Anulado.'); carregar(); };
  pendente = p;
}
// se a página for fechada com uma eliminação pendente, envia-a na mesma
window.addEventListener('pagehide', () => { if (pendente) { clearTimeout(pendente.timer); pendente.executar(); } });

// ---------------------------------------------------------------- modal
function abrirModal(tit, html) {
  $('#modal-titulo').textContent = tit;
  $('#modal-corpo').innerHTML = html;
  $('#modal').classList.remove('hidden');
  return $('#modal-corpo');
}
const fecharModal = () => $('#modal').classList.add('hidden');
$('#modal').addEventListener('click', (e) => {
  if (e.target.id === 'modal' || e.target.closest('[data-close]')) fecharModal();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') fecharModal(); });

function confirmar(tit, texto, rotulo = 'Confirmar') {
  return new Promise((resolve) => {
    const corpo = abrirModal(tit, `<p>${texto}</p>
      <div class="row end"><button class="btn" data-r="0">Cancelar</button><button class="btn primary" data-r="1">${esc(rotulo)}</button></div>`);
    corpo.addEventListener('click', (e) => {
      const b = e.target.closest('[data-r]');
      if (!b) return;
      fecharModal();
      resolve(b.dataset.r === '1');
    });
  });
}

// ---------------------------------------------------------------- auth (password + 2FA obrigatória)
let carregado = false;
let mfaFactorId = null;
const ecras = (qual) => {   // 'login' | 'enroll' | 'challenge' | 'app'
  $('#login-view').classList.toggle('hidden', qual === 'app');
  $('#app-view').classList.toggle('hidden', qual !== 'app');
  $('#login-form').classList.toggle('hidden', qual !== 'login');
  $('#mfa-enroll').classList.toggle('hidden', qual !== 'enroll');
  $('#mfa-challenge').classList.toggle('hidden', qual !== 'challenge');
  const foco = { login: '#login-form [name=email]', enroll: '#mfa-enroll [name=code]', challenge: '#mfa-challenge [name=code]' }[qual];
  if (foco) setTimeout(() => $(foco)?.focus(), 50);
};

let aVerificar = false;
async function mostrar(session) {
  if (!session) {
    carregado = false; S.subs = []; mfaFactorId = null;
    ecras('login');
    return;
  }
  if (aVerificar) return;
  aVerificar = true;
  try {
    const { data: st, error: eSt } = await sb.rpc('admin_status');
    if (eSt || !st?.admin) {
      await sb.auth.signOut();
      $('#login-erro').textContent = eSt ? 'Erro a verificar a conta: ' + eSt.message : 'Esta conta não tem acesso de administrador.';
      return;
    }
    if (st.require_mfa) {
      const { data: aal } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
      if (aal?.currentLevel !== 'aal2') {
        const { data: fs } = await sb.auth.mfa.listFactors();
        const verificado = (fs?.totp || []).find((f) => f.status === 'verified');
        if (verificado) { mfaFactorId = verificado.id; ecras('challenge'); }
        else await iniciarAtivacaoMfa(fs);
        return;
      }
    }
    if (!lerLS('sessao.inicio', 0)) gravarLS('sessao.inicio', Date.now());
    $('#user-email').textContent = session.user.email;
    ecras('app');
    if (!carregado) { carregado = true; esqueleto(); carregar(); }
  } finally {
    aVerificar = false;
  }
}

async function iniciarAtivacaoMfa(fs) {
  // remove tentativas de ativação anteriores que ficaram por confirmar
  for (const f of (fs?.all || []).filter((x) => x.factor_type === 'totp' && x.status !== 'verified')) {
    await sb.auth.mfa.unenroll({ factorId: f.id });
  }
  const { data, error } = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: `Rodinhas ${new Date().toISOString().slice(0, 16)}` });
  if (error) { ecras('login'); $('#login-erro').textContent = 'Não foi possível iniciar o 2FA: ' + error.message; await sb.auth.signOut(); return; }
  mfaFactorId = data.id;
  $('#mfa-qr').src = data.totp.qr_code;
  $('#mfa-secret').textContent = data.totp.secret;
  ecras('enroll');
}

async function verificarCodigo(form, erroEl) {
  const code = new FormData(form).get('code').trim();
  erroEl.textContent = '';
  if (!/^\d{6}$/.test(code)) { erroEl.textContent = 'O código tem 6 dígitos.'; return; }
  const btn = $('button[type=submit]', form); btn.disabled = true;
  const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: mfaFactorId, code });
  btn.disabled = false;
  if (error) { erroEl.textContent = 'Código inválido ou expirado. Tenta o código seguinte.'; form.code.value = ''; form.code.focus(); return; }
  form.reset();
  gravarLS('sessao.inicio', Date.now());
  gravarLS('sessao.ultima', Date.now());
  const { data: { session } } = await sb.auth.getSession();
  mostrar(session);
}
$('#mfa-enroll').addEventListener('submit', (e) => { e.preventDefault(); verificarCodigo(e.target, $('#mfa-enroll-erro')); });
$('#mfa-challenge').addEventListener('submit', (e) => { e.preventDefault(); verificarCodigo(e.target, $('#mfa-erro')); });
$$('[data-sair]').forEach((b) => b.addEventListener('click', () => sb.auth.signOut()));

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  gravarLS('sessao.ultima', Date.now());
  gravarLS('sessao.inicio', 0);
  const f = new FormData(e.target);
  $('#login-erro').textContent = '';
  const { error } = await sb.auth.signInWithPassword({ email: f.get('email'), password: f.get('password') });
  if (error) $('#login-erro').textContent = 'Email ou password inválidos.';
});
$('#logout').addEventListener('click', () => sb.auth.signOut());

// Estrutura da página enquanto os dados carregam
function esqueleto() {
  $('#kpis').innerHTML = Array.from({ length: 5 }, () => '<div class="kpi sk"><i class="skl w40"></i><i class="skl w20 big"></i><i class="skl w60"></i></div>').join('');
  $('#hoje').innerHTML = '<i class="skl w20"></i>' + Array.from({ length: 3 }, () => '<div class="acao"><i class="skl w80"></i></div>').join('');
  ['#lista-a-terminar', '#lista-em-atraso', '#lista-desligados', '#lista-arquivados', '#lista-por-receber'].forEach((id) => {
    $(id).innerHTML = Array.from({ length: 2 }, () => '<div class="item"><div class="who"><i class="skl w60"></i><i class="skl w40"></i></div></div>').join('');
  });
  $('#tbody-clientes').innerHTML = Array.from({ length: 6 }, () => `<tr>${'<td><i class="skl w80"></i></td>'.repeat(8)}</tr>`).join('');
}

// ---------------------------------------------------------------- dados
/** Lê todas as linhas de uma consulta, em blocos de 1000 (limite do Supabase por pedido) */
async function lerTudo(consulta, bloco = 1000) {
  const todas = [];
  for (let i = 0; ; i += bloco) {
    const { data, error } = await consulta().range(i, i + bloco - 1);
    if (error) return { data: null, error };
    todas.push(...data);
    if (data.length < bloco) return { data: todas, error: null };
  }
}
async function carregar() {
  const { data: admin } = await sb.rpc('is_admin');
  if (!admin) { const { data: { session } } = await sb.auth.getSession(); carregado = false; return mostrar(session); }
  const [r1, rc, rs, rm, rnp, rp, rrv, rcm, rrh] = await Promise.all([
    sb.from('subscribers_status').select('*').order('payment_due_date'),
    sb.from('type_costs').select('*').order('type'),
    sb.from('app_settings').select('*').in('key', ['whatsapp_template', 'whatsapp_thanks', 'feedback_template']),
    sb.from('payment_methods').select('name,sort_order').order('sort_order').order('name'),
    sb.from('renewals').select('id,subscriber_id,payment_date,period_start,period_end,value,commission,payment_method,notes').eq('paid', false).order('payment_date'),
    sb.from('renewals').select('payment_date,value,commission,paid,payment_method').gte('payment_date', somaMeses(hojeISO().slice(0, 8) + '01', -11)),
    sb.from('resellers').select('*').order('name'),
    sb.from('renewals').select('id,subscriber_id,reseller_id,payment_date,period_start,period_end,value,commission,paid,commission_paid,commission_paid_at,commission_paid_method,commission_paid_notes').gt('commission', 0).not('reseller_id', 'is', null).order('payment_date', { ascending: false }),
    lerTudo(() => sb.from('renewals').select('id,subscriber_id,payment_date,period_start,period_end,paid').gte('period_end', somaMeses(hojeISO().slice(0, 8) + '01', -12)).order('period_start').order('id')),
  ]);
  S.erroCustos = rc.error ? rc.error.message : null;
  S.metodos = rm.error ? [] : rm.data.map((m) => m.name);
  S.custos = rc.error ? [] : rc.data;
  const def = (k) => (!rs.error && rs.data.find((x) => x.key === k)?.value) || null;
  S.waTemplate = def('whatsapp_template') || 'Olá {owner}! A sua subscrição {id} vence a {data} (daqui a {dias} dias). Valor da renovação: {valor}. Obrigado!';
  S.waObrigado = def('whatsapp_thanks') || OBRIGADO_DEFAULT;
  S.fbTemplate = def('feedback_template') || FEEDBACK_DEFAULT;
  if (r1.error) {
    toast('Erro a carregar subscritores: ' + r1.error.message, true);
    renderConfig();
    return;
  }
  S.subs = r1.data;
  S.pagamentos = rp.error ? [] : rp.data;
  S.naoPagos = rnp.error ? [] : rnp.data;
  S.revend = rrv.error ? [] : rrv.data;
  S.erroRevend = rrv.error ? rrv.error.message : null;
  S.comissoes = rcm.error ? [] : rcm.data.filter((c) => c.reseller_id);
  S.renovHist = rrh.error ? [] : rrh.data;
  preencherFiltros();
  renderConfig();
  renderPainel();
  renderLista();
  renderFinanceiro();
  renderCalendario();
  renderRevendedores();
}

const nomeRev = (id) => S.revend.find((r) => r.id === id)?.name || '';
function preencherFiltros() {
  { const sel = $('#f-reseller'), atual = sel.value;
    sel.innerHTML = '<option value="">Todos os revendedores</option><option value="__sem">Sem revendedor</option>' + S.revend.map((r) => `<option value="${r.id}" ${r.id === atual ? 'selected' : ''}>${esc(r.name)}</option>`).join('');
    if (atual === '__sem') sel.value = '__sem'; }
  for (const [id, campo, rot] of [['#f-owner', 'owner', 'Todos os owners'], ['#f-type', 'type', 'Todos os types'], ['#f-hw', 'hw', 'Todos os HW']]) {
    const sel = $(id);
    const atual = sel.value;
    sel.innerHTML = `<option value="">${rot}</option>` + unicos(campo).map((v) => `<option ${v === atual ? 'selected' : ''}>${esc(v)}</option>`).join('');
  }
}

// ---------------------------------------------------------------- tabs
$$('.tab').forEach((b) => b.addEventListener('click', () => {
  $$('.tab').forEach((x) => x.classList.toggle('active', x === b));
  $$('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.id !== 'tab-' + b.dataset.tab));
  if (b.dataset.tab === 'auditoria') carregarAuditoria(true);
  if (b.dataset.tab === 'financeiro') renderFinanceiro();   // gráficos precisam da largura visível
}));

// ---------------------------------------------------------------- painel (só operacional)
const EMO = { ligados: '🟢', a_terminar: '⏰', em_atraso: '⚠️', desligado: '🔌', arquivado: '🗄️' };
const lerLS = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const gravarLS = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* sem armazenamento */ } };
const SEC_FECHADAS = new Set(lerLS('painel.fechadas', []));

function aplicarSecoes() {
  $$('#tab-painel .sec').forEach((el) => el.classList.toggle('fechada', SEC_FECHADAS.has(el.dataset.sec)));
}
$$('#tab-painel .sec-head').forEach((b) => b.addEventListener('click', () => {
  const k = b.closest('.sec').dataset.sec;
  SEC_FECHADAS.has(k) ? SEC_FECHADAS.delete(k) : SEC_FECHADAS.add(k);
  gravarLS('painel.fechadas', [...SEC_FECHADAS]);
  aplicarSecoes();
}));
$('#p-expandir').addEventListener('click', () => { SEC_FECHADAS.clear(); gravarLS('painel.fechadas', []); aplicarSecoes(); });
$('#p-colapsar').addEventListener('click', () => {
  $$('#tab-painel .sec').forEach((el) => SEC_FECHADAS.add(el.dataset.sec));
  gravarLS('painel.fechadas', [...SEC_FECHADAS]); aplicarSecoes();
});
let tPainel;
$('#p-pesquisa').addEventListener('input', () => { clearTimeout(tPainel); tPainel = setTimeout(renderPainel, 150); });
// Clicar num indicador abre a secção e salta para ela
$('#kpis').addEventListener('click', (e) => {
  const k = e.target.closest('[data-ir]')?.dataset.ir;
  if (!k) return;
  SEC_FECHADAS.delete(k); gravarLS('painel.fechadas', [...SEC_FECHADAS]); aplicarSecoes();
  $(`#tab-painel .sec[data-sec="${k}"]`).scrollIntoView({ behavior: 'smooth', block: 'start' });
});

function realcar(texto, q) {
  const t = esc(texto);
  if (!q) return t;
  const i = String(texto).toLowerCase().indexOf(q);
  if (i < 0) return t;
  return esc(String(texto).slice(0, i)) + '<mark>' + esc(String(texto).slice(i, i + q.length)) + '</mark>' + esc(String(texto).slice(i + q.length));
}

function renderPainel() {
  const q = $('#p-pesquisa').value.trim().toLowerCase();
  const cs = S.subs;
  const corresponde = (s) => !q || String(s.code).toLowerCase().includes(q) || String(s.owner ?? '').toLowerCase().includes(q);
  const por = (st) => cs.filter((s) => s.status === st);
  const ligados = cs.filter((s) => LIGADOS.includes(s.status));
  const aTerminar = por('a_terminar').sort((a, b) => a.days_left - b.days_left);
  const emAtraso = por('em_atraso').sort((a, b) => a.days_left - b.days_left);      // mais atrasado primeiro
  const desligados = por('desligado').sort((a, b) => b.days_left - a.days_left);    // mais recente primeiro
  const arquivados = por('arquivado').sort((a, b) => String(a.code).localeCompare(String(b.code), 'pt', { numeric: true }));

  const kpi = (cls, ir, emo, lbl, val, sub) => `<div class="kpi ${cls}"${ir ? ` data-ir="${ir}" role="button" tabindex="0"` : ''}>
      <div class="kpi-topo"><span class="kpi-ico">${emo}</span><span class="lbl">${lbl}</span></div><div class="val">${val}</div><div class="sub">${sub}</div></div>`;
  $('#kpis').innerHTML =
    kpi('ok', '', EMO.ligados, 'Ligados', ligados.length, `${ligados.filter((s) => s.periodicity === 'semestral').length} semestrais · ${ligados.filter((s) => s.periodicity === 'anual').length} anuais`) +
    kpi('warn', 'a_terminar', EMO.a_terminar, `A vencer (${DIAS_AVISO} dias)`, aTerminar.length, `${aTerminar.filter((s) => s.last_notified_at).length} já avisados`) +
    kpi('late', 'em_atraso', EMO.em_atraso, 'Em atraso', emAtraso.length, emAtraso.length ? `o mais antigo há ${-emAtraso[0].days_left} dias` : 'ligados sem pagamento') +
    kpi('bad', 'desligado', EMO.desligado, 'Desligados', desligados.length, 'pagamento passado') +
    kpi('off', 'arquivado', EMO.arquivado, 'Arquivados', arquivados.length, 'sem data');

  $('#aviso-dias').textContent = `próximos ${DIAS_AVISO} dias`;
  const item = (s, extra = '') => `<div class="item"${estiloType(s.type)}>
      <div class="who"><b data-editar="${s.id}">${chipType(s.type)} ${realcar(s.code, q)}${s.owner ? ' · ' + realcar(s.owner, q) : ''}</b>${recontactar(s) ? `<span class="recontactar" title="Mensagem copiada a ${fmtData(s.last_notified_at)}">🔁 voltar a contactar</span>` : ''}<span>${[s.hw, PER[s.periodicity]].filter(Boolean).map(esc).join(' · ')} · ${s.payment_due_date ? (s.days_left < 0 ? 'venceu ' : 'vence ') + fmtData(s.payment_due_date) : 'sem data de pagamento'}${s.status === 'em_atraso' ? (s.keep_active_until ? ` · <span class="tolerado">tolerado até ${fmtData(s.keep_active_until)}</span>` : ' · tolerado sem prazo') : ''}</span></div>
      <div class="dias ${s.status === 'a_terminar' ? urgencia(s) : ''}">${textoDias(s)}${s.status === 'a_terminar' || s.status === 'ativo' ? barraProg(s) : ''}</div>${extra}
      <button class="btn sm" data-renovar="${s.id}">${s.status === 'arquivado' ? 'Reativar' : 'Renovar'}</button></div>`;
  const bManter = (s) => `<button class="btn sm ghost" data-manter="${s.id}" title="Continua com serviço apesar do pagamento em atraso">Manter ligado</button>`;
  const bDesligar = (s) => `<button class="btn sm ghost danger" data-desligar="${s.id}" title="Passa para Desligados">Desligar</button>`;
  const secao = (id, chave, lista, render, vazio) => {
    const f = lista.filter(corresponde);
    $('#cnt-' + chave).textContent = q ? `${f.length} de ${lista.length}` : lista.length;
    $(id).innerHTML = f.map(render).join('') || `<p class="vazio">${q ? 'Sem resultados para a pesquisa.' : vazio}</p>`;
  };
  secao('#lista-a-terminar', 'a_terminar', aTerminar, (s) => item(s, botaoWA(s)), 'Nada a vencer. 👌');
  secao('#lista-em-atraso', 'em_atraso', emAtraso, (s) => item(s, botaoWA(s) + bDesligar(s)), 'Ninguém em atraso. 👌');
  secao('#lista-desligados', 'desligado', desligados, (s) => item(s, botaoAval(s) + bManter(s)), 'Nenhum desligado.');
  secao('#lista-arquivados', 'arquivado', arquivados, (s) => item(s), 'Nenhum arquivado.');

  // ---- Por receber (pagamentos registados como não pagos)
  const subPorId = new Map(S.subs.map((s) => [s.id, s]));
  const naoPagos = S.naoPagos.map((r) => ({ ...r, sub: subPorId.get(r.subscriber_id) })).filter((r) => r.sub);
  const npF = naoPagos.filter((r) => corresponde(r.sub));
  $('#cnt-por_receber').textContent = q ? `${npF.length} de ${naoPagos.length}` : naoPagos.length;
  $('#lista-por-receber').innerHTML = npF.map((r) => `<div class="item"${estiloType(r.sub.type)}>
      <div class="who"><b data-editar="${r.sub.id}">${chipType(r.sub.type)} ${realcar(r.sub.code, q)}${r.sub.owner ? ' · ' + realcar(r.sub.owner, q) : ''}</b>
        <span>${eur(r.value)} · período ${fmtData(r.period_start)} → ${fmtData(r.period_end)} · registado a ${fmtData(r.payment_date)}${r.payment_method ? ' · ' + esc(r.payment_method) : ''}</span></div>
      <div class="dias">há ${Math.max(0, diasEntre(r.payment_date, hojeISO()))} dias</div>
      <button class="btn sm primary" data-pagar="${r.id}">Marcar como pago</button></div>`).join('')
    || `<p class="vazio">${q ? 'Sem resultados para a pesquisa.' : 'Nada por receber. 👌'}</p>`;

  const nHoje = renderHoje(naoPagos);
  renderHero({ nHoje, aTerminar: aTerminar.length, emAtraso: emAtraso.length, porReceber: naoPagos.length, ligados: ligados.length });

  // Com pesquisa ativa, abre as secções que têm resultados (sem alterar a preferência guardada)
  if (q) $$('#tab-painel .sec').forEach((el) => el.classList.toggle('fechada', !$('.item', el)));
  else aplicarSecoes();
}

// ---------- cabeçalho do painel (saudação + resumo)
function renderHero(n) {
  const agora = new Date();
  const h = agora.getHours();
  const ola = h < 6 ? 'Boa noite' : h < 13 ? 'Bom dia' : h < 20 ? 'Boa tarde' : 'Boa noite';
  const email = $('#user-email').textContent || '';
  const nome = email.split('@')[0].split(/[._-]/)[0];
  const dataTxt = agora.toLocaleDateString('pt-PT', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  $('#hero-data').textContent = dataTxt.charAt(0).toUpperCase() + dataTxt.slice(1);
  $('#hero-ola').textContent = `${ola}${nome ? ', ' + nome.charAt(0).toUpperCase() + nome.slice(1) : ''} 👋`;
  $('#hero-resumo').textContent = n.nHoje
    ? `Tens ${n.nHoje} ${n.nHoje === 1 ? 'ação' : 'ações'} para hoje · ${n.ligados} subscritores ligados.`
    : `Está tudo em dia · ${n.ligados} subscritores ligados.`;
  const pill = (ir, emo, v, txt) => `<button type="button" class="pill${v ? '' : ' zero'}" data-ir="${ir}"><span>${emo}</span><b>${v}</b> ${txt}</button>`;
  $('#hero-pills').innerHTML =
    pill('hoje', '📌', n.nHoje, n.nHoje === 1 ? 'ação hoje' : 'ações hoje') +
    pill('a_terminar', '⏰', n.aTerminar, 'a vencer') +
    pill('em_atraso', '⚠️', n.emAtraso, 'em atraso') +
    pill('por_receber', '💸', n.porReceber, 'por receber');
  renderFecho(agora);
}

// Aviso de fecho do mês: penúltimo e último dia
function renderFecho(agora) {
  const el = $('#hero-fecho');
  const ultimo = new Date(agora.getFullYear(), agora.getMonth() + 1, 0).getDate();
  const falta = ultimo - agora.getDate();   // 1 = penúltimo, 0 = último
  if (falta > 1) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  const mes = hojeISO().slice(0, 7);
  const nomeMes = agora.toLocaleDateString('pt-PT', { month: 'long' });
  const pagosMes = S.pagamentos.filter((p) => p.paid && String(p.payment_date).slice(0, 7) === mes);
  const recebido = pagosMes.reduce((t, p) => t + Number(p.value || 0), 0);
  const comMes = pagosMes.reduce((t, p) => t + Number(p.commission || 0), 0);
  const comPorPagar = S.comissoes.filter((c) => c.paid && !c.commission_paid);
  const totComPorPagar = comPorPagar.reduce((t, c) => t + Number(c.commission || 0), 0);
  const idsSubs = new Set(S.subs.map((x) => x.id));
  const porReceber = S.naoPagos.filter((r) => idsSubs.has(r.subscriber_id)).length;   // igual ao destaque "por receber"
  el.innerHTML = `
    <div class="hf-titulo"><span class="hf-ico">📒</span><div>
      <b>${falta === 0 ? 'Último dia do mês' : 'Penúltimo dia do mês'} — hora de apurar as contas de ${esc(nomeMes)}</b>
      <span>Confirma os pagamentos recebidos, paga as comissões e fecha o mês.</span></div></div>
    <div class="hf-numeros">
      <div><small>Recebido em ${esc(nomeMes)}</small><b>${eur(recebido)}</b><small>${pagosMes.length} pagamento${pagosMes.length === 1 ? '' : 's'}</small></div>
      <div><small>Comissões do mês</small><b>${eur(comMes)}</b><small>líquido ${eur(recebido - comMes)}</small></div>
      <div class="${comPorPagar.length ? 'alerta' : ''}"><small>Comissões por pagar</small><b>${eur(totComPorPagar)}</b><small>${comPorPagar.length} comiss${comPorPagar.length === 1 ? 'ão' : 'ões'} a revendedores</small></div>
      <div class="${porReceber ? 'alerta' : ''}"><small>Pagamentos por receber</small><b>${porReceber}</b><small>registados como não pagos</small></div>
    </div>
    <div class="hf-acoes">
      <button type="button" class="btn sm hero-btn" data-ir-tab="financeiro">Ver Financeiro</button>
      <button type="button" class="btn sm hero-btn" data-ir-tab="revendedores">Pagar comissões</button>
      ${porReceber ? '<button type="button" class="btn sm hero-btn" data-ir-sec="por_receber">Ver por receber</button>' : ''}
    </div>`;
  el.classList.remove('hidden');
}
$('#hero-fecho').addEventListener('click', (e) => {
  const t = e.target.closest('[data-ir-tab]'), sc = e.target.closest('[data-ir-sec]');
  if (t) { $(`.tab[data-tab="${t.dataset.irTab}"]`).click(); window.scrollTo({ top: 0 }); }
  if (sc) { SEC_FECHADAS.delete(sc.dataset.irSec); aplicarSecoes(); $(`#tab-painel .sec[data-sec="${sc.dataset.irSec}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
});
$('#hero-pills').addEventListener('click', (e) => {
  const k = e.target.closest('[data-ir]')?.dataset.ir;
  if (!k) return;
  if (k === 'hoje') return $('#hoje').scrollIntoView({ behavior: 'smooth', block: 'start' });
  SEC_FECHADAS.delete(k); gravarLS('painel.fechadas', [...SEC_FECHADAS]); aplicarSecoes();
  $(`#tab-painel .sec[data-sec="${k}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('#kpis').addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-ir]')) { e.preventDefault(); e.target.click(); } });

// ---------- urgência, avisos e caixa "Hoje"
/** a_terminar: vermelho ≤ 7 dias, laranja ≤ 15, amarelo ≤ 30 */
/** Quanto do período atual já passou (0–1); null sem data */
function progresso(s) {
  if (!s.payment_due_date) return null;
  const ini = somaMeses(s.payment_due_date, -mesesDe(s.periodicity));
  const total = diasEntre(ini, s.payment_due_date) || 1;
  return Math.max(0, Math.min(1, diasEntre(ini, hojeISO()) / total));
}
function barraProg(s) {
  const p = progresso(s);
  if (p === null || s.status === 'cancelado') return '';
  const cls = p >= 0.9 ? 'p-bad' : p >= 0.7 ? 'p-warn' : 'p-ok';
  return `<span class="prog" title="${Math.round(p * 100)}% do período ${s.periodicity === 'anual' ? 'anual' : 'semestral'} já passou"><i class="${cls}" style="width:${Math.round(p * 100)}%"></i></span>`;
}
const urgencia = (s) => (s.days_left <= 7 ? 'u1' : s.days_left <= 15 ? 'u2' : 'u3');
/** Avisado neste ciclo de renovação (mensagem copiada nos 45 dias antes do vencimento ou depois) */
const avisadoNoCiclo = (s) => !!(s.last_notified_at && s.payment_due_date && s.last_notified_at >= somaDiasISO(s.payment_due_date, -(DIAS_AVISO + 15)));
/** Avisado há mais de 7 dias e ainda não renovou */
const recontactar = (s) => (s.status === 'a_terminar' || s.status === 'em_atraso') && avisadoNoCiclo(s) && diasEntre(s.last_notified_at, hojeISO()) > 7;

let hojeTudo = false;
function renderHoje(naoPagos) {
  const acoes = [];
  const quem = (s) => `<b data-editar="${s.id}">${chipType(s.type)} ${esc(s.code)}${s.owner ? ' · ' + esc(s.owner) : ''}</b>`;
  const bMsg = (s) => `<button class="btn sm wa" data-wa="${s.id}">Copiar msg</button>`;
  const bRen = (s) => `<button class="btn sm" data-renovar="${s.id}">Renovar</button>`;
  for (const s of S.subs) {
    if (s.status === 'em_atraso' && s.keep_active_until && diasEntre(hojeISO(), s.keep_active_until) <= 3) {
      const d = diasEntre(hojeISO(), s.keep_active_until);
      acoes.push({ p: 1, o: d, html: `<span class="emo">⏳</span><div class="txt">${quem(s)}<br><span>Prazo de tolerância ${d === 0 ? 'termina hoje' : `termina em ${d} dia${d === 1 ? '' : 's'}`} (${fmtData(s.keep_active_until)}) · em atraso há ${-s.days_left} dias</span></div>${bMsg(s)}<button class="btn sm ghost" data-manter="${s.id}">Prolongar</button>${bRen(s)}` });
    }
    if (s.status === 'a_terminar' && s.days_left <= 7 && !avisadoNoCiclo(s)) {
      acoes.push({ p: 2, o: s.days_left, html: `<span class="emo">⏰</span><div class="txt">${quem(s)}<br><span>Vence ${s.days_left === 0 ? 'hoje' : `em ${s.days_left} dia${s.days_left === 1 ? '' : 's'}`} (${fmtData(s.payment_due_date)}) e ainda não foi avisado</span></div>${bMsg(s)}${bRen(s)}` });
    }
    if (recontactar(s)) {
      acoes.push({ p: 3, o: -diasEntre(s.last_notified_at, hojeISO()), html: `<span class="emo">🔁</span><div class="txt">${quem(s)}<br><span>Avisado há ${diasEntre(s.last_notified_at, hojeISO())} dias e ainda não renovou · ${s.days_left < 0 ? `em atraso há ${-s.days_left} dias` : `vence em ${s.days_left} dias`}</span></div>${bMsg(s)}${bRen(s)}` });
    }
    if (s.status === 'em_atraso' && s.days_left < -30) {
      acoes.push({ p: 4, o: s.days_left, html: `<span class="emo">⚠️</span><div class="txt">${quem(s)}<br><span>Em atraso há ${-s.days_left} dias e continua ligado</span></div>${bRen(s)}<button class="btn sm ghost danger" data-desligar="${s.id}">Desligar</button>` });
    }
  }
  for (const r of naoPagos) {
    acoes.push({ p: 5, o: r.payment_date, html: `<span class="emo">💸</span><div class="txt">${quem(r.sub)}<br><span>Pagamento por receber: ${eur(r.value)} (registado a ${fmtData(r.payment_date)})</span></div><button class="btn sm primary" data-pagar="${r.id}">Marcar como pago</button>` });
  }
  for (const r of S.revend) {
    const pp = S.comissoes.filter((c) => c.reseller_id === r.id && estadoCom(c) === 'porpagar');
    if (!pp.length) continue;
    const t = pp.reduce((x, c) => x + Number(c.commission || 0), 0);
    acoes.push({ p: 6, o: -t, html: `<span class="emo">🤝</span><div class="txt"><b>${esc(r.name)}</b><br><span>${pp.length} comiss${pp.length === 1 ? 'ão' : 'ões'} por pagar · ${eur(t)}</span></div><button class="btn sm" data-ir-rv="${r.id}">Ver comissões</button>` });
  }
  acoes.sort((a, b) => a.p - b.p || (a.o < b.o ? -1 : a.o > b.o ? 1 : 0));
  const MAX = 5;
  const vis = hojeTudo ? acoes : acoes.slice(0, MAX);
  $('#hoje').innerHTML = `<h2>📌 Hoje ${acoes.length ? `<span class="cnt">${acoes.length}</span>` : ''}</h2>` +
    (acoes.length
      ? vis.map((a) => `<div class="acao">${a.html}</div>`).join('') +
        (acoes.length > MAX ? `<button class="btn sm ghost mais" id="hoje-mais">${hojeTudo ? 'Mostrar só as 5 mais urgentes' : `Ver todas (${acoes.length})`}</button>` : '')
      : '<p class="ok">✅ Nada urgente hoje.</p>');
  $('#hoje-mais')?.addEventListener('click', () => { hojeTudo = !hojeTudo; renderHoje(naoPagos); });
  return acoes.length;
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-ir-rv]');
  if (!b) return;
  rvSel = b.dataset.irRv; rvMarcadas.clear();
  $('.tab[data-tab="revendedores"]').click();
  renderRevendedores();
  setTimeout(() => $('#rv-detalhe').scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
});

// ---------- Manter ligado (com prazo) / Desligar
function abrirManter(s) {
  const hoje = hojeISO();
  const atual = s.keep_active_until && s.keep_active_until >= hoje ? s.keep_active_until : null;
  const corpo = abrirModal(`Manter ligado — ${titulo(s)}`, `
    <div class="info">Pagamento em atraso desde <b>${fmtData(s.payment_due_date)}</b>. Até quando o mantens ligado? Passado o prazo, volta automaticamente aos <b>Desligados</b>.</div>
    <form class="form" id="form-manter" style="margin-top:14px">
      <label class="full">Prazo<select name="prazo">
        <option value="7">7 dias (até ${fmtData(somaDiasISO(hoje, 7))})</option>
        <option value="15" selected>15 dias (até ${fmtData(somaDiasISO(hoje, 15))})</option>
        <option value="30">30 dias (até ${fmtData(somaDiasISO(hoje, 30))})</option>
        <option value="data">Escolher data…</option>
        <option value="sem">Sem prazo</option></select></label>
      <label class="full hidden" id="lbl-data">Até<input name="ate" type="date" min="${hoje}" value="${atual || somaDiasISO(hoje, 15)}"></label>
    </form>
    <div class="row end"><button class="btn" data-close type="button">Cancelar</button><button class="btn primary" id="btn-manter-ok" type="button">Manter ligado</button></div>`);
  const form = $('#form-manter', corpo);
  form.prazo.addEventListener('change', () => $('#lbl-data', corpo).classList.toggle('hidden', form.prazo.value !== 'data'));
  $('#btn-manter-ok', corpo).addEventListener('click', async () => {
    const p = form.prazo.value;
    const ate = p === 'sem' ? null : p === 'data' ? form.ate.value : somaDiasISO(hoje, Number(p));
    if (p === 'data' && (!ate || ate < hoje)) return toast('Escolhe uma data a partir de hoje.', true);
    const { error } = await sb.from('subscribers').update({ keep_active: true, keep_active_until: ate }).eq('id', s.id);
    if (error) return toast('Erro: ' + error.message, true);
    fecharModal();
    toast(`${s.code} mantido ligado ${ate ? 'até ' + fmtData(ate) : 'sem prazo'}.`);
    carregar();
  });
}
document.addEventListener('click', async (e) => {
  if (e.target.closest('#modal')) return;
  const m = e.target.closest('[data-manter]'), d = e.target.closest('[data-desligar]');
  if (m) return abrirManter(S.subs.find((x) => x.id === m.dataset.manter));
  if (!d) return;
  const s = S.subs.find((x) => x.id === d.dataset.desligar);
  const { error } = await sb.from('subscribers').update({ keep_active: false, keep_active_until: null }).eq('id', s.id);
  if (error) return toast('Erro: ' + error.message, true);
  toast(`${s.code} desligado.`);
  carregar();
});

// ---------- Marcar pagamento como pago
document.addEventListener('click', (e) => {
  if (e.target.closest('#modal')) return;
  const b = e.target.closest('[data-pagar]');
  if (!b) return;
  const r = S.naoPagos.find((x) => x.id === b.dataset.pagar);
  const s = r && S.subs.find((x) => x.id === r.subscriber_id);
  if (!r || !s) return;
  const corpo = abrirModal(`Marcar como pago — ${titulo(s)}`, `
    <div class="info">${eur(r.value)} · período ${fmtData(r.period_start)} → ${fmtData(r.period_end)}</div>
    <form class="form" id="form-pagar" style="margin-top:14px">
      <label>Data do pagamento<input name="payment_date" type="date" required value="${hojeISO()}"></label>
      <label>Método de pagamento<select name="method"><option value="">— escolher —</option>${S.metodos.map((m) => `<option ${m === r.payment_method ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
      <label class="full">Value recebido<input name="value" type="number" step="0.01" min="0" value="${esc(r.value)}"></label>
    </form>
    <div class="row end"><button class="btn" data-close type="button">Cancelar</button><button class="btn primary" id="btn-pagar-ok" type="button">Confirmar pagamento</button></div>`);
  $('#btn-pagar-ok', corpo).addEventListener('click', async () => {
    const f = new FormData($('#form-pagar', corpo));
    if (!f.get('payment_date')) return toast('Indica a data do pagamento.', true);
    const { error } = await sb.from('renewals').update({
      paid: true, payment_date: f.get('payment_date'), payment_method: f.get('method') || r.payment_method || null, value: Number(f.get('value')) || 0,
    }).eq('id', r.id);
    if (error) return toast('Erro: ' + error.message, true);
    toast(`Pagamento de ${s.code} marcado como pago.`);
    carregar();
    abrirObrigado(s, { ...r, value: Number(f.get('value')) || 0, payment_date: f.get('payment_date'), payment_method: f.get('method') || r.payment_method || '' });
  });
});

// ---------------------------------------------------------------- gráficos (SVG simples, sem bibliotecas)
/** Linha de uma série (12 meses) com eixo recessivo e tooltip por mês */
function graficoLinha(el, pts) {
  if (!el) return;
  const W = Math.max(300, Math.round(el.clientWidth || 720)), H = W < 500 ? 180 : 220, mE = 46, mD = 12, mT = 14, mB = 26;
  const max = Math.max(1, ...pts.map((p) => p.v));
  const passo = Math.pow(10, Math.floor(Math.log10(max))) / 2;
  const topo = Math.ceil(max / passo) * passo;
  const x = (i) => mE + (i * (W - mE - mD)) / Math.max(1, pts.length - 1);
  const y = (v) => mT + (H - mT - mB) * (1 - v / topo);
  const ticks = [0, topo / 2, topo];
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="graf" role="img" aria-label="Recebido por mês nos últimos 12 meses">
      ${ticks.map((t) => `<line x1="${mE}" x2="${W - mD}" y1="${y(t)}" y2="${y(t)}" class="g-grid"/><text x="${mE - 8}" y="${y(t) + 4}" class="g-eixo" text-anchor="end">${Math.round(t).toLocaleString('pt-PT')}</text>`).join('')}
      ${pts.map((p, i) => (i % (W < 500 ? 3 : 2) === 0 || pts.length <= 6 ? `<text x="${x(i)}" y="${H - 8}" class="g-eixo" text-anchor="middle">${esc(p.rot)}</text>` : '')).join('')}
      <path d="${d} L${x(pts.length - 1)},${y(0)} L${x(0)},${y(0)} Z" class="g-area"/>
      <path d="${d}" class="g-linha"/>
      ${pts.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.v)}" r="4" class="g-ponto"/>`).join('')}
      <line class="g-cruz hidden" y1="${mT}" y2="${y(0)}"/>
      ${pts.map((p, i) => `<rect x="${x(i) - (W - mE - mD) / (2 * (pts.length - 1))}" y="0" width="${(W - mE - mD) / (pts.length - 1)}" height="${H}" fill="transparent" data-i="${i}"/>`).join('')}
    </svg><div class="g-tip hidden"></div>`;
  const svg = $('svg', el), tip = $('.g-tip', el), cruz = $('.g-cruz', el);
  svg.addEventListener('pointermove', (e) => {
    const r = e.target.closest('rect[data-i]');
    if (!r) return;
    const i = Number(r.dataset.i), p = pts[i];
    cruz.setAttribute('x1', x(i)); cruz.setAttribute('x2', x(i)); cruz.classList.remove('hidden');
    tip.innerHTML = `<b>${esc(p.rot)}</b><br>Recebido: <b>${eur(p.v)}</b><br>${p.n} pagamento${p.n === 1 ? '' : 's'}`;
    const bb = svg.getBoundingClientRect();
    tip.style.left = `${Math.min(bb.width - 150, Math.max(0, (x(i) / W) * bb.width - 70))}px`;
    tip.style.top = `${Math.max(0, (y(p.v) / H) * bb.height - 70)}px`;
    tip.classList.remove('hidden');
  });
  svg.addEventListener('pointerleave', () => { tip.classList.add('hidden'); cruz.classList.add('hidden'); });
}
/** Barras horizontais com nome e valor escritos (sem depender só da cor) */
function barrasH(el, itens, unidade, opc = {}) {
  const fmt = opc.inteiro ? (v) => String(v) : eur;
  if (!el) return;
  if (!itens.length) { el.innerHTML = '<p class="vazio">Sem dados.</p>'; return; }
  const max = Math.max(1, ...itens.map((x) => Math.abs(x.v)));
  const tot = itens.reduce((t, x) => t + x.v, 0);
  el.innerHTML = `<div class="barras" role="list" aria-label="${esc(unidade)}">${itens.map((x) => `
    <div class="barra-l" role="listitem" title="${esc(x.rot)}: ${fmt(x.v)} ${esc(unidade)}${x.sub ? ' · ' + esc(x.sub) : ''}">
      <span class="b-rot">${esc(x.rot)}<small>${esc(x.sub || '')}</small></span>
      <span class="b-pista"><i style="width:${Math.max(1, (Math.abs(x.v) / max) * 100)}%;background:${x.cor || 'var(--off)'}" class="${x.v < 0 ? 'neg' : ''}"></i></span>
      <span class="b-val">${fmt(x.v)}${tot > 0 && x.v >= 0 ? `<small>${Math.round((x.v / tot) * 100)}%</small>` : ''}</span>
    </div>`).join('')}</div>`;
}

let tRes;
window.addEventListener('resize', () => { clearTimeout(tRes); tRes = setTimeout(() => { if (!$('#tab-financeiro').classList.contains('hidden')) renderFinanceiro(); }, 200); });

// ---------------------------------------------------------------- revendedores e comissões
let rvSel = null;               // revendedor aberto no detalhe
const rvMarcadas = new Set();   // comissões selecionadas
/** estado de uma comissão: paga · porpagar (cliente pagou) · aguarda (cliente ainda não pagou) */
const estadoCom = (c) => (c.commission_paid ? 'pagas' : c.paid ? 'porpagar' : 'aguarda');

function renderRevendedores() {
  if (S.erroRevend) {
    $('#rv-tabela').innerHTML = `<tr><td class="erro" style="white-space:normal">Não consegui ler os revendedores: ${esc(S.erroRevend)}. Confirma que correste <b>supabase/migrations/013_revendedores.sql</b>.</td></tr>`;
    $('#rv-kpis').innerHTML = '';
    return;
  }
  const ano = somaMeses(hojeISO(), -12);
  const tot = (arr) => arr.reduce((t, c) => t + Number(c.commission || 0), 0);
  const porPagar = S.comissoes.filter((c) => estadoCom(c) === 'porpagar');
  const pagas12 = S.comissoes.filter((c) => c.commission_paid && (c.commission_paid_at || c.payment_date) >= ano);
  const comRev = S.subs.filter((s) => s.reseller_id).length;
  $('#rv-kpis').innerHTML = `
    <div class="kpi bad"><div class="lbl">💸 Comissões por pagar</div><div class="val">${eur(tot(porPagar))}</div><div class="sub">${porPagar.length} comiss${porPagar.length === 1 ? 'ão' : 'ões'}</div></div>
    <div class="kpi"><div class="lbl">✅ Pagas (12 meses)</div><div class="val">${eur(tot(pagas12))}</div><div class="sub">${pagas12.length} comiss${pagas12.length === 1 ? 'ão' : 'ões'}</div></div>
    <div class="kpi"><div class="lbl">⏳ À espera do cliente</div><div class="val">${eur(tot(S.comissoes.filter((c) => estadoCom(c) === 'aguarda')))}</div><div class="sub">cliente ainda não pagou</div></div>
    <div class="kpi"><div class="lbl">🤝 Revendedores</div><div class="val">${S.revend.filter((r) => r.active).length}</div><div class="sub">${comRev} subscritores com revendedor</div></div>`;

  $('#rv-tabela').innerHTML = `<thead><tr><th>Revendedor</th><th>Contacto</th><th class="num">Subscritores</th><th class="num">Por pagar</th><th class="num">Pagas (12 meses)</th><th></th></tr></thead>
    <tbody>${S.revend.map((r) => {
      const c = S.comissoes.filter((x) => x.reseller_id === r.id);
      const pp = c.filter((x) => estadoCom(x) === 'porpagar');
      const pg = c.filter((x) => x.commission_paid && (x.commission_paid_at || x.payment_date) >= ano);
      const nSubs = S.subs.filter((s) => s.reseller_id === r.id).length;
      return `<tr class="${rvSel === r.id ? 'selecionado' : ''}">
        <td>${avatar(r.name)}<b>${esc(r.name)}</b>${r.active ? '' : ' <span class="badge cancelado">inativo</span>'}</td>
        <td>${esc(r.contact || '—')}</td>
        <td class="num">${nSubs}</td>
        <td class="num">${pp.length ? `<b style="color:var(--bad)">${eur(tot(pp))}</b> <span class="muted small">(${pp.length})</span>` : '—'}</td>
        <td class="num">${pg.length ? `${eur(tot(pg))} <span class="muted small">(${pg.length})</span>` : '—'}</td>
        <td><div class="acoes"><button class="btn sm${pp.length ? ' primary' : ''}" data-rv-ver="${r.id}">Comissões</button><button class="btn sm ghost" data-rv-editar="${r.id}">Editar</button></div></td></tr>`;
    }).join('') || '<tr><td colspan="6" class="vazio">Ainda sem revendedores. Adiciona o primeiro em baixo.</td></tr>'}</tbody>`;
  renderRvDetalhe();
}

function renderRvDetalhe() {
  const det = $('#rv-detalhe');
  const r = S.revend.find((x) => x.id === rvSel);
  if (!r) { det.classList.add('hidden'); return; }
  det.classList.remove('hidden');
  const filtro = $('#rv-filtro').value;
  const subPorId = new Map(S.subs.map((s) => [s.id, s]));
  const lista = S.comissoes.filter((c) => c.reseller_id === r.id && (filtro === 'todas' || estadoCom(c) === filtro));
  for (const id of [...rvMarcadas]) if (!lista.some((c) => c.id === id && estadoCom(c) === 'porpagar')) rvMarcadas.delete(id);
  const totSel = lista.filter((c) => rvMarcadas.has(c.id)).reduce((t, c) => t + Number(c.commission || 0), 0);
  renderRvClientes(r);
  $('#rv-det-titulo').innerHTML = `${avatar(r.name)}Comissões de ${esc(r.name)}${r.contact ? ` <span class="muted small">· ${esc(r.contact)}</span>` : ''}`;
  $('#rv-pagar-sel').disabled = rvMarcadas.size === 0;
  $('#rv-pagar-sel').textContent = rvMarcadas.size ? `Marcar ${rvMarcadas.size} como paga${rvMarcadas.size === 1 ? '' : 's'} (${eur(totSel)})` : 'Marcar selecionadas como pagas';
  const podeSel = lista.filter((c) => estadoCom(c) === 'porpagar');
  $('#rv-comissoes').innerHTML = `<thead><tr><th class="sel"><input type="checkbox" id="rv-sel-todas" ${podeSel.length && podeSel.every((c) => rvMarcadas.has(c.id)) ? 'checked' : ''} ${podeSel.length ? '' : 'disabled'}></th>
      <th>Pagamento do cliente</th><th>Subscritor</th><th>Período</th><th class="num">Value</th><th class="num">Comissão</th><th>Estado</th><th></th></tr></thead>
    <tbody>${lista.map((c) => {
      const s = subPorId.get(c.subscriber_id);
      const est = estadoCom(c);
      return `<tr class="${rvMarcadas.has(c.id) ? 'selecionado' : ''}"${estiloType(s?.type)}>
        <td class="sel">${est === 'porpagar' ? `<input type="checkbox" data-rv-sel="${c.id}" ${rvMarcadas.has(c.id) ? 'checked' : ''}>` : ''}</td>
        <td data-label="Pagamento do cliente">${fmtData(c.payment_date)}</td>
        <td class="c-id" data-label="Subscritor">${s ? `<span class="nome" data-editar="${s.id}">${chipType(s.type)} ${esc(s.code)}</span>${s.owner ? ' · ' + esc(s.owner) : ''}` : '—'}</td>
        <td data-label="Período">${fmtData(c.period_start)} → ${fmtData(c.period_end)}</td>
        <td class="num" data-label="Value">${eur(c.value)}</td>
        <td class="num" data-label="Comissão"><b>${eur(c.commission)}</b></td>
        <td data-label="Estado" class="c-com-estado">${est === 'pagas' ? `<span class="badge ativo">Paga ${fmtData(c.commission_paid_at)}</span>${c.commission_paid_method ? ` <span class="badge metodo">${esc(c.commission_paid_method)}</span>` : ''}${c.commission_paid_notes ? `<div class="com-nota" title="${esc(c.commission_paid_notes)}">📝 ${esc(c.commission_paid_notes)}</div>` : ''}` : est === 'porpagar' ? '<span class="badge desligado">Por pagar</span>' : '<span class="badge cancelado">Aguarda cliente</span>'}</td>
        <td class="c-acoes"><div class="acoes">${est === 'pagas' ? `<button class="btn sm ghost" data-rv-editar-pag="${c.id}">Editar pagamento</button>` : est === 'porpagar' ? `<button class="btn sm" data-rv-pagar="${c.id}">Marcar paga</button>` : ''}</div></td></tr>`;
    }).join('') || `<tr><td colspan="8" class="vazio">Sem comissões ${filtro === 'porpagar' ? 'por pagar 👌' : 'neste filtro'}.</td></tr>`}</tbody>`;
}

// Clientes associados ao revendedor (todos, mesmo com comissão 0)
function renderRvClientes(r) {
  const ordem = { em_atraso: 0, a_terminar: 1, ativo: 2, desligado: 3, arquivado: 4, cancelado: 5 };
  const cli = S.subs.filter((s) => s.reseller_id === r.id)
    .sort((a, b) => (ordem[a.status] ?? 9) - (ordem[b.status] ?? 9) || String(a.code).localeCompare(String(b.code), 'pt', { numeric: true }));
  const comCom = cli.filter((s) => Number(s.commission) > 0).length;
  $('#rv-cli-cnt').textContent = cli.length;
  const totAno = cli.filter((s) => LIGADOS.includes(s.status)).reduce((t, s) => t + Number(s.commission_year || 0), 0);
  $('#rv-clientes').innerHTML = `<thead><tr><th>ID</th><th>Owner</th><th>Type</th><th>Avença</th><th class="num">Value</th><th class="num">Comissão / período</th><th>Payment Due</th><th>Estado</th></tr></thead>
    <tbody>${cli.map((s) => `<tr${estiloType(s.type)}>
        <td class="c-id"><span class="nome" data-editar="${s.id}">${esc(s.code)}</span></td>
        <td class="c-owner" data-label="Owner">${s.owner ? avatar(s.owner) + esc(s.owner) : '—'}</td>
        <td data-label="Type">${chipType(s.type)}</td>
        <td data-label="Avença">${PER[s.periodicity]}</td>
        <td class="num" data-label="Value">${eur(s.value)}</td>
        <td class="num" data-label="Comissão / período">${Number(s.commission) > 0 ? `<b>${eur(s.commission)}</b>` : '<span class="muted">0,00 · sem comissão</span>'}</td>
        <td data-label="Payment Due">${fmtData(s.payment_due_date)}</td>
        <td class="c-estado" data-label="Estado">${badge(s.status)}</td></tr>`).join('')
      || '<tr><td colspan="8" class="vazio">Este revendedor ainda não tem clientes associados. Associa-os no Editar de cada subscritor.</td></tr>'}</tbody>
    ${cli.length ? `<tfoot><tr><td colspan="5">${cli.length} cliente${cli.length === 1 ? '' : 's'} · ${comCom} com comissão · ${cli.length - comCom} sem comissão</td><td class="num" title="Comissões por ano dos clientes ligados">${eur(totAno)} / ano</td><td colspan="2"></td></tr></tfoot>` : ''}`;
}

/** Registar (ou editar) o pagamento de uma ou mais comissões ao revendedor: data real, método e nota */
function abrirPagarComissoes(ids) {
  const lista = S.comissoes.filter((c) => ids.includes(c.id));
  if (!lista.length) return;
  const editar = lista.length === 1 && lista[0].commission_paid;
  const v = editar ? lista[0] : {};
  const tot = lista.reduce((t, c) => t + Number(c.commission || 0), 0);
  const r = S.revend.find((x) => x.id === lista[0].reseller_id);
  const metodos = [...new Set([...S.metodos, ...(v.commission_paid_method ? [v.commission_paid_method] : [])])];
  const subPorId = new Map(S.subs.map((s) => [s.id, s]));
  const resumo = lista.length === 1
    ? `Comissão de <b>${eur(tot)}</b> · ${esc(subPorId.get(lista[0].subscriber_id)?.code || '—')} · pagamento do cliente a ${fmtData(lista[0].payment_date)}`
    : `<b>${lista.length} comissões</b> · total <b>${eur(tot)}</b>`;
  const corpo = abrirModal(editar ? 'Editar pagamento da comissão' : 'Registar pagamento de comissão', `
    <div class="info">${r ? `${avatar(r.name)}<b>${esc(r.name)}</b> · ` : ''}${resumo}</div>
    <form class="form" id="form-com" style="margin-top:14px">
      <label>Paga em *<input name="data" type="date" required max="${hojeISO()}" value="${esc(v.commission_paid_at || hojeISO())}"></label>
      <label>Método de pagamento<select name="metodo"><option value="">— escolher —</option>${metodos.map((m) => `<option ${m === v.commission_paid_method ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
      <label class="full">Nota<textarea name="nota" rows="3" maxlength="1000" placeholder="Ex.: referência da transferência, quem confirmou, acerto de valores…">${esc(v.commission_paid_notes || '')}</textarea></label>
    </form>
    <p class="muted small">A data é a do pagamento real ao revendedor, não a de hoje.${lista.length > 1 ? ' A mesma data, método e nota ficam em todas as comissões selecionadas.' : ''}</p>
    <div class="row end">${editar ? '<button class="btn ghost danger" type="button" id="btn-com-desfazer">Marcar como não paga</button><span class="spacer"></span>' : ''}<button class="btn" type="button" data-close>Cancelar</button><button class="btn primary" type="button" id="btn-com-gravar">${editar ? 'Guardar' : lista.length > 1 ? `Marcar ${lista.length} como pagas` : 'Marcar como paga'}</button></div>`);
  const form = $('#form-com', corpo);
  $('#btn-com-gravar', corpo).addEventListener('click', async (e) => {
    if (!form.reportValidity()) return;
    const f = new FormData(form);
    const upd = { commission_paid: true, commission_paid_at: f.get('data'), commission_paid_method: f.get('metodo') || null, commission_paid_notes: (f.get('nota') || '').trim() || null };
    e.target.disabled = true;
    const { error } = await sb.from('renewals').update(upd).in('id', ids);
    if (error) { e.target.disabled = false; return toast('Erro: ' + error.message, true); }
    ids.forEach((id) => rvMarcadas.delete(id));
    fecharModal();
    toast(editar ? 'Pagamento da comissão atualizado.' : `${ids.length} comiss${ids.length === 1 ? 'ão marcada' : 'ões marcadas'} como paga${ids.length === 1 ? '' : 's'} (${fmtData(upd.commission_paid_at)}${upd.commission_paid_method ? ' · ' + upd.commission_paid_method : ''}).`);
    carregar();
  });
  $('#btn-com-desfazer', corpo)?.addEventListener('click', async () => {
    const ok = await confirmar('Marcar como não paga', `A comissão volta a ficar <b>por pagar</b> e perde a data, o método e a nota (ficam registados na auditoria).`, 'Marcar como não paga');
    if (!ok) return abrirPagarComissoes(ids);
    const { error } = await sb.from('renewals').update({ commission_paid: false }).in('id', ids);
    if (error) return toast('Erro: ' + error.message, true);
    toast('Comissão marcada como não paga.');
    carregar();
  });
}

$('#rv-tabela').addEventListener('click', (e) => {
  const v = e.target.closest('[data-rv-ver]'), ed = e.target.closest('[data-rv-editar]');
  if (v) { rvSel = rvSel === v.dataset.rvVer ? null : v.dataset.rvVer; rvMarcadas.clear(); renderRevendedores(); if (rvSel) $('#rv-detalhe').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  if (ed) abrirRevendedor(S.revend.find((r) => r.id === ed.dataset.rvEditar));
});
$('#rv-fechar').addEventListener('click', () => { rvSel = null; rvMarcadas.clear(); renderRevendedores(); });
$('#rv-extrato').addEventListener('click', () => { const r = S.revend.find((x) => x.id === rvSel); if (r) abrirExtrato(r); });

/** Extrato de comissões de um revendedor: texto para enviar (WhatsApp) e CSV */
function abrirExtrato(r) {
  const hoje = hojeISO(), ini = hoje.slice(0, 8) + '01';
  const ultimoDia = (d) => { const x = new Date(d.slice(0, 7) + '-01T12:00:00'); x.setMonth(x.getMonth() + 1, 0); return x.toISOString().slice(0, 10); };
  const mesPass = somaMeses(ini, -1);
  const PRESETS = {
    mes_passado: [mesPass, ultimoDia(mesPass), 'Mês passado'],
    este_mes: [ini, hoje, 'Este mês'],
    m3: [somaMeses(ini, -2), hoje, '3 meses'],
    m12: [somaMeses(ini, -11), hoje, '12 meses'],
    tudo: ['2000-01-01', hoje, 'Tudo'],
  };
  const corpo = abrirModal(`Extrato de comissões — ${r.name}`, `
    <div class="seg" role="group" aria-label="Período" id="ex-presets">${Object.entries(PRESETS).map(([k, v]) => `<button type="button" data-ex="${k}">${v[2]}</button>`).join('')}</div>
    <form class="form" id="form-ex" style="margin-top:12px">
      <label>De<input name="de" type="date" value="${PRESETS.mes_passado[0]}"></label>
      <label>Até<input name="ate" type="date" value="${PRESETS.mes_passado[1]}"></label>
      <label class="check full"><input type="checkbox" name="porpagar" checked> Incluir as comissões ainda por pagar</label>
      <label class="check full"><input type="checkbox" name="owner"> Incluir o nome do cliente (Owner)</label>
      <label class="check full"><input type="checkbox" name="notas"> Incluir as notas internas do pagamento</label>
    </form>
    <p class="muted small">"Pagas" são as comissões com data de pagamento dentro do período. As "por pagar" são todas as que estão em dívida hoje, de qualquer data.</p>
    <textarea id="ex-texto" rows="12" spellcheck="false"></textarea>
    <div class="row end"><button class="btn" type="button" data-close>Fechar</button><button class="btn ghost" type="button" id="ex-csv">Exportar CSV</button><button class="btn wa" type="button" id="ex-copiar">Copiar texto</button></div>`);
  const form = $('#form-ex', corpo), ta = $('#ex-texto', corpo);
  const subPorId = new Map(S.subs.map((s) => [s.id, s]));
  const dados = () => {
    const de = form.de.value || '0000-01-01', ate = form.ate.value || hoje;
    const minhas = S.comissoes.filter((c) => c.reseller_id === r.id);
    const pagas = minhas.filter((c) => c.commission_paid && c.commission_paid_at >= de && c.commission_paid_at <= ate)
      .sort((a, b) => a.commission_paid_at.localeCompare(b.commission_paid_at) || a.payment_date.localeCompare(b.payment_date));
    const porPagar = form.porpagar.checked ? minhas.filter((c) => estadoCom(c) === 'porpagar').sort((a, b) => a.payment_date.localeCompare(b.payment_date)) : [];
    return { de, ate, pagas, porPagar };
  };
  const quem = (c) => { const s = subPorId.get(c.subscriber_id); return s ? `${s.code}${form.owner.checked && s.owner ? ' (' + s.owner + ')' : ''}` : '—'; };
  const soma = (l) => l.reduce((t, c) => t + Number(c.commission || 0), 0);
  const gerar = () => {
    const { de, ate, pagas, porPagar } = dados();
    const periodo = de <= '2000-01-01' ? `até ${fmtData(ate)}` : `${fmtData(de)} a ${fmtData(ate)}`;
    const l = [`*Extrato de comissões — ${r.name}*`, `Período: ${periodo}`, ''];
    l.push(`*Pagas no período (${pagas.length}): ${eur(soma(pagas))}*`);
    if (!pagas.length) l.push('— nenhuma —');
    for (const c of pagas) {
      l.push(`• ${fmtData(c.commission_paid_at)} · ${quem(c)} · ${eur(c.commission)}${c.commission_paid_method ? ' · ' + c.commission_paid_method : ''}`);
      l.push(`   pagamento do cliente a ${fmtData(c.payment_date)} · período ${fmtData(c.period_start)} → ${fmtData(c.period_end)}`);
      if (form.notas.checked && c.commission_paid_notes) l.push(`   nota: ${c.commission_paid_notes}`);
    }
    if (form.porpagar.checked) {
      l.push('', `*Por pagar (${porPagar.length}): ${eur(soma(porPagar))}*`);
      if (!porPagar.length) l.push('— nada em dívida —');
      for (const c of porPagar) l.push(`• ${quem(c)} · ${eur(c.commission)} · cliente pagou a ${fmtData(c.payment_date)}`);
    }
    ta.value = l.join('\n');
    $$('#ex-presets button', corpo).forEach((b) => { const p = PRESETS[b.dataset.ex]; b.setAttribute('aria-pressed', String(p[0] === form.de.value && p[1] === form.ate.value)); });
  };
  $('#ex-presets', corpo).addEventListener('click', (e) => {
    const b = e.target.closest('[data-ex]'); if (!b) return;
    [form.de.value, form.ate.value] = PRESETS[b.dataset.ex]; gerar();
  });
  form.addEventListener('change', gerar);
  gerar();
  $('#ex-copiar', corpo).addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(ta.value); toast('Extrato copiado — cola no WhatsApp.'); }
    catch { ta.focus(); ta.select(); toast('Seleciona o texto e copia (Ctrl+C / partilhar).'); }
  });
  $('#ex-csv', corpo).addEventListener('click', () => {
    const { de, ate, pagas, porPagar } = dados();
    const cel = (v) => { const t = String(v ?? ''); return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const num = (v) => String(Number(v || 0).toFixed(2)).replace('.', ',');
    const cab = ['Revendedor', 'Estado', 'Paga em', 'Método', 'ID', ...(form.owner.checked ? ['Owner'] : []), 'Pagamento do cliente', 'Início', 'Fim', 'Value', 'Comissão', ...(form.notas.checked ? ['Nota'] : [])];
    const linha = (c, est) => { const s = subPorId.get(c.subscriber_id); return [r.name, est, est === 'Paga' ? fmtData(c.commission_paid_at) : '', est === 'Paga' ? c.commission_paid_method || '' : '', s?.code || '', ...(form.owner.checked ? [s?.owner || ''] : []), fmtData(c.payment_date), fmtData(c.period_start), fmtData(c.period_end), num(c.value), num(c.commission), ...(form.notas.checked ? [est === 'Paga' ? c.commission_paid_notes || '' : ''] : [])].map(cel).join(';'); };
    const linhas = [cab.join(';'), ...pagas.map((c) => linha(c, 'Paga')), ...porPagar.map((c) => linha(c, 'Por pagar'))];
    const blob = new Blob(['﻿' + linhas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    const slug = r.name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'revendedor';
    a.href = URL.createObjectURL(blob); a.download = `comissoes-${slug}-${de <= '2000-01-01' ? 'tudo' : de}-a-${ate}.csv`; a.click(); URL.revokeObjectURL(a.href);
  });
}
$('#rv-filtro').addEventListener('change', () => { rvMarcadas.clear(); renderRvDetalhe(); });
$('#rv-comissoes').addEventListener('change', (e) => {
  if (e.target.id === 'rv-sel-todas') {
    const lista = S.comissoes.filter((c) => c.reseller_id === rvSel && estadoCom(c) === 'porpagar');
    lista.forEach((c) => (e.target.checked ? rvMarcadas.add(c.id) : rvMarcadas.delete(c.id)));
  }
  const cb = e.target.closest('[data-rv-sel]');
  if (cb) cb.checked ? rvMarcadas.add(cb.dataset.rvSel) : rvMarcadas.delete(cb.dataset.rvSel);
  renderRvDetalhe();
});
$('#rv-comissoes').addEventListener('click', (e) => {
  const p = e.target.closest('[data-rv-pagar]'), d = e.target.closest('[data-rv-editar-pag]');
  if (p) abrirPagarComissoes([p.dataset.rvPagar]);
  if (d) abrirPagarComissoes([d.dataset.rvEditarPag]);
});
$('#rv-pagar-sel').addEventListener('click', () => { if (rvMarcadas.size) abrirPagarComissoes([...rvMarcadas]); });
$('#rv-add').addEventListener('click', async () => {
  const name = $('#rv-novo-nome').value.trim();
  if (!name) return toast('Indica o nome do revendedor.', true);
  const { error } = await sb.from('resellers').insert({ name, contact: $('#rv-novo-contacto').value.trim() || null });
  if (error) return toast(error.code === '23505' ? `Já existe um revendedor "${name}".` : 'Erro: ' + error.message, true);
  $('#rv-novo-nome').value = ''; $('#rv-novo-contacto').value = '';
  toast(`Revendedor ${name} adicionado.`);
  carregar();
});
function abrirRevendedor(r) {
  if (!r) return;
  const n = S.subs.filter((s) => s.reseller_id === r.id).length;
  const corpo = abrirModal(`Revendedor — ${r.name}`, `
    <form class="form" id="form-rv">
      <label>Nome *<input name="name" required value="${esc(r.name)}"></label>
      <label>Contacto<input name="contact" value="${esc(r.contact)}"></label>
      <label class="full">Notas<textarea name="notes">${esc(r.notes)}</textarea></label>
      <label class="check full"><input type="checkbox" name="active" ${r.active ? 'checked' : ''}> Ativo (aparece na escolha de revendedor dos subscritores)</label>
    </form>
    <div class="row"><button class="btn danger ghost" id="rv-apagar" type="button">Apagar</button><span class="spacer"></span><button class="btn" data-close type="button">Cancelar</button><button class="btn primary" id="rv-guardar" type="button">Guardar</button></div>`);
  const form = $('#form-rv', corpo);
  $('#rv-guardar', corpo).addEventListener('click', async () => {
    if (!form.reportValidity()) return;
    const f = new FormData(form);
    const { error } = await sb.from('resellers').update({ name: f.get('name').trim(), contact: f.get('contact').trim() || null, notes: f.get('notes').trim() || null, active: !!f.get('active') }).eq('id', r.id);
    if (error) return toast(error.code === '23505' ? 'Já existe um revendedor com esse nome.' : 'Erro: ' + error.message, true);
    fecharModal(); toast('Revendedor atualizado.'); carregar();
  });
  $('#rv-apagar', corpo).addEventListener('click', async () => {
    const ok = await confirmar('Apagar revendedor', `Apagar <b>${esc(r.name)}</b>? ${n ? `Os ${n} subscritores dele ficam sem revendedor e ` : ''}as comissões já registadas ficam sem revendedor associado.<br><span class="muted small">Se só deixou de trabalhar contigo, desmarca "Ativo" em vez de apagar.</span>`, 'Apagar');
    if (!ok) return abrirRevendedor(r);
    const { error } = await sb.from('resellers').delete().eq('id', r.id);
    if (error) return toast('Erro: ' + error.message, true);
    if (rvSel === r.id) rvSel = null;
    toast('Revendedor apagado.'); carregar();
  });
}

// ---------------------------------------------------------------- comparação com o ERP
// Liga cada linha do ERP ao subscritor pelo ID e compara a data com o Payment Due Date.
// IDs que começam por 00:1A: só comparação. Outros IDs: podem ser guardados como "Code" (erp_code).
const ERP = { cab: [], linhas: [], res: null, grupo: 'diferentes', sel: new Set(), sort: { campo: null, asc: true } };
// valores para ordenar a tabela do comparador
const ERP_ORD = {
  id: (x) => String(x.id).toLowerCase(),
  owner: (x) => String(x.s?.owner || '').toLowerCase(),
  estado: (x) => (x.s ? ESTADOS[x.s.status] : 'zz não existe'),
  due: (x) => x.s?.payment_due_date || '',
  data: (x) => x.data || '',
  dif: (x) => (x.dif ?? null),
  type: (x) => `${x.s?.type || ''}|${x.erpType || ''}`,
  code: (x) => String(x.erpCode || '').toLowerCase(),
  linha: (x) => Number(x.linhaFich || x.linha || 0),
};
const normId = (v) => String(v ?? '').trim().toUpperCase();
const ehMac1A = (id) => /^00[:\-]?1A/i.test(String(id).trim());

$('#erp-ficheiro').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const XLSX = await import(XLSX_URL);
    const wb = XLSX.read(await file.arrayBuffer(), { cellDates: true, raw: /\.csv$/i.test(file.name) })   // CSV: texto tal como está (datas dd/mm/aaaa, sem interpretação americana);
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '', raw: true });
    const [cab = [], ...linhas] = rows;
    ERP.cab = cab.map((x) => String(x).trim());
    ERP.linhas = linhas.filter((l) => l.some((v) => String(v).trim() !== ''));
    const cabN = ERP.cab.map(norm);
        const usados = new Set();
    const pega = (sin) => { for (const x of sin) { const i = cabN.findIndex((h, j) => !usados.has(j) && h === x); if (i >= 0) { usados.add(i); return i; } }
      for (const x of sin) { if (x.length < 3) continue; const i = cabN.findIndex((h, j) => !usados.has(j) && h.includes(x)); if (i >= 0) { usados.add(i); return i; } } return -1; };
    const iId = pega(['id', 'subscriber id', 'mac', 'equipamento', 'device', 'serial']);
    const iCode = pega(['code', 'codigo', 'erp code']);
    const iType = pega(['type', 'tipo']);
    const iData = pega(['paymentduedate', 'payment due date', 'due date', 'data', 'date', 'validade', 'expira', 'vencimento', 'fim', 'ate', 'expiry', 'expiration']);
    const opts = (sel, opcional) => `<option value="-1">${opcional ? '— não usar —' : '— escolher —'}</option>` + ERP.cab.map((c, i) => `<option value="${i}" ${i === sel ? 'selected' : ''}>${esc(c || `Coluna ${i + 1}`)}</option>`).join('');
    $('#erp-col-id').innerHTML = opts(iId);
    $('#erp-col-data').innerHTML = opts(iData);
    $('#erp-col-code').innerHTML = opts(iCode, true);
    $('#erp-col-type').innerHTML = opts(iType, true);
    ERP.nomeFich = file.name;
    $('#erp-info').textContent = `${ERP.linhas.length} linhas lidas de "${file.name}".`;
    $('#erp-mapa').classList.remove('hidden');
    $('#erp-resultado').classList.add('hidden');
  } catch (err) {
    toast('Não consegui ler o ficheiro: ' + err.message, true);
  }
});

$('#erp-comparar').addEventListener('click', () => {
  const iId = Number($('#erp-col-id').value), iData = Number($('#erp-col-data').value);
  const iCode = Number($('#erp-col-code').value), iType = Number($('#erp-col-type').value);
  if (iId < 0 || iData < 0) return toast('Escolhe a coluna do ID e a coluna da data.', true);
  const subs = new Map(S.subs.map((s) => [normId(s.code), s]));
  // 1) agrupar as linhas do ERP por ID
  const porId = new Map();   // id normalizado → [linhas]
  ERP.linhas.forEach((l, i) => {
    const idBruto = String(l[iId] ?? '').trim();
    if (!idBruto) return;
    const id = normId(idBruto);
    const linha = {
      id: idBruto, data: lerData(l[iData]), linhaFich: i + 2, mac: ehMac1A(idBruto),
      erpCode: iCode >= 0 ? String(l[iCode] ?? '').trim() : '',
      erpType: iType >= 0 ? String(l[iType] ?? '').trim() : '',
    };
    porId.set(id, [...(porId.get(id) || []), linha]);
  });
  const vistos = porId;
  const res = { diferentes: [], typeDif: [], multiType: [], soErp: [], soPlataforma: [], iguais: [], semData: [], duplicados: [], total: ERP.linhas.length, code: [] };
  // 2) comparar cada ID
  for (const [id, linhas] of porId) {
    const s = subs.get(id);
    const tipos = [...new Set(linhas.map((x) => x.erpType.toUpperCase()).filter(Boolean))];
    // Se o ID aparece mais de uma vez: com Types diferentes = duplicidade a rever no ERP; com o mesmo Type = repetido
    if (linhas.length > 1) {
      const item = { ...linhas[0], s, linhas, tipos };
      if (tipos.length > 1) res.multiType.push(item); else res.duplicados.push(item);
    }
    // linha usada na comparação: a do Type igual ao da plataforma (se houver), senão a primeira
    const linha = { ...((s && linhas.find((x) => x.erpType && x.erpType.toUpperCase() === String(s.type || '').toUpperCase())) || linhas[0]), s };
    if (!s) { res.soErp.push({ ...linha, linhas }); continue; }
    // Code: só para IDs que NÃO começam por 00:1A (sem coluna Code, usa o próprio ID)
    const codeGuardar = linha.mac ? '' : (iCode >= 0 ? linha.erpCode : linha.id);
    if (codeGuardar && (s.erp_code || '') !== codeGuardar) res.code.push({ ...linha, codeGuardar });
    const typeDif = iType >= 0 && linha.erpType && linha.erpType.toUpperCase() !== String(s.type || '').toUpperCase();
    if (typeDif) res.typeDif.push(linha);
    if (!linha.data) { res.semData.push(linha); continue; }
    if (linha.data !== s.payment_due_date) { linha.dif = s.payment_due_date ? diasEntre(s.payment_due_date, linha.data) : null; res.diferentes.push(linha); continue; }
    if (!typeDif && tipos.length <= 1) res.iguais.push(linha);
  }
  const inclArq = $('#erp-incl-arq').checked;
  res.soPlataforma = S.subs.filter((s) => !vistos.has(normId(s.code)) && (inclArq || (s.status !== 'cancelado' && s.status !== 'arquivado')))
    .map((s) => ({ id: s.code, s, data: null }));
  res.diferentes.sort((a, b) => Math.abs(b.dif ?? 1e9) - Math.abs(a.dif ?? 1e9));
  const grupoAntes = ERP.res ? ERP.grupo : null;   // ao comparar de novo, mantém o grupo que estava aberto
  ERP.res = res;
  ERP.quando = new Date();
  ERP.sel.clear();
  ERP.grupo = grupoAntes && ERP.manterGrupo ? grupoAntes : res.multiType.length ? 'multiType' : res.diferentes.length ? 'diferentes' : res.soErp.length ? 'soErp' : res.soPlataforma.length ? 'soPlataforma' : 'iguais';
  renderErp();
  $('#erp-resultado').classList.remove('hidden');
  if (!ERP.manterGrupo) $('#erp-resultado').scrollIntoView({ behavior: 'smooth', block: 'start' });
  ERP.manterGrupo = false;
});

const ERP_GRUPOS = {
  diferentes: { t: '📅 Datas diferentes', d: 'Existem nos dois lados, mas a data do ERP não é igual ao Payment Due Date.' },
  typeDif: { t: '🏷️ Type diferente', d: 'Existem nos dois lados, mas o Type do ERP não é igual ao da plataforma.' },
  multiType: { t: '🔀 Duplicado com Types diferentes', d: 'O mesmo ID aparece no ERP com Types diferentes (ex.: C e P) — duplicidade de registo a rever no ERP.' },
  soErp: { t: '➕ Só no ERP', d: 'IDs que estão no ERP e não existem na plataforma.' },
  soPlataforma: { t: '➖ Só na plataforma', d: 'Subscritores da plataforma que não aparecem no ficheiro do ERP.' },
  semData: { t: '❓ Data ilegível no ERP', d: 'O ID existe nos dois lados, mas a data do ERP está vazia ou num formato que não reconheço.' },
  duplicados: { t: '🔁 Repetidos no ERP', d: 'IDs que aparecem mais de uma vez no ficheiro do ERP com o mesmo Type (foi usada a primeira linha).' },
  iguais: { t: '✅ Certos', d: 'Existem nos dois lados, com a mesma data (e o mesmo Type, se comparado).' },
};

function renderErp() {
  const r = ERP.res;
  if (!r) return;
  $('#erp-quando').textContent = ` · ${ERP.nomeFich ? `"${ERP.nomeFich}" · ` : ''}comparado às ${ERP.quando.toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  const disc = contaDisc(r);
  const kpi = (cls, emo, lbl, val, sub) => `<div class="kpi ${cls}"><div class="kpi-topo"><span class="kpi-ico">${emo}</span><span class="lbl">${lbl}</span></div><div class="val">${val}</div><div class="sub">${sub}</div></div>`;
  $('#erp-kpis').innerHTML =
    kpi(disc ? 'bad' : 'ok', disc ? '⚠️' : '✅', 'Discrepâncias', disc, `${r.total} linhas no ERP · ${S.subs.length} na plataforma`) +
    kpi('warn', '📅', 'Datas diferentes', r.diferentes.length, (r.semData.length ? `+ ${r.semData.length} com data ilegível · ` : '') + `${r.typeDif.length} com Type diferente`) +
    kpi('late', '➕', 'Só no ERP', r.soErp.length, 'não existem na plataforma') +
    kpi('off', '➖', 'Só na plataforma', r.soPlataforma.length, $('#erp-incl-arq').checked ? 'inclui cancelados e arquivados' : 'sem cancelados nem arquivados') +
    kpi(r.multiType.length ? 'bad' : 'ok', '🔀', 'Duplicados no ERP', r.multiType.length, r.multiType.length ? 'mesmo ID com Types diferentes — rever no ERP' : 'nenhum ID com Types diferentes') +
    kpi('ok', '✅', 'Certos', r.iguais.length, 'data e Type iguais nos dois');

  // Code (IDs que não começam por 00:1A)
  const cc = $('#erp-code-card');
  if (r.code.length) {
    cc.classList.remove('hidden');
    cc.innerHTML = `<div class="card-head"><h2>🏷️ Code a guardar</h2><span class="muted">IDs que não começam por 00:1A</span></div>
      <p class="muted" style="margin:0 0 10px">${r.code.length} subscritor${r.code.length === 1 ? '' : 'es'} com um Code do ERP que ainda não está guardado (ou é diferente): ${r.code.slice(0, 8).map((x) => `<b>${esc(x.id)}</b> → ${esc(x.codeGuardar)}${x.s.erp_code ? ` <span class="muted small">(atual: ${esc(x.s.erp_code)})</span>` : ''}`).join(', ')}${r.code.length > 8 ? ` e mais ${r.code.length - 8}` : ''}.</p>
      <button class="btn primary" id="erp-guardar-code" type="button">Guardar Code em ${r.code.length} subscritor${r.code.length === 1 ? '' : 'es'}</button>`;
  } else cc.classList.add('hidden');

  $('#erp-grupos').innerHTML = Object.entries(ERP_GRUPOS).map(([k, g]) => `<button type="button" data-g="${k}" aria-pressed="${ERP.grupo === k}">${g.t} (${r[k].length})</button>`).join('');
  $('#erp-grupo-txt').textContent = ERP_GRUPOS[ERP.grupo].d;
  let lista = r[ERP.grupo];
  if (ERP.sort.campo && ERP_ORD[ERP.sort.campo]) {
    const f = ERP_ORD[ERP.sort.campo], dir = ERP.sort.asc ? 1 : -1;
    lista = [...lista].sort((a, b) => {
      const x = f(a), y = f(b);
      if (x === null && y === null) return 0;
      if (x === null) return 1;            // vazios sempre no fim
      if (y === null) return -1;
      if (typeof x === 'number') return (x - y) * dir;
      return String(x).localeCompare(String(y), 'pt', { numeric: true }) * dir;
    });
  }
  const comAcoes = ERP.grupo === 'soErp' || ERP.grupo === 'soPlataforma';
  const chave = (x) => (x.s ? x.s.id : 'erp:' + x.id);
  for (const k of [...ERP.sel]) if (!lista.some((x) => chave(x) === k)) ERP.sel.delete(k);
  const nSel = ERP.sel.size;
  const podeSelBarra = (x) => !(ERP.grupo === 'soPlataforma' && x.s?.status === 'arquivado');
  const barra = !comAcoes ? '' : ERP.grupo === 'soErp'
    ? `<div class="erp-barra"><span class="muted small">${nSel ? `${nSel} selecionado${nSel === 1 ? '' : 's'}` : 'Seleciona IDs para adicionar vários de uma vez, ou usa "Adicionar" em cada linha.'}</span>
        <button class="btn sm ghost" type="button" data-erp-acao="todos">${nSel && nSel === lista.length ? 'Limpar seleção' : 'Selecionar todos'}</button>
        <button class="btn sm primary" type="button" data-erp-acao="adicionar" ${nSel ? '' : 'disabled'}>➕ Adicionar ${nSel || ''} como subscritor${nSel === 1 ? '' : 'es'}</button></div>`
    : `<div class="erp-barra"><span class="muted small">${nSel ? `${nSel} selecionado${nSel === 1 ? '' : 's'}` : 'Seleciona subscritores para arquivar ou apagar vários de uma vez.'}</span>
        <button class="btn sm ghost" type="button" data-erp-acao="todos">${nSel && nSel === lista.filter(podeSelBarra).length ? 'Limpar seleção' : 'Selecionar todos'}</button>
        <button class="btn sm" type="button" data-erp-acao="arquivar" ${nSel ? '' : 'disabled'}>🗄️ Arquivar ${nSel || ''}</button>
        <button class="btn sm danger" type="button" data-erp-acao="apagar" ${nSel ? '' : 'disabled'}>Apagar ${nSel || ''}</button></div>`;
  $('#erp-acoes').innerHTML = barra;
  const linhaSub = (x) => x.s ? `<span class="nome" data-editar="${x.s.id}">${chipType(x.s.type)} ${esc(x.id)}</span>` : `<b>${esc(x.id)}</b>`;
  const difTxt = (x) => x.dif == null ? '<span class="muted">sem data na plataforma</span>' : `<b style="color:${x.dif > 0 ? 'var(--ok)' : 'var(--bad)'}">${x.dif > 0 ? '+' : ''}${x.dif} dias</b> <span class="muted small">${x.dif > 0 ? 'ERP mais tarde' : 'ERP mais cedo'}</span>`;
  const podeSel = (x) => comAcoes && !(ERP.grupo === 'soPlataforma' && x.s?.status === 'arquivado');
  $('#erp-tabela').innerHTML = `<thead><tr>${comAcoes ? `<th class="sel"><input type="checkbox" id="erp-sel-todos" ${lista.length && lista.filter(podeSel).every((x) => ERP.sel.has(chave(x))) ? 'checked' : ''}></th>` : ''}${[['id', 'ID'], ['owner', 'Owner'], ['estado', 'Estado'], ['due', 'Payment Due (plataforma)'], ['data', 'Data no ERP'], ['dif', 'Diferença'], ['type', 'Type (plataforma → ERP)'], ['code', 'Code ERP'], ['linha', 'Linha']]
      .map(([k, n]) => `<th data-esort="${k}" class="${ERP.sort.campo === k ? 'sorted' + (ERP.sort.asc ? ' asc' : '') : ''}" title="Ordenar por ${n}">${n}</th>`).join('')}${comAcoes ? '<th></th>' : ''}</tr></thead>
    <tbody>${lista.slice(0, 1000).map((x) => `<tr${x.s ? estiloType(x.s.type) : ''} class="${ERP.sel.has(chave(x)) ? 'selecionado' : ''}">
        ${comAcoes ? `<td class="sel">${podeSel(x) ? `<input type="checkbox" data-erp-sel="${esc(chave(x))}" ${ERP.sel.has(chave(x)) ? 'checked' : ''}>` : ''}</td>` : ''}
        <td class="c-id" data-label="ID">${linhaSub(x)}${x.s && !x.mac && x.s.erp_code && x.s.erp_code === (x.erpCode || x.id) ? ' <span class="badge ativo" title="Code já guardado">Code ✓</span>' : ''}</td>
        <td data-label="Owner">${x.s?.owner ? esc(x.s.owner) : '—'}</td>
        <td data-label="Estado">${x.s ? badge(x.s.status) : '<span class="badge desligado">não existe</span>'}</td>
        <td data-label="Payment Due (plataforma)">${x.s ? fmtData(x.s.payment_due_date) : '—'}</td>
        <td data-label="Data no ERP">${x.data ? fmtData(x.data) : (x.linhaFich ? '<span class="muted">ilegível</span>' : '—')}</td>
        <td data-label="Diferença">${ERP.grupo === 'diferentes' ? difTxt(x) : '—'}</td>
        <td data-label="Type (plataforma → ERP)">${ERP.grupo === 'multiType' || (ERP.grupo === 'duplicados' && x.linhas) ? `${x.s ? chipType(x.s.type) || '—' : '<span class="muted">não existe</span>'} → ${x.linhas.map((l) => `<span class="erp-dup ${x.s && l.erpType.toUpperCase() === String(x.s.type || '').toUpperCase() ? 'ok' : 'nok'}" title="Linha ${l.linhaFich}${l.data ? ' · ' + fmtData(l.data) : ''}${l.erpCode ? ' · Code ' + esc(l.erpCode) : ''}">${esc(l.erpType || '—')} <small>L${l.linhaFich}${l.data ? ' · ' + fmtData(l.data) : ''}</small></span>`).join(' ')}` : `${x.s ? chipType(x.s.type) || '—' : '—'}${x.erpType ? ` → ${x.s && x.erpType.toUpperCase() !== String(x.s.type || '').toUpperCase() ? `<b style="color:var(--bad)">${esc(x.erpType)}</b>` : esc(x.erpType)}` : ''}`}${x.linhas && x.linhas.length > 1 && ERP.grupo !== 'multiType' && ERP.grupo !== 'duplicados' ? ` <span class="badge cancelado" title="Este ID aparece ${x.linhas.length} vezes no ERP">×${x.linhas.length}</span>` : ''}</td>
        <td data-label="Code ERP">${x.erpCode ? esc(x.erpCode) : '—'}${x.mac && x.erpCode ? ' <span class="muted small">(ID 00:1A: não guardado)</span>' : ''}</td>
        <td data-label="Linha">${x.linhas && x.linhas.length > 1 ? x.linhas.map((l) => l.linhaFich).join(', ') : (x.linhaFich || x.linha || '—')}</td>
        ${comAcoes ? `<td class="c-acoes"><div class="acoes">${ERP.grupo === 'soErp'
          ? `<button class="btn sm" type="button" data-erp-add="${esc(x.id)}">➕ Adicionar</button>`
          : x.s.status === 'arquivado' ? '<span class="muted small">já arquivado</span>'
          : `<button class="btn sm ghost" type="button" data-erp-arq="${x.s.id}">Arquivar</button><button class="btn sm ghost danger" type="button" data-erp-del="${x.s.id}">Apagar</button>`}</div></td>` : ''}</tr>`).join('')
      || '<tr><td colspan="11" class="vazio">Nada neste grupo. 👌</td></tr>'}</tbody>`;
}

const ERP_DISC = ['diferentes', 'typeDif', 'multiType', 'soErp', 'soPlataforma', 'semData', 'duplicados'];
const contaDisc = (r) => ERP_DISC.reduce((t, k) => t + r[k].length, 0);
/** Volta a ler os dados da plataforma e refaz a comparação com o mesmo ficheiro do ERP */
async function recompararErp(recarregar = true) {
  if (!ERP.linhas.length) return;
  if (recarregar) await carregar();
  ERP.manterGrupo = true;
  $('#erp-comparar').click();
}
$('#erp-refresh').addEventListener('click', async (e) => {
  e.target.disabled = true;
  const totA = ERP.res ? contaDisc(ERP.res) : 0;
  await recompararErp();
  e.target.disabled = false;
  const totD = contaDisc(ERP.res);
  toast(totD < totA ? `Comparação atualizada: menos ${totA - totD} discrepância${totA - totD === 1 ? '' : 's'}. 👍` : `Comparação atualizada (${totD} discrepância${totD === 1 ? '' : 's'}).`);
});
$('#erp-novo-fich').addEventListener('click', () => {
  $('#erp-ficheiro').value = '';
  $('#erp-ficheiro').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('#erp-ficheiro').click();
});
$('#erp-limpar').addEventListener('click', async () => {
  if (!(await confirmar('Limpar comparação', 'Limpar o resultado e o ficheiro do ERP carregado? Não altera nenhum dado da plataforma.', 'Limpar'))) return;
  Object.assign(ERP, { cab: [], linhas: [], res: null, grupo: 'diferentes', nomeFich: null, manterGrupo: false });
  ERP.sel.clear();
  $('#erp-ficheiro').value = '';
  $('#erp-mapa').classList.add('hidden');
  $('#erp-resultado').classList.add('hidden');
  $('#erp-info').textContent = '';
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

$('#erp-grupos').addEventListener('click', (e) => {
  const b = e.target.closest('[data-g]');
  if (!b) return;
  ERP.grupo = b.dataset.g; ERP.sel.clear(); renderErp();
});

// ---------- ações: adicionar (só no ERP) / arquivar ou apagar (só na plataforma)
const typeConfigurado = (t) => (t && S.custos.some((c) => c.type.toUpperCase() === t.toUpperCase()) ? S.custos.find((c) => c.type.toUpperCase() === t.toUpperCase()).type : null);
function dadosNovoDoErp(x) {
  return {
    code: x.id,
    payment_due_date: x.data || null,
    type: typeConfigurado(x.erpType),
    erp_code: x.mac ? null : (x.erpCode || null),
    last_payment_date: null,
  };
}
$('#erp-tabela').addEventListener('change', (e) => {
  if (e.target.id === 'erp-sel-todos') {
    const lista = ERP.res[ERP.grupo].filter((x) => !(ERP.grupo === 'soPlataforma' && x.s?.status === 'arquivado'));
    lista.forEach((x) => { const k = x.s ? x.s.id : 'erp:' + x.id; e.target.checked ? ERP.sel.add(k) : ERP.sel.delete(k); });
  }
  const cb = e.target.closest('[data-erp-sel]');
  if (cb) cb.checked ? ERP.sel.add(cb.dataset.erpSel) : ERP.sel.delete(cb.dataset.erpSel);
  renderErp();
});
$('#erp-tabela').addEventListener('click', (e) => {
  const th = e.target.closest('th[data-esort]');
  if (th) {
    const k = th.dataset.esort;
    ERP.sort = { campo: k, asc: ERP.sort.campo === k ? !ERP.sort.asc : true };
    return renderErp();
  }
  const add = e.target.closest('[data-erp-add]'), arq = e.target.closest('[data-erp-arq]'), del = e.target.closest('[data-erp-del]');
  if (add) {
    const x = ERP.res.soErp.find((y) => y.id === add.dataset.erpAdd);
    if (x) abrirSub(null, { pref: dadosNovoDoErp(x) });
  }
  if (arq) erpArquivar([arq.dataset.erpArq]);
  if (del) erpApagar([del.dataset.erpDel]);
});
$('#erp-acoes').addEventListener('click', (e) => {
  const b = e.target.closest('[data-erp-acao]');
  if (!b) return;
  if (b.dataset.erpAcao === 'todos') {
    const lista = ERP.res[ERP.grupo].filter((x) => !(ERP.grupo === 'soPlataforma' && x.s?.status === 'arquivado'));
    const ks = lista.map((x) => (x.s ? x.s.id : 'erp:' + x.id));
    const todos = ks.length && ks.every((k) => ERP.sel.has(k));
    ks.forEach((k) => (todos ? ERP.sel.delete(k) : ERP.sel.add(k)));
    return renderErp();
  }
  const ids = [...ERP.sel];
  if (b.dataset.erpAcao === 'adicionar') erpAdicionar(ids.map((k) => ERP.res.soErp.find((x) => 'erp:' + x.id === k)).filter(Boolean));
  if (b.dataset.erpAcao === 'arquivar') erpArquivar(ids);
  if (b.dataset.erpAcao === 'apagar') erpApagar(ids);
});
async function erpAdicionar(linhas) {
  if (!linhas.length) return;
  const semType = linhas.filter((x) => x.erpType && !typeConfigurado(x.erpType)).length;
  const ok = await confirmar('Adicionar subscritores', `Criar <b>${linhas.length}</b> subscritor(es) a partir do ERP, com ID, Payment Due Date${linhas.some((x) => !x.mac && x.erpCode) ? ', Code' : ''} e Type?<br>
    <span class="muted small">Ficam semestrais e com Value 0 — completa depois no Editar.${semType ? ` ${semType} com Type não configurado ficam sem Type.` : ''}</span>`, 'Adicionar');
  if (!ok) return;
  const { error } = await sb.from('subscribers').insert(linhas.map(dadosNovoDoErp));
  if (error) return toast('Erro ao adicionar: ' + (error.code === '23505' ? 'algum destes IDs já existe.' : error.message), true);
  toast(`${linhas.length} subscritor(es) adicionado(s).`);
  await recompararErp();
}
async function erpArquivar(ids) {
  const alvo = S.subs.filter((s) => ids.includes(s.id));
  if (!alvo.length) return;
  const ok = await confirmar('Arquivar', `Arquivar <b>${alvo.length}</b> subscritor(es) que não existem no ERP? ${alvo.slice(0, 8).map((s) => `<b>${esc(s.code)}</b>`).join(', ')}${alvo.length > 8 ? '…' : ''}<br>
    <span class="muted small">O Payment Due Date fica vazio: saem das listas ativas, mantêm o histórico e podem ser reativados a qualquer altura.</span>`, 'Arquivar');
  if (!ok) return;
  const { error } = await sb.from('subscribers').update({ payment_due_date: null, keep_active: false, keep_active_until: null }).in('id', alvo.map((s) => s.id));
  if (error) return toast('Erro ao arquivar: ' + error.message, true);
  toast(`${alvo.length} subscritor(es) arquivado(s).`);
  await recompararErp();
}
async function erpApagar(ids) {
  const alvo = S.subs.filter((s) => ids.includes(s.id));
  if (!alvo.length) return;
  const ok = await confirmar('Apagar', `Apagar <b>${alvo.length}</b> subscritor(es) e todo o histórico de pagamentos? ${alvo.slice(0, 8).map((s) => `<b>${esc(s.code)}</b>`).join(', ')}${alvo.length > 8 ? '…' : ''}<br>
    <span class="muted small">Não pode ser desfeito (fica registado na Auditoria). Se só queres tirá-los das listas, usa <b>Arquivar</b>.</span>`, 'Apagar');
  if (!ok) return;
  const { error } = await sb.from('subscribers').delete().in('id', alvo.map((s) => s.id));
  if (error) return toast('Erro ao apagar: ' + error.message, true);
  toast(`${alvo.length} subscritor(es) apagado(s).`);
  await recompararErp();
}
document.addEventListener('click', async (e) => {
  if (!e.target.closest('#erp-guardar-code')) return;
  const alvo = ERP.res?.code || [];
  if (!alvo.length) return;
  const ok = await confirmar('Guardar Code', `Guardar o <b>Code</b> do ERP em <b>${alvo.length}</b> subscritor(es) (só IDs que não começam por 00:1A)? Fica registado na Auditoria.`, 'Guardar');
  if (!ok) return;
  e.target.disabled = true;
  let erros = 0;
  for (let i = 0; i < alvo.length; i += 20) {
    const lote = alvo.slice(i, i + 20);
    const rs = await Promise.all(lote.map((x) => sb.from('subscribers').update({ erp_code: x.codeGuardar }).eq('id', x.s.id)));
    erros += rs.filter((r) => r.error).length;
  }
  toast(erros ? `Code guardado com ${erros} erro(s). Confirma que correste a migração 015.` : `Code guardado em ${alvo.length} subscritor(es).`, !!erros);
  await recompararErp();
});
$('#erp-exportar').addEventListener('click', () => {
  const r = ERP.res;
  if (!r) return;
  const cel = (v) => { const t = String(v ?? ''); return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  const linhas = [['Grupo', 'ID', 'Owner', 'Estado', 'PaymentDueDate (plataforma)', 'Data ERP', 'Diferença (dias)', 'Type plataforma', 'Type ERP', 'Code plataforma', 'Code ERP', 'Linha no ficheiro'].join(';')];
  for (const k of ['multiType', 'diferentes', 'typeDif', 'semData', 'soErp', 'soPlataforma', 'duplicados']) {
    for (const x of r[k]) {
      const multi = (k === 'multiType' || k === 'duplicados') && x.linhas;
      linhas.push([ERP_GRUPOS[k].t.replace(/^\S+\s/, ''), x.id, x.s?.owner || '', x.s ? ESTADOS[x.s.status] : '',
        x.s ? fmtData(x.s.payment_due_date) : '', multi ? x.linhas.map((l) => (l.data ? fmtData(l.data) : '?')).join(' | ') : (x.data ? fmtData(x.data) : ''),
        x.dif ?? '', x.s?.type || '', multi ? x.linhas.map((l) => l.erpType || '?').join(' | ') : (x.erpType || ''),
        x.s?.erp_code || '', multi ? x.linhas.map((l) => l.erpCode || '?').join(' | ') : (x.erpCode || ''),
        multi ? x.linhas.map((l) => l.linhaFich).join(', ') : (x.linhaFich || x.linha || '')].map(cel).join(';'));
    }
  }
  const blob = new Blob(['\uFEFF' + linhas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = `discrepancias-erp-${hojeISO()}.csv`; a.click(); URL.revokeObjectURL(a.href);
});

// ---------------------------------------------------------------- calendário de vencimentos
let calMes = hojeISO().slice(0, 7), calDia = null;
function renderCalendario() {
  const [y, m] = calMes.split('-').map(Number);
  const primeiro = new Date(Date.UTC(y, m - 1, 1));
  const diasMes = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const offset = (primeiro.getUTCDay() + 6) % 7;   // segunda-feira primeiro
  const doMes = S.subs.filter((s) => s.payment_due_date && s.payment_due_date.slice(0, 7) === calMes && s.status !== 'cancelado');
  const porDia = new Map();
  for (const s of doMes) { const d = Number(s.payment_due_date.slice(8, 10)); porDia.set(d, [...(porDia.get(d) || []), s]); }
  const hoje = hojeISO();
  $('#cal-titulo').textContent = primeiro.toLocaleDateString('pt-PT', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  $('#cal-resumo').textContent = `${doMes.length} vencimento${doMes.length === 1 ? '' : 's'} · ${eur(doMes.reduce((t, s) => t + Number(s.value || 0), 0))}`;
  let html = ['Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb', 'Dom'].map((d) => `<div class="cal-sem">${d}</div>`).join('');
  html += '<div class="cal-vazio"></div>'.repeat(offset);
  for (let d = 1; d <= diasMes; d++) {
    const iso = `${calMes}-${String(d).padStart(2, '0')}`;
    const lista = porDia.get(d) || [];
    html += `<button type="button" class="cal-dia${iso === hoje ? ' hoje' : ''}${calDia === iso ? ' sel' : ''}${lista.length ? ' tem' : ''}" data-dia="${iso}">
      <span class="n">${d}</span>
      <span class="pts">${lista.slice(0, 4).map((s) => `<span class="pt"${estiloType(s.type)} title="${esc(s.code)}"><span class="lbl">${esc(s.code)}</span></span>`).join('')}${lista.length > 4 ? `<span class="mais">+${lista.length - 4}</span>` : ''}</span></button>`;
  }
  $('#cal-grelha').innerHTML = html;
  const sel = calDia && calDia.slice(0, 7) === calMes ? calDia : null;
  const lista = sel ? (porDia.get(Number(sel.slice(8, 10))) || []) : doMes.sort((a, b) => (a.payment_due_date < b.payment_due_date ? -1 : 1));
  $('#cal-lista-titulo').textContent = sel ? `Vencimentos a ${fmtData(sel)}` : 'Todos os vencimentos do mês';
  $('#cal-lista').innerHTML = lista.map((s) => `<div class="item"${estiloType(s.type)}>
      <div class="who"><b data-editar="${s.id}">${chipType(s.type)} ${esc(s.code)}${s.owner ? ' · ' + esc(s.owner) : ''}</b><span>${fmtData(s.payment_due_date)} · ${PER[s.periodicity]} · ${eur(s.value)}</span></div>
      <div class="dias">${badge(s.status)}</div>
      ${s.status === 'a_terminar' || s.status === 'em_atraso' ? botaoWA(s) : ''}<button class="btn sm" data-renovar="${s.id}">${s.status === 'arquivado' ? 'Reativar' : 'Renovar'}</button></div>`).join('')
    || '<p class="vazio">Sem vencimentos.</p>';
}
$('#cal-grelha').addEventListener('click', (e) => {
  const b = e.target.closest('[data-dia]');
  if (!b) return;
  calDia = calDia === b.dataset.dia ? null : b.dataset.dia;
  renderCalendario();
});
$('#cal-ant').addEventListener('click', () => { calMes = somaMeses(calMes + '-01', -1).slice(0, 7); calDia = null; renderCalendario(); });
$('#cal-seg').addEventListener('click', () => { calMes = somaMeses(calMes + '-01', 1).slice(0, 7); calDia = null; renderCalendario(); });
$('#cal-hoje').addEventListener('click', () => { calMes = hojeISO().slice(0, 7); calDia = hojeISO(); renderCalendario(); });

// ---------------------------------------------------------------- financeiro
let finPrev = lerLS('fin.previsao', 12);   // 3, 6 ou 12 meses
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-seg-prev] button');
  if (!b) return;
  finPrev = Number(b.dataset.p); gravarLS('fin.previsao', finPrev);
  renderFinanceiro();
});
let renovAberto = null;   // mês aberto no detalhe da taxa de renovação
document.addEventListener('click', (e) => {
  const tr = e.target.closest('[data-renov-mes]');
  if (!tr || e.target.closest('[data-aval],[data-editar]')) return;
  renovAberto = renovAberto === tr.dataset.renovMes ? null : tr.dataset.renovMes;
  renderFinanceiro();
});

/**
 * Taxa de renovação: cada fim de período (dos pagamentos registados e do PaymentDueDate atual)
 * nos últimos 12 meses, já passado, e o que aconteceu a seguir.
 *   tempo   = renovou até à data de fim · tarde = renovou depois · pendente = ainda ligado sem pagar · saiu
 */
function calcRenovacoes() {
  const hoje = hojeISO();
  const desde = somaMeses(hoje.slice(0, 8) + '01', -11);
  const subPorId = new Map(S.subs.map((s) => [s.id, s]));
  const porSub = new Map();
  for (const r of S.renovHist || []) { if (!porSub.has(r.subscriber_id)) porSub.set(r.subscriber_id, []); porSub.get(r.subscriber_id).push(r); }
  const eventos = [], vistos = new Set();
  const juntar = (s, fim, inicio) => {
    if (!fim || fim < desde || fim >= hoje) return;
    const k = s.id + '|' + fim;
    if (vistos.has(k)) return;
    vistos.add(k);
    const seguinte = (porSub.get(s.id) || []).filter((x) => x.period_end > fim && x.period_start > (inicio || '0000'))
      .sort((a, b) => a.period_start.localeCompare(b.period_start))[0];
    let res, quando = null;
    if (seguinte) { quando = seguinte.payment_date; res = quando <= fim ? 'tempo' : 'tarde'; }
    else if (s.payment_due_date && s.payment_due_date > fim) { quando = s.last_payment_date; res = !quando || quando <= fim ? 'tempo' : 'tarde'; }
    else res = SAIU.includes(s.status) ? 'saiu' : 'pendente';
    eventos.push({ s, fim, res, quando });
  };
  for (const [id, lista] of porSub) { const s = subPorId.get(id); if (s) lista.forEach((r) => juntar(s, r.period_end, r.period_start)); }
  for (const s of S.subs) juntar(s, s.payment_due_date, null);
  const meses = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(new Date().getFullYear(), new Date().getMonth() - i, 1);
    const chave = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const ev = eventos.filter((e) => e.fim.slice(0, 7) === chave);
    const c = { tempo: 0, tarde: 0, pendente: 0, saiu: 0 };
    ev.forEach((e) => { c[e.res] += 1; });
    meses.push({ chave, rot: d.toLocaleDateString('pt-PT', { month: 'short', year: '2-digit' }).replace('.', ''), ev, ...c, n: ev.length });
  }
  const tot = meses.reduce((a, m) => ({ tempo: a.tempo + m.tempo, tarde: a.tarde + m.tarde, pendente: a.pendente + m.pendente, saiu: a.saiu + m.saiu, n: a.n + m.n }), { tempo: 0, tarde: 0, pendente: 0, saiu: 0, n: 0 });
  const taxa = (x) => (x.tempo + x.tarde + x.saiu ? (x.tempo + x.tarde) / (x.tempo + x.tarde + x.saiu) : null);
  return { meses, tot, taxa };
}
let finPeriodoMetodos = (() => { try { return Number(JSON.parse(localStorage.getItem('fin.periodoMetodos'))) || 12; } catch { return 12; } })();   // 1, 6 ou 12 meses
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-seg-metodos] button');
  if (!b) return;
  finPeriodoMetodos = Number(b.dataset.p);
  try { localStorage.setItem('fin.periodoMetodos', JSON.stringify(finPeriodoMetodos)); } catch { /* */ }
  renderFinanceiro();
});
function renderFinanceiro() {
  const ligados = S.subs.filter((s) => LIGADOS.includes(s.status));
  const somaK = (arr, k) => arr.reduce((t, s) => t + Number(s[k] || 0), 0);
  const receitaM = somaK(ligados, 'value_year') / 12;
  const comissoesM = somaK(ligados, 'commission_year') / 12;
  const custosM = somaK(ligados, 'monthly_cost');
  const liquidoM = receitaM - comissoesM - custosM;
  const neg = (v) => (v < 0 ? ' style="color:var(--bad)"' : '');

  $('#fin-kpis').innerHTML = `
    <div class="kpi"><div class="lbl">Subscritores ligados</div><div class="val">${ligados.length}</div><div class="sub">inclui ${ligados.filter((s) => s.status === 'em_atraso').length} em atraso</div></div>
    <div class="kpi"><div class="lbl">Receita mensal</div><div class="val">${eur(receitaM)}</div><div class="sub">${eur(receitaM * 12)} por ano</div></div>
    <div class="kpi"><div class="lbl">Comissões mensais</div><div class="val">${eur(comissoesM)}</div><div class="sub">${eur(comissoesM * 12)} por ano</div></div>
    <div class="kpi"><div class="lbl">Custos mensais</div><div class="val">${eur(custosM)}</div><div class="sub">${eur(custosM * 12)} por ano</div></div>
    <div class="kpi"><div class="lbl">Lucro líquido mensal</div><div class="val"${neg(liquidoM)}>${eur(liquidoM)}</div><div class="sub">${eur(liquidoM * 12)} por ano</div></div>`;

  // ---- por Type
  const tipos = [...new Set(ligados.map((s) => s.type || '—'))].sort((a, b) => a.localeCompare(b, 'pt'));
  const linhasT = tipos.map((t) => {
    const g = ligados.filter((s) => (s.type || '—') === t);
    const r = somaK(g, 'value_year') / 12, c = somaK(g, 'commission_year') / 12, k = somaK(g, 'monthly_cost');
    return { t, n: g.length, unit: g[0]?.monthly_cost ?? 0, r, c, k, l: r - c - k, sem: g.some((s) => s.type && s.type_sem_custo) };
  });
  const tot = linhasT.reduce((a, x) => ({ n: a.n + x.n, r: a.r + x.r, c: a.c + x.c, k: a.k + x.k, l: a.l + x.l }), { n: 0, r: 0, c: 0, k: 0, l: 0 });
  $('#fin-types').innerHTML = `<thead><tr><th>Type</th><th class="num">Subscritores</th><th class="num">Custo unitário/mês</th><th class="num">Receita/mês</th><th class="num">Comissões/mês</th><th class="num">Custos/mês</th><th class="num">Lucro líquido/mês</th></tr></thead>
    <tbody>${linhasT.map((x) => `<tr${estiloType(x.t)}><td>${x.t === '—' ? '<b>—</b>' : chipType(x.t)}${x.sem ? ' <span title="Type sem custo definido em Configuração">⚠</span>' : ''}</td><td class="num">${x.n}</td><td class="num">${eur(x.unit)}</td>
      <td class="num">${eur(x.r)}</td><td class="num">${eur(x.c)}</td><td class="num">${eur(x.k)}</td><td class="num ${x.l < 0 ? 'neg' : ''}">${eur(x.l)}</td></tr>`).join('') || '<tr><td colspan="7" class="vazio">Sem subscritores ligados.</td></tr>'}</tbody>
    <tfoot><tr><td>Total</td><td class="num">${tot.n}</td><td></td><td class="num">${eur(tot.r)}</td><td class="num">${eur(tot.c)}</td><td class="num">${eur(tot.k)}</td><td class="num ${tot.l < 0 ? 'neg' : ''}">${eur(tot.l)}</td></tr></tfoot>`;

  // ---- previsão 12 meses (pelas datas de renovação)
  const hoje = new Date();
  const meses = [];
  for (let i = 0; i < finPrev; i++) {
    const d = new Date(hoje.getFullYear(), hoje.getMonth() + i, 1);
    meses.push({ chave: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, rot: d.toLocaleDateString('pt-PT', { month: 'short', year: '2-digit' }).replace('.', ''), n: 0, r: 0, c: 0, k: custosM });
  }
  const limite = meses[meses.length - 1].chave, primeiro = meses[0].chave;
  let atrasoR = 0, atrasoN = 0;
  for (const s of ligados) {
    let venc = s.payment_due_date;
    if (!venc) continue;
    while (venc.slice(0, 7) <= limite) {
      const m = meses.find((x) => x.chave === (venc.slice(0, 7) < primeiro ? primeiro : venc.slice(0, 7)));   // atrasados contam no mês atual
      m.n += 1; m.r += Number(s.value || 0); m.c += Number(s.commission || 0);
      if (venc < hojeISO()) { atrasoR += Number(s.value || 0); atrasoN += 1; }
      venc = proximoVenc(venc, s.periodicity);
    }
  }
  meses.forEach((m) => { m.l = m.r - m.c - m.k; });
  const max = Math.max(1, ...meses.map((m) => Math.abs(m.l)));
  $('#fin-meses').style.gridTemplateColumns = `repeat(${meses.length}, 1fr)`;
  $('#fin-meses').innerHTML = meses.map((m) => `<div class="mes" title="${m.rot}: líquido ${eur(m.l)}">
      <span class="v">${m.l ? Math.round(m.l).toLocaleString('pt-PT') : ''}</span>
      <div class="barra ${m.l < 0 ? 'neg' : ''}" style="height:${(Math.abs(m.l) / max) * 110}px"></div>
      <span class="m">${m.rot}</span></div>`).join('');
  const tp = meses.reduce((a, m) => ({ n: a.n + m.n, r: a.r + m.r, c: a.c + m.c, k: a.k + m.k, l: a.l + m.l }), { n: 0, r: 0, c: 0, k: 0, l: 0 });
  $('#fin-previsao').innerHTML = `<thead><tr><th>Mês</th><th class="num">Renovações</th><th class="num">A receber</th><th class="num">Comissões</th><th class="num">Custos</th><th class="num">Líquido</th></tr></thead>
    <tbody>${meses.map((m) => `<tr><td>${m.rot}</td><td class="num">${m.n}</td><td class="num">${eur(m.r)}</td><td class="num">${eur(m.c)}</td><td class="num">${eur(m.k)}</td><td class="num ${m.l < 0 ? 'neg' : ''}">${eur(m.l)}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td>${finPrev} meses</td><td class="num">${tp.n}</td><td class="num">${eur(tp.r)}</td><td class="num">${eur(tp.c)}</td><td class="num">${eur(tp.k)}</td><td class="num ${tp.l < 0 ? 'neg' : ''}">${eur(tp.l)}</td></tr></tfoot>`;
  $$('[data-seg-prev] button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.p) === finPrev)));
  $('#fin-prev-titulo').textContent = `Previsão dos próximos ${finPrev} meses`;
  // cenário ajustado: aplica a taxa de renovação dos últimos 12 meses às receitas e comissões
  const ren = calcRenovacoes();
  const taxa = ren.taxa(ren.tot);
  const ajust = taxa == null ? null : (tp.r - tp.c) * taxa - tp.k;
  $('#fin-prev-kpis').innerHTML = `
    <div class="kpi"><div class="lbl">A receber</div><div class="val">${eur(tp.r)}</div><div class="sub">${tp.n} renovaç${tp.n === 1 ? 'ão' : 'ões'}${atrasoN ? ` · inclui ${eur(atrasoR)} em atraso (${atrasoN})` : ''}</div></div>
    <div class="kpi"><div class="lbl">Comissões</div><div class="val">${eur(tp.c)}</div><div class="sub">a pagar aos revendedores</div></div>
    <div class="kpi"><div class="lbl">Custos</div><div class="val">${eur(tp.k)}</div><div class="sub">${eur(custosM)} por mês</div></div>
    <div class="kpi"><div class="lbl">Líquido (todos renovam)</div><div class="val"${neg(tp.l)}>${eur(tp.l)}</div><div class="sub">cenário otimista</div></div>
    <div class="kpi"><div class="lbl">Líquido ajustado</div><div class="val"${neg(ajust ?? 0)}>${ajust == null ? '—' : eur(ajust)}</div><div class="sub">${taxa == null ? 'ainda sem histórico de renovações' : `com a taxa de renovação de ${Math.round(taxa * 100)}%`}</div></div>`;
  renderRenovacoes(ren);

  // ---- por método de pagamento (só pagos; período escolhido: este mês / 6 / 12 meses)
  const mesAtual = hojeISO().slice(0, 7);
  const desdeMes = somaMeses(mesAtual + '-01', -(finPeriodoMetodos - 1)).slice(0, 7);
  const nomePeriodo = finPeriodoMetodos === 1
    ? new Date().toLocaleDateString('pt-PT', { month: 'long', year: 'numeric' })
    : `últimos ${finPeriodoMetodos} meses (desde ${new Date(desdeMes + '-01T12:00:00').toLocaleDateString('pt-PT', { month: 'long', year: 'numeric' })})`;
  $$('.fin-periodo-txt').forEach((el) => { el.textContent = `Pagamentos registados como pagos · ${nomePeriodo}`; });
  $$('[data-seg-metodos] button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.p) === finPeriodoMetodos)));
  const porM = new Map();
  for (const p of S.pagamentos) {
    if (!p.paid || String(p.payment_date).slice(0, 7) < desdeMes) continue;
    const k = p.payment_method || 'Sem método';
    const x = porM.get(k) || { n: 0, v: 0, c: 0, mes: 0 };
    x.n += 1; x.v += Number(p.value || 0); x.c += Number(p.commission || 0);
    if (String(p.payment_date).slice(0, 7) === mesAtual) x.mes += Number(p.value || 0);
    porM.set(k, x);
  }
  const ordem = [...S.metodos, 'Sem método'];
  const metodosL = [...porM.entries()].sort((a, b) => (ordem.indexOf(a[0]) + 1 || 99) - (ordem.indexOf(b[0]) + 1 || 99));
  const totM = metodosL.reduce((a, [, x]) => ({ n: a.n + x.n, v: a.v + x.v, c: a.c + x.c, mes: a.mes + x.mes }), { n: 0, v: 0, c: 0, mes: 0 });
  const pct = (v) => (totM.v ? Math.round((v / totM.v) * 100) + '%' : '—');
  $('#fin-metodos').innerHTML = `<thead><tr><th>Método</th><th class="num">Pagamentos</th><th class="num">Recebido</th><th class="num">% do total</th><th class="num">Comissões</th><th class="num">Recebido − comissões</th><th class="num">Este mês</th></tr></thead>
    <tbody>${metodosL.map(([k, x]) => `<tr><td><b>${esc(k)}</b></td><td class="num">${x.n}</td><td class="num">${eur(x.v)}</td><td class="num">${pct(x.v)}</td><td class="num">${eur(x.c)}</td><td class="num">${eur(x.v - x.c)}</td><td class="num">${x.mes ? eur(x.mes) : '—'}</td></tr>`).join('')
      || '<tr><td colspan="7" class="vazio">Ainda sem pagamentos registados.</td></tr>'}</tbody>
    <tfoot><tr><td>Total</td><td class="num">${totM.n}</td><td class="num">${eur(totM.v)}</td><td class="num">${totM.v ? '100%' : '—'}</td><td class="num">${eur(totM.c)}</td><td class="num">${eur(totM.v - totM.c)}</td><td class="num">${totM.mes ? eur(totM.mes) : '—'}</td></tr></tfoot>`;

  // ---- histórico de pagamentos registados
  const hist = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(hoje.getFullYear(), hoje.getMonth() - i, 1);
    hist.push({ chave: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, rot: d.toLocaleDateString('pt-PT', { month: 'short', year: '2-digit' }).replace('.', ''), n: 0, v: 0, c: 0, pend: 0 });
  }
  for (const p of S.pagamentos) {
    const h = hist.find((x) => x.chave === String(p.payment_date).slice(0, 7));
    if (!h) continue;
    if (p.paid) { h.n += 1; h.v += Number(p.value || 0); h.c += Number(p.commission || 0); } else h.pend += Number(p.value || 0);
  }
  graficoLinha($('#fin-graf-recebido'), hist.map((h) => ({ rot: h.rot, v: h.v, n: h.n })));
  barrasH($('#fin-graf-types'), linhasT.map((x) => ({ rot: x.t, v: x.l, cor: corType(x.t === '—' ? null : x.t), sub: `${x.n} subscritor${x.n === 1 ? '' : 'es'}` })), 'lucro líquido / mês');
  barrasH($('#fin-graf-metodos'), metodosL.map(([k, x]) => ({ rot: k, v: x.v, cor: k === 'Sem método' ? 'var(--off)' : `var(--cat-${(Math.max(0, S.metodos.indexOf(k)) % 8) + 1})`, sub: `${x.n} pagamento${x.n === 1 ? '' : 's'}` })), 'recebido no período');
  const th = hist.reduce((a, h) => ({ n: a.n + h.n, v: a.v + h.v, c: a.c + h.c, pend: a.pend + h.pend }), { n: 0, v: 0, c: 0, pend: 0 });
  $('#fin-historico').innerHTML = `<thead><tr><th>Mês</th><th class="num">Pagamentos</th><th class="num">Recebido</th><th class="num">Comissões</th><th class="num">Recebido − comissões</th><th class="num">Registado como não pago</th></tr></thead>
    <tbody>${hist.reverse().map((h) => `<tr><td>${h.rot}</td><td class="num">${h.n}</td><td class="num">${eur(h.v)}</td><td class="num">${eur(h.c)}</td><td class="num">${eur(h.v - h.c)}</td><td class="num">${h.pend ? eur(h.pend) : '—'}</td></tr>`).join('')}</tbody>
    <tfoot><tr><td>12 meses</td><td class="num">${th.n}</td><td class="num">${eur(th.v)}</td><td class="num">${eur(th.c)}</td><td class="num">${eur(th.v - th.c)}</td><td class="num">${th.pend ? eur(th.pend) : '—'}</td></tr></tfoot>`;
}

const RES = { tempo: ['Renovou a tempo', 'ok'], tarde: ['Renovou com atraso', 'tarde'], pendente: ['Em atraso, por decidir', 'pend'], saiu: ['Não renovou', 'saiu'] };
function renderRenovacoes(ren) {
  const { meses, tot, taxa } = ren;
  const pct = (x) => { const t = taxa(x); return t == null ? '—' : Math.round(t * 100) + '%'; };
  const t12 = taxa(tot);
  const ult3 = meses.slice(-3).reduce((a, m) => ({ tempo: a.tempo + m.tempo, tarde: a.tarde + m.tarde, saiu: a.saiu + m.saiu }), { tempo: 0, tarde: 0, saiu: 0 });
  const t3 = taxa(ult3);
  const tend = t12 != null && t3 != null ? (t3 - t12 > 0.02 ? ' · a subir ↗' : t12 - t3 > 0.02 ? ' · a descer ↘' : ' · estável') : '';
  const desde = somaMeses(hojeISO().slice(0, 8) + '01', -11);
  const saidas = S.subs.filter((s) => SAIU.includes(s.status) && (s.churn_reason || s.churn_rating) && (s.churn_at || s.payment_due_date || '') >= desde);
  const notas = saidas.filter((s) => s.churn_rating);
  const media = notas.length ? notas.reduce((t, s) => t + s.churn_rating, 0) / notas.length : null;
  const semResp = meses.flatMap((m) => m.ev).filter((e) => e.res === 'saiu' && !e.s.churn_reason && !e.s.churn_rating);
  $('#fin-renov-kpis').innerHTML = `
    <div class="kpi"><div class="lbl">Taxa de renovação (12 meses)</div><div class="val">${t12 == null ? '—' : Math.round(t12 * 100) + '%'}</div><div class="sub">${tot.tempo + tot.tarde} de ${tot.tempo + tot.tarde + tot.saiu} renovaram</div></div>
    <div class="kpi"><div class="lbl">Últimos 3 meses</div><div class="val">${t3 == null ? '—' : Math.round(t3 * 100) + '%'}</div><div class="sub">${t3 == null ? 'sem fins de período' : 'renovaram' + tend}</div></div>
    <div class="kpi"><div class="lbl">Renovaram com atraso</div><div class="val">${tot.tempo + tot.tarde ? Math.round((tot.tarde / (tot.tempo + tot.tarde)) * 100) + '%' : '—'}</div><div class="sub">${tot.tarde} depois da data de fim</div></div>
    <div class="kpi late"><div class="lbl">Por decidir</div><div class="val">${tot.pendente}</div><div class="sub">em atraso, ainda ligados</div></div>
    <div class="kpi bad"><div class="lbl">Não renovaram</div><div class="val">${tot.saiu}</div><div class="sub">${semResp.length ? `${semResp.length} sem avaliação registada` : 'todos com avaliação'}${media != null ? ` · média ${media.toFixed(1).replace('.', ',')} ★` : ''}</div></div>`;
  const barra = (m) => m.n ? `<div class="renov-barra" aria-hidden="true">${['tempo', 'tarde', 'pendente', 'saiu'].map((k) => m[k] ? `<i class="${RES[k][1]}" style="flex:${m[k]}"></i>` : '').join('')}</div>` : '';
  $('#fin-renov').innerHTML = `<thead><tr><th>Fim do período</th><th class="num">Terminaram</th><th class="num">A tempo</th><th class="num">Com atraso</th><th class="num">Por decidir</th><th class="num">Não renovaram</th><th class="num">Taxa</th><th class="renov-col-barra"></th></tr></thead>
    <tbody>${meses.slice().reverse().map((m) => `<tr class="${m.n ? 'clicavel' : ''}${renovAberto === m.chave ? ' selecionado' : ''}" ${m.n ? `data-renov-mes="${m.chave}" title="Ver quem terminou o período neste mês"` : ''}>
        <td>${m.n ? (renovAberto === m.chave ? '▾ ' : '▸ ') : ''}${m.rot}</td><td class="num">${m.n || '—'}</td><td class="num">${m.tempo || '—'}</td><td class="num">${m.tarde || '—'}</td><td class="num">${m.pendente || '—'}</td><td class="num">${m.saiu ? `<b style="color:var(--bad)">${m.saiu}</b>` : '—'}</td><td class="num"><b>${pct(m)}</b></td><td class="renov-col-barra">${barra(m)}</td></tr>
        ${renovAberto === m.chave ? `<tr class="renov-det"><td colspan="8"><div class="renov-lista">${m.ev.sort((a, b) => ['saiu', 'pendente', 'tarde', 'tempo'].indexOf(a.res) - ['saiu', 'pendente', 'tarde', 'tempo'].indexOf(b.res) || a.fim.localeCompare(b.fim)).map((e) => `<div class="renov-it">
            <span class="renov-pt ${RES[e.res][1]}"></span><span class="nome" data-editar="${e.s.id}">${chipType(e.s.type)} ${esc(e.s.code)}</span>${e.s.owner ? `<span class="muted">${esc(e.s.owner)}</span>` : ''}
            <span class="muted small">fim ${fmtData(e.fim)}${e.quando && e.res !== 'saiu' ? ` · pago ${fmtData(e.quando)}` : ''}</span><span class="renov-res">${RES[e.res][0]}</span>
            ${e.res === 'saiu' ? (e.s.churn_reason || e.s.churn_rating ? `<span class="small">${esc(e.s.churn_reason || '')}${e.s.churn_rating ? ` <span class="estrelas">${estrelas(e.s.churn_rating)}</span>` : ''}</span>` : '') + botaoAval(e.s) : ''}</div>`).join('')}</div></td></tr>` : ''}`).join('')}</tbody>
    <tfoot><tr><td>12 meses</td><td class="num">${tot.n}</td><td class="num">${tot.tempo}</td><td class="num">${tot.tarde}</td><td class="num">${tot.pendente}</td><td class="num">${tot.saiu}</td><td class="num">${pct(tot)}</td><td class="renov-col-barra"></td></tr></tfoot>`;
  // motivos de saída
  const porMotivo = new Map();
  for (const x of saidas) { const k = x.churn_reason || 'Sem motivo indicado'; const o = porMotivo.get(k) || { n: 0, notas: [] }; o.n += 1; if (x.churn_rating) o.notas.push(x.churn_rating); porMotivo.set(k, o); }
  const ordM = [...porMotivo.entries()].sort((a, b) => b[1].n - a[1].n);
  barrasH($('#fin-motivos'), ordM.map(([k, o], i) => ({ rot: k, v: o.n, cor: `var(--cat-${(i % 8) + 1})`, sub: o.notas.length ? `média ${(o.notas.reduce((a, b) => a + b, 0) / o.notas.length).toFixed(1).replace('.', ',')} ★` : '' })), 'saídas', { inteiro: true });
  if (!ordM.length) $('#fin-motivos').innerHTML = `<p class="vazio">Ainda sem respostas registadas. Usa o botão <b>Avaliação</b> nos desligados${semResp.length ? ` (${semResp.length} por pedir)` : ''}.</p>`;
}

// ---------------------------------------------------------------- lista
function filtrados() {
  const q = $('#f-pesquisa').value.trim().toLowerCase();
  const est = $('#f-estado').value, ow = $('#f-owner').value, ty = $('#f-type').value, hw = $('#f-hw').value, rv = $('#f-reseller').value;
  const { campo, asc } = S.sort;
  const numericos = ['value', 'commission', 'days_left', 'net_year'];
  return S.subs
    .filter((s) => (!est || (est === '__correntes' ? s.status !== 'cancelado' && s.status !== 'arquivado' : s.status === est)) && (!ow || s.owner === ow) && (!ty || s.type === ty) && (!hw || s.hw === hw)
      && (!rv || (rv === '__sem' ? !s.reseller_id : s.reseller_id === rv)))
    .filter((s) => !q || [s.code, s.erp_code, s.owner, s.type, s.hw, s.notes, s.reseller_name].some((v) => String(v ?? '').toLowerCase().includes(q)))
    .sort((a, b) => {
      let x = a[campo], y = b[campo];
      if (numericos.includes(campo)) { x = x ?? -1e9; y = y ?? -1e9; return (Number(x) - Number(y)) * (asc ? 1 : -1); }
      return String(x ?? '').localeCompare(String(y ?? ''), 'pt', { numeric: true }) * (asc ? 1 : -1);
    });
}

function renderLista() {
  const lista = filtrados();
  // limpa seleções de subscritores que já não existem
  for (const id of [...S.sel]) if (!S.subs.some((s) => s.id === id)) S.sel.delete(id);
  $('#tbody-clientes').innerHTML = lista.map((s) => `<tr class="${S.sel.has(s.id) ? 'selecionado' : ''}"${estiloType(s.type)}>
      <td class="sel"><input type="checkbox" data-sel="${s.id}" ${S.sel.has(s.id) ? 'checked' : ''}></td>
      <td class="c-id"><span class="nome" data-editar="${s.id}">${esc(s.code)}</span></td>
      <td class="col-code" data-label="Code">${s.erp_code ? esc(s.erp_code) : '<span class="muted">—</span>'}</td>
      <td class="c-owner" data-label="Owner">${s.owner ? avatar(s.owner) + esc(s.owner) : ''}</td>
      <td class="col-reseller" data-label="Revendedor">${esc(s.reseller_name || '—')}</td>
      <td class="c-type col-type" data-label="Type">${chipType(s.type)}</td>
      <td class="col-hw" data-label="HW">${esc(s.hw || '')}</td>
      <td class="col-periodicity" data-label="Avença">${PER[s.periodicity]}</td>
      <td class="num col-value" data-label="Value">${eur(s.value)}</td>
      <td class="num col-commission" data-label="Commission">${eur(s.commission)}</td>
      <td data-label="Lucro/ano" class="num col-net ${Number(s.net_year) < 0 ? 'neg' : ''}" title="custo ${eur(s.monthly_cost)}/mês${s.type_sem_custo && s.type ? ' — Type sem custo definido' : ''}">${eur(s.net_year)}${s.type_sem_custo && s.type ? ' ⚠' : ''}</td>
      <td class="col-last" data-label="Last Payment">${fmtData(s.last_payment_date)}</td>
      <td class="col-due" data-label="Payment Due">${fmtData(s.payment_due_date)}${barraProg(s)}</td>
      <td class="num col-dias" data-label="Dias">${s.status === 'cancelado' || s.days_left == null ? '—' : s.days_left}</td>
      <td class="c-estado" data-label="Estado">${badge(s.status)}</td>
      <td class="c-acoes"><div class="acoes">${s.status === 'a_terminar' || s.status === 'em_atraso' ? botaoWA(s) : ''}<button class="btn sm" data-renovar="${s.id}">${s.status === 'arquivado' ? 'Reativar' : 'Renovar'}</button><button class="btn sm ghost" data-editar="${s.id}">Editar</button></div></td>
    </tr>`).join('');
  $('#vazio-clientes').classList.toggle('hidden', lista.length > 0);
  const visSel = lista.filter((s) => S.sel.has(s.id)).length;
  $('#sel-todos').checked = lista.length > 0 && visSel === lista.length;
  $('#sel-todos').indeterminate = visSel > 0 && visSel < lista.length;
  $('#btn-apagar-sel').classList.toggle('hidden', S.sel.size === 0);
  $('#btn-apagar-sel').textContent = `Apagar selecionados (${S.sel.size})`;
  $$('.tabela th[data-sort]').forEach((th) => {
    th.classList.toggle('sorted', th.dataset.sort === S.sort.campo);
    th.classList.toggle('asc', th.dataset.sort === S.sort.campo && S.sort.asc);
  });
}

$('#tbody-clientes').addEventListener('change', (e) => {
  const cb = e.target.closest('[data-sel]');
  if (!cb) return;
  cb.checked ? S.sel.add(cb.dataset.sel) : S.sel.delete(cb.dataset.sel);
  renderLista();
});
$('#sel-todos').addEventListener('change', (e) => {
  const lista = filtrados();
  for (const s of lista) e.target.checked ? S.sel.add(s.id) : S.sel.delete(s.id);
  renderLista();
});
$('#btn-apagar-sel').addEventListener('click', async () => {
  const alvo = S.subs.filter((s) => S.sel.has(s.id));
  if (!alvo.length) return;
  const nomes = alvo.slice(0, 10).map((s) => `<b>${esc(s.code)}</b>`).join(', ') + (alvo.length > 10 ? ` e mais ${alvo.length - 10}` : '');
  const ok = await confirmar('Apagar subscritores',
    `Apagar <b>${alvo.length}</b> subscritor(es) e todo o histórico de pagamentos? ${nomes}.<br>Terás alguns segundos para desfazer.<br>
     <span class="muted small">Se só quiseres tirá-los dos ativos, apaga o PaymentDueDate (ficam arquivados) ou marca-os como cancelados.</span>`, 'Apagar');
  if (!ok) return;
  const ids = alvo.map((s) => s.id);
  S.sel.clear();
  comDesfazer(`${ids.length} subscritor(es) apagado(s).`,
    () => { S.subs = S.subs.filter((s) => !ids.includes(s.id)); renderPainel(); renderLista(); renderFinanceiro(); },
    async () => (await sb.from('subscribers').delete().in('id', ids)).error);
});

// ---------- escolher colunas visíveis (guardado no browser)
const COLUNAS = [['code', 'Code'], ['reseller', 'Revendedor'], ['type', 'Type'], ['hw', 'HW'], ['periodicity', 'Avença'], ['value', 'Value'],
  ['commission', 'Commission'], ['net', 'Lucro/ano'], ['last', 'Last Payment'], ['due', 'Payment Due'], ['dias', 'Dias']];
const COL_OCULTAS = new Set((() => { try { return JSON.parse(localStorage.getItem('subs.colunasOcultas')) || []; } catch { return []; } })());
function aplicarColunas() {
  const t = $('#tabela-subs');
  for (const [k] of COLUNAS) t.classList.toggle('esconde-' + k, COL_OCULTAS.has(k));
  $('#menu-colunas').innerHTML = `<p class="muted small" style="margin:0 0 6px">Colunas visíveis</p>` +
    COLUNAS.map(([k, n]) => `<label class="check"><input type="checkbox" data-col="${k}" ${COL_OCULTAS.has(k) ? '' : 'checked'}> ${n}</label>`).join('') +
    `<button class="btn sm ghost" type="button" data-col-todas>Mostrar todas</button>`;
}
$('#btn-colunas').addEventListener('click', (e) => {
  e.stopPropagation();
  const m = $('#menu-colunas'); m.classList.toggle('hidden');
  // abre para o lado onde há espaço
  m.style.left = '0'; m.style.right = 'auto';
  if (m.getBoundingClientRect().right > window.innerWidth - 8) { m.style.left = 'auto'; m.style.right = '0'; }
  $('#btn-colunas').setAttribute('aria-expanded', String(!m.classList.contains('hidden')));
});
$('#menu-colunas').addEventListener('click', (e) => e.stopPropagation());
$('#menu-colunas').addEventListener('change', (e) => {
  const k = e.target.dataset.col;
  if (!k) return;
  e.target.checked ? COL_OCULTAS.delete(k) : COL_OCULTAS.add(k);
  try { localStorage.setItem('subs.colunasOcultas', JSON.stringify([...COL_OCULTAS])); } catch { /* */ }
  aplicarColunas();
});
$('#menu-colunas').addEventListener('click', (e) => {
  if (!e.target.closest('[data-col-todas]')) return;
  COL_OCULTAS.clear();
  try { localStorage.removeItem('subs.colunasOcultas'); } catch { /* */ }
  aplicarColunas();
});
document.addEventListener('click', () => { $('#menu-colunas').classList.add('hidden'); $('#btn-colunas').setAttribute('aria-expanded', 'false'); });
aplicarColunas();

['#f-pesquisa', '#f-estado', '#f-owner', '#f-type', '#f-hw', '#f-reseller'].forEach((s) => $(s).addEventListener('input', renderLista));
$$('.tabela th[data-sort]').forEach((th) => th.addEventListener('click', () => {
  const campo = th.dataset.sort;
  S.sort = { campo, asc: S.sort.campo === campo ? !S.sort.asc : true };
  renderLista();
}));

document.addEventListener('click', (e) => {
  if (e.target.closest('#modal')) return;
  const r = e.target.closest('[data-renovar]');
  if (r) return abrirRenovar(r.dataset.renovar);
  const ed = e.target.closest('[data-editar]');
  if (ed) return abrirSub(ed.dataset.editar);
});
$('#btn-novo').addEventListener('click', () => abrirSub(null));

// ---------------------------------------------------------------- formulário
function campoHW(valor) {
  const opcoes = [...new Set([...HW_OPCOES, ...unicos('hw')])];
  if (!HW_OPCOES.length) {
    // Sem lista definida em config.js: texto com sugestões dos valores já usados
    return `<input name="hw" list="dl-hw" value="${esc(valor)}"><datalist id="dl-hw">${opcoes.map((o) => `<option value="${esc(o)}">`).join('')}</datalist>`;
  }
  if (valor && !opcoes.includes(valor)) opcoes.push(valor);
  return `<select name="hw"><option value="">—</option>${opcoes.map((o) => `<option ${o === valor ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
}
/** Lista de Types: só os configurados (Configuração → Types). Um valor antigo não configurado mantém-se, assinalado. */
function campoType(valor) {
  const conf = S.custos.map((c) => c.type).sort((a, b) => a.localeCompare(b, 'pt'));
  const antigo = valor && !conf.includes(valor);
  return `<select name="type">
      <option value="">— sem Type —</option>
      ${conf.map((o) => `<option value="${esc(o)}" ${o === valor ? 'selected' : ''}>${esc(o)}</option>`).join('')}
      ${antigo ? `<option value="${esc(valor)}" selected>${esc(valor)} (não configurado)</option>` : ''}
    </select>
    ${conf.length ? '' : '<small class="muted">Ainda não há Types configurados — cria-os em Configuração.</small>'}`;
}
const datalist = (id, campo) => `<datalist id="${id}">${unicos(campo).map((o) => `<option value="${esc(o)}">`).join('')}</datalist>`;

async function abrirSub(id, opc = {}) {
  const s = id ? S.subs.find((x) => x.id === id) : null;
  const v = s ?? { periodicity: 'semestral', value: '', commission: '', payment_due_date: proximoVenc(hojeISO(), 'semestral'), last_payment_date: hojeISO(), active: true, ...(opc.pref || {}) };

  const corpo = abrirModal(s ? titulo(s) : opc.pref ? 'Novo subscritor (a partir do ERP)' : 'Novo subscritor', `
    <form class="form" id="form-sub">
      <label>ID *<input name="code" required value="${esc(v.code)}"></label>
      <label>Code (ERP)<input name="erp_code" value="${esc(v.erp_code)}" placeholder="—"></label>
      <label>Owner<input name="owner" list="dl-owner" value="${esc(v.owner)}">${datalist('dl-owner', 'owner')}</label>
      <label>Type${campoType(v.type)}</label>
      <label>HW${campoHW(v.hw)}</label>
      <label>Revendedor (recebe a comissão)<select name="reseller_id"><option value="">— nenhum —</option>${S.revend.filter((r) => r.active || r.id === v.reseller_id).map((r) => `<option value="${r.id}" ${r.id === v.reseller_id ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}</select></label>
      <label>Avença<select name="periodicity">
        <option value="semestral" ${v.periodicity === 'semestral' ? 'selected' : ''}>Semestral</option>
        <option value="anual" ${v.periodicity === 'anual' ? 'selected' : ''}>Anual</option></select></label>
      <label>Value (por período)<input name="value" type="number" step="0.01" min="0" value="${esc(v.value)}"></label>
      <label>Commission (por período)<input name="commission" type="number" step="0.01" min="0" value="${esc(v.commission)}"></label>
      <label>Last Payment Date<input name="last_payment_date" type="date" value="${esc(v.last_payment_date)}"></label>
      <label>Payment Due Date<input name="payment_due_date" type="date" value="${esc(v.payment_due_date)}"></label>
      <label class="full">Notas<textarea name="notes">${esc(v.notes)}</textarea></label>
      <label class="check"><input type="checkbox" name="keep_active" ${v.keep_active ? 'checked' : ''}> Manter ligado mesmo com o pagamento em atraso</label>
      <label>… até (vazio = sem prazo)<input name="keep_active_until" type="date" value="${esc(v.keep_active_until)}"></label>
      ${s ? `<label class="check full"><input type="checkbox" name="cancelado" ${s.active ? '' : 'checked'}> Cancelado (deixa de contar e de aparecer nos avisos)</label>` : ''}
    </form>
    ${s && (SAIU.includes(s.status) || s.churn_reason || s.churn_rating) ? `<div class="saida-resumo">${resumoSaida(s)}<button class="btn sm wa" type="button" id="btn-aval-sub">Avaliação de saída</button></div>` : ''}
    ${s ? '<div class="hist-head"><h3>Histórico de pagamentos</h3><button class="btn sm" id="btn-add-pag" type="button">+ Adicionar pagamento</button></div><div id="linha-temporal" class="linha-temporal"></div><div id="historico" class="muted">A carregar…</div>' : ''}
    <div class="row">
      ${s ? '<button class="btn danger ghost" id="btn-apagar">Apagar</button><button class="btn ghost" id="btn-ver-audit">Ver auditoria</button>' : ''}
      <span class="spacer"></span>
      <button class="btn" data-close>Cancelar</button>
      <button class="btn primary" id="btn-guardar">Guardar</button>
    </div>`);

  const form = $('#form-sub', corpo);
  if (!s) {
    // Em subscritores novos, sugere o Payment Due a partir do Last Payment
    const sugerir = () => {
      if (form.last_payment_date.value) form.payment_due_date.value = proximoVenc(form.last_payment_date.value, form.periodicity.value);
    };
    form.last_payment_date.addEventListener('change', sugerir);
    form.periodicity.addEventListener('change', sugerir);
  }

  $('#btn-guardar', corpo).addEventListener('click', async () => {
    if (!form.reportValidity()) return;
    const f = new FormData(form);
    const t = (k) => (f.get(k) ?? '').toString().trim() || null;
    const reg = {
      code: t('code'),
      owner: t('owner'),
      erp_code: t('erp_code'),
      type: t('type'),
      hw: t('hw'),
      periodicity: f.get('periodicity'),
      value: Number(f.get('value')) || 0,
      commission: Number(f.get('commission')) || 0,
      last_payment_date: t('last_payment_date'),
      payment_due_date: t('payment_due_date'),
      notes: t('notes'),
      reseller_id: f.get('reseller_id') || null,
      keep_active: !!f.get('keep_active'),
      keep_active_until: f.get('keep_active') ? t('keep_active_until') : null,
    };
    if (s) reg.active = !f.get('cancelado');
    const cancelou = s && s.active && reg.active === false;
    if (cancelou && !s.churn_at) reg.churn_at = hojeISO();
    const { error } = s ? await sb.from('subscribers').update(reg).eq('id', s.id) : await sb.from('subscribers').insert(reg);
    if (error) {
      const msg = error.code === '23505' ? `Já existe um subscritor com o ID "${reg.code}".` : error.message;
      return toast('Erro ao guardar: ' + msg, true);
    }
    fecharModal();
    toast(s ? 'Subscritor atualizado.' : 'Subscritor criado.');
    await carregar();
    if (cancelou) { const n = S.subs.find((x) => x.id === s.id); if (n) abrirAvaliacao(n, { cancelou: true }); }
    if (opc.pref && ERP.res) await recompararErp(false);
  });

  if (!s) return;

  $('#btn-ver-audit', corpo).addEventListener('click', () => {
    fecharModal();
    $('#a-pesquisa').value = s.code;
    $('.tab[data-tab="auditoria"]').click();
  });

  $('#btn-apagar', corpo).addEventListener('click', async () => {
    const ok = await confirmar('Apagar subscritor', `Apagar <b>${esc(titulo(s))}</b> e todo o histórico? Terás alguns segundos para desfazer.<br><span class="muted small">Se apenas deixou de pagar, marca-o como cancelado em vez de apagar.</span>`, 'Apagar');
    if (!ok) return abrirSub(id);
    comDesfazer(`${s.code} apagado.`,
      () => { S.subs = S.subs.filter((x) => x.id !== s.id); renderPainel(); renderLista(); renderFinanceiro(); },
      async () => (await sb.from('subscribers').delete().eq('id', s.id)).error);
  });

  $('#btn-add-pag', corpo).addEventListener('click', () => abrirPagamento(s, null));
  $('#btn-aval-sub', corpo)?.addEventListener('click', () => abrirAvaliacao(s, { voltar: true }));
  const { data, error } = await sb.from('renewals').select('*').eq('subscriber_id', s.id).order('period_start', { ascending: false }).order('payment_date', { ascending: false });
  const h = $('#historico', corpo);
  if (!h) return;
  HIST = (data || []).filter((r) => r.id !== opc.esconderPag);
  if (error) h.textContent = 'Erro a carregar o histórico.';
  if (!error) desenharLinhaTemporal(s, $('#linha-temporal', corpo));
  if (error) { /* já tratado */ }
  else if (!HIST.length) h.textContent = 'Ainda sem pagamentos registados. Usa "+ Adicionar pagamento" para preencher o histórico.';
  else {
    h.classList.remove('muted');
    h.innerHTML = `<div class="scroll"><table class="tabela cartoes tabela-hist"><thead><tr><th>Data</th><th>Período</th><th class="num">Value</th><th class="num">Commission</th><th>Método</th><th>Pago</th><th>Notas</th><th></th></tr></thead><tbody>
      ${HIST.map((r) => `<tr><td data-label="Data">${fmtData(r.payment_date)}</td><td data-label="Período">${fmtData(r.period_start)} → ${fmtData(r.period_end)}</td>
        <td class="num" data-label="Value">${eur(r.value)}</td><td class="num" data-label="Commission">${eur(r.commission)}</td><td data-label="Método">${esc(r.payment_method || '—')}</td>
        <td data-label="Pago">${r.paid ? 'Sim' : '<span class="badge a_terminar">Não</span>'}</td><td data-label="Notas">${esc(r.notes || '')}</td>
        <td class="c-acoes"><div class="acoes">${r.paid ? `<button class="btn sm wa" type="button" data-obrigado-pag="${r.id}">Agradecer</button>` : ''}<button class="btn sm ghost" type="button" data-edit-pag="${r.id}">Editar</button><button class="btn sm ghost danger" type="button" data-del-pag="${r.id}">Apagar</button></div></td></tr>`).join('')}
    </tbody></table></div>`;
    h.addEventListener('click', async (e) => {
      const ed = e.target.closest('[data-edit-pag]'), del = e.target.closest('[data-del-pag]');
      if (ed) return abrirPagamento(s, HIST.find((r) => r.id === ed.dataset.editPag));
      const ob = e.target.closest('[data-obrigado-pag]');
      if (ob) return abrirObrigado(s, HIST.find((r) => r.id === ob.dataset.obrigadoPag), 'Agradecer');
      if (del) {
        const r = HIST.find((x) => x.id === del.dataset.delPag);
        const ok = await confirmar('Apagar pagamento', `Apagar o pagamento de <b>${fmtData(r.payment_date)}</b> (${fmtData(r.period_start)} → ${fmtData(r.period_end)}, ${eur(r.value)}) do histórico de <b>${esc(s.code)}</b>?<br><span class="muted small">O PaymentDueDate do subscritor não é alterado. Terás alguns segundos para desfazer.</span>`, 'Apagar');
        if (!ok) return abrirSub(s.id);
        comDesfazer('Pagamento apagado do histórico.',
          () => { HIST = HIST.filter((x) => x.id !== r.id); abrirSub(s.id, { esconderPag: r.id }); },
          async () => (await sb.from('renewals').delete().eq('id', r.id)).error);
      }
    });
  }
}
let HIST = [];

// ---------- linha temporal do histórico (blocos por período; buracos a vermelho)
function desenharLinhaTemporal(s, el) {
  if (!el) return;
  const hoje = hojeISO();
  const pers = HIST.map((r) => ({ a: r.period_start, b: r.period_end, r })).filter((x) => x.a && x.b && x.b > x.a).sort((x, y) => (x.a < y.a ? -1 : 1));
  if (!pers.length && !s.payment_due_date) { el.innerHTML = ''; return; }
  const ini0 = pers.length ? pers[0].a : somaMeses(s.payment_due_date, -mesesDe(s.periodicity));
  const fimMax = [hoje, s.payment_due_date, ...pers.map((x) => x.b)].filter(Boolean).sort().pop();
  const ini = somaMeses(ini0.slice(0, 8) + '01', 0), fim = somaMeses(fimMax.slice(0, 8) + '01', 1);
  const total = diasEntre(ini, fim) || 1;
  const pos = (d) => Math.max(0, Math.min(100, (diasEntre(ini, d) / total) * 100));
  // buracos: dias sem nenhum período, entre o primeiro pagamento e o PaymentDueDate (ou hoje)
  const limite = s.payment_due_date && s.payment_due_date < hoje ? s.payment_due_date : (s.payment_due_date || hoje);
  const buracos = [];
  let cob = pers.length ? pers[0].a : null;
  for (const x of pers) {
    if (cob && diasEntre(cob, x.a) > 1) buracos.push([cob, x.a]);
    if (!cob || x.b > cob) cob = x.b;
  }
  if (cob && limite && diasEntre(cob, limite) > 1) buracos.push([cob, limite]);
  const anos = [];
  for (let y = Number(ini.slice(0, 4)) + 1; `${y}-01-01` < fim; y++) anos.push(`${y}-01-01`);
  el.innerHTML = `
    <div class="lt-pista">
      ${anos.map((d) => `<span class="lt-ano" style="left:${pos(d)}%"><b>${d.slice(0, 4)}</b></span>`).join('')}
      ${buracos.map(([a, b]) => `<span class="lt-buraco" style="left:${pos(a)}%;width:${Math.max(0.6, pos(b) - pos(a))}%" title="Sem pagamento registado: ${fmtData(a)} → ${fmtData(b)} (${diasEntre(a, b)} dias)"></span>`).join('')}
      ${pers.map((x) => `<span class="lt-bloco ${x.r.paid ? 'pago' : 'npago'}" style="left:${pos(x.a)}%;width:${Math.max(0.6, pos(x.b) - pos(x.a))}%" title="${fmtData(x.a)} → ${fmtData(x.b)} · ${eur(x.r.value)}${x.r.payment_method ? ' · ' + esc(x.r.payment_method) : ''} · ${x.r.paid ? 'pago' : 'não pago'}"></span>`).join('')}
      <span class="lt-marca hoje" style="left:${pos(hoje)}%" title="Hoje"></span>
      ${s.payment_due_date ? `<span class="lt-marca due" style="left:${pos(s.payment_due_date)}%" title="PaymentDueDate ${fmtData(s.payment_due_date)}"></span>` : ''}
    </div>
    <div class="lt-eixo"><span>${fmtData(ini)}</span><span>${fmtData(fim)}</span></div>
    <div class="lt-legenda"><span><i class="pago"></i>pago</span><span><i class="npago"></i>não pago</span><span><i class="buraco"></i>sem pagamento registado${buracos.length ? ` (${buracos.length})` : ''}</span><span><i class="hoje"></i>hoje</span><span><i class="due"></i>PaymentDueDate</span></div>`;
}

// ---------------------------------------------------------------- histórico: adicionar / editar pagamento
function abrirPagamento(s, r) {
  const novo = !r;
  // Sugestão para um pagamento novo: o período imediatamente antes do pagamento mais antigo (ou do PaymentDueDate)
  const maisAntigo = HIST.length ? HIST.reduce((a, x) => (x.period_start < a ? x.period_start : a), HIST[0].period_start) : null;
  const fimSug = maisAntigo || s.payment_due_date || hojeISO();
  const iniSug = somaMeses(fimSug, -mesesDe(s.periodicity));
  const v = r ?? { payment_date: iniSug, period_start: iniSug, period_end: fimSug, value: s.value, commission: s.commission, paid: true, payment_method: '', notes: '', reseller_id: s.reseller_id, commission_paid: false, commission_paid_at: null };
  const metodos = [...new Set([...S.metodos, ...(v.payment_method ? [v.payment_method] : [])])];

  const corpo = abrirModal(`${novo ? 'Adicionar pagamento' : 'Editar pagamento'} — ${titulo(s)}`, `
    ${novo ? `<div class="info">Fica só no histórico: o PaymentDueDate atual (<b>${s.payment_due_date ? fmtData(s.payment_due_date) : 'sem data'}</b>) não muda, a não ser que marques a opção no fim.</div>` : ''}
    <form class="form" id="form-pag" style="margin-top:14px">
      <label>Data do pagamento *<input name="payment_date" type="date" required value="${esc(v.payment_date)}"></label>
      <label>Método de pagamento<select name="method"><option value="">— escolher —</option>${metodos.map((m) => `<option ${m === v.payment_method ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
      <label>Início do período *<input name="period_start" type="date" required value="${esc(v.period_start)}"></label>
      <label>Fim do período *<input name="period_end" type="date" required value="${esc(v.period_end)}"></label>
      <label>Value<input name="value" type="number" step="0.01" min="0" value="${esc(v.value)}"></label>
      <label>Commission<input name="commission" type="number" step="0.01" min="0" value="${esc(v.commission)}"></label>
      <label class="check full"><input type="checkbox" name="paid" ${v.paid ? 'checked' : ''}> Pago pelo cliente</label>
      <label>Revendedor<select name="reseller_id"><option value="">— nenhum —</option>${S.revend.map((x) => `<option value="${x.id}" ${x.id === v.reseller_id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
      <label class="check full"><input type="checkbox" name="commission_paid" ${v.commission_paid ? 'checked' : ''}> Comissão já paga ao revendedor</label>
      <label class="com-pag">Comissão paga em<input name="commission_paid_at" type="date" value="${esc(v.commission_paid ? v.commission_paid_at || '' : '')}"></label>
      <label class="com-pag">Método (comissão)<select name="commission_paid_method"><option value="">— escolher —</option>${[...new Set([...S.metodos, ...(v.commission_paid_method ? [v.commission_paid_method] : [])])].map((m) => `<option ${m === v.commission_paid_method ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
      <label class="full com-pag">Nota (comissão)<input name="commission_paid_notes" maxlength="1000" value="${esc(v.commission_paid_notes || '')}"></label>
      <label class="full">Notas<input name="notes" value="${esc(v.notes)}"></label>
      ${novo ? `<label class="check full"><input type="checkbox" name="atualizar_due"> Atualizar também o PaymentDueDate para o fim deste período</label>` : ''}
    </form>
    <div class="row end"><button class="btn" type="button" id="btn-voltar">Voltar</button><button class="btn primary" type="button" id="btn-gravar-pag">${novo ? 'Adicionar' : 'Guardar'}</button></div>`);

  const form = $('#form-pag', corpo);
  const comPag = () => $$('.com-pag', form).forEach((el) => el.classList.toggle('hidden', !form.commission_paid.checked));
  form.commission_paid.addEventListener('change', comPag); comPag();
  // ao mudar o início, sugere o fim conforme a avença (até ser alterado à mão)
  let fimManual = !novo;
  form.period_end.addEventListener('change', () => { fimManual = true; });
  form.period_start.addEventListener('change', () => {
    if (!fimManual && form.period_start.value) form.period_end.value = somaMeses(form.period_start.value, mesesDe(s.periodicity));
  });
  $('#btn-voltar', corpo).addEventListener('click', () => abrirSub(s.id));
  $('#btn-gravar-pag', corpo).addEventListener('click', async (e) => {
    if (!form.reportValidity()) return;
    const f = new FormData(form);
    if (f.get('period_end') <= f.get('period_start')) return toast('O fim do período tem de ser depois do início.', true);
    const reg = {
      payment_date: f.get('payment_date'),
      period_start: f.get('period_start'),
      period_end: f.get('period_end'),
      value: Number(f.get('value')) || 0,
      commission: Number(f.get('commission')) || 0,
      paid: !!f.get('paid'),
      payment_method: f.get('method') || null,
      reseller_id: f.get('reseller_id') || null,
      commission_paid: !!f.get('commission_paid'),
      commission_paid_at: f.get('commission_paid') ? (f.get('commission_paid_at') || hojeISO()) : null,
      commission_paid_method: f.get('commission_paid') ? (f.get('commission_paid_method') || null) : null,
      commission_paid_notes: f.get('commission_paid') ? ((f.get('commission_paid_notes') || '').trim() || null) : null,
      notes: (f.get('notes') || '').trim() || null,
    };
    e.target.disabled = true;
    const { error } = novo
      ? await sb.from('renewals').insert({ ...reg, subscriber_id: s.id })
      : await sb.from('renewals').update(reg).eq('id', r.id);
    if (error) { e.target.disabled = false; return toast('Erro ao gravar: ' + error.message, true); }
    if (novo && f.get('atualizar_due')) {
      const upd = { payment_due_date: reg.period_end };   // o LastPaymentDate é atualizado pela base de dados
      const { error: e2 } = await sb.from('subscribers').update(upd).eq('id', s.id);
      if (e2) toast('Pagamento gravado, mas não consegui atualizar o PaymentDueDate: ' + e2.message, true);
    }
    toast(novo ? 'Pagamento adicionado ao histórico.' : 'Pagamento atualizado.');
    await carregar();
    abrirSub(s.id);
  });
}

// ---------------------------------------------------------------- renovar
function abrirRenovar(id) {
  const s = S.subs.find((x) => x.id === id);
  if (!s) return;
  const hoje = hojeISO();
  // Desligado (sem data ou data passada) → novo período começa no dia do pagamento; senão mantém o ciclo
  const parado = s.status === 'desligado' || s.status === 'arquivado';
  const inicioAuto = () => (parado ? $('#form-renovar [name=payment_date]').value || hoje : s.payment_due_date);
  const corpo = abrirModal(`${s.status === 'arquivado' ? 'Reativar' : 'Renovar'} — ${titulo(s)}`, `
    <div class="info" id="renov-info"></div>
    <form class="form" id="form-renovar" style="margin-top:14px">
      <label class="full">Duração<select name="meses">
        <option value="">Período normal (${mesesDe(s.periodicity)} meses)</option>
        ${[12, 6, 3, 1].filter((m) => m !== mesesDe(s.periodicity)).map((m) => `<option value="${m}">Reforço de ${m} ${m === 1 ? 'mês' : 'meses'}</option>`).join('')}</select></label>
      <label>Value a cobrar (editável)<input name="value" type="number" step="0.01" min="0" value="${esc(s.value)}"></label>
      <label>Commission (editável)<input name="commission" type="number" step="0.01" min="0" value="${esc(s.commission)}"></label>
      <label>Método de pagamento<select name="method"><option value="">— escolher —</option>${S.metodos.map((m) => `<option>${esc(m)}</option>`).join('')}</select></label>
      <label>Data do pagamento<input name="payment_date" type="date" value="${hoje}"></label>
      <label>Início do novo período<input name="start" type="date" required></label>
      <label class="check full"><input type="checkbox" name="paid" checked> Já está pago</label>
      <label class="full">Notas<input name="notes" placeholder="Ex.: fatura, referência da transferência…"></label>
    </form>
    <div class="row end"><button class="btn" data-close>Cancelar</button><button class="btn primary" id="btn-ok">Confirmar renovação</button></div>`);
  const form = $('#form-renovar', corpo);
  let startManual = false, valorManual = false;
  const meses = () => Number(form.meses.value) || mesesDe(s.periodicity);
  const atualizar = () => {
    if (!startManual) form.start.value = inicioAuto();
    const novo = form.start.value ? somaMeses(form.start.value, meses()) : null;
    const dur = form.meses.value ? `Reforço de <b>${meses()} ${meses() === 1 ? 'mês' : 'meses'}</b>` : `Avença <b>${PER[s.periodicity].toLowerCase()}</b>`;
    $('#renov-info', corpo).innerHTML = `${dur}. Payment Due: <b>${s.payment_due_date ? fmtData(s.payment_due_date) : 'sem data'}</b> → <b>${novo ? fmtData(novo) : '—'}</b>` +
      (parado ? `<br><span class="muted small">Está ${s.status}, por isso o novo período começa na data do pagamento.</span>` : '') +
      (s.reseller_name ? `<br><span class="muted small">🤝 A comissão fica a dever a <b>${esc(s.reseller_name)}</b>.</span>` : '');
    return novo;
  };
  form.start.addEventListener('change', () => { startManual = true; atualizar(); });
  // Valores proporcionais à duração escolhida (até serem editados à mão)
  const arred = (v) => Math.round(v * 100) / 100;
  form.value.addEventListener('input', () => { valorManual = true; });
  form.commission.addEventListener('input', () => { valorManual = true; });
  form.meses.addEventListener('change', () => {
    if (!valorManual) {
      const f = meses() / mesesDe(s.periodicity);
      form.value.value = arred(Number(s.value) * f);
      form.commission.value = arred(Number(s.commission) * f);
    }
    atualizar();
  });
  form.payment_date.addEventListener('change', atualizar);
  atualizar();

  $('#btn-ok', corpo).addEventListener('click', async (e) => {
    if (!form.reportValidity()) return;
    e.target.disabled = true;
    const f = new FormData(form);
    const novo = atualizar();
    const { error } = await sb.rpc('renew_subscriber', {
      p_id: s.id,
      p_value: Number(f.get('value')) || 0,
      p_commission: Number(f.get('commission')) || 0,
      p_paid: !!f.get('paid'),
      p_notes: f.get('notes').trim() || null,
      p_payment_date: f.get('payment_date') || null,
      p_start: f.get('start'),
      p_months: form.meses.value ? Number(form.meses.value) : null,
      p_method: f.get('method') || null,
    });
    if (error) { e.target.disabled = false; return toast('Erro ao renovar: ' + error.message, true); }
    toast(`${s.code} renovado — próximo pagamento a ${fmtData(novo)}.`);
    carregar();
    if (f.get('paid')) abrirObrigado(s, { value: Number(f.get('value')) || 0, period_start: f.get('start'), period_end: novo, payment_date: f.get('payment_date'), payment_method: f.get('method') || '' }, 'Renovado');
    else fecharModal();
  });
}

// ---------------------------------------------------------------- exportar
$('#btn-exportar').addEventListener('click', () => {
  const cols = [
    ['ID', 'code'], ['Code', 'erp_code'], ['PaymentDueDate', 'payment_due_date'], ['LastPaymentDate', 'last_payment_date'], ['Value', 'value'],
    ['Commission', 'commission'], ['MonthlyCost', 'monthly_cost'], ['NetYear', 'net_year'], ['Owner', 'owner'], ['Reseller', 'reseller_name'], ['Type', 'type'], ['HW', 'hw'], ['Periodicity', 'periodicity'],
    ['Status', 'status'], ['DaysLeft', 'days_left'], ['Notes', 'notes'],
  ];
  const cel = (v) => {
    const t = String(v ?? '');
    return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const val = (s, k) => ['value', 'commission', 'monthly_cost', 'net_year'].includes(k) ? String(s[k]).replace('.', ',') : k.endsWith('_date') ? fmtData(s[k]).replace('—', '') : s[k];
  const linhas = [cols.map((c) => c[0]).join(';'), ...filtrados().map((s) => cols.map(([, k]) => cel(val(s, k))).join(';'))];
  const blob = new Blob(['﻿' + linhas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `subscritores-${hojeISO()}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
});

// ---------------------------------------------------------------- importar
const CAMPOS = [
  { k: 'code', rot: 'ID *', sin: ['id', 'code', 'codigo', 'subscriber id', 'n'] },
  { k: 'payment_due_date', rot: 'PaymentDueDate', sin: ['paymentduedate', 'payment due date', 'due date', 'pagamento ate', 'vencimento', 'proximo pagamento', 'due'] },
  { k: 'last_payment_date', rot: 'LastPaymentDate', sin: ['lastpaymentdate', 'last payment date', 'last payment', 'ultimo pagamento', 'data pagamento'] },
  { k: 'value', rot: 'Value', sin: ['value', 'valor', 'valor semestre', 'amount', 'preco'] },
  { k: 'commission', rot: 'Commission', sin: ['comission', 'commission', 'comissao'] },
  { k: 'owner', rot: 'Owner', sin: ['owner', 'dono', 'cliente', 'nome', 'responsavel'] },
  { k: 'reseller', rot: 'Revendedor', sin: ['reseller', 'revendedor', 'revenda', 'parceiro', 'agente'] },
  { k: 'type', rot: 'Type', sin: ['type', 'tipo', 'categoria'] },
  { k: 'hw', rot: 'HW', sin: ['hw', 'hardware', 'equipamento'] },
  { k: 'periodicity', rot: 'Periodicidade', sin: ['periodicity', 'periodicidade', 'avenca', 'periodo', 'frequencia'] },
  { k: 'notes', rot: 'Notas', sin: ['notes', 'notas', 'observacoes', 'obs', 'comentarios'] },
];
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

let IMP = { cab: [], linhas: [] };

// ---------- modelo / exemplo ----------
const MODELO_CAB = ['ID', 'PaymentDueDate', 'LastPaymentDate', 'Value', 'Comission', 'Owner', 'Reseller', 'Type', 'HW', 'Periodicity', 'Notes'];
function modeloLinhas() {
  const h = hojeISO();
  const ultimo1 = somaMeses(h, -2), ultimo2 = somaMeses(h, -5);
  return [
    ['EXEMPLO-1', proximoVenc(ultimo1, 'semestral'), ultimo1, 120, 12, 'Ana Silva', 'Zé Revenda', 'C', HW_OPCOES[0] || 'Router X1', 'semestral', ''],
    ['EXEMPLO-2', proximoVenc(ultimo2, 'anual'), ultimo2, 300, 30, 'Rui Costa', '', 'P', HW_OPCOES[1] || HW_OPCOES[0] || 'Box X2', 'anual', 'Paga por transferência'],
  ];
}
const XLSX_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs';

$('#tabela-exemplo').innerHTML = `<thead><tr>${MODELO_CAB.map((c) => `<th>${c}</th>`).join('')}</tr></thead>
  <tbody>${modeloLinhas().map((l) => `<tr>${l.map((v, i) => `<td>${esc(i === 1 || i === 2 ? fmtData(v) : (i === 3 || i === 4) ? String(v).replace('.', ',') : v)}</td>`).join('')}</tr>`).join('')}</tbody>`;

$('#btn-modelo').addEventListener('click', async () => {
  try {
    const XLSX = await import(XLSX_URL);
    const toDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d); };
    const dados = [MODELO_CAB, ...modeloLinhas().map((l) => l.map((v, i) => (i === 1 || i === 2) ? toDate(v) : v))];
    const ws = XLSX.utils.aoa_to_sheet(dados, { cellDates: true, dateNF: 'dd/mm/yyyy' });
    ws['!cols'] = [10, 16, 16, 10, 12, 18, 16, 10, 16, 12, 28].map((w) => ({ wch: w }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Subscritores');
    XLSX.writeFile(wb, 'modelo-subscritores.xlsx');
  } catch (err) {
    toast('Não consegui gerar o modelo: ' + err.message, true);
  }
});

$('#ficheiro').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const XLSX = await import(XLSX_URL);
    const wb = XLSX.read(await file.arrayBuffer(), { cellDates: true, raw: /\.csv$/i.test(file.name) })   // CSV: texto tal como está (datas dd/mm/aaaa, sem interpretação americana);
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
    const [cab = [], ...linhas] = rows;
    IMP = { cab: cab.map((x) => String(x).trim()), linhas: linhas.filter((l) => l.some((v) => String(v).trim() !== '')) };
    montarMapa();
  } catch (err) {
    toast('Não consegui ler o ficheiro: ' + err.message, true);
  }
});

function montarMapa() {
  const cabN = IMP.cab.map(norm);
  const usados = new Set();
  const auto = (campo) => {
    for (const s of campo.sin) { const i = cabN.findIndex((h, j) => !usados.has(j) && h === s); if (i >= 0) { usados.add(i); return i; } }
    for (const s of campo.sin) { if (s.length < 3) continue; const i = cabN.findIndex((h, j) => !usados.has(j) && h.includes(s)); if (i >= 0) { usados.add(i); return i; } }
    return -1;
  };
  // Primeiro todas as correspondências exatas, depois as parciais
  const sel = {};
  for (const campo of CAMPOS) {
    const i = cabN.findIndex((h, j) => !usados.has(j) && campo.sin.includes(h));
    if (i >= 0) { usados.add(i); sel[campo.k] = i; }
  }
  for (const campo of CAMPOS) if (sel[campo.k] === undefined) sel[campo.k] = auto(campo);

  $('#mapa-campos').innerHTML = CAMPOS.map((campo) => `<label>${campo.rot}<select data-campo="${campo.k}"><option value="-1">— ignorar —</option>
      ${IMP.cab.map((h, i) => `<option value="${i}" ${i === sel[campo.k] ? 'selected' : ''}>${esc(h || `Coluna ${i + 1}`)}</option>`).join('')}</select></label>`).join('');
  $$('#mapa-campos select').forEach((s) => s.addEventListener('change', previsualizar));
  $('#import-mapa').classList.remove('hidden');
  previsualizar();
}

function lerData(v) {
  if (v instanceof Date && !isNaN(v)) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    return isoUTC(new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000)); // nº de série Excel
  }
  const s = String(v ?? '').trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (m) {
    const y = m[3].length === 2 ? '20' + m[3] : m[3];
    return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  return null;
}
function lerValor(v) {
  if (typeof v === 'number') return v;
  let s = String(v ?? '').replace(/[^\d,.-]/g, '');
  if (!s) return 0;
  if (s.includes(',') && s.includes('.')) s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (s.includes(',')) s = s.replace(',', '.');
  const n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}
function lerPeriodicidade(v) {
  const s = norm(v);
  if (!s) return 'semestral';
  return /anu|year|12|annual/.test(s) ? 'anual' : 'semestral';
}

function converter() {
  const mapa = Object.fromEntries($$('#mapa-campos select').map((s) => [s.dataset.campo, Number(s.value)]));
  const get = (l, k) => (mapa[k] >= 0 ? l[mapa[k]] : '');
  const txt = (l, k) => String(get(l, k) ?? '').trim() || null;
  const porCodigo = new Map(), erros = [];
  IMP.linhas.forEach((l, i) => {
    const code = txt(l, 'code');
    const periodicity = lerPeriodicidade(get(l, 'periodicity'));
    const last = lerData(get(l, 'last_payment_date'));
    let due = lerData(get(l, 'payment_due_date'));
    if (!due && last) due = proximoVenc(last, periodicity);
    if (!code) return erros.push(`Linha ${i + 2}: sem ID`);
    porCodigo.set(code, { // IDs repetidos: fica a última linha
      code,
      payment_due_date: due || null,
      last_payment_date: last,
      value: lerValor(get(l, 'value')),
      commission: lerValor(get(l, 'commission')),
      owner: txt(l, 'owner'),
      _reseller: txt(l, 'reseller'),
      type: txt(l, 'type'),
      hw: txt(l, 'hw'),
      periodicity,
      notes: txt(l, 'notes'),
    });
  });
  return { ok: [...porCodigo.values()], erros };
}

function previsualizar() {
  const { ok, erros } = converter();
  const cols = [['ID', 'code'], ['PaymentDue', 'payment_due_date'], ['LastPayment', 'last_payment_date'], ['Value', 'value'], ['Commission', 'commission'], ['Owner', 'owner'], ['Reseller', 'reseller_name'], ['Type', 'type'], ['HW', 'hw'], ['Avença', 'periodicity']];
  const fmt = (r, k) => (k === 'value' || k === 'commission') ? eur(r[k]) : k.endsWith('_date') ? fmtData(r[k]) : r[k] ?? '';
  $('#preview').innerHTML = `<thead><tr>${cols.map(([h]) => `<th>${h}</th>`).join('')}</tr></thead>
    <tbody>${ok.slice(0, 8).map((r) => `<tr>${cols.map(([, k]) => `<td>${esc(fmt(r, k))}</td>`).join('')}</tr>`).join('')}</tbody>`;
  const existentes = ok.filter((r) => S.subs.some((s) => s.code === r.code)).length;
  $('#import-info').innerHTML = `${ok.length} subscritor(es) prontos${existentes ? ` (${existentes} já existem e serão atualizados)` : ''}` +
    (erros.length ? ` · <span class="erro">${erros.length} linha(s) ignorada(s)</span> <span class="small" title="${esc(erros.join('\n'))}">(passa o rato para ver)</span>` : '');
  $('#btn-importar').disabled = ok.length === 0;
}

$('#btn-importar').addEventListener('click', async (e) => {
  const { ok } = converter();
  if (!ok.length) return;
  if (!(await confirmar('Importar', `Importar <b>${ok.length}</b> subscritor(es)? Os que já existem (mesmo ID) são atualizados com os dados da folha.`, 'Importar'))) return;
  e.target.disabled = true;
  // Revendedores: associa pelo nome e cria os que ainda não existem
  const nomes = [...new Set(ok.map((r) => r._reseller).filter(Boolean))];
  const porNome = new Map(S.revend.map((r) => [r.name.toLowerCase(), r.id]));
  const novos = nomes.filter((n) => !porNome.has(n.toLowerCase()));
  if (novos.length) {
    const { data: criados, error: eR } = await sb.from('resellers').insert(novos.map((name) => ({ name }))).select('id,name');
    if (eR) { e.target.disabled = false; return toast('Erro a criar revendedores: ' + eR.message, true); }
    criados.forEach((r) => porNome.set(r.name.toLowerCase(), r.id));
  }
  const temColRev = Number($('#mapa-campos select[data-campo="reseller"]').value) >= 0;
  const linhas = ok.map(({ _reseller, ...r }) => (temColRev ? { ...r, reseller_id: _reseller ? porNome.get(_reseller.toLowerCase()) : null } : r));
  for (let i = 0; i < linhas.length; i += 200) {
    const { error } = await sb.from('subscribers').upsert(linhas.slice(i, i + 200), { onConflict: 'code' });
    if (error) { e.target.disabled = false; return toast(`Erro a importar (a partir do nº ${i + 1}): ${error.message}`, true); }
  }
  toast(`${ok.length} subscritor(es) importados.`);
  $('#import-mapa').classList.add('hidden');
  $('#ficheiro').value = '';
  await carregar();
  $('.tab[data-tab="clientes"]').click();
});

// ---------------------------------------------------------------- configuração: custos por Type
function renderConfig() {
  renderMetodos();
  if (document.activeElement !== $('#wa-template')) { $('#wa-template').value = S.waTemplate; previewWA(); }
  if (document.activeElement !== $('#ob-template')) { $('#ob-template').value = S.waObrigado; previewObrigado(); }
  if (document.activeElement !== $('#fb-template')) { $('#fb-template').value = S.fbTemplate; previewFb(); }
  const cont = (t) => S.subs.filter((s) => s.type === t).length;
  if (S.erroCustos) {
    $('#tabela-custos tbody').innerHTML = `<tr><td colspan="4" class="erro" style="white-space:normal">Não consegui ler os custos: ${esc(S.erroCustos)}.<br>
      Confirma que correste <b>supabase/migrations/004_custos_type.sql</b> no SQL Editor do Supabase.</td></tr>`;
    $('#aviso-tipos').innerHTML = '';
    return;
  }
  $('#tabela-custos tbody').innerHTML = S.custos.map((c) => `<tr${estiloType(c.type)}>
      <td>${chipType(c.type)} <input type="color" value="${esc(c.color && /^#[0-9a-f]{6}$/i.test(c.color) ? c.color : '#888888')}" data-cor="${esc(c.type)}" title="Cor do Type ${esc(c.type)}" style="vertical-align:middle;margin-left:6px"></td>
      <td class="num"><input type="number" step="0.01" min="0" value="${esc(c.monthly_cost)}" data-custo="${esc(c.type)}" style="max-width:110px;text-align:right"></td>
      <td class="num">${cont(c.type)}</td>
      <td><div class="acoes"><button class="btn sm" data-guardar-custo="${esc(c.type)}">Guardar</button><button class="btn sm ghost danger" data-apagar-custo="${esc(c.type)}">Apagar</button></div></td>
    </tr>`).join('') || '<tr><td colspan="4" class="vazio">Sem custos definidos.</td></tr>';
  const semCusto = unicos('type').filter((t) => !S.custos.some((c) => c.type === t));
  $('#aviso-tipos').innerHTML = semCusto.length
    ? `⚠ Types usados sem custo definido (contam como 0): <b>${semCusto.map(esc).join(', ')}</b>`
    : '';
}

$('#tabela-custos').addEventListener('click', async (e) => {
  const g = e.target.closest('[data-guardar-custo]');
  const d = e.target.closest('[data-apagar-custo]');
  if (g) {
    const type = g.dataset.guardarCusto;
    const v = Number($(`[data-custo="${CSS.escape(type)}"]`).value);
    if (!(v >= 0)) return toast('Valor inválido.', true);
    const cor = $(`[data-cor="${CSS.escape(type)}"]`).value;
    const { error } = await sb.from('type_costs').update({ monthly_cost: v, color: cor, updated_at: new Date().toISOString() }).eq('type', type);
    if (error) return toast('Erro ao guardar: ' + error.message, true);
    toast(`Type ${type} atualizado.`);
    carregar();
  } else if (d) {
    const type = d.dataset.apagarCusto;
    if (!(await confirmar('Apagar custo', `Apagar o custo do Type <b>${esc(type)}</b>? Os subscritores deste Type passam a ter custo 0.`, 'Apagar'))) return;
    const { error } = await sb.from('type_costs').delete().eq('type', type);
    if (error) return toast('Erro ao apagar: ' + error.message, true);
    carregar();
  }
});

$('#btn-add-custo').addEventListener('click', async () => {
  const type = $('#novo-type').value.trim();
  const v = Number($('#novo-custo').value);
  if (!type || !($('#novo-custo').value !== '' && v >= 0)) return toast('Indica o Type e o custo mensal.', true);
  const { error } = await sb.from('type_costs').insert({ type, monthly_cost: v, color: $('#novo-cor').value });
  if (error) return toast(error.code === '23505' ? `O Type ${type} já existe.` : 'Erro: ' + error.message, true);
  $('#novo-type').value = ''; $('#novo-custo').value = '';
  toast(`Custo de ${type} adicionado.`);
  carregar();
});

// ---------------------------------------------------------------- configuração: métodos de pagamento
function renderMetodos() {
  const usados = (m) => S.pagamentos.filter((p) => p.payment_method === m).length;
  $('#tabela-metodos tbody').innerHTML = S.metodos.map((m) => `<tr><td><b>${esc(m)}</b></td><td class="num">${usados(m)}</td>
      <td><div class="acoes"><button class="btn sm ghost danger" data-apagar-metodo="${esc(m)}">Apagar</button></div></td></tr>`).join('')
    || '<tr><td colspan="3" class="vazio">Sem métodos definidos.</td></tr>';
}
$('#tabela-metodos').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-apagar-metodo]');
  if (!b) return;
  const m = b.dataset.apagarMetodo;
  if (!(await confirmar('Apagar método', `Retirar <b>${esc(m)}</b> da lista? Os pagamentos já registados com este método mantêm-no.`, 'Apagar'))) return;
  const { error } = await sb.from('payment_methods').delete().eq('name', m);
  if (error) return toast('Erro: ' + error.message, true);
  carregar();
});
$('#btn-add-metodo').addEventListener('click', async () => {
  const name = $('#novo-metodo').value.trim();
  if (!name) return toast('Indica o nome do método.', true);
  const { error } = await sb.from('payment_methods').insert({ name, sort_order: S.metodos.length + 1 });
  if (error) return toast(error.code === '23505' ? `${name} já existe.` : 'Erro: ' + error.message, true);
  $('#novo-metodo').value = '';
  toast(`Método ${name} adicionado.`);
  carregar();
});

// ---------------------------------------------------------------- mensagem de agradecimento (depois do pagamento)
const OBRIGADO_DEFAULT = 'Olá {owner}! Recebemos o seu pagamento de {valor}. Obrigado por continuar connosco! 🙏 A subscrição {id} fica ativa até {ate}.';
function mensagemObrigado(s, r, tpl = S.waObrigado) {
  const v = { owner: s.owner || '', id: s.code, valor: eur(r.value), ate: fmtData(r.period_end), inicio: fmtData(r.period_start),
    data: fmtData(r.payment_date), metodo: r.payment_method || '', type: s.type || '', hw: s.hw || '' };
  return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m));
}
/** Janela com a mensagem de agradecimento pronta a copiar */
function abrirObrigado(s, r, titulo2 = 'Pagamento registado') {
  const msg = mensagemObrigado(s, r);
  const corpo = abrirModal(`${titulo2} — ${titulo(s)}`, `
    <div class="info">✅ ${esc(s.code)} pago até <b>${fmtData(r.period_end)}</b>. Queres agradecer ao cliente?</div>
    <label style="margin-top:12px">Mensagem de agradecimento<textarea id="obrigado-msg" rows="5">${esc(msg)}</textarea></label>
    <p class="muted small">Podes ajustar o texto antes de copiar. O modelo muda-se em Configuração.</p>
    <div class="row end"><button class="btn" data-close type="button">Fechar</button><button class="btn wa" id="btn-copiar-obrigado" type="button">Copiar mensagem</button></div>`);
  $('#btn-copiar-obrigado', corpo).addEventListener('click', async () => {
    const ta = $('#obrigado-msg', corpo);
    try { await navigator.clipboard.writeText(ta.value); fecharModal(); toast('Mensagem de agradecimento copiada — cola no WhatsApp.'); }
    catch { ta.focus(); ta.select(); toast('Seleciona o texto e copia (Ctrl+C / partilhar).'); }
  });
}

// ---------------------------------------------------------------- saída: avaliação e motivo (SMS)
const SAIU = ['desligado', 'cancelado', 'arquivado'];
const MOTIVOS = ['Preço', 'Já não precisa', 'Mudou para outro fornecedor', 'Qualidade / problemas técnicos', 'Apoio ao cliente', 'Dificuldade em pagar', 'Sem resposta', 'Outro'];
const FEEDBACK_DEFAULT = 'Olá {owner}. A subscrição {id} terminou a {data}. De 1 a 5, como avalia o serviço? E porque decidiu não continuar? Obrigado!';
function mensagemFeedback(s, tpl = S.fbTemplate) {
  const v = { owner: s.owner || '', id: s.code, data: fmtData(s.payment_due_date || s.churn_at || hojeISO()), type: s.type || '', hw: s.hw || '' };
  return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m)).replace(/\s+([,.!?])/g, '$1').replace(/ {2,}/g, ' ').trim();
}
// SMS: 160 caracteres (GSM-7) ou 70 se houver acentos como ã, õ, ç, á (Unicode); mensagens longas dividem-se em partes de 153 / 67
const GSM7 = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà');
const GSM7_EXT = new Set('^{}\\[~]|€');
function contaSMS(txt) {
  const chars = [...txt];
  const gsm = chars.every((c) => GSM7.has(c) || GSM7_EXT.has(c));
  const n = gsm ? chars.reduce((t, c) => t + (GSM7_EXT.has(c) ? 2 : 1), 0) : chars.length;
  const [um, parte] = gsm ? [160, 153] : [70, 67];
  return { n, gsm, partes: n === 0 ? 0 : n <= um ? 1 : Math.ceil(n / parte), limite: n <= um ? um : parte };
}
const estrelas = (n) => (n ? '★'.repeat(n) + '☆'.repeat(5 - n) : '');
function resumoSaida(s) {
  const partes = [];
  if (s.churn_reason) partes.push(`Motivo: <b>${esc(s.churn_reason)}</b>`);
  if (s.churn_rating) partes.push(`<span class="estrelas" title="${s.churn_rating} de 5">${estrelas(s.churn_rating)}</span>`);
  if (s.churn_at) partes.push(`saída a ${fmtData(s.churn_at)}`);
  if (!s.churn_reason && !s.churn_rating) partes.push(s.feedback_requested_at ? `Avaliação pedida a ${fmtData(s.feedback_requested_at)} · sem resposta registada` : 'Ainda sem avaliação de saída');
  return `<div><span class="lbl-saida">👋 Saída</span> ${partes.join(' · ')}${s.churn_notes ? `<div class="muted small">“${esc(s.churn_notes)}”</div>` : ''}</div>`;
}
function botaoAval(s) {
  const feito = s.churn_reason || s.churn_rating;
  const marca = feito ? `<span class="notif" title="Resposta registada">✓ resp.</span>` : s.feedback_requested_at ? `<span class="notif" title="Mensagem copiada a ${fmtData(s.feedback_requested_at)}">✓ ${fmtData(s.feedback_requested_at).slice(0, 5)}</span>` : '';
  return `${marca}<button class="btn sm ghost" data-aval="${s.id}" title="Pedir avaliação e o motivo de não continuar">Avaliação</button>`;
}
/** Mensagem (SMS) a pedir avaliação + registo da resposta do cliente */
function abrirAvaliacao(s, opc = {}) {
  const msg = mensagemFeedback(s);
  const motivos = [...MOTIVOS, ...(s.churn_reason && !MOTIVOS.includes(s.churn_reason) ? [s.churn_reason] : [])];
  const corpo = abrirModal(`Avaliação de saída — ${titulo(s)}`, `
    ${opc.cancelou ? `<div class="info">${esc(s.code)} ficou cancelado. Queres pedir-lhe uma avaliação e o motivo?</div>` : ''}
    <h3 class="sub-h">1 · Mensagem para enviar por SMS</h3>
    <textarea id="fb-msg" rows="5">${esc(msg)}</textarea>
    <div class="sms-cont" id="fb-cont"></div>
    <div class="row fb-copiar">${s.feedback_requested_at ? `<span class="muted small">Copiada pela última vez a ${fmtData(s.feedback_requested_at)}</span><span class="spacer"></span>` : ''}<button class="btn wa" type="button" id="btn-fb-copiar">Copiar mensagem</button></div>
    <h3 class="sub-h">2 · Resposta do cliente</h3>
    <form class="form" id="form-fb">
      <label>Motivo<select name="motivo"><option value="">— por registar —</option>${motivos.map((m) => `<option ${m === s.churn_reason ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
      <label>Data de saída<input name="data" type="date" value="${esc(s.churn_at || (s.payment_due_date && s.payment_due_date < hojeISO() ? s.payment_due_date : hojeISO()))}"></label>
      <fieldset class="full rating"><legend>Avaliação do serviço</legend>
        ${[1, 2, 3, 4, 5].map((n) => `<label title="${n} de 5"><input type="radio" name="nota" value="${n}" ${s.churn_rating === n ? 'checked' : ''}><span>${n}</span></label>`).join('')}
        <button type="button" class="btn sm ghost" id="fb-sem-nota">Sem nota</button>
      </fieldset>
      <label class="full">Comentário do cliente<textarea name="comentario" rows="3" maxlength="2000" placeholder="O que o cliente respondeu…">${esc(s.churn_notes || '')}</textarea></label>
    </form>
    <div class="row end">${opc.voltar ? '<button class="btn" type="button" id="btn-fb-voltar">Voltar</button>' : '<button class="btn" type="button" data-close>Fechar</button>'}<button class="btn primary" type="button" id="btn-fb-gravar">Guardar resposta</button></div>`);
  const ta = $('#fb-msg', corpo), form = $('#form-fb', corpo);
  const atual = () => {
    const c = contaSMS(ta.value);
    $('#fb-cont', corpo).innerHTML = `${c.n} caracteres · <b>${c.partes} SMS</b>${c.gsm ? '' : ' <span title="Letras como ã, õ, ç, á, ê obrigam a codificação Unicode: 70 caracteres por SMS (67 em mensagens com várias partes)">· com acentos: 70 por SMS ⓘ</span>'}`;
    $('#fb-cont', corpo).classList.toggle('longo', c.partes > 2);
  };
  ta.addEventListener('input', atual); atual();
  $('#fb-sem-nota', corpo).addEventListener('click', () => $$('input[name=nota]', form).forEach((r) => { r.checked = false; }));
  $('#btn-fb-copiar', corpo).addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(ta.value); toast('Mensagem copiada — cola na SMS.'); }
    catch { ta.focus(); ta.select(); toast('Seleciona o texto e copia (Ctrl+C / partilhar).'); }
    if (s.feedback_requested_at !== hojeISO()) {
      const { error } = await sb.from('subscribers').update({ feedback_requested_at: hojeISO() }).eq('id', s.id);
      if (!error) s.feedback_requested_at = hojeISO();
    }
  });
  $('#btn-fb-voltar', corpo)?.addEventListener('click', () => abrirSub(s.id));
  $('#btn-fb-gravar', corpo).addEventListener('click', async (e) => {
    const f = new FormData(form);
    const upd = { churn_reason: f.get('motivo') || null, churn_rating: f.get('nota') ? Number(f.get('nota')) : null, churn_notes: (f.get('comentario') || '').trim() || null, churn_at: f.get('data') || null };
    e.target.disabled = true;
    const { error } = await sb.from('subscribers').update(upd).eq('id', s.id);
    if (error) { e.target.disabled = false; return toast('Erro ao guardar: ' + error.message, true); }
    toast('Resposta registada.');
    await carregar();
    if (opc.voltar) abrirSub(s.id); else fecharModal();
  });
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-aval]');
  if (!b || e.target.closest('#modal')) return;
  const s = S.subs.find((x) => x.id === b.dataset.aval);
  if (s) abrirAvaliacao(s);
});
function previewFb() {
  const ex = S.subs.find((s) => SAIU.includes(s.status) && s.owner) || { code: 'S-001', owner: 'Ana Silva', payment_due_date: hojeISO(), type: 'C', hw: 'Router' };
  const txt = mensagemFeedback(ex, $('#fb-template').value);
  const c = contaSMS(txt);
  $('#fb-preview').textContent = txt;
  $('#fb-preview-cont').textContent = `${c.n} caracteres · ${c.partes} SMS${c.gsm ? '' : ' (com acentos: 70 por SMS)'}`;
}
$('#fb-template').addEventListener('input', previewFb);
$('#btn-fb-guardar').addEventListener('click', async () => {
  const value = $('#fb-template').value.trim();
  if (!value) return toast('A mensagem não pode estar vazia.', true);
  const { error } = await sb.from('app_settings').upsert({ key: 'feedback_template', value, updated_at: new Date().toISOString() });
  if (error) return toast('Erro ao guardar: ' + error.message, true);
  S.fbTemplate = value;
  toast('Mensagem de avaliação guardada.');
});

// ---------------------------------------------------------------- mensagem de aviso (WhatsApp)
function mensagemWA(s, tpl = S.waTemplate) {
  const v = { owner: s.owner || '', id: s.code, data: fmtData(s.payment_due_date), dias: s.days_left ?? '', valor: eur(s.value), type: s.type || '', hw: s.hw || '' };
  return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m));
}
function botaoWA(s) {
  const notif = s.last_notified_at ? `<span class="notif" title="Mensagem copiada a ${fmtData(s.last_notified_at)}">✓ ${fmtData(s.last_notified_at).slice(0, 5)}</span>` : '';
  return `${notif}<button class="btn sm wa" data-wa="${s.id}" title="Copiar a mensagem de aviso para colar no WhatsApp">Copiar msg</button>`;
}
async function marcarAvisado(s) {
  if (s.last_notified_at === hojeISO()) return;
  const { error } = await sb.from('subscribers').update({ last_notified_at: hojeISO() }).eq('id', s.id);
  if (!error) carregar();
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-wa]');
  if (!b) return;
  const s = S.subs.find((x) => x.id === b.dataset.wa);
  if (!s) return;
  const msg = mensagemWA(s);
  try {
    await navigator.clipboard.writeText(msg);
    toast(`Mensagem para ${s.code} copiada — cola no WhatsApp.`);
    marcarAvisado(s);
  } catch {
    // Sem acesso à área de transferência: mostra o texto para copiar à mão
    const corpo = abrirModal(`Mensagem — ${titulo(s)}`, `<textarea id="wa-msg" rows="6" readonly>${esc(msg)}</textarea>
      <div class="row end"><button class="btn" data-close>Fechar</button></div>`);
    const ta = $('#wa-msg', corpo); ta.focus(); ta.select();
    marcarAvisado(s);
  }
});

// ---------------------------------------------------------------- configuração: mensagem WhatsApp
function previewWA() {
  const ex = S.subs.find((s) => s.status === 'a_terminar') || { code: 'S-001', owner: 'Ana Silva', payment_due_date: hojeISO(), days_left: 10, value: 120, type: 'C', hw: 'Router' };
  $('#wa-preview').textContent = mensagemWA(ex, $('#wa-template').value);
}
$('#wa-template').addEventListener('input', previewWA);
function previewObrigado() {
  const s = S.subs[0] || { code: 'S-001', owner: 'Ana Silva', type: 'C', hw: 'Router' };
  $('#ob-preview').textContent = mensagemObrigado(s, { value: s.value ?? 120, period_start: hojeISO(), period_end: somaMeses(hojeISO(), 6), payment_date: hojeISO(), payment_method: 'MBW/AB' }, $('#ob-template').value);
}
$('#ob-template').addEventListener('input', previewObrigado);
$('#btn-ob-guardar').addEventListener('click', async () => {
  const value = $('#ob-template').value.trim();
  if (!value) return toast('A mensagem não pode estar vazia.', true);
  const { error } = await sb.from('app_settings').upsert({ key: 'whatsapp_thanks', value, updated_at: new Date().toISOString() });
  if (error) return toast('Erro ao guardar: ' + error.message, true);
  S.waObrigado = value;
  toast('Mensagem de agradecimento guardada.');
});
$('#btn-wa-guardar').addEventListener('click', async () => {
  const value = $('#wa-template').value.trim();
  if (!value) return toast('A mensagem não pode estar vazia.', true);
  const { error } = await sb.from('app_settings').upsert({ key: 'whatsapp_template', value, updated_at: new Date().toISOString() });
  if (error) return toast('Erro ao guardar: ' + error.message, true);
  S.waTemplate = value;
  toast('Mensagem guardada.');
});

// ---------------------------------------------------------------- auditoria
const AUD = { linhas: [], pagina: 0, tam: 200 };
const ACOES = { criar: 'Criar', editar: 'Editar', renovar: 'Renovar', pagamento: 'Pagamento (histórico)', editar_pag: 'Editar pagamento', apagar_pag: 'Apagar pagamento', apagar: 'Apagar', aviso: 'Aviso copiado', avaliacao: 'Avaliação pedida', ligar: 'Manter ligado', desligar: 'Desligar', config: 'Configuração' };
const CAMPO = {
  code: 'ID', payment_due_date: 'PaymentDueDate', last_payment_date: 'LastPaymentDate', value: 'Value', commission: 'Commission',
  owner: 'Owner', type: 'Type', hw: 'HW', periodicity: 'Avença', active: 'Ativo', keep_active: 'Manter ligado', keep_active_until: 'Manter ligado até',
  notes: 'Notas', last_notified_at: 'Aviso copiado em', monthly_cost: 'Custo mensal',
  erp_code: 'Code', reseller_id: 'Revendedor', commission_paid: 'Comissão paga', commission_paid_at: 'Comissão paga em', commission_paid_method: 'Método da comissão', commission_paid_notes: 'Nota da comissão', churn_at: 'Data de saída', churn_reason: 'Motivo de saída', churn_rating: 'Avaliação', churn_notes: 'Comentário de saída', feedback_requested_at: 'Avaliação pedida em', reseller: 'Revendedor',
  payment_date: 'Data do pagamento', period_start: 'Início do período', period_end: 'Fim do período', paid: 'Pago', payment_method: 'Método',
};
function valorAud(k, v) {
  if (v === null || v === undefined || v === '') return '—';
  if (k === 'reseller_id') return nomeRev(v) || '(revendedor apagado)';
  if (typeof v === 'boolean') return v ? 'sim' : 'não';
  if (typeof v === 'number' || ['value', 'commission', 'monthly_cost'].includes(k)) return eur(v);
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return fmtData(v);
  const t = String(v);
  return t.length > 80 ? t.slice(0, 77) + '…' : t;
}
function detalhesAud(r) {
  const d = r.details || {};
  const lista = (o) => Object.entries(o).filter(([, v]) => v !== null && v !== '' && v !== false)
    .map(([k, v]) => `${esc(CAMPO[k] || k)}: <b>${esc(valorAud(k, v))}</b>`).join(' · ');
  const difs = (o) => Object.entries(o).map(([k, [a, b]]) => `${esc(CAMPO[k] || k)}: ${esc(valorAud(k, a))} → <b>${esc(valorAud(k, b))}</b>`).join('<br>');
  switch (r.action) {
    case 'criar':
    case 'apagar': {
      const { active, keep_active, keep_active_until, ...resto } = d;
      return lista(resto);
    }
    case 'editar': return difs(d);
    case 'editar_pag': return difs(d);
    case 'apagar_pag':
    case 'pagamento':
    case 'renovar':
      return `Pagamento a <b>${fmtData(d.payment_date)}</b> · período ${fmtData(d.period_start)} → <b>${fmtData(d.period_end)}</b> · Value <b>${eur(d.value)}</b> · Commission ${eur(d.commission)} · ${d.payment_method ? 'método <b>' + esc(d.payment_method) + '</b> · ' : ''}${d.paid ? 'pago' : '<b>não pago</b>'}${d.reseller ? ` · revendedor <b>${esc(d.reseller)}</b>${d.commission_paid ? ` (comissão paga${d.commission_paid_method ? ' por ' + esc(d.commission_paid_method) : ''})` : ''}` : ''}${d.notes ? ' · ' + esc(d.notes) : ''}`;
    case 'aviso': return 'Mensagem de aviso copiada para o WhatsApp';
    case 'avaliacao': return 'Mensagem a pedir avaliação copiada (SMS)';
    case 'ligar': return `Mantido ligado com o pagamento em atraso${d.keep_active_until?.[1] ? ` até <b>${fmtData(d.keep_active_until[1])}</b>` : ' (sem prazo)'}`;
    case 'desligar': return 'Passou a desligado';
    case 'config': {
      const alvo = r.entity === 'type_cost' ? `Custo do Type <b>${esc(r.record_id)}</b>` : r.entity === 'payment_method' ? `Método de pagamento <b>${esc(r.record_id)}</b>` : r.entity === 'reseller' ? `Revendedor <b>${esc(r.record_id)}</b>` : `Definição <b>${r.record_id === 'whatsapp_template' ? 'mensagem de aviso' : r.record_id === 'whatsapp_thanks' ? 'mensagem de agradecimento' : r.record_id === 'feedback_template' ? 'mensagem de avaliação' : esc(r.record_id)}</b>`;
      if (d.op === 'criar') return `${alvo} criado(a): ${lista(d.novo || {})}`;
      if (d.op === 'apagar') return `${alvo} apagado(a)`;
      return `${alvo}<br>${difs(d['alterações'] || {})}`;
    }
    default: return esc(JSON.stringify(d));
  }
}
async function carregarAuditoria(reiniciar) {
  if (reiniciar) { AUD.linhas = []; AUD.pagina = 0; }
  let q = sb.from('audit_log').select('*').order('at', { ascending: false }).range(AUD.pagina * AUD.tam, AUD.pagina * AUD.tam + AUD.tam - 1);
  const acao = $('#a-acao').value, txt = $('#a-pesquisa').value.trim();
  if (acao) q = q.eq('action', acao);
  if (txt) q = q.or(`code.ilike.*${txt.replace(/[,()*]/g, ' ')}*,user_email.ilike.*${txt.replace(/[,()*]/g, ' ')}*`);
  $('#audit-info').classList.remove('hidden');
  $('#audit-info').textContent = 'A carregar…';
  const { data, error } = await q;
  if (error) {
    $('#tbody-audit').innerHTML = '';
    $('#audit-info').innerHTML = `<span class="erro">Não consegui ler a auditoria: ${esc(error.message)}. Confirma que correste <b>supabase/migrations/007_auditoria.sql</b>.</span>`;
    return;
  }
  AUD.linhas.push(...data);
  AUD.pagina += 1;
  const fmtHora = (t) => new Date(t).toLocaleString('pt-PT', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  $('#tbody-audit').innerHTML = AUD.linhas.map((r) => `<tr>
      <td data-label="Data/hora">${fmtHora(r.at)}</td>
      <td data-label="Utilizador">${esc(r.user_email || '—')}</td>
      <td data-label="Ação"><span class="badge a-${r.action}">${ACOES[r.action] || esc(r.action)}</span></td>
      <td data-label="ID">${r.code ? `<b>${esc(r.code)}</b>` : '—'}</td>
      <td class="c-det">${detalhesAud(r)}</td></tr>`).join('');
  $('#audit-info').textContent = AUD.linhas.length ? '' : 'Sem registos.';
  $('#audit-info').classList.toggle('hidden', AUD.linhas.length > 0);
  $('#a-mais').classList.toggle('hidden', data.length < AUD.tam);
}
let tAud;
$('#a-pesquisa').addEventListener('input', () => { clearTimeout(tAud); tAud = setTimeout(() => carregarAuditoria(true), 300); });
$('#a-acao').addEventListener('change', () => carregarAuditoria(true));
$('#a-atualizar').addEventListener('click', () => carregarAuditoria(true));
$('#a-mais').addEventListener('click', () => carregarAuditoria(false));

// ---------------------------------------------------------------- sessão com tempo limite
// Termina a sessão após SESSAO_MINUTOS sem atividade (partilhado entre separadores do browser).
const SESSAO_MS = (Number(SESSAO_MINUTOS) || 0) * 60000;
const SESSAO_MAX_MS = (Number(SESSAO_MAX_HORAS) || 0) * 3600000;
const marcarAtividade = () => gravarLS('sessao.ultima', Date.now());
if (SESSAO_MS > 0 || SESSAO_MAX_MS > 0) {
  let ult = 0;
  ['click', 'keydown', 'touchstart', 'scroll', 'mousemove'].forEach((ev) => document.addEventListener(ev, () => {
    if (Date.now() - ult > 15000) { ult = Date.now(); marcarAtividade(); }   // no máximo a cada 15 s
  }, { passive: true }));
  const verificar = async () => {
    if ($('#app-view').classList.contains('hidden')) return;
    const ultima = Number(lerLS('sessao.ultima', 0)) || Date.now();
    const inicio = Number(lerLS('sessao.inicio', 0)) || Date.now();
    if (SESSAO_MAX_MS > 0 && Date.now() - inicio > SESSAO_MAX_MS) {
      await sb.auth.signOut({ scope: 'local' });
      fecharModal();
      $('#login-erro').textContent = `Sessão terminada: limite de ${SESSAO_MAX_HORAS} horas. Entra de novo.`;
      return;
    }
    if (SESSAO_MS > 0 && Date.now() - ultima > SESSAO_MS) {
      await sb.auth.signOut();
      fecharModal();
      $('#login-erro').textContent = `Sessão terminada após ${SESSAO_MINUTOS} minutos sem atividade.`;
    }
  };
  setInterval(verificar, 30000);
  setTimeout(verificar, 1500);   // ao abrir a app: sessão antiga sem atividade termina logo
  document.addEventListener('visibilitychange', () => { if (!document.hidden) verificar(); });
}

// ---------------------------------------------------------------- tema (automático / claro / escuro)
const TEMAS = ['auto', 'light', 'dark'];
const ROT_TEMA = { auto: '◐ Auto', light: '☀️ Claro', dark: '🌙 Escuro' };
function aplicarTema(t) {
  if (t === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t;
  try { t === 'auto' ? localStorage.removeItem('tema') : localStorage.setItem('tema', t); } catch { /* */ }
  $('#btn-tema').textContent = ROT_TEMA[t];
}
let temaAtual = (() => { try { return localStorage.getItem('tema') || 'auto'; } catch { return 'auto'; } })();
aplicarTema(temaAtual);
$('#btn-tema').addEventListener('click', () => { temaAtual = TEMAS[(TEMAS.indexOf(temaAtual) + 1) % 3]; aplicarTema(temaAtual); toast(`Tema: ${ROT_TEMA[temaAtual]}`); });

// ---------------------------------------------------------------- app instalável (PWA)
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('./sw.js').catch(() => { /* sem service worker: a app funciona na mesma */ });
}

// ---------------------------------------------------------------- arranque
(async () => {
  const { data: { session } } = await sb.auth.getSession();
  mostrar(session);
  sb.auth.onAuthStateChange((_e, sess) => mostrar(sess));
})();
