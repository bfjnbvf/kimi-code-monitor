(() => {
  if (window.__kcsInjected) return;
  window.__kcsInjected = true;
  const config = window.__KCS_CONFIG || {};
  let full = false;
  let requestSeq = 0;
  let customRange = null;
  let activeSearch = null;
  const PAGE_SIZE = 30;

  const css = `
    .kcs-bar{display:none;align-items:center;gap:8px;row-gap:6px;flex-wrap:wrap;margin:0 22px;padding:4px 0 8px;color:var(--color-text-muted);font-size:12px;position:relative}
    .kcs-bar.on{display:flex}
    .kcs-group{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
    .kcs-group.right{margin-left:auto}
    .kcs-select{position:relative;display:inline-block}
    .kcs-select-trigger{display:flex;align-items:center;justify-content:center;padding:3px 8px;border:var(--p-hairline) solid var(--color-line-strong);border-radius:var(--radius-md);background:transparent;color:var(--color-text);font:inherit;cursor:pointer;white-space:nowrap}
    .kcs-select-trigger:hover{border-color:var(--color-line-strong);background:var(--color-hover)}
    .kcs-select-menu{position:absolute;z-index:30;top:calc(100% + 4px);left:0;min-width:100%;padding:4px;border:var(--p-hairline) solid var(--color-line-strong);border-radius:var(--radius-md);background:var(--color-menu-bg,#fff);box-shadow:var(--shadow-lg,0 8px 24px rgb(0 0 0 / 14%))}
    .kcs-select-menu.right{left:auto;right:0}
    .kcs-select-option{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:30px;padding:4px 8px;border:0;border-radius:5px;background:transparent;color:var(--color-text);font:inherit;font-size:12px;text-align:left;cursor:pointer;white-space:nowrap}
    .kcs-select-option:hover{background:var(--color-hover)}
    .kcs-select-option.active{background:var(--color-selected);color:var(--color-accent-hover)}
    .kcs-date-panel{position:absolute;z-index:31;top:calc(100% + 4px);right:0;display:flex;align-items:center;gap:6px;padding:8px;border:var(--p-hairline) solid var(--color-line-strong);border-radius:var(--radius-md);background:var(--color-menu-bg,#fff);box-shadow:var(--shadow-lg,0 8px 24px rgb(0 0 0 / 14%))}
    .kcs-date-panel input{padding:3px 6px;border:var(--p-hairline) solid var(--color-line-strong);border-radius:var(--radius-md,6px);background:transparent;color:var(--color-text);font:inherit;font-size:12px}
    .kcs-date-panel button{padding:3px 9px;border:0;border-radius:5px;background:var(--color-accent);color:#fff;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
    .kcs-results{display:none;flex:1;min-height:0;overflow-y:auto}
    .kcs-results.on{display:block}
    .kcs-results .sd-list{display:block;padding:4px 8px;max-height:none;overflow-y:auto}
    /* 客户端的 Vue 作用域标识随构建变化，结果行只依赖主题变量。 */
    .kcs-results button.sd-row{appearance:none;display:flex;flex-direction:column;gap:2px;box-sizing:border-box;width:100%;margin:0;padding:var(--space-2,8px) var(--space-3,12px);border:0;border-radius:var(--radius-md,8px);box-shadow:none;background:transparent;cursor:pointer;text-align:left;font:inherit;color:var(--color-text,inherit)}
    .kcs-results .sd-row:hover{background:var(--color-hover,rgba(127,127,127,.1))}
    .kcs-results .sd-row:focus-visible{background:var(--color-selected,rgba(127,127,127,.15));outline:2px solid var(--color-accent,Highlight);outline-offset:-2px}
    .kcs-results .sd-line1,.kcs-results .sd-line2{display:flex;min-width:0;align-items:baseline;gap:var(--space-2,8px)}
    .kcs-results .sd-title,.kcs-results .sd-meta-ws{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .kcs-results .sd-title{flex:1;font-size:var(--text-base,14px)}
    .kcs-results .sd-time{flex:none;font-size:var(--text-xs,12px);color:var(--color-text-faint,inherit)}
    .kcs-results .sd-line2{align-items:center;gap:var(--space-1,4px);font-size:var(--text-xs,12px);color:var(--color-text-muted,inherit)}
    .kcs-results .sd-meta-ws:first-child{max-width:40%}
    .kcs-results .sd-row mark,.kcs-results .sd-row .sd-title mark,.kcs-results .sd-row .sd-line2 mark{background:#ffe08a!important;color:#1f2328!important;font-weight:600!important;border-radius:3px;padding:0 2px}
    .kcs-results .kcs-snippet-row{display:flex;align-items:flex-start;margin-top:2px}
    .kcs-results .sd-row .kcs-snippet{flex:1 1 auto;min-width:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;white-space:normal;text-overflow:clip;line-height:1.45;overflow-wrap:anywhere}
    .kcs-empty{padding:18px 12px;color:var(--color-text-faint);font-size:12px;text-align:center}
    .kcs-more{display:flex;justify-content:center;padding:6px 8px 12px}
    .kcs-more button{padding:4px 10px;border:0;border-radius:5px;background:transparent;color:var(--color-text-muted);font:inherit;font-size:12px;cursor:pointer}
    .kcs-more button:hover:not(:disabled){background:var(--color-hover);color:var(--color-text)}
    .kcs-more button:disabled{opacity:.6;cursor:default}
    .kcs-check{display:inline-flex;align-items:center;gap:5px;padding:0;border:0;background:transparent;color:var(--color-text-faint);font:inherit;cursor:pointer}
    .kcs-check-box{display:inline-grid;place-items:center;width:16px;height:16px;border:1px solid var(--color-line-strong);border-radius:4px;background:transparent}
    .kcs-check-box svg{display:none}
    .kcs-check.on .kcs-check-box{border-color:var(--color-accent);background:var(--color-accent)}
    .kcs-check.on .kcs-check-box svg{display:block}
    .kcs-index{display:none}
    .kcs-index.on{display:inline}
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const timeOptions = [['all', '全部时间'], ['1', '今天'], ['7', '最近一周'], ['30', '最近一个月'], ['custom', '自定义日期']];
  const optionsLabel = (value) => (timeOptions.find(([v]) => v === value) || timeOptions[0])[1];

  const measure = document.createElement('canvas').getContext('2d');
  const textWidth = (text) => {
    measure.font = '12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    return Math.ceil(measure.measureText(text).width);
  };

  const makeDropdown = ({ label, options, value, alignRight = false, onChange }) => {
    const root = document.createElement('div');
    root.className = 'kcs-select';
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'kcs-select-trigger';
    trigger.setAttribute('aria-label', label);
    const text = document.createElement('span');
    trigger.append(text);
    const menu = document.createElement('div');
    menu.className = 'kcs-select-menu' + (alignRight ? ' right' : '');
    menu.style.display = 'none';

    const setValue = (next) => {
      value = next;
      const current = options.find(([v]) => v === next) || options[0];
      text.textContent = current[1];
      trigger.style.width = Math.max(56, textWidth(current[1]) + 20) + 'px';
      menu.querySelectorAll('.kcs-select-option').forEach((el) => el.classList.toggle('active', el.dataset.value === next));
    };

    for (const [v, labelText] of options) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'kcs-select-option';
      item.dataset.value = v;
      item.textContent = labelText;
      item.addEventListener('click', () => {
        setValue(v);
        menu.style.display = 'none';
        root.classList.remove('open');
        onChange(v);
      });
      menu.appendChild(item);
    }
    trigger.addEventListener('click', (event) => {
      event.stopPropagation();
      const open = menu.style.display === 'none';
      if (open) {
        for (const other of document.querySelectorAll('.kcs-select.open')) {
          if (other === root) continue;
          other.classList.remove('open');
          const otherMenu = other.querySelector('.kcs-select-menu');
          if (otherMenu) otherMenu.style.display = 'none';
        }
        for (const panel of document.querySelectorAll('.kcs-date-panel')) {
          if (!root.contains(panel)) panel.style.display = 'none';
        }
      }
      menu.style.display = open ? 'block' : 'none';
      root.classList.toggle('open', open);
    });
    setValue(value);
    root.append(trigger, menu);
    return {
      root,
      get value() { return value; },
      set value(next) { setValue(next); },
      setLabel(labelText) {
        text.textContent = labelText;
        trigger.style.width = Math.max(56, textWidth(labelText) + 20) + 'px';
      },
    };
  };

  document.addEventListener('click', (event) => {
    for (const root of document.querySelectorAll('.kcs-select.open')) {
      if (root.contains(event.target)) continue;
      root.classList.remove('open');
      const menu = root.querySelector('.kcs-select-menu');
      if (menu) menu.style.display = 'none';
    }
    const datePanel = document.querySelector('.kcs-date-panel');
    if (datePanel && !datePanel.parentElement.contains(event.target)) datePanel.style.display = 'none';
  });

  const makeCheck = (onChange) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'kcs-check';
    button.setAttribute('role', 'checkbox');
    button.setAttribute('aria-checked', 'false');
    const box = document.createElement('span');
    box.className = 'kcs-check-box';
    box.innerHTML = '<svg width="10" height="10" viewBox="0 0 10 10"><path d="M2 5.2 4.1 7.2 8 3.4" fill="none" stroke="#fff" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    const text = document.createElement('span');
    text.textContent = '全文搜索';
    button.append(box, text);
    button.addEventListener('click', () => {
      full = !full;
      try { localStorage.setItem('kcs.fulltext.enabled', String(full)); } catch {}
      button.classList.toggle('on', full);
      button.setAttribute('aria-checked', String(full));
      onChange(full);
    });
    return button;
  };

  const formatTime = (ts) => {
    if (!ts) return '';
    const date = new Date(ts * 1000);
    const now = new Date();
    return date.toDateString() === now.toDateString()
      ? date.toTimeString().slice(0, 5)
      : `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  };

  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  const setSidebarTab = (archived) => {
    const labels = archived ? ['已完成', 'Done'] : ['进行中', 'Open'];
    const matches = (el) => labels.includes(el.textContent.trim());
    const tab = [...document.querySelectorAll('[role="tab"], [role="radio"]')].find(matches)
      || [...document.querySelectorAll('aside button')].find(matches);
    if (tab && tab.getAttribute('aria-checked') !== 'true' && !tab.classList.contains('active')) {
      tab.click();
    }
  };

  const navigateToSession = (sessionId) => {
    const url = '/sessions/' + encodeURIComponent(sessionId);
    window.history.pushState({}, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  const openSession = (item) => {
    try {
      sessionStorage.setItem('kcs.preferredTab', item.archived ? 'done' : 'open');
    } catch {}
    setSidebarTab(Boolean(item.archived));
    navigateToSession(item.session_id);
  };

  const highlight = (value, terms) => {
    const text = String(value ?? '');
    const patterns = terms
      .map((term) => term.trim())
      .filter(Boolean)
      .map((term) => {
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return /[A-Za-z]/.test(term) ? `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])` : escaped;
      })
      .sort((a, b) => b.length - a.length);
    if (!patterns.length) return escapeHtml(text);
    const matcher = new RegExp(patterns.join('|'), 'gi');
    let html = '';
    let cursor = 0;
    let match;
    while ((match = matcher.exec(text)) !== null) {
      if (!match[0]) {
        matcher.lastIndex += 1;
        continue;
      }
      html += escapeHtml(text.slice(cursor, match.index));
      html += '<mark>' + escapeHtml(match[0]) + '</mark>';
      cursor = match.index + match[0].length;
    }
    return html + escapeHtml(text.slice(cursor));
  };

  const buildResultRow = (item, terms) => {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'sd-row';
    const role = item.role === 'title' ? '会话标题' : item.role === 'user' ? '用户消息' : '模型回复';
    const more = item.other_matches > 0 ? ` · 另有 ${item.other_matches} 条` : '';
    const cleanSnippet = String(item.snippet ?? '').replace(/<\/?mark>/g, '');
    const safeTitle = highlight(item.title, terms);
    const snippetRow = item.role !== 'title' && cleanSnippet
      ? `<span class="sd-line2 kcs-snippet-row"><span class="sd-meta-snippet kcs-snippet">${highlight(cleanSnippet, terms)}</span></span>`
      : '';
    row.innerHTML = `
      <span class="sd-line1"><span class="sd-title">${safeTitle}</span><span class="sd-time">${formatTime(item.ts)}</span></span>
      <span class="sd-line2"><span class="sd-meta-ws">${escapeHtml(item.workspace)}</span><span>·</span><span class="sd-meta-ws">${role}${more}</span></span>
      ${snippetRow}`;
    row.addEventListener('click', () => openSession(item));
    return row;
  };

  const appendResultRows = (list, items, query) => {
    const terms = query.split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length);
    for (const item of items) list.appendChild(buildResultRow(item, terms));
  };

  const renderLoadMore = (container, state) => {
    let footer = container.querySelector('.kcs-more');
    if (state.offset >= state.total) {
      if (footer) footer.remove();
      return;
    }
    if (!footer) {
      footer = document.createElement('div');
      footer.className = 'kcs-more';
      const button = document.createElement('button');
      button.type = 'button';
      button.addEventListener('click', () => { void loadMoreResults(container, state); });
      footer.appendChild(button);
      container.appendChild(footer);
    }
    const button = footer.querySelector('button');
    button.disabled = state.loadingMore;
    button.textContent = state.loadingMore ? '加载中…' : `加载更多（已显示 ${state.offset} / 共 ${state.total} 条）`;
  };

  const loadMoreResults = async (container, state) => {
    if (state.loadingMore || state.offset >= state.total || activeSearch !== state) return;
    state.loadingMore = true;
    renderLoadMore(container, state);
    try {
      const params = new URLSearchParams(state.params);
      params.set('offset', String(state.offset));
      const data = await fetchService('/search', params);
      if (activeSearch !== state) return;
      if (!data.ok) throw new Error(data.error || 'search failed');
      const items = Array.isArray(data.results) ? data.results : [];
      const list = container.querySelector('.sd-list');
      if (list && items.length) appendResultRows(list, items, state.query);
      state.offset += items.length;
      if (!items.length) state.total = state.offset;
      else if (Number.isFinite(data.total)) state.total = data.total;
      state.loadingMore = false;
      renderLoadMore(container, state);
    } catch (error) {
      console.warn('[kcs] load more failed:', error);
      if (activeSearch !== state) return;
      state.loadingMore = false;
      renderLoadMore(container, state);
      const button = container.querySelector('.kcs-more button');
      if (button) button.textContent = '加载失败，点击重试';
    }
  };

  const renderResults = (container, items, query, state) => {
    container.innerHTML = '';
    if (!items.length) {
      container.innerHTML = '<div class="kcs-empty">没有匹配的会话或项目</div>';
      return;
    }
    const list = document.createElement('div');
    list.className = 'sd-list';
    appendResultRows(list, items, query);
    container.appendChild(list);
    renderLoadMore(container, state);
  };

  const fetchWithTimeout = (url, options = {}, timeoutMs = 15000) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(timer));
  };

  const wakeService = async () => {
    const origins = [...new Set([config.controlOrigin, 'http://127.0.0.1:17894'].filter(Boolean))];
    for (const origin of origins) {
      try {
        const res = await fetchWithTimeout(origin + '/wake', { headers: { 'X-Search-Token': config.token } }, 20000);
        if (!res.ok) continue;
        const data = await res.json();
        if (!data.ok) continue;
        Object.assign(config, { origin: data.origin, token: data.token });
        return;
      } catch {}
    }
    throw new Error('无法唤醒搜索服务');
  };

  const fetchService = async (path, params, allowWake = true) => {
    const origins = [...new Set([config.origin, 'http://127.0.0.1:17893'].filter(Boolean))];
    const timeoutMs = path === '/health' ? 8000 : 15000;
    let lastError = null;
    for (const origin of origins) {
      try {
        const res = await fetchWithTimeout(origin + path + (params ? '?' + params : ''), { headers: { 'X-Search-Token': config.token } }, timeoutMs);
        if (res.ok) return await res.json();
        lastError = new Error(`HTTP ${res.status}`);
      } catch (error) {
        lastError = error;
      }
    }
    if (allowWake) {
      await wakeService();
      return fetchService(path, params, false);
    }
    throw lastError || new Error('unreachable');
  };

  const updateIndexState = async (indexEl) => {
    try {
      const data = await fetchService('/health');
      if (data.ok) {
        const stats = data.stats;
        const time = stats.last_indexed_at ? new Date(stats.last_indexed_at * 1000).toTimeString().slice(0, 5) : '';
        indexEl.textContent = `索引 ${stats.sessions.toLocaleString()} 个会话 · ${time} 更新`;
      }
    } catch {
      indexEl.textContent = '搜索服务未连接';
    }
  };

  const runSearch = async (input, results, scope, days, status, messageRole) => {
    const seq = ++requestSeq;
    activeSearch = null;
    if (!full) return;
    const q = input.value.trim();
    if (!q) {
      results.innerHTML = '<div class="kcs-empty">输入关键词以搜索会话正文</div>';
      return;
    }
    results.innerHTML = '<div class="kcs-empty">搜索中…</div>';
    try {
      const params = new URLSearchParams({ q, status: status.value, scope: scope.value, role: messageRole.value, limit: String(PAGE_SIZE), offset: '0' });
      if (days.value === 'custom') {
        if (customRange?.from) params.set('from', String(customRange.from));
        if (customRange?.to) {
          const end = new Date(customRange.to * 1000);
          end.setDate(end.getDate() + 1);
          params.set('to', String(end.getTime() / 1000));
        }
      } else if (days.value === '1') {
        const start = new Date();
        start.setHours(0, 0, 0, 0);
        const end = new Date(start);
        end.setDate(end.getDate() + 1);
        params.set('from', String(start.getTime() / 1000));
        params.set('to', String(end.getTime() / 1000));
      } else {
        params.set('days', days.value);
      }
      const data = await fetchService('/search', params);
      if (seq !== requestSeq) return;
      if (!data.ok) throw new Error(data.error || 'search failed');
      const items = Array.isArray(data.results) ? data.results : [];
      const total = Number.isFinite(data.total) ? data.total : items.length;
      const state = { query: q, params, offset: items.length, total, loadingMore: false };
      activeSearch = state;
      renderResults(results, items, q, state);
    } catch (error) {
      console.warn('[kcs] search failed:', error);
      if (seq === requestSeq) {
        const reason = error?.message === 'Failed to fetch' ? '网络或跨源受限' : (error?.message || '未知错误');
        results.innerHTML = `<div class="kcs-empty">连接失败（${escapeHtml(reason)}），点击重试</div>`;
        results.firstElementChild.addEventListener('click', () => {
          updateIndexState(indexEl);
          schedule();
        });
      }
    }
  };

  const mount = () => {
    const body = document.querySelector('.sd-body');
    if (!body || (body.dataset.kcsMounted && body.querySelector('.kcs-check'))) return;
    try {
      full = localStorage.getItem('kcs.fulltext.enabled') === 'true';
    } catch { full = false; }
    const search = body.querySelector('.sd-search');
    const list = body.querySelector('.sd-list');
    const foot = body.querySelector('.sd-foot');
    if (!search || !list || !foot) return;
    body.dataset.kcsMounted = '1';
    try {
      const preferredTab = sessionStorage.getItem('kcs.preferredTab');
      if (preferredTab) {
        sessionStorage.removeItem('kcs.preferredTab');
        setTimeout(() => setSidebarTab(preferredTab === 'done'), 300);
      }
    } catch {}

    const bar = document.createElement('div');
    bar.className = 'kcs-bar';
    const left = document.createElement('div');
    left.className = 'kcs-group';
    const right = document.createElement('div');
    right.className = 'kcs-group right';
    const savedSettings = (() => {
      try { return JSON.parse(localStorage.getItem('kcs.fulltext.settings') || '{}'); } catch { return {}; }
    })();
    const saveSettings = () => {
      try {
        localStorage.setItem('kcs.fulltext.settings', JSON.stringify({
          scope: scope.value,
          role: messageRole.value,
          days: days.value,
          status: status.value,
          customRange,
        }));
      } catch {}
    };
    customRange = savedSettings.customRange || null;
    const scope = makeDropdown({
      label: '搜索范围',
      options: [['all', '标题 + 正文'], ['content', '仅正文'], ['title', '仅标题']],
      value: savedSettings.scope || 'all',
      onChange: () => { saveSettings(); schedule(); },
    });
    const messageRole = makeDropdown({
      label: '消息角色',
      options: [['all', '全部消息'], ['user', '用户消息'], ['assistant', '模型回复']],
      value: savedSettings.role || 'all',
      onChange: () => { saveSettings(); schedule(); },
    });
    const days = makeDropdown({
      label: '时间范围',
      options: timeOptions,
      value: savedSettings.days || 'all',
      alignRight: true,
      onChange: (value) => {
        datePanel.style.display = value === 'custom' ? 'flex' : 'none';
        if (value !== 'custom') {
          days.setLabel(optionsLabel(value));
          saveSettings();
          schedule();
        }
      },
    });
    const status = makeDropdown({
      label: '会话状态',
      options: [['all', '全部状态'], ['open', '进行中'], ['done', '已完成 / 归档']],
      value: savedSettings.status || 'all',
      alignRight: true,
      onChange: () => { saveSettings(); schedule(); },
    });
    left.append(scope.root, messageRole.root);
    right.append(days.root, status.root);

    const datePanel = document.createElement('div');
    datePanel.className = 'kcs-date-panel';
    datePanel.style.display = 'none';
    const dateInputValue = (timestamp) => {
      if (!timestamp) return '';
      const date = new Date(timestamp * 1000);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    };
    const fromInput = document.createElement('input');
    fromInput.type = 'date';
    fromInput.value = dateInputValue(customRange?.from);
    const toInput = document.createElement('input');
    toInput.type = 'date';
    toInput.value = dateInputValue(customRange?.to);
    const updateDateLabel = () => {
      const shortDate = (value) => value ? value.replaceAll('-', '/') : '';
      const label = customRange?.from && customRange?.to
        ? `${shortDate(fromInput.value)} ~ ${shortDate(toInput.value)}`
        : customRange?.from ? `${shortDate(fromInput.value)} 起` : customRange?.to ? `截至 ${shortDate(toInput.value)}` : '自定义日期';
      days.setLabel(label);
    };
    const apply = document.createElement('button');
    apply.type = 'button';
    apply.textContent = '应用';
    apply.addEventListener('click', () => {
      customRange = {
        from: fromInput.value ? new Date(fromInput.value + 'T00:00:00').getTime() / 1000 : null,
        to: toInput.value ? new Date(toInput.value + 'T00:00:00').getTime() / 1000 : null,
      };
      saveSettings();
      datePanel.style.display = 'none';
      updateDateLabel();
      schedule();
    });
    datePanel.append(fromInput, toInput, apply);
    days.root.appendChild(datePanel);
    if (days.value === 'custom') updateDateLabel();
    bar.append(left, right);

    const results = document.createElement('div');
    results.className = 'kcs-results';
    search.after(bar, results);

    const indexEl = document.createElement('span');
    indexEl.className = 'kcs-index';
    const check = makeCheck((enabled) => {
      bar.classList.toggle('on', enabled);
      results.classList.toggle('on', enabled);
      indexEl.classList.toggle('on', enabled);
      list.style.display = enabled ? 'none' : '';
      if (enabled) {
        updateIndexState(indexEl);
        schedule();
        refreshIndex();
      } else {
        requestSeq += 1;
        clearTimeout(timer);
        activeSearch = null;
      }
    });
    const rightFoot = document.createElement('div');
    rightFoot.style.cssText = 'margin-left:auto;display:flex;align-items:center;gap:8px;white-space:nowrap';
    rightFoot.append(indexEl, check);
    foot.appendChild(rightFoot);

    let timer = null;
    const schedule = () => {
      if (!full) return;
      clearTimeout(timer);
      timer = setTimeout(() => runSearch(input, results, scope, days, status, messageRole), 180);
    };
    const refreshIndex = () => {
      fetchService('/reindex').then(() => {
        updateIndexState(indexEl);
        if (full) schedule();
      }).catch(() => {});
    };
    const input = search.querySelector('input');
    input.addEventListener('input', () => { if (full) schedule(); });
    if (full) {
      check.classList.add('on');
      check.setAttribute('aria-checked', 'true');
      bar.classList.add('on');
      results.classList.add('on');
      indexEl.classList.add('on');
      list.style.display = 'none';
      updateIndexState(indexEl);
      schedule();
      refreshIndex();
    }
  };

  new MutationObserver(mount).observe(document.documentElement, { childList: true, subtree: true });
  mount();
})();
