#!/usr/bin/env node
'use strict';
/*
 * Escritório de Agentes — servidor (Node.js, sem dependências).
 *
 * Rotas:
 *   GET  /            painel (exige login)
 *   GET  /app.js      script do painel (exige login)
 *   GET  /events      SSE em tempo real (exige login)
 *   GET  /state       estado atual em JSON (exige login)
 *   GET  /history     quem passou por cada sala nas últimas 36 h (exige login)
 *   POST /demo        simulação (exige login + cabeçalho X-Requested-With)
 *   POST /event       recebe eventos do hook (exige Authorization: Bearer <HOOK_TOKEN>)
 *   POST /usage       recebe tokens e limites da barra de status (mesmo token)
 *   GET  /login       tela de login; POST /login entra; GET /logout sai
 *   GET  /healthz     verificação de saúde (sem login, não revela nada)
 *
 * Variáveis de ambiente (nenhum segredo fica no código):
 *   PANEL_PASSWORD   senha do painel (obrigatória fora do 127.0.0.1)
 *   HOOK_TOKEN       token do hook (obrigatório fora do 127.0.0.1)
 *   PORT / AGENTS_OFFICE_PORT   porta (padrão 7777)
 *   HOST             endereço de escuta (padrão 127.0.0.1; use 0.0.0.0 atrás do proxy HTTPS)
 *   TRUST_PROXY=1    confia em X-Forwarded-For / X-Forwarded-Proto (use atrás do proxy)
 *   PANEL_DETAIL     "minimo" (padrão) descarta qualquer detalhe; "normal" mostra detalhes curtos
 *   ROOMS_FILE       caminho de um rooms.json opcional (padrão ./rooms.json)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------------------------------------------------------------- config
const PORT = Number(process.env.PORT || process.env.AGENTS_OFFICE_PORT || 7777);
const HOST = process.env.HOST || '127.0.0.1';
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || '';
// Painel do servidor: o Render informa sozinho o serviço e a versão; a chave da API (opcional) libera a fila de publicações
const RENDER_API_KEY = process.env.RENDER_API_KEY || '';
const RENDER_SERVICE_ID = process.env.RENDER_SERVICE_ID || '';
const STARTED_AT = Date.now();
const HOOK_TOKEN = process.env.HOOK_TOKEN || '';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const PANEL_DETAIL = (process.env.PANEL_DETAIL || 'minimo').toLowerCase() === 'normal' ? 'normal' : 'minimo';
const ROOMS_FILE = process.env.ROOMS_FILE || path.join(__dirname, 'rooms.json');
const LOOPBACK = ['127.0.0.1', '::1', 'localhost'].includes(HOST);

const MAX_BODY = 32 * 1024;            // corpo máximo do POST /event
const MAX_SSE_CLIENTS = 50;
const MAX_LOG = 200;
const SESSION_DAYS = 30;

if (!LOOPBACK && (!PANEL_PASSWORD || !HOOK_TOKEN)) {
  console.error('[agentes-office] Recusando iniciar: com HOST=' + HOST +
    ' é obrigatório definir PANEL_PASSWORD e HOOK_TOKEN.');
  process.exit(1);
}
if (PANEL_PASSWORD && PANEL_PASSWORD.length < 12) {
  console.error('[agentes-office] PANEL_PASSWORD precisa ter pelo menos 12 caracteres.');
  process.exit(1);
}
if (HOOK_TOKEN && HOOK_TOKEN.length < 24) {
  console.error('[agentes-office] HOOK_TOKEN precisa ter pelo menos 24 caracteres.');
  process.exit(1);
}
const AUTH_PANEL = !!PANEL_PASSWORD;
const AUTH_HOOK = !!HOOK_TOKEN;

// O segredo dos cookies deriva da senha: trocar a senha derruba todas as sessões.
const COOKIE_KEY = crypto.createHash('sha256').update('agentes-office/cookie/v1\0' + PANEL_PASSWORD).digest();

// ---------------------------------------------------------------- utilidades
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
const b64u = (buf) => Buffer.from(buf).toString('base64url');

function makeSession() {
  const payload = b64u(JSON.stringify({ exp: Date.now() + SESSION_DAYS * 864e5, n: b64u(crypto.randomBytes(9)) }));
  const sig = b64u(crypto.createHmac('sha256', COOKIE_KEY).update(payload).digest());
  return payload + '.' + sig;
}
function validSession(value) {
  if (!value || typeof value !== 'string') return false;
  const [payload, sig] = value.split('.');
  if (!payload || !sig) return false;
  const expected = b64u(crypto.createHmac('sha256', COOKIE_KEY).update(payload).digest());
  if (!safeEqual(sig, expected)) return false;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString()).exp > Date.now(); } catch { return false; }
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function isHttps(req) {
  if (req.socket.encrypted) return true;
  return TRUST_PROXY && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}
function clientIp(req) {
  if (TRUST_PROXY) {
    const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xf) return xf;
  }
  return req.socket.remoteAddress || '?';
}
function authed(req) {
  return !AUTH_PANEL || validSession(parseCookies(req).ao_sess);
}

// Limite simples por IP (janela fixa). hit() conta; blocked() só consulta.
function limiter(max, windowMs) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset < now) hits.delete(k); }, windowMs).unref();
  const get = (key) => {
    const now = Date.now();
    let e = hits.get(key);
    if (!e || e.reset < now) { e = { n: 0, reset: now + windowMs }; hits.set(key, e); }
    return e;
  };
  const hit = (key) => { const e = get(key); e.n++; return e.n <= max; };
  hit.blocked = (key) => get(key).n >= max;
  return hit;
}
const limitEvent = limiter(600, 60e3);     // 600 eventos/min por IP
const limitLogin = limiter(10, 15 * 60e3); // 10 senhas erradas / 15 min por IP
const limitLoginGlobal = limiter(100, 15 * 60e3); // 100 senhas erradas / 15 min no total
const limitGeneral = limiter(300, 60e3);   // demais rotas

function baseHeaders(req, extra) {
  const h = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  };
  if (isHttps(req)) h['Strict-Transport-Security'] = 'max-age=31536000';
  return Object.assign(h, extra || {});
}
function send(req, res, status, body, type, extra) {
  res.writeHead(status, baseHeaders(req, Object.assign({ 'Content-Type': type || 'text/plain; charset=utf-8' }, extra)));
  res.end(body);
}
const json = (req, res, status, obj) => send(req, res, status, JSON.stringify(obj), 'application/json; charset=utf-8');

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const tooBig = () => Object.assign(new Error('grande'), { code: 413 });
    if (Number(req.headers['content-length'] || 0) > limit) { req.resume(); reject(tooBig()); return; }
    let size = 0; const chunks = [];
    const onData = (c) => {
      size += c.length;
      if (size > limit) { req.off('data', onData); req.resume(); reject(tooBig()); return; }
      chunks.push(c);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- salas
const ROOMS = [
  'CEO IA', 'Operações', 'Tecnologia', 'Produto', 'Aquisição',
  'Vendas', 'Follow-up / CRM', 'Copy', 'Landing Pages', 'Tráfego',
  'Pós-venda', 'Curso IA Professores', 'Sua mesa / Aprovações', 'Sala de Jogos', 'Entrada',   // Jogos colada na Sala de Espera
];
const DEFAULT_RULES = {
  'CEO IA': ['estrategia', 'estratégia', 'planejamento', 'decisao', 'decisão', 'meta', 'okr'],
  'Operações': ['operacao', 'operação', 'processo', 'planilha', 'sheets', 'calendar', 'agenda', 'drive', 'docs'],
  'Tecnologia': ['bash', 'powershell', 'ctx_execute', 'edit', 'write', 'read', 'grep', 'glob', 'multiedit', 'notebookedit', 'codigo', 'código', 'deploy', 'servidor', 'github', 'git', 'hostinger', 'api', 'bug'],
  'Produto': ['produto', 'feature', 'roadmap', 'websearch', 'webfetch', 'pesquisa'],
  'Aquisição': ['aquisicao', 'aquisição', 'lead', 'leads', 'captacao', 'captação', 'funil'],
  'Vendas': ['venda', 'vendas', 'proposta', 'orcamento', 'orçamento', 'checkout', 'stripe', 'shopify'],
  'Follow-up / CRM': ['crm', 'follow', 'followup', 'gmail', 'email', 'e-mail', 'hubspot', 'gohighlevel', 'whatsapp'],
  'Copy': ['copy', 'texto', 'headline', 'roteiro', 'canva', 'legenda'],
  'Landing Pages': ['landing', 'pagina', 'página', 'html', 'css', 'site', 'wix', 'wordpress'],
  'Tráfego': ['trafego', 'tráfego', 'ads', 'anuncio', 'anúncio', 'meta ads', 'google ads', 'campanha', 'metricool', 'windsor'],
  'Pós-venda': ['pos-venda', 'pós-venda', 'suporte', 'cliente', 'reembolso', 'onboarding'],
  'Curso IA Professores': ['curso', 'professor', 'professores', 'aula', 'docencia', 'docência', 'educacao', 'educação'],
  'Sala de Jogos': ['jogo', 'game', 'teste', 'brincadeira'],
};
let RULES = DEFAULT_RULES;
// salas que podem ser "assunto" de um pedido
const TOPIC_ROOMS = ROOMS.filter((r) => r !== 'Sala de Jogos' && r !== 'Entrada' && r !== 'Sua mesa / Aprovações');
const TOPIC_DEFAULT = 'Operações';   // pedido sem assunto claro: o gerente de operações cuida
try {
  if (fs.existsSync(ROOMS_FILE)) {
    const custom = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
    if (custom && typeof custom === 'object') {
      RULES = {};
      for (const [room, words] of Object.entries(custom)) {
        if (ROOMS.includes(room) && Array.isArray(words)) RULES[room] = words.map((w) => String(w).toLowerCase()).slice(0, 200);
      }
    }
  }
} catch (e) { console.error('[agentes-office] rooms.json inválido, usando salas padrão.'); }

function pickRoom(text, fallback) {
  const t = ' ' + String(text || '').toLowerCase() + ' ';
  let best = null, score = 0;
  for (const [room, words] of Object.entries(RULES)) {
    let s = 0;
    for (const w of words) if (w && t.includes(w)) s += w.length;
    if (s > score) { score = s; best = room; }
  }
  return best || fallback;
}

// ---------------------------------------------------------------- estado
const agents = new Map(); // id -> agente
const log = [];
let seq = 0;

const clip = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n) : undefined);
const cleanId = (v) => (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(v) ? v : undefined);

const STATUS = ['trabalhando', 'ocioso', 'delegando', 'aguardando', 'concluido'];
const EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure',
  'SubagentStart', 'SubagentStop', 'Notification', 'Stop', 'PreCompact'];

// Função de cada agente conforme a sala onde está trabalhando.
const ROLE = {
  'CEO IA': 'CEO / Estrategista', 'Operações': 'Gerente de Operações', 'Tecnologia': 'Desenvolvedor',
  'Produto': 'Pesquisador de Produto', 'Aquisição': 'Captador de Leads', 'Vendas': 'Vendedor',
  'Follow-up / CRM': 'Atendente de CRM', 'Copy': 'Copywriter', 'Landing Pages': 'Designer de Páginas',
  'Tráfego': 'Gestor de Tráfego', 'Pós-venda': 'Suporte ao Cliente', 'Curso IA Professores': 'Professor de IA',
  'Sala de Jogos': 'Testador', 'Sua mesa / Aprovações': 'Aguardando você', 'Entrada': 'Em espera',
};
// Função dos subagentes conforme o tipo que o Claude Code informa.
const SUBROLE = {
  'explore': 'Explorador', 'plan': 'Planejador', 'general-purpose': 'Assistente geral',
  'statusline-setup': 'Configurador', 'claude-code-guide': 'Consultor do Claude Code', 'web-fetch': 'Leitor de sites',
};
function toolAction(tool) {
  if (!tool) return null;
  const t = tool.toLowerCase();
  if (t.startsWith('mcp__')) {
    const server = t.split('__')[1] || '';
    return 'usando ' + server.replace(/^plugin_/, '').split('_')[0].replace(/-/g, ' ');
  }
  const map = { read: 'lendo arquivo', edit: 'editando arquivo', multiedit: 'editando arquivo', write: 'escrevendo arquivo',
    notebookedit: 'editando notebook', bash: 'rodando comando', powershell: 'rodando comando', grep: 'procurando no código',
    glob: 'procurando arquivos', websearch: 'pesquisando na web', webfetch: 'lendo site', task: 'delegando tarefa',
    agent: 'delegando tarefa', todowrite: 'organizando tarefas', skill: 'usando habilidade' };
  return map[t] || 'usando ' + tool;
}
function roleOf(a) {
  if (a.kind === 'sub') {
    const t = String(a.agentType || '').toLowerCase();
    return SUBROLE[t] || (a.agentType ? a.agentType : 'Assistente') ;
  }
  return ROLE[a.room] || 'Agente';
}
function actionOf(a) {
  switch (a.status) {
    case 'aguardando': return 'esperando sua aprovação';
    case 'concluido': return 'tarefa concluída';
    case 'ocioso': return 'livre, esperando tarefa';
    case 'delegando': return 'coordenando subagentes';
    default: return toolAction(a.tool) || 'pensando';
  }
}
const labelOf = (a) => roleOf(a) + ' ' + a.tag;
function publicAgent(a) {
  return { id: a.id, name: labelOf(a), role: roleOf(a), tag: a.tag, action: actionOf(a), kind: a.kind,
    parent: a.parent || null, status: a.status, room: a.room, tool: a.tool || null, since: a.since, updated: a.updated };
}
// ---------------------------------------------------------------- uso de tokens e limites
// Vem da barra de status do Claude Code (statusline.js): só números, nunca conteúdo.
// Dia e semana contados em UTC-4 (semana começa na segunda-feira).
const TZ_OFFSET_MS = 4 * 3600e3;
const dayKey = (t) => new Date(t - TZ_OFFSET_MS).toISOString().slice(0, 10);
const weekKey = (t) => { const d = new Date(t - TZ_OFFSET_MS); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const usage = { sessions: new Map(), five_hour: null, seven_day: null, updated: 0, ctx: new Map() };
const num = (v, max) => (typeof v === 'number' && isFinite(v) && v >= 0 && v <= max ? v : null);
function sanitizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sid = cleanId(raw.session_id); if (!sid) return null;
  const lim = (o) => {
    if (!o || typeof o !== 'object') return null;
    const pct = num(o.used_percentage, 100), at = num(o.resets_at, 4e9);
    return pct === null ? null : { used_percentage: pct, resets_at: at };
  };
  const scope = (o) => (o && typeof o === 'object' ? { produced: num(o.produced, 1e15) || 0, returned: num(o.returned, 1e15) || 0, calls: num(o.calls, 1e9) || 0 } : null);
  const cm = raw.context_mode && typeof raw.context_mode === 'object' ? raw.context_mode : null;
  const machine = typeof raw.machine === 'string' && /^[a-f0-9]{6,32}$/.test(raw.machine) ? raw.machine : null;
  const list = (arr, max, re) => (Array.isArray(arr) ? arr.slice(0, max).filter((x) => x && typeof x.name === 'string' && re.test(x.name))
    .map((x) => Object.assign({ name: x.name }, scope(x))) : []);
  const io = (o) => (o && typeof o === 'object' && num(o.input, 1e12) !== null && num(o.output, 1e12) !== null ? { input: num(o.input, 1e12), output: num(o.output, 1e12) } : null);
  return { session_id: sid, source: raw.source === 'hook' ? 'hook' : 'statusline', hookToday: io(raw.today), hookWeek: io(raw.week),
    input: num(raw.input_tokens, 1e12), output: num(raw.output_tokens, 1e12),
    cost: num(raw.cost_usd, 1e7), five_hour: lim(raw.five_hour), seven_day: lim(raw.seven_day),
    ctx: cm && machine ? { machine, all: scope(cm.all), today: scope(cm.today), week: scope(cm.week), session: scope(cm.session),
      tools: list(cm.tools, 15, /^[A-Za-z0-9_.:\-]{1,80}$/), kinds: list(cm.kinds, 8, /^(prompt|edit|cmd|toolerr|index|decision|\?)$/) } : null };
}
function applyUsage(u) {
  const now = Date.now(), day = dayKey(now), week = weekKey(now);
  let r = usage.sessions.get(u.session_id);
  if (!r) { r = { input: 0, output: 0, cost: 0, day, week, dIn: 0, dOut: 0, wIn: 0, wOut: 0, dCost: 0, wCost: 0 }; usage.sessions.set(u.session_id, r); }
  if (r.day !== day) { r.day = day; r.dIn = r.input; r.dOut = r.output; r.dCost = r.cost; }
  if (r.week !== week) { r.week = week; r.wIn = r.input; r.wOut = r.output; r.wCost = r.cost; }
  // a barra de status (PC) manda os totais oficiais; o hook (nuvem e PC) soma o histórico da sessão.
  // Se a sessão já tem dados da barra de status, os do hook são ignorados para não contar duas vezes.
  const fromHook = u.source === 'hook';
  if (!fromHook && r.src === 'hook') { r.src = 'statusline'; r.input = u.input === null ? r.input : u.input; r.output = u.output === null ? r.output : u.output; }
  if (!r.src) r.src = u.source;
  if (fromHook && r.src !== 'statusline') {
    // o hook já manda hoje e semana separados (pelo horário de cada mensagem): usa direto
    if (u.hookToday) r.hd = Object.assign({ key: day }, u.hookToday);
    if (u.hookWeek) r.hw = Object.assign({ key: week }, u.hookWeek);
  }
  if (fromHook && r.src === 'statusline') { /* ignora */ }
  // os totais da sessão só crescem; se diminuírem, a sessão foi reiniciada
  else if (u.input !== null && u.output !== null) {
    if (u.input < r.input || u.output < r.output) { r.dIn = r.wIn = 0; r.dOut = r.wOut = 0; r.dCost = r.wCost = 0; }
    r.input = u.input; r.output = u.output;
  }
  if (u.cost !== null) r.cost = u.cost;
  r.t = now;
  if (u.five_hour) usage.five_hour = Object.assign({ t: now }, u.five_hour);
  if (u.seven_day) usage.seven_day = Object.assign({ t: now }, u.seven_day);
  if (u.ctx) usage.ctx.set(u.ctx.machine, Object.assign({}, u.ctx, { t: now, dayKey: day, weekKey: week }));
  usage.updated = now;
  for (const [id, x] of usage.ctx) if (now - x.t > 9 * 864e5) usage.ctx.delete(id);
  for (const [id, x] of usage.sessions) if (now - x.t > 9 * 864e5) usage.sessions.delete(id);
}
function usageSummary() {
  const now = Date.now(), day = dayKey(now), week = weekKey(now);
  const out = { today: { input: 0, output: 0, cost: 0 }, week: { input: 0, output: 0, cost: 0 }, sessions_today: 0 };
  for (const r of usage.sessions.values()) {
    if (r.src === 'hook' && (r.hd || r.hw)) {
      if (r.hd && r.hd.key === day && (r.hd.input || r.hd.output)) { out.today.input += r.hd.input; out.today.output += r.hd.output; out.sessions_today++; }
      if (r.hw && r.hw.key === week) { out.week.input += r.hw.input; out.week.output += r.hw.output; }
      continue;
    }
    if (r.day === day) { out.today.input += r.input - r.dIn; out.today.output += r.output - r.dOut; out.today.cost += (r.cost || 0) - (r.dCost || 0); out.sessions_today++; }
    if (r.week === week) { out.week.input += r.input - r.wIn; out.week.output += r.output - r.wOut; out.week.cost += (r.cost || 0) - (r.wCost || 0); }
  }
  const live = (l) => (l && (!l.resets_at || l.resets_at * 1000 > now) ? { used_percentage: l.used_percentage, resets_at: l.resets_at } : null);
  out.five_hour = live(usage.five_hour); out.seven_day = live(usage.seven_day);
  // economia do context-mode: soma das máquinas (cada uma manda os totais do próprio disco)
  if (usage.ctx.size) {
    const z = () => ({ produced: 0, returned: 0, calls: 0 });
    const c = { all: z(), today: z(), week: z(), machines: usage.ctx.size, updated: 0, tools: [], kinds: [] };
    const merge = (dst, arr) => { for (const x of arr || []) { const d = dst.find((y) => y.name === x.name); if (d) { d.produced += x.produced; d.returned += x.returned; d.calls += x.calls; } else dst.push(Object.assign({}, x)); } };
    for (const m of usage.ctx.values()) {
      merge(c.tools, m.tools); merge(c.kinds, m.kinds);
      const add = (k, src) => { if (src) { c[k].produced += src.produced; c[k].returned += src.returned; c[k].calls += src.calls; } };
      add('all', m.all);
      if (m.dayKey === day) add('today', m.today);
      if (m.weekKey === week) add('week', m.week);
      c.updated = Math.max(c.updated, m.t);
    }
    c.tools.sort((x, y) => y.produced - x.produced); c.tools = c.tools.slice(0, 15);
    c.kinds.sort((x, y) => y.produced - x.produced);
    out.context_mode = c;
  }
  out.updated = usage.updated || null;
  return out;
}

function snapshot() {
  return { rooms: ROOMS, detail: PANEL_DETAIL, agents: [...agents.values()].map(publicAgent), log: log.slice(-60), usage: usageSummary() };
}

function ensureMain(sid) {
  let a = agents.get(sid);
  if (!a) {
    const n = [...agents.values()].filter((x) => x.kind === 'main').length + 1;
    a = { id: sid, tag: '#' + sid.replace(/[^A-Za-z0-9]/g, '').slice(0, 4), kind: 'main', status: 'ocioso',
      room: 'Entrada', since: Date.now(), updated: Date.now(), ts: 0, subs: new Set(), n };
    agents.set(sid, a);
  }
  return a;
}
// Histórico de passagens pelas salas (últimas 36 h, só função + código curto + horário).
const visits = [];
function recordVisit(a) {
  if (!a.room || a.room === 'Entrada') return;
  const last = visits.length && visits[visits.length - 1];
  if (last && last.id === a.id && last.room === a.room) return;
  visits.push({ id: a.id, room: a.room, role: roleOf(a), tag: a.tag, kind: a.kind, t: Date.now() });
  const cut = Date.now() - 36 * 3600e3;
  while (visits.length && (visits[0].t < cut || visits.length > 2000)) visits.shift();
}
function setStatus(a, status, room) {
  if (a.status !== status) { a.status = status; a.since = Date.now(); }
  if (room && room !== a.room) { a.room = room; recordVisit(a); }
  else if (room) a.room = room;
  a.updated = Date.now();
}
function pushLog(entry) {
  entry.id = ++seq; entry.t = Date.now();
  log.push(entry);
  if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
  broadcast('log', entry);
}

const timers = new Map();
function later(key, ms, fn) {
  clearTimeout(timers.get(key));
  const t = setTimeout(() => { timers.delete(key); fn(); scheduleAgents(); }, ms);
  t.unref(); timers.set(key, t);
}

// Subagentes costumam durar poucos segundos: ficam no mínimo SUB_MIN_MS na tela e,
// depois de concluídos, mais SUB_KEEP_MS comemorando antes de sumir.
const SUB_MIN_MS = 15e3, SUB_KEEP_MS = 30e3;
// Quantos agentes livres ficam na Sala de Espera / Sala de Jogos (as vagas das duas salas); os mais antigos saem
const MAX_IDLE = 16;
function pruneIdle() {
  const idle = [...agents.values()].filter((a) => a.status === 'ocioso' && !(a.subs && a.subs.size)).sort((x, y) => y.updated - x.updated);
  for (const a of idle.slice(MAX_IDLE)) {
    agents.delete(a.id);
    const m = a.parent && agents.get(a.parent); if (m && m.subs) m.subs.delete(a.id);
  }
}
function finishSub(main, id) {
  const s = agents.get(id);
  main.subs.delete(id);
  if (!s || s.done) return;
  s.done = true;
  const wait = Math.max(0, SUB_MIN_MS - (Date.now() - (s.created || 0)));
  const done = () => {
    if (agents.get(id) === s) setStatus(s, 'concluido');
    // depois de comemorar, o subagente vai para a Sala de Espera (não some)
    later('sub:' + id, SUB_KEEP_MS, () => { if (agents.get(id) === s && s.done) { setStatus(s, 'ocioso', 'Entrada'); s.tool = null; pruneIdle(); } });
  };
  if (wait) later('subfim:' + id, wait, done); else done();
}

/** Aplica um evento (já validado e reduzido) ao estado. */
function applyEvent(ev) {
  const sid = ev.session_id;
  const main = ensureMain(sid);
  const subId = ev.agent_id ? sid + ':' + ev.agent_id : null;
  const roomHint = [ev.tool_name, ev.agent_type, ev.detail].filter(Boolean).join(' ');
  const stale = ev.ts && ev.ts < main.ts; // eventos fora de ordem não mudam status
  if (ev.ts && !stale) main.ts = ev.ts;

  let target = main;
  if (subId && ev.event !== 'SubagentStart' && ev.event !== 'SubagentStop' && agents.has(subId)) target = agents.get(subId);

  switch (ev.event) {
    case 'SessionStart':
      setStatus(main, 'ocioso', 'Entrada');
      break;
    case 'SessionEnd':
      setStatus(main, 'concluido');
      // ninguém some: depois de comemorar, vai para a Sala de Espera e fica lá esperando
      later('end:' + sid, 8000, () => {
        for (const s of [...main.subs]) finishSub(main, s);
        if (agents.get(sid) === main && main.status === 'concluido') { setStatus(main, 'ocioso', 'Entrada'); main.tool = null; pruneIdle(); }
      });
      break;
    case 'UserPromptSubmit':
      clearTimeout(timers.get('idle:' + sid));
      if (ev.topic) main.topic = ev.topic === 'geral' ? TOPIC_DEFAULT : ev.topic;
      if (!stale) setStatus(main, 'trabalhando', ev.topic ? main.topic : pickRoom(roomHint, main.room === 'Entrada' || main.room === 'Sua mesa / Aprovações' ? 'Operações' : main.room));
      break;
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      clearTimeout(timers.get('idle:' + sid));
      if (stale && target === main) break;
      if (target.done) break; // subagente já terminou: fica comemorando até sumir
      const isTask = ev.tool_name === 'Task' || ev.tool_name === 'Agent';
      target.tool = ev.tool_name || target.tool;
      const st = target === main && (isTask || main.subs.size) ? 'delegando' : 'trabalhando';
      // com assunto conhecido, o agente fica na sala do assunto: Bash/Read/Edit não o mandam para a Tecnologia.
      // Só ferramentas de serviços (mcp__gmail, mcp__canva…) puxam para a sala do serviço.
      const topic = target.topic || main.topic;
      const svc = /^mcp__/i.test(ev.tool_name || '') ? pickRoom(roomHint, null) : null;
      const room = isTask ? target.room
        : topic ? (svc || topic)
        : pickRoom(roomHint, target.room === 'Entrada' || target.room === 'Sua mesa / Aprovações' ? 'Tecnologia' : target.room);
      setStatus(target, st, room);
      break;
    }
    case 'SubagentStart': {
      if (!subId) break;
      let s = agents.get(subId);
      if (!s) {
        s = { id: subId, tag: '#' + ev.agent_id.replace(/[^A-Za-z0-9]/g, '').slice(0, 4), agentType: ev.agent_type || '', kind: 'sub', parent: sid,
          status: 'trabalhando', room: 'Entrada', since: Date.now(), created: Date.now(), updated: Date.now(), ts: 0 };
        agents.set(subId, s);
      }
      s.done = false; clearTimeout(timers.get('sub:' + subId)); clearTimeout(timers.get('subfim:' + subId));
      main.subs.add(subId);
      if (main.topic) s.topic = main.topic;          // o subagente trabalha no mesmo assunto do chefe
      setStatus(s, 'trabalhando', s.topic || pickRoom(roomHint, 'Produto'));
      setStatus(main, 'delegando');
      break;
    }
    case 'SubagentStop': {
      const id = subId && agents.has(subId) ? subId : (!subId ? [...main.subs][0] : null);
      // versões antigas do Claude Code não mandam agent_id: encerra o subagente mais antigo
      if (id && agents.get(id)) finishSub(main, id);
      if (!main.subs.size && main.status === 'delegando') setStatus(main, 'trabalhando');
      break;
    }
    case 'Notification': {
      const nt = String(ev.notification_type || '').toLowerCase();
      if (nt.includes('permission') || nt.includes('elicitation') || ev.needs_approval) {
        setStatus(main, 'aguardando', 'Sua mesa / Aprovações');
      }
      break;
    }
    case 'Stop':
      if (stale) break;
      setStatus(main, main.subs.size ? 'delegando' : 'concluido');
      later('idle:' + sid, 45e3, () => { if (agents.get(sid) && main.status === 'concluido') { setStatus(main, 'ocioso', 'Entrada'); main.tool = null; pruneIdle(); } });
      break;
    default:
      break;
  }

  pushLog({ agent: labelOf(target), agentId: target.id, event: ev.event, tool: ev.tool_name || ev.agent_type || null,
    detail: PANEL_DETAIL === 'normal' ? (ev.detail || null) : null, ok: ev.event !== 'PostToolUseFailure' });
  scheduleAgents();
}

// limpeza de agentes esquecidos (sessão fechada sem SessionEnd)
setInterval(() => {
  const now = Date.now();
  for (const [id, a] of agents) {
    // sessão fechada sem aviso: depois de 45 min parado, o agente vai para a Sala de Espera; livres ficam até 24 h
    if (a.status !== 'ocioso' && now - a.updated > 45 * 60e3) { setStatus(a, 'ocioso', 'Entrada'); a.tool = null; if (a.subs) a.subs.clear(); }
    else if (a.status === 'ocioso' && now - a.updated > 24 * 3600e3) agents.delete(id);
  }
  pruneIdle();
  scheduleAgents();
}, 60e3).unref();

/** Reduz o JSON recebido ao mínimo necessário. Nada além destes campos é guardado. */
function sanitize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const event = clip(raw.event || raw.hook_event_name, 40);
  if (!EVENTS.includes(event)) return null;
  const session_id = cleanId(raw.session_id) || 'sessao';
  const out = { event, session_id };
  const agent_id = cleanId(raw.agent_id); if (agent_id) out.agent_id = agent_id;
  const agent_type = clip(raw.agent_type, 60); if (agent_type) out.agent_type = agent_type;
  const tool = clip(raw.tool_name, 80); if (tool) out.tool_name = tool;
  const nt = clip(raw.notification_type, 40); if (nt) out.notification_type = nt;
  if (raw.needs_approval === true) out.needs_approval = true;
  // assunto do pedido (o hook decide no PC e manda só o nome da sala)
  if (raw.topic === 'geral' || (TOPIC_ROOMS.includes(raw.topic))) out.topic = raw.topic;
  if (typeof raw.ts === 'number' && isFinite(raw.ts)) out.ts = raw.ts;
  if (PANEL_DETAIL === 'normal') { const d = clip(raw.detail, 120); if (d) out.detail = d; }
  return out;
}

// ---------------------------------------------------------------- processos (agentes gestores de processos)
// Cada projeto manda o seu docs/processos.md e o mural; guardamos o último de cada projeto + ramo.
const processos = new Map();
const cleanText = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, n) : '');
function applyProcessos(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const projeto = clip(raw.projeto, 80), ramo = clip(raw.ramo, 120) || '';
  if (!projeto || !/^[\w .@+-]{1,80}$/.test(projeto)) return false;
  const key = projeto + '|' + ramo;
  processos.set(key, { projeto, ramo, session_id: cleanId(raw.session_id) || null, t: Date.now(),
    mtime: num(raw.mtime, 1e14) || null, processos: cleanText(raw.processos, 60000), mural: cleanText(raw.mural, 16000) });
  if (processos.size > 60) { const old = [...processos.entries()].sort((a, b) => a[1].t - b[1].t)[0]; processos.delete(old[0]); }
  return true;
}
function processosList() {
  return [...processos.values()].sort((a, b) => b.t - a.t).map((p) => {
    const a = p.session_id && agents.get(p.session_id);
    return Object.assign({}, p, { agente: a ? { name: labelOf(a), role: roleOf(a), status: a.status, room: a.room, action: actionOf(a) } : null });
  });
}

// ---------------------------------------------------------------- painel do servidor (Render)
const evTimes = [];
let renderCache = { t: 0, data: null, err: null };
function renderGet(pathname) {
  return new Promise((resolve, reject) => {
    const r = require('https').request({ host: 'api.render.com', path: '/v1' + pathname, method: 'GET', timeout: 6000,
      headers: { Authorization: 'Bearer ' + RENDER_API_KEY, Accept: 'application/json' } }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (c) => { if (b.length < 200000) b += c; });
      res.on('end', () => { if (res.statusCode !== 200) return reject(new Error('Render respondeu ' + res.statusCode)); try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    r.on('timeout', () => r.destroy(new Error('tempo esgotado')));
    r.on('error', reject); r.end();
  });
}
const DEPLOY_STATUS = new Set(['created', 'queued', 'build_in_progress', 'update_in_progress', 'pre_deploy_in_progress', 'live',
  'deactivated', 'build_failed', 'update_failed', 'pre_deploy_failed', 'canceled']);
async function renderInfo() {
  if (!RENDER_API_KEY || !RENDER_SERVICE_ID) return null;
  if (Date.now() - renderCache.t < 30e3) return renderCache;           // no máximo 1 consulta a cada 30 s
  renderCache.t = Date.now();
  try {
    const [svc, deps] = await Promise.all([renderGet('/services/' + encodeURIComponent(RENDER_SERVICE_ID)), renderGet('/services/' + encodeURIComponent(RENDER_SERVICE_ID) + '/deploys?limit=6')]);
    const deploys = (Array.isArray(deps) ? deps : []).map((x) => x && x.deploy).filter(Boolean).map((d) => ({
      status: DEPLOY_STATUS.has(d.status) ? d.status : 'outro',
      msg: clip(String((d.commit && d.commit.message) || '').split('\n')[0], 90) || null,
      commit: d.commit && typeof d.commit.id === 'string' ? d.commit.id.slice(0, 7) : null,
      trigger: clip(d.trigger, 30) || null,
      created: Date.parse(d.createdAt) || null, finished: Date.parse(d.finishedAt) || null,
    }));
    renderCache.data = { name: clip(svc && svc.name, 60), suspended: svc && svc.suspended === 'suspended', plan: clip(svc && svc.serviceDetails && svc.serviceDetails.plan, 20), deploys };
    renderCache.err = null;
  } catch (e) { renderCache.err = clip(e.message, 80); }
  return renderCache;
}
async function serverStatus() {
  const now = Date.now(), m = process.memoryUsage();
  const r = await renderInfo();
  return {
    up_since: STARTED_AT, now,
    commit: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || null,
    branch: clip(process.env.RENDER_GIT_BRANCH, 40) || null,
    on_render: !!process.env.RENDER || !!RENDER_SERVICE_ID,
    mem_mb: Math.round(m.rss / 1048576),
    live_clients: clients.size,
    events_min: evTimes.filter((t) => now - t < 60e3).length,
    agents: agents.size,
    working: [...agents.values()].filter((a) => a.status === 'trabalhando' || a.status === 'delegando').length,
    render: r ? (r.data ? Object.assign({ checked: r.t }, r.data) : { error: r.err || 'sem dados ainda', checked: r.t }) : { disabled: true },
  };
}

// ---------------------------------------------------------------- SSE
const clients = new Set();
function broadcast(type, data) {
  const msg = 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const c of clients) c.write(msg);
}
let agentsTimer = null;
function scheduleAgents() {
  if (agentsTimer) return;
  agentsTimer = setTimeout(() => { agentsTimer = null; broadcast('agents', [...agents.values()].map(publicAgent)); }, 80);
}
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 15e3).unref();

// ---------------------------------------------------------------- demo
let demoRunning = false;
function runDemo() {
  if (demoRunning) return false;
  demoRunning = true;
  const sid = 'demo-' + b64u(crypto.randomBytes(3));
  const steps = [
    [0, { event: 'SessionStart' }],
    [1200, { event: 'UserPromptSubmit' }],
    [2500, { event: 'PreToolUse', tool_name: 'Read' }],
    [3500, { event: 'PostToolUse', tool_name: 'Read' }],
    [4500, { event: 'PreToolUse', tool_name: 'Edit' }],
    [5500, { event: 'PostToolUse', tool_name: 'Edit' }],
    [6500, { event: 'PreToolUse', tool_name: 'Task' }],
    [7000, { event: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore' }],
    [8000, { event: 'SubagentStart', agent_id: 'a2', agent_type: 'general-purpose' }],
    [9500, { event: 'PreToolUse', tool_name: 'WebSearch', agent_id: 'a1' }],
    [11000, { event: 'Notification', notification_type: 'permission_prompt' }],
    [15000, { event: 'PostToolUse', tool_name: 'Bash' }],
    [16500, { event: 'SubagentStop', agent_id: 'a1' }],
    [18000, { event: 'SubagentStop', agent_id: 'a2' }],
    [19000, { event: 'PreToolUse', tool_name: 'Write' }],
    [20500, { event: 'Stop' }],
    [26000, { event: 'SessionEnd' }],
  ];
  for (const [ms, e] of steps) {
    setTimeout(() => applyEvent(Object.assign({ session_id: sid, ts: Date.now() }, e)), ms).unref();
  }
  setTimeout(() => { demoRunning = false; }, 27000).unref();
  return true;
}

// ---------------------------------------------------------------- páginas
const INDEX = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const APPJS = fs.readFileSync(path.join(__dirname, 'public', 'app.js'));
const OFFICE3D = fs.readFileSync(path.join(__dirname, 'public', 'office3d.js'));
const PROCJS = fs.readFileSync(path.join(__dirname, 'public', 'processos.js'));
const NUVEM_HOOK = fs.readFileSync(path.join(__dirname, 'nuvem-hook.js'));
// Modelos 3D (CC0) e o carregador do three.js: lidos e comprimidos uma vez ao iniciar
const gzip = (b) => require('zlib').gzipSync(b, { level: 9 });
const EXTRAS = fs.readFileSync(path.join(__dirname, 'public', 'vendor', 'three-extras.min.js'));
const EXTRAS_GZ = gzip(EXTRAS);
const MODELS = new Map();
try {
  for (const f of fs.readdirSync(path.join(__dirname, 'public', 'models'))) {
    if (/^[A-Za-z0-9_-]{1,60}\.glb$/.test(f)) { const b = fs.readFileSync(path.join(__dirname, 'public', 'models', f)); MODELS.set(f, { b, gz: gzip(b) }); }
  }
} catch (e) { /* sem modelos: o painel usa os bonecos desenhados */ }
// three.js (MIT) já comprimido: ~600 KB viram ~150 KB
const THREEJS = fs.readFileSync(path.join(__dirname, 'public', 'vendor', 'three.min.js'));
const THREEJS_GZ = require('zlib').gzipSync(THREEJS, { level: 9 });
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function loginPage(msg) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Escritório de Agentes · Entrar</title><style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:16px}
form{background:#161b22;border:1px solid #2a313c;border-radius:14px;padding:30px;width:100%;max-width:380px}
h1{font-size:20px;margin:0 0 4px}p{color:#8b949e;font-size:14px;margin:0 0 20px}
input{width:100%;height:44px;border-radius:8px;border:1px solid #2a313c;background:#0d1117;color:#e6edf3;padding:0 12px;font-size:16px;margin-bottom:14px}
button{width:100%;height:44px;border:0;border-radius:8px;background:#4f8cff;color:#fff;font-weight:700;font-size:15px;cursor:pointer}
.err{color:#ff7b72;font-size:14px;margin:-6px 0 12px}</style></head><body>
<form method="post" action="/login"><h1>Escritório de Agentes</h1><p>Acesso restrito</p>
${msg ? `<div class="err">${esc(msg)}</div>` : ''}
<input type="password" name="senha" placeholder="Senha" autocomplete="current-password" autofocus required>
<button type="submit">Entrar</button></form></body></html>`;
}

// ---------------------------------------------------------------- servidor
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = clientIp(req);
  try {
    if (p === '/healthz') return send(req, res, 200, 'ok');

    // ---- hook
    if (p === '/processos' && req.method === 'POST') {
      if (!limitEvent(ip)) return send(req, res, 429, 'muitas requisições', null, { 'Retry-After': '60' });
      if (AUTH_HOOK) {
        const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
        if (!m || !safeEqual(m[1].trim(), HOOK_TOKEN)) { req.resume(); return send(req, res, 401, 'não autorizado', null, { 'WWW-Authenticate': 'Bearer' }); }
      }
      let body;
      try { body = await readBody(req, 128 * 1024); } catch (e) { return send(req, res, 413, 'corpo grande demais', null, { Connection: 'close' }); }
      let raw; try { raw = JSON.parse(body); } catch { return send(req, res, 400, 'json inválido'); }
      if (!applyProcessos(raw)) return send(req, res, 400, 'registro inválido');
      broadcast('processos', { t: Date.now() });
      return json(req, res, 200, { ok: true });
    }

    // hook das sessões na nuvem (sem segredos dentro); exige o token do hook, que o proxy da nuvem injeta
    if (p === '/nuvem-hook.js' && req.method === 'GET') {
      if (AUTH_HOOK) {
        const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
        if (!m || !safeEqual(m[1].trim(), HOOK_TOKEN)) return send(req, res, 401, 'não autorizado', null, { 'WWW-Authenticate': 'Bearer' });
      }
      return send(req, res, 200, NUVEM_HOOK, 'text/javascript; charset=utf-8');
    }
    if (p === '/usage') {
      if (req.method !== 'POST') return send(req, res, 405, 'método não permitido', null, { Allow: 'POST' });
      if (!limitEvent(ip)) return send(req, res, 429, 'muitas requisições', null, { 'Retry-After': '60' });
      if (AUTH_HOOK) {
        const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
        if (!m || !safeEqual(m[1].trim(), HOOK_TOKEN)) { req.resume(); return send(req, res, 401, 'não autorizado', null, { 'WWW-Authenticate': 'Bearer' }); }
      }
      let body;
      try { body = await readBody(req, 4096); } catch (e) { return send(req, res, 413, 'corpo grande demais', null, { Connection: 'close' }); }
      let raw; try { raw = JSON.parse(body); } catch { return send(req, res, 400, 'json inválido'); }
      const u = sanitizeUsage(raw);
      if (!u) return send(req, res, 400, 'uso inválido');
      applyUsage(u);
      broadcast('usage', usageSummary());
      return json(req, res, 200, { ok: true });
    }

    if (p === '/event') {
      if (req.method !== 'POST') return send(req, res, 405, 'método não permitido', null, { Allow: 'POST' });
      if (!limitEvent(ip)) return send(req, res, 429, 'muitas requisições', null, { 'Retry-After': '60' });
      if (AUTH_HOOK) {
        const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
        if (!m || !safeEqual(m[1].trim(), HOOK_TOKEN)) { req.resume(); return send(req, res, 401, 'não autorizado', null, { 'WWW-Authenticate': 'Bearer' }); }
      }
      let body;
      try { body = await readBody(req, MAX_BODY); } catch (e) { return send(req, res, e.code === 413 ? 413 : 400, e.code === 413 ? 'corpo grande demais' : 'erro', null, { Connection: 'close' }); }
      let raw; try { raw = JSON.parse(body); } catch { return send(req, res, 400, 'json inválido'); }
      const ev = sanitize(raw);
      if (!ev) return send(req, res, 400, 'evento inválido');
      applyEvent(ev);
      evTimes.push(Date.now()); if (evTimes.length > 2000) evTimes.splice(0, evTimes.length - 2000);
      return json(req, res, 200, { ok: true });
    }

    if (!limitGeneral(ip)) return send(req, res, 429, 'muitas requisições', null, { 'Retry-After': '60' });

    // ---- login
    if (p === '/login') {
      if (!AUTH_PANEL) return send(req, res, 302, '', null, { Location: '/' });
      if (req.method === 'GET') return send(req, res, 200, loginPage(), 'text/html; charset=utf-8');
      if (req.method !== 'POST') return send(req, res, 405, 'método não permitido');
      if (limitLogin.blocked(ip) || limitLoginGlobal.blocked('all')) return send(req, res, 429, loginPage('Muitas tentativas. Aguarde 15 minutos.'), 'text/html; charset=utf-8', { 'Retry-After': '900' });
      let body; try { body = await readBody(req, 4096); } catch { return send(req, res, 413, 'corpo grande demais', null, { Connection: 'close' }); }
      const senha = new URLSearchParams(body).get('senha') || '';
      if (!safeEqual(senha, PANEL_PASSWORD)) {
        limitLogin(ip); limitLoginGlobal('all');
        await new Promise((r) => setTimeout(r, 400));
        return send(req, res, 401, loginPage('Senha incorreta.'), 'text/html; charset=utf-8');
      }
      const cookie = 'ao_sess=' + makeSession() + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + SESSION_DAYS * 86400 + (isHttps(req) ? '; Secure' : '');
      return send(req, res, 303, '', null, { Location: '/', 'Set-Cookie': cookie });
    }
    if (p === '/logout') {
      return send(req, res, 303, '', null, { Location: '/login', 'Set-Cookie': 'ao_sess=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + (isHttps(req) ? '; Secure' : '') });
    }

    // ---- daqui para baixo, tudo exige login
    if (!authed(req)) {
      if (p === '/' && req.method === 'GET') return send(req, res, 302, '', null, { Location: '/login' });
      return send(req, res, 401, 'não autorizado');
    }

    if (p === '/' && req.method === 'GET') return send(req, res, 200, INDEX, 'text/html; charset=utf-8');
    if (p === '/app.js' && req.method === 'GET') return send(req, res, 200, APPJS, 'text/javascript; charset=utf-8');
    if (p === '/office3d.js' && req.method === 'GET') return send(req, res, 200, OFFICE3D, 'text/javascript; charset=utf-8');
    if (req.method === 'GET' && (p === '/vendor/three-extras.min.js' || p === '/models/lista.json' || p.startsWith('/models/'))) {
      const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      const cache = { 'Cache-Control': 'private, max-age=604800', Vary: 'Accept-Encoding' };
      if (p === '/models/lista.json') return json(req, res, 200, [...MODELS.keys()].map((f) => f.replace(/\.glb$/, '')));
      if (p === '/vendor/three-extras.min.js') return send(req, res, 200, gz ? EXTRAS_GZ : EXTRAS, 'text/javascript; charset=utf-8', Object.assign(cache, gz ? { 'Content-Encoding': 'gzip' } : {}));
      const m = MODELS.get(p.slice('/models/'.length));
      if (!m) return send(req, res, 404, 'não encontrado');
      return send(req, res, 200, gz ? m.gz : m.b, 'model/gltf-binary', Object.assign(cache, gz ? { 'Content-Encoding': 'gzip' } : {}));
    }
    if (p === '/vendor/three.min.js' && req.method === 'GET') {
      const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      return send(req, res, 200, gz ? THREEJS_GZ : THREEJS, 'text/javascript; charset=utf-8',
        Object.assign({ 'Cache-Control': 'private, max-age=604800', Vary: 'Accept-Encoding' }, gz ? { 'Content-Encoding': 'gzip' } : {}));
    }
    if (p === '/state' && req.method === 'GET') return json(req, res, 200, snapshot());
    if (p === '/servidor' && req.method === 'GET') return json(req, res, 200, await serverStatus());
    if (p === '/processos' && req.method === 'GET') return json(req, res, 200, processosList());
    if (p === '/processos.js' && req.method === 'GET') return send(req, res, 200, PROCJS, 'text/javascript; charset=utf-8');
    if (p === '/history' && req.method === 'GET') {
      const since = Math.max(Number(url.searchParams.get('since')) || 0, Date.now() - 36 * 3600e3);
      return json(req, res, 200, visits.filter((v) => v.t >= since).map(({ room, role, tag, kind, t }) => ({ room, role, tag, kind, t })));
    }

    if (p === '/events' && req.method === 'GET') {
      if (clients.size >= MAX_SSE_CLIENTS) return send(req, res, 503, 'muitas conexões');
      res.writeHead(200, baseHeaders(req, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      }));
      req.socket.setNoDelay(true);
      req.socket.setKeepAlive(true, 30e3);
      res.write('retry: 3000\n');
      res.write('event: state\ndata: ' + JSON.stringify(snapshot()) + '\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (p === '/demo') {
      if (req.method !== 'POST') return send(req, res, 405, 'método não permitido');
      // proteção contra CSRF: cabeçalho customizado + mesma origem
      if (req.headers['x-requested-with'] !== 'agentes-office') return send(req, res, 403, 'proibido');
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) return send(req, res, 403, 'proibido');
      req.resume();
      return json(req, res, 200, { ok: runDemo() });
    }

    return send(req, res, 404, 'não encontrado');
  } catch (e) {
    console.error('[agentes-office] erro:', e && e.message);
    if (!res.headersSent) send(req, res, 500, 'erro interno');
    else res.end();
  }
});
server.requestTimeout = 0;          // SSE é longo
server.headersTimeout = 15e3;
server.keepAliveTimeout = 65e3;

server.listen(PORT, HOST, () => {
  console.log(`[agentes-office] ouvindo em http://${HOST}:${server.address().port}` +
    ` | senha do painel: ${AUTH_PANEL ? 'ativa' : 'DESATIVADA (só local)'}` +
    ` | token do hook: ${AUTH_HOOK ? 'ativo' : 'DESATIVADO (só local)'}` +
    ` | detalhe: ${PANEL_DETAIL}`);
});

function shutdown() { for (const c of clients) c.end(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

module.exports = { server, sanitize, pickRoom };
