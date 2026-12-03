if (typeof importScripts === "function") {
  importScripts("data/sites.js");
}

const api = typeof browser !== "undefined" ? browser : chrome;

const BLOCKED_PAGE = api.runtime.getURL("blocked/blocked.html");

const DYNAMIC_RULE_START_ID = 1000;

// Base allowance shared by every site that is not permanently blocked.
const DAILY_LIMIT = 30 * 60 * 1000;

// One-time top-up the user can claim after the base allowance is gone.
const EMERGENCY_LIMIT = 15 * 60 * 1000;

// Fires at the exact moment the remaining time hits zero.
const SESSION_ALARM = "focus-guard-session-expiry";

// Periodic flush so usage is persisted even if the service worker is
// torn down. Chrome clamps periodic alarms to 30 seconds.
const TICK_ALARM = "focus-guard-tick";

const TICK_PERIOD_MINUTES = 0.5;

// =========================
// Local date
// =========================

function getLocalDateKey(date = new Date()) {
  const year = date.getFullYear();

  const month = String(date.getMonth() + 1).padStart(2, "0");

  const day = String(date.getDate()).padStart(2, "0");

  return `${year}-${month}-${day}`;
}

// =========================
// Settings
// =========================

async function getSettings() {
  const result = await api.storage.local.get(["sites", "protectionEnabled"]);

  let sites = result.sites;

  if (!Array.isArray(sites) || sites.length === 0) {
    sites =
      typeof DEFAULT_SITES !== "undefined"
        ? DEFAULT_SITES.map((site) => ({
            ...site,
          }))
        : [];

    await api.storage.local.set({
      sites,
    });
  }

  return {
    sites,

    protectionEnabled: result.protectionEnabled !== false,
  };
}

// =========================
// Daily usage
// =========================
//
// There is ONE counter: `dailyUsed`, the total time spent on allowed
// sites today. The allowance it is measured against grows by
// EMERGENCY_LIMIT once the emergency pass is claimed.
//
// The previous version kept `dailyUsed` and `emergencyUsed` as separate
// counters that had to be kept in sync by hand, which is what let the
// two disagree and re-block early.

async function getDailyUsage() {
  const result = await api.storage.local.get([
    "dailyUsed",
    "emergencyClaimed",
    "lastResetDate",
  ]);

  const today = getLocalDateKey();

  if (result.lastResetDate !== today) {
    const freshUsage = {
      dailyUsed: 0,

      emergencyClaimed: false,

      lastResetDate: today,
    };

    await api.storage.local.set(freshUsage);

    // Clear the retired single-site field left by older versions.
    await api.storage.local.remove(["emergencyUsed", "emergencyAccessSiteId"]);

    return freshUsage;
  }

  return {
    dailyUsed: result.dailyUsed || 0,

    emergencyClaimed: result.emergencyClaimed === true,

    lastResetDate: result.lastResetDate,
  };
}

// =========================
// Allowance / remaining
// =========================

function getAllowance(usage) {
  return DAILY_LIMIT + (usage.emergencyClaimed ? EMERGENCY_LIMIT : 0);
}

function getTimeRemaining(usage) {
  return Math.max(0, getAllowance(usage) - usage.dailyUsed);
}

// How much of the base 30 minutes is left (never counts emergency time).
function getNormalTimeRemaining(usage) {
  return Math.max(0, DAILY_LIMIT - usage.dailyUsed);
}

// Emergency time is simply whatever was spent beyond the base limit.
function getEmergencyUsed(usage) {
  if (!usage.emergencyClaimed) {
    return 0;
  }

  return Math.min(EMERGENCY_LIMIT, Math.max(0, usage.dailyUsed - DAILY_LIMIT));
}

function getEmergencyTimeRemaining(usage) {
  if (!usage.emergencyClaimed) {
    return EMERGENCY_LIMIT;
  }

  return Math.max(0, EMERGENCY_LIMIT - getEmergencyUsed(usage));
}

// =========================
// Active session
// =========================

async function getActiveSession() {
  const result = await api.storage.local.get(["activeSession"]);

  return result.activeSession || null;
}

async function setActiveSession(session) {
  if (!session) {
    await api.storage.local.remove("activeSession");

    await api.alarms.clear(SESSION_ALARM);

    return;
  }

  await api.storage.local.set({
    activeSession: session,
  });
}

function scheduleSessionExpiry(session) {
  api.alarms.create(SESSION_ALARM, {
    when: session.expiresAt,
  });
}

// =========================
// Find site
// =========================

function getSiteFromUrl(url, sites) {
  if (!url) {
    return null;
  }

  try {
    const parsed = new URL(url);

    const hostname = parsed.hostname.toLowerCase();

    return (
      sites.find((site) =>
        site.domains.some((domain) => {
          const normalized = domain.toLowerCase().replace(/^www\./, "");

          return hostname === normalized || hostname.endsWith(`.${normalized}`);
        })
      ) || null
    );
  } catch {
    return null;
  }
}

// =========================
// Create DNR rule
// =========================

function createRule(site, ruleId) {
  const domainPattern = site.domains
    .map((domain) => domain.replace(/\./g, "\\."))
    .join("|");

  return {
    id: ruleId,

    priority: 1,

    action: {
      type: "redirect",

      redirect: {
        regexSubstitution: `${BLOCKED_PAGE}?url=\\0`,
      },
    },

    condition: {
      regexFilter: `^https?://([^/]+\\.)?(${domainPattern})([/?#].*)?$`,

      resourceTypes: ["main_frame"],
    },
  };
}

// =========================
// Update blocking rules
// =========================

async function updateBlockingRules() {
  const { sites, protectionEnabled } = await getSettings();

  const usage = await getDailyUsage();

  const existingRules = await api.declarativeNetRequest.getDynamicRules();

  const oldRuleIds = existingRules.map((rule) => rule.id);

  const newRules = [];

  // -------------------------
  // Protection OFF
  // -------------------------

  if (!protectionEnabled) {
    await api.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: oldRuleIds,

      addRules: [],
    });

    console.log("Focus Shield: blocking disabled");

    return;
  }

  const remaining = getTimeRemaining(usage);

  // -------------------------
  // Build rules
  // -------------------------

  for (const site of sites) {
    // A site the user switched to BLOCKED is always blocked. Everything
    // else is blocked only once the shared allowance runs out, and the
    // emergency pass extends that allowance for ALL of them at once.
    const shouldBlock = site.blocked === true || remaining <= 0;

    if (!shouldBlock) {
      continue;
    }

    newRules.push(createRule(site, DYNAMIC_RULE_START_ID + newRules.length));
  }

  await api.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: oldRuleIds,

    addRules: newRules,
  });

  console.log(
    `Focus Shield: ${newRules.length} rules active, ${Math.round(
      remaining / 1000
    )}s remaining`
  );
}

// =========================
// Session accounting
// =========================

// Credits the time elapsed so far and moves the session's start marker
// forward. Safe to call as often as we like.
async function flushActiveSession() {
  const session = await getActiveSession();

  if (!session) {
    return null;
  }

  const now = Date.now();

  const elapsed = Math.max(0, now - session.startedAt);

  if (elapsed <= 0) {
    return session;
  }

  const usage = await getDailyUsage();

  const remaining = getTimeRemaining(usage);

  const dailyUsed = usage.dailyUsed + Math.min(elapsed, remaining);

  await api.storage.local.set({
    dailyUsed,
  });

  session.startedAt = now;

  await api.storage.local.set({
    activeSession: session,
  });

  return session;
}

async function finishActiveSession() {
  const session = await getActiveSession();

  if (!session) {
    return;
  }

  await flushActiveSession();

  await setActiveSession(null);

  await updateBlockingRules();
}

// =========================
// Start session
// =========================

async function startSession(tabId, url) {
  const { sites, protectionEnabled } = await getSettings();

  if (!protectionEnabled) {
    return;
  }

  const site = getSiteFromUrl(url, sites);

  if (!site) {
    return;
  }

  // Permanently blocked sites never open a session.
  if (site.blocked === true) {
    return;
  }

  const usage = await getDailyUsage();

  const remaining = getTimeRemaining(usage);

  if (remaining <= 0) {
    return;
  }

  const startedAt = Date.now();

  const session = {
    tabId,

    siteId: site.id,

    startedAt,

    expiresAt: startedAt + remaining,

    // Kept for display only: are we into the emergency top-up?
    isEmergency: usage.dailyUsed >= DAILY_LIMIT,
  };

  await setActiveSession(session);

  scheduleSessionExpiry(session);
}

// =========================
// Session expiry
// =========================

async function redirectExpiredSession(session) {
  try {
    const tab = await api.tabs.get(session.tabId);

    const { sites, protectionEnabled } = await getSettings();

    if (
      !protectionEnabled ||
      getSiteFromUrl(tab.url, sites)?.id !== session.siteId
    ) {
      return;
    }

    const usage = await getDailyUsage();

    if (getTimeRemaining(usage) > 0) {
      return;
    }

    await api.tabs.update(session.tabId, {
      url: `${BLOCKED_PAGE}?url=${encodeURIComponent(tab.url)}`,
    });
  } catch {
    // The tab may have been closed or navigated before the alarm fired.
  }
}

async function expireActiveSession() {
  const session = await getActiveSession();

  if (!session) {
    return;
  }

  await flushActiveSession();

  const usage = await getDailyUsage();

  if (getTimeRemaining(usage) > 0) {
    // Time was added (emergency pass claimed), so keep going.
    const refreshed = await getActiveSession();

    if (refreshed) {
      refreshed.expiresAt = Date.now() + getTimeRemaining(usage);

      await api.storage.local.set({ activeSession: refreshed });

      scheduleSessionExpiry(refreshed);
    }

    return;
  }

  await setActiveSession(null);

  await updateBlockingRules();

  await redirectExpiredSession(session);
}

// Runs every 30 seconds so usage stays accurate and blocking kicks in
// on time even if the service worker was asleep.
async function tick() {
  const session = await flushActiveSession();

  if (!session) {
    return;
  }

  const usage = await getDailyUsage();

  if (getTimeRemaining(usage) <= 0) {
    await setActiveSession(null);

    await updateBlockingRules();

    await redirectExpiredSession(session);
  }
}

// =========================
// Emergency access
// =========================

// Grants EVERY non-permanently-blocked site 15 more minutes by raising
// the shared allowance. No site picker.
async function activateEmergencyAccess() {
  const { protectionEnabled } = await getSettings();

  if (!protectionEnabled) {
    return {
      success: false,

      reason: "protection-disabled",
    };
  }

  await flushActiveSession();

  const usage = await getDailyUsage();

  if (usage.dailyUsed < DAILY_LIMIT) {
    return {
      success: false,

      reason: "normal-time-remaining",
    };
  }

  if (usage.emergencyClaimed) {
    return {
      success: false,

      reason: "emergency-already-used",
    };
  }

  await api.storage.local.set({
    emergencyClaimed: true,
  });

  await updateBlockingRules();

  // If a tab is already sitting on an allowed site, restart its clock.
  const session = await getActiveSession();

  if (session) {
    const refreshed = await getDailyUsage();

    session.startedAt = Date.now();

    session.expiresAt = Date.now() + getTimeRemaining(refreshed);

    session.isEmergency = true;

    await api.storage.local.set({ activeSession: session });

    scheduleSessionExpiry(session);
  }

  return {
    success: true,
  };
}

// =========================
// Session queue
// =========================

let sessionOperation = Promise.resolve();

function queueSessionOperation(operation) {
  sessionOperation = sessionOperation.catch(() => {}).then(operation);

  return sessionOperation;
}

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SESSION_ALARM) {
    return queueSessionOperation(expireActiveSession);
  }

  if (alarm.name === TICK_ALARM) {
    return queueSessionOperation(tick);
  }
});

// =========================
// Tab activated
// =========================

api.tabs.onActivated.addListener((activeInfo) => {
  return queueSessionOperation(async () => {
    await finishActiveSession();

    try {
      const tab = await api.tabs.get(activeInfo.tabId);

      await startSession(tab.id, tab.url);
    } catch {
      // Tab closed.
    }
  });
});

// =========================
// URL changed
// =========================

api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url) {
    return;
  }

  return queueSessionOperation(async () => {
    const activeSession = await getActiveSession();

    const { sites } = await getSettings();

    const nextSite = getSiteFromUrl(changeInfo.url, sites);

    // Single-page apps fire this constantly while staying on the same
    // site. Keep the existing session running instead of tearing it
    // down and rebuilding it on every internal navigation.
    if (
      activeSession &&
      activeSession.tabId === tabId &&
      nextSite &&
      nextSite.id === activeSession.siteId
    ) {
      await flushActiveSession();

      return;
    }

    if (activeSession && activeSession.tabId === tabId) {
      await finishActiveSession();
    }

    if (tab.active) {
      await startSession(tabId, changeInfo.url);
    }
  });
});

// =========================
// Tab closed
// =========================

api.tabs.onRemoved.addListener((tabId) => {
  return queueSessionOperation(async () => {
    const session = await getActiveSession();

    if (session && session.tabId === tabId) {
      await finishActiveSession();
    }
  });
});

// =========================
// Window focus
// =========================

api.windows.onFocusChanged.addListener((windowId) => {
  return queueSessionOperation(async () => {
    await finishActiveSession();

    if (windowId === api.windows.WINDOW_ID_NONE) {
      return;
    }

    try {
      const tabs = await api.tabs.query({
        active: true,

        windowId,
      });

      if (tabs.length > 0) {
        await startSession(tabs[0].id, tabs[0].url);
      }
    } catch {
      // Window closed.
    }
  });
});

// =========================
// Status payload
// =========================

async function buildStatus() {
  const session = await getActiveSession();

  const usage = await getDailyUsage();

  // Include time accrued by a session that is still running but has not
  // been flushed to storage yet, so the popup counts down smoothly.
  let dailyUsed = usage.dailyUsed;

  if (session) {
    const elapsed = Math.max(0, Date.now() - session.startedAt);

    dailyUsed = Math.min(getAllowance(usage), dailyUsed + elapsed);
  }

  const live = {
    dailyUsed,

    emergencyClaimed: usage.emergencyClaimed,
  };

  return {
    success: true,

    dailyUsed,

    dailyLimit: DAILY_LIMIT,

    emergencyLimit: EMERGENCY_LIMIT,

    emergencyClaimed: usage.emergencyClaimed,

    emergencyUsed: getEmergencyUsed(live),

    normalRemaining: getNormalTimeRemaining(live),

    emergencyRemaining: getEmergencyTimeRemaining(live),

    totalRemaining: getTimeRemaining(live),

    exhausted: getTimeRemaining(live) <= 0,

    activeSession: session
      ? {
          siteId: session.siteId,

          isEmergency: session.isEmergency,
        }
      : null,
  };
}

// =========================
// Messages
// =========================

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Timer status
  if (message?.action === "get_timer_status") {
    buildStatus()
      .then(sendResponse)
      .catch((error) => {
        console.error("Timer status failed:", error);

        sendResponse({
          success: false,
        });
      });

    return true;
  }

  // Block page context
  if (message?.action === "get_block_info") {
    (async () => {
      try {
        const { sites, protectionEnabled } = await getSettings();

        const site = getSiteFromUrl(message.url, sites);

        const status = await buildStatus();

        let reason = "blocked";

        if (site) {
          reason =
            site.blocked === true ? "always-blocked" : "budget-exhausted";
        }

        sendResponse({
          ...status,

          site: site
            ? { id: site.id, name: site.name, icon: site.icon }
            : null,

          reason,

          protectionEnabled,

          // The pass is offered only for sites that are not permanently
          // blocked, and only once the base allowance is spent.
          emergencyAvailableForSite:
            !!site &&
            site.blocked !== true &&
            status.normalRemaining <= 0 &&
            !status.emergencyClaimed,
        });
      } catch (error) {
        console.error("get_block_info failed:", error);

        sendResponse({
          success: false,
        });
      }
    })();

    return true;
  }

  // Emergency
  if (message?.action === "claim_emergency_pass") {
    queueSessionOperation(activateEmergencyAccess)
      .then((result) => {
        sendResponse(result);
      })
      .catch((error) => {
        console.error("Emergency failed:", error);

        sendResponse({
          success: false,

          reason: "internal-error",
        });
      });

    return true;
  }
});

// =========================
// Initialization
// =========================

async function initialize() {
  try {
    await getSettings();

    api.alarms.create(TICK_ALARM, {
      periodInMinutes: TICK_PERIOD_MINUTES,
    });

    const session = await getActiveSession();

    if (session) {
      await flushActiveSession();

      const usage = await getDailyUsage();

      const remaining = getTimeRemaining(usage);

      if (remaining <= 0) {
        await setActiveSession(null);

        await redirectExpiredSession(session);
      } else {
        const refreshed = await getActiveSession();

        if (refreshed) {
          refreshed.expiresAt = Date.now() + remaining;

          await api.storage.local.set({ activeSession: refreshed });

          scheduleSessionExpiry(refreshed);
        }
      }
    }

    await updateBlockingRules();

    console.log("Focus Shield initialized successfully");
  } catch (error) {
    console.error("Focus Shield initialization failed:", error);
  }
}

api.runtime.onStartup.addListener(initialize);

api.runtime.onInstalled.addListener(initialize);

api.storage.onChanged.addListener((changes) => {
  if (changes.sites || changes.protectionEnabled) {
    updateBlockingRules().catch((error) => {
      console.error("Failed to update DNR:", error);
    });
  }
});

// Start immediately
initialize();
