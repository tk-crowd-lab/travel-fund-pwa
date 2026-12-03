import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildExchangeRecords,
  buildInitialOctopusSeedRecords,
  buildTransactionRecords,
  calculateAllBalances,
  calculateCardSummary,
  calculateExchangeAllocation,
  markGroupDeleted,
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
  };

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

test('GAS 出納帳タブの自動生成・自分/共同集約・資金移動1行統合・クレカ引継ぎ', async () => {
  const db = createInMemoryDB();
  await db.setSetting('gasUrl', 'https://script.google.com/macros/s/mock/exec');
  await db.setSetting('apiToken', 'TEST_TOKEN');
  const gas = createGasRuntime('TEST_TOKEN');
  const sync = new SyncClient({ db, fetchImpl: gas.fetchImpl });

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
      amount: 999,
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
    ...buildTransactionRecords({
      op_type: 'ATM引き出し',
      currency: 'THB',
      fund_scope: '共同',
      amount: 3000,
      tx_datetime: '2026-12-14T15:00:00+07:00',
    }),
  ];

  await db.upsertTransactions(txs);
  const res = await sync.pushPending();
  assert.equal(res.ok, true);

  const ledger = gas.sheets.get('出納帳');
  assert.ok(ledger, '出納帳タブが作成されていること');
  const rows = ledger._data;

  // HKDヘッダ確認
  assert.deepEqual(rows[1], ['日時', '内容', '増減', '自分現金', '共同現金', '自分Octopus', '共同Octopus']);
  // 1件目: 初期残高
  assert.equal(rows[2][1], '初期残高（購入済み）');
  assert.equal(rows[2][2], '自分Oct +150');
  assert.deepEqual(rows[2].slice(3), [0, 0, 150, 0]);
  // 2件目: ATM引出 (同行者999はスキップされている)
  assert.equal(rows[3][2], '自分現金 +500');
  assert.deepEqual(rows[3].slice(3), [500, 0, 150, 0]);
  // 3件目: 資金移動（1行統合）
  assert.equal(rows[4][1], '資金移動（自分現金より→共同現金へ）');
  assert.equal(rows[4][2], '自分現金 -200 / 共同現金 +200');
  assert.deepEqual(rows[4].slice(3), [300, 200, 150, 0]);
  // 4件目: 共同現金支払い
  assert.equal(rows[5][1], '支払い｜食事｜ワンタン麺（共同現金より）');
  assert.equal(rows[5][2], '共同現金 -80');
  assert.deepEqual(rows[5].slice(3), [300, 120, 150, 0]);
  // 5件目: クレカ支払い（現金・Octopus残高引継ぎ）
  assert.equal(rows[6][2], 'クレカ -250');
  assert.deepEqual(rows[6].slice(3), [300, 120, 150, 0]);

  // 余白2行の後にTHBブロック
  assert.deepEqual(rows[10], ['日時', '内容', '増減', '自分現金', '共同現金']);
  assert.equal(rows[11][2], '共同現金 +3000');
  assert.deepEqual(rows[11].slice(3), [0, 3000]);
});
