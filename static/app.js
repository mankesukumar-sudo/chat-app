(() => {
  "use strict";

  const PALETTE = ["#6366f1", "#ec4899", "#10b981", "#f59e0b", "#0ea5e9", "#8b5cf6", "#ef4444", "#14b8a6"];
  const EMOJIS = ["👍", "❤️", "😂", "🎉", "🔥", "👀", "🚀", "👏", "🤔", "✅", "💯", "✨"];

  const state = {
    username: localStorage.getItem("pulsechat_username") || "",
    color: localStorage.getItem("pulsechat_color") || PALETTE[0],
    theme: localStorage.getItem("pulsechat_theme") || "dark",
    room: localStorage.getItem("pulsechat_room") || "general",
    rooms: [],
    messages: [],
    users: [],
    unread: {},
    typingUsers: new Map(),
    replyTo: null,
    ws: null,
    reconnectDelay: 800,
    typingTimer: null,
    isTyping: false,
  };

  const els = {
    connStatus: document.getElementById("connStatus"),
    connLabel: document.getElementById("connLabel"),
    themeToggle: document.getElementById("themeToggle"),
    sidebar: document.getElementById("sidebar"),
    drawerBackdrop: document.getElementById("drawerBackdrop"),
    menuToggle: document.getElementById("menuToggle"),
    roomFilter: document.getElementById("roomFilter"),
    roomList: document.getElementById("roomList"),
    userList: document.getElementById("userList"),
    onlineCount: document.getElementById("onlineCount"),
    myAvatar: document.getElementById("myAvatar"),
    myUsername: document.getElementById("myUsername"),
    editProfileBtn: document.getElementById("editProfileBtn"),
    activeRoomTitle: document.getElementById("activeRoomTitle"),
    activeRoomTopic: document.getElementById("activeRoomTopic"),
    msgSearch: document.getElementById("msgSearch"),
    messageList: document.getElementById("messageList"),
    typingBar: document.getElementById("typingBar"),
    replyBanner: document.getElementById("replyBanner"),
    replySender: document.getElementById("replySender"),
    replyText: document.getElementById("replyText"),
    cancelReplyBtn: document.getElementById("cancelReplyBtn"),
    composerForm: document.getElementById("composerForm"),
    messageInput: document.getElementById("messageInput"),
    emojiPickerBtn: document.getElementById("emojiPickerBtn"),
    emojiPopover: document.getElementById("emojiPopover"),
    newRoomBtn: document.getElementById("newRoomBtn"),
    profileDialog: document.getElementById("profileDialog"),
    profileForm: document.getElementById("profileForm"),
    profileNameInput: document.getElementById("profileNameInput"),
    colorSwatches: document.getElementById("colorSwatches"),
    cancelProfileBtn: document.getElementById("cancelProfileBtn"),
    roomDialog: document.getElementById("roomDialog"),
    roomForm: document.getElementById("roomForm"),
    roomNameInput: document.getElementById("roomNameInput"),
    roomTopicInput: document.getElementById("roomTopicInput"),
    cancelRoomBtn: document.getElementById("cancelRoomBtn"),
  };

  function applyTheme(theme) {
    state.theme = theme;
    document.documentElement.setAttribute("data-theme", theme);
    els.themeToggle.textContent = theme === "dark" ? "☀️" : "🌙";
    localStorage.setItem("pulsechat_theme", theme);
  }

  function initials(name) {
    return (name || "G").trim().charAt(0).toUpperCase();
  }

  function escapeHtml(str) {
    return str
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function formatMessageText(raw) {
    let html = escapeHtml(raw);
    html = html.replace(/```([\s\S]*?)```/g, (_, code) => `<pre><code>${code.trim()}</code></pre>`);
    html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
    html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    html = html.replace(/\*([^*]+)\*/g, "<em>$1</em>");
    html = html.replace(
      /(https?:\/\/[^\s<]+)/g,
      '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    return html.replaceAll("\n", "<br>");
  }

  function formatTime(ts) {
    return new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function formatDate(ts) {
    return new Date(ts * 1000).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  }

  function setConnState(kind, label) {
    els.connStatus.className = `conn-pill ${kind}`;
    els.connLabel.textContent = label;
  }

  function renderProfileBar() {
    const name = state.username || "Guest";
    els.myUsername.textContent = name;
    els.myAvatar.textContent = initials(name);
    els.myAvatar.style.background = state.color;
  }

  function renderRooms() {
    const filter = els.roomFilter.value.trim().toLowerCase();
    els.roomList.innerHTML = "";
    const filtered = state.rooms.filter((r) => r.name.includes(filter));
    for (const room of filtered) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `room-btn${room.name === state.room ? " active" : ""}`;
      btn.innerHTML = `<span># ${escapeHtml(room.name)}</span>`;
      const unread = state.unread[room.name] || 0;
      if (unread > 0 && room.name !== state.room) {
        const badge = document.createElement("span");
        badge.className = "unread-pill";
        badge.textContent = String(unread);
        btn.appendChild(badge);
      }
      btn.addEventListener("click", () => joinRoom(room.name));
      li.appendChild(btn);
      els.roomList.appendChild(li);
    }
    const active = state.rooms.find((r) => r.name === state.room);
    els.activeRoomTitle.textContent = `#${state.room}`;
    els.activeRoomTopic.textContent = (active && active.topic) || "Real-time room";
    els.messageInput.placeholder = `Message #${state.room} (Enter to send, Shift+Enter for newline, /help for commands)`;
  }

  function renderUsers() {
    els.userList.innerHTML = "";
    els.onlineCount.textContent = String(state.users.length);
    for (const u of state.users) {
      const li = document.createElement("li");
      li.className = "user-item";
      li.innerHTML = `
        <span class="avatar avatar-sm" style="background:${escapeHtml(u.color)}">${escapeHtml(initials(u.username))}</span>
        <span>${escapeHtml(u.username)}${u.username === state.username ? " (you)" : ""}</span>
      `;
      els.userList.appendChild(li);
    }
  }

  function renderTyping() {
    const names = Array.from(state.typingUsers.values());
    if (names.length === 0) {
      els.typingBar.textContent = "";
    } else if (names.length === 1) {
      els.typingBar.textContent = `${names[0]} is typing…`;
    } else {
      els.typingBar.textContent = `${names.join(", ")} are typing…`;
    }
  }

  function renderMessages(scrollToBottom = true) {
    const query = els.msgSearch.value.trim().toLowerCase();
    const list = query
      ? state.messages.filter((m) => m.text.toLowerCase().includes(query) || m.sender.toLowerCase().includes(query))
      : state.messages;

    const msgMap = new Map(state.messages.map((m) => [m.id, m]));
    els.messageList.innerHTML = "";

    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.innerHTML = query
        ? `<p>No messages match "<strong>${escapeHtml(query)}</strong>".</p>`
        : `<p>No messages yet in <strong>#${escapeHtml(state.room)}</strong>. Say hello or try <code>/help</code>!</p>`;
      els.messageList.appendChild(empty);
      return;
    }

    let lastDate = "";
    let prevMsg = null;

    for (const msg of list) {
      const dayLabel = formatDate(msg.created_at);
      if (dayLabel !== lastDate) {
        const div = document.createElement("div");
        div.className = "date-divider";
        div.textContent = dayLabel;
        els.messageList.appendChild(div);
        lastDate = dayLabel;
        prevMsg = null;
      }

      const isGrouped =
        prevMsg &&
        prevMsg.sender === msg.sender &&
        !msg.reply_to &&
        msg.created_at - prevMsg.created_at < 300;

      const row = document.createElement("article");
      row.className = `msg-row${isGrouped ? " grouped" : ""}`;
      row.dataset.id = msg.id;

      const avatarCol = document.createElement("div");
      avatarCol.className = "msg-avatar-col";
      avatarCol.innerHTML = `<span class="avatar" style="background:${escapeHtml(msg.color)}">${escapeHtml(initials(msg.sender))}</span>`;

      const body = document.createElement("div");
      body.className = "msg-body";

      if (!isGrouped) {
        const meta = document.createElement("div");
        meta.className = "msg-meta";
        meta.innerHTML = `
          <span class="msg-sender">${escapeHtml(msg.sender)}</span>
          ${msg.is_bot ? '<span class="bot-tag">Bot</span>' : ""}
          <time class="msg-time">${formatTime(msg.created_at)}</time>
          ${msg.edited_at ? '<span class="msg-edited">(edited)</span>' : ""}
        `;
        body.appendChild(meta);
      }

      if (msg.reply_to && msgMap.has(msg.reply_to)) {
        const target = msgMap.get(msg.reply_to);
        const quote = document.createElement("div");
        quote.className = "msg-quote";
        quote.textContent = `↩ ${target.sender}: ${target.text}`;
        body.appendChild(quote);
      }

      const textEl = document.createElement("div");
      textEl.className = "msg-text";
      textEl.innerHTML = formatMessageText(msg.text);
      body.appendChild(textEl);

      const reactionEntries = Object.entries(msg.reactions || {});
      if (reactionEntries.length > 0) {
        const reactBar = document.createElement("div");
        reactBar.className = "msg-reactions";
        for (const [emoji, users] of reactionEntries) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = `reaction-chip${users.includes(state.username) ? " reacted" : ""}`;
          chip.textContent = `${emoji} ${users.length}`;
          chip.title = users.join(", ");
          chip.addEventListener("click", () => sendWs({ type: "react", id: msg.id, emoji }));
          reactBar.appendChild(chip);
        }
        body.appendChild(reactBar);
      }

      const actions = document.createElement("div");
      actions.className = "msg-actions";
      for (const quickEmoji of ["👍", "❤️", "😂"]) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "action-btn";
        btn.textContent = quickEmoji;
        btn.setAttribute("aria-label", `React with ${quickEmoji}`);
        btn.addEventListener("click", () => sendWs({ type: "react", id: msg.id, emoji: quickEmoji }));
        actions.appendChild(btn);
      }

      const replyBtn = document.createElement("button");
      replyBtn.type = "button";
      replyBtn.className = "action-btn";
      replyBtn.textContent = "Reply";
      replyBtn.addEventListener("click", () => startReply(msg));
      actions.appendChild(replyBtn);

      if (msg.sender === state.username && !msg.is_bot) {
        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "action-btn";
        editBtn.textContent = "Edit";
        editBtn.addEventListener("click", () => {
          const updated = window.prompt("Edit your message:", msg.text);
          if (updated && updated.trim() && updated.trim() !== msg.text) {
            sendWs({ type: "edit_message", id: msg.id, text: updated.trim() });
          }
        });
        actions.appendChild(editBtn);

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "action-btn danger";
        delBtn.textContent = "Delete";
        delBtn.addEventListener("click", () => sendWs({ type: "delete_message", id: msg.id }));
        actions.appendChild(delBtn);
      }

      row.append(avatarCol, body, actions);
      els.messageList.appendChild(row);
      prevMsg = msg;
    }

    if (scrollToBottom) {
      els.messageList.scrollTop = els.messageList.scrollHeight;
    }
  }

  function startReply(msg) {
    state.replyTo = msg;
    els.replySender.textContent = msg.sender;
    els.replyText.textContent = msg.text;
    els.replyBanner.hidden = false;
    els.messageInput.focus();
  }

  function clearReply() {
    state.replyTo = null;
    els.replyBanner.hidden = true;
  }

  function sendWs(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
    }
  }

  function joinRoom(roomName) {
    if (roomName === state.room) {
      closeMobileDrawer();
      return;
    }
    state.room = roomName;
    state.unread[roomName] = 0;
    state.typingUsers.clear();
    renderTyping();
    localStorage.setItem("pulsechat_room", roomName);
    clearReply();
    sendWs({ type: "join_room", room: roomName });
    closeMobileDrawer();
  }

  function connect() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const params = new URLSearchParams({
      username: state.username || "Guest",
      color: state.color,
      room: state.room,
    });
    setConnState("connecting", "Connecting…");
    const ws = new WebSocket(`${proto}//${location.host}/ws?${params.toString()}`);
    state.ws = ws;

    ws.addEventListener("open", () => {
      state.reconnectDelay = 800;
      setConnState("connected", "Connected");
    });

    ws.addEventListener("message", (ev) => {
      let data;
      try {
        data = JSON.parse(ev.data);
      } catch {
        return;
      }

      switch (data.type) {
        case "welcome":
        case "room_history":
          state.room = data.room;
          if (data.rooms) state.rooms = data.rooms;
          state.messages = data.messages || [];
          state.users = data.users || [];
          state.unread[state.room] = 0;
          renderRooms();
          renderUsers();
          renderMessages(true);
          break;
        case "rooms":
          state.rooms = data.rooms || [];
          renderRooms();
          break;
        case "presence":
          if (data.room === state.room) {
            state.users = data.users || [];
            renderUsers();
          }
          break;
        case "typing":
          if (data.room === state.room) {
            if (data.is_typing) {
              state.typingUsers.set(data.client_id, data.username);
            } else {
              state.typingUsers.delete(data.client_id);
            }
            renderTyping();
          }
          break;
        case "message": {
          const msg = data.message;
          if (msg.room === state.room) {
            state.messages.push(msg);
            state.typingUsers.clear();
            renderTyping();
            renderMessages(true);
          } else {
            state.unread[msg.room] = (state.unread[msg.room] || 0) + 1;
            renderRooms();
          }
          break;
        }
        case "message_updated": {
          const updated = data.message;
          if (updated.room === state.room) {
            state.messages = state.messages.map((m) => (m.id === updated.id ? updated : m));
            renderMessages(false);
          }
          break;
        }
        case "message_deleted":
          if (data.room === state.room) {
            state.messages = state.messages.filter((m) => m.id !== data.id);
            renderMessages(false);
          }
          break;
      }
    });

    ws.addEventListener("close", () => {
      setConnState("disconnected", "Reconnecting…");
      setTimeout(connect, state.reconnectDelay);
      state.reconnectDelay = Math.min(state.reconnectDelay * 1.6, 8000);
    });
  }

  function autoResizeInput() {
    els.messageInput.style.height = "auto";
    els.messageInput.style.height = `${Math.min(els.messageInput.scrollHeight, 150)}px`;
  }

  function notifyTyping(active) {
    if (active !== state.isTyping) {
      state.isTyping = active;
      sendWs({ type: "typing", is_typing: active });
    }
    clearTimeout(state.typingTimer);
    if (active) {
      state.typingTimer = setTimeout(() => {
        state.isTyping = false;
        sendWs({ type: "typing", is_typing: false });
      }, 2200);
    }
  }

  function openProfileModal(canCancel) {
    els.profileNameInput.value = state.username || "";
    els.cancelProfileBtn.hidden = !canCancel;
    els.colorSwatches.innerHTML = "";
    for (const c of PALETTE) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `swatch${c === state.color ? " selected" : ""}`;
      btn.style.background = c;
      btn.setAttribute("aria-label", `Select color ${c}`);
      btn.addEventListener("click", () => {
        state.color = c;
        for (const el of els.colorSwatches.children) el.classList.remove("selected");
        btn.classList.add("selected");
      });
      els.colorSwatches.appendChild(btn);
    }
    els.profileDialog.showModal();
  }

  function openMobileDrawer() {
    els.sidebar.classList.add("open");
    els.drawerBackdrop.hidden = false;
  }

  function closeMobileDrawer() {
    els.sidebar.classList.remove("open");
    els.drawerBackdrop.hidden = true;
  }

  function initEmojis() {
    for (const emoji of EMOJIS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "emoji-opt";
      btn.textContent = emoji;
      btn.addEventListener("click", () => {
        els.messageInput.value += emoji;
        els.emojiPopover.hidden = true;
        els.emojiPickerBtn.setAttribute("aria-expanded", "false");
        els.messageInput.focus();
      });
      els.emojiPopover.appendChild(btn);
    }
  }

  function bindEvents() {
    els.themeToggle.addEventListener("click", () => {
      applyTheme(state.theme === "dark" ? "light" : "dark");
    });

    els.roomFilter.addEventListener("input", renderRooms);
    els.msgSearch.addEventListener("input", () => renderMessages(false));
    els.cancelReplyBtn.addEventListener("click", clearReply);
    els.editProfileBtn.addEventListener("click", () => openProfileModal(true));
    els.cancelProfileBtn.addEventListener("click", () => els.profileDialog.close());
    els.menuToggle.addEventListener("click", openMobileDrawer);
    els.drawerBackdrop.addEventListener("click", closeMobileDrawer);

    els.emojiPickerBtn.addEventListener("click", () => {
      const next = els.emojiPopover.hidden;
      els.emojiPopover.hidden = !next;
      els.emojiPickerBtn.setAttribute("aria-expanded", String(next));
    });

    document.addEventListener("click", (e) => {
      if (!els.emojiPopover.hidden && !els.emojiPopover.contains(e.target) && e.target !== els.emojiPickerBtn) {
        els.emojiPopover.hidden = true;
        els.emojiPickerBtn.setAttribute("aria-expanded", "false");
      }
    });

    els.messageInput.addEventListener("input", () => {
      autoResizeInput();
      notifyTyping(els.messageInput.value.trim().length > 0);
    });

    els.messageInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        els.composerForm.requestSubmit();
      }
    });

    els.composerForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const text = els.messageInput.value.trim();
      if (!text) return;
      sendWs({
        type: "message",
        text,
        reply_to: state.replyTo ? state.replyTo.id : null,
      });
      els.messageInput.value = "";
      autoResizeInput();
      notifyTyping(false);
      clearReply();
    });

    els.profileForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const name = els.profileNameInput.value.trim();
      if (!name) return;
      state.username = name.slice(0, 32);
      localStorage.setItem("pulsechat_username", state.username);
      localStorage.setItem("pulsechat_color", state.color);
      renderProfileBar();
      els.profileDialog.close();
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        sendWs({ type: "set_profile", username: state.username, color: state.color });
        renderUsers();
      } else {
        connect();
      }
    });

    els.newRoomBtn.addEventListener("click", () => {
      els.roomNameInput.value = "";
      els.roomTopicInput.value = "";
      els.roomDialog.showModal();
    });
    els.cancelRoomBtn.addEventListener("click", () => els.roomDialog.close());

    els.roomForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const name = els.roomNameInput.value.trim().toLowerCase();
      const topic = els.roomTopicInput.value.trim();
      if (!name) return;
      sendWs({ type: "create_room", name, topic });
      els.roomDialog.close();
      joinRoom(name);
    });
  }

  applyTheme(state.theme);
  initEmojis();
  bindEvents();
  renderProfileBar();

  if (!state.username) {
    openProfileModal(false);
  } else {
    connect();
  }
})();
