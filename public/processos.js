'use strict';
/*
 * Menu "Processos": junta o registro de processos (docs/processos.md) e o mural de mudanças
 * de cada projeto/sessão, mandados pelo hook. Monta tudo com DOM (sem innerHTML com dados).
 */
(function () {
  var view = document.getElementById('procview'), main = document.querySelector('main');
  var tabOffice = document.getElementById('tab-escritorio'), tabProc = document.getElementById('tab-processos');
  if (!view || !main || !tabOffice || !tabProc) return;
  var listEl = document.getElementById('proc-list'), detEl = document.getElementById('proc-det'), filtEl = document.getElementById('proc-filtros');
  var data = [], sel = null, filtro = 'todos', timer = null;

  var el = function (tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  var OFF = 4 * 3600e3, p2 = function (n) { return (n < 10 ? '0' : '') + n; };
  var hm = function (ms) { var d = new Date(ms - OFF); return p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()); };
  var ago = function (ms) {
    var m = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (m < 1) return 'agora'; if (m < 60) return 'há ' + m + ' min';
    var h = Math.floor(m / 60); if (h < 24) return 'há ' + h + ' h';
    return 'há ' + Math.floor(h / 24) + ' dia(s)';
  };
  var ST = { trabalhando: ['trabalhando', '#4f8cff'], delegando: ['delegando', '#a371f7'], aguardando: ['aguardando você', '#f0883e'],
    concluido: ['concluído', '#3fb950'], ocioso: ['livre', '#8b949e'] };

  // ---------------------------------------------------------------- leitura do markdown do gestor de processos
  function sections(md) {
    var out = {}, cur = '_', lines = String(md || '').split(/\r?\n/);
    out[cur] = [];
    lines.forEach(function (l) {
      var m = /^##\s+(.+?)\s*$/.exec(l);
      if (m) { cur = m[1].toLowerCase(); out[cur] = []; } else out[cur].push(l);
    });
    return out;
  }
  function find(secs, words) {
    var keys = Object.keys(secs);
    for (var i = 0; i < keys.length; i++) for (var j = 0; j < words.length; j++) if (keys[i].indexOf(words[j]) >= 0) return { title: keys[i], lines: secs[keys[i]] };
    return null;
  }
  function table(lines) {
    var rows = (lines || []).filter(function (l) { return /^\s*\|/.test(l); }).map(function (l) {
      return l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(function (c) { return c.trim(); });
    });
    rows = rows.filter(function (r) { return !r.every(function (c) { return /^:?-{2,}:?$/.test(c) || c === ''; }); });
    return { head: rows[0] || [], rows: rows.slice(1).filter(function (r) { return r.some(function (c) { return c && c !== '—' && c !== '-'; }); }) };
  }
  function checklist(lines) {
    var items = [];
    (lines || []).forEach(function (l) {
      var m = /^\s*[-*]\s+\[( |x|X)\]\s+(.+)$/.exec(l);
      if (!m) return;
      var txt = m[2].trim(), date = null;
      var dm = /\s+[—–-]\s+(\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}(?:\/\d{2,4})?)\s*$/.exec(txt);
      if (dm) { date = dm[1]; txt = txt.slice(0, dm.index).trim(); }
      items.push({ done: m[1] !== ' ', text: clean(txt), date: date });
    });
    return items;
  }
  var clean = function (t) { return String(t).replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'); };
  function flow(lines) {
    var line = (lines || []).map(function (l) { return l.trim(); }).filter(function (l) { return l && !/^\|/.test(l); })[0] || '';
    line = line.replace(/^[-*]\s+/, '');
    if (!line) return [];
    return line.split(/\s*(?:→|->|⇒|»|>|\|)\s*/).filter(Boolean).map(function (e) {
      var done = /✓|✅|\[x\]/i.test(e), now = /▶|\[atual\]|\(atual\)|\*\*/.test(e);
      return { name: clean(e.replace(/✓|✅|▶|\[x\]|\[atual\]|\(atual\)/gi, '')).trim(), done: done && !now, now: now };
    }).filter(function (e) { return e.name; });
  }
  function mural(md) {
    var out = [], cur = null;
    String(md || '').split(/\r?\n/).forEach(function (l) {
      var m = /^##\s+(.+)$/.exec(l);
      if (m) { cur = { title: clean(m[1]), body: [] }; out.push(cur); }
      else if (cur && l.trim()) cur.body.push(clean(l.replace(/^[-*]\s+/, '').trim()));
    });
    return out.reverse().sort(function (a, b) { return b.title < a.title ? -1 : 1; });
  }
  function parse(p) {
    var s = sections(p.processos);
    var ck = find(s, ['checklist']), rg = find(s, ['regras']), fl = find(s, ['fluxo']), au = find(s, ['auditoria']),
      ind = find(s, ['indicador']), pr = find(s, ['proposta']);
    var items = ck ? checklist(ck.lines) : [];
    var aud = au ? table(au.lines) : { head: [], rows: [] };
    return { items: items, done: items.filter(function (i) { return i.done; }).length, regras: rg ? table(rg.lines) : { head: [], rows: [] },
      fluxo: fl ? flow(fl.lines) : [], auditoria: aud, indicadores: ind ? table(ind.lines) : { head: [], rows: [] },
      propostas: pr ? table(pr.lines) : { head: [], rows: [] }, mural: mural(p.mural) };
  }

  // ---------------------------------------------------------------- lista à esquerda
  function pct(x) { return x.items.length ? Math.round(100 * x.done / x.items.length) : 0; }
  function stateOf(p, x) {
    if (p.agente && ST[p.agente.status]) return p.agente.status;
    if (x.items.length && x.done === x.items.length) return 'concluido';
    return Date.now() - p.t < 30 * 60e3 ? 'ocioso' : 'parado';
  }
  function chip(state) {
    var st = state === 'parado' ? ['parado', '#6e7681'] : (ST[state] || ST.ocioso);
    var c = el('span', 'pc-chip', st[0]); c.style.background = st[1] + '26'; c.style.color = st[1]; return { el: c, color: st[1] };
  }
  function renderFiltros() {
    filtEl.replaceChildren();
    [['todos', 'Todos'], ['andamento', 'Em andamento'], ['desvio', 'Com desvio'], ['concluidos', 'Concluídos']].forEach(function (f) {
      var b = el('button', 'pc-f' + (filtro === f[0] ? ' on' : ''), f[1]); b.type = 'button';
      b.addEventListener('click', function () { filtro = f[0]; render(); });
      filtEl.append(b);
    });
  }
  function render() {
    renderFiltros();
    listEl.replaceChildren();
    var items = data.map(function (p) { var x = parse(p); return { p: p, x: x, state: stateOf(p, x) }; }).filter(function (it) {
      if (filtro === 'andamento') return it.state !== 'concluido' && pct(it.x) < 100;
      if (filtro === 'desvio') return it.x.auditoria.rows.length > 0;
      if (filtro === 'concluidos') return it.state === 'concluido' || (it.x.items.length && pct(it.x) === 100);
      return true;
    });
    if (!items.length) {
      listEl.append(el('div', 'pc-empty', data.length ? 'Nada neste filtro.' : 'Nenhum projeto com gestor de processos ainda. Quando uma sessão tiver docs/processos.md, ela aparece aqui sozinha.'));
    }
    items.forEach(function (it) {
      var p = it.p, x = it.x, key = p.projeto + '|' + p.ramo;
      var card = el('button', 'pc-card' + (sel === key ? ' sel' : '')); card.type = 'button';
      var row = el('div', 'pc-row'); row.append(el('span', 'pc-nm', p.projeto));
      var c = chip(it.state); row.append(c.el); card.append(row);
      card.append(el('div', 'pc-sub', [p.ramo ? 'ramo ' + p.ramo : 'sem ramo', p.agente ? p.agente.name : 'sem sessão ativa', ago(p.t)].join(' · ')));
      var bar = el('div', 'pc-bar'), fill = el('i'); fill.style.width = pct(x) + '%'; fill.style.background = c.color; bar.append(fill); card.append(bar);
      var foot = el('div', 'pc-pct');
      foot.append(el('span', null, x.items.length ? 'Checklist ' + x.done + ' de ' + x.items.length + (x.auditoria.rows.length ? ' · ' + x.auditoria.rows.length + ' desvio(s)' : '') : 'sem checklist ainda'),
        el('span', null, x.items.length ? pct(x) + '%' : ''));
      card.append(foot);
      card.addEventListener('click', function () { sel = key; render(); });
      listEl.append(card);
    });
    if (!sel && items.length) sel = items[0].p.projeto + '|' + items[0].p.ramo;
    var cur = items.filter(function (it) { return it.p.projeto + '|' + it.p.ramo === sel; })[0] || items[0];
    renderDetail(cur);
  }

  // ---------------------------------------------------------------- detalhe à direita
  function box(title, extra) {
    var b = el('div', 'pc-box'), h = el('h3'); h.append(el('span', null, title), el('span', null, extra || '')); b.append(h); return b;
  }
  function tableEl(t, max) {
    var tb = el('table', 'pc-tab');
    if (t.head.length) { var tr = el('tr'); t.head.forEach(function (c) { tr.append(el('th', null, clean(c))); }); tb.append(tr); }
    t.rows.slice(0, max || 50).forEach(function (r) {
      var tr2 = el('tr');
      r.forEach(function (c) {
        var td = el('td'), v = clean(c);
        if (/^(proposta|aprovada|feita|recusada)$/i.test(v)) {
          var col = { proposta: '#e3b341', aprovada: '#3fb950', feita: '#4f8cff', recusada: '#8b949e' }[v.toLowerCase()];
          var ch = el('span', 'pc-chip', v); ch.style.background = col + '26'; ch.style.color = col; td.append(ch);
        } else td.textContent = v;
        tr2.append(td);
      });
      tb.append(tr2);
    });
    return tb;
  }
  function renderDetail(it) {
    detEl.replaceChildren();
    if (!it) { detEl.append(el('div', 'pc-empty', 'Escolha um projeto à esquerda.')); return; }
    var p = it.p, x = it.x;
    var head = el('div', 'pc-dh'); head.append(el('h2', null, p.projeto));
    var c = chip(it.state); if (p.agente) c.el.textContent += ' · ' + p.agente.name; head.append(c.el);
    head.append(el('span', 'pc-sub', (p.ramo ? 'ramo ' + p.ramo + ' · ' : '') + 'atualizado ' + ago(p.t) + (p.agente && p.agente.action ? ' · ' + p.agente.action : '')));
    detEl.append(head);
    if (x.fluxo.length) {
      var fl = el('div', 'pc-flow');
      x.fluxo.forEach(function (e) { fl.append(el('span', 'pc-st' + (e.done ? ' ok' : e.now ? ' now' : ''), (e.done ? '✓ ' : e.now ? '▶ ' : '') + e.name)); });
      detEl.append(fl);
    }
    var kpi = el('div', 'pc-kpi');
    var k = function (v, l) { var d = el('div', 'pc-k'); d.append(el('b', null, v), el('span', null, l)); kpi.append(d); };
    k(x.items.length ? pct(x) + '%' : '—', 'checklist da entrega');
    k(String(x.regras.rows.length), 'regras vigentes');
    k(String(x.auditoria.rows.length), 'desvios na auditoria');
    k(String(x.propostas.rows.filter(function (r) { return r.some(function (c) { return /^proposta$/i.test(clean(c)); }); }).length), 'propostas para você aprovar');
    detEl.append(kpi);
    var grid = el('div', 'pc-grid');
    var ck = box('Checklist da entrega atual', x.items.length ? x.done + '/' + x.items.length : '');
    if (!x.items.length) ck.append(el('div', 'pc-empty', 'Sem checklist ainda: o gestor cria a seção "Checklist da entrega atual" em docs/processos.md.'));
    x.items.forEach(function (i) {
      var r = el('div', 'pc-ck' + (i.done ? ' done' : '')); r.append(el('i', 'pc-cb' + (i.done ? ' x' : '')), el('span', null, i.text), el('span', 'pc-who', i.date || ''));
      ck.append(r);
    });
    grid.append(ck);
    var right = el('div', 'pc-col');
    var pr = box('Propostas de melhoria', String(x.propostas.rows.length));
    if (x.propostas.rows.length) pr.append(tableEl(x.propostas, 12)); else pr.append(el('div', 'pc-empty', 'Nenhuma proposta.'));
    right.append(pr);
    var au = box('Auditoria', x.auditoria.rows.length + ' desvio(s)');
    if (x.auditoria.rows.length) au.append(tableEl(x.auditoria, 10)); else au.append(el('div', 'pc-empty', 'Nenhum desvio registrado.'));
    right.append(au);
    grid.append(right);
    var rg = box('Regras vigentes', String(x.regras.rows.length));
    if (x.regras.rows.length) rg.append(tableEl(x.regras, 40)); else rg.append(el('div', 'pc-empty', 'Nenhuma regra registrada.'));
    rg.classList.add('pc-wide'); grid.append(rg);
    if (x.indicadores.rows.length) { var ind = box('Indicadores', ''); ind.append(tableEl(x.indicadores, 20)); ind.classList.add('pc-wide'); grid.append(ind); }
    var mu = box('Mural de mudanças', x.mural.length ? 'últimas' : '');
    if (!x.mural.length) mu.append(el('div', 'pc-empty', 'Mural vazio.'));
    x.mural.slice(0, 8).forEach(function (m) { var d = el('div', 'pc-mu'); d.append(el('b', null, m.title)); if (m.body.length) d.append(document.createTextNode(' · ' + m.body.slice(0, 3).join(' '))); mu.append(d); });
    mu.classList.add('pc-wide'); grid.append(mu);
    detEl.append(grid);
  }

  // ---------------------------------------------------------------- carregar e alternar menus
  function load() {
    return fetch('/processos', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) {
      if (r.status === 401) { location.href = '/login'; return null; }
      return r.ok ? r.json() : null;
    }).then(function (d) { if (d) { data = d; render(); } }).catch(function () { /* tenta de novo */ });
  }
  function show(proc) {
    view.hidden = !proc; main.hidden = proc; document.body.classList.toggle('proc', proc);
    tabProc.classList.toggle('on', proc); tabOffice.classList.toggle('on', !proc);
    try { localStorage.setItem('ao-menu', proc ? 'processos' : 'escritorio'); } catch (e) { /* sem armazenamento */ }
    clearInterval(timer);
    if (proc) { load(); timer = setInterval(load, 15000); }
    window.dispatchEvent(new Event('resize'));
  }
  tabOffice.addEventListener('click', function () { show(false); });
  tabProc.addEventListener('click', function () { show(true); });
  var start = false;
  try { start = localStorage.getItem('ao-menu') === 'processos' || /[?&]menu=processos/.test(location.search); } catch (e) { /* nada */ }
  show(start);
})();
