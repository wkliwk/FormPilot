// FormPilot shared helpers (classic script; also loadable via require() in tests).
// Loaded by the content script, the service worker (importScripts) and the side panel.
(function (root) {
  "use strict";

  var PRODUCTION_ORIGIN = "https://formpilot-brown.vercel.app";
  var DEV_HOSTS = ["localhost", "127.0.0.1"];

  var SKIPPED_INPUT_TYPES = [
    "hidden", "submit", "button", "reset", "image", "password", "file",
  ];

  function isSensitiveAutocomplete(value) {
    var ac = String(value || "").toLowerCase();
    return ac.indexOf("cc-") !== -1 || ac.indexOf("one-time-code") !== -1;
  }

  function isHiddenByAncestry(el, win) {
    for (var node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.hidden || node.getAttribute("aria-hidden") === "true") return true;
      var style = win.getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns a reason string if the element must never be scanned or filled,
   * or null when it is safe to use.
   */
  function getSkipReason(el) {
    var doc = el.ownerDocument;
    var win = doc.defaultView;
    var tag = el.tagName.toLowerCase();
    var type = String(el.getAttribute("type") || el.type || "").toLowerCase();

    if (tag === "input" && SKIPPED_INPUT_TYPES.indexOf(type) !== -1) return "unsupported field type";
    if (el.disabled || el.readOnly) return "field locked";
    if (isSensitiveAutocomplete(el.getAttribute("autocomplete"))) return "unsupported field type";
    if (isHiddenByAncestry(el, win)) return "field not visible";
    // Honeypot pattern: autocomplete off and removed from tab order
    if (
      String(el.getAttribute("autocomplete") || "").toLowerCase() === "off" &&
      el.getAttribute("tabindex") === "-1"
    ) {
      return "field not visible";
    }
    var rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return "field not visible";
    var scrollX = win.pageXOffset || 0;
    var scrollY = win.pageYOffset || 0;
    if (rect.right + scrollX <= 0 || rect.bottom + scrollY <= 0) return "field not visible";
    return null;
  }

  function isSafeToUse(el) {
    return getSkipReason(el) === null;
  }

  /**
   * Validate an API base URL. Returns the normalized origin, or null if rejected.
   * Only the production origin is allowed, plus localhost when allowDev is true.
   */
  function normalizeApiBase(input, allowDev) {
    var url;
    try {
      url = new URL(String(input || "").trim());
    } catch (e) {
      return null;
    }
    if (url.username || url.password) return null;
    if (url.origin === PRODUCTION_ORIGIN) return url.origin;
    if (allowDev && url.protocol === "http:" && DEV_HOSTS.indexOf(url.hostname) !== -1) {
      return url.origin;
    }
    return null;
  }

  // ── DOM construction (no innerHTML) ──────────────────────────────────────

  function el(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function buildTooltip(doc, data) {
    var tooltip = el(doc, "div", "formpilot-tooltip");
    tooltip.appendChild(el(doc, "div", "formpilot-tooltip-header", data.label));
    tooltip.appendChild(el(doc, "div", "formpilot-tooltip-body", data.explanation));
    var example = el(doc, "div", "formpilot-tooltip-example");
    example.appendChild(el(doc, "strong", null, "Example:"));
    example.appendChild(doc.createTextNode(" " + (data.example == null ? "" : data.example)));
    tooltip.appendChild(example);
    return tooltip;
  }

  function buildFieldCard(doc, field) {
    var conf = field.confidence || 0;
    var confClass = conf > 0.8 ? "high" : conf > 0.5 ? "medium" : "low";
    var card = el(doc, "div", "field-card");

    var header = el(doc, "div", "field-card-header");
    header.appendChild(el(doc, "span", "field-label", field.label));
    header.appendChild(el(doc, "span", "field-type", field.type));
    card.appendChild(header);

    card.appendChild(el(doc, "div", "field-explanation", field.explanation));

    var example = el(doc, "div", "field-example");
    example.appendChild(el(doc, "strong", null, "Example:"));
    example.appendChild(doc.createTextNode(" " + (field.example == null ? "" : field.example)));
    card.appendChild(example);

    if (field.commonMistakes) {
      card.appendChild(el(doc, "div", "field-mistakes", "Common mistake: " + field.commonMistakes));
    }
    if (field.value) {
      var wrap = el(doc, "div");
      wrap.style.marginTop = "6px";
      wrap.appendChild(
        el(doc, "span", "confidence " + confClass, field.value + " (" + Math.round(conf * 100) + "%)")
      );
      card.appendChild(wrap);
    }
    return card;
  }

  function buildFillSummary(doc, stats) {
    var parts = [stats.filled + " field" + (stats.filled !== 1 ? "s" : "") + " filled"];
    if (stats.updatedAfterReaction > 0) parts.push(stats.updatedAfterReaction + " updated after page reaction");
    if (stats.skipped > 0) parts.push(stats.skipped + " skipped");
    if (stats.needsConfirmation > 0) parts.push(stats.needsConfirmation + " waiting for your confirmation on the page");

    var summary = el(doc, "div", "fill-summary");
    summary.id = "fill-summary";
    summary.appendChild(el(doc, "div", "fill-summary-line", parts.join(" · ")));

    if (stats.skippedFields && stats.skippedFields.length > 0) {
      var list = el(doc, "ul", "fill-skipped-list");
      stats.skippedFields.forEach(function (f) {
        var li = doc.createElement("li");
        li.appendChild(el(doc, "strong", null, f.label));
        li.appendChild(doc.createTextNode(": " + f.reason));
        list.appendChild(li);
      });
      summary.appendChild(list);
    }
    return summary;
  }

  // ── Sensitive profile fields: confirm one by one before filling (#459) ────

  // Profile keys of sensitive values (matches the encrypted/sensitive keys on the server).
  var SENSITIVE_PROFILE_KEYS = [
    "ssn", "passportnumber", "driverlicense", "driverslicense", "taxid",
    "dateofbirth", "annualincome", "bankaccount", "routingnumber", "creditcard",
  ];
  var SENSITIVE_LABEL_RE = new RegExp(
    "\\b(ssn|sin|tin|ein|dob)\\b|social\\s*(security|insurance)|passport|" +
    "driver'?s?\\s*licen[cs]e|licen[cs]e\\s*(no|num)|tax\\s*(id|payer)|" +
    "date\\s*of\\s*birth|birth\\s*date|birthday|\\bincome\\b|salary|" +
    "bank\\s*account|routing|\\biban\\b",
    "i"
  );

  /**
   * True when the value must not be written until the user confirms it.
   * fv: { label, profileKey }, elem: optional form element (name/id/placeholder are checked too).
   */
  function isSensitiveField(fv, elem) {
    var key = String((fv && fv.profileKey) || "").toLowerCase().replace(/[^a-z]/g, "");
    if (key && SENSITIVE_PROFILE_KEYS.indexOf(key) !== -1) return true;
    var parts = [fv && fv.label];
    if (elem) {
      parts.push(elem.getAttribute("name"), elem.id, elem.getAttribute("placeholder"));
      if (/^bday/i.test(String(elem.getAttribute("autocomplete") || ""))) return true;
    }
    return SENSITIVE_LABEL_RE.test(parts.filter(Boolean).join(" "));
  }

  /** Short masked preview: never the full value. */
  function maskPreview(value) {
    var v = String(value == null ? "" : value);
    var keep = v.length >= 8 ? 4 : v.length > 4 ? 2 : 0;
    var masked = "";
    for (var i = 0; i < v.length - keep; i++) masked += "\u2022";
    return masked + v.slice(v.length - keep);
  }

  /**
   * Insert an inline Fill / Skip prompt after `target`. Built with DOM APIs and
   * textContent only. Clicks not generated by the user are ignored.
   * Calls onFill() when the user presses Fill; either button removes the prompt.
   */
  function showConfirmPrompt(doc, target, label, preview, onFill) {
    var row = el(doc, "div", "formpilot-confirm");
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Confirm " + label);
    row.appendChild(el(doc, "span", "formpilot-confirm-text", "Fill " + label + "? " + preview));

    function decide(accept) {
      return function (ev) {
        if (api.__requireTrustedClicks !== false && !ev.isTrusted) return;
        ev.preventDefault();
        ev.stopPropagation();
        row.remove();
        if (accept) onFill();
      };
    }
    var fillBtn = el(doc, "button", "formpilot-confirm-fill", "Fill");
    fillBtn.type = "button";
    fillBtn.addEventListener("click", decide(true));
    var skipBtn = el(doc, "button", "formpilot-confirm-skip", "Skip");
    skipBtn.type = "button";
    skipBtn.addEventListener("click", decide(false));
    row.appendChild(fillBtn);
    row.appendChild(skipBtn);
    target.insertAdjacentElement("afterend", row);
    return row;
  }

  var api = {
    PRODUCTION_ORIGIN: PRODUCTION_ORIGIN,
    getSkipReason: getSkipReason,
    isSafeToUse: isSafeToUse,
    isSensitiveAutocomplete: isSensitiveAutocomplete,
    isSensitiveField: isSensitiveField,
    maskPreview: maskPreview,
    showConfirmPrompt: showConfirmPrompt,
    normalizeApiBase: normalizeApiBase,
    buildTooltip: buildTooltip,
    buildFieldCard: buildFieldCard,
    buildFillSummary: buildFillSummary,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.FormPilotShared = api;
})(typeof self !== "undefined" ? self : globalThis);
