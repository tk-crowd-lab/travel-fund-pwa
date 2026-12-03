// src/sync.js - GAS API オフライン同期クライアント

export class SyncClient {
  constructor({ db, fetchImpl = null }) {
    this.db = db;
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
    this.isSyncing = false;
  }

  async getCredentials() {
    const gasUrl = ((await this.db.getSetting('gasUrl', '')) || '').trim();
    const apiToken = ((await this.db.getSetting('apiToken', '')) || '').trim();
    return { gasUrl, apiToken };
  }

  async requestJson_(url, options) {
    let res;
    try {
      res = await this.fetchImpl(url, {
        ...options,
        redirect: 'follow',
      });
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      if (msg.includes('Failed to fetch') || msg.includes('Load failed') || msg.includes('NetworkError')) {
        throw new Error('通信エラー: GASの「アクセスできるユーザー」が「全員」になっていないか、オフラインです');
      }
      throw err;
    }
    if (!res.ok) {
      throw new Error(`HTTPエラー (${res.status})`);
    }
    try {
      return await res.json();
    } catch {
      throw new Error('GASからJSON以外の応答が返りました（デプロイ設定を確認してください）');
    }
  }

  async testConnection(gasUrl, apiToken) {
    if (!gasUrl) throw new Error('GAS WebアプリURLを入力してください。');
    const url = new URL(gasUrl);
    url.searchParams.set('action', 'ping');
    url.searchParams.set('token', apiToken || '');

    const data = await this.requestJson_(url.toString(), { method: 'GET' });
    if (!data.ok) {
      throw new Error(data.error || '接続または認証に失敗しました。');
    }
    return data;
  }

  /**
   * 未同期(pending)レコードをGASへ一括Push（冪等Upsert）
   */
  async pushPending(overrideCreds = null) {
    if (this.isSyncing) {
      return { ok: false, busy: true, pushed: 0 };
    }
    const creds = overrideCreds || (await this.getCredentials());
    if (!creds.gasUrl || !creds.apiToken) {
      return { ok: false, unconfigured: true, pushed: 0 };
    }

    const pending = await this.db.getPendingTransactions();
    if (pending.length === 0) {
      return { ok: true, pushed: 0, message: '未同期データはありません' };
    }

    this.isSyncing = true;
    try {
      // GAS CORS回避のため text/plain でJSON文字列をPOST（Simple Request）
      const data = await this.requestJson_(creds.gasUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain;charset=utf-8',
        },
        body: JSON.stringify({
          action: 'upsert',
          token: creds.apiToken,
          records: pending.map(({ sync_status, ...sheetFields }) => sheetFields),
        }),
      });
      if (!data.ok) {
        throw new Error(data.error || '同期に失敗しました');
      }

      // 送信したレコードを synced に更新（送信中に別更新が走っていないものだけ）
      const sentMap = new Map(pending.map((r) => [r.id, r.updated_at]));
      const latestAll = await this.db.getAllTransactions();
      const toMarkSynced = [];
      for (const cur of latestAll) {
        if (sentMap.has(cur.id) && cur.updated_at === sentMap.get(cur.id)) {
          toMarkSynced.push({ ...cur, sync_status: 'synced' });
        }
      }
      if (toMarkSynced.length > 0) {
        await this.db.upsertTransactions(toMarkSynced);
      }
      await this.db.setSetting('lastSyncAt', new Date().toISOString());

      return {
        ok: true,
        pushed: pending.length,
        inserted: data.inserted || 0,
        updated: data.updated || 0,
      };
    } finally {
      this.isSyncing = false;
    }
  }

  /**
   * スプレッドシートから全件Pullし、ローカルIndexedDBへ復元・マージ
   */
  async pullAll(overrideCreds = null) {
    if (this.isSyncing) {
      return { ok: false, busy: true };
    }
    const creds = overrideCreds || (await this.getCredentials());
    if (!creds.gasUrl || !creds.apiToken) {
      throw new Error('GAS URLとAPIトークンを設定してください。');
    }

    this.isSyncing = true;
    try {
      const url = new URL(creds.gasUrl);
      url.searchParams.set('action', 'pull');
      url.searchParams.set('token', creds.apiToken);

      const data = await this.requestJson_(url.toString(), { method: 'GET' });
      if (!data.ok) {
        throw new Error(data.error || 'Pull同期に失敗しました');
      }

      const remoteRecords = Array.isArray(data.records) ? data.records : [];
      const localAll = await this.db.getAllTransactions();
      const localPendingMap = new Map(
        localAll.filter((r) => r.sync_status === 'pending').map((r) => [r.id, r])
      );

      const merged = remoteRecords.map((r) => {
        const normalized = {
          ...r,
          amount: Number(r.amount) || 0,
          to_amount: r.to_amount === '' || r.to_amount == null ? '' : Number(r.to_amount),
          is_deleted: r.is_deleted === true || r.is_deleted === 'TRUE',
          sync_status: 'synced',
        };
        // ローカルに未同期の変更があればローカルを優先
        if (localPendingMap.has(normalized.id)) {
          const localRec = localPendingMap.get(normalized.id);
          localPendingMap.delete(normalized.id);
          return localRec;
        }
        return normalized;
      });

      // リモートにまだ無いローカル未同期レコードも保持
      for (const remLocal of localPendingMap.values()) {
        merged.push(remLocal);
      }

      await this.db.replaceAllTransactions(merged);
      await this.db.setSetting('lastSyncAt', new Date().toISOString());

      return { ok: true, count: remoteRecords.length, totalLocal: merged.length };
    } finally {
      this.isSyncing = false;
    }
  }

  /**
   * 2台間同期：未同期Push → 最新スプレッドシートPull の順に実行
   */
  async syncAll(overrideCreds = null) {
    const creds = overrideCreds || (await this.getCredentials());
    if (!creds.gasUrl || !creds.apiToken) {
      return { ok: false, unconfigured: true, pushed: 0, pulled: 0 };
    }
    const pushRes = await this.pushPending(creds);
    if (pushRes.busy) return pushRes;
    const pullRes = await this.pullAll(creds);
    return {
      ok: true,
      pushed: pushRes.pushed || 0,
      pulled: pullRes.count || 0,
      totalLocal: pullRes.totalLocal || 0,
    };
  }
}
