const workerBlob = new Blob([`
  let interval;
  self.onmessage = (e) => {
    if (e.data === 'start') {
      clearInterval(interval);
      interval = setInterval(() => self.postMessage('ping'), 1000);
    } else if (e.data === 'stop') {
      clearInterval(interval);
    }
  };
`], { type: 'application/javascript' });

const keepAliveWorker = new Worker(URL.createObjectURL(workerBlob));
const speechSynthesisApi = window.speechSynthesis;
const sessionHistory = [];
const onlineUsers = new Map();
const activeModerationBySession = new Map();
const SESSION_ID_KEY = 'highland_session_id';
const PSEUDO_KEY = 'highland_pseudo';
const PANEL_OWNER_SESSION_KEY = 'highland_panel_owner_session_id';
const ADMIN_ATTEMPTS_KEY = 'highland_admin_attempts';
const ADMIN_LOCK_KEY = 'highland_admin_lock_until';
const ADMIN_MAX_ATTEMPTS = 4;
const ADMIN_LOCK_DURATION = 24 * 60 * 60 * 1000;

let maleVoice = null;
let pendingMessages = [];
let isBroadcasting = false;
let isAdmin = false;
let keysHeld = new Set();
let wakeLockSentinel = null;
let siteConfirmResolver = null;
let statusTimeout = null;
let introAudioContext = null;
let audioUnlocked = !speechSynthesisApi;
let appStarted = false;
let ctrlTapCount = 0;
let ctrlTapTimer = null;
let adminShortcutBypassUntil = 0;
let messageBlockEnabled = readFlag('highland_block_announcements');
let persistentNotification = readJson('highland_persistent_notification', { active: false, text: '' });
let presenceChannel = null;
let moderationSubscription = null;
let siteCommandSubscription = null;
let sessionPseudo = readStoredPseudo();
let moderationTargetSessionId = null;
let currentAdminAccount = null;
let moderationState = {
  ban: null,
  mute: null,
  kick: null
};
let panelSecurityState = {
  cooldown: null,
  unlock: null
};
let lastProcessedSiteCommandAt = 0;

const clientSessionId = getOrCreateSessionId();

const SUPABASE_URL = 'https://mxqenfwmzaogftdmoinz.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_Xm4XX4-0C1Y3Z71c5Hov7Q_f1Jg6dUz';
const { createClient } = supabase;
const noopStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const db = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: false, storage: noopStorage }
});

keepAliveWorker.onmessage = () => {
  if (speechSynthesisApi && (speechSynthesisApi.speaking || speechSynthesisApi.pending)) {
    speechSynthesisApi.resume();
  }
};
keepAliveWorker.postMessage('start');

['visibilitychange', 'focus', 'pageshow'].forEach((eventName) => {
  window.addEventListener(eventName, () => {
    keepSpeechAlive();
    db.realtime.connect();
    requestWakeLock();
  });
});

window.addEventListener('blur', keepSpeechAlive);

setInterval(() => {
  keepSpeechAlive();
  requestWakeLock();
}, 1500);

function readFlag(key) {
  return localStorage.getItem(key) === 'true';
}

function readJson(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function getOrCreateSessionId() {
  const existing = localStorage.getItem(SESSION_ID_KEY);
  if (existing) return existing;
  const generated = window.crypto?.randomUUID?.() || `session-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  localStorage.setItem(SESSION_ID_KEY, generated);
  return generated;
}

function readStoredPseudo() {
  return localStorage.getItem(PSEUDO_KEY) || '';
}

function getPanelOwnerSessionId() {
  return localStorage.getItem(PANEL_OWNER_SESSION_KEY) || '';
}

function setPanelOwnerSessionId(sessionId) {
  if (sessionId) {
    localStorage.setItem(PANEL_OWNER_SESSION_KEY, sessionId);
  } else {
    localStorage.removeItem(PANEL_OWNER_SESSION_KEY);
  }
}

function ensurePanelOwnerSession() {
  const ownerSessionId = getPanelOwnerSessionId();
  if (ownerSessionId) return ownerSessionId;
  setPanelOwnerSessionId(clientSessionId);
  return clientSessionId;
}

function isPanelOwner() {
  const ownerSessionId = getPanelOwnerSessionId();
  return !!ownerSessionId && ownerSessionId === clientSessionId;
}

function persistPseudo(pseudo) {
  sessionPseudo = pseudo.trim();
  localStorage.setItem(PSEUDO_KEY, sessionPseudo);
}

function getPseudoValue() {
  return document.getElementById('pseudo')?.value.trim() || sessionPseudo || 'Anonyme';
}

function getSessionDisplayName(session = {}) {
  return session.pseudo?.trim() || `Visiteur ${String(session.sessionId || '').slice(0, 6) || 'inconnu'}`;
}

function formatShortDate(ts) {
  return new Date(ts).toLocaleString('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatRelativeDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'quelques instants';
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.round(hours / 24);
  return `${days} j`;
}

function formatUntilLabel(expiresAt) {
  if (!expiresAt) return 'Permanent';
  return `jusqu’au ${formatShortDate(expiresAt)}`;
}

function escapeJsString(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function normalizeIdentifier(value) {
  return String(value || '').trim().toLowerCase();
}

function isSuperAdmin() {
  return currentAdminAccount?.role === 'owner';
}

function canRefreshEveryone() {
  return isSuperAdmin() && normalizeIdentifier(currentAdminAccount?.identifier) === 'redenfer';
}

function isModeratorAccount() {
  return currentAdminAccount?.role === 'moderator';
}

function isStaffPresence(user = {}) {
  return !!normalizeIdentifier(user.adminIdentifier) || !!user.adminRole;
}

function isOwnerPresence(user = {}) {
  return user.adminRole === 'owner';
}

function canModerateTarget(user = {}) {
  if (!isAdmin) return false;
  if (user.sessionId === clientSessionId) return false;
  if (isSuperAdmin()) return true;
  if (isModeratorAccount()) return !isStaffPresence(user);
  return false;
}

function canUseModerationAction(action, user = {}) {
  if (!canModerateTarget(user)) return false;
  if (isSuperAdmin()) return ['mute', 'kick', 'ban'].includes(action);
  if (isModeratorAccount()) return ['mute', 'kick'].includes(action) && !isStaffPresence(user);
  return false;
}

function buildModerationRestrictionMessage(user = {}) {
  if (user.sessionId === clientSessionId) {
    return 'Vous ne pouvez pas vous modérer vous-même.';
  }
  if (isModeratorAccount() && isStaffPresence(user)) {
    return 'Seul l’Owner peut modérer un autre compte staff.';
  }
  if (isModeratorAccount()) {
    return 'Votre compte modérateur peut uniquement mute ou kick les visiteurs.';
  }
  return 'Action de modération non autorisée.';
}

async function sha256Hex(value) {
  const data = new TextEncoder().encode(String(value));
  const hashBuffer = await window.crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(hashBuffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function parseDurationValue(value) {
  if (value === 'permanent') return null;
  const match = String(value).match(/^(\d+)([mhd])$/);
  if (!match) return Date.now() + 15 * 60 * 1000;
  const amount = Number(match[1]);
  const unit = match[2];
  const multipliers = { m: 60000, h: 3600000, d: 86400000 };
  return Date.now() + amount * multipliers[unit];
}

function describeReason(reason) {
  return reason?.trim() ? `Raison : ${reason.trim()}` : 'Aucune raison précisée.';
}

function getAdminAttemptCount() {
  return Number(localStorage.getItem(ADMIN_ATTEMPTS_KEY) || 0);
}

function setAdminAttemptCount(value) {
  localStorage.setItem(ADMIN_ATTEMPTS_KEY, String(Math.max(0, value)));
}

function resetAdminAttemptCount() {
  localStorage.removeItem(ADMIN_ATTEMPTS_KEY);
}

function getLocalAdminLockUntil() {
  const raw = Number(localStorage.getItem(ADMIN_LOCK_KEY) || 0);
  return raw > Date.now() ? raw : 0;
}

function setLocalAdminLockUntil(value) {
  if (value > Date.now()) {
    localStorage.setItem(ADMIN_LOCK_KEY, String(value));
  } else {
    localStorage.removeItem(ADMIN_LOCK_KEY);
  }
}

function getEffectiveAdminLockUntil() {
  if (adminShortcutBypassUntil > Date.now()) return 0;
  const localLock = getLocalAdminLockUntil();
  const remoteCooldown = panelSecurityState.cooldown && !isExpiredAction(panelSecurityState.cooldown)
    ? Number(panelSecurityState.cooldown.expires_at || 0)
    : 0;
  const remoteUnlock = panelSecurityState.unlock ? Number(panelSecurityState.unlock.created_at || 0) : 0;
  if (remoteUnlock && localLock && remoteUnlock >= localLock) return 0;
  if (remoteUnlock && remoteCooldown && remoteUnlock >= remoteCooldown) return localLock;
  return Math.max(localLock, remoteCooldown, 0);
}

function isAdminPanelLocked() {
  return getEffectiveAdminLockUntil() > Date.now();
}

function getRemainingAdminAttempts() {
  return Math.max(0, ADMIN_MAX_ATTEMPTS - getAdminAttemptCount());
}

function persistAdminState() {
  localStorage.setItem('highland_block_announcements', String(messageBlockEnabled));
  localStorage.setItem('highland_persistent_notification', JSON.stringify(persistentNotification));
}

function setStatusMessage(message, duration = 90000) {
  const indicator = document.getElementById('voice-indicator');
  if (!indicator) return;
  indicator.textContent = message;
  clearTimeout(statusTimeout);
  if (duration > 0) {
    statusTimeout = setTimeout(() => {
      if (indicator.textContent === message) indicator.textContent = '';
    }, duration);
  }
}

function updateSendButtonState() {
  const btn = document.getElementById('send-btn');
  if (!btn) return;
  const muteActive = moderationState.mute && !isExpiredAction(moderationState.mute);
  const banActive = moderationState.ban && !isExpiredAction(moderationState.ban);
  const kickActive = moderationState.kick && !isExpiredAction(moderationState.kick);
  btn.disabled = messageBlockEnabled || muteActive || banActive || kickActive;
  if (banActive) {
    btn.textContent = 'Accès suspendu';
  } else if (kickActive) {
    btn.textContent = 'Session expulsée';
  } else if (muteActive) {
    btn.textContent = 'Vous êtes mute';
  } else if (messageBlockEnabled) {
    btn.textContent = 'Annonces temporairement bloquées';
  } else {
    btn.textContent = 'Postez une annonce';
  }
}

function keepSpeechAlive() {
  if (speechSynthesisApi && (speechSynthesisApi.speaking || speechSynthesisApi.pending)) {
    speechSynthesisApi.resume();
  }
}

function startSiteExperience() {
  if (appStarted) return;
  appStarted = true;

  const clockInterval = startClock();
  requestWakeLock();
  renderPersistentNotification();
  syncAdminControls();
  initPseudoInput();
  initModerationRealtime();

  const header = document.querySelector('header');
  if (header && !header.querySelector('.history-open-btn')) {
    const btn = document.createElement('button');
    btn.textContent = 'Historique';
    btn.className = 'history-open-btn';
    btn.onclick = openHistory;
    header.appendChild(btn);
  }

  setTimeout(() => {
    clearInterval(clockInterval);
    showScreen('screen-messages');
    subscribeToMessages();
    loadInitialMessages();
    syncPresence();
  }, 5500);
}

function needsUserAudioActivation() {
  return !!speechSynthesisApi && !audioUnlocked;
}

function renderVoiceActivationPrompt(textToPlay = '', autoPlayQueue = false) {
  const indicator = document.getElementById('voice-indicator');
  if (!indicator) return;

  indicator.innerHTML = '';

  const hint = document.createElement('div');
  hint.textContent = 'Un clic est requis pour réactiver la voix du présentateur.';
  hint.style.marginBottom = '0.6rem';
  indicator.appendChild(hint);

  const btn = document.createElement('button');
  btn.textContent = 'Activer la voix du présentateur';
  btn.style.cssText = [
    'margin-top:0.2rem',
    'padding:0.65rem 1.4rem',
    'background:none',
    'border:1px solid #a07830',
    'color:#c9a84c',
    'font-size:0.82rem',
    'letter-spacing:0.12em',
    'text-transform:uppercase',
    'border-radius:4px',
    'cursor:pointer'
  ].join(';');
  btn.onclick = async () => {
    const unlocked = await unlockPresenterAudio();
    if (!unlocked) return;

    if (autoPlayQueue && pendingMessages.length && !isBroadcasting) {
      processNextMessage();
      return;
    }

    if (textToPlay) {
      await speakPrivately(textToPlay);
      return;
    }

    indicator.innerHTML = '';
  };
  indicator.appendChild(btn);
}

function installAudioUnlockListeners() {
  const unlockFromGesture = () => {
    if (audioUnlocked) return;
    unlockPresenterAudio();
  };

  ['pointerdown', 'touchstart', 'keydown'].forEach((eventName) => {
    window.addEventListener(eventName, unlockFromGesture, { passive: true });
  });
}

async function unlockPresenterAudio() {
  if (audioUnlocked) return true;

  try {
    if (introAudioContext?.state === 'suspended') {
      await introAudioContext.resume();
    }

    if (!speechSynthesisApi) {
      audioUnlocked = true;
      return true;
    }

    loadVoices();
    let unlocked = await attemptSpeechUnlock(1400);
    if (!unlocked) {
      await new Promise((resolve) => setTimeout(resolve, 180));
      loadVoices();
      unlocked = await attemptSpeechUnlock(1800);
    }

    speechSynthesisApi.cancel();
    if (!unlocked) {
      renderVoiceActivationPrompt('', false);
      return false;
    }
    audioUnlocked = true;
    const indicator = document.getElementById('voice-indicator');
    if (indicator) indicator.innerHTML = '';
    if (pendingMessages.length && !isBroadcasting) processNextMessage();
    return true;
  } catch (error) {
    console.debug('Activation audio impossible:', error?.message || error);
    renderVoiceActivationPrompt('', false);
    return false;
  }
}

function attemptSpeechUnlock(timeoutMs = 1400) {
  const utterance = buildUtterance('.');
  utterance.volume = 0;

  return new Promise((resolve) => {
    let settled = false;
    let hadError = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    utterance.onstart = () => finish(true);
    utterance.onend = () => finish(true);
    utterance.onerror = () => {
      hadError = true;
      finish(false);
    };

    try {
      speechSynthesisApi.cancel();
      speechSynthesisApi.speak(utterance);
      keepSpeechAlive();
      setTimeout(() => {
        const synthActive = speechSynthesisApi.speaking || speechSynthesisApi.pending;
        finish(!hadError && synthActive);
      }, timeoutMs);
    } catch {
      finish(false);
    }
  });
}

async function ensureIntroAudioContextReady() {
  if (!introAudioContext) {
    introAudioContext = new (window.AudioContext || window.webkitAudioContext)();
  }
  if (introAudioContext.state === 'suspended') {
    await introAudioContext.resume();
  }
  return introAudioContext;
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    if (!wakeLockSentinel) {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel.addEventListener('release', () => {
        wakeLockSentinel = null;
      });
    }
  } catch (error) {
    console.debug('Wake Lock indisponible:', error?.message || error);
  }
}

document.addEventListener('keydown', (e) => {
  const key = e.key.toLowerCase();
  keysHeld.add(key);
  if (key === 'control' && !e.repeat) {
    registerCtrlTap();
  }
  if (keysHeld.has('control') && keysHeld.has('q') && keysHeld.has('m')) {
    keysHeld.clear();
    openAdminOverlay();
  }
});

document.addEventListener('keyup', (e) => keysHeld.delete(e.key.toLowerCase()));

function resetCtrlTapSequence() {
  ctrlTapCount = 0;
  clearTimeout(ctrlTapTimer);
  ctrlTapTimer = null;
}

function isSecurityNoticeOpen() {
  const noticeOverlay = document.getElementById('notice-overlay');
  return !!noticeOverlay && getComputedStyle(noticeOverlay).display !== 'none';
}

function registerCtrlTap() {
  if (!isSecurityNoticeOpen()) {
    resetCtrlTapSequence();
    return;
  }

  ctrlTapCount += 1;
  clearTimeout(ctrlTapTimer);
  ctrlTapTimer = setTimeout(resetCtrlTapSequence, 4000);

  if (ctrlTapCount >= 8) {
    resetCtrlTapSequence();
    unlockAdminCooldownFromShortcut();
  }
}

function openAdminOverlay() {
  if (isAdminPanelLocked()) {
    showNoticeOverlay('Vous avez atteint le nombre maximal d\'essais, veuillez réessayez dans 24 heures ou demander à un administrateur de vous enlevez le cooldown de sécurité.\n\nMerci de votre compréhension.\nL\'équipe administrative de High Land.');
    return;
  }
  const overlay = document.getElementById('admin-overlay');
  overlay.style.display = 'flex';
  document.getElementById('admin-identifier-input').value = '';
  document.getElementById('admin-password-input').value = '';
  document.getElementById('admin-password-error').textContent = '';
  setTimeout(() => document.getElementById('admin-identifier-input').focus(), 100);
}

function closeAdminOverlay() {
  document.getElementById('admin-overlay').style.display = 'none';
}

function showNoticeOverlay(message) {
  document.getElementById('notice-message').textContent = message;
  document.getElementById('notice-overlay').style.display = 'flex';
}

function closeNoticeOverlay() {
  document.getElementById('notice-overlay').style.display = 'none';
}

async function checkAdminPassword() {
  if (isAdminPanelLocked()) {
    closeAdminOverlay();
    showNoticeOverlay('Vous avez atteint le nombre maximal d\'essais, veuillez réessayez dans 24 heures ou demander à un administrateur de vous enlevez le cooldown de sécurité.\n\nMerci de votre compréhension.\nL\'équipe administrative de High Land.');
    return;
  }

  const identifierInput = document.getElementById('admin-identifier-input');
  const passwordInput = document.getElementById('admin-password-input');
  const errorEl = document.getElementById('admin-password-error');
  const identifier = identifierInput.value.trim();
  const password = passwordInput.value;

  if (!identifier || !password) {
    errorEl.textContent = 'Entrez votre identifiant et votre mot de passe';
    return;
  }

  const passwordHash = await sha256Hex(password);
  const { data: account, error } = await db
    .from('admin_accounts')
    .select('identifier, identifier_normalized, password_hash, role')
    .eq('identifier_normalized', normalizeIdentifier(identifier))
    .maybeSingle();

  if (!error && account && account.password_hash === passwordHash) {
    ensurePanelOwnerSession();
    resetAdminAttemptCount();
    setLocalAdminLockUntil(0);
    isAdmin = true;
    currentAdminAccount = {
      identifier: account.identifier,
      identifierNormalized: account.identifier_normalized,
      role: account.role
    };
    closeAdminOverlay();
    document.getElementById('admin-badge').style.display = 'inline-block';
    document.getElementById('history-title').textContent = '— Panel Administrateur';
    syncAdminControls();
    await syncPresence();
    await refreshVisibleModerationStatuses();
    openHistory();
  } else {
    const nextAttempts = getAdminAttemptCount() + 1;
    setAdminAttemptCount(nextAttempts);
    const remaining = Math.max(0, ADMIN_MAX_ATTEMPTS - nextAttempts);
    if (remaining > 0) {
      errorEl.textContent = `${remaining} essais restants`;
    } else {
      const lockUntil = Date.now() + ADMIN_LOCK_DURATION;
      setLocalAdminLockUntil(lockUntil);
      await recordAdminPanelCooldown(lockUntil);
      closeAdminOverlay();
      showNoticeOverlay('Vous avez atteint le nombre maximal d\'essais, veuillez réessayez dans 24 heures ou demander à un administrateur de vous enlevez le cooldown de sécurité.\n\nMerci de votre compréhension.\nL\'équipe administrative de High Land.');
    }
    passwordInput.value = '';
  }
}

function saveMessageToHistory(pseudo, msg, id = null) {
  if (id && sessionHistory.find((item) => item.id === id)) return;
  sessionHistory.unshift({ pseudo, msg, id, ts: Date.now() });
  if (sessionHistory.length > 200) sessionHistory.splice(200);
}

function getHistory() {
  return [...sessionHistory];
}

function removeFromHistory(id) {
  const index = sessionHistory.findIndex((item) => item.id === id);
  if (index >= 0) sessionHistory.splice(index, 1);
}

function clearHistory() {
  sessionHistory.length = 0;
}

function getLatestHistoryItem() {
  return sessionHistory[0] || null;
}

function syncFeedWithLatestHistory() {
  const latest = getLatestHistoryItem();
  if (latest) {
    displayMessageInFeed(latest.pseudo, latest.msg);
    showListenButton(latest.pseudo, latest.msg);
  } else {
    displayIdleFeed();
    document.getElementById('voice-indicator').innerHTML = '';
  }
}

function openSiteConfirm(message) {
  const overlay = document.getElementById('confirm-overlay');
  document.getElementById('confirm-message').textContent = message;
  overlay.style.display = 'flex';
  return new Promise((resolve) => {
    siteConfirmResolver = resolve;
  });
}

function resolveSiteConfirm(choice) {
  document.getElementById('confirm-overlay').style.display = 'none';
  if (siteConfirmResolver) siteConfirmResolver(choice);
  siteConfirmResolver = null;
}

function initPseudoInput() {
  const pseudoInput = document.getElementById('pseudo');
  if (!pseudoInput) return;
  if (sessionPseudo) pseudoInput.value = sessionPseudo;
  pseudoInput.addEventListener('input', () => {
    persistPseudo(pseudoInput.value);
    syncPresence();
  });
}

function initModerationRealtime() {
  if (!presenceChannel) {
    presenceChannel = db.channel('highland-online', {
      config: { presence: { key: clientSessionId } }
    });

    presenceChannel
      .on('presence', { event: 'sync' }, syncOnlineUsersFromPresence)
      .on('presence', { event: 'join' }, syncOnlineUsersFromPresence)
      .on('presence', { event: 'leave' }, syncOnlineUsersFromPresence)
      .subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          await syncPresence();
        }
      });
  }

  if (!moderationSubscription) {
    moderationSubscription = db
      .channel('highland-moderation')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'moderation_actions' }, () => {
        loadModerationState();
        loadPanelSecurityState();
        refreshVisibleModerationStatuses();
        if (isAdmin) renderOnlineUsers();
      })
      .subscribe(() => {
        loadModerationState();
        loadPanelSecurityState();
        refreshVisibleModerationStatuses();
      });
  }

  if (!siteCommandSubscription) {
    siteCommandSubscription = db
      .channel('highland-site-commands')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'site_commands' }, (payload) => {
        handleSiteCommand(payload.new);
      })
      .subscribe();
  }
}

async function syncPresence() {
  if (!presenceChannel) return;
  await presenceChannel.track({
    sessionId: clientSessionId,
    pseudo: getPseudoValue(),
    isAdmin,
    adminIdentifier: currentAdminAccount?.identifier || '',
    adminRole: currentAdminAccount?.role || '',
    lastSeen: Date.now()
  });
}

function handleSiteCommand(command) {
  if (!command || Number(command.created_at || 0) <= lastProcessedSiteCommandAt) return;
  lastProcessedSiteCommandAt = Number(command.created_at || 0);

  if (command.command_type === 'reload_all') {
    setStatusMessage('Rafraîchissement global demandé par l’administration.', 1200);
    setTimeout(() => window.location.reload(), 350);
  }
}

function syncOnlineUsersFromPresence() {
  if (!presenceChannel) return;
  const state = presenceChannel.presenceState();
  onlineUsers.clear();

  Object.values(state).forEach((entries) => {
    entries.forEach((entry) => {
      const sessionId = entry.sessionId || entry.presence_ref || entry.key;
      if (!sessionId) return;
      const previous = onlineUsers.get(sessionId) || {};
      onlineUsers.set(sessionId, {
        ...previous,
        ...entry,
        sessionId
      });
    });
  });

  renderOnlineUsers();
  refreshVisibleModerationStatuses();
}

async function loadModerationState() {
  const now = Date.now();
  const { data, error } = await db
    .from('moderation_actions')
    .select('*')
    .eq('target_session_id', clientSessionId)
    .or(`expires_at.is.null,expires_at.gt.${now}`)
    .order('created_at', { ascending: false });

  if (error) {
    console.debug('Lecture modération indisponible:', error.message);
    return;
  }

  moderationState = { ban: null, mute: null, kick: null };
  (data || []).forEach((item) => {
    if (!moderationState[item.action_type]) moderationState[item.action_type] = item;
  });

  applyModerationState();
}

async function loadPanelSecurityState() {
  const { data, error } = await db
    .from('moderation_actions')
    .select('*')
    .eq('target_session_id', clientSessionId)
    .in('action_type', ['panel_cooldown', 'panel_unlock'])
    .order('created_at', { ascending: false });

  if (error) {
    console.debug('Lecture sécurité panel indisponible:', error.message);
    return;
  }

  panelSecurityState = { cooldown: null, unlock: null };
  (data || []).forEach((item) => {
    if (!panelSecurityState[item.action_type === 'panel_cooldown' ? 'cooldown' : 'unlock']) {
      panelSecurityState[item.action_type === 'panel_cooldown' ? 'cooldown' : 'unlock'] = item;
    }
  });

  const unlockAt = Number(panelSecurityState.unlock?.created_at || 0);
  if (unlockAt && getLocalAdminLockUntil() && unlockAt >= getLocalAdminLockUntil()) {
    setLocalAdminLockUntil(0);
    resetAdminAttemptCount();
  }
}

async function refreshVisibleModerationStatuses() {
  const sessionIds = [...onlineUsers.keys()];
  activeModerationBySession.clear();
  if (!sessionIds.length) {
    renderOnlineUsers();
    return;
  }

  const now = Date.now();
  const { data, error } = await db
    .from('moderation_actions')
    .select('*')
    .in('target_session_id', sessionIds)
    .or(`expires_at.is.null,expires_at.gt.${now}`)
    .order('created_at', { ascending: false });

  if (error) {
    console.debug('Lecture modération admin indisponible:', error.message);
    renderOnlineUsers();
    return;
  }

  (data || []).forEach((item) => {
    const current = activeModerationBySession.get(item.target_session_id) || {};
    if (!current[item.action_type]) current[item.action_type] = item;
    activeModerationBySession.set(item.target_session_id, current);
  });

  renderOnlineUsers();
}

function applyModerationState() {
  const activeBan = moderationState.ban && !isExpiredAction(moderationState.ban) ? moderationState.ban : null;
  const activeMute = moderationState.mute && !isExpiredAction(moderationState.mute) ? moderationState.mute : null;
  const activeKick = moderationState.kick && !isExpiredAction(moderationState.kick) ? moderationState.kick : null;

  updateSendButtonState();

  if (activeBan) {
    renderModerationAlert(buildModerationNotice('ban', activeBan), true);
    lockExperienceForModeration('ban', activeBan);
    return;
  }

  if (activeKick) {
    renderModerationAlert(buildModerationNotice('kick', activeKick), true);
    lockExperienceForModeration('kick', activeKick);
    return;
  }

  if (activeMute) {
    renderModerationAlert(buildModerationNotice('mute', activeMute), false);
  } else {
    hideModerationAlert();
  }

  unlockExperienceIfAllowed();
}

function buildModerationNotice(type, action) {
  const base =
    type === 'ban'
      ? 'Votre accès au site a été suspendu.'
      : type === 'kick'
        ? 'Vous avez été expulsé du site.'
        : 'Vous êtes actuellement mute.';

  const durationText = type === 'kick'
    ? 'Reconnectez-vous pour revenir.'
    : formatUntilLabel(action.expires_at);

  return `${base} ${durationText}. ${describeReason(action.reason)}`;
}

function renderModerationAlert(text, persist = false) {
  const box = document.getElementById('moderation-alert');
  const textEl = document.getElementById('moderation-alert-text');
  if (!box || !textEl) return;
  textEl.textContent = text;
  box.classList.remove('hidden');
  if (!persist) setStatusMessage(text, 120000);
}

function hideModerationAlert() {
  const box = document.getElementById('moderation-alert');
  const textEl = document.getElementById('moderation-alert-text');
  if (!box || !textEl) return;
  box.classList.add('hidden');
  textEl.textContent = '';
}

function lockExperienceForModeration(type, action) {
  const overlay = document.getElementById('entry-overlay');
  const button = document.getElementById('entry-button');
  const message = buildModerationNotice(type, action);
  const dialogText = document.querySelector('.entry-dialog-message');

  speechSynthesisApi?.cancel();
  pendingMessages = [];
  isBroadcasting = false;
  if (dialogText) dialogText.textContent = message;
  if (button) {
    button.textContent = type === 'kick' ? 'Actualiser pour revenir' : 'Accès verrouillé';
    button.disabled = true;
  }
  if (overlay) overlay.style.display = 'flex';
  showScreen('screen-messages');
}

function unlockExperienceIfAllowed() {
  const overlay = document.getElementById('entry-overlay');
  const button = document.getElementById('entry-button');
  const dialogText = document.querySelector('.entry-dialog-message');
  const banActive = moderationState.ban && !isExpiredAction(moderationState.ban);
  const kickActive = moderationState.kick && !isExpiredAction(moderationState.kick);
  if (banActive || kickActive) return;
  if (dialogText) {
    dialogText.textContent = 'Merci de bien vouloir cliquer sur le bouton ci-dessous pour accéder au site et avoir accès à ses sons.';
  }
  if (button) {
    button.disabled = false;
    button.textContent = 'Accéder au site';
  }
  if (overlay && appStarted) overlay.style.display = 'none';
}

function isExpiredAction(action) {
  return !!(action?.expires_at && Number(action.expires_at) <= Date.now());
}

function getSessionModerationSummary(sessionId) {
  const source = sessionId === clientSessionId
    ? moderationState
    : (activeModerationBySession.get(sessionId) || {});
  const cooldownActive = source.panel_cooldown && !isExpiredAction(source.panel_cooldown);
  const unlockAfterCooldown = source.panel_unlock
    && Number(source.panel_unlock.created_at || 0) >= Number(source.panel_cooldown?.created_at || 0);
  if (source.ban && !isExpiredAction(source.ban)) return { type: 'ban', action: source.ban };
  if (source.kick && !isExpiredAction(source.kick)) return { type: 'kick', action: source.kick };
  if (source.mute && !isExpiredAction(source.mute)) return { type: 'mute', action: source.mute };
  if (cooldownActive && !unlockAfterCooldown) return { type: 'panel-cooldown', action: source.panel_cooldown };
  return null;
}

function renderOnlineUsers() {
  const list = document.getElementById('online-users-list');
  if (!list || !isAdmin) return;

  const users = [...onlineUsers.values()]
    .sort((a, b) => Number(b.lastSeen || 0) - Number(a.lastSeen || 0));

  if (!users.length) {
    list.innerHTML = '<div class="online-user-empty">Aucune présence détectée pour le moment.</div>';
    return;
  }

  list.innerHTML = users.map((user) => {
    const isSelf = user.sessionId === clientSessionId;
    const isStaff = isStaffPresence(user);
    const isOwner = isOwnerPresence(user);
    const canMute = canUseModerationAction('mute', user);
    const canKick = canUseModerationAction('kick', user);
    const canBan = canUseModerationAction('ban', user);
    const status = getSessionModerationSummary(user.sessionId);
    const badgeLabel = status?.type === 'panel-cooldown' ? 'cooldown panel' : status?.type;
    const stateBadge = status
      ? `<span class="online-user-state is-${status.type}">${badgeLabel}</span>`
      : '<span class="online-user-state">actif</span>';
    const subText = status
      ? `${formatUntilLabel(status.action.expires_at)}. ${escHtml(describeReason(status.action.reason))}`
      : 'Aucune sanction active.';
    const selfTag = isSelf
      ? '<span class="online-user-tag">Vous</span>'
      : '';
    const staffTag = isStaff
      ? `<span class="online-user-tag">${isOwner ? 'Owner' : 'Modérateur'}</span>`
      : '';
    const remoteState = activeModerationBySession.get(user.sessionId) || {};
    const cooldownActive = remoteState.panel_cooldown && !isExpiredAction(remoteState.panel_cooldown);
    const unlockActive = remoteState.panel_unlock && !isExpiredAction(remoteState.panel_unlock);
    const cooldownCancelled = unlockActive && cooldownActive && Number(remoteState.panel_unlock.created_at || 0) >= Number(remoteState.panel_cooldown.created_at || 0);
    const showRemoveCooldown = isPanelOwner() && cooldownActive && !cooldownCancelled;

    return `
      <div class="online-user-item">
        <div class="online-user-main">
          <div class="online-user-meta">
            <span class="online-user-name">${escHtml(getSessionDisplayName(user))}</span>
            ${selfTag}
            ${staffTag}
            ${stateBadge}
          </div>
          <div class="online-user-sub">${escHtml(subText)}</div>
        </div>
        <div class="online-user-actions">
          ${showRemoveCooldown ? `<button class="admin-action-btn" onclick="removeAdminPanelCooldown('${escapeJsString(user.sessionId)}')">Retirer cooldown</button>` : ''}
          <button class="admin-action-btn mute-btn" ${canMute ? `onclick="openModerationOverlay('${escapeJsString(user.sessionId)}', 'mute')"` : `disabled title="${escHtml(buildModerationRestrictionMessage(user))}"`}>Mute</button>
          <button class="admin-action-btn kick-btn" ${canKick ? `onclick="openModerationOverlay('${escapeJsString(user.sessionId)}', 'kick')"` : `disabled title="${escHtml(buildModerationRestrictionMessage(user))}"`}>Kick</button>
          <button class="admin-action-btn danger" ${canBan ? `onclick="openModerationOverlay('${escapeJsString(user.sessionId)}', 'ban')"` : `disabled title="${escHtml(buildModerationRestrictionMessage(user))}"`}>Ban</button>
        </div>
      </div>
    `;
  }).join('');
}

function openModerationOverlay(sessionId, action = 'mute') {
  if (!isAdmin) return;
  closeSessionManagement();
  const target = onlineUsers.get(sessionId) || { sessionId, pseudo: 'Utilisateur inconnu' };
  if (!canUseModerationAction(action, target)) {
    setStatusMessage(buildModerationRestrictionMessage(target));
    return;
  }
  moderationTargetSessionId = sessionId;
  document.getElementById('moderation-target').textContent = `Cible : ${getSessionDisplayName(target)}`;
  document.getElementById('moderation-action').value = action;
  document.getElementById('moderation-duration').value = action === 'kick' ? '5m' : '15m';
  document.getElementById('moderation-reason').value = '';
  document.getElementById('moderation-overlay').style.display = 'flex';
  syncModerationDurationState();
}

function closeModerationOverlay() {
  document.getElementById('moderation-overlay').style.display = 'none';
  moderationTargetSessionId = null;
}

function openSessionManagement() {
  if (!isAdmin) return;
  refreshVisibleModerationStatuses();
  renderOnlineUsers();
  document.getElementById('session-management-overlay').style.display = 'flex';
}

function closeSessionManagement() {
  document.getElementById('session-management-overlay').style.display = 'none';
}

function openAdminAccountOverlay() {
  if (!isSuperAdmin()) return;
  document.getElementById('admin-account-feedback').textContent = '';
  document.getElementById('new-admin-identifier').value = '';
  document.getElementById('new-admin-password').value = '';
  loadAdminAccounts();
  document.getElementById('admin-account-overlay').style.display = 'flex';
}

function closeAdminAccountOverlay() {
  document.getElementById('admin-account-overlay').style.display = 'none';
}

function syncModerationDurationState() {
  const action = document.getElementById('moderation-action').value;
  const duration = document.getElementById('moderation-duration');
  const preview = document.getElementById('moderation-preview');
  duration.disabled = action === 'kick';
  if (action === 'kick') duration.value = '5m';
  const label =
    action === 'ban'
      ? 'Le visiteur perdra immédiatement l’accès.'
      : action === 'kick'
        ? 'Le visiteur sera expulsé instantanément et devra revenir manuellement.'
        : 'Le visiteur restera connecté mais ne pourra plus envoyer de message.';
  preview.textContent = label;
}

async function submitModerationAction() {
  if (!isAdmin || !moderationTargetSessionId) return;

  const actionType = document.getElementById('moderation-action').value;
  const durationValue = document.getElementById('moderation-duration').value;
  const reason = document.getElementById('moderation-reason').value.trim();
  const targetUser = onlineUsers.get(moderationTargetSessionId) || { sessionId: moderationTargetSessionId };
  const targetName = getSessionDisplayName(targetUser);
  const expiresAt = actionType === 'kick' ? Date.now() + 60 * 1000 : parseDurationValue(durationValue);

  if (!canUseModerationAction(actionType, targetUser)) {
    closeModerationOverlay();
    setStatusMessage(buildModerationRestrictionMessage(targetUser));
    return;
  }

  closeModerationOverlay();

  const confirmed = await openSiteConfirm(
    `${actionType.toUpperCase()} ${targetName}${actionType === 'kick' ? ' immédiatement' : ` (${formatUntilLabel(expiresAt)})`} ?`
  );
  if (!confirmed) return;

  const payload = {
    target_session_id: moderationTargetSessionId,
    target_pseudo: targetUser.pseudo || targetName,
    action_type: actionType,
    reason: reason || null,
    expires_at: expiresAt,
    created_at: Date.now(),
    issued_by_session_id: clientSessionId,
    issued_by_pseudo: getPseudoValue()
  };

  const { error } = await db.from('moderation_actions').insert(payload);
  if (error) {
    setStatusMessage('Erreur modération : ' + error.message);
    return;
  }
  setStatusMessage(`${actionType.toUpperCase()} appliqué à ${targetName}.`);
  renderOnlineUsers();
}

async function recordAdminPanelCooldown(lockUntil) {
  const payload = {
    target_session_id: clientSessionId,
    target_pseudo: getPseudoValue(),
    action_type: 'panel_cooldown',
    reason: 'Trop de tentatives de mot de passe',
    expires_at: lockUntil,
    created_at: Date.now(),
    issued_by_session_id: clientSessionId,
    issued_by_pseudo: getPseudoValue()
  };

  const { error } = await db.from('moderation_actions').insert(payload);
  if (error) console.debug('Enregistrement cooldown panel impossible:', error.message);
  loadPanelSecurityState();
}

async function unlockAdminCooldownFromShortcut() {
  adminShortcutBypassUntil = Date.now() + 10000;
  setLocalAdminLockUntil(0);
  resetAdminAttemptCount();

  const payload = {
    target_session_id: clientSessionId,
    target_pseudo: getPseudoValue(),
    action_type: 'panel_unlock',
    reason: 'Cooldown retiré via raccourci Ctrl x8',
    expires_at: null,
    created_at: Date.now(),
    issued_by_session_id: clientSessionId,
    issued_by_pseudo: getPseudoValue()
  };

  const { error } = await db.from('moderation_actions').insert(payload);
  if (error) {
    console.debug('Retrait cooldown via Ctrl x8 impossible:', error.message);
  } else {
    setStatusMessage('Cooldown de sécurité retiré via Ctrl x8.');
    loadPanelSecurityState();
  }

  closeNoticeOverlay();
  openAdminOverlay();
}

async function removeAdminPanelCooldown(sessionId) {
  if (!isAdmin) return;
  if (!isPanelOwner()) {
    setStatusMessage('Seule la session proprietaire peut gerer le cooldown du panel.');
    return;
  }
  const targetUser = onlineUsers.get(sessionId) || { sessionId, pseudo: 'Utilisateur' };
  const confirmed = await openSiteConfirm(`Retirer le cooldown de sécurité du panel pour ${getSessionDisplayName(targetUser)} ?`);
  if (!confirmed) return;

  const payload = {
    target_session_id: sessionId,
    target_pseudo: targetUser.pseudo || getSessionDisplayName(targetUser),
    action_type: 'panel_unlock',
    reason: 'Cooldown retiré par un administrateur',
    expires_at: null,
    created_at: Date.now(),
    issued_by_session_id: clientSessionId,
    issued_by_pseudo: getPseudoValue()
  };

  const { error } = await db.from('moderation_actions').insert(payload);
  if (error) {
    setStatusMessage('Erreur retrait cooldown : ' + error.message);
    return;
  }

  if (sessionId === clientSessionId) {
    setLocalAdminLockUntil(0);
    resetAdminAttemptCount();
  }

  setStatusMessage(`Cooldown de sécurité retiré pour ${getSessionDisplayName(targetUser)}.`);
  refreshVisibleModerationStatuses();
}

async function loadAdminAccounts() {
  if (!isSuperAdmin()) return;
  const list = document.getElementById('admin-account-list');
  const feedback = document.getElementById('admin-account-feedback');
  if (!list) return;

  const { data, error } = await db
    .from('admin_accounts')
    .select('identifier, identifier_normalized, role')
    .order('role', { ascending: true })
    .order('identifier', { ascending: true });

  if (error) {
    list.innerHTML = '';
    if (feedback) feedback.textContent = 'Impossible de charger les comptes modérateurs.';
    return;
  }

  list.innerHTML = (data || []).map((account) => `
    <div class="admin-account-item">
      <span>${escHtml(account.identifier)}</span>
      <div class="admin-account-item-actions">
        <span class="admin-account-role">${account.role === 'owner' ? 'Owner' : 'Modérateur'}</span>
        ${account.role === 'moderator' ? `<button class="admin-action-btn admin-account-delete-btn" onclick="deleteModeratorAccount('${escapeJsString(account.identifier_normalized)}', '${escapeJsString(account.identifier)}')">Supprimer</button>` : ''}
      </div>
    </div>
  `).join('');
}

async function createModeratorAccount() {
  if (!isSuperAdmin()) return;
  const identifierInput = document.getElementById('new-admin-identifier');
  const passwordInput = document.getElementById('new-admin-password');
  const feedback = document.getElementById('admin-account-feedback');
  const identifier = identifierInput.value.trim();
  const password = passwordInput.value;
  const normalized = normalizeIdentifier(identifier);

  if (!identifier || !password) {
    if (feedback) feedback.textContent = 'Entrez un identifiant et un mot de passe.';
    return;
  }

  if (password.length < 8) {
    if (feedback) feedback.textContent = 'Le mot de passe doit contenir au moins 8 caractères.';
    return;
  }

  const { data: existing, error: existingError } = await db
    .from('admin_accounts')
    .select('identifier')
    .eq('identifier_normalized', normalized)
    .maybeSingle();

  if (existingError) {
    if (feedback) feedback.textContent = 'Vérification des comptes impossible.';
    return;
  }

  if (existing) {
    if (feedback) feedback.textContent = 'Cet identifiant existe déjà.';
    return;
  }

  const passwordHash = await sha256Hex(password);
  const { error } = await db.from('admin_accounts').insert({
    identifier,
    identifier_normalized: normalized,
    password_hash: passwordHash,
    role: 'moderator'
  });

  if (error) {
    if (feedback) feedback.textContent = 'Création impossible : ' + error.message;
    return;
  }

  identifierInput.value = '';
  passwordInput.value = '';
  if (feedback) feedback.textContent = `Compte modérateur créé pour ${identifier}.`;
  loadAdminAccounts();
}

async function deleteModeratorAccount(identifierNormalized, identifierLabel) {
  if (!isSuperAdmin()) return;
  const confirmed = await openSiteConfirm(`Supprimer définitivement le compte modérateur ${identifierLabel} ?`);
  if (!confirmed) return;

  const { error } = await db
    .from('admin_accounts')
    .delete()
    .eq('identifier_normalized', normalizeIdentifier(identifierNormalized))
    .eq('role', 'moderator');

  const feedback = document.getElementById('admin-account-feedback');
  if (error) {
    if (feedback) feedback.textContent = 'Suppression impossible : ' + error.message;
    return;
  }

  if (feedback) feedback.textContent = `Compte modérateur supprimé : ${identifierLabel}.`;
  loadAdminAccounts();
}

async function logoutAdminAccount() {
  if (!isAdmin) return;
  const confirmed = await openSiteConfirm('Se déconnecter du compte administrateur/modérateur ?');
  if (!confirmed) return;

  isAdmin = false;
  currentAdminAccount = null;
  moderationTargetSessionId = null;
  closeAdminAccountOverlay();
  closeModerationOverlay();
  closeSessionManagement();
  closeAdminOverlay();
  document.getElementById('admin-badge').style.display = 'none';
  document.getElementById('history-title').textContent = '— Historique';
  syncAdminControls();
  await syncPresence();
  setStatusMessage('Compte administrateur déconnecté.');
}

async function refreshSiteForEveryone() {
  if (!canRefreshEveryone()) return;
  const confirmed = await openSiteConfirm('Actualiser le site pour tout le monde maintenant ?');
  if (!confirmed) return;

  const { error } = await db.from('site_commands').insert({
    command_type: 'reload_all',
    issued_by_session_id: clientSessionId,
    issued_by_identifier: currentAdminAccount.identifier,
    created_at: Date.now()
  });

  if (error) {
    setStatusMessage('Erreur refresh global : ' + error.message);
    return;
  }

  setStatusMessage('Rafraîchissement global envoyé.');
}

function openHistory() {
  syncAdminControls();
  renderHistory();
  document.getElementById('history-panel').style.display = 'flex';
}

function closeHistory() {
  document.getElementById('history-panel').style.display = 'none';
}

function syncAdminControls() {
  document.getElementById('admin-controls').style.display = isAdmin ? 'grid' : 'none';
  const historyOpenBtn = document.querySelector('.history-open-btn');
  if (historyOpenBtn) historyOpenBtn.textContent = isAdmin ? 'Panel Administrateur' : 'Historique';
  const refreshBlock = document.getElementById('admin-refresh-block');
  const accountBlock = document.getElementById('admin-account-block');
  if (refreshBlock) refreshBlock.style.display = canRefreshEveryone() ? 'block' : 'none';
  if (accountBlock) accountBlock.style.display = isSuperAdmin() ? 'block' : 'none';
  const blockBtn = document.getElementById('toggle-block-btn');
  blockBtn.textContent = messageBlockEnabled
    ? 'RÉAUTORISER LES NOUVELLES ANNONCES'
    : 'BLOQUER LES NOUVELLES ANNONCES';
  blockBtn.classList.toggle('is-blocked', messageBlockEnabled);
  document.getElementById('notification-input').value = persistentNotification.active ? persistentNotification.text : '';
  updateSendButtonState();
  if (isAdmin) {
    renderOnlineUsers();
    if (isSuperAdmin()) loadAdminAccounts();
  }
}

function renderHistory() {
  const list = document.getElementById('history-list');
  const history = getHistory();
  list.innerHTML = '';

  if (history.length === 0) {
    list.innerHTML = '<div style="color:#6b6a65;text-align:center;margin-top:2rem;font-size:0.9rem;letter-spacing:0.1em;">Aucune annonce dans cet historique.</div>';
    return;
  }

  history.forEach(({ pseudo, msg, id, ts }) => {
    const item = document.createElement('div');
    const date = new Date(ts).toLocaleString('fr-FR', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
    item.className = 'history-item';
    item.dataset.id = id || '';
    item.innerHTML = `
      <div class="history-item-content">
        <div class="history-item-meta">
          <span class="history-pseudo">${escHtml(pseudo)}</span>
          <span class="history-date">${date}</span>
        </div>
        <div class="history-msg">${escHtml(msg)}</div>
      </div>
      ${isAdmin && id ? `<button class="history-delete-btn" onclick="adminDeleteMessage('${id}', this.closest('.history-item'))">SUPPRIMER</button>` : ''}
    `;
    list.appendChild(item);
  });
}

async function adminDeleteMessage(id, el) {
  if (!isAdmin || !id) return;
  const confirmed = await openSiteConfirm('Supprimer cette annonce définitivement ?');
  if (!confirmed) return;

  const { error } = await db.from('messages').delete().eq('id', id);
  if (error) {
    setStatusMessage('Erreur suppression : ' + error.message);
    return;
  }

  pendingMessages = pendingMessages.filter((message) => message.id !== id);
  removeFromHistory(id);
  renderHistory();
  syncFeedWithLatestHistory();
}

async function deleteAllMessages() {
  if (!isAdmin) return;
  const confirmed = await openSiteConfirm('Supprimer toutes les annonces et vider l’historique ?');
  if (!confirmed) return;

  const { error } = await db.from('messages').delete().not('id', 'is', null);
  if (error) {
    setStatusMessage('Erreur suppression totale : ' + error.message);
    return;
  }

  pendingMessages = [];
  clearHistory();
  renderHistory();
  syncFeedWithLatestHistory();
}

function toggleMessageBlock() {
  if (!isAdmin) return;
  messageBlockEnabled = !messageBlockEnabled;
  persistAdminState();
  syncAdminControls();
  setStatusMessage(
    messageBlockEnabled
      ? 'Les nouvelles annonces sont bloquées.'
      : 'Les nouvelles annonces sont de nouveau autorisées.'
  );
}

function activatePersistentNotification() {
  if (!isAdmin) return;
  const value = document.getElementById('notification-input').value.trim();
  if (!value) {
    setStatusMessage('Entrez un texte pour activer la notification.');
    return;
  }

  persistentNotification = { active: true, text: value };
  persistAdminState();
  syncAdminControls();
  renderPersistentNotification();
}

async function deactivatePersistentNotification() {
  if (!isAdmin || !persistentNotification.active) return;
  const confirmed = await openSiteConfirm('Désactiver la notification en cours ?');
  if (!confirmed) return;

  persistentNotification = { active: false, text: '' };
  persistAdminState();
  syncAdminControls();
  renderPersistentNotification();
}

function renderPersistentNotification() {
  const box = document.getElementById('site-notification');
  const viewport = document.querySelector('.site-notification-viewport');
  const staticEl = document.getElementById('site-notification-static');
  const marqueeEl = document.getElementById('site-notification-marquee');
  const marqueeTextEl = document.getElementById('site-notification-marquee-text');

  if (!(persistentNotification.active && persistentNotification.text.trim())) {
    staticEl.textContent = '';
    marqueeTextEl.textContent = '';
    staticEl.classList.add('hidden');
    marqueeEl.classList.add('hidden');
    box.classList.add('hidden');
    return;
  }

  box.classList.remove('hidden');
  staticEl.classList.remove('hidden');
  marqueeEl.classList.add('hidden');
  marqueeTextEl.style.removeProperty('--notification-start');
  marqueeTextEl.style.removeProperty('--notification-end');
  marqueeTextEl.style.removeProperty('--notification-duration');
  staticEl.textContent = persistentNotification.text;
  marqueeTextEl.textContent = persistentNotification.text;

  requestAnimationFrame(() => {
    if (staticEl.scrollWidth > viewport.clientWidth) {
      const distance = viewport.clientWidth + marqueeTextEl.scrollWidth;
      const duration = Math.max(10, distance / 85);
      staticEl.classList.add('hidden');
      marqueeEl.classList.remove('hidden');
      marqueeTextEl.style.setProperty('--notification-start', `${viewport.clientWidth}px`);
      marqueeTextEl.style.setProperty('--notification-end', `${-marqueeTextEl.scrollWidth}px`);
      marqueeTextEl.style.setProperty('--notification-duration', `${duration}s`);
    }
  });
}

function loadVoices() {
  const voices = speechSynthesisApi ? speechSynthesisApi.getVoices() : [];
  maleVoice =
    voices.find((v) => v.lang.startsWith('fr') && /thomas|nicolas|henri|pierre|jean/i.test(v.name)) ||
    voices.find((v) => v.lang === 'fr-FR') ||
    voices.find((v) => v.lang.startsWith('fr')) ||
    null;
}

if (speechSynthesisApi) {
  speechSynthesisApi.onvoiceschanged = loadVoices;
}
loadVoices();

function startClock() {
  const el = document.getElementById('intro-clock');
  const tick = () => {
    const now = new Date();
    const h = String(now.getHours()).padStart(2, '0');
    const m = String(now.getMinutes()).padStart(2, '0');
    const s = String(now.getSeconds()).padStart(2, '0');
    el.textContent = `${h} : ${m} : ${s}`;
  };
  tick();
  return setInterval(tick, 1000);
}

function showScreen(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  document.getElementById(id).classList.add('active');
}

window.addEventListener('DOMContentLoaded', () => {
  installAudioUnlockListeners();
  const entryButton = document.getElementById('entry-button');
  if (entryButton) entryButton.focus();
  const pseudoInput = document.getElementById('pseudo');
  if (pseudoInput && sessionPseudo) pseudoInput.value = sessionPseudo;
});

async function enterSiteWithSound() {
  if ((moderationState.ban && !isExpiredAction(moderationState.ban)) || (moderationState.kick && !isExpiredAction(moderationState.kick))) {
    applyModerationState();
    return;
  }

  const overlay = document.getElementById('entry-overlay');
  const button = document.getElementById('entry-button');
  if (button) {
    button.disabled = true;
    button.textContent = 'Activation du son...';
  }

  await ensureIntroAudioContextReady();
  const unlocked = await unlockPresenterAudio();

  if (button) {
    button.disabled = false;
    button.textContent = 'Accéder au site';
  }

  if (!unlocked) {
    if (button) button.textContent = 'Réessayer pour entrer';
    return;
  }

  if (overlay) overlay.style.display = 'none';
  await playIntroSound();
  startSiteExperience();
}

async function playIntroSound() {
  try {
    const ctx = await ensureIntroAudioContextReady();
    const beeps = [
      { t: 0.08, freq: 880, dur: 0.08 },
      { t: 0.58, freq: 880, dur: 0.08 },
      { t: 1.08, freq: 880, dur: 0.08 },
      { t: 1.58, freq: 880, dur: 0.08 },
      { t: 2.08, freq: 880, dur: 0.08 },
      { t: 2.58, freq: 1100, dur: 0.25 }
    ];
    beeps.forEach(({ t, freq, dur }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.value = freq;
      osc.type = 'sine';
      gain.gain.setValueAtTime(0.35, ctx.currentTime + t);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + dur);
      osc.start(ctx.currentTime + t);
      osc.stop(ctx.currentTime + t + dur + 0.05);
    });
  } catch (error) {
    console.log('Audio non disponible');
  }
}

async function loadInitialMessages() {
  const { data, error } = await db
    .from('messages')
    .select('*')
    .order('ts', { ascending: false })
    .limit(200);

  if (error) {
    console.error('Erreur:', error.message);
    return;
  }

  clearHistory();

  if (data && data.length) {
    data.forEach((item) => {
      saveMessageToHistory(item.pseudo, item.msg, item.id);
    });

    const latest = getLatestHistoryItem();
    if (latest) {
      displayMessageInFeed(latest.pseudo, latest.msg);
      showListenButton(latest.pseudo, latest.msg);
    }
  } else {
    displayIdleFeed();
    document.getElementById('voice-indicator').innerHTML = '';
  }
}

function showListenButton(pseudo, msg) {
  if (needsUserAudioActivation()) {
    renderVoiceActivationPrompt(msg, false);
    return;
  }

  const indicator = document.getElementById('voice-indicator');
  indicator.innerHTML = '';
  const btn = document.createElement('button');
  btn.textContent = 'Écouter cette annonce';
  btn.style.cssText = [
    'margin-top:0.5rem',
    'padding:0.5rem 1.5rem',
    'background:none',
    'border:1px solid #a07830',
    'color:#c9a84c',
    'font-size:0.82rem',
    'letter-spacing:0.12em',
    'text-transform:uppercase',
    'border-radius:4px',
    'cursor:pointer'
  ].join(';');
  btn.onclick = async () => {
    await speakPrivately(msg);
  };
  indicator.appendChild(btn);
}

async function speakPrivately(text) {
  if (!speechSynthesisApi) return;
  if (needsUserAudioActivation()) {
    renderVoiceActivationPrompt(text, false);
    return;
  }
  const utterance = buildUtterance(text);
  speechSynthesisApi.cancel();
  keepSpeechAlive();
  speechSynthesisApi.speak(utterance);
}

function subscribeToMessages() {
  const channel = db.channel('highland-realtime');
  const handleIncomingMessage = (payload) => {
    const { id, pseudo, msg } = payload.new;
    saveMessageToHistory(pseudo, msg, id);
    displayMessageInFeed(pseudo, msg);
    showListenButton(pseudo, msg);

    if (messageBlockEnabled) return;

    pendingMessages.push({ id, pseudo, msg });
    if (!isBroadcasting) processNextMessage();
  };

  const handleDeletedMessage = (payload) => {
    const deletedId = payload.old?.id;
    if (!deletedId) return;
    pendingMessages = pendingMessages.filter((message) => message.id !== deletedId);
    removeFromHistory(deletedId);
    renderHistory();
    syncFeedWithLatestHistory();
  };

  channel.on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, handleIncomingMessage);
  channel.on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages' }, handleIncomingMessage);
  channel.on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'messages' }, handleDeletedMessage);
  channel.subscribe();
}

function processNextMessage() {
  if (pendingMessages.length === 0) {
    isBroadcasting = false;
    return;
  }

  if (needsUserAudioActivation()) {
    isBroadcasting = false;
    renderVoiceActivationPrompt('', true);
    return;
  }

  isBroadcasting = true;
  const { pseudo, msg } = pendingMessages.shift();
  broadcastMessage(pseudo, msg);
}

async function broadcastMessage(pseudo, msg) {
  showScreen('screen-tv');
  playStaticEffect();
  document.getElementById('tv-author').textContent = pseudo.toUpperCase();
  fillTvMessageText(msg);
  setTickerMessage(`Bienvenue sur High Land - ${pseudo} : ${msg}`);

  try {
    await speakOnTV(msg);
  } finally {
    setTimeout(() => {
      showScreen('screen-messages');
      setTimeout(processNextMessage, 500);
    }, 900);
  }
}

function setTickerMessage(text) {
  const container = document.getElementById('ticker-text');
  container.innerHTML = '';

  const track = document.createElement('span');
  track.className = 'ticker-text-track';
  track.textContent = text;
  container.appendChild(track);

  requestAnimationFrame(() => {
    const start = container.clientWidth;
    const end = -track.offsetWidth;
    const distance = start + track.offsetWidth;
    const duration = Math.max(9, distance / 95);
    container.style.setProperty('--ticker-start', `${start}px`);
    container.style.setProperty('--ticker-end', `${end}px`);
    container.style.setProperty('--ticker-duration', `${duration}s`);
  });
}

function playStaticEffect() {
  const el = document.getElementById('tv-static');
  el.classList.remove('hidden');
  const canvas = document.createElement('canvas');
  canvas.width = 200;
  canvas.height = 112;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(200, 112);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = Math.random() * 255;
    img.data[i] = v;
    img.data[i + 1] = v;
    img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  el.style.backgroundImage = `url(${canvas.toDataURL()})`;
  el.style.backgroundSize = 'cover';
  setTimeout(() => el.classList.add('hidden'), 700);
}

function fillTvMessageText(text) {
  const container = document.getElementById('tv-msg-text');
  container.innerHTML = '';
  container.style.fontSize = '';

  text.split(' ').forEach((word, i) => {
    const span = document.createElement('span');
    span.className = 'word';
    span.textContent = (i > 0 ? ' ' : '') + word;
    container.appendChild(span);
  });

  fitTvText(container);
}

function fitTvText(container) {
  const maxHeight = container.parentElement.clientHeight - 24;
  let fontSize = Math.min(window.innerWidth * 0.018, 16);
  const minFontSize = 8;
  container.style.fontSize = `${fontSize}px`;

  while (fontSize > minFontSize && container.scrollHeight > maxHeight) {
    fontSize -= 0.5;
    container.style.fontSize = `${fontSize}px`;
  }
}

function buildUtterance(text) {
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = 'fr-FR';
  utterance.rate = 0.84;
  utterance.pitch = 0.78;
  utterance.volume = 1;
  if (maleVoice) utterance.voice = maleVoice;
  return utterance;
}

function speakOnTV(text) {
  return new Promise((resolve) => {
    const fallbackDuration = estimateSpeechDuration(text);

    if (!speechSynthesisApi) {
      setTimeout(resolve, fallbackDuration);
      return;
    }

    const mouth = document.getElementById('anchor-mouth');
    let finished = false;
    let fallbackTimer = null;
    let mouthInterval = null;
    let speechStarted = false;
    const utterance = buildUtterance(text);

    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(fallbackTimer);
      clearInterval(mouthInterval);
      mouth.classList.remove('talking');
      resolve();
    };

    speechSynthesisApi.cancel();
    keepSpeechAlive();

    mouthInterval = setInterval(() => {
      mouth.classList.toggle('talking');
      keepSpeechAlive();
    }, 150);

    fallbackTimer = setTimeout(finish, fallbackDuration + 1800);

    utterance.onstart = () => {
      speechStarted = true;
      clearTimeout(fallbackTimer);
      fallbackTimer = setTimeout(finish, fallbackDuration + 1800);
      keepSpeechAlive();
    };

    utterance.onend = () => setTimeout(finish, 120);
    utterance.onerror = (event) => {
      console.debug('Lecture TV indisponible, maintien du mode de secours:', event?.error || event);
      if (!speechStarted) return;
      fallbackTimer = setTimeout(finish, 900);
    };

    setTimeout(() => {
      speechSynthesisApi.speak(utterance);
      keepSpeechAlive();
    }, 120);
  });
}

function estimateSpeechDuration(text) {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const commaPauses = (text.match(/[,:;]/g) || []).length * 120;
  const sentencePauses = (text.match(/[.!?]/g) || []).length * 220;
  return Math.max(1800, words * 320 + commaPauses + sentencePauses);
}

function displayMessageInFeed(author, text) {
  document.querySelector('#message-display .meta').innerHTML =
    `Annonce de <span class="author">${escHtml(author)}</span>`;
  const container = document.getElementById('message-text');
  container.innerHTML = '';
  text.split(' ').forEach((word, i) => {
    const span = document.createElement('span');
    span.className = 'word';
    span.id = 'w' + i;
    span.textContent = (i > 0 ? ' ' : '') + word;
    container.appendChild(span);
  });
}

function displayIdleFeed() {
  document.querySelector('#message-display .meta').textContent = 'En attente d\'une annonce...';
  document.getElementById('message-text').textContent = '';
}

async function sendMessage() {
  const pseudo = getPseudoValue();
  const msg = document.getElementById('msg').value.trim();
  if (!msg) return;
  persistPseudo(pseudo);
  await syncPresence();

  if (needsUserAudioActivation()) {
    const unlocked = await unlockPresenterAudio();
    if (!unlocked) {
      renderVoiceActivationPrompt('', true);
      return;
    }
  }

  if (messageBlockEnabled) {
    setStatusMessage('Les nouvelles annonces sont bloquées.');
    return;
  }

  if (moderationState.ban && !isExpiredAction(moderationState.ban)) {
    setStatusMessage('Envoi impossible : vous êtes banni.');
    applyModerationState();
    return;
  }

  if (moderationState.kick && !isExpiredAction(moderationState.kick)) {
    setStatusMessage('Envoi impossible : vous avez été expulsé.');
    applyModerationState();
    return;
  }

  if (moderationState.mute && !isExpiredAction(moderationState.mute)) {
    setStatusMessage(buildModerationNotice('mute', moderationState.mute));
    renderModerationAlert(buildModerationNotice('mute', moderationState.mute), false);
    return;
  }

  const btn = document.getElementById('send-btn');
  btn.disabled = true;
  btn.textContent = 'Annonce en cours...';

  const { error } = await db.from('messages').insert({ pseudo, msg, ts: Date.now() });
  if (error) {
    console.error('Erreur:', error.message);
    setStatusMessage('Erreur : ' + error.message);
  } else {
    document.getElementById('msg').value = '';
  }

  btn.disabled = false;
  updateSendButtonState();
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
