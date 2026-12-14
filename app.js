/**
 * Leaf Ledger Pro — Core Shell & Page Router
 * Dynamically loads and renders dedicated HTML/JS modules for each screen
 */

class AppRouter {
  constructor() {
    this.currentView = 'login';
    this.planters = [];
    this.settings = {};
    this.machineId = '';
    this.currentUser = null;
    this.isAuthenticated = false;
    this.activeReceiptData = null;
    this.htmlCache = new Map();
    this.currentTheme = localStorage.getItem('llp_theme') || 'dark';
    this.activeSession = null;
    this.sessions = [];
    // In-memory session activity feed strictly for active runtime (Zero database writes)
    this.sessionActivity = [];

    this.init();
  }

  async init() {
    this.applyTheme(this.currentTheme);
    this.setupWindowControls();
    this.setupNavigation();
    this.setupKeyboardShortcuts();
    this.setupRealtimeSyncListeners();
    this.setupUpdaterListeners();

    // Close season and activity dropdowns when clicking outside
    document.addEventListener('click', (e) => {
      const container = document.getElementById('topSeasonContainer');
      if (container && !container.contains(e.target)) {
        this.toggleSeasonMenu(true);
      }
      const actContainer = document.getElementById('topActivityContainer');
      if (actContainer && !actContainer.contains(e.target)) {
        this.toggleActivityPanel(true);
      }
    });

    try {
      await this.loadSettings();
      await this.loadPlanters();
      await this.checkLicenseStatus();
      await this.updateVersionDisplays();
    } catch (err) {
      console.warn('[AppRouter] Startup data loading warning:', err);
    } finally {
      await this.checkAuthState();
    }
  }

  async checkAuthState() {
    // Security Enforcement: on app launch or full window reload, require MPIN authentication.
    // "Remember me" safely pre-fills the registered 10-digit mobile number on the login screen,
    // but NEVER bypasses the 6-digit MPIN check.
    this.setAuthenticatedState(false);
  }

  async setAuthenticatedState(isAuthenticated, user = null) {
    this.isAuthenticated = isAuthenticated;
    this.currentUser = user;
    const sidebar = document.getElementById('appSidebar');

    document.body.classList.toggle('auth-mode', !isAuthenticated);
    const topSync = document.getElementById('topSyncBtn');
    if (topSync) topSync.style.display = isAuthenticated ? 'inline-flex' : 'none';
    const topRefresh = document.getElementById('topRefreshBtn');
    if (topRefresh) topRefresh.style.display = isAuthenticated ? 'inline-flex' : 'none';
    const topSeason = document.getElementById('topSeasonContainer');
    if (topSeason) topSeason.style.display = isAuthenticated ? 'inline-block' : 'none';
    const topActivity = document.getElementById('topActivityContainer');
    if (topActivity) topActivity.style.display = isAuthenticated ? 'inline-flex' : 'none';

    if (isAuthenticated) {
      await this.checkLicenseStatus();
      if (!this.isActivated) {
        this.isAuthenticated = false;
        this.currentUser = null;
        this.showToast('Active license required. Workstation access is locked.', 'warning');
        this.navTo('login');
        return;
      }

      if (window.electronAPI?.window?.setMode) {
        await window.electronAPI.window.setMode('workspace');
      }
      if (sidebar) sidebar.style.display = 'flex';
      const topQuick = document.getElementById('topQuickShortcuts');
      if (topQuick) topQuick.style.display = 'flex';
      const nameEl = document.getElementById('operatorNameDisplay');
      const avatarEl = document.getElementById('operatorAvatarDisplay');
      if (nameEl) nameEl.innerText = user?.name || user?.full_name || 'Tea Agent';
      if (avatarEl) {
        const initials = (user?.name || user?.full_name || 'AG')
          .split(' ')
          .map((w) => w[0])
          .join('')
          .toUpperCase()
          .slice(0, 2);
        avatarEl.innerText = initials || 'AG';
      }

      await this.initActiveSession();

      this.navTo('dashboard');
    } else {
      if (window.electronAPI?.window?.setMode) {
        await window.electronAPI.window.setMode('auth');
      }
      if (sidebar) sidebar.style.display = 'none';
      const topQuick = document.getElementById('topQuickShortcuts');
      if (topQuick) topQuick.style.display = 'none';
      this.navTo('login');
    }
  }

  signOut() {
    this.openModal('modalConfirmSignOut');
  }

  async confirmSignOut() {
    this.closeModal('modalConfirmSignOut');
    await window.electronAPI.auth.signOut();
    this.showToast('Signed out successfully', 'info');
    this.setAuthenticatedState(false);
  }

  // --------------------------------------------------------------------------
  // Dynamic Page Loading Router
  // --------------------------------------------------------------------------
  navigate(viewName) {
    return this.navTo(viewName);
  }

  async navTo(viewName) {
    let isAuthPage = ['login', 'register', 'activation'].includes(viewName);
    // Strictly block unauthenticated or unactivated users from workspace views
    if (!isAuthPage && (!this.isAuthenticated || !this.isActivated)) {
      viewName = 'login';
      isAuthPage = true;
    }

    this.currentView = viewName;
    // Toggle sidebar and top quick actions visibility for auth vs workspace screens
    document.body.classList.toggle('auth-mode', isAuthPage);

    // Strictly enforce Light Mode on login/auth screens; restore saved preference in workspace
    if (isAuthPage) {
      document.documentElement.setAttribute('data-theme', 'light');
    } else {
      document.documentElement.setAttribute('data-theme', this.currentTheme);
    }

    const sidebar = document.getElementById('appSidebar');
    if (sidebar) {
      sidebar.style.display = isAuthPage ? 'none' : 'flex';
    }
    const topQuick = document.getElementById('topQuickShortcuts');
    if (topQuick) {
      topQuick.style.display = isAuthPage ? 'none' : 'flex';
    }
    const topSync = document.getElementById('topSyncBtn');
    if (topSync) {
      topSync.style.display = isAuthPage ? 'none' : 'inline-flex';
    }
    const topRefresh = document.getElementById('topRefreshBtn');
    if (topRefresh) {
      topRefresh.style.display = isAuthPage ? 'none' : 'inline-flex';
    }
    const topSeason = document.getElementById('topSeasonContainer');
    if (topSeason) {
      topSeason.style.display = isAuthPage ? 'none' : 'inline-block';
    }
    const topActivity = document.getElementById('topActivityContainer');
    if (topActivity) {
      topActivity.style.display = isAuthPage ? 'none' : 'inline-flex';
    }

    if (window.electronAPI?.window?.setMode) {
      window.electronAPI.window.setMode(isAuthPage ? 'auth' : 'workspace');
    }

    // Update sidebar navigation active state
    document.querySelectorAll('.nav-item').forEach((item) => {
      item.classList.toggle('active', item.getAttribute('data-view') === viewName);
    });

    const container = document.getElementById('mainViewContainer');
    if (!container) return;

    try {
      if (!isAuthPage) {
        container.innerHTML = this.getLoadingStateHtml(`Opening ${viewName.charAt(0).toUpperCase() + viewName.slice(1)}...`);
      }

      // Fetch fresh page content
      const res = await fetch(`pages/${viewName}.html?t=${Date.now()}`);
      if (!res.ok) throw new Error(`Failed to load pages/${viewName}.html: ${res.statusText}`);
      const html = await res.text();

      container.classList.toggle('auth-mode', isAuthPage);
      container.innerHTML = html;
      this.updateVersionDisplays(container);

      // Initialize dedicated module with robust naming lookup
      const moduleMap = {
        login: window.loginModule,
        register: window.registerModule,
        activation: window.activationModule,
        dashboard: window.dashboardModule,
        owners: window.ownersModule,
        advances: window.advancesModule,
        collections: window.collectionsModule,
        rates: window.ratesModule,
        monthly: window.monthlyModule,
        factory: window.factoryModule,
        expenses: window.expensesModule,
        workers: window.workersModule,
        reports: window.reportsModule,
        settings: window.settingsModule,
      };

      const mod = moduleMap[viewName] || window[`${viewName}Module`];
      if (mod && typeof mod.init === 'function') {
        mod.init();
      }
    } catch (err) {
      console.error(`[AppRouter] Navigation error for ${viewName}:`, err);
      this.showToast(`Error loading screen: ${err.message}`, 'error');
    }
  }

  // --------------------------------------------------------------------------
  // Real-Time Sync & Live UI Refresh
  // --------------------------------------------------------------------------
  setupRealtimeSyncListeners() {
    if (!window.electronAPI?.sync?.onDataChanged) return;

    window.electronAPI.sync.onDataChanged((event) => {
      console.log('[AppRouter] Realtime data changed received:', event);

      // Refresh sync badge
      const dot = document.getElementById('syncDot');
      const text = document.getElementById('syncText');
      if (dot) dot.classList.remove('syncing');
      if (text) text.innerText = 'Synced';

      // Always reload planters if owners changed
      if (event.table === 'owners' || event.tables?.includes('owners')) {
        this.loadPlanters();
      }

      // Informational activity alert for incoming payment settlement updates
      if (event.table === 'monthly_payments' || event.tables?.includes('monthly_payments')) {
        this.addSessionActivity({
          title: 'Monthly Settlement Updated',
          body: 'A grower monthly settlement was finalized or updated.',
          priority: 'informational',
          category: 'payments',
          data: { screen: 'monthly' }
        });
      }

      // Refresh currently visible module
      this.refreshActiveView(event);
    });

    if (window.electronAPI?.sync?.onActionNeeded) {
      window.electronAPI.sync.onActionNeeded((info) => {
        console.warn('[AppRouter] Action needed notification received:', info);
        this.addSessionActivity({
          title: 'Sync Attention Required',
          body: `Record in ${info.tableName || 'queue'} failed to sync after 5 attempts.`,
          priority: 'action_needed',
          category: 'sync',
          data: info
        });
      });
    }

    if (window.electronAPI?.sync?.onSyncStatus) {
      window.electronAPI.sync.onSyncStatus((statusInfo) => {
        const dot = document.getElementById('syncDot');
        const text = document.getElementById('syncText');
        if (!dot || !text) return;

        if (statusInfo.status === 'syncing') {
          dot.classList.add('syncing');
          text.innerText = 'Syncing...';
        } else if (statusInfo.status === 'synced') {
          dot.classList.remove('syncing');
          text.innerText = 'Synced';
        } else if (statusInfo.status === 'offline') {
          dot.classList.remove('syncing');
          text.innerText = 'Offline';
        } else if (statusInfo.status === 'error') {
          dot.classList.remove('syncing');
          text.innerText = 'Sync Error';
        }
      });
    }
  }

  // --------------------------------------------------------------------------
  // Recent Activity (Session Only - In-Memory, Zero Database Writes)
  // --------------------------------------------------------------------------
  toggleActivityPanel(forceClose = false) {
    const menu = document.getElementById('topActivityDropdown');
    if (!menu) return;

    if (forceClose || menu.style.display === 'block') {
      menu.style.display = 'none';
      return;
    }

    this.toggleSeasonMenu(true);
    menu.style.display = 'block';
    this.renderActivityList();
  }

  addSessionActivity({
    title,
    body,
    priority = 'informational', // 'action_needed' | 'informational'
    category = 'general',        // 'sync' | 'payments' | 'work' | 'general'
    data = {}
  }) {
    const alertId = `act_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`;
    const dedupKey = data.dedupKey || (data.type ? `${data.type}_${data.recordId || data.tableName || ''}` : alertId);

    const existingIndex = this.sessionActivity.findIndex((a) => a.dedupKey === dedupKey);
    const item = {
      id: alertId,
      dedupKey,
      title,
      body,
      priority,
      category,
      data,
      timestamp: Date.now(),
      read: false
    };

    if (existingIndex >= 0) {
      this.sessionActivity[existingIndex] = {
        ...this.sessionActivity[existingIndex],
        ...item,
        read: false,
        timestamp: Date.now()
      };
    } else {
      this.sessionActivity.unshift(item);
      if (this.sessionActivity.length > 20) {
        this.sessionActivity.pop();
      }
    }

    this.updateActivityBadge();

    // Show in-app feedback
    if (priority === 'action_needed') {
      this.showToast(title, 'error');
      // Trigger native OS notification if granted
      if (typeof window.Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
          new Notification(title, { body: body || 'Requires attention' });
        } catch (_) {}
      }
    } else if (priority === 'informational') {
      this.showToast(title, 'info');
    }

    // If popover is currently open, re-render
    const menu = document.getElementById('topActivityDropdown');
    if (menu && menu.style.display === 'block') {
      this.renderActivityList();
    }
  }

  updateActivityBadge() {
    const badge = document.getElementById('topActivityBadge');
    if (!badge) return;

    const unread = this.sessionActivity.filter((a) => !a.read).length;
    if (unread > 0) {
      badge.textContent = unread > 9 ? '9+' : unread;
      badge.style.display = 'flex';
      const hasActionNeeded = this.sessionActivity.some((a) => !a.read && a.priority === 'action_needed');
      badge.style.background = hasActionNeeded ? 'var(--accent-red, #ef4444)' : 'var(--accent-emerald, #10b981)';
    } else {
      badge.style.display = 'none';
    }
  }

  markActivityRead(id) {
    const item = this.sessionActivity.find((a) => a.id === id);
    if (item) {
      item.read = true;
      this.updateActivityBadge();
      this.renderActivityList();
    }
  }

  clearActivityHistory() {
    this.sessionActivity = [];
    this.updateActivityBadge();
    this.renderActivityList();
  }

  handleActivityClick(id) {
    const item = this.sessionActivity.find((a) => a.id === id);
    if (!item) return;

    this.markActivityRead(id);
    this.toggleActivityPanel(true);

    if (item.category === 'payments' || item.data?.screen === 'monthly') {
      this.switchView('monthly');
    } else if (item.category === 'sync' || item.data?.type === 'sync_dlq') {
      this.showToast(`Sync alert for ${item.data?.tableName || 'record'}. Retrying sync...`, 'warning');
      if (window.electronAPI?.sync?.triggerSync) {
        window.electronAPI.sync.triggerSync();
      }
    }
  }

  renderActivityList() {
    const listEl = document.getElementById('topActivityList');
    const clearBtn = document.getElementById('topActivityClearBtn');
    if (!listEl) return;

    if (clearBtn) {
      clearBtn.style.display = this.sessionActivity.length > 0 ? 'inline-block' : 'none';
    }

    if (this.sessionActivity.length === 0) {
      listEl.innerHTML = `
        <div class="activity-empty-box">
          <div style="font-size: 24px; color: var(--text-muted); margin-bottom: 6px;"><i class="fas fa-bell"></i></div>
          <div style="font-size: 12px; font-weight: 700; color: var(--text-primary); margin-bottom: 2px;">No Recent Activity</div>
          <div style="font-size: 11px; color: var(--text-muted); line-height: 1.4;">Alerts received while the app is active will appear here. Transient activity resets on restart.</div>
        </div>
      `;
      return;
    }

    listEl.innerHTML = this.sessionActivity.map((item) => {
      let icon = 'fas fa-bell';
      let iconBg = 'rgba(217, 119, 6, 0.12)';
      let iconColor = '#d97706';

      if (item.category === 'sync' || item.priority === 'action_needed') {
        icon = 'fas fa-exclamation-circle';
        iconBg = 'rgba(239, 68, 68, 0.12)';
        iconColor = '#ef4444';
      } else if (item.category === 'payments') {
        icon = 'fas fa-receipt';
        iconBg = 'rgba(16, 185, 129, 0.12)';
        iconColor = '#10b981';
      }

      const timeStr = item.timestamp
        ? new Date(item.timestamp).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' })
        : '';

      const isAction = item.priority === 'action_needed';
      const itemClass = `activity-item ${item.read ? 'read' : 'unread'} ${isAction ? 'action-needed' : ''}`;

      return `
        <div class="${itemClass}" onclick="app.handleActivityClick('${item.id}')">
          <div class="activity-icon-box" style="background: ${iconBg}; color: ${iconColor};">
            <i class="${icon}"></i>
          </div>
          <div style="flex: 1; min-width: 0;">
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 2px;">
              <span style="font-size: 10px; font-weight: 800; color: ${iconColor}; letter-spacing: 0.5px; text-transform: uppercase;">
                ${isAction ? 'ACTION NEEDED' : item.category.toUpperCase()}
              </span>
              <span style="font-size: 10px; color: var(--text-muted);">${timeStr}</span>
            </div>
            <div style="font-size: 12px; font-weight: 700; color: var(--text-primary); line-height: 1.3; margin-bottom: 2px;">
              ${item.title}
            </div>
            <div style="font-size: 11px; color: var(--text-secondary); line-height: 1.4;">
              ${item.body}
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  // --------------------------------------------------------------------------
  // Auto-Updater Listeners & Custom Dialog Handling
  // --------------------------------------------------------------------------
  setupUpdaterListeners() {
    if (!window.electronAPI?.updater?.onUpdateStatus) return;

    window.electronAPI.updater.onUpdateStatus((info) => {
      this.showUpdateDialog(info);
    });
  }

  showUpdateDialog(info) {
    if (!info) return;

    const iconUpToDate = document.getElementById('updateIconUpToDate');
    const iconAvailable = document.getElementById('updateIconAvailable');
    const iconError = document.getElementById('updateIconError');
    const titleEl = document.getElementById('updateModalTitle');
    const msgEl = document.getElementById('updateModalMessage');
    const changelogContainer = document.getElementById('updateModalChangelogContainer');
    const changelogText = document.getElementById('updateModalChangelogText');
    const cancelBtn = document.getElementById('updateModalCancelBtn');
    const primaryBtn = document.getElementById('updateModalPrimaryBtn');

    if (!titleEl || !msgEl || !primaryBtn) return;

    this.pendingUpdate = null;

    if (info.status === 'update-available' || info.hasUpdate) {
      if (iconUpToDate) iconUpToDate.style.display = 'none';
      if (iconError) iconError.style.display = 'none';
      if (iconAvailable) iconAvailable.style.display = 'flex';

      titleEl.innerText = `Update Available (v${info.remoteVersion || 'New'})`;
      msgEl.innerText = `A new version of Leaf Ledger Pro is available. Current version is v${info.currentVersion || '1.1.1'}.`;

      if (info.changelog && changelogContainer && changelogText) {
        changelogText.innerText = info.changelog;
        changelogContainer.style.display = 'block';
      } else if (changelogContainer) {
        changelogContainer.style.display = 'none';
      }

      if (cancelBtn) {
        cancelBtn.style.display = 'block';
        cancelBtn.innerText = 'Later';
      }
      primaryBtn.innerText = 'Download & Update';
      primaryBtn.style.background = '#2563EB';
      primaryBtn.style.color = '#FFFFFF';
      primaryBtn.style.boxShadow = '0 2px 8px rgba(37, 99, 235, 0.25)';

      this.pendingUpdate = {
        remoteVersion: info.remoteVersion,
        downloadUrl: info.downloadUrl,
      };
    } else if (info.status === 'error') {
      if (iconUpToDate) iconUpToDate.style.display = 'none';
      if (iconAvailable) iconAvailable.style.display = 'none';
      if (iconError) iconError.style.display = 'flex';

      titleEl.innerText = 'Update Check Failed';
      msgEl.innerText = info.message || 'Unable to connect to the update service. Please check your internet connection.';
      if (changelogContainer) changelogContainer.style.display = 'none';
      if (cancelBtn) cancelBtn.style.display = 'none';
      primaryBtn.innerText = 'Close';
      primaryBtn.style.background = '';
      primaryBtn.style.color = '';
      primaryBtn.style.boxShadow = '';
    } else {
      // Up to date
      if (iconAvailable) iconAvailable.style.display = 'none';
      if (iconError) iconError.style.display = 'none';
      if (iconUpToDate) iconUpToDate.style.display = 'flex';

      titleEl.innerText = 'You are using the latest version.';
      msgEl.innerText = `Leaf Ledger Pro v${info.currentVersion || '1.1.1'} is currently up to date.`;
      if (changelogContainer) changelogContainer.style.display = 'none';
      if (cancelBtn) cancelBtn.style.display = 'none';
      primaryBtn.innerText = 'OK';
      primaryBtn.style.background = '';
      primaryBtn.style.color = '';
      primaryBtn.style.boxShadow = '';
    }

    this.openModal('modalUpdateStatus');
  }

  handleUpdatePrimaryAction() {
    if (this.pendingUpdate && this.pendingUpdate.downloadUrl) {
      const { remoteVersion, downloadUrl } = this.pendingUpdate;
      this.closeModal('modalUpdateStatus');
      if (window.electronAPI?.updater?.startDownload) {
        window.electronAPI.updater.startDownload(remoteVersion, downloadUrl);
      }
    } else {
      this.closeModal('modalUpdateStatus');
    }
  }

  refreshActiveView(event) {
    const table = event?.table;
    const tables = event?.tables || (table ? [table] : []);

    if (this.currentView === 'collections' && window.collectionsModule) {
      if (tables.length === 0 || tables.includes('daily_collections') || tables.includes('owners')) {
        if (typeof window.collectionsModule.loadDayList === 'function') window.collectionsModule.loadDayList();
        else if (typeof window.collectionsModule.load === 'function') window.collectionsModule.load();
      }
    } else if (this.currentView === 'rates' && window.ratesModule) {
      if (tables.length === 0 || tables.includes('daily_collections') || tables.includes('factory_collections')) {
        if (typeof window.ratesModule.loadData === 'function') window.ratesModule.loadData();
        else if (typeof window.ratesModule.load === 'function') window.ratesModule.load();
      }
    } else if (this.currentView === 'dashboard' && window.dashboardModule) {
      if (typeof window.dashboardModule.refresh === 'function') window.dashboardModule.refresh();
      else if (typeof window.dashboardModule.load === 'function') window.dashboardModule.load();
    } else if (this.currentView === 'owners' && window.ownersModule) {
      if (tables.length === 0 || tables.includes('owners')) {
        if (typeof window.ownersModule.loadOwners === 'function') window.ownersModule.loadOwners();
        else if (typeof window.ownersModule.load === 'function') window.ownersModule.load();
      }
    } else if (this.currentView === 'advances' && window.advancesModule) {
      if (tables.length === 0 || tables.includes('advances')) {
        if (typeof window.advancesModule.refresh === 'function') window.advancesModule.refresh();
        else if (typeof window.advancesModule.load === 'function') window.advancesModule.load();
      }
    } else if (this.currentView === 'expenses' && window.expensesModule) {
      if (tables.length === 0 || tables.includes('expenses')) {
        if (typeof window.expensesModule.loadExpenses === 'function') window.expensesModule.loadExpenses();
        else if (typeof window.expensesModule.load === 'function') window.expensesModule.load();
      }
    } else if (this.currentView === 'monthly' && window.monthlyModule) {
      if (tables.length === 0 || tables.includes('monthly_payments') || tables.includes('daily_collections')) {
        if (typeof window.monthlyModule.loadMonthlyData === 'function') window.monthlyModule.loadMonthlyData();
        else if (typeof window.monthlyModule.load === 'function') window.monthlyModule.load();
      }
    } else if (this.currentView === 'factory' && window.factoryModule) {
      if (tables.length === 0 || tables.includes('factory_collections') || tables.includes('factory_payments') || tables.includes('factories')) {
        if (typeof window.factoryModule.load === 'function') window.factoryModule.load();
        else if (typeof window.factoryModule.loadDailyData === 'function') window.factoryModule.loadDailyData();
      }
    }
  }

  // --------------------------------------------------------------------------
  // Window & Navigation Setup
  // --------------------------------------------------------------------------
  setupWindowControls() {
    const minBtn = document.getElementById('winMinBtn');
    const maxBtn = document.getElementById('winMaxBtn');
    const closeBtn = document.getElementById('winCloseBtn');

    if (minBtn) minBtn.onclick = () => window.electronAPI.window.minimize();
    if (maxBtn) maxBtn.onclick = () => window.electronAPI.window.maximize();
    if (closeBtn) closeBtn.onclick = () => this.promptExitConfirmation();

    const topSyncBtn = document.getElementById('topSyncBtn');
    if (topSyncBtn) topSyncBtn.onclick = () => this.triggerSync();
  }

  promptExitConfirmation() {
    this.openModal('modalConfirmExit');
  }

  confirmExit() {
    this.closeModal('modalConfirmExit');
    if (window.electronAPI?.window?.close) {
      window.electronAPI.window.close();
    }
  }

  setupNavigation() {
    this.initSidebarState();

    document.querySelectorAll('.nav-item').forEach((item) => {
      item.addEventListener('click', () => {
        const viewId = item.getAttribute('data-view');
        this.navTo(viewId);
      });
    });
  }

  toggleSidebar(forceState = null) {
    const sidebar = document.getElementById('appSidebar');
    if (!sidebar) return;

    const isCollapsed = forceState !== null 
      ? forceState 
      : !sidebar.classList.contains('collapsed');

    sidebar.classList.toggle('collapsed', isCollapsed);
    try {
      localStorage.setItem('sidebar_collapsed', isCollapsed ? 'true' : 'false');
    } catch (_) {}

    const toggleBtn = document.getElementById('sidebarToggleBtn');
    if (toggleBtn) {
      toggleBtn.title = isCollapsed ? 'Expand Sidebar (Ctrl+B)' : 'Collapse Sidebar (Ctrl+B)';
    }
  }

  initSidebarState() {
    const sidebar = document.getElementById('appSidebar');
    if (!sidebar) return;

    try {
      const saved = localStorage.getItem('sidebar_collapsed');
      if (saved === 'true') {
        sidebar.classList.add('collapsed');
        const toggleBtn = document.getElementById('sidebarToggleBtn');
        if (toggleBtn) {
          toggleBtn.title = 'Expand Sidebar (Ctrl+B)';
        }
      }
    } catch (_) {}

    // Precise vertical positioning for floating flyout tooltips in collapsed mode
    const updateTooltipPosition = (targetEl) => {
      if (!sidebar.classList.contains('collapsed')) return;
      const tooltip = targetEl.querySelector('.nav-tooltip');
      if (tooltip) {
        const rect = targetEl.getBoundingClientRect();
        tooltip.style.top = `${rect.top + rect.height / 2}px`;
      }
    };

    sidebar.querySelectorAll('.nav-item').forEach(item => {
      item.addEventListener('mouseenter', () => updateTooltipPosition(item));
      item.addEventListener('focus', () => updateTooltipPosition(item));
    });

    const avatar = document.getElementById('operatorAvatarDisplay');
    if (avatar) {
      avatar.addEventListener('mouseenter', () => updateTooltipPosition(avatar));
    }

    const signoutBtn = document.getElementById('sidebarSignOutBtn');
    if (signoutBtn) {
      signoutBtn.addEventListener('mouseenter', () => updateTooltipPosition(signoutBtn));
    }
  }

  setupKeyboardShortcuts() {
    window.addEventListener('keydown', (e) => {
      // Allow Esc to close any open modal anytime
      if (e.key === 'Escape') {
        this.closeAllModals();
        return;
      }

      // Allow Enter to confirm exit or signout dialog if open
      if (e.key === 'Enter') {
        const exitModal = document.getElementById('modalConfirmExit');
        if (exitModal && exitModal.classList.contains('active')) {
          e.preventDefault();
          this.confirmExit();
          return;
        }
        const signOutModal = document.getElementById('modalConfirmSignOut');
        if (signOutModal && signOutModal.classList.contains('active')) {
          e.preventDefault();
          this.confirmSignOut();
          return;
        }
        const updateModal = document.getElementById('modalUpdateStatus');
        if (updateModal && updateModal.classList.contains('active')) {
          e.preventDefault();
          this.handleUpdatePrimaryAction();
          return;
        }
      }

      // Ctrl+B / Cmd+B toggles sidebar
      if ((e.ctrlKey || e.metaKey) && (e.key || '').toLowerCase() === 'b') {
        e.preventDefault();
        this.toggleSidebar();
        return;
      }

      // Ctrl+Q / Cmd+Q opens exit confirmation
      if ((e.ctrlKey || e.metaKey) && (e.key || '').toLowerCase() === 'q') {
        e.preventDefault();
        this.promptExitConfirmation();
        return;
      }

      const tag = document.activeElement?.tagName?.toLowerCase();
      const isInputFocused = tag === 'input' || tag === 'textarea' || tag === 'select';

      // '?' key opens shortcut modal if not typing in an input
      if ((e.key === '?' || (e.shiftKey && e.key === '/')) && !isInputFocused) {
        e.preventDefault();
        this.openModal('modalShortcutsHelp');
        return;
      }

      // If in auth screen, ignore function shortcuts
      const isAuthPage = ['login', 'register', 'activation'].includes(this.currentView);
      if (isAuthPage) return;

      // Function key shortcuts (F1-F6)
      if (e.key === 'F1') {
        e.preventDefault();
        this.openModal('modalShortcutsHelp');
      } else if (e.key === 'F2') {
        e.preventDefault();
        this.openNewLeafEntry();
      } else if (e.key === 'F3') {
        e.preventDefault();
        this.openNewAdvanceEntry();
      } else if (e.key === 'F4') {
        e.preventDefault();
        this.openNewExpenseEntry();
      } else if (e.key === 'F5') {
        e.preventDefault();
        this.navTo('rates');
      } else if (e.key === 'F6') {
        e.preventDefault();
        this.navTo('monthly');
      }
    });
  }

  // --------------------------------------------------------------------------
  // Global Shortcut Quick-Entry Launchers
  // --------------------------------------------------------------------------
  async openNewLeafEntry() {
    if (this.currentView !== 'collections') {
      await this.navTo('collections');
    }
    setTimeout(() => {
      if (window.collectionsModule?.openNewEntryModal) {
        window.collectionsModule.openNewEntryModal();
      }
    }, 120);
  }

  async openNewAdvanceEntry() {
    if (this.currentView !== 'advances') {
      await this.navTo('advances');
    }
    setTimeout(() => {
      if (window.advancesModule?.openNewEntryModal) {
        window.advancesModule.openNewEntryModal();
      }
    }, 120);
  }

  async openNewExpenseEntry() {
    if (this.currentView !== 'expenses') {
      await this.navTo('expenses');
    }
    setTimeout(() => {
      if (window.expensesModule?.openNewEntryModal) {
        window.expensesModule.openNewEntryModal();
      }
    }, 120);
  }

  // --------------------------------------------------------------------------
  // Global Screen Refresh Action
  // --------------------------------------------------------------------------
  async refreshCurrentScreen() {
    const icon = document.getElementById('topRefreshIcon') || document.querySelector('#topRefreshBtn svg');
    if (icon) {
      icon.style.transition = 'transform 0.6s cubic-bezier(0.4, 0, 0.2, 1)';
      icon.style.transform = 'rotate(360deg)';
      setTimeout(() => {
        icon.style.transition = 'none';
        icon.style.transform = 'none';
      }, 600);
    }

    if (this.currentView === 'dashboard' && window.dashboardModule?.refresh) {
      await window.dashboardModule.refresh();
    } else {
      this.refreshActiveView();
    }
    await this.triggerSync();
  }

  // --------------------------------------------------------------------------
  // Theme Management (Executive Dark / Clean Light)
  // --------------------------------------------------------------------------
  applyTheme(theme) {
    this.currentTheme = theme === 'light' ? 'light' : 'dark';
    try {
      localStorage.setItem('llp_theme', this.currentTheme);
    } catch (e) {}

    // Strictly enforce Light Mode if on login/auth view
    const isAuth = ['login', 'register', 'activation'].includes(this.currentView) || document.body.classList.contains('auth-mode');
    document.documentElement.setAttribute('data-theme', isAuth ? 'light' : this.currentTheme);

    // Update Titlebar Toggle Icon & Tooltip
    const iconEl = document.getElementById('themeToggleIcon');
    const toggleBtn = document.getElementById('topThemeToggleBtn');
    if (iconEl) {
      iconEl.innerHTML = this.currentTheme === 'light'
        ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
        : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>';
    }
    if (toggleBtn) {
      toggleBtn.title = this.currentTheme === 'light' ? 'Switch to Executive Dark Mode' : 'Switch to Clean Light Mode';
    }

    // Sync Settings Page cards if currently displayed
    this.syncThemeSettingsUI();
  }

  toggleTheme() {
    const nextTheme = this.currentTheme === 'light' ? 'dark' : 'light';
    this.setTheme(nextTheme);
  }

  async setTheme(theme) {
    this.applyTheme(theme);
    try {
      if (window.electronAPI?.db?.setSetting) {
        await window.electronAPI.db.setSetting('app_theme', this.currentTheme);
      }
    } catch (e) {
      console.warn('[AppRouter] Failed to save theme setting to db:', e);
    }
    this.showToast(`Switched to ${this.currentTheme === 'light' ? 'Clean Light' : 'Executive Dark'} theme`, 'info');
  }

  syncThemeSettingsUI() {
    const darkCard = document.getElementById('themeCardDark');
    const lightCard = document.getElementById('themeCardLight');
    const darkBadge = document.getElementById('themeBadgeDark');
    const lightBadge = document.getElementById('themeBadgeLight');

    if (darkCard && lightCard) {
      const isLight = this.currentTheme === 'light';
      darkCard.style.borderColor = isLight ? 'var(--border-subtle)' : 'var(--accent-emerald)';
      lightCard.style.borderColor = isLight ? 'var(--accent-emerald)' : 'var(--border-subtle)';
      if (darkBadge) darkBadge.style.display = isLight ? 'none' : 'inline-block';
      if (lightBadge) lightBadge.style.display = isLight ? 'inline-block' : 'none';
    }
  }

  // --------------------------------------------------------------------------
  // Notifications & Modal Management
  // --------------------------------------------------------------------------
  showToast(message, type = 'info') {
    const container = document.getElementById('toastContainer');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        ${type === 'success' ? '<polyline points="20 6 9 17 4 12"/>' : '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>'}
      </svg>
      <span>${message}</span>
    `;

    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(10px)';
      toast.style.transition = 'all 0.25s';
      setTimeout(() => toast.remove(), 250);
    }, 3200);
  }

  openExternalLink(url) {
    if (window.electronAPI && window.electronAPI.system && window.electronAPI.system.openExternal) {
      window.electronAPI.system.openExternal(url);
    } else {
      window.open(url, '_blank');
    }
  }

  closeAllModals() {
    document.querySelectorAll('.modal-overlay').forEach((m) => m.classList.remove('active'));
  }

  closeModal(modalId) {
    const m = document.getElementById(modalId);
    if (m) m.classList.remove('active');
  }

  openModal(modalId) {
    const m = document.getElementById(modalId);
    if (m) m.classList.add('active');
  }

  confirmDialog({
    title = 'Confirm Action',
    message = 'Are you sure you want to proceed?',
    details = '',
    confirmText = 'Confirm',
    cancelText = 'Cancel',
    type = 'primary'
  } = {}) {
    return new Promise((resolve) => {
      const modal = document.getElementById('modalGenericConfirm');
      if (!modal) {
        resolve(window.confirm(`${title}\n\n${message}`));
        return;
      }

      const titleEl = document.getElementById('genericConfirmTitle');
      const msgEl = document.getElementById('genericConfirmMessage');
      const detEl = document.getElementById('genericConfirmDetails');
      const iconCircle = document.getElementById('genericConfirmIconCircle');
      const okBtn = document.getElementById('genericConfirmOkBtn');
      const cancelBtn = document.getElementById('genericConfirmCancelBtn');

      if (titleEl) titleEl.textContent = title;
      if (msgEl) msgEl.textContent = message;

      if (detEl) {
        if (details) {
          detEl.innerHTML = details;
          detEl.style.display = 'block';
        } else {
          detEl.style.display = 'none';
        }
      }

      if (cancelBtn) cancelBtn.textContent = cancelText;
      if (okBtn) {
        okBtn.textContent = confirmText;
        if (type === 'danger') {
          okBtn.style.background = '#DC2626';
          okBtn.style.color = '#FFFFFF';
          okBtn.style.boxShadow = '0 2px 8px rgba(220, 38, 38, 0.25)';
          if (iconCircle) {
            iconCircle.className = 'dialog-icon-circle red';
            iconCircle.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>';
          }
        } else if (type === 'success') {
          okBtn.style.background = '#10B981';
          okBtn.style.color = '#FFFFFF';
          okBtn.style.boxShadow = '0 2px 8px rgba(16, 185, 129, 0.25)';
          if (iconCircle) {
            iconCircle.className = 'dialog-icon-circle green';
            iconCircle.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>';
          }
        } else if (type === 'warning') {
          okBtn.style.background = '#D97706';
          okBtn.style.color = '#FFFFFF';
          okBtn.style.boxShadow = '0 2px 8px rgba(217, 119, 6, 0.25)';
          if (iconCircle) {
            iconCircle.className = 'dialog-icon-circle amber';
            iconCircle.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>';
          }
        } else {
          okBtn.style.background = '#2563EB';
          okBtn.style.color = '#FFFFFF';
          okBtn.style.boxShadow = '0 2px 8px rgba(37, 99, 235, 0.25)';
          if (iconCircle) {
            iconCircle.className = 'dialog-icon-circle blue';
            iconCircle.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>';
          }
        }
      }

      // Clone buttons to strip old listeners
      const newOkBtn = okBtn.cloneNode(true);
      const newCancelBtn = cancelBtn.cloneNode(true);
      okBtn.parentNode.replaceChild(newOkBtn, okBtn);
      cancelBtn.parentNode.replaceChild(newCancelBtn, cancelBtn);

      const cleanup = (val) => {
        window.removeEventListener('keydown', onKey);
        this.closeModal('modalGenericConfirm');
        resolve(val);
      };

      const onKey = (e) => {
        if (e.key === 'Escape') cleanup(false);
        if (e.key === 'Enter') cleanup(true);
      };

      newOkBtn.addEventListener('click', () => cleanup(true));
      newCancelBtn.addEventListener('click', () => cleanup(false));
      window.addEventListener('keydown', onKey);

      this.openModal('modalGenericConfirm');
    });
  }

  // --------------------------------------------------------------------------
  // Planters Cache
  // --------------------------------------------------------------------------
  async loadPlanters() {
    const res = await window.electronAPI.db.query('SELECT * FROM owners WHERE is_active = 1 ORDER BY name ASC');
    if (res.success) {
      this.planters = res.data || [];
      const badge = document.getElementById('navPlantersCount');
      if (badge) badge.innerText = String(this.planters.length);

      const sel = document.getElementById('mAdvPlanterSelect');
      if (sel) {
        sel.innerHTML = this.planters
          .map((p) => `<option value="${p.id}">${p.name} ${p.code ? `(#${p.code})` : ''} - ${p.village || 'Estate'}</option>`)
          .join('');
      }
    }
  }

  // --------------------------------------------------------------------------
  // Thermal Printing & Receipt Simulator
  // --------------------------------------------------------------------------
  previewAndPrintReceipt(receiptData) {
    this.activeReceiptData = receiptData;
    const config = {
      agentName: this.settings.agent_name || 'LEAF LEDGER PRO',
      agentLocation: this.settings.agent_contact || '',
      width: this.settings.printer_width || '58mm',
    };

    const container = document.getElementById('receiptPaperContainer');
    if (container) {
      container.innerHTML = `
        <div style="text-align: center; border-bottom: 1px dashed #444; padding-bottom: 6px; margin-bottom: 6px;">
          <div style="font-weight: 900; font-size: 14px;">${config.agentName}</div>
          ${config.agentLocation ? `<div style="font-size: 10px; color: #555;">${config.agentLocation}</div>` : ''}
          <div style="font-size: 9px; margin-top: 3px;">GREEN LEAF INTAKE</div>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 11px;">
          <span>Date: ${receiptData.date}</span>
          <span>${receiptData.time}</span>
        </div>
        <div style="font-size: 11px; margin-top: 2px;">Receipt: #${String(receiptData.id).slice(-8).toUpperCase()}</div>
        <div style="border-top: 1px dashed #444; margin: 5px 0;"></div>
        <div style="font-weight: 700; font-size: 13px;">${receiptData.planterName} ${receiptData.planterCode ? `(#${receiptData.planterCode})` : ''}</div>
        <div style="border-top: 1px dashed #444; margin: 5px 0;"></div>
        <div style="display: flex; justify-content: space-between; font-size: 11px;">
          <span>Gross Weight:</span>
          <span>${Number(receiptData.grossWeight).toFixed(2)} kg</span>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 11px;">
          <span>Total Deductions:</span>
          <span>-${(Number(receiptData.bagDeduction || 0) + Number(receiptData.waterDeduction || 0)).toFixed(2)} kg</span>
        </div>
        <div style="border-top: 2px solid #000; margin: 6px 0;"></div>
        <div style="display: flex; justify-content: space-between; font-size: 14px; font-weight: 900;">
          <span>NET WEIGHT:</span>
          <span>${Number(receiptData.netWeight).toFixed(2)} KG</span>
        </div>
        ${receiptData.rate > 0 ? `
        <div style="display: flex; justify-content: space-between; font-size: 12px; margin-top: 4px;">
          <span>Rate / Kg:</span>
          <span>₹ ${Number(receiptData.rate).toFixed(2)}</span>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 13px; font-weight: 800; margin-top: 2px;">
          <span>Est. Payout:</span>
          <span>₹ ${Number(receiptData.totalAmount).toFixed(2)}</span>
        </div>` : ''}
        ${receiptData.notes ? `
        <div style="border-top: 1px dashed #444; margin: 6px 0 4px 0;"></div>
        <div style="font-size: 10px; color: #333; font-style: italic; line-height: 1.3;">
          ${receiptData.notes}
        </div>` : ''}
        <div style="border-top: 1px dashed #444; margin-top: 8px; padding-top: 6px; text-align: center; font-size: 9px; color: #555;">
          Verified Digital Entry &bull; Leaf Ledger Pro
        </div>
      `;
    }

    const printBtn = document.getElementById('modalReceiptPrintBtn');
    if (printBtn) {
      printBtn.onclick = () => {
        window.electronAPI.printer.printReceipt(this.activeReceiptData, config);
        this.closeModal('modalReceipt');
      };
    }

    if (this.settings.auto_print === '1') {
      window.electronAPI.printer.printReceipt(this.activeReceiptData, config);
    } else {
      this.openModal('modalReceipt');
    }
  }

  showDocumentPreview({ title, subtitle, html, defaultFilename }) {
    const titleEl = document.getElementById('docPreviewModalTitle');
    const subEl = document.getElementById('docPreviewModalSubtitle');
    const frame = document.getElementById('docPreviewFrame');
    const printBtn = document.getElementById('docPreviewPrintBtn');
    const exportPdfBtn = document.getElementById('docPreviewExportPdfBtn');

    if (titleEl && title) titleEl.innerText = title;
    if (subEl && subtitle) subEl.innerText = subtitle;
    if (frame) {
      frame.srcdoc = html;
    }

    if (printBtn) {
      printBtn.onclick = async () => {
        try {
          await window.electronAPI.printer.printHtml(html);
          this.showToast('Document sent to printer!', 'success');
        } catch (e) {
          this.showToast(`Print failed: ${e.message}`, 'error');
        }
      };
    }

    if (exportPdfBtn) {
      exportPdfBtn.onclick = async () => {
        try {
          const res = await window.electronAPI.printer.exportPdf(html, defaultFilename || 'Procurement_Statement.pdf');
          if (res?.success) {
            this.showToast('PDF saved and opened successfully.', 'success');
          } else if (res?.canceled) {
            this.showToast('Export cancelled.', 'info');
          } else {
            this.showToast(`Export error: ${res?.error || 'Failed to save PDF'}`, 'error');
          }
        } catch (e) {
          this.showToast(`Export failed: ${e.message}`, 'error');
        }
      };
    }

    this.openModal('modalDocPreview');
  }

  reprintCollection(c) {
    const receiptData = {
      id: c.id,
      date: c.date,
      time: new Date(c.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }),
      planterName: c.planter_name,
      planterCode: c.planter_code,
      grossWeight: c.gross_weight_kg,
      bagDeduction: c.bag_weight_kg,
      waterDeduction: 0,
      netWeight: c.net_weight_kg,
      rate: c.rate_per_kg,
      totalAmount: c.amount,
      collectorName: c.collector_name,
    };
    this.previewAndPrintReceipt(receiptData);
  }

  // --------------------------------------------------------------------------
  // Dynamic NPCI UPI QR Code Modal & Instant Payment Helper
  // --------------------------------------------------------------------------
  async copyToClipboard(text, successMsg = 'Copied to clipboard!') {
    if (!text) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      this.showToast(successMsg, 'success');
    } catch (e) {
      console.warn('Clipboard write failed:', e);
      this.showToast('Could not copy to clipboard', 'warning');
    }
  }

  copyCurrentUpiId() {
    const vpa = document.getElementById('upiQrVpaInput')?.value.trim();
    if (vpa) {
      this.copyToClipboard(vpa, `UPI ID copied: ${vpa}`);
    } else {
      this.showToast('No UPI ID entered to copy.', 'warning');
    }
  }

  toggleUpiEditInput() {
    const row = document.getElementById('upiQrEditRow');
    const btn = document.getElementById('upiQrEditToggleBtn');
    if (!row) return;
    const isHidden = row.style.display === 'none' || !row.style.display;
    row.style.display = isHidden ? 'flex' : 'none';
    if (btn) btn.innerText = isHidden ? 'Cancel' : 'Edit';
    if (isHidden) {
      document.getElementById('upiQrVpaInput')?.focus();
    }
  }

  usePhoneForUpiQr() {
    const phone = this.activeUpiQrState?.phone || '';
    const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);
    const vpaInput = document.getElementById('upiQrVpaInput');
    if (cleanPhone && cleanPhone.length === 10 && vpaInput) {
      vpaInput.value = `${cleanPhone}@upi`;
      vpaInput.dispatchEvent(new Event('input'));
      this.showToast(`Set UPI ID to ${cleanPhone}@upi`, 'info');
    } else {
      this.showToast('No valid 10-digit mobile number available for this payee.', 'warning');
    }
  }

  /**
   * Intelligently attaches/replaces any UPI extension (@ybl, @ibl, @paytm, @pnb, @sbi, etc.)
   * Works on alphabetical handles ("netrasarma"), mobile numbers, or prefixes.
   */
  applyUpiSuffix(targetInputId, suffix, phoneInputId = null) {
    const input = document.getElementById(targetInputId);
    if (!input) return;

    let currentVal = input.value.trim();
    let phoneVal = '';
    if (phoneInputId) {
      phoneVal = document.getElementById(phoneInputId)?.value.trim().replace(/\D/g, '').slice(-10) || '';
    } else if (this.activeUpiQrState?.phone) {
      phoneVal = String(this.activeUpiQrState.phone).replace(/\D/g, '').slice(-10);
    }

    // 1. If user typed a username or prefix (alphabetical or number, e.g. "netrasarma" or "9876543210@paytm")
    if (currentVal) {
      const base = currentVal.split('@')[0].trim();
      if (base) {
        input.value = `${base}${suffix}`;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        this.showToast(`Applied ${suffix}`, 'info');
        return;
      }
    }

    // 2. If input is empty but phone number exists, attach suffix to phone
    if (phoneVal && phoneVal.length === 10) {
      input.value = `${phoneVal}${suffix}`;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      this.showToast(`Applied ${suffix} to mobile number`, 'info');
      return;
    }

    // 3. If completely empty, place the suffix and place cursor at start
    input.value = suffix;
    input.focus();
    input.setSelectionRange(0, 0);
    this.showToast(`Type handle before ${suffix}`, 'info');
  }

  copyCurrentBankDetails() {
    const b = this.activeUpiQrState?.bankDetails;
    if (!b) return;
    const details = [
      `Bank: ${b.bankName || 'N/A'}`,
      `A/C No: ${b.accountNo || 'N/A'}`,
      `A/C Name: ${b.holderName || this.activeUpiQrState?.name || 'N/A'}`,
      `IFSC: ${b.ifsc || 'N/A'}`
    ].join('\n');
    this.copyToClipboard(details, 'Bank details copied to clipboard!');
  }

  async openUpiQrModal({
    upiId = '',
    name = '',
    amount = 0,
    note = '',
    phone = '',
    bankDetails = null,
    onPaid = null
  } = {}) {
    let currentVpa = (upiId || '').trim();
    const currentName = (name || '').trim();
    const currentAmt = Math.max(0, parseFloat(amount) || 0);
    const currentNote = (note || 'Tea Garden Settlement').trim();

    this.activeUpiQrState = {
      upiId: currentVpa,
      name: currentName,
      amount: currentAmt,
      note: currentNote,
      phone: phone,
      bankDetails: bankDetails,
      onPaid: onPaid
    };

    const modal = document.getElementById('modalUpiQr');
    if (!modal) {
      this.showToast('UPI QR modal not found', 'error');
      return;
    }

    const nameEl = document.getElementById('upiQrPayeeName');
    const noteEl = document.getElementById('upiQrNoteDisplay');
    const amtEl = document.getElementById('upiQrAmountDisplay');
    const imgEl = document.getElementById('upiQrCodeImage');
    const vpaDisplay = document.getElementById('upiQrVpaDisplay');
    const vpaInput = document.getElementById('upiQrVpaInput');
    const editRow = document.getElementById('upiQrEditRow');
    const editBtn = document.getElementById('upiQrEditToggleBtn');
    const utrInput = document.getElementById('upiQrUtrInput');
    const qrLoader = document.getElementById('upiQrLoader');
    const noVpaMsg = document.getElementById('upiQrNoVpaMsg');
    const bankSection = document.getElementById('upiQrBankSection');
    const bankSummary = document.getElementById('upiQrBankSummary');
    const confirmBtn = document.getElementById('upiQrConfirmBtn');

    if (nameEl) nameEl.textContent = currentName || 'Garden Planter';
    if (noteEl) noteEl.textContent = currentNote;
    if (amtEl) amtEl.textContent = `₹ ${currentAmt.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    if (vpaDisplay) vpaDisplay.textContent = currentVpa || 'No UPI ID';
    if (vpaInput) vpaInput.value = currentVpa;
    if (editRow) editRow.style.display = 'none';
    if (editBtn) editBtn.innerText = 'Edit';
    if (utrInput) utrInput.value = '';

    // Populate bank details strip if available
    if (bankSection && bankSummary) {
      if (bankDetails && (bankDetails.accountNo || bankDetails.ifsc)) {
        bankSection.style.display = 'block';
        bankSummary.innerHTML = `<span style="font-weight: 800; color: var(--accent-emerald-light); font-size: 10.5px; letter-spacing: 0.3px;">BANK:</span> <b>${bankDetails.bankName || 'Bank'}</b> • A/C <span class="mono">${bankDetails.accountNo || '—'}</span> • <span class="mono">${bankDetails.ifsc || ''}</span>`;
      } else {
        bankSection.style.display = 'none';
      }
    }

    const shieldEl = document.getElementById('upiQrCenterShield');

    // Function to render the QR code via Electron IPC
    const renderQr = async (vpaToUse) => {
      if (qrLoader) qrLoader.style.display = 'flex';
      if (imgEl) imgEl.style.display = 'none';
      if (shieldEl) shieldEl.style.display = 'none';
      if (noVpaMsg) noVpaMsg.style.display = 'none';
      if (vpaDisplay) vpaDisplay.textContent = vpaToUse || 'No UPI ID';

      try {
        if (!vpaToUse) {
          if (qrLoader) qrLoader.style.display = 'none';
          if (imgEl) imgEl.style.display = 'none';
          if (shieldEl) shieldEl.style.display = 'none';
          if (noVpaMsg) noVpaMsg.style.display = 'block';
          return;
        }

        const res = await window.electronAPI.payment.generateUpiQr({
          upiId: vpaToUse,
          name: currentName,
          amount: currentAmt,
          note: currentNote
        });

        const qrUrl = res?.qrDataUrl || res?.dataUrl;
        if (res?.success && qrUrl) {
          if (imgEl) {
            imgEl.src = qrUrl;
            imgEl.style.display = 'block';
          }
          if (shieldEl) shieldEl.style.display = 'flex';
        } else {
          throw new Error(res?.error || 'Failed to generate QR code');
        }
      } catch (err) {
        console.error('[UpiQr] Render error:', err);
        this.showToast(`QR generation failed: ${err.message}`, 'error');
      } finally {
        if (qrLoader) qrLoader.style.display = 'none';
      }
    };

    // Live update when modifying the UPI ID input
    if (vpaInput) {
      let debounceTimer = null;
      vpaInput.oninput = (e) => {
        const val = e.target.value.trim();
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          renderQr(val);
        }, 300);
      };
    }

    // Confirm button listener
    if (confirmBtn) {
      confirmBtn.onclick = () => {
        const finalVpa = vpaInput ? vpaInput.value.trim() : currentVpa;
        const utrVal = utrInput ? utrInput.value.trim() : '';

        this.closeModal('modalUpiQr');
        this.playUpiPaymentChime();

        if (typeof onPaid === 'function') {
          onPaid({
            upiId: finalVpa,
            amount: currentAmt,
            utr: utrVal,
            name: currentName,
            note: currentNote
          });
        }
      };
    }

    this.openModal('modalUpiQr');
    requestAnimationFrame(() => {
      renderQr(currentVpa);
    });
  }

  playUpiPaymentChime() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      // High-pitched 2-tone melodic chime (Fintech Merchant Soundbox tone)
      const osc1 = ctx.createOscillator();
      const gain1 = ctx.createGain();
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(587.33, now); // D5
      gain1.gain.setValueAtTime(0.15, now);
      gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.start(now);
      osc1.stop(now + 0.12);

      const osc2 = ctx.createOscillator();
      const gain2 = ctx.createGain();
      osc2.type = 'sine';
      osc2.frequency.setValueAtTime(880, now + 0.12); // A5
      gain2.gain.setValueAtTime(0.2, now + 0.12);
      gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.45);
      osc2.connect(gain2);
      gain2.connect(ctx.destination);
      osc2.start(now + 0.12);
      osc2.stop(now + 0.45);
    } catch (_) {}
  }

  // --------------------------------------------------------------------------
  // Settings & Cloud Sync
  // --------------------------------------------------------------------------
  async loadSettings() {
    try {
      this.machineId = (await window.electronAPI?.security?.getMachineId?.()) || '';

      const savedWidth = await window.electronAPI?.db?.getSetting?.('printer_width', '58mm');
      const savedName = await window.electronAPI?.db?.getSetting?.('agent_name', 'LEAF LEDGER PRO');
      const savedContact = await window.electronAPI?.db?.getSetting?.('agent_contact', 'Assam, India');
      const autoPrint = await window.electronAPI?.db?.getSetting?.('auto_print', '1');
      const cloudConfig = (await window.electronAPI?.sync?.getConfig?.()) || {};
      const cloudUrl = await window.electronAPI?.db?.getSetting?.('supabase_url', cloudConfig.url || '');
      const cloudKey = await window.electronAPI?.db?.getSetting?.('supabase_anon_key', cloudConfig.key || '');
      const savedTheme = await window.electronAPI?.db?.getSetting?.('app_theme', this.currentTheme);
      if (savedTheme && savedTheme !== this.currentTheme) {
        this.applyTheme(savedTheme);
      }

      this.settings = {
        printer_width: savedWidth || '58mm',
        agent_name: savedName || 'LEAF LEDGER PRO',
        agent_contact: savedContact || 'Assam, India',
        auto_print: autoPrint || '1',
        supabase_url: cloudUrl || '',
        supabase_anon_key: cloudKey || '',
        app_theme: this.currentTheme,
      };
    } catch (err) {
      console.warn('[AppRouter] loadSettings failed, using fallbacks:', err);
      this.settings = {
        printer_width: '58mm',
        agent_name: 'LEAF LEDGER PRO',
        agent_contact: 'Assam, India',
        auto_print: '1',
        supabase_url: '',
        supabase_anon_key: '',
        app_theme: this.currentTheme,
      };
    }
  }

  async checkLicenseStatus() {
    try {
      let status = {};
      try {
        status = await window.electronAPI.security.getLicenseStatus();
      } catch (e) {
        console.warn('License status error:', e);
      }
      const isActDb = (await window.electronAPI.db.getSetting('is_activated', '0')) === '1';
      const expiryDateDb = await window.electronAPI.db.getSetting('expiry_date', '');
      const isActivated = Boolean(status?.isActivated || isActDb);
      this.isActivated = isActivated;
      const rawExp = status?.expiryDate || expiryDateDb || '';

      const operatorRole = document.getElementById('licenseBadgeDisplay');
      if (operatorRole) {
        if (!isActivated) {
          operatorRole.innerText = 'Unlicensed';
          operatorRole.title = 'No active commercial license';
        } else {
          let expSnippet = '';
          if (rawExp) {
            const s = String(rawExp).trim().toLowerCase();
            if (s.includes('life')) {
              expSnippet = 'Lifetime';
            } else {
              const d = new Date(rawExp);
              if (!isNaN(d.getTime())) {
                const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
                expSnippet = `Exp: ${String(d.getDate()).padStart(2, '0')} ${months[d.getMonth()]} ${d.getFullYear()}`;
              }
            }
          }
          operatorRole.innerText = expSnippet ? `Pro • ${expSnippet}` : 'Enterprise • Pro';
          operatorRole.title = rawExp ? `Software License Valid Until: ${expSnippet || rawExp}` : 'Enterprise • Pro';
        }
      }
    } catch (e) {
      console.warn('[App] checkLicenseStatus err:', e);
    }
  }

  async triggerSync() {
    const dot = document.getElementById('syncDot');
    const text = document.getElementById('syncText');
    if (dot) dot.classList.add('syncing');
    if (text) text.innerText = 'Syncing...';

    try {
      const res = await window.electronAPI.sync.triggerSync();
      if (res.status === 'ok') {
        if (dot) dot.classList.remove('syncing');
        if (text) text.innerText = 'Synced';
        this.showToast(`Sync complete! Flushed ${res.flushed} offline records.`, 'success');
        await this.loadPlanters();
        if (this.currentView === 'dashboard' && window.dashboardModule) {
          window.dashboardModule.load();
        }
      } else {
        if (dot) dot.classList.remove('syncing');
        if (text) text.innerText = 'Offline';
      }
    } catch {
      if (dot) dot.classList.remove('syncing');
      if (text) text.innerText = 'Offline';
    }
  }

  // --------------------------------------------------------------------------
  // Enterprise Date & Procurement Season Context (Business Timezone: Asia/Kolkata)
  // --------------------------------------------------------------------------
  getBusinessYear() {
    try {
      const offsetMs = parseInt(localStorage.getItem('server_clock_offset_ms') || '0', 10) || 0;
      const targetDate = new Date(Date.now() + offsetMs);
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric'
      });
      const parts = formatter.formatToParts(targetDate);
      const yearPart = parts.find(p => p.type === 'year');
      if (yearPart && yearPart.value) {
        return parseInt(yearPart.value, 10);
      }
    } catch (_) {}
    return new Date().getFullYear();
  }

  async syncServerClock() {
    try {
      const config = await window.electronAPI?.sync?.getStatus?.();
      const url = config?.supabaseUrl || (await window.electronAPI?.db?.getSetting?.('supabase_url', ''));
      if (!url) return;
      const res = await fetch(`${url}/auth/v1/health`, { method: 'HEAD' });
      const dateHeader = res.headers.get('date');
      if (dateHeader) {
        const serverTime = new Date(dateHeader).getTime();
        const offset = serverTime - Date.now();
        if (Math.abs(offset) > 1000) {
          localStorage.setItem('server_clock_offset_ms', String(offset));
          console.log(`[App] Synced server clock offset: ${offset}ms`);
        }
      }
      // Recompute and refresh active season if the server clock check changed the year
      const verifiedYear = this.getBusinessYear();
      if (!this.activeSession || this.activeSession.year !== verifiedYear) {
        this.activeSession = { id: String(verifiedYear), name: String(verifiedYear), year: verifiedYear, is_active: 1 };
        this.sessions = [this.activeSession];
        this.updateSeasonUI();
      }
    } catch (_) {}
  }

  async initActiveSession() {
    try {
      this.syncServerClock().catch(() => {});
      const year = this.getBusinessYear();
      this.activeSession = { id: String(year), name: String(year), year: year, is_active: 1 };
      this.sessions = [this.activeSession];
      this.updateSeasonUI();
      return this.activeSession;
    } catch (e) {
      console.error('[App] initActiveSession error:', e);
      return null;
    }
  }

  updateSeasonUI() {
    const year = this.activeSession?.year || this.getBusinessYear();
    const nameEl = document.getElementById('topSeasonName');
    if (nameEl) {
      nameEl.innerText = `Season ${year}`;
    }

    const listEl = document.getElementById('topSeasonList');
    if (listEl) {
      listEl.innerHTML = `<div style="padding: 10px 12px; font-size: 11px; color: var(--text-muted);">Calendar Year ${year} (01 Jan – 31 Dec · IST)</div>`;
    }
  }

  toggleSeasonMenu(forceClose = false) {
    const container = document.getElementById('topSeasonContainer');
    const menu = document.getElementById('topSeasonDropdown');
    if (!container || !menu) return;

    if (forceClose || menu.style.display === 'block') {
      menu.style.display = 'none';
      container.classList.remove('open');
    } else {
      menu.style.display = 'block';
      container.classList.add('open');
    }
  }

  getSessionIdForDate(dateStr) {
    return null;
  }

  async getActiveSession(dateContext = null) {
    if (!this.activeSession) {
      await this.initActiveSession();
    }
    return this.activeSession;
  }

  async switchSession(sessionId) {
    this.toggleSeasonMenu(true);
    this.showToast(`Procurement seasons are automatic calendar years. Records are filtered by date.`, 'info');
  }

  async promptNewSeason() {
    this.toggleSeasonMenu(true);
    this.showToast(`Procurement seasons are automatic calendar years (Jan 1 – Dec 31). No manual creation needed.`, 'info');
  }

  // --------------------------------------------------------------------------
  // Smart Dynamic Version Management
  // Reads version once from Electron package.json and injects across all screens
  // --------------------------------------------------------------------------
  async getAppVersion() {
    if (this._appVersion) return this._appVersion;
    try {
      if (window.electronAPI?.system?.getAppVersion) {
        this._appVersion = await window.electronAPI.system.getAppVersion();
      }
    } catch (_) {}
    this._appVersion = this._appVersion || '1.1.1';
    return this._appVersion;
  }

  async updateVersionDisplays(root = document) {
    const ver = await this.getAppVersion();
    const scope = root && root.querySelectorAll ? root : document;

    // 1. Update any element with [data-app-version] or .app-version-text
    scope.querySelectorAll('[data-app-version], .app-version-text').forEach((el) => {
      const template = el.getAttribute('data-app-version');
      if (template && template.includes('{version}')) {
        el.textContent = template.replace('{version}', ver);
      } else {
        el.textContent = `v${ver}`;
      }
    });

    // 2. Automatically update known global badge locations
    const loginBadge = document.getElementById('loginAppVersionBadge');
    if (loginBadge) {
      loginBadge.textContent = `v${ver} Enterprise`;
    }

    const licenseBadge = document.getElementById('licenseBadgeDisplay');
    if (licenseBadge && (!licenseBadge.dataset.customLicense || licenseBadge.textContent.includes('v'))) {
      licenseBadge.textContent = `v${ver} Enterprise`;
    }

    const versionSub = document.getElementById('softwareVersionSubtitle');
    if (versionSub) {
      versionSub.textContent = `You are running Leaf Ledger Pro v${ver}`;
    }
  }

  // --------------------------------------------------------------------------
  // Signature Titan Organic Leaf Empty State & Floating Loader Components
  // Exact visual & animation parity with Leaf Ledger Pro Web & Mobile Suite
  // --------------------------------------------------------------------------
  getEmptyStateHtml({
    title = 'No Records Found',
    message = 'No recordings found for this selection.',
    actionHtml = ''
  } = {}) {
    const leafPath = "M272 96c-78.6 0-145.1 51.5-167.7 122.5c33.6-17 71.5-26.5 111.7-26.5l88 0c8.8 0 16 7.2 16 16s-7.2 16-16 16l-16 0-72 0s0 0 0 0c-16.6 0-32.7 1.9-48.3 5.4c-25.9 5.9-49.9 16.4-71.4 30.7c0 0 0 0 0 0C38.3 298.8 0 364.9 0 440l0 16c0 13.3 10.7 24 24 24s24-10.7 24-24l0-16c0-48.7 20.7-92.5 53.8-123.2C121.6 392.3 190.3 448 272 448l1 0c132.1-.7 239-130.9 239-291.4c0-42.6-7.5-83.1-21.1-119.6c-2.6-6.9-12.7-6.6-16.2-.1C455.9 72.1 418.7 96 376 96L272 96z";

    return `
      <div class="titan-empty-state tea-empty-state">
        <div class="titan-empty-cluster tea-leaf-cluster">
          <svg class="titan-empty-main-leaf tea-leaf-primary" viewBox="0 0 512 512" fill="currentColor">
            <path d="${leafPath}"/>
          </svg>
          <svg class="titan-empty-sub-leaf tea-leaf-secondary" viewBox="0 0 512 512" fill="currentColor">
            <path d="${leafPath}"/>
          </svg>
        </div>
        <h3 class="titan-empty-title tea-empty-title">${title}</h3>
        <p class="titan-empty-desc tea-empty-desc">${message}</p>
        ${actionHtml ? `<div class="titan-empty-action tea-empty-action">${actionHtml}</div>` : ''}
      </div>
    `;
  }

  getEmptyStateTableRow(colspan = 8, options = {}) {
    return `
      <tr>
        <td colspan="${colspan}" style="padding: 10px 0; border: none; background: transparent;">
          ${this.getEmptyStateHtml(options)}
        </td>
      </tr>
    `;
  }

  renderEmptyState(container, options = {}) {
    const el = typeof container === 'string' ? document.getElementById(container) : container;
    if (el) el.innerHTML = this.getEmptyStateHtml(options);
  }

  getLoadingStateHtml(message = 'Synchronizing Data...', subMessage = 'Please wait a moment') {
    const leafPath = "M272 96c-78.6 0-145.1 51.5-167.7 122.5c33.6-17 71.5-26.5 111.7-26.5l88 0c8.8 0 16 7.2 16 16s-7.2 16-16 16l-16 0-72 0s0 0 0 0c-16.6 0-32.7 1.9-48.3 5.4c-25.9 5.9-49.9 16.4-71.4 30.7c0 0 0 0 0 0C38.3 298.8 0 364.9 0 440l0 16c0 13.3 10.7 24 24 24s24-10.7 24-24l0-16c0-48.7 20.7-92.5 53.8-123.2C121.6 392.3 190.3 448 272 448l1 0c132.1-.7 239-130.9 239-291.4c0-42.6-7.5-83.1-21.1-119.6c-2.6-6.9-12.7-6.6-16.2-.1C455.9 72.1 418.7 96 376 96L272 96z";

    return `
      <div class="titan-leaf-loader tea-loading-state">
        <div class="titan-leaf-float-wrap">
          <svg class="titan-leaf-icon" viewBox="0 0 512 512" fill="currentColor">
            <path d="${leafPath}"/>
          </svg>
          <svg class="titan-leaf-sub-icon" viewBox="0 0 512 512" fill="currentColor">
            <path d="${leafPath}"/>
          </svg>
        </div>
        <div class="titan-leaf-shadow"></div>
        <div class="titan-leaf-loader-text">${message}</div>
        ${subMessage ? `<div class="titan-leaf-loader-sub">${subMessage}</div>` : ''}
      </div>
    `;
  }

  getLoadingStateTableRow(colspan = 8, message = 'Synchronizing Data...', subMessage = '') {
    return `
      <tr>
        <td colspan="${colspan}" style="padding: 10px 0; border: none; background: transparent;">
          ${this.getLoadingStateHtml(message, subMessage)}
        </td>
      </tr>
    `;
  }

  renderLoadingState(container, message = 'Synchronizing Data...', subMessage = '') {
    const el = typeof container === 'string' ? document.getElementById(container) : container;
    if (el) el.innerHTML = this.getLoadingStateHtml(message, subMessage);
  }
}

// Instantiate global app router
const app = new AppRouter();
window.app = app;

// Global helper attachments matching web and mobile parity
window.getEmptyStateHtml = (opts) => app.getEmptyStateHtml(opts);
window.getEmptyStateTableRow = (cs, opts) => app.getEmptyStateTableRow(cs, opts);
window.renderEmptyState = (c, opts) => app.renderEmptyState(c, opts);

window.getLoadingStateHtml = (msg, sub) => app.getLoadingStateHtml(msg, sub);
window.getLoadingStateTableRow = (cs, msg, sub) => app.getLoadingStateTableRow(cs, msg, sub);
window.renderLoadingState = (c, msg, sub) => app.renderLoadingState(c, msg, sub);

window.getLeafLoaderHtml = (msg, sub) => app.getLoadingStateHtml(msg, sub);
window.renderLeafLoader = (c, msg, sub) => app.renderLoadingState(c, msg, sub);
