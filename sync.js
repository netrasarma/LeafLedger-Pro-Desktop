/**
 * Leaf Ledger Pro - Cloud Synchronization Engine
 * High-performance, low-bandwidth, 2-way data sync with Supabase
 * Features:
 *  - Supabase Realtime WebSocket for instant mobile -> desktop reactivity
 *  - Checkpoint-based Delta Sync (gt('updated_at', last_sync)) for minimal API usage
 *  - Debounced Batch Push for fast desktop -> cloud sync
 *  - True Latest-Wins conflict resolution (Zero Data Loss)
 *  - Deleted Tombstone shields to prevent deleted record resurrection
 *  - Sequential Parent-Child syncing for foreign key integrity
 */

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { createClient } = require('@supabase/supabase-js');

const PARENT_TABLES = ['factories', 'owners', 'staff_accounts', 'workers'];
const CHILD_TABLES = [
  'daily_collections',
  'advances',
  'expenses',
  'factory_collections',
  'factory_payments',
  'monthly_payments',
  'worker_attendance',
  'worker_payouts',
];

// Note: 'sessions' is static catalog data in the unified annual season architecture (Season 2026).
// It contains no dynamic user modifications and is refreshed only on initial login, not during delta syncs.

const FK_MAP = {
  owner_id: 'owners',
  staff_id: 'staff_accounts',
  factory_id: 'factories',
  worker_id: 'workers',
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const TABLE_SCHEMAS = {
  factories: ['id', 'app_user_id', 'name', 'address', 'phone', 'is_active', 'sync_id', 'created_at', 'updated_at'],
  owners: ['id', 'app_user_id', 'name', 'code', 'phone', 'address', 'village', 'bank_name', 'account_holder_name', 'bank_acc', 'bank_ifsc', 'upi_id', 'notes', 'agreement_date', 'portal_pin', 'is_active', 'sync_id', 'created_at', 'updated_at'],
  daily_collections: ['id', 'app_user_id', 'owner_id', 'date', 'gross_weight_kg', 'bag_weight_kg', 'net_weight_kg', 'rate_per_kg', 'amount', 'notes', 'meta', 'collector_name', 'staff_id', 'is_cash_paid', 'rate_locked', 'sync_id', 'created_at', 'updated_at'],
  factory_collections: ['id', 'app_user_id', 'factory_name', 'factory_id', 'date', 'gross_weight_kg', 'bag_weight_kg', 'net_weight_kg', 'rate_per_kg', 'amount', 'notes', 'sync_id', 'created_at', 'updated_at'],
  expenses: ['id', 'app_user_id', 'date', 'category', 'amount', 'notes', 'sync_id', 'created_at', 'updated_at'],
  advances: ['id', 'app_user_id', 'owner_id', 'date', 'amount', 'payment_mode', 'notes', 'sync_id', 'created_at', 'updated_at'],
  monthly_payments: ['id', 'app_user_id', 'owner_id', 'month', 'year', 'total_gross_kg', 'total_net_kg', 'total_amount', 'advance_deducted', 'net_paid', 'payment_mode', 'notes', 'is_paid', 'payment_date', 'sync_id', 'created_at', 'updated_at'],
  factory_payments: ['id', 'app_user_id', 'factory_name', 'factory_id', 'month', 'year', 'total_weight_kg', 'total_amount', 'amount_received', 'payment_mode', 'payment_date', 'reference_no', 'notes', 'sync_id', 'created_at', 'updated_at'],
  staff_accounts: ['id', 'owner_id', 'username', 'full_name', 'mobile_number', 'is_active', 'allow_collector', 'allow_collector_mobile', 'auth_id', 'password', 'display_mpin', 'sync_id', 'created_at', 'updated_at'],
  workers: ['id', 'app_user_id', 'name', 'phone', 'emergency_phone', 'worker_type', 'rate', 'designation', 'status', 'joined_date', 'address', 'id_proof_number', 'bank_name', 'bank_acc', 'bank_ifsc', 'upi_id', 'notes', 'sync_id', 'created_at', 'updated_at'],
  worker_attendance: ['id', 'app_user_id', 'worker_id', 'date', 'status', 'wage_earned', 'overtime_hours', 'is_paid', 'notes', 'sync_id', 'created_at', 'updated_at'],
  worker_payouts: ['id', 'app_user_id', 'worker_id', 'payout_type', 'amount', 'period_start', 'period_end', 'payment_date', 'payment_mode', 'notes', 'sync_id', 'created_at', 'updated_at'],
};

class SyncEngine extends EventEmitter {
  constructor(localDb, supabaseUrl, supabaseAnonKey) {
    super();
    this.localDb = localDb;
    this.supabaseUrl = supabaseUrl;
    this.supabaseKey = supabaseAnonKey;
    this.client = null;
    this.realtimeChannel = null;
    this.isSyncing = false;
    this._debounceTimer = null;
    this._pendingSyncTables = new Set();
    this._syncAllPending = false;
    this._heartbeatTimer = null;
    this._unsupportedColumns = new Set();
    this._failureTracker = this._loadFailureTracker();
    this._isPaused = false;
    this._resumeActiveRetries();

    if (supabaseUrl && supabaseAnonKey) {
      this.initClient(supabaseUrl, supabaseAnonKey);
    }
  }

  initClient(url, key) {
    this.supabaseUrl = url;
    this.supabaseKey = key;
    try {
      this.client = createClient(url, key, {
        auth: { persistSession: false },
        realtime: {
          params: {
            eventsPerSecond: 20,
          },
        },
      });
      console.log('[SyncEngine] Supabase client initialized.');
    } catch (e) {
      console.error('[SyncEngine] Failed to initialize Supabase client:', e);
      this.client = null;
    }
  }

  async testConnection() {
    if (!this.client) return { success: false, message: 'Supabase client not initialized' };
    try {
      const { data, error } = await this.client.from('app_users').select('id').limit(1);
      if (error) throw error;
      return { success: true, message: 'Cloud connection verified' };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  async ensureAuthenticated() {
    if (!this.client) return false;
    try {
      const { data: sessionData } = await this.client.auth.getSession();
      if (sessionData?.session) {
        return true;
      }

      // Try saved token first
      const accessToken = this.localDb.getSetting('sb_access_token', '');
      const refreshToken = this.localDb.getSetting('sb_refresh_token', '');
      if (accessToken && refreshToken) {
        const { data: tokenData, error: tokenErr } = await this.client.auth.setSession({
          access_token: accessToken,
          refresh_token: refreshToken,
        });
        if (!tokenErr && tokenData?.session) {
          return true;
        }
      }

      // Fallback: re-authenticate using saved credentials
      const savedPhone =
        this.localDb.getSetting('last_login_username', '') ||
        this.localDb.getSetting('agent_phone', '');
      const savedPwd = this.localDb.getSetting('app_password', '');
      if (savedPhone && savedPwd) {
        const cleanPhone = String(savedPhone).replace(/\D/g, '');
        const email = this._phoneToEmail(cleanPhone);
        const { data: authData, error: authErr } = await this.client.auth.signInWithPassword({
          email,
          password: String(savedPwd),
        });
        if (!authErr && authData?.session) {
          this.localDb.setSetting('sb_access_token', authData.session.access_token);
          this.localDb.setSetting('sb_refresh_token', authData.session.refresh_token);
          console.log('[SyncEngine] Re-authenticated cloud session successfully.');
          return true;
        }
      }

      return false;
    } catch (_) {
      return false;
    }
  }

  _phoneToEmail(phone) {
    const clean = String(phone).replace(/\D/g, '');
    return `${clean}@llpro.com`;
  }

  // ==========================================================================
  // Authentication & Licensing
  // ==========================================================================
  async checkUserExists(phone) {
    if (!this.client) return { exists: false, error: 'Cloud service unconfigured' };
    try {
      const clean = String(phone).replace(/\D/g, '');
      const { data, error } = await this.client
        .from('app_users')
        .select('id, full_name, mobile_number')
        .eq('mobile_number', clean)
        .maybeSingle();

      if (error) return { exists: false, error: error.message };
      return { exists: Boolean(data), user: data };
    } catch (e) {
      return { exists: false, error: e.message };
    }
  }

  async signIn(phone, password) {
    const cleanPhone = String(phone).replace(/\D/g, '');
    const email = this._phoneToEmail(cleanPhone);

    if (this.client) {
      try {
        const { data: authData, error: authErr } = await this.client.auth.signInWithPassword({
          email,
          password: String(password),
        });

        if (authErr) {
          return this._offlineVerify(cleanPhone, password, authErr.message);
        }

        const authUser = authData?.user;
        if (!authUser) {
          return { success: false, message: 'Authentication failed' };
        }

        let { data: profile } = await this.client
          .from('app_users')
          .select('*')
          .eq('auth_id', authUser.id)
          .maybeSingle();

        if (!profile) {
          const { data: p2 } = await this.client
            .from('app_users')
            .select('*')
            .eq('mobile_number', cleanPhone)
            .maybeSingle();
          profile = p2;
        }

        if (!profile) {
          return { success: false, message: 'User profile not found. Please contact support.' };
        }

        if (profile.is_active === false) {
          return { success: false, message: 'Account deactivated. Contact Support.' };
        }

        if (profile.allow_desktop === false) {
          return { success: false, message: 'Desktop access not permitted for this account.' };
        }

        // Mount private SQLite database for this user
        this.localDb.switchUser(profile.id);

        // Save local session in SQLite (with salted hash, never plaintext)
        this.localDb.setSetting('current_app_user_id', profile.id);
        this.localDb.setSetting('last_login_username', cleanPhone);
        this.localDb.setSetting('agent_name', profile.full_name || 'Agent');
        this.localDb.setSetting('agent_phone', cleanPhone);
        const salt = this.localDb.getSetting('app_salt', '') || crypto.randomUUID();
        const pwdHash = crypto.createHash('sha256').update(password + salt).digest('hex');
        this.localDb.setSetting('app_salt', salt);
        this.localDb.setSetting('app_password_hash', pwdHash);
        this.localDb.setSetting('app_password', ''); // Wipe legacy plaintext password

        if (authData?.session) {
          this.localDb.setSetting('sb_access_token', authData.session.access_token);
          this.localDb.setSetting('sb_refresh_token', authData.session.refresh_token);
        }

        // Check activation
        const actRes = await this.checkUserActivation(profile.id);

        // Start real-time subscription and background sync
        this.initRealtimeSubscription(profile.id);
        this.startBackgroundSync(300000);

        // Run fresh full sync for this user to align records
        setTimeout(() => this.runFullSync(true), 500);

        return {
          success: true,
          status: 'success',
          mode: 'cloud',
          user: profile,
          activation: actRes,
        };
      } catch (err) {
        return this._offlineVerify(cleanPhone, password, err?.message);
      }
    }

    return this._offlineVerify(cleanPhone, password, 'Cloud offline');
  }

  async autoRestoreSession() {
    if (!this.client) return false;
    try {
      const accessToken = this.localDb.getSetting('sb_access_token', '');
      const refreshToken = this.localDb.getSetting('sb_refresh_token', '');

      if (accessToken && refreshToken) {
        const { data, error } = await this.client.auth.setSession({
          access_token: accessToken,
          refresh_token: refreshToken,
        });

        if (!error && data?.user) {
          let uid = this.localDb.getSetting('current_app_user_id', '');
          if (!uid) {
            const { data: profile } = await this.client
              .from('app_users')
              .select('id')
              .eq('auth_id', data.user.id)
              .maybeSingle();
            if (profile?.id) {
              uid = profile.id;
              this.localDb.setSetting('current_app_user_id', uid);
            }
          }
          if (uid) {
            this.localDb.switchUser(uid);
            this.initRealtimeSubscription(uid);
            this.startBackgroundSync(300000);
            return true;
          }
        }
      }

      // Fallback: restore local session if previously authenticated
      const savedPhone =
        this.localDb.getSetting('last_login_username', '') ||
        this.localDb.getSetting('agent_phone', '');
      const uid = this.localDb.getSetting('current_app_user_id', '');

      if (savedPhone && uid) {
        console.log('[SyncEngine] Restoring local session for:', savedPhone);
        this.localDb.switchUser(uid);
        this.startBackgroundSync(300000);
        return true;
      }

      return false;
    } catch (e) {
      console.warn('[SyncEngine] autoRestoreSession error:', e.message);
      return false;
    }
  }

  _offlineVerify(phone, password, cloudError) {
    const savedPhone = this.localDb.getSetting('last_login_username', '');
    const savedSalt = this.localDb.getSetting('app_salt', '');
    const savedHash = this.localDb.getSetting('app_password_hash', '');
    const legacyPwd = this.localDb.getSetting('app_password', '');

    let isValid = false;
    if (savedSalt && savedHash) {
      const computed = crypto.createHash('sha256').update(password + savedSalt).digest('hex');
      isValid = (computed === savedHash);
    } else if (legacyPwd) {
      isValid = (legacyPwd === password);
      // Auto-migrate legacy plaintext password to salted hash
      if (isValid) {
        const newSalt = crypto.randomUUID();
        const newHash = crypto.createHash('sha256').update(password + newSalt).digest('hex');
        this.localDb.setSetting('app_salt', newSalt);
        this.localDb.setSetting('app_password_hash', newHash);
        this.localDb.setSetting('app_password', '');
      }
    }

    if (savedPhone && savedPhone === phone && isValid) {
      const name = this.localDb.getSetting('agent_name', 'Agent');
      const uid = this.localDb.getSetting('current_app_user_id', 'local_user');
      return {
        success: true,
        status: 'success',
        mode: 'offline',
        message: 'Logged in using local credentials cache',
        user: { id: uid, full_name: name, mobile_number: phone },
      };
    }

    return { success: false, message: cloudError || 'Invalid phone number or 6-digit MPIN' };
  }

  async signUp(bizName, phone, password) {
    if (!this.client) return { success: false, message: 'Cloud service unconfigured' };
    try {
      const cleanPhone = String(phone).replace(/\D/g, '');
      const email = this._phoneToEmail(cleanPhone);

      const { data: existing } = await this.client
        .from('app_users')
        .select('id')
        .eq('mobile_number', cleanPhone)
        .maybeSingle();

      if (existing) {
        return { success: false, message: 'This phone number is already registered. Please login.' };
      }

      const { data: authData, error: authErr } = await this.client.auth.signUp({
        email,
        password: String(password),
      });

      if (authErr) {
        return { success: false, message: authErr.message };
      }

      const authId = authData?.user?.id;
      if (!authId) {
        return { success: false, message: 'Failed to create auth credentials' };
      }

      const { data: newUser, error: profileErr } = await this.client
        .from('app_users')
        .insert({
          auth_id: authId,
          mobile_number: cleanPhone,
          full_name: bizName,
          is_active: true,
          allow_desktop: true,
        })
        .select()
        .single();

      if (profileErr) {
        return { success: false, message: 'Profile creation failed: ' + profileErr.message };
      }

      this.localDb.setSetting('agent_name', bizName);
      this.localDb.setSetting('agent_phone', cleanPhone);
      this.localDb.setSetting('app_password', password);

      return { success: true, status: 'success', message: 'Registration successful! You can now log in.', user: newUser };
    } catch (err) {
      return { success: false, message: err?.message || 'Registration failed' };
    }
  }

  async checkUserActivation(userId) {
    if (!this.client || !userId) {
      const isAct = this.localDb.getSetting('is_activated', '0') === '1';
      return { isActivated: isAct };
    }

    try {
      const { data: keys, error } = await this.client
        .from('activation_keys')
        .select('*')
        .eq('used_by', userId);

      if (error || !keys || keys.length === 0) {
        this.localDb.setSetting('is_activated', '0');
        return { isActivated: false, message: 'No active license found' };
      }

      const activeKey = keys[0];
      const now = new Date();
      let isValid = true;

      if (activeKey.expiry_date) {
        isValid = new Date(activeKey.expiry_date) >= now;
      }

      if (!isValid) {
        this.localDb.setSetting('is_activated', '0');
        return { isActivated: false, expired: true, message: 'Activation key has expired' };
      }

      this.localDb.setSetting('is_activated', '1');
      this.localDb.setSetting('active_license', activeKey.key || '');
      this.localDb.setSetting('expiry_date', activeKey.expiry_date || '');

      return { isActivated: true, key: activeKey.key, expiryDate: activeKey.expiry_date };
    } catch {
      const isAct = this.localDb.getSetting('is_activated', '0') === '1';
      return { isActivated: isAct };
    }
  }

  async verifyActivationKey(key, userId) {
    if (!this.client) return { success: false, message: 'Cloud service not configured' };
    try {
      const cleanKey = String(key).trim().toUpperCase();
      const { data: records, error } = await this.client
        .from('activation_keys')
        .select('*')
        .eq('key', cleanKey)
        .limit(1);

      if (error || !records || records.length === 0) {
        return { success: false, message: 'Invalid or unrecognized activation key' };
      }

      const license = records[0];
      if (license.used_by && license.used_by !== userId) {
        return { success: false, message: 'This key has already been registered to another account' };
      }

      if (license.expiry_date && new Date(license.expiry_date) < new Date()) {
        return { success: false, message: 'This activation key has expired' };
      }

      const now = new Date();
      const oneYear = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
      const updatePayload = {
        used_by: userId,
        activation_date: license.activation_date || now.toISOString(),
        expiry_date: license.expiry_date || oneYear.toISOString(),
      };

      await this.client.from('activation_keys').update(updatePayload).eq('key', cleanKey);

      this.localDb.setSetting('is_activated', '1');
      this.localDb.setSetting('active_license', cleanKey);
      this.localDb.setSetting('expiry_date', updatePayload.expiry_date);

      return { success: true, message: 'Product successfully activated!' };
    } catch (err) {
      return { success: false, message: err?.message || 'Verification error' };
    }
  }

  // ==========================================================================
  // Real-Time WebSocket Channel (Instant Downstream Reactivity from Mobile)
  // ==========================================================================
  initRealtimeSubscription(appUserId) {
    if (!this.client || !appUserId) return;
    if (this.realtimeChannel) {
      this.stopRealtimeSubscription();
    }

    try {
      const channelName = `llp_realtime_${appUserId}`;
      console.log(`[SyncEngine] Subscribing to Supabase Realtime channel: ${channelName}`);

      const channel = this.client.channel(channelName);
      const onEvent = async (payload) => {
        await this._handleRealtimeEvent(payload, appUserId);
      };

      const tenantTables = [
        'daily_collections',
        'advances',
        'expenses',
        'factory_collections',
        'factory_payments',
        'monthly_payments',
        'owners',
        'factories',
        'workers',
        'worker_attendance',
        'worker_payouts'
      ];

      for (const t of tenantTables) {
        channel.on(
          'postgres_changes',
          { event: '*', schema: 'public', table: t, filter: `app_user_id=eq.${appUserId}` },
          onEvent
        );
      }

      channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'staff_accounts', filter: `owner_id=eq.${appUserId}` },
        onEvent
      );

      channel.on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'app_users', filter: `id=eq.${appUserId}` },
        onEvent
      );

      this.realtimeChannel = channel.subscribe((status, err) => {
        console.log(`[SyncEngine] Realtime channel status: ${status}`);
        if (err) {
          console.error('[SyncEngine] Realtime subscription error:', err);
        }
      });
    } catch (err) {
      console.error('[SyncEngine] Failed to setup realtime subscription:', err);
    }
  }

  stopRealtimeSubscription() {
    if (this.realtimeChannel && this.client) {
      try {
        this.client.removeChannel(this.realtimeChannel);
      } catch (_) {}
      this.realtimeChannel = null;
    }
  }

  async _handleRealtimeEvent(payload, appUserId) {
    try {
      const { table, eventType, new: newRec, old: oldRec } = payload;
      const allSupported = [...PARENT_TABLES, ...CHILD_TABLES];
      if (!allSupported.includes(table)) return;

      console.log(`[SyncEngine Realtime] Event ${eventType} on ${table}`);

      if (eventType === 'DELETE') {
        const delId = oldRec?.id || oldRec?.sync_id;
        if (delId) {
          this.localDb.run(
            `DELETE FROM ${table} WHERE cloud_id = ? OR id = ? OR sync_id = ?`,
            [delId, delId, delId]
          );
          this.localDb.recordTombstone(table, delId);
          this.emit('data-changed', { table, action: 'DELETE', id: delId });
        }
        return;
      }

      // INSERT or UPDATE
      if (!newRec) return;

      // Ownership filter
      const ownerCol = table === 'staff_accounts' ? 'owner_id' : 'app_user_id';
      if (newRec[ownerCol] && newRec[ownerCol] !== appUserId) {
        return; // Belongs to a different agent/tenant
      }

      const cache = this._warmTranslationCache();
      const cleanRow = this._translateFksForPull(table, newRec, cache);
      const updated = this.localDb.upsertFromCloud(table, cleanRow);

      if (updated) {
        // Advance sync checkpoint timestamp
        const ts = newRec.updated_at || newRec.created_at;
        if (ts) {
          const lastSync = this.localDb.getSetting(`last_sync_${table}`, '1970-01-01T00:00:00.000Z');
          if (new Date(ts).getTime() > new Date(lastSync).getTime()) {
            this.localDb.setSetting(`last_sync_${table}`, ts);
          }
        }
        console.log(`[SyncEngine Realtime] Applied ${eventType} on ${table} locally.`);
        this.emit('data-changed', { table, action: eventType, row: cleanRow });
      }
    } catch (err) {
      console.error('[SyncEngine Realtime] Error handling event:', err);
    }
  }

  // ==========================================================================
  // Foreign Key Translation Cache (O(1) in-memory resolution)
  // ==========================================================================
  _warmTranslationCache() {
    const cache = {};
    const tables = ['owners', 'staff_accounts', 'factories'];
    for (const t of tables) {
      const rows = this.localDb.query(
        `SELECT id, cloud_id FROM ${t} WHERE cloud_id IS NOT NULL AND cloud_id != ''`
      );
      cache[t] = {};
      cache[`${t}_rev`] = {};
      for (const r of rows) {
        if (r.id && r.cloud_id) {
          cache[t][r.id] = r.cloud_id;
          cache[`${t}_rev`][r.cloud_id] = r.id;
        }
      }
    }
    return cache;
  }

  _translateFksForPush(tableName, rowData, cache) {
    const translated = { ...rowData };
    if (tableName === 'staff_accounts') {
      if (translated.app_user_id) {
        translated.owner_id = translated.app_user_id;
        delete translated.app_user_id;
      }
      if (!translated.password) {
        if (translated.mpin_hash && String(translated.mpin_hash).length === 64) {
          translated.password = translated.mpin_hash;
        } else if (translated.display_mpin) {
          translated.password = crypto.createHash('sha256').update(String(translated.display_mpin).trim()).digest('hex');
        } else if (translated.mpin_hash) {
          translated.password = crypto.createHash('sha256').update(String(translated.mpin_hash).trim()).digest('hex');
        }
      }
      if (translated.is_active !== undefined) {
        translated.is_active = translated.is_active != 0;
      }
      if (translated.allow_collector !== undefined) {
        translated.allow_collector = translated.allow_collector != 0;
      }
    }

    for (const [col, refTable] of Object.entries(FK_MAP)) {
      if (translated[col]) {
        const localVal = translated[col];
        if (cache && cache[refTable] && cache[refTable][localVal]) {
          translated[col] = cache[refTable][localVal];
        } else {
          const refRow = this.localDb.getOne(
            `SELECT cloud_id FROM ${refTable} WHERE id = ?`,
            [localVal]
          );
          if (refRow && refRow.cloud_id) {
            translated[col] = refRow.cloud_id;
          }
        }
      }
    }
    return translated;
  }

  _translateFksForPull(tableName, rowData, cache) {
    const translated = { ...rowData };
    if (tableName === 'staff_accounts') {
      if (translated.owner_id) {
        translated.app_user_id = translated.owner_id;
      }
      if (translated.password && !translated.mpin_hash) {
        translated.mpin_hash = translated.password;
      }
    }
    if (tableName === 'daily_collections') {
      if (translated.is_cash_paid !== undefined) translated.is_cash_paid = Number(translated.is_cash_paid) ? 1 : 0;
      if (translated.rate_locked !== undefined) translated.rate_locked = Number(translated.rate_locked) ? 1 : 0;
      if (translated.meta) {
        try {
          const m = typeof translated.meta === 'string' ? JSON.parse(translated.meta) : translated.meta;
          if (m && typeof m === 'object') {
            if (m.is_cash_paid !== undefined && !translated.is_cash_paid) translated.is_cash_paid = m.is_cash_paid ? 1 : 0;
            if (m.rate_locked !== undefined && !translated.rate_locked) translated.rate_locked = m.rate_locked ? 1 : 0;
          }
        } catch (_) {}
      }
    }
    if (tableName === 'factory_payments') {
      if (translated.amount === undefined && translated.amount_received !== undefined) {
        translated.amount = translated.amount_received;
      }
    }
    if (tableName === 'factory_collections') {
      if (translated.deduction_pct === undefined && translated.bag_weight_kg !== undefined) {
        translated.deduction_pct = translated.bag_weight_kg;
      }
      if (translated.notes) {
        const matchChallan = translated.notes.match(/Challan:\s*([^|\]]+)/i);
        if (matchChallan && !translated.challan_no) {
          translated.challan_no = matchChallan[1].trim();
        }
        const matchBy = translated.notes.match(/By:\s*([^|\]]+)/i);
        if (matchBy && !translated.delivered_by) {
          translated.delivered_by = matchBy[1].trim();
        }
      }
    }

    for (const [col, refTable] of Object.entries(FK_MAP)) {
      if (translated[col]) {
        const cloudVal = translated[col];
        if (cache && cache[`${refTable}_rev`] && cache[`${refTable}_rev`][cloudVal]) {
          translated[col] = cache[`${refTable}_rev`][cloudVal];
        } else {
          const refRow = this.localDb.getOne(
            `SELECT id FROM ${refTable} WHERE cloud_id = ? OR id = ?`,
            [cloudVal, cloudVal]
          );
          if (refRow && refRow.id) {
            translated[col] = refRow.id;
          }
        }
      }
    }
    return translated;
  }

  // ==========================================================================
  // Delta Sync & Batch Push Core Engines
  // ==========================================================================
  async _syncTableDelta(tableName, appUserId, cache, force = false) {
    if (!this.client) return 0;
    try {
      const localCountRes = this.localDb.getOne(`SELECT count(*) as c FROM ${tableName}`);
      const isLocalEmpty = !localCountRes || Number(localCountRes.c) === 0;

      const lastSync = (force || isLocalEmpty)
        ? '1970-01-01T00:00:00.000Z'
        : this.localDb.getSetting(`last_sync_${tableName}`, '1970-01-01T00:00:00.000Z');

      const ownerCol = tableName === 'staff_accounts' ? 'owner_id' : 'app_user_id';
      const orderCol = 'updated_at';
      const PAGE_SIZE = 500;
      let page = 0;
      let hasMore = true;
      let pullCount = 0;
      let maxTs = lastSync;

      while (hasMore) {
        let query = this.client
          .from(tableName)
          .select('*')
          .eq(ownerCol, appUserId)
          .gt('updated_at', lastSync);

        let { data: cloudRecords, error } = await query
          .order(orderCol, { ascending: true })
          .range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);

        if (error) {
          // Fallback to created_at if updated_at is missing on the remote table
          const fbRes = await this.client
            .from(tableName)
            .select('*')
            .eq(ownerCol, appUserId)
            .gt('created_at', lastSync)
            .order('created_at', { ascending: true })
            .range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1);

          if (!fbRes.error && fbRes.data) {
            cloudRecords = fbRes.data;
          } else {
            console.warn(`[SyncEngine] Delta fetch for ${tableName} failed:`, error.message);
            break;
          }
        }

        if (!cloudRecords || cloudRecords.length === 0) break;

        for (const remote of cloudRecords) {
          const syncId = remote.sync_id || `supa_${remote.id}`;

          // Ghost shield check: Never resurrect deleted records
          if (
            this.localDb.getOne('SELECT sync_id FROM deleted_tombstones WHERE sync_id = ?', [syncId])
          ) {
            continue;
          }

          const cleanRow = this._translateFksForPull(tableName, remote, cache);
          const changed = this.localDb.upsertFromCloud(tableName, cleanRow);
          if (changed) pullCount++;

          const recTs = remote.updated_at || remote.created_at;
          if (recTs && new Date(recTs).getTime() > new Date(maxTs).getTime()) {
            maxTs = recTs;
          }
        }

        if (cloudRecords.length < PAGE_SIZE) {
          hasMore = false;
        } else {
          page++;
        }
      }

      // Advance sync checkpoint if records were retrieved
      if (maxTs !== lastSync) {
        this.localDb.setSetting(`last_sync_${tableName}`, maxTs);
      }

      return pullCount;
    } catch (err) {
      console.error(`[SyncEngine] _syncTableDelta error for ${tableName}:`, err);
      return 0;
    }
  }

  _sanitizeForCloudPush(tableName, rowData) {
    const allowed = TABLE_SCHEMAS[tableName];
    const clean = {};
    if (allowed && Array.isArray(allowed)) {
      for (const col of allowed) {
        if (this._unsupportedColumns && this._unsupportedColumns.has(`${tableName}:${col}`)) {
          continue;
        }
        if (rowData[col] !== undefined) {
          clean[col] = rowData[col];
        }
      }
    } else {
      Object.assign(clean, rowData);
    }
    // Hard-strip internal SQLite tracking columns
    delete clean.cloud_id;
    delete clean.sync_status;
    delete clean.is_dirty;
    delete clean.local_id;
    if (tableName === 'staff_accounts') {
      delete clean.phone;
      if (clean.is_active !== undefined) clean.is_active = clean.is_active != 0;
      if (clean.allow_collector !== undefined) clean.allow_collector = clean.allow_collector != 0;
      if (!clean.password) {
        if (rowData.password) {
          clean.password = rowData.password;
        } else if (rowData.mpin_hash && String(rowData.mpin_hash).length === 64) {
          clean.password = rowData.mpin_hash;
        } else if (rowData.display_mpin) {
          clean.password = crypto.createHash('sha256').update(String(rowData.display_mpin).trim()).digest('hex');
        } else if (rowData.mpin_hash) {
          clean.password = crypto.createHash('sha256').update(String(rowData.mpin_hash).trim()).digest('hex');
        }
        if (!clean.password) {
          clean.password = crypto.createHash('sha256').update(String(rowData.mobile_number || '123456')).digest('hex');
        }
      }
    }
    if (tableName === 'daily_collections') {
      let metaObj = {};
      if (clean.meta) {
        try {
          metaObj = typeof clean.meta === 'string' ? JSON.parse(clean.meta) : { ...clean.meta };
        } catch (_) {
          metaObj = {};
        }
      }
      if (rowData.is_cash_paid !== undefined) {
        const val = rowData.is_cash_paid ? 1 : 0;
        metaObj.is_cash_paid = val;
        clean.is_cash_paid = val;
      }
      if (rowData.rate_locked !== undefined) {
        const val = rowData.rate_locked ? 1 : 0;
        metaObj.rate_locked = val;
        clean.rate_locked = val;
      }
      clean.meta = Object.keys(metaObj).length > 0 ? metaObj : null;
    }
    if (tableName === 'factory_payments') {
      if (clean.amount_received === undefined && rowData.amount !== undefined) {
        clean.amount_received = rowData.amount;
      }
      if (clean.total_amount === undefined && rowData.amount !== undefined) {
        clean.total_amount = rowData.amount;
      }
    }
    if (tableName === 'factory_collections') {
      if (clean.bag_weight_kg === undefined && rowData.deduction_pct !== undefined) {
        clean.bag_weight_kg = rowData.deduction_pct;
      }
      if (!clean.factory_name) {
        if (rowData.factory_name) {
          clean.factory_name = rowData.factory_name;
        } else if (rowData.factory_id) {
          const fact = this.localDb.getOne('SELECT name FROM factories WHERE id = ? OR cloud_id = ?', [rowData.factory_id, rowData.factory_id]);
          if (fact && fact.name) {
            clean.factory_name = fact.name;
          }
        }
      }
      const extras = [];
      if (rowData.challan_no && (!clean.notes || !clean.notes.includes(rowData.challan_no))) {
        extras.push(`Challan: ${rowData.challan_no}`);
      }
      if (rowData.delivered_by && (!clean.notes || !clean.notes.includes(rowData.delivered_by))) {
        extras.push(`By: ${rowData.delivered_by}`);
      }
      if (extras.length > 0) {
        const metaPrefix = `[${extras.join(' | ')}]`;
        clean.notes = clean.notes ? `${metaPrefix} ${clean.notes}` : metaPrefix;
      }
    }
    return clean;
  }

  _loadFailureTracker() {
    try {
      if (!this.localDb || typeof this.localDb.getSetting !== 'function') return new Map();
      const raw = this.localDb.getSetting('sync_failure_tracker', '');
      if (!raw) return new Map();
      const parsed = JSON.parse(raw);
      const allSupported = [...PARENT_TABLES, ...CHILD_TABLES];
      let map = new Map();
      if (Array.isArray(parsed)) {
        map = new Map(parsed);
      } else if (parsed && typeof parsed === 'object') {
        map = new Map(Object.entries(parsed));
      }
      // Purge any tracker keys that do not correspond to local SQLite tables (e.g. app_users)
      for (const key of map.keys()) {
        const tbl = key.split(':')[0];
        if (!allSupported.includes(tbl)) {
          map.delete(key);
        }
      }
      return map;
    } catch (e) {
      console.warn('[SyncEngine] Failed to load failure tracker from DB:', e?.message);
      return new Map();
    }
  }

  _persistFailureTracker() {
    try {
      if (!this.localDb || typeof this.localDb.setSetting !== 'function') return;
      if (!this._failureTracker || this._failureTracker.size === 0) {
        this.localDb.setSetting('sync_failure_tracker', '');
        return;
      }
      const serialized = JSON.stringify(Array.from(this._failureTracker.entries()));
      this.localDb.setSetting('sync_failure_tracker', serialized);
    } catch (e) {
      console.warn('[SyncEngine] Failed to persist failure tracker to DB:', e?.message);
    }
  }

  _deleteFailure(tableName, id) {
    if (!this._failureTracker) return;
    const key = `${tableName}:${id}`;
    if (this._failureTracker.has(key)) {
      this._failureTracker.delete(key);
      this._persistFailureTracker();
    }
  }

  _resumeActiveRetries() {
    if (!this._failureTracker || this._failureTracker.size === 0) return;
    const now = Date.now();
    const allSupported = [...PARENT_TABLES, ...CHILD_TABLES];
    for (const [key, item] of this._failureTracker.entries()) {
      const parts = key.split(':');
      const tableName = parts[0];
      if (!tableName || !allSupported.includes(tableName)) {
        this._failureTracker.delete(key);
        continue;
      }
      const delay = Math.max(0, (item.nextRetry || 0) - now);
      setTimeout(() => {
        const current = this._failureTracker?.get(key);
        if (current && Date.now() >= (current.nextRetry || 0)) {
          this.smartSync(tableName);
        }
      }, delay + 50);
    }
  }

  _recordFailure(tableName, lid, errorMessage) {
    if (!this._failureTracker) this._failureTracker = new Map();
    const key = `${tableName}:${lid}`;
    const current = this._failureTracker.get(key) || { attempts: 0 };
    current.attempts += 1;
    current.lastError = errorMessage;

    if (current.attempts <= 5) {
      const delayMs = Math.pow(2, current.attempts) * 2000 + Math.floor(Math.random() * 1000);
      current.nextRetry = Date.now() + delayMs;
      this._failureTracker.set(key, current);
      this._persistFailureTracker();
      console.warn(`[SyncEngine] Backing off record ${lid} in ${tableName} (attempt ${current.attempts}/5, retry in ${Math.round(delayMs / 1000)}s): ${errorMessage}`);

      // Active Backoff Scheduling: automatically trigger smartSync when the backoff delay expires
      setTimeout(() => {
        const item = this._failureTracker?.get(key);
        if (item && Date.now() >= item.nextRetry) {
          this.smartSync(tableName);
        }
      }, delayMs + 50);
    } else {
      // Move to Dead-Letter Queue state (sync_status = -1) so it stops blocking periodic syncs
      try {
        this.localDb.run(`UPDATE ${tableName} SET sync_status = -1 WHERE id = ?`, [lid]);
      } catch (_) {}
      this._failureTracker.delete(key);
      this._persistFailureTracker();
      console.error(`[SyncEngine] Moving record ${lid} in ${tableName} to Dead-Letter Queue (sync_status = -1, failed 5 retries):`, errorMessage);
      this.emit('action-needed', {
        type: 'sync_dlq',
        tableName,
        recordId: lid,
        error: errorMessage
      });
    }
  }

  async _pushDirtyRecords(tableName, appUserId, cache) {
    if (!this.client) return 0;
    try {
      const rawDirtyRecords = this.localDb.getDirtyRecords(tableName, 500);
      if (!rawDirtyRecords || rawDirtyRecords.length === 0) return 0;

      const now = Date.now();
      const dirtyRecords = rawDirtyRecords.filter((row) => {
        const tracker = this._failureTracker?.get(`${tableName}:${row.id}`);
        return !tracker || !tracker.nextRetry || tracker.nextRetry <= now;
      });
      if (dirtyRecords.length === 0) return 0;

      let pushedCount = 0;
      const CHUNK_SIZE = 50;

      for (let i = 0; i < dirtyRecords.length; i += CHUNK_SIZE) {
        const chunk = dirtyRecords.slice(i, i + CHUNK_SIZE);
        const batchPayload = [];
        const processedIds = [];

        for (const row of chunk) {
          const data = { ...row };
          const localId = data.id;
          const cloudId = data.cloud_id;

          // Remote primary key must be a valid UUID for PostgreSQL
          if (cloudId && UUID_REGEX.test(cloudId)) {
            data.id = cloudId;
          } else if (localId && UUID_REGEX.test(localId)) {
            data.id = localId;
          } else {
            const newUuid = crypto.randomUUID();
            data.id = newUuid;
            try {
              this.localDb.run(`UPDATE ${tableName} SET cloud_id = ? WHERE id = ?`, [newUuid, localId]);
            } catch (_) {}
          }

          data.sync_id = data.sync_id || localId;

          const pushData = this._translateFksForPush(tableName, data, cache);

          if (tableName === 'staff_accounts') {
            if (!pushData.owner_id) pushData.owner_id = appUserId;
          } else {
            pushData.app_user_id = pushData.app_user_id || appUserId;
          }

          const sanitized = this._sanitizeForCloudPush(tableName, pushData);
          batchPayload.push(sanitized);
          processedIds.push(localId);
        }

        if (tableName === 'monthly_payments') {
          for (let idx = 0; idx < chunk.length; idx++) {
            const row = chunk[idx];
            const localId = processedIds[idx];
            const pushData = batchPayload[idx];

            // Canonical deterministic sync_id across mobile and desktop
            pushData.sync_id = `settle_${appUserId}_${pushData.owner_id}_${pushData.year}_${String(pushData.month).padStart(2, '0')}`;

            let pushed = false;
            let lastRpcError = null;
            const allowAmendment = Boolean(row.is_amended || pushData.allow_amendment);
            const expectedUpdatedAt = row.last_cloud_updated_at || null;
            const expectedVersion = row.cloud_version || null;
            const operationId = pushData.operation_id || row.operation_id || ('op_dsk_m_' + row.id + '_' + Date.now());
            const amendmentReason = String(pushData.amendment_reason || row.amendment_reason || (allowAmendment ? (row.notes || 'Desktop settlement amendment') : ''));

            // 1. Try atomic database RPC with amendment protection & idempotency
            try {
              const { data: rpcRes, error: rpcErr } = await this.client.rpc('record_monthly_settlement', {
                p_owner_id: pushData.owner_id,
                p_month: parseInt(pushData.month, 10),
                p_year: parseInt(pushData.year, 10),
                p_total_gross_kg: Number(pushData.total_gross_kg || pushData.gross_weight || 0),
                p_total_net_kg: Number(pushData.total_net_kg || pushData.net_weight || 0),
                p_total_amount: Number(pushData.total_amount || pushData.gross_amount || 0),
                p_advance_deducted: Number(pushData.advance_deducted || 0),
                p_net_paid: Number(pushData.final_paid_amount || pushData.net_paid || pushData.net_payable || 0),
                p_payment_mode: String(pushData.payment_mode || 'Cash'),
                p_notes: String(pushData.notes || ''),
                p_payment_date: String(pushData.payment_date || new Date().toISOString().split('T')[0]),
                p_is_paid: pushData.is_paid ? 1 : 0,
                p_sync_id: pushData.sync_id,
                p_allow_amendment: allowAmendment,
                p_operation_id: operationId,
                p_expected_updated_at: expectedUpdatedAt,
                p_amendment_reason: amendmentReason,
                p_expected_version: expectedVersion
              });

              if (!rpcErr && rpcRes && rpcRes.success) {
                pushed = true;
                const srvRec = rpcRes.record;
                if (srvRec && srvRec.id) {
                  if (rpcRes.status === 'ALREADY_FINALIZED') {
                    // Reconcile local settlement with cloud authoritative record (Full-field fidelity)
                    this.localDb.run(`
                      UPDATE monthly_payments SET
                        cloud_id = ?, sync_id = ?,
                        total_gross_kg = ?, total_net_kg = ?, gross_weight = ?, net_weight = ?,
                        total_amount = ?, gross_amount = ?,
                        advance_deducted = ?, total_advances = ?,
                        final_paid_amount = ?, net_paid = ?, net_payable = ?,
                        payment_mode = ?, payment_date = ?, notes = ?,
                        is_paid = ?, sync_status = 1, updated_at = CURRENT_TIMESTAMP,
                        last_cloud_updated_at = ?, cloud_version = ?, is_amended = 0,
                        amendment_reason = ''
                      WHERE id = ? OR sync_id = ?
                    `, [
                      srvRec.id, srvRec.sync_id || pushData.sync_id,
                      srvRec.total_gross_kg || 0, srvRec.total_net_kg || 0, srvRec.total_gross_kg || 0, srvRec.total_net_kg || 0,
                      srvRec.total_amount || 0, srvRec.total_amount || 0,
                      srvRec.advance_deducted || 0, srvRec.advance_deducted || 0,
                      srvRec.final_paid_amount || srvRec.net_paid || 0, srvRec.net_paid || srvRec.final_paid_amount || 0, srvRec.net_paid || srvRec.final_paid_amount || 0,
                      srvRec.payment_mode || 'Cash', srvRec.payment_date || '', srvRec.notes || '',
                      (srvRec.is_paid ? 1 : 0), srvRec.updated_at, srvRec.version || 1, localId, pushData.sync_id
                    ]);
                  } else {
                    this.localDb.run(`
                      UPDATE monthly_payments SET
                        cloud_id = ?, sync_status = 1,
                        last_cloud_updated_at = ?, cloud_version = ?, is_amended = 0
                      WHERE id = ?
                    `, [srvRec.id, srvRec.updated_at, srvRec.version || 1, localId]);
                  }
                  this.localDb.markRecordsSynced('monthly_payments', [localId]);
                  this._deleteFailure('monthly_payments', localId);
                  pushedCount++;
                }
              } else if (rpcRes && rpcRes.status === 'CONCURRENCY_CONFLICT') {
                lastRpcError = `Conflict: Settlement modified on another device. Please refresh data.`;
                console.warn('[Sync] Monthly settlement concurrency conflict:', rpcRes.message);
              } else {
                lastRpcError = rpcErr?.message || rpcRes?.message || 'record_monthly_settlement rejected';
              }
            } catch (err) {
              lastRpcError = err.message;
            }

            // Strictly route through RPC: Do NOT fall back to direct table upserts which bypass audit & finalization rules
            if (!pushed) {
              this._recordFailure('monthly_payments', localId, lastRpcError || 'Settlement RPC unavailable or rejected write');
            }
          }
          continue;
        }

        if (tableName === 'factory_payments') {
          for (let idx = 0; idx < chunk.length; idx++) {
            const row = chunk[idx];
            const localId = processedIds[idx];
            const pushData = batchPayload[idx];

            pushData.sync_id = `fact_pay_${appUserId}_${pushData.factory_id}_${pushData.year}_${String(pushData.month).padStart(2, '0')}`;

            let pushed = false;
            let lastRpcError = null;
            const allowAmendment = Boolean(row.is_amended || pushData.allow_amendment);
            const expectedUpdatedAt = row.last_cloud_updated_at || null;
            const expectedVersion = row.cloud_version || null;
            const operationId = pushData.operation_id || row.operation_id || ('op_dsk_fp_' + row.id + '_' + Date.now());
            const amendmentReason = String(pushData.amendment_reason || row.amendment_reason || (allowAmendment ? (row.notes || 'Desktop factory amendment') : ''));

            try {
              const { data: rpcRes, error: rpcErr } = await this.client.rpc('record_factory_settlement', {
                p_factory_id: pushData.factory_id,
                p_month: parseInt(pushData.month, 10),
                p_year: parseInt(pushData.year, 10),
                p_total_weight_kg: Number(pushData.total_weight_kg || 0),
                p_total_amount: Number(pushData.total_amount || pushData.amount || 0),
                p_amount_received: Number(pushData.amount_received || pushData.amount || 0),
                p_amount: Number(pushData.amount_received || pushData.amount || 0),
                p_payment_mode: String(pushData.payment_mode || 'Bank Transfer'),
                p_notes: String(pushData.notes || ''),
                p_payment_date: String(pushData.payment_date || new Date().toISOString().split('T')[0]),
                p_reference_no: String(pushData.reference_no || ''),
                p_sync_id: pushData.sync_id,
                p_allow_amendment: allowAmendment,
                p_operation_id: operationId,
                p_expected_updated_at: expectedUpdatedAt,
                p_amendment_reason: amendmentReason,
                p_expected_version: expectedVersion
              });

              if (!rpcErr && rpcRes && rpcRes.success) {
                pushed = true;
                const srvRec = rpcRes.record;
                if (srvRec && srvRec.id) {
                  if (rpcRes.status === 'ALREADY_FINALIZED') {
                    // Full field reconciliation from authoritative cloud record (Fixes Issue 3!)
                    this.localDb.run(`
                      UPDATE factory_payments SET
                        cloud_id = ?, sync_id = ?,
                        total_weight_kg = ?, total_amount = ?, amount_received = ?, amount = ?,
                        payment_mode = ?, payment_date = ?, reference_no = ?, notes = ?,
                        sync_status = 1, updated_at = CURRENT_TIMESTAMP,
                        last_cloud_updated_at = ?, cloud_version = ?, is_amended = 0
                      WHERE id = ? OR sync_id = ?
                    `, [
                      srvRec.id, srvRec.sync_id || pushData.sync_id,
                      srvRec.total_weight_kg || 0, srvRec.total_amount || 0, srvRec.amount_received || 0, srvRec.amount || srvRec.amount_received || 0,
                      srvRec.payment_mode || 'Bank Transfer', srvRec.payment_date || '', srvRec.reference_no || '', srvRec.notes || '',
                      srvRec.updated_at, srvRec.version || 1, localId, pushData.sync_id
                    ]);
                  } else {
                    this.localDb.run(`
                      UPDATE factory_payments SET
                        cloud_id = ?, sync_status = 1,
                        last_cloud_updated_at = ?, cloud_version = ?, is_amended = 0
                      WHERE id = ?
                    `, [srvRec.id, srvRec.updated_at, srvRec.version || 1, localId]);
                  }
                  this.localDb.markRecordsSynced('factory_payments', [localId]);
                  this._deleteFailure('factory_payments', localId);
                  pushedCount++;
                }
              } else if (rpcRes && rpcRes.status === 'CONCURRENCY_CONFLICT') {
                lastRpcError = `Conflict: Factory payment modified on another device. Please refresh data.`;
                console.warn('[Sync] Factory payment concurrency conflict:', rpcRes.message);
              } else {
                lastRpcError = rpcErr?.message || rpcRes?.message || 'record_factory_settlement rejected';
              }
            } catch (err) {
              lastRpcError = err.message;
            }

            // Strictly route through RPC: Do NOT fall back to direct table upserts
            if (!pushed) {
              this._recordFailure('factory_payments', localId, lastRpcError || 'Factory settlement RPC unavailable or rejected write');
            }
          }
          continue;
        }

        const onConflictTarget = 'id';

        const { data: upsertedData, error } = await this.client
          .from(tableName)
          .upsert(batchPayload, { onConflict: onConflictTarget })
          .select('id, sync_id');

        let batchError = error;
        if (batchError) {
          const missingColMatch = batchError.message.match(/could not find the '(\w+)' column/i);
          if (missingColMatch) {
            const missingCol = missingColMatch[1];
            if (!this._unsupportedColumns) this._unsupportedColumns = new Set();
            this._unsupportedColumns.add(`${tableName}:${missingCol}`);
            console.warn(`[SyncEngine] Column '${missingCol}' not found on cloud table '${tableName}'. Stripping and retrying batch...`);

            for (const item of batchPayload) {
              delete item[missingCol];
            }

            const retryBatchRes = await this.client
              .from(tableName)
              .upsert(batchPayload, { onConflict: onConflictTarget })
              .select('id, sync_id');

            if (!retryBatchRes.error) {
              batchError = null;
              if (retryBatchRes.data && Array.isArray(retryBatchRes.data)) {
                for (const item of retryBatchRes.data) {
                  if (item.id) {
                    this.localDb.run(
                      `UPDATE ${tableName} SET sync_status = 1, cloud_id = ? WHERE id = ? OR sync_id = ?`,
                      [item.id, item.id, item.sync_id || item.id]
                    );
                  }
                }
              }
              this.localDb.markRecordsSynced(tableName, processedIds);
              pushedCount += chunk.length;
              continue;
            } else {
              batchError = retryBatchRes.error;
            }
          }
        }

        if (batchError) {
          console.warn(`[SyncEngine] Batch push failed for ${tableName}: ${batchError.message}. Retrying individually...`);
          // Resilient individual retry with sanitized payload
          for (let j = 0; j < batchPayload.length; j++) {
            const item = batchPayload[j];
            const lid = processedIds[j];
            try {
              const cleanItem = this._sanitizeForCloudPush(tableName, item);
              const indRes = await this.client
                .from(tableName)
                .upsert(cleanItem, { onConflict: onConflictTarget })
                .select('id');

              if (!indRes.error) {
                const resId = indRes.data?.[0]?.id || item.id;
                this.localDb.markRecordsSynced(tableName, [lid]);
                this.localDb.run(`UPDATE ${tableName} SET cloud_id = ? WHERE id = ?`, [resId, lid]);
                this._deleteFailure(tableName, lid);
                pushedCount++;
              } else if (
                indRes.error.message &&
                indRes.error.message.toLowerCase().includes("could not find the")
              ) {
                // Graceful backward compatibility for any missing column (meta, upi_id, etc.)
                const colMatch = indRes.error.message.match(/could not find the '(\w+)' column/i);
                const fallbackItem = { ...cleanItem };
                if (colMatch && colMatch[1]) {
                  delete fallbackItem[colMatch[1]];
                  if (!this._unsupportedColumns) this._unsupportedColumns = new Set();
                  this._unsupportedColumns.add(`${tableName}:${colMatch[1]}`);
                } else {
                  delete fallbackItem.meta;
                  delete fallbackItem.upi_id;
                }
                const fbRes = await this.client.from(tableName).upsert(fallbackItem, { onConflict: onConflictTarget }).select('id');
                if (!fbRes.error) {
                  const resId = fbRes.data?.[0]?.id || fallbackItem.id;
                  this.localDb.markRecordsSynced(tableName, [lid]);
                  this.localDb.run(`UPDATE ${tableName} SET cloud_id = ? WHERE id = ?`, [resId, lid]);
                  this._deleteFailure(tableName, lid);
                  pushedCount++;
                } else {
                  this._recordFailure(tableName, lid, fbRes.error.message);
                }
              } else if (
                indRes.error.message &&
                indRes.error.message.toLowerCase().includes('duplicate key')
              ) {
                this.localDb.markRecordsSynced(tableName, [lid]);
                this._deleteFailure(tableName, lid);
                pushedCount++;
              } else {
                this._recordFailure(tableName, lid, indRes.error.message);
              }
            } catch (indErr) {
              console.error(`[SyncEngine] Individual retry failed for ${tableName} id ${lid}:`, indErr);
              this._recordFailure(tableName, lid, indErr.message);
            }
          }
        } else {
          // Success: Mark chunk clean and update cloud_id
          if (upsertedData && Array.isArray(upsertedData)) {
            for (const item of upsertedData) {
              if (item.id) {
                this.localDb.run(
                  `UPDATE ${tableName} SET sync_status = 1, cloud_id = ? WHERE id = ? OR sync_id = ?`,
                  [item.id, item.id, item.sync_id || item.id]
                );
                this._deleteFailure(tableName, item.id);
              }
            }
          }
          this.localDb.markRecordsSynced(tableName, processedIds);
          for (const pid of processedIds) {
            this._deleteFailure(tableName, pid);
          }
          pushedCount += chunk.length;
        }
      }

      return pushedCount;
    } catch (err) {
      console.error(`[SyncEngine] _pushDirtyRecords error for ${tableName}:`, err);
      return 0;
    }
  }

  async _processPendingDeletions() {
    if (!this.client) return;
    try {
      const tombstones = this.localDb.query(
        `SELECT sync_id, table_name FROM deleted_tombstones WHERE deleted_at > datetime('now', '-7 days')`
      );
      if (!tombstones || tombstones.length === 0) return;

      const byTable = {};
      for (const t of tombstones) {
        if (!byTable[t.table_name]) byTable[t.table_name] = [];
        byTable[t.table_name].push(t.sync_id);
      }

      for (const [table, syncIds] of Object.entries(byTable)) {
        if (syncIds.length === 0) continue;
        for (let i = 0; i < syncIds.length; i += 50) {
          const chunk = syncIds.slice(i, i + 50);
          try {
            await this.client.from(table).delete().in('id', chunk);
            await this.client.from(table).delete().in('sync_id', chunk);
          } catch (delErr) {
            console.error(`[SyncEngine] Deletion error on ${table}:`, delErr);
          }
        }
      }
    } catch (err) {
      console.error('[SyncEngine] _processPendingDeletions error:', err);
    }
  }

  // ==========================================================================
  // Public High-Level Sync Orchestrators
  // ==========================================================================
  async runFullSync(force = false) {
    if (this.isSyncing) return { status: 'in_progress' };
    this.isSyncing = true;
    this.emit('status-changed', { status: 'syncing' });

    try {
      const appUserId = this.localDb.getSetting('current_app_user_id', '');
      if (!appUserId || !this.client) {
        this.emit('status-changed', { status: 'offline' });
        return { status: 'offline', message: 'No active session or client unconfigured' };
      }

      // Ensure cloud client has valid authenticated session for RLS authorization
      const isAuth = await this.ensureAuthenticated();
      if (!isAuth) {
        this.emit('status-changed', { status: 'offline' });
        return { status: 'offline', message: 'Client not authenticated or offline' };
      }

      // When force sync is triggered (e.g. manual sync button or login), rehabilitate Dead-Letter Queue records
      if (force) {
        for (const tbl of [...PARENT_TABLES, ...CHILD_TABLES]) {
          try {
            this.localDb.run(`UPDATE ${tbl} SET sync_status = 0 WHERE sync_status = -1`);
          } catch (_) {}
        }
        if (this._failureTracker) {
          this._failureTracker.clear();
          this._persistFailureTracker();
        }
      }

      // 1. Process pending cloud deletions first
      await this._processPendingDeletions();

      let totalPulled = 0;
      let totalPushed = 0;
      const changedTables = [];

      // 2. Sequential Parent Sync (PULL BEFORE PUSH to guarantee FK validity)
      for (const p of PARENT_TABLES) {
        const pulled = await this._syncTableDelta(p, appUserId, null, force);
        const pushed = await this._pushDirtyRecords(p, appUserId, null);
        if (pulled > 0) changedTables.push(p);
        totalPulled += pulled;
        totalPushed += pushed;
      }

      // 3. Pre-warm Foreign Key Translation Cache
      const cache = this._warmTranslationCache();

      // 4. Sequential Child Sync (PULL BEFORE PUSH to resolve True Latest-Wins conflicts)
      for (const c of CHILD_TABLES) {
        const pulled = await this._syncTableDelta(c, appUserId, cache, force);
        const pushed = await this._pushDirtyRecords(c, appUserId, cache);
        if (pulled > 0) changedTables.push(c);
        totalPulled += pulled;
        totalPushed += pushed;
      }

      // 5. Self-heal any foreign key mappings from concurrent syncs
      this.localDb.healForeignKeys();

      if (totalPulled > 0 || totalPushed > 0) {
        this.emit('data-changed', { tables: changedTables, totalPulled, totalPushed });
      }

      this.emit('status-changed', { status: 'synced', totalPulled, totalPushed });
      return {
        status: 'ok',
        flushed: totalPushed,
        pulled: totalPulled,
        changedTables,
      };
    } catch (err) {
      console.error('[SyncEngine] runFullSync error:', err);
      this.emit('status-changed', { status: 'error', error: err.message });
      return { status: 'error', error: err.message };
    } finally {
      this.isSyncing = false;
    }
  }

  async syncUserProfile() {
    if (!this.client) return;
    try {
      const appUserId = this.localDb.getSetting('current_app_user_id', '');
      if (!appUserId) return;

      const name = this.localDb.getSetting('agent_name', '');
      const phone = this.localDb.getSetting('agent_phone', '');
      const addr = this.localDb.getSetting('agent_address', '');

      const payload = {
        updated_at: new Date().toISOString(),
      };
      if (name) payload.full_name = name;
      if (phone) payload.mobile_number = String(phone).replace(/\D/g, '').slice(0, 10);
      if (addr) payload.address = addr;

      if (Object.keys(payload).length > 1) {
        const { error } = await this.client
          .from('app_users')
          .update(payload)
          .eq('id', appUserId);

        if (error) {
          console.warn('[SyncEngine] Cloud update for app_users warning:', error.message);
        } else {
          console.log('[SyncEngine] Cloud profile for app_users updated successfully');
        }
      }
    } catch (err) {
      console.warn('[SyncEngine] syncUserProfile error:', err?.message);
    }
  }

  smartSync(tableName = null) {
    if (tableName) {
      if (tableName === 'app_users') {
        this.syncUserProfile().catch((err) => console.warn('[SyncEngine] syncUserProfile note:', err?.message));
        return;
      }
      const allSupported = [...PARENT_TABLES, ...CHILD_TABLES];
      if (!allSupported.includes(tableName)) {
        console.warn(`[SyncEngine] smartSync ignoring unsupported table: ${tableName}`);
        return;
      }
      this._pendingSyncTables.add(tableName);
    } else {
      this._syncAllPending = true;
    }

    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer);
    }

    this._debounceTimer = setTimeout(async () => {
      try {
        const appUserId = this.localDb.getSetting('current_app_user_id', '');
        if (!appUserId || !this.client) return;

        const isAuth = await this.ensureAuthenticated();
        if (!isAuth) return;

        if (this._syncAllPending) {
          this._syncAllPending = false;
          this._pendingSyncTables.clear();
          await this.runFullSync(false);
          return;
        }

        const tablesToSync = Array.from(this._pendingSyncTables);
        this._pendingSyncTables.clear();

        if (tablesToSync.length === 0) return;

        const cache = this._warmTranslationCache();
        for (const tbl of tablesToSync) {
          // Push dirty records first so local modifications land in cloud immediately!
          const pushed = await this._pushDirtyRecords(tbl, appUserId, cache);
          // Then pull delta
          const pulled = await this._syncTableDelta(tbl, appUserId, cache, false);

          if (pulled > 0 || pushed > 0) {
            this.emit('data-changed', {
              table: tbl,
              totalPulled: pulled,
              totalPushed: pushed,
            });
          }
        }
      } catch (err) {
        console.error('[SyncEngine] smartSync error:', err);
      }
    }, 150);
  }

  startBackgroundSync(intervalMs = 300000) {
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = setInterval(() => {
      try {
        if (this._isPaused) return;
        if (!this.localDb || !this.localDb.db) return;
        const uid = this.localDb.getSetting('current_app_user_id', '');
        if (uid && this.client && !this.isSyncing) {
          this.runFullSync(false).catch((err) =>
            console.error('[SyncEngine] Heartbeat sync error:', err)
          );
        }
      } catch (_) {}
    }, intervalMs);
  }

  pauseBackgroundSync() {
    this._isPaused = true;
    console.log('[SyncEngine] Background sync paused (window minimized).');
  }

  resumeBackgroundSync() {
    if (this._isPaused) {
      this._isPaused = false;
      console.log('[SyncEngine] Background sync resumed (window restored). Catch-up sync triggering...');
      this.runFullSync(false).catch((err) =>
        console.error('[SyncEngine] Catch-up sync error:', err)
      );
    }
  }

  stopBackgroundSync() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  /**
   * Fetches dynamic mobile app APK download URL and version from Supabase app_metadata
   * Eliminates need to update desktop software whenever mobile app APK updates.
   */
  async getMobileAppDownloadInfo() {
    let resultUrl = null;
    let resultVersion = null;

    if (this.client) {
      try {
        const { data, error } = await this.client
          .from('app_metadata')
          .select('key, value');

        if (!error && Array.isArray(data) && data.length > 0) {
          for (const item of data) {
            const k = (item.key || '').trim().toLowerCase();
            const v = item.value;
            if (!v) continue;

            if (['mobile_apk_url', 'mobile_app_url', 'mobile_drive_url', 'mobile_url', 'apk_url'].includes(k)) {
              resultUrl = String(v).trim();
            } else if (['mobile_version', 'mobile_app_version', 'app_version'].includes(k)) {
              resultVersion = String(v).trim();
            } else if (k === 'mobile_app' || k === 'mobile_config' || k === 'mobile_info') {
              try {
                const parsed = typeof v === 'string' ? JSON.parse(v) : v;
                if (parsed.url || parsed.apk_url || parsed.download_url || parsed.mobile_url) {
                  resultUrl = parsed.url || parsed.apk_url || parsed.download_url || parsed.mobile_url;
                }
                if (parsed.version || parsed.mobile_version) {
                  resultVersion = parsed.version || parsed.mobile_version;
                }
              } catch (_) {}
            }
          }
        }
      } catch (err) {
        console.warn('[SyncEngine] Error querying app_metadata for mobile app:', err.message);
      }
    }

    if (resultUrl && this.localDb) {
      try {
        this.localDb.setSetting('cached_mobile_apk_url', resultUrl);
        if (resultVersion) this.localDb.setSetting('cached_mobile_apk_version', resultVersion);
      } catch (_) {}
      return { url: resultUrl, version: resultVersion, source: 'supabase' };
    }

    // Check cached value from local SQLite
    if (this.localDb) {
      try {
        const cachedUrl = this.localDb.getSetting('cached_mobile_apk_url', '');
        const cachedVersion = this.localDb.getSetting('cached_mobile_apk_version', '');
        if (cachedUrl) {
          return { url: cachedUrl, version: cachedVersion, source: 'cache' };
        }
      } catch (_) {}
    }

    // Ultimate fallback default
    return {
      url: 'https://drive.google.com/uc?export=download&id=1VXKZ0t7IMsevOAA1uBytAJqmuAKTO62E',
      version: '2.0.7',
      source: 'default',
    };
  }
}

module.exports = { SyncEngine };
