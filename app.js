"use strict";
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var COLORS = ["#0F6B5C", "#2E6BC6", "#8E4FC2", "#C2493F", "#B8742A", "#3A8A3A", "#B03A75", "#4F5D75"];
  var state = { me: null, chats: [], active: null, msgs: {}, peerRead: {}, es: null, phone: "", search: "", resendTimer: null };

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  var toastTimer = null;
  function toast(text) {
    var t = $("toast");
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 3500);
  }

  function api(method, url, body) {
    var opt = { method: method, headers: {}, credentials: "same-origin" };
    if (body !== undefined) {
      opt.headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(body);
    }
    return fetch(url, opt).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (data) {
        if (!r.ok) {
          if (r.status === 401 && state.me) { location.reload(); }
          var err = new Error((data && data.error) || "Ошибка " + r.status);
          err.status = r.status;
          throw err;
        }
        return data;
      });
    });
  }

  /* ---------- Внешний вид данных ---------- */
  function initials(u) {
    var s = (u.name || "").trim();
    if (!s) return (u.phone || "?").slice(-2);
    var p = s.split(/\s+/);
    return (p[0][0] + (p[1] ? p[1][0] : "")).toUpperCase();
  }
  function colorFor(id) {
    var h = 0;
    for (var i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return COLORS[h % COLORS.length];
  }
  function avatar(u, small) {
    var a = el("div", "avatar" + (small ? " sm" : ""), initials(u));
    a.style.background = colorFor(u.id);
    return a;
  }
  function clean(t) {
    return String(t || "")
      .replace(/[\u200B-\u200F\u2060\uFEFF\u3164\u2800\u115F\u1160]/g, "")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  function displayName(u) { return u.name || u.phone; }
  function sameDay(a, b) { return a.toDateString() === b.toDateString(); }
  function clock(t) { return new Date(t).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }); }
  function shortTime(t) {
    var d = new Date(t);
    return sameDay(d, new Date()) ? clock(t) : d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
  }
  function dayLabel(t) {
    var d = new Date(), y = new Date(d.getTime() - 864e5), x = new Date(t);
    if (sameDay(x, d)) return "Сегодня";
    if (sameDay(x, y)) return "Вчера";
    return x.toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
  }

  /* ---------- Вход ---------- */
  function showAuth(step) {
    $("app").hidden = true;
    $("auth").hidden = false;
    ["phone", "code", "name"].forEach(function (s) { $("step-" + s).hidden = s !== step; });
    $("auth-err").textContent = "";
    var focusId = { phone: "phone", code: "code", name: "name" }[step];
    setTimeout(function () { $(focusId).focus(); }, 0);
  }
  function authErr(msg) { $("auth-err").textContent = msg || ""; }

  function startCountdown() {
    var left = 60, b = $("resend");
    clearInterval(state.resendTimer);
    b.disabled = true;
    b.textContent = "Отправить снова через " + left + " с";
    state.resendTimer = setInterval(function () {
      left--;
      if (left <= 0) {
        clearInterval(state.resendTimer);
        b.disabled = false;
        b.textContent = "Отправить код снова";
      } else {
        b.textContent = "Отправить снова через " + left + " с";
      }
    }, 1000);
  }

  function requestCode() {
    var btn = $("phone-go");
    authErr("");
    btn.disabled = true;
    api("POST", "/api/auth/request", { phone: $("phone").value }).then(function (r) {
      state.phone = r.phone;
      $("code-to").textContent = r.phone;
      $("dev").hidden = !r.devCode;
      if (r.devCode) $("dev-code").textContent = r.devCode;
      $("code").value = "";
      showAuth("code");
      startCountdown();
    }).catch(function (e) { authErr(e.message); })
      .then(function () { btn.disabled = false; });
  }

  function resendCode() {
    api("POST", "/api/auth/request", { phone: state.phone }).then(function (r) {
      if (r.devCode) { $("dev").hidden = false; $("dev-code").textContent = r.devCode; }
      authErr("");
      startCountdown();
    }).catch(function (e) { authErr(e.message); });
  }

  function verifyCode() {
    var btn = $("code-go");
    authErr("");
    btn.disabled = true;
    api("POST", "/api/auth/verify", { phone: state.phone, code: $("code").value }).then(function (r) {
      state.me = r.user;
      clearInterval(state.resendTimer);
      if (!state.me.name) showAuth("name"); else startApp();
    }).catch(function (e) { authErr(e.message); })
      .then(function () { btn.disabled = false; });
  }

  function saveName() {
    var btn = $("name-go");
    authErr("");
    btn.disabled = true;
    api("POST", "/api/me", { name: $("name").value }).then(function (r) {
      state.me = r.user;
      startApp();
    }).catch(function (e) { authErr(e.message); })
      .then(function () { btn.disabled = false; });
  }

  /* ---------- Приложение ---------- */
  function startApp() {
    $("auth").hidden = true;
    $("app").hidden = false;
    var me = $("me");
    me.textContent = "";
    me.appendChild(avatar(state.me, true));
    var box = el("div");
    box.appendChild(el("b", null, displayName(state.me)));
    box.appendChild(el("span", null, state.me.phone));
    me.appendChild(box);
    loadChats();
    connect();
  }

  function sortKey(c) { return c.last ? c.last.t : (c.local || 0); }
  function sortChats() { state.chats.sort(function (a, b) { return sortKey(b) - sortKey(a); }); }

  function loadChats() {
    return api("GET", "/api/chats").then(function (r) {
      var drafts = state.chats.filter(function (c) { return !c.last; });
      state.chats = r.chats;
      drafts.forEach(function (d) { if (!state.chats.some(function (c) { return c.id === d.id; })) state.chats.push(d); });
      sortChats();
      renderList();
      updateTitle();
    }).catch(function (e) { toast(e.message); });
  }

  function upsertChat(c) {
    var i = state.chats.findIndex(function (x) { return x.id === c.id; });
    if (i >= 0) state.chats[i] = c; else state.chats.push(c);
    sortChats();
  }

  function updateTitle() {
    var n = state.chats.reduce(function (s, c) { return s + (c.unread || 0); }, 0);
    document.title = (n ? "(" + n + ") " : "") + "Мессенджер";
  }

  function renderList() {
    var box = $("list");
    box.textContent = "";
    var q = state.search.trim().toLowerCase();
    var items = state.chats.filter(function (c) {
      if (!q) return true;
      return (displayName(c.peer) + " " + c.peer.phone + " " + (c.last ? c.last.text : "")).toLowerCase().indexOf(q) >= 0;
    });
    if (!items.length) {
      box.appendChild(el("div", "empty-list", q ? "Ничего не найдено" : "Чатов пока нет. Нажми «+» и напиши кому-нибудь по номеру телефона."));
      return;
    }
    items.forEach(function (c) {
      var b = el("button", "item" + (c.id === state.active ? " active" : ""));
      b.appendChild(avatar(c.peer));
      var main = el("div", "item-main");
      var top = el("div", "item-top");
      top.appendChild(el("span", "item-name", displayName(c.peer)));
      if (c.last) top.appendChild(el("span", "item-time", shortTime(c.last.t)));
      var bottom = el("div", "item-bottom");
      var prefix = c.last && c.last.from === state.me.id ? "Ты: " : "";
      bottom.appendChild(el("span", "item-text", c.last ? prefix + clean(c.last.text).replace(/\s+/g, " ") : "Нет сообщений"));
      if (c.unread) bottom.appendChild(el("span", "badge", c.unread > 99 ? "99+" : String(c.unread)));
      main.appendChild(top);
      main.appendChild(bottom);
      b.appendChild(main);
      b.addEventListener("click", function () { openChat(c.id); });
      box.appendChild(b);
    });
  }

  function currentChat() { return state.chats.find(function (c) { return c.id === state.active; }); }

  function openChat(id) {
    state.active = id;
    var c = currentChat();
    $("app").classList.add("show-chat");
    $("placeholder").hidden = true;
    $("chat").hidden = false;
    var av = $("peer-av");
    av.textContent = "";
    av.appendChild(avatar(c.peer, true));
    $("peer-name").textContent = displayName(c.peer);
    $("peer-phone").textContent = c.peer.phone;
    $("msgs").textContent = "";
    renderList();
    api("GET", "/api/chats/" + id + "/messages").then(function (r) {
      if (state.active !== id) return;
      state.msgs[id] = r.messages;
      state.peerRead[id] = r.peerRead;
      renderMsgs(true);
      if (c.unread) markRead(id);
    }).catch(function (e) { toast(e.message); });
    if (window.matchMedia("(min-width: 781px)").matches) $("text").focus();
  }

  function closeChat() {
    state.active = null;
    $("app").classList.remove("show-chat");
    $("chat").hidden = true;
    $("placeholder").hidden = false;
    renderList();
  }

  function renderMsgs(force) {
    var box = $("msgs");
    var data = state.msgs[state.active] || [];
    var near = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    box.textContent = "";
    var lastDay = null, peerRead = state.peerRead[state.active] || 0;
    data.forEach(function (m) {
      var key = new Date(m.t).toDateString();
      if (key !== lastDay) { box.appendChild(el("div", "day", dayLabel(m.t))); lastDay = key; }
      var mine = m.from === state.me.id;
      var b = el("div", "msg " + (mine ? "me" : "them"));
      b.appendChild(document.createTextNode(clean(m.text)));
      var meta = el("span", "meta");
      meta.appendChild(document.createTextNode(clock(m.t)));
      if (mine) meta.appendChild(el("span", null, m.n <= peerRead ? "✓✓" : "✓"));
      b.appendChild(meta);
      box.appendChild(b);
    });
    if (force || near) box.scrollTop = box.scrollHeight;
  }

  function markRead(id) {
    var c = state.chats.find(function (x) { return x.id === id; });
    if (c) c.unread = 0;
    renderList();
    updateTitle();
    api("POST", "/api/chats/" + id + "/read", {}).catch(function () {});
  }

  /* ---------- Realtime ---------- */
  var connectedOnce = false;
  function connect() {
    if (state.es) state.es.close();
    var es = new EventSource("/api/events");
    state.es = es;
    es.onopen = function () {
      if (connectedOnce) { // после обрыва связи подтягиваем пропущенное
        loadChats();
        if (state.active) {
          var id = state.active;
          api("GET", "/api/chats/" + id + "/messages").then(function (r) {
            state.msgs[id] = r.messages; state.peerRead[id] = r.peerRead;
            if (state.active === id) renderMsgs(false);
          }).catch(function () {});
        }
      }
      connectedOnce = true;
    };
    es.addEventListener("msg", function (ev) {
      var d = JSON.parse(ev.data);
      var list = state.msgs[d.chatId];
      if (list && !list.some(function (x) { return x.id === d.msg.id; })) list.push(d.msg);
      upsertChat(d.chat);
      var incoming = d.msg.from !== state.me.id;
      if (state.active === d.chatId) {
        renderMsgs(!incoming);
        if (incoming) markRead(d.chatId);
      }
      renderList();
      updateTitle();
    });
    es.addEventListener("read", function (ev) {
      var d = JSON.parse(ev.data);
      state.peerRead[d.chatId] = d.n;
      if (state.active === d.chatId) renderMsgs(false);
    });
    es.addEventListener("seen", function (ev) {
      var d = JSON.parse(ev.data);
      var c = state.chats.find(function (x) { return x.id === d.chatId; });
      if (c) { c.unread = 0; renderList(); updateTitle(); }
    });
  }

  /* ---------- Отправка ---------- */
  function autosize() {
    var t = $("text");
    t.style.height = "auto";
    t.style.height = Math.min(t.scrollHeight, 140) + "px";
  }
  function updateSend() { $("send").disabled = !$("text").value.trim(); }

  function send() {
    var t = $("text"), v = t.value.trim();
    if (!v || !state.active) return;
    t.value = "";
    autosize();
    updateSend();
    api("POST", "/api/chats/" + state.active + "/messages", { text: v }).catch(function (e) {
      toast(e.message);
      if (!t.value) { t.value = v; autosize(); updateSend(); }
    });
    t.focus();
  }

  /* ---------- Новый чат ---------- */
  function openModal() {
    $("modal").hidden = false;
    $("modal-err").textContent = "";
    $("peer-input").value = "";
    setTimeout(function () { $("peer-input").focus(); }, 0);
  }
  function closeModal() { $("modal").hidden = true; }
  function startChat() {
    var btn = $("modal-go");
    $("modal-err").textContent = "";
    btn.disabled = true;
    api("POST", "/api/chats", { phone: $("peer-input").value }).then(function (r) {
      var c = r.chat;
      if (!state.chats.some(function (x) { return x.id === c.id; })) { c.local = Date.now(); state.chats.push(c); sortChats(); }
      closeModal();
      openChat(c.id);
    }).catch(function (e) { $("modal-err").textContent = e.message; })
      .then(function () { btn.disabled = false; });
  }

  /* ---------- Обработчики ---------- */
  function onEnter(node, fn) {
    node.addEventListener("keydown", function (ev) { if (ev.key === "Enter") { ev.preventDefault(); fn(); } });
  }
  $("phone-go").addEventListener("click", requestCode);
  onEnter($("phone"), requestCode);
  $("code-go").addEventListener("click", verifyCode);
  onEnter($("code"), verifyCode);
  $("code").addEventListener("input", function () {
    this.value = this.value.replace(/\D/g, "").slice(0, 6);
    if (this.value.length === 6) verifyCode();
  });
  $("resend").addEventListener("click", resendCode);
  $("change").addEventListener("click", function () { clearInterval(state.resendTimer); showAuth("phone"); });
  $("name-go").addEventListener("click", saveName);
  onEnter($("name"), saveName);

  $("search").addEventListener("input", function () { state.search = this.value; renderList(); });
  $("new-chat").addEventListener("click", openModal);
  $("modal-go").addEventListener("click", startChat);
  onEnter($("peer-input"), startChat);
  $("modal-close").addEventListener("click", closeModal);
  $("modal").addEventListener("click", function (ev) { if (ev.target === this) closeModal(); });
  document.addEventListener("keydown", function (ev) { if (ev.key === "Escape" && !$("modal").hidden) closeModal(); });
  $("back").addEventListener("click", closeChat);
  $("logout").addEventListener("click", function () {
    api("POST", "/api/logout", {}).catch(function () {}).then(function () { location.reload(); });
  });
  $("send").addEventListener("click", send);
  $("text").addEventListener("keydown", function (ev) {
    if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); send(); }
  });
  $("text").addEventListener("input", function () { autosize(); updateSend(); });

  if ("serviceWorker" in navigator) { navigator.serviceWorker.register("/sw.js").catch(function () {}); }

  /* ---------- Старт ---------- */
  api("GET", "/api/me").then(function (r) {
    state.me = r.user;
    if (!state.me.name) showAuth("name"); else startApp();
  }).catch(function () { showAuth("phone"); });
})();
