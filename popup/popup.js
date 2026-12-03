// =========================
// DOM
// =========================

const sitesList = document.getElementById("sites-list");

const siteCount = document.getElementById("site-count");

const protectionIndicator = document.getElementById("protection-indicator");

const protectionText = document.getElementById("protection-text");

// Timer elements from CURRENT popup.html
const timerWidget = document.getElementById("social-timer-widget");

const timerCountdown = document.getElementById("timer-countdown");

const timerStatusBadge = document.getElementById("timer-status-badge");

const timerInfoText = document.getElementById("timer-info-text");

const emergencyButton = document.getElementById("claim-emergency-btn");

// Add website
const addSiteButton = document.getElementById("add-site");

const addSiteModal = document.getElementById("add-site-modal");

const closeModalButton = document.getElementById("close-modal");

const cancelAddButton = document.getElementById("cancel-add");

const addSiteForm = document.getElementById("add-site-form");

const siteNameInput = document.getElementById("site-name");

const siteDomainInput = document.getElementById("site-domain");

const formError = document.getElementById("form-error");

// Delete
const deleteModal = document.getElementById("delete-modal");

const closeDeleteModalButton = document.getElementById("close-delete-modal");

const cancelDeleteButton = document.getElementById("cancel-delete");

const confirmDeleteButton = document.getElementById("confirm-delete");

const deleteMessage = document.getElementById("delete-message");

// =========================
// State
// =========================

let sites = [];

let protectionEnabled = true;

let siteToDelete = null;

// True once the shared daily allowance (plus emergency) is spent.
// While true every site renders as locked/BLOCKED.
let timeExhausted = false;

let timerInterval = null;

// =========================
// Constants
// =========================

const DAILY_LIMIT = 30 * 60 * 1000;

const EMERGENCY_LIMIT = 15 * 60 * 1000;

// =========================
// Initialize
// =========================

async function initialize() {
  try {
    const stored = await api.storage.local.get(["sites", "protectionEnabled"]);

    // -------------------------
    // Load sites
    // -------------------------

    if (Array.isArray(stored.sites) && stored.sites.length > 0) {
      sites = stored.sites;
    } else {
      sites = DEFAULT_SITES.map((site) => ({
        ...site,
      }));

      await api.storage.local.set({
        sites,
      });
    }

    // -------------------------
    // Protection state
    // -------------------------

    if (typeof stored.protectionEnabled === "boolean") {
      protectionEnabled = stored.protectionEnabled;
    }

    renderProtection();

    renderSites();

    await refreshTimer();

    startTimer();

    console.log("Focus Shield popup initialized");
  } catch (error) {
    console.error("Focus Shield popup failed:", error);
  }
}

// =========================
// Protection
// =========================

function renderProtection() {
  if (!protectionIndicator) {
    return;
  }

  if (protectionEnabled) {
    protectionIndicator.classList.remove("inactive");

    protectionText.textContent = "Protection Active";
  } else {
    protectionIndicator.classList.add("inactive");

    protectionText.textContent = "Protection Disabled";
  }
}

// =========================
// Sites
// =========================

function renderSites() {
  if (!sitesList) {
    console.error("sites-list element not found");

    return;
  }

  sitesList.innerHTML = "";

  const blockedCount = timeExhausted
    ? sites.length
    : sites.filter((site) => site.blocked).length;

  if (siteCount) {
    siteCount.textContent = `${blockedCount} blocked`;
  }

  updateTimerWidgetVisibility();

  for (const site of sites) {
    const siteElement = document.createElement("div");

    siteElement.className = "site";

    // A site is shown as blocked either because the user blocked it, or
    // because the shared daily allowance ran out. The second case is
    // "locked": the toggle is inert until midnight.
    const isLocked = timeExhausted && !site.blocked;

    const isBlocked = site.blocked || timeExhausted;

    const statusClass = `${isBlocked ? "blocked" : "active"}${
      isLocked ? " locked" : ""
    }`;

    const statusLabel = isLocked
      ? "🔒 BLOCKED"
      : isBlocked
      ? "BLOCKED"
      : "ACTIVE";

    siteElement.innerHTML = `
      <div class="site-info">
        <div class="site-icon">
          ${escapeHtml(site.icon || "")}
        </div>

        <div>
          <div class="site-name">
            ${escapeHtml(site.name)}
          </div>

          <div class="site-domain">
            ${escapeHtml(site.domains.join(" • "))}
          </div>
        </div>
      </div>

      <div class="site-actions">
        <button
          class="status-button ${statusClass}"
          data-site-id="${escapeHtml(site.id)}"
          ${isLocked ? 'disabled title="Daily time used up"' : ""}
        >
          ${statusLabel}
        </button>

        ${
          site.custom
            ? `
              <button
                class="delete-button"
                data-delete-id="${escapeHtml(site.id)}"
                title="Delete website"
              >
                🗑️
              </button>
            `
            : ""
        }
      </div>
    `;

    const statusButton = siteElement.querySelector(".status-button");

    statusButton.addEventListener("click", async () => {
      // While the allowance is spent, allowed sites are force-locked and
      // the toggle is inert until midnight.
      if (timeExhausted && !site.blocked) {
        return;
      }

      await toggleSite(site.id);
    });

    const deleteButton = siteElement.querySelector(".delete-button");

    if (deleteButton) {
      deleteButton.addEventListener("click", () => {
        openDeleteModal(site.id);
      });
    }

    sitesList.appendChild(siteElement);
  }
}

// =========================
// Timer widget visibility
// =========================
// The Social Pass widget only matters once the user has actually
// unblocked something — that's the moment the daily budget becomes
// relevant. Keeping it hidden otherwise avoids confronting a new
// user with a countdown before they know what it's for.

function updateTimerWidgetVisibility() {
  if (!timerWidget) {
    return;
  }

  // Always visible. Previously this hid itself once every site was
  // blocked, and refreshTimer() bailed out while hidden, so the
  // countdown froze exactly when the user most wanted to see it.
  if (timerWidget.classList.contains("hidden")) {
    timerWidget.classList.remove("hidden");

    timerWidget.classList.add("timer-widget-enter");

    setTimeout(() => {
      timerWidget.classList.remove("timer-widget-enter");
    }, 300);
  }
}

// =========================
// Toggle site
// =========================

async function toggleSite(siteId) {
  sites = sites.map((site) => {
    if (site.id !== siteId) {
      return site;
    }

    return {
      ...site,
      blocked: !site.blocked,
    };
  });

  await api.storage.local.set({
    sites,
  });

  renderSites();
}

// =========================
// Timer
// =========================

async function refreshTimer() {
  try {
    const result = await api.runtime.sendMessage({
      action: "get_timer_status",
    });

    if (!result || result.success === false) {
      return;
    }

    const normalRemaining = result.normalRemaining || 0;

    const emergencyRemaining = result.emergencyRemaining || 0;

    const totalRemaining = result.totalRemaining || 0;

    const emergencyClaimed = result.emergencyClaimed || false;

    // Drive the site list's locked state off the same status payload.
    const nowExhausted = totalRemaining <= 0;

    if (nowExhausted !== timeExhausted) {
      timeExhausted = nowExhausted;

      renderSites();
    }

    // -------------------------
    // Normal time
    // -------------------------

    if (normalRemaining > 0) {
      timerCountdown.textContent = formatTime(normalRemaining);

      timerStatusBadge.textContent = "30m Active";

      timerStatusBadge.className = "badge badge-active";

      timerInfoText.textContent = "30 minutes available today.";

      if (emergencyButton) {
        emergencyButton.disabled = true;

        emergencyButton.textContent = "Claim +15m Emergency";
      }

      return;
    }

    // -------------------------
    // Emergency available
    // -------------------------

    if (!emergencyClaimed) {
      timerCountdown.textContent = "00:00";

      timerStatusBadge.textContent = "Limit Reached";

      timerStatusBadge.className = "badge badge-blocked";

      timerInfoText.textContent =
        "Your 30 minutes are used. Claim the emergency pass for 15 more minutes on every unblocked site.";

      if (emergencyButton) {
        emergencyButton.disabled = false;

        emergencyButton.textContent = "Claim +15m Emergency";
      }

      return;
    }

    // -------------------------
    // Emergency running
    // -------------------------

    if (emergencyRemaining > 0) {
      timerCountdown.textContent = formatTime(emergencyRemaining);

      timerStatusBadge.textContent = "Emergency";

      timerStatusBadge.className = "badge badge-emergency";

      timerInfoText.textContent =
        "Emergency time is running on every unblocked site.";

      if (emergencyButton) {
        emergencyButton.disabled = true;

        emergencyButton.textContent = "Emergency Active";
      }

      return;
    }

    // -------------------------
    // Everything exhausted
    // -------------------------

    timerCountdown.textContent = "00:00";

    timerStatusBadge.textContent = "Blocked";

    timerStatusBadge.className = "badge badge-blocked";

    timerInfoText.textContent =
      "Today's time is used up. Everything unlocks again at midnight.";

    if (emergencyButton) {
      emergencyButton.disabled = true;

      emergencyButton.textContent = "Emergency Used";
    }
  } catch (error) {
    console.error("Timer refresh failed:", error);
  }
}

function startTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
  }

  timerInterval = setInterval(refreshTimer, 1000);
}

// =========================
// Emergency
// =========================

async function claimEmergency() {
  try {
    const status = await api.runtime.sendMessage({
      action: "get_timer_status",
    });

    if (!status || status.success === false) {
      return;
    }

    if (status.normalRemaining > 0) {
      alert("You still have normal time remaining.");

      return;
    }

    if (status.emergencyClaimed) {
      alert("You already used your emergency pass today.");

      return;
    }

    // The pass now tops up the shared allowance, so it reopens every
    // site that is not permanently blocked. No site picker needed.
    const response = await api.runtime.sendMessage({
      action: "claim_emergency_pass",
    });

    if (!response || !response.success) {
      console.error("Emergency activation failed:", response?.reason);

      return;
    }

    await refreshTimer();

    renderSites();
  } catch (error) {
    console.error("Emergency activation failed:", error);
  }
}

// =========================
// Add website
// =========================

function openAddSiteModal() {
  formError.textContent = "";

  siteNameInput.value = "";

  siteDomainInput.value = "";

  addSiteModal.classList.remove("hidden");

  siteNameInput.focus();
}

function closeAddSiteModal() {
  addSiteModal.classList.add("hidden");

  formError.textContent = "";
}

async function addSite(event) {
  event.preventDefault();

  formError.textContent = "";

  const name = siteNameInput.value.trim();

  let domain = siteDomainInput.value.trim().toLowerCase();

  if (!name) {
    formError.textContent = "Please enter a website name.";

    return;
  }

  if (!domain) {
    formError.textContent = "Please enter a domain.";

    return;
  }

  domain = domain
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0];

  domain = domain.replace(/\.$/, "");

  if (!domain.includes(".") || domain.includes(" ") || domain.includes(":")) {
    formError.textContent = "Please enter a valid domain, like netflix.com.";

    return;
  }

  const exists = sites.some((site) =>
    site.domains.some((existingDomain) => existingDomain === domain)
  );

  if (exists) {
    formError.textContent = "This website is already in your list.";

    return;
  }

  const newSite = {
    id: `custom-${Date.now()}`,

    name,

    domains: [domain],

    icon: name.charAt(0).toUpperCase(),

    blocked: true,

    custom: true,
  };

  sites.push(newSite);

  await api.storage.local.set({
    sites,
  });

  closeAddSiteModal();

  renderSites();
}

// =========================
// Delete website
// =========================

function openDeleteModal(siteId) {
  const site = sites.find((currentSite) => currentSite.id === siteId);

  if (!site || !site.custom) {
    return;
  }

  siteToDelete = site;

  deleteMessage.textContent = `Are you sure you want to remove ${site.name} from Focus Shield?`;

  deleteModal.classList.remove("hidden");
}

function closeDeleteModal() {
  deleteModal.classList.add("hidden");

  siteToDelete = null;
}

async function confirmDelete() {
  if (!siteToDelete) {
    return;
  }

  sites = sites.filter((site) => site.id !== siteToDelete.id);

  await api.storage.local.set({
    sites,
  });

  closeDeleteModal();

  renderSites();
}

// =========================
// Helpers
// =========================

function formatTime(milliseconds) {
  const totalSeconds = Math.ceil(Math.max(0, milliseconds) / 1000);

  const minutes = Math.floor(totalSeconds / 60);

  const seconds = totalSeconds % 60;

  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(
    2,
    "0"
  )}`;
}

function escapeHtml(value) {
  const div = document.createElement("div");

  div.textContent = String(value ?? "");

  return div.innerHTML;
}

// =========================
// Events
// =========================

addSiteButton.addEventListener("click", openAddSiteModal);

closeModalButton.addEventListener("click", closeAddSiteModal);

cancelAddButton.addEventListener("click", closeAddSiteModal);

addSiteForm.addEventListener("submit", addSite);

closeDeleteModalButton.addEventListener("click", closeDeleteModal);

cancelDeleteButton.addEventListener("click", closeDeleteModal);

confirmDeleteButton.addEventListener("click", confirmDelete);

emergencyButton.addEventListener("click", claimEmergency);

window.addEventListener("unload", () => {
  if (timerInterval) {
    clearInterval(timerInterval);
  }
});

// =========================
// Start
// =========================

initialize();
