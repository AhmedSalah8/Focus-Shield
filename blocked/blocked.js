const api = typeof browser !== "undefined" ? browser : chrome;

const params = new URLSearchParams(window.location.search);
const originalUrl = params.get("url");

const siteIconEl = document.getElementById("site-icon");
const siteNameEl = document.getElementById("site-name");
const headlineEl = document.getElementById("headline");
const sublineEl = document.getElementById("subline");
const meterEl = document.getElementById("meter");
const meterFillEl = document.getElementById("meter-fill");
const meterUsedEl = document.getElementById("meter-used");
const meterTotalEl = document.getElementById("meter-total");
const backButton = document.getElementById("back-button");
const emergencyButton = document.getElementById("emergency-button");
const noteEl = document.getElementById("note");

function formatMinutes(ms) {
  return `${Math.round(ms / 60000)}m`;
}

function hostnameFor(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "this site";
  }
}

function renderFallback() {
  siteNameEl.textContent = originalUrl ? hostnameFor(originalUrl) : "This site";
  headlineEl.textContent = "Stay Focused!";
  sublineEl.textContent =
    "This page is blocked by your Focus Shield extension.";
}

function render(info) {
  const site = info.site;

  siteIconEl.textContent = site?.icon || "•";
  siteNameEl.textContent = site?.name || hostnameFor(originalUrl);

  if (info.reason === "always-blocked") {
    headlineEl.textContent = "Stay Focused!";
    sublineEl.textContent = `This page is blocked by your Focus Shield extension.`;
  } else {
    headlineEl.textContent = "Stay Focused!";
    sublineEl.textContent = info.emergencyClaimed
      ? `This page is blocked — today's focus time, including your ${formatMinutes(
          info.emergencyLimit
        )} emergency pass, is used up.`
      : `This page is blocked by your Focus Shield extension — you've used all ${formatMinutes(
          info.dailyLimit
        )} of today's shared focus time.`;

    // Once the emergency pass is claimed the allowance grows, so the
    // meter has to measure against the total, not just the base limit.
    const allowance =
      info.dailyLimit + (info.emergencyClaimed ? info.emergencyLimit : 0);

    meterEl.hidden = false;
    meterEl.dataset.state = info.exhausted ? "exhausted" : "active";

    const pct = Math.min(100, Math.round((info.dailyUsed / allowance) * 100));

    meterFillEl.style.width = `${pct}%`;
    meterUsedEl.textContent = `${formatMinutes(info.dailyUsed)} used`;
    meterTotalEl.textContent = `${formatMinutes(allowance)} today`;
  }

  if (info.emergencyAvailableForSite && site) {
    emergencyButton.hidden = false;
    emergencyButton.textContent = `Use one-time pass (+${formatMinutes(
      info.emergencyLimit
    )} on all sites)`;
  } else if (info.emergencyClaimed) {
    noteEl.hidden = false;
    noteEl.textContent = "Your one-time pass for today is already spent.";
  }
}

async function loadContext() {
  if (!originalUrl) {
    renderFallback();
    return;
  }

  try {
    const info = await api.runtime.sendMessage({
      action: "get_block_info",
      url: originalUrl,
    });

    if (!info?.success) {
      renderFallback();
      return;
    }

    render(info);
  } catch {
    renderFallback();
  }
}

backButton.addEventListener("click", () => {
  window.location.href = "https://www.google.com";
});

emergencyButton.addEventListener("click", async () => {
  const site = await api.runtime.sendMessage({
    action: "get_block_info",
    url: originalUrl,
  });

  if (!site?.site?.id) {
    return;
  }

  emergencyButton.disabled = true;
  emergencyButton.textContent = "Unlocking…";

  const result = await api.runtime.sendMessage({
    action: "claim_emergency_pass",
  });

  if (result?.success) {
    window.location.href = originalUrl;
  } else {
    emergencyButton.disabled = false;
    noteEl.hidden = false;
    noteEl.textContent = "That pass couldn't be used right now.";
  }
});

loadContext();
