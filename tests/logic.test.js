import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BOTTOM_TABS,
  buildExchangeRecords,
  buildInitialOctopusSeedRecords,
  buildTransactionRecords,
  calculateAllBalances,
  calculateCardSummary,
  calculateExchangeAllocation,
  formatScopeLabel,
  getCategoryForPaymentMethod,
  getDefaultScopeForDevice,
  getPhaseTabConfig,
  markGroupDeleted,
  sortTransactionsDesc,
} from '../src/logic.js';
import { SyncClient } from '../src/sync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createInMemoryDB() {
  const txs = new Map();
  const settings = new Map();
  return {
    async getAllTransactions() {
      return Array.from(txs.values()).map((r) => ({ ...r }));
    },
    async getPendingTransactions() {
      return Array.from(txs.values())
        .filter((r) => r.sync_status === 'pending')
        .map((r) => ({ ...r }));
    },
    async upsertTransactions(records) {
      for (const r of records) txs.set(r.id, { ...r });
    },
    async replaceAllTransactions(records) {
      txs.clear();
      for (const r of records) txs.set(r.id, { ...r });
    },
    async getSetting(k, def = null) {
      return settings.has(k) ? settings.get(k) : def;
    },
    async setSetting(k, v) {
      settings.set(k, v);
    },
  };
}

function createGasRuntime(token = 'TEST_TOKEN') {
  const sheets = new Map();
  // Pre-seed existing tabs to verify setupSheets() never touches them
  const existingTicketRows = [['Flight', 'HKG', 50000]];
  sheets.set('Ticket Info', {
    name: 'Ticket Info',
    rows: existingTicketRows,
    getLastRow: () => existingTicketRows.length,
  });

  function makeSheet(name) {
    const data = [];
    const sheetObj = {
      name,
      _data: data,
      getLastRow() {
        return data.length;
      },
      clear() {
        data.length = 0;
      },
      setFrozenRows() {},
      getRange(rOrA1, c, numRows = 1, numCols = 1) {
        let startRow = 1;
        let startCol = 1;
        if (typeof rOrA1 === 'string') {
          const m = rOrA1.match(/^([A-Z]+)(\d+)/);
          startCol = m[1].charCodeAt(0) - 64;
          startRow = Number(m[2]);
        } else {
          startRow = rOrA1;
          startCol = c;
        }
        const rangeApi = {
          setValues(vals) {
            for (let i = 0; i < vals.length; i++) {
              const rIdx = startRow - 1 + i;
              if (!data[rIdx]) data[rIdx] = [];
              for (let j = 0; j < vals[i].length; j++) {
                data[rIdx][startCol - 1 + j] = vals[i][j];
              }
            }
            return rangeApi;
          },
          getValues() {
            const out = [];
            for (let i = 0; i < numRows; i++) {
              const row = data[startRow - 1 + i] || [];
              const slice = [];
              for (let j = 0; j < numCols; j++) {
                slice.push(row[startCol - 1 + j] ?? '');
              }
              out.push(slice);
            }
            return out;
          },
          setValue(v) {
            return rangeApi.setValues([[v]]);
          },
          setFormula(f) {
            return rangeApi.setValues([[f]]);
          },
          setFontWeight() { return rangeApi; },
          setBackground() { return rangeApi; },
          setFontColor() { return rangeApi; },
        };
        return rangeApi;
      },
    };
    return sheetObj;
  }

  const ss = {
    getName: () => '2026香港タイ旅行',
    getSheetByName: (name) => sheets.get(name) || null,
    insertSheet: (name) => {
      const s = makeSheet(name);
      sheets.set(name, s);
      return s;
    },
    deleteSheet: (sheetObj) => {
      sheets.delete(sheetObj.name);
    },
  };
  // 旧「出納帳」タブが存在した場合の自動削除も検証するため事前に追加
  ss.insertSheet('出納帳');

  let locked = false;
  const context = {
    SpreadsheetApp: { openById: () => ss },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (k === 'API_TOKEN' ? token : null),
        setProperty: () => {},
      }),
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => { locked = true; },
        releaseLock: () => { locked = false; },
      }),
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (txt) => ({
        setMimeType: () => ({ _text: txt }),
      }),
    },
    JSON,
    Date,
    String,
    Number,
    Boolean,
    Array,
    Error,
  };

  const code = fs.readFileSync(path.join(__dirname, '../gas/Code.gs'), 'utf8');
  vm.createContext(context);
  vm.runInContext(code, context);
  context.setupSheets();

  const fetchImpl = async (url, opts = {}) => {
    let res;
    if ((opts.method || 'GET') === 'GET') {
      const u = new URL(url);
      const parameter = Object.fromEntries(u.searchParams.entries());
      res = context.doGet({ parameter });
    } else {
      res = context.doPost({ postData: { contents: opts.body } });
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return JSON.parse(res._text);
      },
    };
  };

  return { context, sheets, fetchImpl, isLocked: () => locked };
}

test('初期Octopus残高シードと重複登録防止', () => {
  const first = buildInitialOctopusSeedRecords([]);
  assert.equal(first.length, 3);
  const balances = calculateAllBalances(first);
  assert.equal(balances.HKD.自分.Octopus, 150);
  assert.equal(balances.HKD.同行者.Octopus, 100);
  assert.equal(balances.HKD.共同.Octopus, 100);

  // 2回目は0件
  const second = buildInitialOctopusSeedRecords(first);
  assert.equal(second.length, 0);
});

test('HKD→THB 按分と端数処理ルール（共同>0 / 共同=0 / 同額時は自分）', () => {
  // Case A: 共同 > 0 の場合、端数は「共同」へ加算
  const caseA = calculateExchangeAllocation({ 自分: 100, 同行者: 100, 共同: 100 }, 1000);
  assert.equal(caseA.floored.自分, 333);
  assert.equal(caseA.floored.同行者, 333);
  assert.equal(caseA.floored.共同, 333);
  assert.equal(caseA.remainder, 1);
  assert.equal(caseA.remainderTarget, '共同');
  assert.equal(caseA.allocated.共同, 334);
  assert.equal(caseA.allocated.自分 + caseA.allocated.同行者 + caseA.allocated.共同, 1000);

  // Case B: 共同 == 0 で同行者が多い場合、端数は「同行者」へ加算
  const caseB = calculateExchangeAllocation({ 自分: 100, 同行者: 200, 共同: 0 }, 1000);
  assert.equal(caseB.remainderTarget, '同行者');
  assert.equal(caseB.allocated.自分 + caseB.allocated.同行者 + caseB.allocated.共同, 1000);
  assert.equal(caseB.allocated.自分, 333);
  assert.equal(caseB.allocated.同行者, 667);

  // Case C: 共同 == 0 で自分と同行者が同額の場合、端数は「自分」へ加算
  const caseC = calculateExchangeAllocation({ 自分: 150, 同行者: 150, 共同: 0 }, 1001);
  assert.equal(caseC.remainderTarget, '自分');
  assert.equal(caseC.allocated.自分, 501);
  assert.equal(caseC.allocated.同行者, 500);
});

test('操作別マッピングと残高・カード利用集計（二重支出計上なし）', () => {
  const txs = [
    ...buildTransactionRecords({ op_type: 'ATM引き出し', currency: 'HKD', fund_scope: '自分', amount: 1000 }),
    ...buildTransactionRecords({ op_type: '支払い', currency: 'HKD', fund_scope: '自分', from_account: '現金', amount: 200, category: '食事' }),
    ...buildTransactionRecords({ op_type: 'チャージ', currency: 'HKD', fund_scope: '自分', from_account: '現金', amount: 100 }),
    ...buildTransactionRecords({ op_type: 'チャージ', currency: 'HKD', fund_scope: '自分', from_account: 'クレカ', amount: 300 }),
    ...buildTransactionRecords({ op_type: '支払い', currency: 'HKD', fund_scope: '自分', from_account: 'クレカ', amount: 500, category: '買い物' }),
    ...buildTransactionRecords({ op_type: '資金移動', currency: 'HKD', fund_scope: '自分', from_scope: '自分', to_scope: '共同', amount: 150 }),
  ];

  const bal = calculateAllBalances(txs);
  // 現金: +1000 -200 -100 -150 = 550
  assert.equal(bal.HKD.自分.現金, 550);
  // Octopus: +100 +300 = 400
  assert.equal(bal.HKD.自分.Octopus, 400);
  // 共同 現金: +150
  assert.equal(bal.HKD.共同.現金, 150);

  const cards = calculateCardSummary(txs, 'HKD');
  assert.equal(cards.クレカ.支払い, 500);
  assert.equal(cards.クレカ.チャージ, 300);
  assert.equal(cards.クレカ.合計, 800);
});

test('オフライン入力→未同期件数→残高反映→オンライン復帰同期→再同期で二重登録なし→論理削除同期', async () => {
  const db = createInMemoryDB();
  await db.setSetting('gasUrl', 'https://script.google.com/macros/s/mock/exec');
  await db.setSetting('apiToken', 'TEST_TOKEN');

  const gas = createGasRuntime('TEST_TOKEN');
  const sync = new SyncClient({ db, fetchImpl: gas.fetchImpl });

  // 既存タブが変更されていないこと
  assert.deepEqual(gas.sheets.get('Ticket Info').rows, [['Flight', 'HKG', 50000]]);

  // 1. オフライン状態で初期現金 & 両替を入力
  const initCash = buildTransactionRecords({
    op_type: '初期残高',
    currency: 'HKD',
    fund_scope: '自分',
    to_account: '現金',
    amount: 500,
  });
  const initCompanion = buildTransactionRecords({
    op_type: '初期残高',
    currency: 'HKD',
    fund_scope: '同行者',
    to_account: '現金',
    amount: 500,
  });
  const { records: exRows, group_id: exGid } = buildExchangeRecords({
    fromCurrency: 'HKD',
    toCurrency: 'THB',
    contributions: { 自分: 200, 同行者: 200, 共同: 0 },
    totalReceived: 1801,
  });
  await db.upsertTransactions([...initCash, ...initCompanion, ...exRows]);

  // 未同期件数確認（初期2 + 両替4 = 6件）
  const pendingBefore = await db.getPendingTransactions();
  assert.equal(pendingBefore.length, 6);

  // リアルタイム残高反映確認
  let bal = calculateAllBalances(await db.getAllTransactions());
  assert.equal(bal.HKD.自分.現金, 300);
  assert.equal(bal.HKD.同行者.現金, 300);
  assert.equal(bal.THB.自分.現金, 901); // 同額時は自分へ端数+1
  assert.equal(bal.THB.同行者.現金, 900);

  // 2. オンライン復帰同期（Push）
  const push1 = await sync.pushPending();
  assert.equal(push1.ok, true);
  assert.equal(push1.pushed, 6);
  assert.equal(push1.inserted, 6);
  assert.equal((await db.getPendingTransactions()).length, 0);

  const txSheet = gas.sheets.get('取引履歴');
  assert.equal(txSheet.getLastRow(), 7); // ヘッダ1 + 6行

  // 3. 同じレコードを強制的に再同期しても二重登録されない（updatedになり行数増えない）
  const allLocal = await db.getAllTransactions();
  await db.upsertTransactions(allLocal.map((r) => ({ ...r, sync_status: 'pending' })));
  const push2 = await sync.pushPending();
  assert.equal(push2.inserted, 0);
  assert.equal(push2.updated, 6);
  assert.equal(txSheet.getLastRow(), 7);

  // 4. 両替グループを論理削除して同期
  const deletedRows = markGroupDeleted(await db.getAllTransactions(), exGid);
  assert.equal(deletedRows.length, 4);
  await db.upsertTransactions(deletedRows);
  bal = calculateAllBalances(await db.getAllTransactions());
  assert.equal(bal.HKD.自分.現金, 500);
  assert.equal(bal.THB.自分.現金, 0);

  const push3 = await sync.pushPending();
  assert.equal(push3.pushed, 4);
  assert.equal(push3.updated, 4);
  assert.equal(txSheet.getLastRow(), 7);

  // 5. 全件Pull復元しても論理削除が保持されること
  const pullRes = await sync.pullAll();
  assert.equal(pullRes.ok, true);
  assert.equal(pullRes.count, 6);
  const afterPullBal = calculateAllBalances(await db.getAllTransactions());
  assert.equal(afterPullBal.HKD.自分.現金, 500);
  assert.equal(afterPullBal.THB.自分.現金, 0);
});

test('履歴の新しい順（降順）ソートとフェーズ別タブマッピング', () => {
  const sorted = sortTransactionsDesc([
    { id: '1', tx_datetime: '2026-12-08T10:00:00+08:00', created_at: '2026-12-08T10:00:00+08:00' },
    { id: '2', tx_datetime: '2026-12-08T12:00:00+08:00', created_at: '2026-12-08T12:00:00+08:00' },
    { id: '3', tx_datetime: '2026-12-08T12:00:00+08:00', created_at: '2026-12-08T12:05:00+08:00' },
  ]);
  assert.deepEqual(sorted.map((r) => r.id), ['3', '2', '1']);

  const hk = getPhaseTabConfig('香港');
  assert.equal(hk.fixedCurrency, 'HKD');
  assert.deepEqual(hk.allowedOps, ['支払い', 'チャージ']);
  assert.equal(hk.hideOctopus, false);

  const th = getPhaseTabConfig('タイ');
  assert.equal(th.fixedCurrency, 'THB');
  assert.deepEqual(th.allowedOps, ['支払い']);
  assert.equal(th.hideOctopus, true);

  const ex = getPhaseTabConfig('両替');
  assert.equal(ex.isExchange, true);

  assert.deepEqual(BOTTOM_TABS, ['香港', '両替', 'タイ', '履歴', '設定']);

  const other = getPhaseTabConfig('設定');
  assert.equal(other.defaultCurrency, 'JPY');
  assert.equal(other.hideCurrencySelector, false);
});

test('2人運用：メンバー表示名マッピング・端末利用者デフォルト・2台間双方向同期', async () => {
  const settingsB = { memberAName: 'タケハル', memberBName: 'アリス', deviceUser: 'B' };
  assert.equal(formatScopeLabel('自分', settingsB), 'タケハル');
  assert.equal(formatScopeLabel('同行者', settingsB), 'アリス');
  assert.equal(formatScopeLabel('共同', settingsB), '共同');
  assert.equal(getDefaultScopeForDevice(settingsB), '同行者');
  assert.equal(getDefaultScopeForDevice({ ...settingsB, deviceUser: 'A' }), '自分');

  // 2台間同期テスト（端末Aが記録→GASへPush→端末BがsyncAll()で取得）
  const gas = createGasRuntime('TEST_TOKEN');
  const dbA = createInMemoryDB();
  await dbA.setSetting('gasUrl', 'https://script.google.com/macros/s/mock/exec');
  await dbA.setSetting('apiToken', 'TEST_TOKEN');
  const syncA = new SyncClient({ db: dbA, fetchImpl: gas.fetchImpl });

  const dbB = createInMemoryDB();
  await dbB.setSetting('gasUrl', 'https://script.google.com/macros/s/mock/exec');
  await dbB.setSetting('apiToken', 'TEST_TOKEN');
  const syncB = new SyncClient({ db: dbB, fetchImpl: gas.fetchImpl });

  const txFromA = buildTransactionRecords({
    op_type: '支払い',
    currency: 'HKD',
    fund_scope: '自分',
    from_account: '現金',
    amount: 120,
    memo: '端末Aからの記録',
  });
  await dbA.upsertTransactions(txFromA);
  await syncA.syncAll();

  // 端末Bにも未同期のローカル取引がある状態で syncAll() を実行
  const txFromB = buildTransactionRecords({
    op_type: '支払い',
    currency: 'HKD',
    fund_scope: '同行者',
    from_account: '現金',
    amount: 80,
    memo: '端末Bからの記録',
  });
  await dbB.upsertTransactions(txFromB);
  const resB = await syncB.syncAll();
  assert.equal(resB.ok, true);
  assert.equal(resB.pushed, 1);
  assert.equal(resB.pulled, 2);

  const allInB = await dbB.getAllTransactions();
  assert.equal(allInB.length, 2);
  assert.ok(allInB.some((r) => r.memo === '端末Aからの記録'));
  assert.ok(allInB.some((r) => r.memo === '端末Bからの記録'));
});

test('GAS 出納帳_HKD / 出納帳_THB の自動分割生成・旧出納帳削除・両替出入金', async () => {
  const db = createInMemoryDB();
  await db.setSetting('gasUrl', 'https://script.google.com/macros/s/mock/exec');
  await db.setSetting('apiToken', 'TEST_TOKEN');
  const gas = createGasRuntime('TEST_TOKEN');
  const sync = new SyncClient({ db, fetchImpl: gas.fetchImpl });

  // 旧「出納帳」シートが setupSheets() で削除されていること
  assert.equal(gas.sheets.get('出納帳'), undefined);

  const { records: exchangeRows } = buildExchangeRecords({
    fromCurrency: 'HKD',
    toCurrency: 'THB',
    contributions: { 自分: 100, 同行者: 0, 共同: 100 },
    totalReceived: 900,
    tx_datetime: '2026-12-14T14:00:00+08:00',
    memo: '重慶大厦',
  });

  const txs = [
    ...buildTransactionRecords({
      op_type: '初期残高',
      currency: 'HKD',
      fund_scope: '自分',
      to_account: 'Octopus',
      amount: 150,
      memo: '購入済み',
      tx_datetime: '2026-12-08T09:00:00+08:00',
    }),
    ...buildTransactionRecords({
      op_type: 'ATM引き出し',
      currency: 'HKD',
      fund_scope: '自分',
      amount: 500,
      tx_datetime: '2026-12-08T10:00:00+08:00',
    }),
    ...buildTransactionRecords({
      op_type: 'ATM引き出し',
      currency: 'HKD',
      fund_scope: '同行者',
      amount: 300,
      tx_datetime: '2026-12-08T10:30:00+08:00',
    }),
    ...buildTransactionRecords({
      op_type: '資金移動',
      currency: 'HKD',
      fund_scope: '自分',
      from_scope: '自分',
      to_scope: '共同',
      amount: 200,
      tx_datetime: '2026-12-08T11:00:00+08:00',
    }),
    ...buildTransactionRecords({
      op_type: '支払い',
      currency: 'HKD',
      fund_scope: '共同',
      from_account: '現金',
      amount: 80,
      category: '食事',
      memo: 'ワンタン麺',
      tx_datetime: '2026-12-08T12:00:00+08:00',
    }),
    ...buildTransactionRecords({
      op_type: '支払い',
      currency: 'HKD',
      fund_scope: '自分',
      from_account: 'クレカ',
      amount: 250,
      category: '買い物',
      memo: 'お土産',
      tx_datetime: '2026-12-08T13:00:00+08:00',
    }),
    ...exchangeRows,
  ];

  await db.upsertTransactions(txs);
  const res = await sync.pushPending();
  assert.equal(res.ok, true);

  const hkdSheet = gas.sheets.get('出納帳_HKD');
  const thbSheet = gas.sheets.get('出納帳_THB');
  assert.ok(hkdSheet, '出納帳_HKD が作成されていること');
  assert.ok(thbSheet, '出納帳_THB が作成されていること');

  const hkdRows = hkdSheet._data;
  assert.deepEqual(hkdRows[0], ['日時', '内容', '増減', '自分現金', '共同現金', '同行者現金', '自分Octopus', '共同Octopus', '同行者Octopus']);
  // 昇順: 1行目=初期残高
  assert.equal(hkdRows[1][1], '初期残高（購入済み）');
  assert.deepEqual(hkdRows[1].slice(3), [0, 0, 0, 150, 0, 0]);
  // 2行目=自分ATM +500
  assert.deepEqual(hkdRows[2].slice(3), [500, 0, 0, 150, 0, 0]);
  // 3行目=同行者ATM +300
  assert.deepEqual(hkdRows[3].slice(3), [500, 0, 300, 150, 0, 0]);
  // 4行目=資金移動（1行統合）
  assert.equal(hkdRows[4][1], '資金移動（自分現金より→共同現金へ）');
  assert.deepEqual(hkdRows[4].slice(3), [300, 200, 300, 150, 0, 0]);
  // 5行目=共同現金支払い -80
  assert.deepEqual(hkdRows[5].slice(3), [300, 120, 300, 150, 0, 0]);
  // 6行目=クレカ支払い（残高引継ぎ）
  assert.equal(hkdRows[6][2], 'クレカ -250');
  assert.deepEqual(hkdRows[6].slice(3), [300, 120, 300, 150, 0, 0]);
  // 7-8行目=HKD→THB両替出金（自分 -100, 共同 -100）
  assert.equal(hkdRows[7][2], '自分現金 -100');
  assert.equal(hkdRows[8][2], '共同現金 -100');
  assert.deepEqual(hkdRows[8].slice(3), [200, 20, 300, 150, 0, 0]);

  const thbRows = thbSheet._data;
  assert.deepEqual(thbRows[0], ['日時', '内容', '増減', '共同現金', '自分現金', '同行者現金']);
  // HKD→THB両替入金（自分 +450, 共同 +450）
  assert.equal(thbRows[1][2], '自分現金 +450');
  assert.equal(thbRows[2][2], '共同現金 +450');
  assert.deepEqual(thbRows[2].slice(3), [450, 450, 0]);
});

test('タイ Grab支払い：現金残高不変・カテゴリ交通自動セット・出納帳_THBと残高管理対応', async () => {
  assert.equal(getCategoryForPaymentMethod('Grab', ''), '交通');
  assert.equal(getCategoryForPaymentMethod('Grab', '食事'), '交通');
  assert.equal(getCategoryForPaymentMethod('現金', '食事'), '食事');

  const db = createInMemoryDB();
  await db.setSetting('gasUrl', 'https://script.google.com/macros/s/mock/exec');
  await db.setSetting('apiToken', 'TEST_TOKEN');
  const gas = createGasRuntime('TEST_TOKEN');
  const sync = new SyncClient({ db, fetchImpl: gas.fetchImpl });

  const txs = [
    ...buildTransactionRecords({
      op_type: '初期残高',
      currency: 'THB',
      fund_scope: '共同',
      to_account: '現金',
      amount: 2000,
      tx_datetime: '2026-12-14T10:00:00+07:00',
    }),
    ...buildTransactionRecords({
      op_type: '支払い',
      currency: 'THB',
      fund_scope: '共同',
      payer: '同行者',
      from_account: 'Grab',
      amount: 180,
      category: getCategoryForPaymentMethod('Grab', ''),
      memo: '空港→ホテル',
      tx_datetime: '2026-12-14T11:00:00+07:00',
    }),
  ];

  // THB現金残高がGrabで減らないこと・payerが記録されていること
  const bal = calculateAllBalances(txs);
  assert.equal(bal.THB.共同.現金, 2000);
  assert.equal(bal.THB.自分.現金, 0);
  assert.equal(bal.THB.同行者.現金, 0);
  assert.equal(txs[1].from_account, 'Grab');
  assert.equal(txs[1].category, '交通');
  assert.equal(txs[1].payer, '同行者');

  await db.upsertTransactions(txs);
  const res = await sync.pushPending();
  assert.equal(res.ok, true);

  // 出納帳_THBにGrab明細が出て、現金残高が変わらないこと
  const thbRows = gas.sheets.get('出納帳_THB')._data;
  assert.equal(thbRows[2][1], '支払い｜交通｜空港→ホテル（Grabより）');
  assert.equal(thbRows[2][2], 'Grab -180');
  assert.deepEqual(thbRows[2].slice(3), [2000, 0, 0]);

  // 残高管理に「Grab 累計（残高別枠）」行があること
  const balRows = gas.sheets.get('残高管理')._data;
  const grabRow = balRows.find((r) => r && r[1] === 'Grab 累計（残高別枠）');
  assert.ok(grabRow, '残高管理に Grab 累計行があること');
  assert.equal(grabRow[0], 'THB');
  assert.match(grabRow[2], /SUMIFS\(.*?"THB".*?"Grab"/);
});
