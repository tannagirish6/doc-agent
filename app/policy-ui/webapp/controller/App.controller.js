sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/ui/model/json/JSONModel",
  "sap/ui/model/Filter",
  "sap/ui/model/FilterOperator",
  "sap/m/MessageToast",
  "sap/m/MessageBox",
  "policy/ui/model/api",
  "policy/ui/model/formatter"
], function (Controller, JSONModel, Filter, FilterOperator, MessageToast, MessageBox, api, formatter) {
  "use strict";

  const AGENT = "/odata/v4/agent";
  const POLICY = "/odata/v4/policy";
  const DOC_FIELDS = "ID,title,category,description,fileName,mimeType,fileSize,status,statusMessage,statusCriticality," +
    "pageCount,chunkCount,charCount,processedAt,createdAt,createdBy";
  const CATEGORIES = ["General", "HR", "Finance", "IT", "Legal", "Security", "Compliance", "Operations"];
  const MIME = {
    pdf: "application/pdf",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    txt: "text/plain",
    md: "text/markdown"
  };

  function parseJson(s, fallback) {
    try { return s ? JSON.parse(s) : fallback; } catch (e) { return fallback; }
  }

  return Controller.extend("policy.ui.controller.App", {
    formatter: formatter,

    // ------------------------------------------------------------------ lifecycle
    onInit: function () {
      this.viewModel = new JSONModel({ tab: "chat", busy: false, user: {}, status: {}, sessions: [], suggestions: [] });
      this.chatModel = new JSONModel({ sessionId: null, messages: [] });
      this.docsModel = new JSONModel({ items: [] });
      const view = this.getView();
      view.setModel(this.viewModel, "view");
      view.setModel(this.chatModel, "chat");
      view.setModel(this.docsModel, "docs");
      this._start();
    },

    onExit: function () {
      clearTimeout(this._pollTimer);
    },

    _text: function (key, args) {
      return this.getOwnerComponent().getModel("i18n").getResourceBundle().getText(key, args);
    },

    _start: async function () {
      try {
        this.viewModel.setProperty("/user", await api.get(AGENT + "/me()"));
      } catch (e) {
        MessageBox.error(e.status === 403 ? this._text("noRoles") : e.message, { title: this._text("noRolesTitle") });
        return;
      }
      await Promise.all([this._loadDocs(), this._loadStatus(), this._loadSessions()]);
    },

    // ------------------------------------------------------------------ status
    _loadStatus: async function () {
      try {
        const s = await api.get(AGENT + "/status()");
        s.engineShort = s.vectorEngine && s.vectorEngine.indexOf("pgvector") === 0 ? "pgvector" : "in-app vectors";
        s.ok = !!s.embeddingApiReachable;
        s.hintType = !s.embeddingApiReachable ? "Error" : s.engineShort === "pgvector" ? "Success" : "Information";
        this.viewModel.setProperty("/status", s);
      } catch (e) {
        this.viewModel.setProperty("/status", { engineShort: "status unavailable", ok: false, hint: e.message, hintType: "Error" });
      }
    },

    onShowStatus: async function (event) {
      const button = event.getSource();
      if (!this._statusPopover) {
        this._statusPopover = await this.loadFragment({ name: "policy.ui.view.StatusPopover" });
      }
      await this._loadStatus();
      this._statusPopover.openBy(button);
    },

    // ------------------------------------------------------------------ documents
    _loadDocs: async function () {
      clearTimeout(this._pollTimer);
      try {
        const res = await api.get(POLICY + "/Documents?$select=" + DOC_FIELDS + "&$orderby=title");
        const items = res.value || [];
        const wasProcessing = (this.docsModel.getProperty("/items") || []).some(function (d) { return d.status === "Processing"; });
        this.docsModel.setProperty("/items", items);
        this._updateSuggestions(items);
        const processing = items.some(function (d) { return d.status === "Processing"; });
        if (processing) this._pollTimer = setTimeout(this._loadDocs.bind(this), 2500);
        if (wasProcessing && !processing) this._loadStatus();
      } catch (e) {
        MessageToast.show(e.message);
      }
    },

    _updateSuggestions: function (docs) {
      const ready = docs.filter(function (d) { return d.status === "Ready"; });
      const suggestions = ["What can you do?", "List documents"];
      ready.slice(0, 3).forEach(function (d) { suggestions.push("Summarize the " + d.title); });
      this.viewModel.setProperty("/suggestions", suggestions);
    },

    onRefreshDocs: function () {
      this._loadDocs();
      this._loadStatus();
    },

    onDocSearch: function (event) {
      const q = event.getParameter("newValue");
      const binding = this.byId("docTable").getBinding("items");
      binding.filter(q ? new Filter({
        filters: ["title", "category", "fileName", "status"].map(function (p) {
          return new Filter({ path: p, operator: FilterOperator.Contains, value1: q, caseSensitive: false });
        }),
        and: false
      }) : []);
    },

    _docOf: function (event) {
      return event.getSource().getBindingContext("docs").getObject();
    },

    onViewChunks: async function (event) {
      const doc = this._docOf(event);
      if (!this._chunksDialog) {
        this._chunksDialog = await this.loadFragment({ name: "policy.ui.view.ChunksDialog" });
        this._chunksDialog.setModel(new JSONModel({ items: [] }), "chunks");
      }
      const model = this._chunksDialog.getModel("chunks");
      model.setData({ title: this._text("chunksTitle", [doc.title]), items: [] });
      this._chunksDialog.open();
      this._chunksDialog.setBusy(true);
      try {
        const res = await api.get(POLICY + "/DocumentChunks?$filter=document_ID eq " + doc.ID +
          "&$orderby=chunkIndex&$select=chunkIndex,pageFrom,pageTo,heading,text,charCount");
        model.setProperty("/items", res.value || []);
      } catch (e) {
        MessageBox.error(e.message);
      } finally {
        this._chunksDialog.setBusy(false);
      }
    },

    onCloseChunks: function () {
      this._chunksDialog.close();
    },

    onReprocess: async function (event) {
      const doc = this._docOf(event);
      try {
        await api.post(POLICY + "/Documents(" + doc.ID + ")/PolicyService.reprocess", {});
        MessageToast.show(this._text("reprocessStarted"));
        this._loadDocs();
      } catch (e) {
        MessageBox.error(e.message);
      }
    },

    onDelete: function (event) {
      const doc = this._docOf(event);
      MessageBox.confirm(this._text("deleteConfirm", [doc.title]), {
        emphasizedAction: MessageBox.Action.OK,
        onClose: async function (action) {
          if (action !== MessageBox.Action.OK) return;
          try {
            await api.del(POLICY + "/Documents(" + doc.ID + ")");
            MessageToast.show(this._text("deleted"));
            this._loadDocs();
            this._loadStatus();
          } catch (e) {
            MessageBox.error(e.message);
          }
        }.bind(this)
      });
    },

    // ------------------------------------------------------------------ upload
    onOpenUpload: async function () {
      if (!this._uploadDialog) {
        this._uploadDialog = await this.loadFragment({ name: "policy.ui.view.UploadDialog" });
        this._uploadDialog.setModel(new JSONModel(), "upload");
      }
      this._uploadDialog.getModel("upload").setData({
        file: null, title: "", category: "General", description: "", categories: CATEGORIES, busy: false
      });
      this.byId("fileUploader").clear();
      this._uploadDialog.open();
    },

    onFileChange: function (event) {
      const file = (event.getParameter("files") || [])[0] || null;
      const model = this._uploadDialog.getModel("upload");
      model.setProperty("/file", file);
      if (file && !model.getProperty("/title")) {
        // "Travel-and-Expense_Policy.pdf" -> "Travel and Expense Policy"
        model.setProperty("/title", file.name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim());
      }
    },

    onTypeMismatch: function () {
      MessageBox.warning(this._text("typeMismatch"));
    },

    onFileTooLarge: function () {
      MessageBox.warning(this._text("fileTooLarge"));
    },

    onCloseUpload: function () {
      this._uploadDialog.close();
    },

    onUpload: async function () {
      const model = this._uploadDialog.getModel("upload");
      const data = model.getData();
      const file = data.file;
      if (!file) return;
      const ext = file.name.split(".").pop().toLowerCase();
      const mimeType = MIME[ext] || file.type;
      model.setProperty("/busy", true);
      let created;
      try {
        // 1. create the document (metadata)
        created = await api.post(POLICY + "/Documents", {
          title: data.title.trim(),
          category: data.category || "General",
          description: data.description || null,
          fileName: file.name,
          mimeType: mimeType,
          fileSize: file.size
        });
        // 2. upload the binary content -> server starts extraction + embedding
        await api.put(POLICY + "/Documents(" + created.ID + ")/content", file, mimeType);
        this._uploadDialog.close();
        MessageToast.show(this._text("uploadStarted"));
        this.viewModel.setProperty("/tab", "docs");
        this._loadDocs();
      } catch (e) {
        if (created) api.del(POLICY + "/Documents(" + created.ID + ")").catch(function () {});
        MessageBox.error(e.message);
      } finally {
        model.setProperty("/busy", false);
      }
    },

    // ------------------------------------------------------------------ chat
    _loadSessions: async function () {
      try {
        const res = await api.get(AGENT + "/ChatSessions?$select=ID,title,modifiedAt&$orderby=modifiedAt desc&$top=30");
        this.viewModel.setProperty("/sessions", (res.value || []).map(function (s) {
          return { ID: s.ID, label: s.title + "  ·  " + formatter.dateTime(s.modifiedAt) };
        }));
      } catch (e) {
        // history is optional
      }
    },

    onSessionChange: async function (event) {
      const item = event.getParameter("selectedItem");
      if (!item) return;
      const id = item.getKey();
      this.viewModel.setProperty("/busy", true);
      try {
        const res = await api.get(AGENT + "/ChatMessages?$filter=session_ID eq " + id +
          "&$orderby=seq&$select=role,text,confidence,intent,sources,steps");
        this.chatModel.setData({
          sessionId: id,
          messages: (res.value || []).map(function (m) {
            return {
              role: m.role, text: m.text, confidence: m.confidence, intent: m.intent,
              sources: parseJson(m.sources, []), steps: parseJson(m.steps, [])
            };
          })
        });
        this._scrollToEnd();
      } catch (e) {
        MessageBox.error(e.message);
      } finally {
        this.viewModel.setProperty("/busy", false);
      }
    },

    onNewChat: function () {
      this.chatModel.setData({ sessionId: null, messages: [] });
      this.byId("sessionSelect").setSelectedKey(null);
      this.byId("questionInput").focus();
    },

    onSuggestion: function (event) {
      this._ask(event.getSource().getText());
    },

    onAsk: function (event) {
      this._ask(event.getParameter("value"));
    },

    /** append a message - always a NEW array, so that all bindings (e.g. the empty state) are updated */
    _addMessage: function (message) {
      this.chatModel.setProperty("/messages", this.chatModel.getProperty("/messages").concat([message]));
    },

    _ask: async function (text) {
      const question = String(text || "").trim();
      if (!question || this.viewModel.getProperty("/busy")) return;
      this._addMessage({ role: "user", text: question, sources: [], steps: [] });
      this.viewModel.setProperty("/busy", true);
      this._scrollToEnd();
      try {
        const r = await api.post(AGENT + "/ask", { question: question, sessionId: this.chatModel.getProperty("/sessionId") });
        this.chatModel.setProperty("/sessionId", r.sessionId);
        this._addMessage({
          role: "agent", text: r.answer, confidence: r.confidence, intent: r.intent,
          sources: r.sources || [], steps: r.steps || []
        });
        this._loadSessions();
      } catch (e) {
        this._addMessage({ role: "agent", text: "⚠️ " + e.message, confidence: "none", sources: [], steps: [] });
      } finally {
        this.viewModel.setProperty("/busy", false);
        this._scrollToEnd();
        setTimeout(function () { this.byId("questionInput").focus(); }.bind(this), 100);
      }
    },

    _scrollToEnd: function () {
      setTimeout(function () {
        const scroll = this.byId("chatScroll");
        const dom = scroll && scroll.getDomRef("scroll");
        if (dom) scroll.scrollTo(0, dom.scrollHeight, 300);
      }.bind(this), 60);
    }
  });
});
