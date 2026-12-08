sap.ui.define([], function () {
  "use strict";

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  return {
    /** download / open URL of the original file */
    contentUrl: function (id) {
      return id ? "/odata/v4/policy/Documents(" + id + ")/content" : "";
    },

    statusState: function (criticality) {
      switch (criticality) {
        case 3: return "Success";
        case 2: return "Warning";
        case 1: return "Error";
        default: return "None";
      }
    },

    statusIcon: function (status) {
      return {
        Ready: "sap-icon://sys-enter-2",
        Processing: "sap-icon://synchronize",
        Failed: "sap-icon://error",
        Uploaded: "sap-icon://upload"
      }[status] || "";
    },

    confidenceState: function (c) {
      return { high: "Success", medium: "Warning", low: "Error" }[c] || "None";
    },

    confidenceText: function (c) {
      return c && c !== "none" ? "Confidence: " + c : "";
    },

    bytes: function (n) {
      if (!n && n !== 0) return "";
      if (n < 1024) return n + " B";
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
      return (n / 1024 / 1024).toFixed(1) + " MB";
    },

    dateTime: function (s) {
      return s ? new Date(s).toLocaleString() : "";
    },

    /** "p. 3 · 4. Meals and Per Diem" */
    location: function (pageFrom, pageTo, heading) {
      const page = pageFrom == null ? "" : (pageTo != null && pageTo !== pageFrom ? "pp. " + pageFrom + "-" + pageTo : "p. " + pageFrom);
      return [page, heading].filter(Boolean).join(" · ");
    },

    relevance: function (score, vectorScore, keywordScore) {
      if (score == null) return "";
      const pct = function (x) { return Math.round((x || 0) * 100) + "%"; };
      return "Relevance " + pct(score) + "  (vector " + pct(vectorScore) + " · keywords " + pct(keywordScore) + ")";
    },

    sourcesHeader: function (sources) {
      return "Sources (" + ((sources && sources.length) || 0) + ")";
    },

    stepsHeader: function (steps) {
      return "Agent steps (" + ((steps && steps.length) || 0) + ")";
    },

    hasItems: function (role, items) {
      return role === "agent" && !!items && items.length > 0;
    },

    /**
     * Answer text -> safe HTML for sap.m.FormattedText:
     * blank line = new block, "• " lines = list items, lines ending with ":" = bold intro, [n] = citation
     */
    answerHtml: function (text) {
      return String(text || "").split(/\n{2,}/).map(function (block) {
        let html = "";
        let inList = false;
        block.split("\n").forEach(function (line) {
          const safe = esc(line).replace(/\[(\d+)\]/g, '<span class="policyCite">[$1]</span>');
          if (/^• /.test(line)) {
            if (!inList) { html += "<ul>"; inList = true; }
            html += "<li>" + safe.slice(2) + "</li>";
          } else {
            if (inList) { html += "</ul>"; inList = false; }
            html += /:$/.test(line.trim()) ? "<p><strong>" + safe + "</strong></p>" : "<p>" + safe + "</p>";
          }
        });
        if (inList) html += "</ul>";
        return html;
      }).join("");
    }
  };
});
