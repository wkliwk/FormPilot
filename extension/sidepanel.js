const scanBtn = document.getElementById("scanBtn");
const autofillBtn = document.getElementById("autofillBtn");
const clearBtn = document.getElementById("clearBtn");
const fieldList = document.getElementById("fieldList");
const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const content = document.getElementById("content");
const loginPrompt = document.getElementById("loginPrompt");
const langRow = document.getElementById("langRow");
const langSelect = document.getElementById("langSelect");

let currentFields = [];
let analysisResult = [];
let authPollInterval = null;
let lastAuthState = null;

/** Update the UI based on auth status. Only updates DOM if state changed. */
function updateAuthUI(authenticated, user) {
  const newState = authenticated ? "connected" : "disconnected";
  if (newState === lastAuthState) return;
  lastAuthState = newState;

  statusDot.classList.remove("connected", "error");

  if (authenticated) {
    statusDot.classList.add("connected");
    statusText.textContent = `Connected as ${user?.name || user?.email || "user"}`;
    content.style.display = "block";
    langRow.style.display = "flex";
    loginPrompt.style.display = "none";
  } else {
    statusDot.classList.add("error");
    statusText.textContent = "Not signed in";
    content.style.display = "none";
    langRow.style.display = "none";
    loginPrompt.style.display = "block";
  }
}

/** Check auth status and update UI. */
function checkAuth() {
  chrome.runtime.sendMessage({ type: "GET_AUTH_STATUS" }, (response) => {
    updateAuthUI(response?.authenticated, response?.user);
  });
}

// Check auth on load
checkAuth();

// Poll auth status every 60 seconds while side panel is open
authPollInterval = setInterval(checkAuth, 60_000);

// Stop polling when side panel is closed/hidden
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    if (authPollInterval) {
      clearInterval(authPollInterval);
      authPollInterval = null;
    }
  } else {
    // Resumed — check immediately and restart polling
    checkAuth();
    if (!authPollInterval) {
      authPollInterval = setInterval(checkAuth, 60_000);
    }
  }
});

// Scan fields
scanBtn.addEventListener("click", async () => {
  scanBtn.disabled = true;
  scanBtn.textContent = "Scanning...";
  showLoading("Scanning form fields...");

  chrome.runtime.sendMessage({ type: "GET_FIELDS" }, async (response) => {
    if (response?.error) {
      showMessage("error-msg", "Could not scan this page. Try refreshing it, then click Scan again.");
      scanBtn.disabled = false;
      scanBtn.textContent = "Scan Form Fields";
      return;
    }
    if (!response?.fields || response.fields.length === 0) {
      showMessage("empty", "No form fields found on this page.");
      scanBtn.disabled = false;
      scanBtn.textContent = "Scan Form Fields";
      return;
    }

    currentFields = response.fields;
    showLoading("Analyzing fields with AI...");

    const selectedLang = langSelect.value;

    // Send to API for analysis, including selected language
    chrome.runtime.sendMessage(
      { type: "ANALYZE_FIELDS", fields: currentFields, language: selectedLang },
      (result) => {
        scanBtn.disabled = false;
        scanBtn.textContent = "Re-scan";

        if (!result?.success) {
          showMessage("error-msg", result?.error || "Analysis failed. Please try again.");
          return;
        }

        analysisResult = result.data.fields;
        renderFields(analysisResult);

        // Highlight fields on the page
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          if (tabs[0]) {
            chrome.tabs.sendMessage(tabs[0].id, {
              type: "HIGHLIGHT_FIELDS",
              data: analysisResult,
            });
          }
        });

        autofillBtn.style.display = "block";
        clearBtn.style.display = "block";
      }
    );
  });
});

// Autofill
autofillBtn.addEventListener("click", () => {
  const fieldsWithValues = analysisResult.filter((f) => f.value);
  if (fieldsWithValues.length === 0) {
    const msg = document.createElement("div");
    msg.className = "error-msg";
    msg.textContent = "No autofill values available. Set up your profile first.";
    fieldList.prepend(msg);
    return;
  }

  autofillBtn.disabled = true;
  autofillBtn.textContent = "Filling...";

  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (!tabs[0]) {
      autofillBtn.disabled = false;
      autofillBtn.textContent = "Autofill";
      return;
    }
    chrome.tabs.sendMessage(
      tabs[0].id,
      { type: "FILL_FIELDS", data: fieldsWithValues },
      (result) => {
        autofillBtn.disabled = false;
        autofillBtn.textContent = "Autofill";
        if (result?.stats) {
          showFillSummary(result.stats);
        }
      }
    );
  });
});

function showFillSummary(stats) {
  const existing = document.getElementById("fill-summary");
  if (existing) existing.remove();
  fieldList.insertAdjacentElement("beforebegin", FormPilotShared.buildFillSummary(document, stats));
}

function showMessage(className, text) {
  const div = document.createElement("div");
  div.className = className;
  div.textContent = text;
  fieldList.replaceChildren(div);
}

function showLoading(text) {
  const div = document.createElement("div");
  div.className = "loading";
  const spinner = document.createElement("div");
  spinner.className = "spinner";
  div.append(spinner, document.createTextNode(text));
  fieldList.replaceChildren(div);
}

// Clear highlights
clearBtn.addEventListener("click", () => {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs[0]) {
      chrome.tabs.sendMessage(tabs[0].id, { type: "CLEAR_HIGHLIGHTS" });
    }
  });
  fieldList.replaceChildren();
  const summary = document.getElementById("fill-summary");
  if (summary) summary.remove();
  autofillBtn.style.display = "none";
  clearBtn.style.display = "none";
  scanBtn.textContent = "Scan Form Fields";
  analysisResult = [];
});

// Settings panel
const settingsToggle = document.getElementById("settingsToggle");
const settingsPanel = document.getElementById("settingsPanel");
const apiUrlInput = document.getElementById("apiUrlInput");
const apiUrlSave = document.getElementById("apiUrlSave");
const apiUrlReset = document.getElementById("apiUrlReset");
const apiUrlStatus = document.getElementById("apiUrlStatus");
const loginLink = document.getElementById("loginLink");

settingsToggle.addEventListener("click", () => {
  const visible = settingsPanel.style.display !== "none";
  settingsPanel.style.display = visible ? "none" : "block";
  if (!visible) {
    chrome.runtime.sendMessage({ type: "GET_API_BASE" }, (res) => {
      apiUrlInput.value = res?.url || "";
      updateLoginLink(res?.url || "");
    });
  }
});

apiUrlSave.addEventListener("click", () => {
  const url = apiUrlInput.value.trim().replace(/\/$/, "");
  if (!url) return;
  if (isApiUrlRejected(url)) return;
  chrome.runtime.sendMessage({ type: "SET_API_BASE", url }, (res) => {
    apiUrlStatus.textContent = res?.success ? "Saved. Reload to apply." : "Failed to save.";
    updateLoginLink(url);
    setTimeout(() => { apiUrlStatus.textContent = ""; }, 3000);
  });
});

apiUrlReset.addEventListener("click", () => {
  chrome.storage.sync.remove("apiBase", () => {
    apiUrlInput.value = "";
    apiUrlStatus.textContent = "Reset to default. Reload to apply.";
    updateLoginLink("https://formpilot-brown.vercel.app");
    setTimeout(() => { apiUrlStatus.textContent = ""; }, 3000);
  });
});

// Allow-list check is authoritative in the background script; this is early UX feedback.
function isApiUrlRejected(url) {
  const allowDev = !("update_url" in chrome.runtime.getManifest());
  if (FormPilotShared.normalizeApiBase(url, allowDev)) return false;
  apiUrlStatus.textContent = "URL not allowed.";
  setTimeout(() => { apiUrlStatus.textContent = ""; }, 3000);
  return true;
}

function updateLoginLink(baseUrl) {
  if (loginLink && FormPilotShared.normalizeApiBase(baseUrl, true)) loginLink.href = `${baseUrl}/login`;
}

// Load current API URL for login link on startup
chrome.runtime.sendMessage({ type: "GET_API_BASE" }, (res) => {
  if (res?.url) updateLoginLink(res.url);
});

function renderFields(fields) {
  fieldList.replaceChildren(...fields.map((f) => FormPilotShared.buildFieldCard(document, f)));
}
