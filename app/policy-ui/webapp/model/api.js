/**
 * Minimal REST/OData client for the CAP services.
 * Handles the CSRF token that the SAP approuter requires for modifying requests
 * (locally, CAP does not require one - then no token is sent).
 */
sap.ui.define([], function () {
  "use strict";

  let csrfToken = null;
  const SESSION_EXPIRED = "Your session has expired or the server is not reachable. Please reload the page.";

  async function fetchCsrfToken() {
    try {
      const res = await fetch("/odata/v4/agent/", {
        method: "GET",
        headers: { "X-CSRF-Token": "Fetch", Accept: "application/json" },
        credentials: "same-origin"
      });
      csrfToken = res.headers.get("x-csrf-token") || "";
    } catch (e) {
      csrfToken = "";
    }
  }

  async function errorText(res) {
    const text = await res.text();
    try {
      const err = JSON.parse(text).error || {};
      const details = (err.details || []).map(function (d) { return d.message; });
      return [err.message].concat(details).filter(Boolean).join("\n") || res.status + " " + res.statusText;
    } catch (e) {
      if (res.status === 401) return SESSION_EXPIRED;
      return text && text.length < 300 ? text : res.status + " " + res.statusText;
    }
  }

  async function request(method, url, body, contentType, retried) {
    const headers = { Accept: "application/json" };
    if (method !== "GET") {
      if (csrfToken === null) await fetchCsrfToken();
      if (csrfToken) headers["X-CSRF-Token"] = csrfToken;
    }
    let payload;
    if (body instanceof Blob) {
      payload = body;
      headers["Content-Type"] = contentType || body.type || "application/octet-stream";
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }

    let res;
    try {
      res = await fetch(url, { method: method, headers: headers, body: payload, credentials: "same-origin" });
    } catch (e) {
      throw new Error(SESSION_EXPIRED);
    }
    // token expired -> fetch a new one and retry once
    if (res.status === 403 && (res.headers.get("x-csrf-token") || "").toLowerCase() === "required" && !retried) {
      csrfToken = null;
      return request(method, url, body, contentType, true);
    }
    const type = res.headers.get("content-type") || "";
    // the approuter answers with its login page (HTML) when the session has expired
    if (res.ok && type.indexOf("text/html") >= 0) throw new Error(SESSION_EXPIRED);
    if (!res.ok) {
      const error = new Error(await errorText(res));
      error.status = res.status;
      throw error;
    }
    if (res.status === 204) return null;
    return type.indexOf("json") >= 0 ? res.json() : res.text();
  }

  return {
    get: function (url) { return request("GET", url); },
    post: function (url, body) { return request("POST", url, body === undefined ? {} : body); },
    put: function (url, blob, contentType) { return request("PUT", url, blob, contentType); },
    del: function (url) { return request("DELETE", url); }
  };
});
