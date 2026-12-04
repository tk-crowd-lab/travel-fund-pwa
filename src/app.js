// src/app.js - PWA メインUIコントローラ

import { APP_CONFIG } from '../config.js';
import * as db from './db.js';
import {
  BOTTOM_TABS,
  DEFAULT_MEMBER_SETTINGS,
  buildExchangeRecords,
  buildInitialOctopusSeedRecords,
  buildTransactionRecords,
  calculateAllBalances,
  calculateExchangeAllocation,
  formatAmount,
  formatScopeLabel,
  fromDatetimeLocalValue,
  getCategoryForPaymentMethod,
  getCurrencyConfig,
  getDefaultScopeForDevice,
  getPhaseTabConfig,
  markGroupDeleted,
  sortTransactionsDesc,
  toDatetimeLocalValue,
  toLocalISOString,
} from './logic.js';
import { SyncClient } from './sync.js';

const syncClient = new SyncClient({ db });
const TAB_STORAGE_KEY = 'travel_fund_active_tab';
const MEMBER_STORAGE_KEY = 'travel_fund_member_settings';

function loadSavedTab() {
  try {
    const saved = localStorage.getItem(TAB_STORAGE_KEY);
    return BOTTOM_TABS.includes(saved) ? saved : '香港';
  } catch {
    return '香港';
  }
}

function loadMemberSettings() {
  try {
    const raw = localStorage.getItem(MEMBER_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MEMBER_SETTINGS };
    const parsed = JSON.parse(raw);
    return {
      memberAName: (parsed.memberAName || '').trim() || '自分',
      memberBName: (parsed.memberBName || '').trim() || '同行者',
      deviceUser: parsed.deviceUser === 'B' ? 'B' : 'A',
    };
  } catch {
    return { ...DEFAULT_MEMBER_SETTINGS };
  }
}

const memberSettingsInit = loadMemberSettings();

const state = {
  activeTab: loadSavedTab(),
  memberSettings: memberSettingsInit,
  currency: 'HKD',
  fundScope: getDefaultScopeForDevice(memberSettingsInit),
  opType: '支払い',
  fromAccount: '現金',
  category: '',
  transactions: [],
};

const $ = (id) => document.getElementById(id);

function scopeLabel(internalScope) {
  return formatScopeLabel(internalScope, state.memberSettings);
}

let toastTimer = null;
function showToast(msg, type = 'info') {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add('hidden');
  }, 3200);
}

async function reloadTransactions() {
  state.transactions = await db.getAllTransactions();
  renderBalanceCard();
  renderPendingBadge();
  renderHistory();
  updateExchangePreview();
}

function updateNetworkStatus() {
  const pill = $('network-pill');
  if (navigator.onLine) {
    pill.textContent = 'オンライン';
    pill.className = 'network-pill online';
  } else {
    pill.textContent = 'オフライン';
    pill.className = 'network-pill offline';
  }
}

function renderPendingBadge() {
  const pendingCount = state.transactions.filter((t) => t.sync_status === 'pending').length;
  const badge = $('pending-badge');
  badge.textContent = `未同期 ${pendingCount}件`;
  badge.className = pendingCount > 0 ? 'pending-badge' : 'pending-badge zero';
}

function renderHeaderScopeTabs() {
  const showScopes = state.activeTab === '香港' || state.activeTab === 'タイ';
  const scopeTabs = $('scope-tabs');
  scopeTabs.classList.toggle('hidden', !showScopes);
  if (!showScopes) return;

  scopeTabs.innerHTML = '';
  for (const s of APP_CONFIG.fundScopes) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `seg-btn ${state.fundScope === s ? 'active' : ''}`;
    btn.textContent = scopeLabel(s);
    btn.onclick = () => {
      state.fundScope = s;
      renderHeaderScopeTabs();
      renderBalanceCard();
      renderQuickFormControls();
    };
    scopeTabs.appendChild(btn);
  }
}

function renderBalanceCard() {
  const showBalance = state.activeTab === '香港' || state.activeTab === 'タイ';
  const card = $('balance-card');
  card.classList.toggle('hidden', !showBalance);
  if (!showBalance) return;

  const all = calculateAllBalances(state.transactions);
  const curBalances = all[state.currency] || {};
  $('balance-label').textContent = `${state.currency} 残高（入力中: ${scopeLabel(state.fundScope)}）`;

  const container = $('balance-values');
  container.innerHTML = '';
  const cfg = getCurrencyConfig(state.currency);
  const [selfScope = '自分', companionScope = '同行者', sharedScope = '共同'] = APP_CONFIG.fundScopes;
  const mainScopes = [selfScope, sharedScope];

  for (const sc of mainScopes) {
    const val = curBalances[sc]?.['現金'] ?? 0;
    container.appendChild(
      createBalanceItem(`${scopeLabel(sc)} 現金`, formatAmount(val, state.currency), sc === state.fundScope)
    );
  }

  if (cfg.accounts.includes('Octopus')) {
    for (const sc of mainScopes) {
      const val = curBalances[sc]?.['Octopus'] ?? 0;
      container.appendChild(
        createBalanceItem(`${scopeLabel(sc)} Octopus`, formatAmount(val, state.currency), sc === state.fundScope)
      );
    }
  }

  let subBar = card.querySelector('.balance-companion-bar');
  if (!subBar) {
    subBar = document.createElement('div');
    subBar.className = 'balance-companion-bar';
    card.appendChild(subBar);
  }
  const compCash = formatAmount(curBalances[companionScope]?.['現金'] ?? 0, state.currency);
  if (cfg.accounts.includes('Octopus')) {
    const compOct = formatAmount(curBalances[companionScope]?.['Octopus'] ?? 0, state.currency);
    subBar.textContent = `${scopeLabel(companionScope)}：現金 ${compCash} / Oct ${compOct}`;
  } else {
    subBar.textContent = `${scopeLabel(companionScope)}：現金 ${compCash}`;
  }
  subBar.classList.toggle('active-scope', companionScope === state.fundScope);
}

function createBalanceItem(label, valueText, isActiveScope = false) {
  const div = document.createElement('div');
  div.className = `balance-item${isActiveScope ? ' active-scope' : ''}`;
  div.innerHTML = `<span class="balance-item-label">${escapeHtml(label)}</span><span class="balance-item-amount">${escapeHtml(valueText)}</span>`;
  return div;
}

function selectBottomTab(tab, persist = true) {
  state.activeTab = BOTTOM_TABS.includes(tab) ? tab : '香港';
  if (persist) {
    try {
      localStorage.setItem(TAB_STORAGE_KEY, state.activeTab);
    } catch {}
  }

  document.querySelectorAll('#bottom-nav .nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.bottomTab === state.activeTab);
  });

  const isQuick = state.activeTab === '香港' || state.activeTab === 'タイ';
  $('panel-quick').classList.toggle('active', isQuick);
  $('panel-exchange').classList.toggle('active', state.activeTab === '両替');
  $('panel-history').classList.toggle('active', state.activeTab === '履歴');
  $('panel-settings').classList.toggle('active', state.activeTab === '設定');

  const tabCfg = getPhaseTabConfig(state.activeTab);
  if (tabCfg.fixedCurrency) {
    state.currency = tabCfg.fixedCurrency;
  }
  if (isQuick) {
    state.opType = tabCfg.defaultOp;
    renderQuickFormControls();
  }

  renderHeaderScopeTabs();
  renderBalanceCard();
}

function renderQuickFormControls() {
  const tabCfg = getPhaseTabConfig(state.activeTab);
  const cfg = getCurrencyConfig(state.currency);
  $('amount-currency-label').textContent = state.currency;

  // 香港のみ 支払い / チャージ 切替を表示、タイは 支払い 固定で非表示
  const showOpGroup = tabCfg.allowedOps.length > 1;
  $('group-op-type').classList.toggle('hidden', !showOpGroup);
  if (!tabCfg.allowedOps.includes(state.opType)) {
    state.opType = tabCfg.defaultOp;
  }
  if (showOpGroup) {
    const opContainer = $('op-type-chips');
    opContainer.innerHTML = '';
    for (const op of tabCfg.allowedOps) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `chip ${state.opType === op ? 'active' : ''}`;
      btn.textContent = op === 'チャージ' ? 'チャージ（現金→Oct）' : op;
      btn.onclick = () => {
        state.opType = op;
        if (op === 'チャージ' && !['現金', 'クレカ'].includes(state.fromAccount)) {
          state.fromAccount = '現金';
        }
        renderQuickFormControls();
      };
      opContainer.appendChild(btn);
    }
  }

  // 支払元 / チャージ元チップ（タイではOctopus完全非表示）
  let methods = state.opType === 'チャージ' ? ['現金', 'クレカ'] : cfg.paymentMethods;
  if (tabCfg.hideOctopus) {
    methods = methods.filter((m) => m !== 'Octopus');
  }
  if (!methods.includes(state.fromAccount)) state.fromAccount = methods[0];
  const fromContainer = $('from-account-chips');
  fromContainer.innerHTML = '';
  for (const m of methods) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `chip ${state.fromAccount === m ? 'active' : ''}`;
    btn.textContent = m;
    btn.onclick = () => {
      state.fromAccount = m;
      if (state.opType === '支払い') {
        state.category = getCategoryForPaymentMethod(m, state.category);
      }
      renderQuickFormControls();
    };
    fromContainer.appendChild(btn);
  }

  // カテゴリー（支払い時のみ）
  const showCategory = state.opType === '支払い';
  $('group-category').classList.toggle('hidden', !showCategory);
  if (showCategory) {
    const catContainer = $('category-chips');
    catContainer.innerHTML = '';
    for (const cat of APP_CONFIG.categories) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `chip ${state.category === cat ? 'active' : ''}`;
      btn.textContent = cat;
      btn.onclick = () => {
        state.category = state.category === cat ? '' : cat;
        renderQuickFormControls();
      };
      catContainer.appendChild(btn);
    }
  }
}

function resetFormDatetime() {
  const val = toDatetimeLocalValue(toLocalISOString());
  $('tx-datetime').value = val;
  $('ex-datetime').value = val;
  $('admin-datetime').value = val;
}

async function syncTwoWay(silent = false) {
  if (!navigator.onLine) return;
  try {
    const res = await syncClient.syncAll();
    if (res.unconfigured) {
      if (!silent) showToast('設定タブでGAS URLとトークンを設定してください', 'error');
      return;
    }
    if (res.ok) {
      await reloadTransactions();
      const last = await db.getSetting('lastSyncAt', '');
      if (last) $('last-sync-info').textContent = `最終同期: ${new Date(last).toLocaleString('ja-JP')}`;
      if (!silent) {
        showToast(`同期完了（送信${res.pushed}件 / 取得${res.pulled}件）`, 'success');
      }
    }
  } catch (err) {
    if (!silent) showToast(`同期エラー: ${err.message}`, 'error');
  }
}

async function tryAutoPushOnly() {
  if (!navigator.onLine) return;
  try {
    const res = await syncClient.pushPending();
    if (res.ok && res.pushed > 0) {
      await reloadTransactions();
    }
  } catch {
    // オフラインキューに保持されるためサイレント
  }
}

function renderExchangeScopeInputs() {
  const scopeWrap = $('ex-scope-inputs');
  scopeWrap.innerHTML = '';
  for (const scope of APP_CONFIG.fundScopes) {
    const div = document.createElement('div');
    div.innerHTML = `<span class="mini-label">${escapeHtml(scopeLabel(scope))}</span><input type="number" data-ex-scope="${escapeHtml(scope)}" inputmode="decimal" step="any" min="0" value="0" class="input-control" />`;
    div.querySelector('input').addEventListener('input', updateExchangePreview);
    scopeWrap.appendChild(div);
  }
}

function initExchangeTab() {
  const fromSel = $('ex-from-currency');
  const toSel = $('ex-to-currency');
  const options = APP_CONFIG.currencies.map((c) => `<option value="${c.code}">${c.label}</option>`).join('');
  fromSel.innerHTML = options;
  toSel.innerHTML = options;
  fromSel.value = 'HKD';
  toSel.value = 'THB';

  fromSel.addEventListener('change', updateExchangePreview);
  toSel.addEventListener('change', updateExchangePreview);
  $('ex-total-received').addEventListener('input', updateExchangePreview);
  renderExchangeScopeInputs();
}

function getExchangeContributions(container = document) {
  const contributions = {};
  for (const scope of APP_CONFIG.fundScopes) {
    const el = container.querySelector(`[data-ex-scope="${scope}"]`);
    contributions[scope] = el ? Number(el.value) || 0 : 0;
  }
  return contributions;
}

function updateExchangePreview() {
  const fromCur = $('ex-from-currency').value || 'HKD';
  const toCur = $('ex-to-currency').value || 'THB';
  $('ex-from-label').textContent = fromCur;
  $('ex-to-label').textContent = toCur;

  const contributions = getExchangeContributions($('ex-scope-inputs'));
  const totalReceived = Number($('ex-total-received').value) || 0;

  const allBalances = calculateAllBalances(state.transactions);
  const warnings = [];
  for (const s of APP_CONFIG.fundScopes) {
    const cashBal = allBalances[fromCur]?.[s]?.['現金'] ?? 0;
    if (contributions[s] > cashBal) {
      warnings.push(`${scopeLabel(s)}の入力額(${contributions[s]})が現在の現金残高(${cashBal} ${fromCur})を超えています`);
    }
  }
  const warnBox = $('ex-balance-warning');
  if (warnings.length > 0) {
    warnBox.textContent = `⚠ ${warnings.join(' / ')}`;
    warnBox.classList.remove('hidden');
  } else {
    warnBox.classList.add('hidden');
  }

  const previewBox = $('ex-preview-box');
  const totalFrom = Object.values(contributions).reduce((sum, v) => sum + v, 0);
  if (totalFrom <= 0 || totalReceived <= 0) {
    previewBox.classList.add('hidden');
    return;
  }

  try {
    const calc = calculateExchangeAllocation(contributions, totalReceived);
    const lines = [
      `<div class="preview-row"><strong>両替元合計</strong><span>${calc.totalFrom} ${fromCur}</span></div>`,
      `<div class="preview-row"><strong>実質レート</strong><span>1 ${fromCur} = ${calc.rate.toFixed(4)} ${toCur}</span></div>`,
    ];
    for (const s of APP_CONFIG.fundScopes) {
      const pct = (calc.ratios[s] * 100).toFixed(1);
      const remMark = calc.remainderTarget === s && calc.remainder !== 0 ? ` (端数+${calc.remainder})` : '';
      lines.push(
        `<div class="preview-row"><span>${escapeHtml(scopeLabel(s))} (${pct}%)</span><strong>${calc.allocated[s]} ${toCur}${remMark}</strong></div>`
      );
    }
    previewBox.innerHTML = lines.join('');
    previewBox.classList.remove('hidden');
  } catch {
    previewBox.classList.add('hidden');
  }
}

function renderHistoryFilterOptions() {
  const scopeSel = $('history-filter-scope');
  const currentVal = scopeSel.value || 'ALL';
  scopeSel.innerHTML = '<option value="ALL">すべての区分</option>';
  for (const s of APP_CONFIG.fundScopes) {
    scopeSel.innerHTML += `<option value="${s}">${escapeHtml(scopeLabel(s))}</option>`;
  }
  scopeSel.value = currentVal;
}

function initHistoryFilters() {
  const curSel = $('history-filter-currency');
  for (const c of APP_CONFIG.currencies) {
    curSel.innerHTML += `<option value="${c.code}">${c.label}</option>`;
  }
  renderHistoryFilterOptions();
  $('history-search').addEventListener('input', renderHistory);
  curSel.addEventListener('change', renderHistory);
  $('history-filter-scope').addEventListener('change', renderHistory);
  $('btn-history-sync').onclick = () => syncTwoWay(false);
}

function renderHistory() {
  const listEl = $('history-list');
  const q = ($('history-search').value || '').trim().toLowerCase();
  const fCur = $('history-filter-currency').value;
  const fScope = $('history-filter-scope').value;

  const active = sortTransactionsDesc(
    state.transactions.filter((tx) => tx && tx.is_deleted !== true && tx.is_deleted !== 'TRUE')
  );

  const groups = new Map();
  for (const tx of active) {
    const gid = tx.group_id || tx.id;
    if (!groups.has(gid)) groups.set(gid, []);
    groups.get(gid).push(tx);
  }

  const items = [];
  for (const [gid, rows] of groups.entries()) {
    const first = rows[0];
    const matchCur = fCur === 'ALL' || rows.some((r) => r.currency === fCur);
    const matchScope = fScope === 'ALL' || rows.some((r) => r.fund_scope === fScope);
    const searchTarget = rows
      .map((r) => `${r.op_type} ${r.category} ${r.memo} ${r.fund_scope} ${scopeLabel(r.fund_scope)} ${r.currency}`)
      .join(' ')
      .toLowerCase();
    const matchQ = !q || searchTarget.includes(q);
    if (matchCur && matchScope && matchQ) {
      items.push({ gid, rows, first });
    }
  }

  if (items.length === 0) {
    listEl.innerHTML = '<div class="card help-text">該当する取引がありません。</div>';
    return;
  }

  listEl.innerHTML = '';
  for (const { gid, rows, first } of items) {
    const isPending = rows.some((r) => r.sync_status === 'pending');
    const div = document.createElement('div');
    div.className = `history-item ${isPending ? 'pending-item' : ''}`;
    div.onclick = () => openEditModal(gid, rows);

    const dtLabel = (first.tx_datetime || '').slice(0, 16).replace('T', ' ');
    let titleHtml = `${escapeHtml(first.op_type)}`;
    let amountHtml = '';

    if (first.op_type === '両替') {
      const outRows = rows.filter((r) => r.to_account === '外部');
      const inRows = rows.filter((r) => r.from_account === '外部');
      const fromCur = outRows[0]?.currency || '';
      const toCur = inRows[0]?.currency || '';
      const outSum = outRows.reduce((s, r) => s + Number(r.amount || 0), 0);
      const inSum = inRows.reduce((s, r) => s + Number(r.amount || 0), 0);
      titleHtml = `一括両替 (${fromCur}→${toCur})`;
      amountHtml = `${formatAmount(outSum, fromCur)} → ${formatAmount(inSum, toCur)}`;
    } else if (rows.length > 1 && (first.op_type === '資金移動' || first.op_type === '精算')) {
      const outRow = rows.find((r) => r.to_account === '外部') || first;
      const inRow = rows.find((r) => r.from_account === '外部') || first;
      titleHtml = `${escapeHtml(first.op_type)} (${escapeHtml(scopeLabel(outRow.fund_scope))}→${escapeHtml(scopeLabel(inRow.fund_scope))})`;
      amountHtml = formatAmount(first.amount, first.currency);
    } else {
      const catTag = first.category ? `<span class="tag">${escapeHtml(first.category)}</span>` : '';
      const accTag = `<span class="tag">${escapeHtml(first.from_account)}→${escapeHtml(first.to_account)}</span>`;
      titleHtml = `${escapeHtml(first.op_type)} (${escapeHtml(scopeLabel(first.fund_scope))}) ${catTag} ${accTag}`;
      amountHtml = formatAmount(first.amount, first.currency);
    }

    const pendingTag = isPending ? '<span class="tag pending">未同期</span>' : '';
    div.innerHTML = `
      <div class="history-main">
        <div class="history-title">${titleHtml} ${pendingTag}</div>
        <div class="history-meta">${dtLabel}${first.memo ? ' ・ ' + escapeHtml(first.memo) : ''}</div>
      </div>
      <div class="history-amount">${amountHtml}</div>
    `;
    listEl.appendChild(div);
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function openEditModal(gid, rows) {
  const modal = $('edit-modal');
  const body = $('edit-modal-body');
  const first = rows[0];
  modal.classList.remove('hidden');

  if (first.op_type === '両替') {
    const outRows = rows.filter((r) => r.to_account === '外部');
    const inRows = rows.filter((r) => r.from_account === '外部');
    const fromCur = outRows[0]?.currency || 'HKD';
    const toCur = inRows[0]?.currency || 'THB';
    const byScope = Object.fromEntries(APP_CONFIG.fundScopes.map((s) => [s, 0]));
    for (const r of outRows) byScope[r.fund_scope] = Number(r.amount || 0);
    const totalIn = inRows.reduce((s, r) => s + Number(r.amount || 0), 0);
    const scopeInputsHtml = APP_CONFIG.fundScopes
      .map(
        (s) =>
          `<div><span class="mini-label">${escapeHtml(scopeLabel(s))}</span><input type="number" data-ex-scope="${escapeHtml(s)}" inputmode="decimal" step="any" min="0" value="${byScope[s] ?? 0}" class="input-control" /></div>`
      )
      .join('');

    $('edit-modal-title').textContent = `一括両替の編集 (${fromCur}→${toCur})`;
    body.innerHTML = `
      <div class="form-group">
        <label>各区分の両替元金額 (${fromCur})</label>
        <div id="ed-ex-scope-inputs" class="three-col">
          ${scopeInputsHtml}
        </div>
      </div>
      <div class="form-group">
        <label>受取総額 (${toCur})</label>
        <input id="ed-ex-total" type="number" inputmode="decimal" step="any" min="1" value="${totalIn}" class="input-control" />
      </div>
      <div class="form-group">
        <label>メモ</label>
        <input id="ed-memo" type="text" value="${escapeHtml(first.memo || '')}" class="input-control" />
      </div>
      <div class="form-group">
        <label>日時</label>
        <input id="ed-datetime" type="datetime-local" value="${toDatetimeLocalValue(first.tx_datetime)}" class="input-control" />
      </div>
      <div class="btn-row">
        <button id="ed-save-btn" type="button" class="btn-primary">一括更新</button>
        <button id="ed-delete-btn" type="button" class="btn-danger">一括削除</button>
      </div>
    `;

    $('ed-save-btn').onclick = async () => {
      try {
        const deletedOld = markGroupDeleted(state.transactions, gid);
        const { records: newRows } = buildExchangeRecords({
          fromCurrency: fromCur,
          toCurrency: toCur,
          contributions: getExchangeContributions($('ed-ex-scope-inputs')),
          totalReceived: Number($('ed-ex-total').value) || 0,
          tx_datetime: fromDatetimeLocalValue($('ed-datetime').value),
          memo: $('ed-memo').value,
          group_id: gid,
          created_at: first.created_at,
        });
        await db.upsertTransactions([...deletedOld, ...newRows]);
        closeEditModal();
        await reloadTransactions();
        showToast('一括両替を更新しました', 'success');
        await tryAutoPushOnly();
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
  } else {
    const isGroupMove = rows.length > 1 && (first.op_type === '資金移動' || first.op_type === '精算');
    $('edit-modal-title').textContent = `${first.op_type}の編集`;
    const catOptions = ['', ...APP_CONFIG.categories]
      .map((c) => `<option value="${c}" ${first.category === c ? 'selected' : ''}>${c || 'なし'}</option>`)
      .join('');

    body.innerHTML = `
      <div class="form-group">
        <label>金額 (${first.currency})</label>
        <input id="ed-amount" type="number" inputmode="decimal" step="any" min="0.01" value="${first.amount}" class="input-control amount-input" />
      </div>
      ${
        first.op_type === '支払い'
          ? `<div class="form-group"><label>カテゴリー</label><select id="ed-category" class="input-control">${catOptions}</select></div>`
          : ''
      }
      <div class="form-group">
        <label>メモ</label>
        <input id="ed-memo" type="text" value="${escapeHtml(first.memo || '')}" class="input-control" />
      </div>
      <div class="form-group">
        <label>日時</label>
        <input id="ed-datetime" type="datetime-local" value="${toDatetimeLocalValue(first.tx_datetime)}" class="input-control" />
      </div>
      <div class="btn-row">
        <button id="ed-save-btn" type="button" class="btn-primary">更新</button>
        <button id="ed-delete-btn" type="button" class="btn-danger">${isGroupMove ? 'グループ削除' : '削除'}</button>
      </div>
    `;

    $('ed-save-btn').onclick = async () => {
      const amt = Number($('ed-amount').value);
      if (!Number.isFinite(amt) || amt <= 0) {
        showToast('金額は0より大きい数値を入力してください', 'error');
        return;
      }
      const now = toLocalISOString();
      const updatedRows = rows.map((r) => ({
        ...r,
        amount: amt,
        category: $('ed-category') ? $('ed-category').value : r.category,
        memo: $('ed-memo').value.trim(),
        tx_datetime: fromDatetimeLocalValue($('ed-datetime').value),
        updated_at: now,
        sync_status: 'pending',
      }));
      await db.upsertTransactions(updatedRows);
      closeEditModal();
      await reloadTransactions();
      showToast('取引を更新しました', 'success');
      await tryAutoPushOnly();
    };
  }

  $('ed-delete-btn').onclick = async () => {
    const deleted = markGroupDeleted(state.transactions, gid);
    await db.upsertTransactions(deleted);
    closeEditModal();
    await reloadTransactions();
    showToast('取引を削除しました（論理削除）', 'success');
    await tryAutoPushOnly();
  };
}

function closeEditModal() {
  $('edit-modal').classList.add('hidden');
}

function refreshMemberUILabels() {
  const seedSummary = APP_CONFIG.initialOctopusSeeds
    .map((s) => `${scopeLabel(s.fund_scope)}${s.amount}`)
    .join(' / ');
  $('seed-octopus-help').textContent = `利用可能な初期Octopus残高（${seedSummary} HKD）を重複チェック付きで登録します。`;

  const devSel = $('setting-device-user');
  devSel.options[0].textContent = `メンバーA（${scopeLabel('自分')}）`;
  devSel.options[1].textContent = `メンバーB（${scopeLabel('同行者')}）`;

  renderHeaderScopeTabs();
  renderBalanceCard();
  renderExchangeScopeInputs();
  renderHistoryFilterOptions();
  renderAdminFormOptions();
  renderHistory();
}

function renderAdminFormOptions() {
  const curSel = $('admin-currency');
  if (curSel.options.length === 0) {
    curSel.innerHTML = APP_CONFIG.currencies.map((c) => `<option value="${c.code}">${c.label}</option>`).join('');
    curSel.value = 'JPY';
  }

  const scopeSel = $('admin-scope');
  const prevScope = scopeSel.value || state.fundScope;
  scopeSel.innerHTML = APP_CONFIG.fundScopes
    .map((s) => `<option value="${s}">${escapeHtml(scopeLabel(s))}</option>`)
    .join('');
  scopeSel.value = APP_CONFIG.fundScopes.includes(prevScope) ? prevScope : state.fundScope;

  const moveFrom = $('admin-move-from');
  const moveTo = $('admin-move-to');
  moveFrom.innerHTML = APP_CONFIG.fundScopes.map((s) => `<option value="${s}">${escapeHtml(scopeLabel(s))}</option>`).join('');
  moveTo.innerHTML = APP_CONFIG.fundScopes.map((s) => `<option value="${s}">${escapeHtml(scopeLabel(s))}</option>`).join('');
  moveFrom.value = state.fundScope;
  moveTo.value = APP_CONFIG.fundScopes.find((s) => s !== state.fundScope) || APP_CONFIG.fundScopes[0];

  updateAdminFormVisibility();
}

function updateAdminFormVisibility() {
  const cur = $('admin-currency').value || 'JPY';
  const op = $('admin-op-type').value;
  const cfg = getCurrencyConfig(cur);

  $('admin-group-from-account').classList.toggle('hidden', op !== '支払い');
  if (op === '支払い') {
    $('admin-from-account').innerHTML = cfg.paymentMethods.map((m) => `<option value="${m}">${m}</option>`).join('');
  }

  $('admin-group-move-scopes').classList.toggle('hidden', op !== '資金移動' && op !== '精算');
  const showAdjust = op === '残高調整' || op === '初期残高';
  $('admin-group-adjust').classList.toggle('hidden', !showAdjust);
  if (showAdjust) {
    $('admin-adjust-account').innerHTML = cfg.accounts.map((a) => `<option value="${a}">${a}</option>`).join('');
    $('admin-adjust-dir-wrap').classList.toggle('hidden', op !== '残高調整');
  }
}

async function initSettingsTab() {
  $('setting-member-a').value = state.memberSettings.memberAName;
  $('setting-member-b').value = state.memberSettings.memberBName;
  $('setting-device-user').value = state.memberSettings.deviceUser;
  refreshMemberUILabels();

  $('btn-save-members').onclick = () => {
    const next = {
      memberAName: $('setting-member-a').value.trim() || '自分',
      memberBName: $('setting-member-b').value.trim() || '同行者',
      deviceUser: $('setting-device-user').value === 'B' ? 'B' : 'A',
    };
    state.memberSettings = next;
    state.fundScope = getDefaultScopeForDevice(next);
    try {
      localStorage.setItem(MEMBER_STORAGE_KEY, JSON.stringify(next));
    } catch {}
    refreshMemberUILabels();
    showToast('メンバー設定を保存しました', 'success');
  };

  $('admin-currency').addEventListener('change', updateAdminFormVisibility);
  $('admin-op-type').addEventListener('change', updateAdminFormVisibility);
  $('admin-tx-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const op = $('admin-op-type').value;
      const cur = $('admin-currency').value;
      const scope = $('admin-scope').value;
      const records = buildTransactionRecords({
        op_type: op,
        currency: cur,
        fund_scope: scope,
        payer: getDefaultScopeForDevice(state.memberSettings),
        from_account: $('admin-from-account').value,
        from_scope: $('admin-move-from').value,
        to_scope: $('admin-move-to').value,
        target_account: $('admin-adjust-account').value,
        adjust_direction: $('admin-adjust-dir').value,
        to_account: $('admin-adjust-account').value,
        amount: $('admin-amount').value,
        memo: $('admin-memo').value,
        tx_datetime: fromDatetimeLocalValue($('admin-datetime').value),
      });
      await db.upsertTransactions(records);
      $('admin-amount').value = '';
      $('admin-memo').value = '';
      resetFormDatetime();
      await reloadTransactions();
      showToast('管理取引を登録しました', 'success');
      await tryAutoPushOnly();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  $('setting-gas-url').value = await db.getSetting('gasUrl', '');
  $('setting-api-token').value = await db.getSetting('apiToken', '');
  const lastSync = await db.getSetting('lastSyncAt', '');
  if (lastSync) {
    $('last-sync-info').textContent = `最終同期: ${new Date(lastSync).toLocaleString('ja-JP')}`;
  }

  $('btn-save-settings').onclick = async () => {
    await db.setSetting('gasUrl', $('setting-gas-url').value.trim());
    await db.setSetting('apiToken', $('setting-api-token').value.trim());
    showToast('GAS設定を保存しました', 'success');
  };

  $('btn-test-connection').onclick = async () => {
    try {
      const url = $('setting-gas-url').value.trim();
      const token = $('setting-api-token').value.trim();
      const res = await syncClient.testConnection(url, token);
      showToast(`接続成功: ${res.spreadsheet || 'OK'}`, 'success');
    } catch (err) {
      showToast(`接続失敗: ${err.message}`, 'error');
    }
  };

  $('btn-seed-octopus').onclick = async () => {
    const records = buildInitialOctopusSeedRecords(state.transactions);
    if (records.length === 0) {
      showToast('初期Octopus残高はすでに登録済みです', 'info');
      return;
    }
    await db.upsertTransactions(records);
    await reloadTransactions();
    showToast(`初期Octopus残高を${records.length}件登録しました`, 'success');
    await tryAutoPushOnly();
  };

  $('btn-manual-push').onclick = async () => {
    try {
      const res = await syncClient.pushPending();
      await reloadTransactions();
      showToast(res.pushed ? `Push完了 (${res.pushed}件)` : '未同期データはありません', 'success');
    } catch (err) {
      showToast(`Push失敗: ${err.message}`, 'error');
    }
  };

  $('btn-manual-pull').onclick = async () => {
    try {
      const res = await syncClient.pullAll();
      await reloadTransactions();
      const last = await db.getSetting('lastSyncAt', '');
      if (last) $('last-sync-info').textContent = `最終同期: ${new Date(last).toLocaleString('ja-JP')}`;
      showToast(`Pull復元完了 (${res.count}件取得)`, 'success');
    } catch (err) {
      showToast(`Pull失敗: ${err.message}`, 'error');
    }
  };

  $('btn-export-json').onclick = async () => {
    const payload = await buildBackupPayload();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `travel-fund-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    showToast('JSONをダウンロードしました', 'success');
  };

  $('btn-copy-json').onclick = async () => {
    const payload = await buildBackupPayload();
    await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
    showToast('JSONをクリップボードにコピーしました', 'success');
  };

  $('import-json-file').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const records = Array.isArray(parsed) ? parsed : parsed.transactions;
      if (!Array.isArray(records)) throw new Error('無効なJSON形式です');
      await db.upsertTransactions(records);
      await reloadTransactions();
      showToast(`${records.length}件を復元しました`, 'success');
    } catch (err) {
      showToast(`復元失敗: ${err.message}`, 'error');
    } finally {
      e.target.value = '';
    }
  };
}

async function buildBackupPayload() {
  const transactions = await db.getAllTransactions();
  return {
    exported_at: new Date().toISOString(),
    trip: APP_CONFIG.tripTitle,
    transactions,
  };
}

function initNavigation() {
  document.querySelectorAll('#bottom-nav .nav-btn').forEach((btn) => {
    btn.onclick = () => selectBottomTab(btn.dataset.bottomTab, true);
  });
}

function initForms() {
  $('btn-reset-now').onclick = resetFormDatetime;

  $('tx-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const records = buildTransactionRecords({
        op_type: state.opType,
        currency: state.currency,
        fund_scope: state.fundScope,
        payer: getDefaultScopeForDevice(state.memberSettings),
        from_account: state.fromAccount,
        amount: $('tx-amount').value,
        category: state.opType === '支払い' ? state.category : '',
        memo: $('tx-memo').value,
        tx_datetime: fromDatetimeLocalValue($('tx-datetime').value),
      });

      await db.upsertTransactions(records);
      $('tx-amount').value = '';
      $('tx-memo').value = '';
      state.category = '';
      resetFormDatetime();
      renderQuickFormControls();
      await reloadTransactions();
      showToast('ローカルに記録しました', 'success');

      await tryAutoPushOnly();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  $('exchange-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const { records } = buildExchangeRecords({
        fromCurrency: $('ex-from-currency').value,
        toCurrency: $('ex-to-currency').value,
        contributions: getExchangeContributions($('ex-scope-inputs')),
        totalReceived: Number($('ex-total-received').value) || 0,
        tx_datetime: fromDatetimeLocalValue($('ex-datetime').value),
        memo: $('ex-memo').value,
      });

      await db.upsertTransactions(records);
      $('ex-scope-inputs').querySelectorAll('input').forEach((el) => {
        el.value = '0';
      });
      $('ex-total-received').value = '';
      $('ex-memo').value = '';
      resetFormDatetime();
      await reloadTransactions();
      showToast(`一括両替を登録しました (${records.length}行)`, 'success');

      await tryAutoPushOnly();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };
}

async function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    try {
      await navigator.serviceWorker.register('./sw.js');
    } catch (err) {
      console.warn('SW registration failed:', err);
    }
  }
}

async function bootstrap() {
  $('trip-title').textContent = APP_CONFIG.tripTitle;
  updateNetworkStatus();
  window.addEventListener('online', () => {
    updateNetworkStatus();
    syncTwoWay(true);
  });
  window.addEventListener('offline', updateNetworkStatus);

  $('header-sync-btn').onclick = () => syncTwoWay(false);
  $('edit-modal-close').onclick = closeEditModal;

  initNavigation();
  initExchangeTab();
  initHistoryFilters();
  initForms();
  resetFormDatetime();
  await initSettingsTab();
  selectBottomTab(state.activeTab, false);
  await reloadTransactions();
  await registerServiceWorker();

  // アプリ起動時の双方向同期（Push & Pull）
  await syncTwoWay(true);
}

bootstrap();
