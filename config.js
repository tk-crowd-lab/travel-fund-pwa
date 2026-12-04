// config.js - 旅行・通貨・資金区分・スプレッドシート設定
// 将来の別旅行でもこのファイルを編集するだけで流用できます。

export const APP_CONFIG = {
  appName: '旅費ウォレット',
  tripTitle: '2026香港・タイ旅行',
  tripPeriod: '2026-12-08 〜 2026-12-20',
  defaultTimezoneOffset: '+08:00', // 香港 (+08:00), タイ (+07:00)

  spreadsheet: {
    id: '1mYeFb9WFI_MlKkW_JN2d-y7LB5DjtrbioLp8_y3dpb8',
    name: '2026香港タイ旅行',
    sheets: {
      transactions: '取引履歴',
      balances: '残高管理',
      prepaid: '事前経費・精算',
    },
  },

  currencies: [
    {
      code: 'HKD',
      label: 'HKD',
      symbol: 'HK$',
      accounts: ['現金', 'Octopus'],
      paymentMethods: ['現金', 'Octopus', 'クレカ', 'デビット'],
      decimals: 2,
    },
    {
      code: 'THB',
      label: 'THB',
      symbol: '฿',
      accounts: ['現金'],
      paymentMethods: ['現金', 'Grab', 'クレカ', 'デビット'],
      decimals: 2,
    },
    {
      code: 'JPY',
      label: 'JPY',
      symbol: '¥',
      accounts: ['現金'],
      paymentMethods: ['現金', 'クレカ', 'デビット'],
      decimals: 0,
    },
  ],

  fundScopes: ['自分', '同行者', '共同'],

  // 端数加算の優先順位（共同 > 0 なら共同、共同 == 0 なら最大拠出額で同額時は配列先頭）
  exchangeRemainderDefaultScope: '共同',
  exchangeTieBreakOrder: ['自分', '同行者', '共同'],

  opTypes: [
    '支払い',
    'チャージ',
    'ATM引き出し',
    '資金移動',
    '両替',
    '残高調整',
    '初期残高',
    '精算',
  ],

  categories: [
    '食事',
    'カフェ',
    '交通',
    '観光',
    'アクティビティ',
    '買い物',
    '宿泊',
    'その他',
  ],

  // 初期Octopus利用可能残高シード（デポジットHK$50・購入費は含めない）
  initialOctopusSeeds: [
    { currency: 'HKD', fund_scope: '自分', account: 'Octopus', amount: 150, memo: '初期Octopus残高（自分）' },
    { currency: 'HKD', fund_scope: '同行者', account: 'Octopus', amount: 100, memo: '初期Octopus残高（同行者）' },
    { currency: 'HKD', fund_scope: '共同', account: 'Octopus', amount: 100, memo: '初期Octopus残高（共同）' },
  ],
};
