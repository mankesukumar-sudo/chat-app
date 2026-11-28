(() => {
  "use strict";

  const PALETTE = ["#6366f1", "#ec4899", "#10b981", "#f59e0b", "#0ea5e9", "#8b5cf6", "#ef4444", "#14b8a6"];
  const EMOJIS = ["👍", "❤️", "😂", "🎉", "🔥", "👀", "🚀", "👏", "🤔", "✅", "💯", "✨"];

  function getOrCreateUserId() {
    let userId = localStorage.getItem("pulsechat_user_id");
    if (!userId) {
      if (window.crypto && typeof window.crypto.randomUUID === "function") {
        userId = window.crypto.randomUUID();
      } else {
        userId = `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      }
      localStorage.setItem("pulsechat_user_id", userId);
    }
    return userId;
  }

  const state = {
    userId: getOrCreateUserId(),
    username: localStorage.getItem("pulsechat_username") || "",
    color: localStorage.getItem("pulsechat_color") || PALETTE[0],
    theme: localStorage.getItem("pulsechat_theme") || "dark",
    room: localStorage.getItem("pulsechat_room") || "general",
    rooms: [],
    contacts: [],
    messages: [],
    users: [],
    unread: {},
    scrolledUnread: 0,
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
    chatList: document.getElementById("chatList"),
    onlineCount: document.getElementById("onlineCount"),
    myAvatar: document.getElementById("myAvatar"),
    myUsername: document.getElementById("myUsername"),
    editProfileBtn: document.getElementById("editProfileBtn"),
    activeChatAvatar: document.getElementById("activeChatAvatar"),
    activeRoomTitle: document.getElementById("activeRoomTitle"),
    activeRoomTopic: document.getElementById("activeRoomTopic"),
    msgSearch: document.getElementById("msgSearch"),
    messageList: document.getElementById("messageList"),
    scrollBottomBtn: document.getElementById("scrollBottomBtn"),
    scrollUnreadBadge: document.getElementById("scrollUnreadBadge"),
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

  function isDmRoom(roomName) {
    return typeof roomName === "string" && roomName.startsWith("dm:") && roomName.slice(3).includes("_");
  }

  function makeDmRoomId(idA, idB) {
    const [a, b] = [idA, idB].sort();
    return `dm:${a}_${b}`;
  }

  function getDmOtherId(roomName) {
    if (!isDmRoom(roomName)) return null;
    const body = roomName.slice(3);
    if (body.startsWith(`${state.userId}_`)) return body.slice(state.userId.length + 1) || null;
    if (body.endsWith(`_${state.userId}`)) return body.slice(0, -(state.userId.length + 1)) || null;
    return null;
  }

  function getContact(userId) {
    return state.contacts.find((c) => c.user_id === userId) || null;
  }

  function receiptSymbol(status) {
    if (status === "read" || status === "delivered") return "✓✓";
    return "✓";
  }

  function isNearBottom() {
    const el = els.messageList;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 72;
  }

  function updateScrollBottomBtn() {
    const show = !isNearBottom();
    els.scrollBottomBtn.hidden = !show;
    if (state.scrolledUnread > 0 && show) {
      els.scrollUnreadBadge.textContent = String(state.scrolledUnread);
      els.scrollUnreadBadge.hidden = false;
    } else {
      els.scrollUnreadBadge.hidden = true;
    }
  }

  function scrollToBottom() {
    els.messageList.scrollTop = els.messageList.scrollHeight;
    state.scrolledUnread = 0;
    updateScrollBottomBtn();
  }

  function updateRoomPreviewFromMessage(msg) {
    let roomObj = state.rooms.find((r) => r.name === msg.room);
    if (!roomObj && isDmRoom(msg.room)) {
      roomObj = {
        name: msg.room,
        topic: "",
        created_at: msg.created_at,
        message_count: 0,
        is_dm: true,
        dm_user_id: getDmOtherId(msg.room),
        last_message: null,
      };
      state.rooms.push(roomObj);
    }
    if (roomObj) {
      roomObj.message_count = (roomObj.message_count || 0) + 1;
      roomObj.last_message = {
        id: msg.id,
        sender: msg.sender,
        sender_id: msg.sender_id,
        text: msg.text,
        created_at: msg.created_at,
        status: msg.status || "sent",
        is_bot: Boolean(msg.is_bot),
      };
    }
  }

  function renderHeaderStatus() {
    const typingNames = Array.from(state.typingUsers.values());
    const dmOtherId = getDmOtherId(state.room);
    const contact = dmOtherId ? getContact(dmOtherId) : null;
    const activeRoom = state.rooms.find((r) => r.name === state.room);

    if (dmOtherId) {
      const name = contact ? contact.username : "Direct Message";
      const color = contact ? contact.color : "#00a884";
      els.activeChatAvatar.textContent = initials(name);
      els.activeChatAvatar.style.background = color;
      els.activeRoomTitle.textContent = name;
      els.messageInput.placeholder = `Message ${name} (Enter to send, Shift+Enter for newline)`;
      if (typingNames.length > 0) {
        els.activeRoomTopic.textContent = `${typingNames[0]} is typing...`;
      } else if (contact && contact.is_online) {
        els.activeRoomTopic.textContent = "online";
      } else if (contact && contact.last_seen) {
        els.activeRoomTopic.textContent = `last seen ${formatTime(contact.last_seen)}`;
      } else {
        els.activeRoomTopic.textContent = "offline";
      }
    } else {
      els.activeChatAvatar.textContent = "#";
      els.activeChatAvatar.style.background = "var(--accent)";
      els.activeRoomTitle.textContent = `#${state.room}`;
      els.messageInput.placeholder = `Message #${state.room} (Enter to send, Shift+Enter for newline, /help for commands)`;
      if (typingNames.length === 1) {
        els.activeRoomTopic.textContent = `${typingNames[0]} is typing...`;
      } else if (typingNames.length > 1) {
        els.activeRoomTopic.textContent = `${typingNames.join(", ")} are typing...`;
      } else {
        const topic = (activeRoom && activeRoom.topic) || "Real-time room";
        els.activeRoomTopic.textContent = `${state.users.length} online · ${topic}`;
      }
    }
  }

  function buildChatEntries() {
    const entries = [];
    const seenDmRooms = new Set();

    for (const room of state.rooms) {
      const dmOtherId = room.is_dm ? room.dm_user_id || getDmOtherId(room.name) : null;
      if (dmOtherId) {
        seenDmRooms.add(room.name);
        const contact = getContact(dmOtherId);
        const title = contact ? contact.username : "Direct Message";
        entries.push({
          roomName: room.name,
          isDm: true,
          title,
          avatarText: initials(title),
          avatarColor: contact ? contact.color : "#00a884",
          isOnline: Boolean(contact && contact.is_online),
          lastMessage: room.last_message || null,
          sortTime: room.last_message ? room.last_message.created_at : 0,
          fallbackPreview: contact && contact.is_online ? "online" : contact && contact.last_seen ? `last seen ${formatTime(contact.last_seen)}` : "Direct message",
        });
      } else {
        entries.push({
          roomName: room.name,
          isDm: false,
          title: `#${room.name}`,
          avatarText: "#",
          avatarColor: "var(--accent)",
          isOnline: false,
          lastMessage: room.last_message || null,
          sortTime: room.last_message ? room.last_message.created_at : 0,
          fallbackPreview: room.topic || "Group chat",
        });
      }
    }

    for (const contact of state.contacts) {
      if (contact.user_id === state.userId) continue;
      const dmRoom = makeDmRoomId(state.userId, contact.user_id);
      if (seenDmRooms.has(dmRoom)) continue;
      entries.push({
        roomName: dmRoom,
        isDm: true,
        title: contact.username,
        avatarText: initials(contact.username),
        avatarColor: contact.color,
        isOnline: Boolean(contact.is_online),
        lastMessage: null,
        sortTime: 0,
        fallbackPreview: contact.is_online ? "online · tap to chat" : `last seen ${formatTime(contact.last_seen)}`,
      });
    }

    entries.sort((a, b) => {
      if (b.sortTime !== a.sortTime) return b.sortTime - a.sortTime;
      if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
      if (a.isDm !== b.isDm) return a.isDm ? 1 : -1;
      return a.title.localeCompare(b.title);
    });

    return entries;
  }

  function renderChatList() {
    const filter = els.roomFilter.value.trim().toLowerCase();
    els.chatList.innerHTML = "";
    const onlineContactsCount = state.contacts.filter((c) => c.is_online).length;
    els.onlineCount.textContent = String(onlineContactsCount);

    const entries = buildChatEntries();
    for (const item of entries) {
      const lm = item.lastMessage;
      let previewText = item.fallbackPreview;
      if (lm) {
        const prefix = lm.sender_id === state.userId ? "You: " : item.isDm ? "" : `${lm.sender}: `;
        previewText = `${prefix}${lm.text}`;
      }
      if (filter && !item.title.toLowerCase().includes(filter) && !previewText.toLowerCase().includes(filter)) {
        continue;
      }

      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `chat-btn${item.roomName === state.room ? " active" : ""}`;

      const avatarWrap = document.createElement("span");
      avatarWrap.className = "chat-avatar-wrap";
      avatarWrap.innerHTML = `<span class="avatar" style="background:${escapeHtml(item.avatarColor)}">${escapeHtml(item.avatarText)}</span>`;
      if (item.isDm && item.isOnline) {
        const dot = document.createElement("span");
        dot.className = "online-dot";
        dot.title = "online";
        avatarWrap.appendChild(dot);
      }

      const main = document.createElement("span");
      main.className = "chat-item-main";

      const top = document.createElement("span");
      top.className = "chat-item-top";
      const titleEl = document.createElement("span");
      titleEl.className = "chat-title";
      titleEl.textContent = item.title;
      const timeEl = document.createElement("span");
      timeEl.className = "chat-time";
      timeEl.textContent = lm ? formatTime(lm.created_at) : "";
      top.append(titleEl, timeEl);

      const bottom = document.createElement("span");
      bottom.className = "chat-item-bottom";
      const previewEl = document.createElement("span");
      previewEl.className = "chat-preview";
      if (lm && lm.sender_id === state.userId && !lm.is_bot) {
        const tick = document.createElement("span");
        tick.className = `msg-receipt ${lm.status || "sent"}`;
        tick.textContent = `${receiptSymbol(lm.status)} `;
        previewEl.appendChild(tick);
      }
      previewEl.appendChild(document.createTextNode(previewText));
      bottom.appendChild(previewEl);

      const unread = state.unread[item.roomName] || 0;
      if (unread > 0 && item.roomName !== state.room) {
        const badge = document.createElement("span");
        badge.className = "unread-pill";
        badge.textContent = String(unread);
        bottom.appendChild(badge);
      }

      main.append(top, bottom);
      btn.append(avatarWrap, main);
      btn.addEventListener("click", () => joinRoom(item.roomName));
      li.appendChild(btn);
      els.chatList.appendChild(li);
    }

    renderHeaderStatus();
  }

  function renderTyping() {
    const names = Array.from(state.typingUsers.values());
    if (names.length === 0) {
      els.typingBar.textContent = "";
    } else if (names.length === 1) {
      els.typingBar.textContent = `${names[0]} is typing...`;
    } else {
      els.typingBar.textContent = `${names.join(", ")} are typing...`;
    }
    renderHeaderStatus();
  }

  function ackVisibleRoom() {
    if (document.visibilityState !== "visible") return;
    const hasUnread = state.messages.some((m) => m.sender_id !== state.userId && !m.is_bot && m.status !== "read");
    if (hasUnread) {
      sendWs({ type: "ack_read", room: state.room });
    }
  }

  function renderMessages(scrollToEnd = true) {
    const query = els.msgSearch.value.trim().toLowerCase();
    const list = query
      ? state.messages.filter((m) => m.text.toLowerCase().includes(query) || m.sender.toLowerCase().includes(query))
      : state.messages;

    const msgMap = new Map(state.messages.map((m) => [m.id, m]));
    const userMap = new Map(state.contacts.map((u) => [u.user_id, u.username]));
    for (const u of state.users) userMap.set(u.user_id, u.username);
    els.messageList.innerHTML = "";

    if (list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      const label = getDmOtherId(state.room) ? els.activeRoomTitle.textContent : `#${state.room}`;
      empty.innerHTML = query
        ? `<p>No messages match "<strong>${escapeHtml(query)}</strong>".</p>`
        : `<p>No messages yet in <strong>${escapeHtml(label)}</strong>. Say hello!</p>`;
      els.messageList.appendChild(empty);
      updateScrollBottomBtn();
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

      const isOutgoing = msg.sender_id === state.userId && !msg.is_bot;
      const isGrouped =
        prevMsg &&
        prevMsg.sender_id === msg.sender_id &&
        prevMsg.sender === msg.sender &&
        !msg.reply_to &&
        msg.created_at - prevMsg.created_at < 300;

      const row = document.createElement("article");
      row.className = `msg-row ${isOutgoing ? "outgoing" : "incoming"}${isGrouped ? " grouped" : ""}`;
      row.dataset.id = msg.id;

      const bubble = document.createElement("div");
      bubble.className = "msg-bubble";

      if (!isOutgoing && !isGrouped && !isDmRoom(state.room)) {
        const meta = document.createElement("div");
        meta.className = "msg-meta";
        meta.innerHTML = `
          <span class="msg-sender">${escapeHtml(msg.sender)}</span>
          ${msg.is_bot ? '<span class="bot-tag">Bot</span>' : ""}
        `;
        bubble.appendChild(meta);
      } else if (!isOutgoing && msg.is_bot) {
        const meta = document.createElement("div");
        meta.className = "msg-meta";
        meta.innerHTML = `<span class="msg-sender">${escapeHtml(msg.sender)}</span><span class="bot-tag">Bot</span>`;
        bubble.appendChild(meta);
      }

      if (msg.reply_to) {
        const quote = document.createElement("div");
        quote.className = "msg-quote";
        if (msgMap.has(msg.reply_to)) {
          const target = msgMap.get(msg.reply_to);
          quote.textContent = `↩ ${target.sender}: ${target.text}`;
        } else {
          quote.style.fontStyle = "italic";
          quote.textContent = "↩ Original message was deleted";
        }
        bubble.appendChild(quote);
      }

      const textEl = document.createElement("div");
      textEl.className = "msg-text";
      textEl.innerHTML = formatMessageText(msg.text);
      bubble.appendChild(textEl);

      const footer = document.createElement("span");
      footer.className = "msg-footer";
      if (msg.edited_at) {
        const editedEl = document.createElement("span");
        editedEl.className = "msg-edited";
        editedEl.textContent = "edited";
        footer.appendChild(editedEl);
      }
      const timeEl = document.createElement("time");
      timeEl.className = "msg-time";
      timeEl.textContent = formatTime(msg.created_at);
      footer.appendChild(timeEl);

      if (isOutgoing) {
        const status = msg.status || "sent";
        const receiptEl = document.createElement("span");
        receiptEl.className = `msg-receipt ${status}`;
        receiptEl.textContent = receiptSymbol(status);
        receiptEl.setAttribute("aria-label", status === "read" ? "Read" : status === "delivered" ? "Delivered" : "Sent");
        footer.appendChild(receiptEl);
      }
      bubble.appendChild(footer);

      const reactionEntries = Object.entries(msg.reactions || {});
      if (reactionEntries.length > 0) {
        const reactBar = document.createElement("div");
        reactBar.className = "msg-reactions";
        for (const [emoji, users] of reactionEntries) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = `reaction-chip${users.includes(state.userId) ? " reacted" : ""}`;
          chip.textContent = `${emoji} ${users.length}`;
          chip.title = users.map((uid) => userMap.get(uid) || uid).join(", ");
          chip.addEventListener("click", () => sendWs({ type: "react", id: msg.id, emoji }));
          reactBar.appendChild(chip);
        }
        bubble.appendChild(reactBar);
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

      if (isOutgoing) {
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

      if (!isOutgoing) {
        const avatarCol = document.createElement("div");
        avatarCol.className = "msg-avatar-col";
        avatarCol.innerHTML = `<span class="avatar" style="background:${escapeHtml(msg.color)}">${escapeHtml(initials(msg.sender))}</span>`;
        row.append(avatarCol, bubble, actions);
      } else {
        row.append(bubble, actions);
      }

      els.messageList.appendChild(row);
      prevMsg = msg;
    }

    if (scrollToEnd) {
      scrollToBottom();
    } else {
      updateScrollBottomBtn();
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
    state.scrolledUnread = 0;
    state.typingUsers.clear();
    renderTyping();
    renderChatList();
    localStorage.setItem("pulsechat_room", roomName);
    clearReply();
    sendWs({ type: "join_room", room: roomName });
    closeMobileDrawer();
  }

  function connect() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const params = new URLSearchParams({
      user_id: state.userId,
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
          if (data.user_id) {
            state.userId = data.user_id;
            localStorage.setItem("pulsechat_user_id", state.userId);
          }
          if (data.contacts) state.contacts = data.contacts;
        // fall through
        case "room_history":
          state.room = data.room;
          if (data.rooms) state.rooms = data.rooms;
          state.messages = data.messages || [];
          state.users = data.users || [];
          state.unread[state.room] = 0;
          state.scrolledUnread = 0;
          renderChatList();
          renderMessages(true);
          if (document.visibilityState === "visible") {
            ackVisibleRoom();
          } else {
            for (const m of state.messages) {
              if (m.sender_id !== state.userId && !m.is_bot && m.status === "sent") {
                sendWs({ type: "ack_delivered", id: m.id });
              }
            }
          }
          break;
        case "rooms":
          state.rooms = data.rooms || [];
          renderChatList();
          break;
        case "contacts":
          state.contacts = data.contacts || [];
          renderChatList();
          break;
        case "presence":
          if (data.room === state.room) {
            state.users = data.users || [];
            renderHeaderStatus();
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
          if (msg.sender_id !== state.userId && !msg.is_bot) {
            sendWs({ type: "ack_delivered", id: msg.id });
          }
          updateRoomPreviewFromMessage(msg);
          if (msg.room === state.room) {
            const nearBottom = isNearBottom();
            state.messages.push(msg);
            state.typingUsers.clear();
            renderTyping();
            renderMessages(nearBottom || msg.sender_id === state.userId);
            if (!nearBottom && msg.sender_id !== state.userId) {
              state.scrolledUnread += 1;
              updateScrollBottomBtn();
            }
            if (msg.sender_id !== state.userId && !msg.is_bot && document.visibilityState === "visible") {
              sendWs({ type: "ack_read", room: msg.room });
            }
          } else {
            state.unread[msg.room] = (state.unread[msg.room] || 0) + 1;
          }
          renderChatList();
          break;
        }
        case "receipt_updated": {
          const msg = state.messages.find((m) => m.id === data.id);
          if (msg) {
            msg.status = data.status;
            renderMessages(false);
          }
          const roomObj = state.rooms.find((r) => r.name === data.room);
          if (roomObj && roomObj.last_message && roomObj.last_message.id === data.id) {
            roomObj.last_message.status = data.status;
            renderChatList();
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

    els.roomFilter.addEventListener("input", renderChatList);
    els.msgSearch.addEventListener("input", () => renderMessages(false));
    els.messageList.addEventListener("scroll", () => {
      if (isNearBottom()) state.scrolledUnread = 0;
      updateScrollBottomBtn();
    });
    els.scrollBottomBtn.addEventListener("click", scrollToBottom);
    document.addEventListener("visibilitychange", ackVisibleRoom);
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
        renderChatList();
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
