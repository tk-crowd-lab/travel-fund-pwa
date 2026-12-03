/**
 * 2026香港・タイ旅行 資金管理PWA バックエンド (Google Apps Script)
 * 対象スプレッドシートID: 1mYeFb9WFI_MlKkW_JN2d-y7LB5DjtrbioLp8_y3dpb8
 * 既存タブ（Ticket Info, Baggage Info, HongKong, HKD→THB配分, ChiangMai, Bangkok）は変更しません。
 */

const SPREADSHEET_ID = '1mYeFb9WFI_MlKkW_JN2d-y7LB5DjtrbioLp8_y3dpb8';
const SHEET_TX = '取引履歴';
const SHEET_BALANCES = '残高管理';
const SHEET_PREPAID = '事前経費・精算';

// 初回設定用デフォルトトークン（スクリプトプロパティ API_TOKEN が未設定の場合に使用。必ず変更してください）
const DEFAULT_API_TOKEN = 'CHANGE_ME_2026_HK_TH_TOKEN';

const TX_HEADERS = [
  'id',
  'group_id',
  'tx_datetime',
  'created_at',
  'updated_at',
  'op_type',
  'currency',
  'fund_scope',
  'from_account',
  'to_account',
  'amount',
  'to_currency',
  'to_amount',
  'category',
  'memo',
  'payer',
  'is_deleted',
];

function getSpreadsheet_() {
  return SpreadsheetApp.openById(SPREADSHEET_ID);
}

function getApiToken_() {
  const prop = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  return prop || DEFAULT_API_TOKEN;
}

/**
 * スクリプトプロパティにAPIトークンを設定する補助関数（GASエディタから1回実行可）
 */
function setApiToken(token) {
  if (!token) throw new Error('token を指定してください');
  PropertiesService.getScriptProperties().setProperty('API_TOKEN', String(token));
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function verifyToken_(token) {
  return Boolean(token && token === getApiToken_());
}

/**
 * 初期セットアップ関数: 取引履歴 / 残高管理 / 事前経費・精算 の3タブを作成
 * 既存タブのデータ・数式・書式には一切触れません。
 */
function setupSheets() {
  const ss = getSpreadsheet_();

  // 1. 取引履歴
  let txSheet = ss.getSheetByName(SHEET_TX);
  if (!txSheet) {
    txSheet = ss.insertSheet(SHEET_TX);
  }
  if (txSheet.getLastRow() === 0) {
    txSheet.getRange(1, 1, 1, TX_HEADERS.length).setValues([TX_HEADERS]);
    txSheet.setFrozenRows(1);
    txSheet.getRange(1, 1, 1, TX_HEADERS.length).setFontWeight('bold').setBackground('#0f4c81').setFontColor('#ffffff');
  }

  // 2. 残高管理
  let balSheet = ss.getSheetByName(SHEET_BALANCES);
  if (!balSheet) {
    balSheet = ss.insertSheet(SHEET_BALANCES);
  }
  buildBalancesSheet_(balSheet);

  // 3. 事前経費・精算
  let preSheet = ss.getSheetByName(SHEET_PREPAID);
  if (!preSheet) {
    preSheet = ss.insertSheet(SHEET_PREPAID);
  }
  if (preSheet.getLastRow() === 0) {
    buildPrepaidSheet_(preSheet);
  }
}

function buildBalancesSheet_(sheet) {
  sheet.clear();

  // セクション1: 通貨別 × 資金区分別 × 手段別 現在残高表
  sheet.getRange('A1').setValue('【現在残高表】（is_deleted <> TRUE のみ自動集計）').setFontWeight('bold');
  sheet.getRange('A2:E2').setValues([['通貨', '資金区分', '現金', 'Octopus', '合計']])
    .setFontWeight('bold').setBackground('#e2e8f0');

  const currencies = ['HKD', 'THB', 'JPY'];
  const scopes = ['自分', 'アリス', '共同'];
  let row = 3;
  for (const cur of currencies) {
    for (const sc of scopes) {
      sheet.getRange(row, 1, 1, 2).setValues([[cur, sc]]);
      // 現金 (C列)
      sheet.getRange(row, 3).setFormula(
        `=SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,$A${row},'${SHEET_TX}'!$H$2:$H,$B${row},'${SHEET_TX}'!$J$2:$J,"現金",'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")-SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,$A${row},'${SHEET_TX}'!$H$2:$H,$B${row},'${SHEET_TX}'!$I$2:$I,"現金",'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")`
      );
      // Octopus (D列 - HKD以外は0)
      if (cur === 'HKD') {
        sheet.getRange(row, 4).setFormula(
          `=SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,$A${row},'${SHEET_TX}'!$H$2:$H,$B${row},'${SHEET_TX}'!$J$2:$J,"Octopus",'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")-SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,$A${row},'${SHEET_TX}'!$H$2:$H,$B${row},'${SHEET_TX}'!$I$2:$I,"Octopus",'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")`
        );
      } else {
        sheet.getRange(row, 4).setValue(0);
      }
      // 合計 (E列)
      sheet.getRange(row, 5).setFormula(`=C${row}+D${row}`);
      row++;
    }
  }

  // セクション2: クレジットカード・デビットカード利用集計表
  row += 1;
  sheet.getRange(row, 1).setValue('【カード利用集計】（支払いとOctopusチャージを分離し二重計上を防止）').setFontWeight('bold');
  row++;
  sheet.getRange(row, 1, 1, 5).setValues([['通貨', 'カード種別', '直接支払い額', 'Octopusチャージ額', '利用合計']])
    .setFontWeight('bold').setBackground('#e2e8f0');
  row++;
  const cards = ['クレカ', 'デビット'];
  for (const cur of currencies) {
    for (const card of cards) {
      sheet.getRange(row, 1, 1, 2).setValues([[cur, card]]);
      sheet.getRange(row, 3).setFormula(
        `=SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,$A${row},'${SHEET_TX}'!$I$2:$I,$B${row},'${SHEET_TX}'!$F$2:$F,"支払い",'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")`
      );
      sheet.getRange(row, 4).setFormula(
        `=SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,$A${row},'${SHEET_TX}'!$I$2:$I,$B${row},'${SHEET_TX}'!$F$2:$F,"チャージ",'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")`
      );
      sheet.getRange(row, 5).setFormula(`=C${row}+D${row}`);
      row++;
    }
  }

  // セクション3: カテゴリー別支出集計（支払い操作のみ）
  row += 1;
  sheet.getRange(row, 1).setValue('【カテゴリー別支出集計】（op_type="支払い" のみ集計）').setFontWeight('bold');
  row++;
  sheet.getRange(row, 1, 1, 4).setValues([['カテゴリー', 'HKD', 'THB', 'JPY']])
    .setFontWeight('bold').setBackground('#e2e8f0');
  row++;
  const categories = ['食事', 'カフェ', '交通', '観光', 'アクティビティ', '買い物', '宿泊', 'その他'];
  for (const cat of categories) {
    sheet.getRange(row, 1).setValue(cat);
    sheet.getRange(row, 2).setFormula(
      `=SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,"HKD",'${SHEET_TX}'!$F$2:$F,"支払い",'${SHEET_TX}'!$N$2:$N,$A${row},'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")`
    );
    sheet.getRange(row, 3).setFormula(
      `=SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,"THB",'${SHEET_TX}'!$F$2:$F,"支払い",'${SHEET_TX}'!$N$2:$N,$A${row},'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")`
    );
    sheet.getRange(row, 4).setFormula(
      `=SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,"JPY",'${SHEET_TX}'!$F$2:$F,"支払い",'${SHEET_TX}'!$N$2:$N,$A${row},'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")`
    );
    row++;
  }

  // セクション4: 日付別支出集計（2026-12-08 〜 2026-12-20、支払い操作のみ）
  row += 1;
  sheet.getRange(row, 1).setValue('【日付別支出集計】（op_type="支払い" のみ集計）').setFontWeight('bold');
  row++;
  sheet.getRange(row, 1, 1, 4).setValues([['日付', 'HKD', 'THB', 'JPY']])
    .setFontWeight('bold').setBackground('#e2e8f0');
  row++;
  for (let day = 8; day <= 20; day++) {
    const datePrefix = `2026-12-${day < 10 ? '0' + day : day}`;
    sheet.getRange(row, 1).setValue(datePrefix);
    sheet.getRange(row, 2).setFormula(
      `=SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,"HKD",'${SHEET_TX}'!$F$2:$F,"支払い",'${SHEET_TX}'!$C$2:$C,$A${row}&"*",'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")`
    );
    sheet.getRange(row, 3).setFormula(
      `=SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,"THB",'${SHEET_TX}'!$F$2:$F,"支払い",'${SHEET_TX}'!$C$2:$C,$A${row}&"*",'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")`
    );
    sheet.getRange(row, 4).setFormula(
      `=SUMIFS('${SHEET_TX}'!$K$2:$K,'${SHEET_TX}'!$G$2:$G,"JPY",'${SHEET_TX}'!$F$2:$F,"支払い",'${SHEET_TX}'!$C$2:$C,$A${row}&"*",'${SHEET_TX}'!$Q$2:$Q,"<>TRUE")`
    );
    row++;
  }
}

function buildPrepaidSheet_(sheet) {
  const rows = [
    ['【事前経費・精算管理】（※アプリ側の日常支出とは二重計上しないこと）', '', '', '', '', ''],
    ['項目', '通貨', '総額', '自分負担', 'アリス負担', '備考'],
    ['航空券（Ticket Infoシート参照）', 'JPY', '=IFERROR(SUM(\'Ticket Info\'!E:E),0)', 0, 0, 'Ticket Infoの合計欄に合わせて列参照を調整してください'],
    ['ホテル（香港金山酒店）', 'JPY', 0, 0, 0, '予約確定額を記入'],
    ['電子Octopus購入費（自分）', 'JPY', 4354, 4354, 0, '利用可能残高 HK$150 分（デポジット・手数料含まずアプリ残高へ別登録）'],
    ['物理Octopus購入費（アリス）', 'JPY', 2999, 0, 2999, '利用可能残高 HK$100 分'],
    ['物理Octopus購入費（共同）', 'JPY', 2999, 1972, 1027, '利用可能残高 HK$100 分（自分1,972円＋アリス1,027円）'],
    ['', '', '', '', '', ''],
    ['【アリス準備金・最終精算】', '', '', '', '', ''],
    ['アリス準備金（楽天銀行）', 'JPY', 100000, '', '', '事前預かり金'],
    ['事前経費・立替差引後 残額', 'JPY', '=C10-SUM(E3:E7)', '', '', '準備金 - アリス負担合計'],
    ['タイ最終日 口座振込（1,000円単位）', 'JPY', '=FLOOR(C11,1000)', '', '', '1,000円単位で振込'],
    ['タイ最終日 現金渡し端数精算', 'JPY', '=C11-C12', '', '', '1,000円未満の現金渡し精算額'],
  ];
  sheet.getRange(1, 1, rows.length, 6).setValues(rows);
  sheet.getRange('A1').setFontWeight('bold');
  sheet.getRange('A2:F2').setFontWeight('bold').setBackground('#e2e8f0');
  sheet.getRange('A9').setFontWeight('bold');
}

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    if (!verifyToken_(params.token)) {
      return jsonResponse_({ ok: false, error: 'Unauthorized: invalid API token' });
    }
    const action = params.action || 'ping';
    const ss = getSpreadsheet_();

    if (action === 'ping') {
      return jsonResponse_({
        ok: true,
        spreadsheet: ss.getName(),
        timestamp: new Date().toISOString(),
      });
    }

    if (action === 'pull') {
      const sheet = ss.getSheetByName(SHEET_TX);
      if (!sheet) {
        return jsonResponse_({ ok: true, records: [] });
      }
      const lastRow = sheet.getLastRow();
      if (lastRow <= 1) {
        return jsonResponse_({ ok: true, records: [] });
      }
      const values = sheet.getRange(2, 1, lastRow - 1, TX_HEADERS.length).getValues();
      const records = values
        .filter((r) => r[0])
        .map((r) => {
          const obj = {};
          for (let i = 0; i < TX_HEADERS.length; i++) {
            const key = TX_HEADERS[i];
            if (key === 'is_deleted') {
              obj[key] = r[i] === true || r[i] === 'TRUE';
            } else {
              obj[key] = r[i];
            }
          }
          return obj;
        });
      return jsonResponse_({ ok: true, records: records });
    }

    return jsonResponse_({ ok: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const bodyText = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    const payload = JSON.parse(bodyText);

    if (!verifyToken_(payload.token)) {
      return jsonResponse_({ ok: false, error: 'Unauthorized: invalid API token' });
    }

    if (payload.action !== 'upsert') {
      return jsonResponse_({ ok: false, error: 'Unknown action: ' + payload.action });
    }

    const records = Array.isArray(payload.records) ? payload.records : [];
    if (records.length === 0) {
      return jsonResponse_({ ok: true, inserted: 0, updated: 0 });
    }

    lock.waitLock(30000);

    const ss = getSpreadsheet_();
    let sheet = ss.getSheetByName(SHEET_TX);
    if (!sheet) {
      setupSheets();
      sheet = ss.getSheetByName(SHEET_TX);
    }

    const lastRow = sheet.getLastRow();
    const idToRow = {};
    if (lastRow > 1) {
      const existingIds = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
      for (let i = 0; i < existingIds.length; i++) {
        const idVal = String(existingIds[i][0] || '').trim();
        if (idVal) idToRow[idVal] = i + 2;
      }
    }

    let inserted = 0;
    let updated = 0;
    const rowsToAppend = [];
    const appendIdxById = {};

    for (const rec of records) {
      const rowValues = TX_HEADERS.map((col) => {
        if (col === 'is_deleted') {
          return rec[col] === true || rec[col] === 'TRUE';
        }
        if (col === 'amount') {
          return Number(rec[col]) || 0;
        }
        if (col === 'to_amount') {
          return rec[col] === '' || rec[col] === null || rec[col] === undefined ? '' : Number(rec[col]);
        }
        return rec[col] === undefined || rec[col] === null ? '' : rec[col];
      });

      const id = String(rec.id || '').trim();
      if (!id) continue;

      if (idToRow[id]) {
        sheet.getRange(idToRow[id], 1, 1, TX_HEADERS.length).setValues([rowValues]);
        updated++;
      } else if (appendIdxById[id] !== undefined) {
        rowsToAppend[appendIdxById[id]] = rowValues;
      } else {
        appendIdxById[id] = rowsToAppend.length;
        rowsToAppend.push(rowValues);
        inserted++;
      }
    }

    if (rowsToAppend.length > 0) {
      const startRow = sheet.getLastRow() + 1;
      sheet.getRange(startRow, 1, rowsToAppend.length, TX_HEADERS.length).setValues(rowsToAppend);
    }

    return jsonResponse_({
      ok: true,
      inserted: inserted,
      updated: updated,
      totalProcessed: inserted + updated,
    });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err) });
  } finally {
    try {
      lock.releaseLock();
    } catch (ignore) {}
  }
}
