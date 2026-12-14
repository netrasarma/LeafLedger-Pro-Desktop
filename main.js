/**
 * Leaf Ledger Pro - Enterprise Electron Desktop Suite
 * Main Process Controller
 */

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const https = require('node:https');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { LocalDatabase } = require('./database');
const { SafeVault, LicenseManager, getMachineId } = require('./security');
const { SyncEngine } = require('./sync');
const { ReceiptPrinter } = require('./printer');
const QRCode = require('qrcode');

let mainWindow = null;
let splashWindow = null;
let splashFinished = false;
let db = null;
let vault = null;
let licenseMgr = null;
let syncEngine = null;
const secrets = require('./secrets');

const DEFAULT_SUPABASE_URL = secrets.SUPABASE_URL;
const DEFAULT_SUPABASE_KEY = secrets.SUPABASE_KEY;

function transitionFromSplash() {
  if (splashFinished) return;
  splashFinished = true;

  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close();
    splashWindow = null;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }
}

function getAppIcon() {
  const icoPath = path.join(__dirname, 'assets', 'icon.ico');
  const pngPath = path.join(__dirname, 'assets', 'icon.png');
  const fallbackPng = path.join(__dirname, 'assets', 'logo_new.png');
  if (process.platform === 'win32' && fs.existsSync(icoPath)) {
    return icoPath;
  }
  if (fs.existsSync(pngPath)) {
    return pngPath;
  }
  if (fs.existsSync(fallbackPng)) {
    return fallbackPng;
  }
  return undefined;
}

function createSplashWindow() {
  const splashVideoPath = path.join(__dirname, 'video.mp4');
  if (!fs.existsSync(splashVideoPath)) {
    splashFinished = true;
    return;
  }

  splashFinished = false;
  splashWindow = new BrowserWindow({
    width: 960,
    height: 540,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    center: true,
    alwaysOnTop: true,
    hasShadow: true,
    show: false,
    icon: getAppIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  splashWindow.loadFile(path.join(__dirname, 'splash.html'));

  splashWindow.once('ready-to-show', () => {
    if (splashWindow && !splashWindow.isDestroyed()) {
      splashWindow.show();
    }
  });

  splashWindow.on('closed', () => {
    splashWindow = null;
    transitionFromSplash();
  });

  setupRuntimeSecurity(splashWindow);

  // Failsafe timer (8.5s)
  setTimeout(() => {
    transitionFromSplash();
  }, 8500);
}

function setupRuntimeSecurity(win, allowDevTools = false) {
  if (!win || win.isDestroyed()) return;

  const isProd = app.isPackaged || process.env.NODE_ENV === 'production';

  // Production anti-tampering: block DevTools, context menu inspection & dev shortcuts
  if (isProd && !allowDevTools) {
    win.webContents.on('devtools-opened', () => {
      win.webContents.closeDevTools();
    });

    win.webContents.on('context-menu', (e) => {
      e.preventDefault();
    });

    win.webContents.on('before-input-event', (event, input) => {
      const isCmdOrCtrl = input.control || input.meta;
      const isShift = input.shift;
      const key = (input.key || '').toLowerCase();

      // Block F12
      if (key === 'f12') {
        event.preventDefault();
        return;
      }

      // Block Ctrl+Shift+I, Ctrl+Shift+J, Ctrl+Shift+C
      if (isCmdOrCtrl && isShift && (key === 'i' || key === 'j' || key === 'c')) {
        event.preventDefault();
        return;
      }

      // Block Ctrl+U (view source)
      if (isCmdOrCtrl && key === 'u') {
        event.preventDefault();
        return;
      }

      // Block Ctrl+R / F5 (reload) in production
      if (key === 'f5' || (isCmdOrCtrl && key === 'r')) {
        event.preventDefault();
        return;
      }
    });
  }

  // Navigation & External URL Guard (enforced in both dev and production)
  win.webContents.on('will-navigate', (event, navigationUrl) => {
    try {
      const parsed = new URL(navigationUrl);
      if (parsed.protocol !== 'file:') {
        event.preventDefault();
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          shell.openExternal(navigationUrl);
        }
      }
    } catch {
      event.preventDefault();
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        shell.openExternal(url);
      }
    } catch (_) {}
    return { action: 'deny' };
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1120,
    minHeight: 680,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#ffffff',
    show: false,
    icon: getAppIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.setMinimumSize(1120, 680);

  setupRuntimeSecurity(mainWindow);

  // Prevent decreasing window size below desktop threshold (e.g. via mouse drag or OS tiling)
  mainWindow.on('will-resize', (e, newBounds) => {
    if (newBounds.width < 1120 || newBounds.height < 680) {
      e.preventDefault();
    }
  });

  mainWindow.on('resize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const [w, h] = mainWindow.getSize();
    if (w < 1120 || h < 680) {
      mainWindow.setSize(Math.max(w, 1120), Math.max(h, 680));
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('minimize', () => {
    if (syncEngine && syncEngine.pauseBackgroundSync) {
      syncEngine.pauseBackgroundSync();
    }
  });

  mainWindow.on('restore', () => {
    if (syncEngine && syncEngine.resumeBackgroundSync) {
      syncEngine.resumeBackgroundSync();
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (splashFinished || !splashWindow) {
      mainWindow.show();
    }
  });

  mainWindow.webContents.once('did-finish-load', async () => {
    try {
      await syncEngine.autoRestoreSession();
      setTimeout(() => syncEngine.runFullSync(false), 800);
    } catch (_) {}
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function initServices() {
  const dataDir = path.join(app.getPath('userData'), 'LLP_Enterprise');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  // 1. Initialize SQLite
  db = new LocalDatabase(dataDir);

  // 2. Initialize SafeVault
  vault = new SafeVault(dataDir);

  // 3. Initialize Cloud Sync
  const savedUrl = db.getSetting('supabase_url', DEFAULT_SUPABASE_URL);
  const savedKey = db.getSetting('supabase_anon_key', DEFAULT_SUPABASE_KEY);
  syncEngine = new SyncEngine(db, savedUrl, savedKey);

  // Wire syncEngine events to the renderer
  syncEngine.on('data-changed', (info) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('sync:data-changed', info);
    }
  });

  syncEngine.on('status-changed', (status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('sync:status-changed', status);
    }
  });

  syncEngine.on('action-needed', (info) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('sync:action-needed', info);
    }
  });

  // Restore session and connect real-time
  syncEngine.autoRestoreSession().catch((e) => console.warn('[Main] autoRestoreSession error:', e.message));

  // 4. Initialize License Manager
  licenseMgr = new LicenseManager(vault, syncEngine.client, db);
}



function registerIpcHandlers() {
  // --- Database IPC (with sender validation) ---
  ipcMain.handle('db:query', async (event, { sql, params }) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
      return { success: false, error: 'Unauthorized IPC sender' };
    }
    try {
      return { success: true, data: db.query(sql, params || []) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('db:getOne', async (event, { sql, params }) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
      return { success: false, error: 'Unauthorized IPC sender' };
    }
    try {
      return { success: true, data: db.getOne(sql, params || []) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('db:run', async (event, { sql, params }) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) {
      return { success: false, error: 'Unauthorized IPC sender' };
    }
    try {
      return { success: true, data: db.run(sql, params || []) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('db:getSetting', async (_, { key, defaultValue }) => {
    return db.getSetting(key, defaultValue);
  });

  ipcMain.handle('db:setSetting', async (_, { key, value }) => {
    db.setSetting(key, value);
    return true;
  });

  ipcMain.handle('db:queueMutation', async (_, { tableName, action, payload }) => {
    db.queueMutation(tableName, action, payload);
    return true;
  });

  // --- Collections & Monthly Rate Manager IPC ---
  ipcMain.handle('collections:getMonthlySummary', async (_, { month, year }) => {
    try {
      return { success: true, data: db.getMonthlyCollectionSummary(month, year) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('collections:updateDailyBulk', async (_, { dateStr, rate, waterPct }) => {
    try {
      return { success: true, data: db.updateDailyBulk(dateStr, rate, waterPct) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle('collections:updateRangeBulk', async (_, { month, year, fromDay, toDay, rate, waterPct, excludeSundays }) => {
    try {
      return { success: true, data: db.updateRangeBulk(month, year, fromDay, toDay, rate, waterPct, excludeSundays) };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // --- Security & Licensing IPC ---
  ipcMain.handle('security:getMachineId', async () => {
    return getMachineId();
  });

  ipcMain.handle('security:validateLicense', async (_, { licenseKey }) => {
    return await licenseMgr.validateKey(licenseKey);
  });

  ipcMain.handle('security:getLicenseStatus', async () => {
    return licenseMgr.getStatus();
  });

  ipcMain.handle('security:deactivateLicense', async () => {
    return licenseMgr.deactivate();
  });

  ipcMain.handle('security:vaultGet', async (_, { key }) => {
    return vault.get(key);
  });

  ipcMain.handle('security:vaultSet', async (_, { key, value }) => {
    vault.set(key, value);
    return true;
  });

  // --- Thermal Printing IPC ---
  ipcMain.handle('printer:getPrinters', async () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return [];
      return await mainWindow.webContents.getPrintersAsync();
    } catch (e) {
      return [];
    }
  });

  ipcMain.handle('printer:printReceipt', async (_, { receiptData, config }) => {
    let printWindow = null;
    try {
      const receiptHtml = ReceiptPrinter.generateReceiptHtml(receiptData, config || {});
      printWindow = new BrowserWindow({
        width: 380,
        height: 800,
        show: false,
        webPreferences: { nodeIntegration: false, contextIsolation: true },
      });

      // Wait for the page to fully load before printing
      await new Promise((resolve, reject) => {
        printWindow.webContents.once('did-finish-load', resolve);
        printWindow.webContents.once('did-fail-load', reject);
        printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(receiptHtml)}`);
      });

      // Extra settle time for fonts, layout geometry, and print driver
      await new Promise(r => setTimeout(r, 600));

      return new Promise((resolve) => {
        const printOptions = {
          silent: Boolean(config?.silent),
          printBackground: true,
          pageSize: config?.pageSize || { width: 80000, height: 297000 }, // 80mm thermal
          margins: { marginType: 'none' }
        };

        if (config?.printerName) {
          printOptions.deviceName = config.printerName;
        }

        printWindow.webContents.print(printOptions, (success, failureReason) => {
          if (printWindow && !printWindow.isDestroyed()) {
            printWindow.close();
            printWindow = null;
          }
          if (success) {
            resolve({ success: true });
          } else {
            console.error('[Print] Failed:', failureReason);
            resolve({ success: false, error: failureReason });
          }
        });
      });
    } catch (err) {
      if (printWindow && !printWindow.isDestroyed()) {
        printWindow.close();
      }
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('printer:printHtml', async (_, { html, config }) => {
    let printWindow = null;
    try {
      printWindow = new BrowserWindow({
        width: 800,
        height: 1000,
        show: false,
        webPreferences: { nodeIntegration: false, contextIsolation: true },
      });

      // Wait for full load before printing
      await new Promise((resolve, reject) => {
        printWindow.webContents.once('did-finish-load', resolve);
        printWindow.webContents.once('did-fail-load', reject);
        printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      });

      // Settle delay for layout engine
      await new Promise(r => setTimeout(r, 600));

      return new Promise((resolve) => {
        const printOptions = {
          silent: false,
          printBackground: true,
          pageSize: config?.pageSize || 'A4',
          margins: { marginType: 'printableArea' }
        };
        if (config?.printerName) printOptions.deviceName = config.printerName;

        printWindow.webContents.print(printOptions, (success, reason) => {
          if (printWindow && !printWindow.isDestroyed()) {
            printWindow.close();
            printWindow = null;
          }
          resolve({ success, error: reason });
        });
      });
    } catch (err) {
      if (printWindow && !printWindow.isDestroyed()) printWindow.close();
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('printer:exportPdf', async (_, { html, defaultFilename }) => {
    try {
      const printWindow = new BrowserWindow({
        show: false,
        webPreferences: { nodeIntegration: false, contextIsolation: true },
      });
      await printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);

      // Allow DOM and fonts to settle
      await new Promise(r => setTimeout(r, 400));

      const pdfBuffer = await printWindow.webContents.printToPDF({
        margins: { top: 0.3, bottom: 0.3, left: 0.3, right: 0.3 },
        pageSize: 'A4',
        printBackground: true,
      });
      printWindow.close();

      const { filePath, canceled } = await dialog.showSaveDialog({
        title: 'Export Rates Audit Report as PDF',
        defaultPath: defaultFilename || 'Rates_Audit_Report.pdf',
        filters: [{ name: 'PDF Documents', extensions: ['pdf'] }],
      });

      if (canceled || !filePath) {
        return { success: false, canceled: true };
      }

      fs.writeFileSync(filePath, pdfBuffer);
      shell.openPath(filePath);
      return { success: true, filePath };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  // --- Cloud Sync IPC ---
  ipcMain.handle('sync:triggerSync', async () => {
    return await syncEngine.runFullSync(false);
  });

  ipcMain.handle('sync:smartSync', async (_, { tableName }) => {
    syncEngine.smartSync(tableName);
    return true;
  });

  ipcMain.handle('sync:testConnection', async () => {
    return await syncEngine.testConnection();
  });

  ipcMain.handle('sync:configure', async (_, { url, key }) => {
    db.setSetting('supabase_url', url);
    db.setSetting('supabase_anon_key', key);
    syncEngine.initClient(url, key);
    licenseMgr.setClient(syncEngine.client);
    return true;
  });

  ipcMain.handle('sync:getMobileAppInfo', async () => {
    if (!syncEngine) return { url: 'https://drive.google.com/uc?export=download&id=1VXKZ0t7IMsevOAA1uBytAJqmuAKTO62E', version: '2.0.7', source: 'default' };
    return await syncEngine.getMobileAppDownloadInfo();
  });

  ipcMain.handle('sync:getConfig', () => {
    return {
      url: db ? db.getSetting('supabase_url', DEFAULT_SUPABASE_URL) : DEFAULT_SUPABASE_URL,
      key: db ? db.getSetting('supabase_anon_key', DEFAULT_SUPABASE_KEY) : DEFAULT_SUPABASE_KEY,
    };
  });

  // --- Auth & Account IPC ---
  ipcMain.handle('auth:signIn', async (_, { phone, password }) => {
    const res = await syncEngine.signIn(phone, password);
    if (res && res.success && res.user && res.user.id) {
      db.switchUser(res.user.id);
      syncEngine.initRealtimeSubscription(res.user.id);
      syncEngine.startBackgroundSync(300000);
    }
    return res;
  });

  ipcMain.handle('auth:signUp', async (_, { bizName, phone, password }) => {
    return await syncEngine.signUp(bizName, phone, password);
  });

  ipcMain.handle('auth:checkMobileExists', async (_, { phone }) => {
    return await syncEngine.checkUserExists(phone);
  });

  ipcMain.handle('auth:checkActivation', async (_, { userId }) => {
    return await syncEngine.checkUserActivation(userId);
  });

  ipcMain.handle('auth:verifyActivationKey', async (_, { key, userId }) => {
    return await syncEngine.verifyActivationKey(key, userId);
  });

  ipcMain.handle('auth:getCurrentUser', async () => {
    const uid = db.getSetting('current_app_user_id', '');
    if (!uid) return null;
    const phone = db.getSetting('last_login_username', '');
    const name = db.getSetting('agent_name', '');
    const isAct = db.getSetting('is_activated', '0') === '1';
    return { id: uid, phone, name, isActivated: isAct };
  });

  ipcMain.handle('auth:signOut', async () => {
    db.setSetting('current_app_user_id', '');
    db.setSetting('sb_access_token', '');
    db.setSetting('sb_refresh_token', '');
    syncEngine.stopRealtimeSubscription();
    syncEngine.stopBackgroundSync();
    db.switchUser(null);
    return true;
  });

  // --- Window Control IPC ---
  ipcMain.handle('window:minimize', () => {
    if (mainWindow) mainWindow.minimize();
  });

  ipcMain.handle('window:maximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMain.handle('window:close', () => {
    if (mainWindow) mainWindow.close();
  });

  ipcMain.handle('window:isMaximized', () => {
    return mainWindow ? mainWindow.isMaximized() : false;
  });

  ipcMain.handle('window:setMode', (_, { mode }) => {
    if (!mainWindow) return;
    if (mode === 'auth') {
      mainWindow.setMinimumSize(1000, 680);
      const [w, h] = mainWindow.getSize();
      if (w < 1000 || h < 680) {
        mainWindow.setSize(1180, 750);
        mainWindow.center();
      }
      mainWindow.setResizable(true);
    } else {
      mainWindow.setMinimumSize(1120, 680);
      const [w, h] = mainWindow.getSize();
      if (w < 1120 || h < 680) {
        mainWindow.setSize(Math.max(w, 1120), Math.max(h, 680));
        mainWindow.center();
      }
      mainWindow.setResizable(true);
    }
  });

  // --- System & Export IPC ---
  ipcMain.handle('system:exportCsv', async (_, { filename, csvData }) => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: 'Export to CSV',
      defaultPath: filename || 'leaf_ledger_report.csv',
      filters: [{ name: 'CSV Files', extensions: ['csv'] }],
    });

    if (!canceled && filePath) {
      fs.writeFileSync(filePath, csvData, 'utf8');
      return { success: true, filePath };
    }
    return { success: false, canceled: true };
  });

  ipcMain.handle('system:getAppVersion', () => {
    return app.getVersion();
  });

  ipcMain.handle('system:openExternal', async (_, { url }) => {
    if (!url || typeof url !== 'string') return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        await shell.openExternal(url);
        return true;
      }
    } catch (_) {}
    return false;
  });

  // --- Dynamic UPI & QR Code Generation ---
  ipcMain.handle('payment:generateUpiQr', async (_, { upiId, name, amount, note }) => {
    try {
      if (!upiId) {
        return { success: false, error: 'UPI ID is required' };
      }
      const cleanUpi = String(upiId).trim();
      const cleanName = String(name || '').trim();
      const amtNum = parseFloat(amount);
      const amtStr = !isNaN(amtNum) && amtNum > 0 ? amtNum.toFixed(2) : '';

      // Detailed remark for UPI scanner (Google Pay / PhonePe / Paytm)
      let defaultNote = `LeafLedger - ${cleanName || 'Payee'}${amtStr ? ` - ${amtStr}` : ''}`;
      let cleanNote = String(note || defaultNote).replace(/[^\w\s\-\.\/]/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleanNote.length > 50) {
        cleanNote = cleanNote.substring(0, 50).trim();
      }

      // Standard NPCI UPI URI Specification with Transaction Note (tn)
      let upiUri = `upi://pay?pa=${encodeURIComponent(cleanUpi)}&pn=${encodeURIComponent(cleanName || 'Recipient')}&cu=INR`;
      if (amtStr) {
        upiUri += `&am=${amtStr}`;
      }
      if (cleanNote) {
        upiUri += `&tn=${encodeURIComponent(cleanNote)}`;
      }

      const dataUrl = await QRCode.toDataURL(upiUri, {
        errorCorrectionLevel: 'H',
        margin: 1,
        width: 380,
        color: {
          dark: '#091e3a',
          light: '#ffffff',
        },
      });

      return {
        success: true,
        uri: upiUri,
        dataUrl,
        qrDataUrl: dataUrl,
        upiId: cleanUpi,
        name: cleanName,
        amount: amtStr,
        note: cleanNote,
      };
    } catch (err) {
      console.error('Failed to generate UPI QR:', err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('payment:generateQrDataUrl', async (_, { text }) => {
    try {
      if (!text) return { success: false, error: 'Text is required' };
      const dataUrl = await QRCode.toDataURL(text, {
        errorCorrectionLevel: 'M',
        margin: 2,
        width: 300,
      });
      return { success: true, dataUrl };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // --- Splash Screen IPC ---
  ipcMain.handle('splash:finish', () => {
    transitionFromSplash();
    return true;
  });

  // --- Auto-Updater Engine IPC ---
  ipcMain.handle('updater:checkForUpdates', () => {
    checkForUpdates(true);
    return true;
  });

  ipcMain.handle('updater:startDownload', (_, { remoteVersion, downloadUrl }) => {
    startUpdateDownload(remoteVersion, downloadUrl);
    return true;
  });
}

function isNewerVersion(current, remote) {
  const cParts = (current || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  const rParts = (remote || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(cParts.length, rParts.length); i++) {
    const c = cParts[i] || 0;
    const r = rParts[i] || 0;
    if (r > c) return true;
    if (r < c) return false;
  }
  return false;
}

function downloadFile(url, destPath, onProgress, onComplete, onError) {
  const token = secrets.GITHUB_TOKEN;

  function requestUrl(targetUrl) {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (e) {
      return onError(new Error(`Invalid URL: ${targetUrl}`));
    }

    const proto = parsed.protocol === 'https:' ? https : http;
    const isGitHubApi = parsed.hostname === 'api.github.com';

    const headers = {
      'User-Agent': 'Leaf-Ledger-Pro-Desktop',
    };
    if (isGitHubApi) {
      headers['Accept'] = 'application/octet-stream';
      if (token) headers['Authorization'] = `Bearer ${token}`;
    }

    const req = proto.get(targetUrl, { headers }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return requestUrl(res.headers.location);
      }
      if (res.statusCode !== 200) {
        return onError(new Error(`Server responded with HTTP ${res.statusCode}`));
      }

      const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
      let downloadedBytes = 0;
      const file = fs.createWriteStream(destPath);

      res.on('data', (chunk) => {
        downloadedBytes += chunk.length;
        if (totalBytes > 0) {
          const percent = (downloadedBytes / totalBytes) * 100;
          onProgress({
            percent,
            downloadedMB: downloadedBytes / (1024 * 1024),
            totalMB: totalBytes / (1024 * 1024),
          });
        }
      });

      res.pipe(file);
      file.on('finish', () => {
        file.close(() => onComplete(destPath));
      });
    });

    req.on('error', (err) => {
      try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
      onError(err);
    });
  }

  requestUrl(url);
}

function startUpdateDownload(remoteVersion, downloadUrl) {
  if (!downloadUrl) return;

  const updateWindow = new BrowserWindow({
    width: 540,
    height: 250,
    parent: mainWindow,
    modal: true,
    frame: false,
    resizable: false,
    show: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    center: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  updateWindow.loadFile(path.join(__dirname, 'update.html'), {
    search: `version=${remoteVersion}`,
  });

  updateWindow.once('ready-to-show', () => {
    updateWindow.show();
    const tempFile = path.join(app.getPath('temp'), `LeafLedgerPro_Setup_${remoteVersion}.exe`);

    downloadFile(
      downloadUrl,
      tempFile,
      (progress) => {
        if (!updateWindow.isDestroyed()) {
          updateWindow.webContents.send('updater:progress', progress);
        }
      },
      (filePath) => {
        setTimeout(() => {
          try {
            const child = spawn(filePath, [], { detached: true, stdio: 'ignore' });
            child.unref();
          } catch (e) {
            console.error('[Updater] Failed to execute installer:', e);
          }
          app.exit(0);
        }, 1000);
      },
      (err) => {
        if (!updateWindow.isDestroyed()) updateWindow.close();
        dialog.showErrorBox('Update Download Failed', `Failed to download the update:\n${err.message}`);
      }
    );
  });
}

function checkForUpdates(isManual = false) {
  const currentVersion = app.getVersion();

  function promptUpdate(remoteVersion, downloadUrl, changelog) {
    const hasUpdate = isNewerVersion(currentVersion, remoteVersion);
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (hasUpdate || isManual) {
        mainWindow.webContents.send('updater:status', {
          status: hasUpdate ? 'update-available' : 'up-to-date',
          hasUpdate,
          currentVersion,
          remoteVersion: remoteVersion || currentVersion,
          downloadUrl: downloadUrl || '',
          changelog: changelog || '',
          isManual,
        });
      }
    }
  }

  // 1. Try Cloudflare Worker Gateway first (Zero-token client architecture)
  const defaultGateway = 'https://leafledger-update-gateway.officialnetrasarma.workers.dev';
  const gatewayUrl = (db ? db.getSetting('update_gateway_url', defaultGateway) : defaultGateway).trim();

  if (gatewayUrl) {
    try {
      const parsedGwy = new URL('/api/v1/desktop/latest', gatewayUrl);
      const proto = parsedGwy.protocol === 'https:' ? https : http;
      const gwyReq = proto.get(parsedGwy.toString(), { headers: { 'User-Agent': 'Leaf-Ledger-Pro-Desktop' } }, (res) => {
        if (res.statusCode === 200) {
          let body = '';
          res.on('data', c => { body += c; });
          res.on('end', () => {
            try {
              const info = JSON.parse(body);
              if (info.version && info.downloadUrl) {
                return promptUpdate(info.version, info.downloadUrl, info.changelog);
              }
            } catch (_) {}
            fallbackToGitHub();
          });
        } else {
          fallbackToGitHub();
        }
      });
      gwyReq.on('error', () => fallbackToGitHub());
      return;
    } catch (_) {
      fallbackToGitHub();
    }
  } else {
    fallbackToGitHub();
  }

  // 2. Fallback to Direct GitHub API (using XOR token in secrets.js)
  function fallbackToGitHub() {
    const token = secrets.GITHUB_TOKEN;
    const headers = {
      'User-Agent': 'Leaf-Ledger-Pro-Desktop',
      'Accept': 'application/vnd.github.v3+json',
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const options = {
      hostname: 'api.github.com',
      path: '/repos/netrasarma/LeafLedger-Pro-Desktop/releases/latest',
      headers,
    };

    https.get(options, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        if (res.statusCode === 200) {
          try {
            const release = JSON.parse(data);
            const remoteTag = release.tag_name || release.name || '';
            const remoteVersion = remoteTag.replace(/^v/, '');
            const exeAsset = (release.assets || []).find(a => a.name.endsWith('.exe')) || release.assets?.[0];
            const downloadUrl = (exeAsset && exeAsset.url) ? exeAsset.url : (exeAsset ? exeAsset.browser_download_url : release.html_url);

            promptUpdate(remoteVersion, downloadUrl, release.body);
          } catch (e) {
            if (isManual && mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('updater:status', {
                status: 'error',
                message: 'Could not parse update release details.',
                currentVersion,
                isManual: true,
              });
            }
          }
        } else if (isManual) {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('updater:status', {
              status: 'up-to-date',
              hasUpdate: false,
              currentVersion,
              remoteVersion: currentVersion,
              isManual: true,
            });
          }
        }
      });
    }).on('error', (err) => {
      if (isManual && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('updater:status', {
          status: 'error',
          message: `Could not connect to update release server: ${err.message}`,
          currentVersion,
          isManual: true,
        });
      }
    });
  }
}

app.whenReady().then(() => {
  // Ensure Windows pins, groups and binds the taskbar icon to the installed desktop shortcut
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.leafledger.pro.desktop');
  }

  initServices();
  registerIpcHandlers();
  createSplashWindow();
  createMainWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      splashFinished = true;
      createMainWindow();
      if (mainWindow) mainWindow.show();
    }
  });
});

app.on('window-all-closed', () => {
  if (db) db.close();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
