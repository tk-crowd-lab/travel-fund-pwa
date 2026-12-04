// src/logic.js - 残高計算・仕訳生成・両替按分・バリデーションの純粋ロジック

import { APP_CONFIG } from '../config.js';

export function generateUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback UUID v4
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function toLocalISOString(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const oh = pad(Math.floor(absMin / 60));
  const om = pad(absMin % 60);
  return `${y}-${m}-${d}T${hh}:${mm}:${ss}${sign}${oh}:${om}`;
}

export function toDatetimeLocalValue(isoString) {
  if (!isoString) return '';
  // Extract YYYY-MM-DDTHH:mm directly if ISO string has local part
  const match = String(isoString).match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})/);
  if (match) return match[1];
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fromDatetimeLocalValue(val) {
  if (!val) return toLocalISOString();
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return toLocalISOString();
  return toLocalISOString(d);
}

export function getCurrencyConfig(code) {
  return APP_CONFIG.currencies.find((c) => c.code === code) || APP_CONFIG.currencies[0];
}

export function formatAmount(amount, currencyCode) {
  const num = Number(amount) || 0;
  const cfg = getCurrencyConfig(currencyCode);
  const formatted = num.toLocaleString('ja-JP', {
    minimumFractionDigits: 0,
    maximumFractionDigits: cfg.decimals ?? 2,
  });
  return `${cfg.symbol}${formatted}`;
}

/**
 * 残高計算:
 * 管理対象ウォレット (currency, fund_scope, account) について
 * sum(to_account == account) - sum(from_account == account) （is_deleted !== true のみ）
 */
export function calculateWalletBalances(transactions, currency, fundScope) {
  const cfg = getCurrencyConfig(currency);
  const accounts = cfg.accounts; // e.g. ['現金', 'Octopus'] or ['現金']
  const balances = {};
  for (const acc of accounts) {
    balances[acc] = 0;
  }

  for (const tx of transactions) {
    if (!tx || tx.is_deleted === true || tx.is_deleted === 'TRUE') continue;
    if (tx.currency !== currency || tx.fund_scope !== fundScope) continue;
    const amt = Number(tx.amount);
    if (!Number.isFinite(amt)) continue;

    if (accounts.includes(tx.to_account)) {
      balances[tx.to_account] += amt;
    }
    if (accounts.includes(tx.from_account)) {
      balances[tx.from_account] -= amt;
    }
  }

  // Round floating point noise
  let total = 0;
  for (const acc of accounts) {
    balances[acc] = Math.round(balances[acc] * 100) / 100;
    total += balances[acc];
  }
  balances['合計'] = Math.round(total * 100) / 100;
  return balances;
}

/**
 * 全通貨・全区分の残高マップを返す
 */
export function calculateAllBalances(transactions) {
  const result = {};
  for (const c of APP_CONFIG.currencies) {
    result[c.code] = {};
    for (const scope of APP_CONFIG.fundScopes) {
      result[c.code][scope] = calculateWalletBalances(transactions, c.code, scope);
    }
  }
  return result;
}

/**
 * クレジット・デビット利用集計（直接支払い額とOctopusチャージ額を分離）
 */
export function calculateCardSummary(transactions, currency = null) {
  const summary = {
    クレカ: { 支払い: 0, チャージ: 0, 合計: 0 },
    デビット: { 支払い: 0, チャージ: 0, 合計: 0 },
  };
  for (const tx of transactions) {
    if (!tx || tx.is_deleted === true || tx.is_deleted === 'TRUE') continue;
    if (currency && tx.currency !== currency) continue;
    if (tx.from_account !== 'クレカ' && tx.from_account !== 'デビット') continue;
    const amt = Number(tx.amount) || 0;
    if (tx.op_type === '支払い') {
      summary[tx.from_account].支払い += amt;
      summary[tx.from_account].合計 += amt;
    } else if (tx.op_type === 'チャージ') {
      summary[tx.from_account].チャージ += amt;
      summary[tx.from_account].合計 += amt;
    }
  }
  return summary;
}

/**
 * 操作種別に応じた仕訳レコード（1件または複数件）を生成する
 */
export function buildTransactionRecords(input) {
  const now = toLocalISOString();
  const txDatetime = input.tx_datetime || now;
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('金額は0より大きい数値を入力してください。');
  }

  const base = {
    tx_datetime: txDatetime,
    created_at: input.created_at || now,
    updated_at: now,
    currency: input.currency,
    category: input.category || '',
    memo: (input.memo || '').trim(),
    payer: input.payer || input.fund_scope,
    to_currency: '',
    to_amount: '',
    is_deleted: false,
    sync_status: 'pending',
  };

  const op = input.op_type;

  if (op === '支払い') {
    const id = input.id || generateUUID();
    const fromAcc = input.from_account; // 現金 / Octopus / Grab / クレカ / デビット
    if (!['現金', 'Octopus', 'Grab', 'クレカ', 'デビット'].includes(fromAcc)) {
      throw new Error('支払元の手段を選択してください。');
    }
    return [
      {
        ...base,
        id,
        group_id: input.group_id || id,
        op_type: '支払い',
        fund_scope: input.fund_scope,
        from_account: fromAcc,
        to_account: '支出',
        amount,
      },
    ];
  }

  if (op === 'チャージ') {
    const id = input.id || generateUUID();
    const fromAcc = input.from_account; // 現金 or クレカ
    if (!['現金', 'クレカ'].includes(fromAcc)) {
      throw new Error('チャージ元（現金またはクレカ）を選択してください。');
    }
    return [
      {
        ...base,
        id,
        group_id: input.group_id || id,
        op_type: 'チャージ',
        fund_scope: input.fund_scope,
        from_account: fromAcc,
        to_account: 'Octopus',
        amount,
        category: '',
      },
    ];
  }

  if (op === 'ATM引き出し') {
    const id = input.id || generateUUID();
    return [
      {
        ...base,
        id,
        group_id: input.group_id || id,
        op_type: 'ATM引き出し',
        fund_scope: input.fund_scope,
        from_account: '外部',
        to_account: '現金',
        amount,
        category: '',
      },
    ];
  }

  if (op === '初期残高') {
    const id = input.id || generateUUID();
    const toAcc = input.to_account || '現金';
    return [
      {
        ...base,
        id,
        group_id: input.group_id || id,
        op_type: '初期残高',
        fund_scope: input.fund_scope,
        from_account: '外部',
        to_account: toAcc,
        amount,
        category: '',
      },
    ];
  }

  if (op === '残高調整') {
    const id = input.id || generateUUID();
    const targetAcc = input.target_account || '現金';
    const direction = input.adjust_direction || 'increase'; // 'increase' or 'decrease'
    return [
      {
        ...base,
        id,
        group_id: input.group_id || id,
        op_type: '残高調整',
        fund_scope: input.fund_scope,
        from_account: direction === 'increase' ? '外部' : targetAcc,
        to_account: direction === 'increase' ? targetAcc : '外部',
        amount,
        category: '',
      },
    ];
  }

  if (op === '資金移動' || op === '精算') {
    const fromScope = input.from_scope || input.fund_scope;
    const toScope = input.to_scope;
    if (!toScope || fromScope === toScope) {
      throw new Error('移動元と移動先の資金区分を異なるものにしてください。');
    }
    const groupId = input.group_id || generateUUID();
    const outId = generateUUID();
    const inId = generateUUID();
    const account = input.move_account || '現金';

    return [
      {
        ...base,
        id: outId,
        group_id: groupId,
        op_type: op,
        fund_scope: fromScope,
        from_account: account,
        to_account: '外部',
        amount,
        category: '',
        payer: fromScope,
        memo: base.memo ? `${base.memo} (${fromScope}→${toScope})` : `${fromScope}→${toScope}`,
      },
      {
        ...base,
        id: inId,
        group_id: groupId,
        op_type: op,
        fund_scope: toScope,
        from_account: '外部',
        to_account: account,
        amount,
        category: '',
        payer: fromScope,
        memo: base.memo ? `${base.memo} (${fromScope}→${toScope})` : `${fromScope}→${toScope}`,
      },
    ];
  }

  throw new Error(`未対応の操作種別です: ${op}`);
}

/**
 * HKD→THB（および任意通貨間）一括両替・按分計算
 * 端数処理ルール（既存シート HKD→THB配分 と完全一致）:
 * 1. 各区分の按分額を Math.floor で整数化
 * 2. 実受取総額との差分（端数）は「共同」に加算
 * 3. 「共同」の両替額が 0 の場合は、両替額が一番多い区分へ加算（同額なら「自分」へ）
 */
export function calculateExchangeAllocation(contributions, totalReceived) {
  const scopes = APP_CONFIG.fundScopes;
  const clean = {};
  let totalFrom = 0;

  for (const s of scopes) {
    const v = Number(contributions[s] || 0);
    if (!Number.isFinite(v) || v < 0) {
      throw new Error(`${s}の両替額は0以上の数値を入力してください。`);
    }
    clean[s] = v;
    totalFrom += v;
  }

  const received = Number(totalReceived);
  if (totalFrom <= 0) {
    throw new Error('両替元金額の合計は0より大きくしてください。');
  }
  if (!Number.isFinite(received) || received <= 0) {
    throw new Error('実際に受け取った総額は0より大きい数値を入力してください。');
  }

  const rate = received / totalFrom;
  const ratios = {};
  const floored = {};
  let flooredSum = 0;

  for (const s of scopes) {
    ratios[s] = clean[s] / totalFrom;
    const raw = received * ratios[s];
    floored[s] = clean[s] > 0 ? Math.floor(raw) : 0;
    flooredSum += floored[s];
  }

  const remainder = Math.round((received - flooredSum) * 100) / 100;

  // 端数の加算先を決定
  let remainderTarget = null;
  const defaultRemainderScope = APP_CONFIG.exchangeRemainderDefaultScope;
  if (defaultRemainderScope && clean[defaultRemainderScope] > 0) {
    remainderTarget = defaultRemainderScope;
  } else {
    let maxAmt = -1;
    for (const s of APP_CONFIG.exchangeTieBreakOrder) {
      if (clean[s] > maxAmt) {
        maxAmt = clean[s];
        remainderTarget = s;
      }
    }
  }

  const allocated = { ...floored };
  if (remainderTarget && remainder !== 0) {
    allocated[remainderTarget] = Math.round((allocated[remainderTarget] + remainder) * 100) / 100;
  }

  return {
    contributions: clean,
    totalFrom,
    totalReceived: received,
    rate,
    ratios,
    floored,
    remainder,
    remainderTarget,
    allocated,
  };
}

/**
 * 一括両替の仕訳レコード群を生成（共通 group_id で出金行＋入金行を生成）
 */
export function buildExchangeRecords({
  fromCurrency,
  toCurrency,
  contributions,
  totalReceived,
  tx_datetime,
  memo,
  group_id,
  created_at,
}) {
  if (!fromCurrency || !toCurrency || fromCurrency === toCurrency) {
    throw new Error('変換元通貨と変換先通貨は異なるものを選択してください。');
  }

  const calc = calculateExchangeAllocation(contributions, totalReceived);
  const now = toLocalISOString();
  const dt = tx_datetime || now;
  const gid = group_id || generateUUID();
  const baseMemo = (memo || '').trim();
  const rateText = `1 ${fromCurrency} = ${calc.rate.toFixed(4)} ${toCurrency}`;
  const fullMemo = baseMemo ? `${baseMemo} (${rateText})` : `一括両替 ${fromCurrency}→${toCurrency} (${rateText})`;

  const records = [];
  for (const scope of APP_CONFIG.fundScopes) {
    const outAmt = calc.contributions[scope];
    const inAmt = calc.allocated[scope];
    if (outAmt <= 0) continue;

    // 出金行（元通貨）
    records.push({
      id: generateUUID(),
      group_id: gid,
      tx_datetime: dt,
      created_at: created_at || now,
      updated_at: now,
      op_type: '両替',
      currency: fromCurrency,
      fund_scope: scope,
      from_account: '現金',
      to_account: '外部',
      amount: outAmt,
      to_currency: toCurrency,
      to_amount: inAmt,
      category: '',
      memo: fullMemo,
      payer: scope,
      is_deleted: false,
      sync_status: 'pending',
    });

    // 入金行（先通貨）
    records.push({
      id: generateUUID(),
      group_id: gid,
      tx_datetime: dt,
      created_at: created_at || now,
      updated_at: now,
      op_type: '両替',
      currency: toCurrency,
      fund_scope: scope,
      from_account: '外部',
      to_account: '現金',
      amount: inAmt,
      to_currency: '',
      to_amount: '',
      category: '',
      memo: fullMemo,
      payer: scope,
      is_deleted: false,
      sync_status: 'pending',
    });
  }

  return { records, calculation: calc, group_id: gid };
}

/**
 * 初期Octopus残高シード用レコード生成（重複チェック付き）
 */
export function buildInitialOctopusSeedRecords(existingTransactions) {
  const active = existingTransactions.filter(
    (tx) => tx && tx.is_deleted !== true && tx.is_deleted !== 'TRUE'
  );
  const now = toLocalISOString();
  const toCreate = [];

  for (const seed of APP_CONFIG.initialOctopusSeeds) {
    const alreadyExists = active.some(
      (tx) =>
        tx.op_type === '初期残高' &&
        tx.currency === seed.currency &&
        tx.fund_scope === seed.fund_scope &&
        tx.to_account === seed.account
    );
    if (!alreadyExists) {
      const id = generateUUID();
      toCreate.push({
        id,
        group_id: id,
        tx_datetime: now,
        created_at: now,
        updated_at: now,
        op_type: '初期残高',
        currency: seed.currency,
        fund_scope: seed.fund_scope,
        from_account: '外部',
        to_account: seed.account,
        amount: seed.amount,
        to_currency: '',
        to_amount: '',
        category: '',
        memo: seed.memo,
        payer: seed.fund_scope,
        is_deleted: false,
        sync_status: 'pending',
      });
    }
  }

  return toCreate;
}

/**
 * 同一 group_id の全行を論理削除するための更新済みレコード配列を返す
 */
export function markGroupDeleted(transactions, groupId) {
  const now = toLocalISOString();
  return transactions
    .filter((tx) => tx.group_id === groupId || tx.id === groupId)
    .map((tx) => ({
      ...tx,
      is_deleted: true,
      updated_at: now,
      sync_status: 'pending',
    }));
}

/**
 * 履歴表示用：tx_datetime 降順（同日時は created_at / updated_at 降順）にソート
 */
export function sortTransactionsDesc(transactions) {
  return [...transactions].sort((a, b) => {
    const dtCmp = String(b?.tx_datetime || '').localeCompare(String(a?.tx_datetime || ''));
    if (dtCmp !== 0) return dtCmp;
    const cCmp = String(b?.created_at || '').localeCompare(String(a?.created_at || ''));
    if (cCmp !== 0) return cCmp;
    return String(b?.updated_at || '').localeCompare(String(a?.updated_at || ''));
  });
}

export const BOTTOM_TABS = ['香港', '両替', 'タイ', '履歴', '設定'];
export const PHASE_TABS = BOTTOM_TABS;

export const DEFAULT_MEMBER_SETTINGS = {
  memberAName: '自分',
  memberBName: '同行者',
  deviceUser: 'A', // 'A' or 'B'
};

/**
 * 内部識別子（自分 / 同行者 / 共同）を画面表示用のメンバー名に変換する
 * ※ DB / スプレッドシート保存値自体は常に固定識別子を使用する
 */
export function formatScopeLabel(internalScope, memberSettings = DEFAULT_MEMBER_SETTINGS) {
  if (internalScope === '自分') {
    return (memberSettings?.memberAName || '').trim() || '自分';
  }
  if (internalScope === '同行者') {
    return (memberSettings?.memberBName || '').trim() || '同行者';
  }
  return internalScope;
}

/**
 * この端末の利用者設定に応じたデフォルトの資金区分（自分 or 同行者）を返す
 */
export function getDefaultScopeForDevice(memberSettings = DEFAULT_MEMBER_SETTINGS) {
  return memberSettings?.deviceUser === 'B' ? '同行者' : '自分';
}

/**
 * 支払元選択時のデフォルトカテゴリ決定（Grab選択時は「交通」を自動セット）
 */
export function getCategoryForPaymentMethod(method, currentCategory = '') {
  if (method === 'Grab') {
    return '交通';
  }
  return currentCategory;
}

/**
 * 5タブ（香港 / 両替 / タイ / 履歴 / 設定）ごとのUI設定・許可操作を返す
 */
export function getPhaseTabConfig(tab) {
  switch (tab) {
    case '香港':
      return {
        tab: '香港',
        fixedCurrency: 'HKD',
        defaultCurrency: 'HKD',
        allowedOps: ['支払い', 'チャージ'],
        defaultOp: '支払い',
        hideOctopus: false,
        hideCurrencySelector: true,
        isExchange: false,
      };
    case '両替':
      return {
        tab: '両替',
        fixedCurrency: null,
        defaultCurrency: 'HKD',
        allowedOps: ['両替'],
        defaultOp: '両替',
        hideOctopus: true,
        hideCurrencySelector: true,
        isExchange: true,
      };
    case 'タイ':
      return {
        tab: 'タイ',
        fixedCurrency: 'THB',
        defaultCurrency: 'THB',
        allowedOps: ['支払い'],
        defaultOp: '支払い',
        hideOctopus: true,
        hideCurrencySelector: true,
        isExchange: false,
      };
    case '履歴':
    case '設定':
    default:
      return {
        tab,
        fixedCurrency: null,
        defaultCurrency: 'JPY',
        allowedOps: ['支払い', 'ATM引き出し', '資金移動', '残高調整', '初期残高', '精算'],
        defaultOp: '支払い',
        hideOctopus: false,
        hideCurrencySelector: false,
        isExchange: false,
      };
  }
}
