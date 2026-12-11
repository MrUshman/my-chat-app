'use strict';

/**
 * chat.js — Main chat application logic
 * Handles: auth check, message rendering, pagination, typing indicator,
 *          online/offline status, read receipts, input events.
 */

// ─── DOM References ───────────────────────────────────────────────
const chatMessages = document.getElementById('chatMessages');
const messageInput = document.getElementById('messageInput');
const sendBtn = document.getElementById('sendBtn');
const inputRow = document.querySelector('.input-row');
const chatInputArea = document.getElementById('chatInputArea');
const logoutBtn = document.getElementById('logoutBtn');
const topLoadingSpinner = document.getElementById('topLoadingSpinner');
const emptyChat = document.getElementById('emptyChat');
const typingIndicator = document.getElementById('typingIndicator');
const typingText = document.getElementById('typingText');
const partnerName = document.getElementById('partnerName');
const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const partnerAvatar = document.getElementById('partnerAvatar');

// ─── State ────────────────────────────────────────────────────────
let currentUser = null;
let partner = null;
let renderedMessageIds = new Set();   // For dedup
let oldestMessageId = null;           // For pagination
let hasMoreMessages = false;
let typingTimeout = null;
let isTyping = false;
let isLoadingMessages = false;
let unreadMessageIds = [];            // Accumulate before sending read receipt
const clientToRealIdMap = new Map();
const pendingStatusUpdates = new Map();
const renderedMessageObjects = new Map();

// ─── Perf: O(1) cached DOM pointers (avoid querySelectorAll on every render) ─
let _lastMsgWrapper = null;   // Last rendered .message-wrapper element
let _lastDateLabel = null;    // Last rendered date separator label

let activePartnerId = null;
let lastMessageSnippet = '';

// ─── Init ─────────────────────────────────────────────────────────

function getAuthHeaders(existingHeaders = {}) {
  const token = localStorage.getItem('chatToken');
  if (token) {
    existingHeaders['Authorization'] = `Bearer ${token}`;
  }
  return existingHeaders;
}
window.getAuthHeaders = getAuthHeaders;
window.getCurrentPartner = () => partner;
window.getCurrentUser = () => currentUser;

// ─── Instant Cache Hydration (0ms WhatsApp-style Stale-While-Revalidate) ───

// Invalidate stale local cache from previous versions
if (localStorage.getItem('chat_cache_version') !== 'v10.5') {
  localStorage.removeItem('cached_messages');
  localStorage.setItem('chat_cache_version', 'v10.5');
}

function applyCachedState() {
  try {
    const cachedUserStr = localStorage.getItem('cached_user');
    const cachedPartnerStr = localStorage.getItem('cached_partner');
    const cachedTheme = localStorage.getItem('chat_theme') || 'purple';
    const cachedMotion = localStorage.getItem('chat_motion') || 'floating-hearts';
    const cachedMessagesStr = localStorage.getItem('cached_messages');
    const cachedMessagesUser = localStorage.getItem('cached_messages_user');

    // Instantly apply theme
    applyThemeAndMotion(cachedTheme, cachedMotion);

    // Instantly populate current user profile
    if (cachedUserStr) {
      currentUser = JSON.parse(cachedUserStr);
      updateMyProfileUI();
    }

    // Instantly populate partner profile
    if (cachedPartnerStr) {
      partner = JSON.parse(cachedPartnerStr);
      updatePartnerInfo(partner);
    }

    // Instantly render cached messages ONLY if they match the currently logged-in user
    if (currentUser && currentUser._id && cachedMessagesStr && (!cachedMessagesUser || cachedMessagesUser === currentUser._id)) {
      const messages = JSON.parse(cachedMessagesStr);
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const validMessages = Array.isArray(messages) ? messages.filter(m => new Date(m.createdAt).getTime() >= cutoff) : [];

      if (validMessages.length > 0) {
        emptyChat.style.display = 'none';
        let lastDateLabel = null;
        const fragment = document.createDocumentFragment();
        for (const msg of validMessages) {
          const msgDate = UI.formatDateLabel(msg.createdAt);
          if (msgDate !== lastDateLabel) {
            fragment.appendChild(createDateSeparator(msgDate));
            lastDateLabel = msgDate;
          }
          renderMessage(msg, 'fragment', fragment);
        }
        chatMessages.appendChild(fragment);
        oldestMessageId = validMessages[0]._id;
        scrollToBottom(false);
        if (!document.hidden && unreadMessageIds.length > 0) {
          sendReadReceipts();
        }
      }
    }
  } catch (e) {
    console.warn('Cache hydration skipped:', e);
  }
}

function saveMessagesToCache(messages) {
  try {
    if (Array.isArray(messages) && messages.length > 0 && currentUser?._id) {
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      // Store up to 50 latest messages (keeping ciphertext encrypted on disk)
      const valid = messages
        .filter(m => new Date(m.createdAt).getTime() >= cutoff)
        .slice(-50)
        .map(m => {
          const copy = { ...m };
          if (copy._rawEncryptedText) {
            copy.text = copy._rawEncryptedText;
            delete copy._rawEncryptedText;
          }
          if (copy.replyTo && copy.replyTo._rawEncryptedText) {
            copy.replyTo = { ...copy.replyTo, text: copy.replyTo._rawEncryptedText };
            delete copy.replyTo._rawEncryptedText;
          }
          return copy;
        });
      localStorage.setItem('cached_messages', JSON.stringify(valid));
      localStorage.setItem('cached_messages_user', currentUser._id);
    }
  } catch (e) {}
}

async function clearAndRenderInitialMessages(messages) {
  if (window.E2EE && window.E2EE.decryptMessageList) {
    await window.E2EE.decryptMessageList(messages);
  }
  // Clear any existing cached messages to prevent order inversion or duplicates
  renderedMessageIds.clear();
  renderedMessageObjects.clear();
  _lastMsgWrapper = null;   // Reset O(1) cache
  _lastDateLabel = null;
  const elementsToRemove = chatMessages.querySelectorAll('.message-wrapper, .date-separator');
  elementsToRemove.forEach(el => el.remove());

  let lastDateLabel = null;
  const fragment = document.createDocumentFragment();

  for (const msg of messages) {
    const msgDate = UI.formatDateLabel(msg.createdAt);
    if (msgDate !== lastDateLabel) {
      fragment.appendChild(createDateSeparator(msgDate));
      lastDateLabel = msgDate;
    }
    renderMessage(msg, 'fragment', fragment);
  }

  chatMessages.appendChild(fragment);

  if (messages.length > 0) {
    oldestMessageId = messages[0]._id;
    // Update O(1) cache to last rendered element after fragment is committed
    _lastMsgWrapper = chatMessages.querySelector('.message-wrapper:last-of-type');
    _lastDateLabel = lastDateLabel;
    saveMessagesToCache(messages);
  }
  scrollToBottom(false);
}

async function init() {
  // 1. Instant Synchronous Render (0ms perceived load)
  applyCachedState();

  // Setup UI listeners immediately so interaction is instant
  setupInputEvents();
  setupSettingsAndProfile();
  setupThemeCustomizer();
  setupDeleteModalListeners();
  setupReplyListeners();
  setupInChatSearch();
  setupScrollObserver();
  setupMobileBackButtonHandling();
  setupPWAInstall();
  setupAppLock();
  setupE2EEUI();

  // Clear unread badge when user opens/focuses app
  window.addEventListener('focus', () => {
    if ('clearAppBadge' in navigator) {
      navigator.clearAppBadge().catch(() => {});
    }
  });

  // Check if socket already received buffered partner status
  if (window._lastPartnerStatus) {
    if (window._lastPartnerStatus.partner) updatePartnerInfo(window._lastPartnerStatus.partner);
    setPartnerOnline(window._lastPartnerStatus.isOnline, window._lastPartnerStatus.lastSeen);
  }

  // 2. Fetch auth/me first for instant user & partner & online sync (takes <25ms)
  const authPromise = fetch('/api/auth/me', { credentials: 'include', headers: getAuthHeaders() })
    .then(async (authRes) => {
      if (!authRes.ok) {
        window.location.replace('/login.html');
        return;
      }

      const { user, partner: partnerUser, partnerOnline } = await authRes.json();
      currentUser = user;
      localStorage.setItem('cached_user', JSON.stringify({
        _id: user._id,
        username: user.username,
        displayName: user.displayName,
        profileImage: user.profileImage,
        lastSeen: user.lastSeen,
        e2eePublicKey: user.e2eePublicKey || null,
      }));
      updateMyProfileUI();
      setupNotificationPermission();

      // Sync theme with server
      const activeTheme = user.currentTheme || localStorage.getItem('chat_theme') || 'purple';
      const activeMotion = user.currentMotion || localStorage.getItem('chat_motion') || 'floating-hearts';
      applyThemeAndMotion(activeTheme, activeMotion);
      localStorage.setItem('chat_theme', activeTheme);
      localStorage.setItem('chat_motion', activeMotion);

      if (partnerUser) {
        updatePartnerInfo(partnerUser);
        localStorage.setItem('cached_partner', JSON.stringify(partnerUser));
        // Prefer live real-time socket status if already received, else auth status
        const onlineState = window._lastPartnerStatus ? window._lastPartnerStatus.isOnline : Boolean(partnerOnline);
        const lastSeenState = window._lastPartnerStatus?.lastSeen || partnerUser.lastSeen;
        setPartnerOnline(onlineState, lastSeenState);
      } else {
        setPartnerOnline(false, null);
      }

      await initE2EESession(user, partnerUser);
      await syncNativePushBridge();
    })
    .catch((err) => {
      console.error('Init auth error:', err);
      if (!currentUser) {
        UI.showToast('Failed to connect to chat. Please refresh.', 'error');
      }
    });

  // 3. Fetch messages concurrently (non-blocking for status, lightweight initial batch)
  const messagesPromise = fetch('/api/messages?limit=50', { credentials: 'include', headers: getAuthHeaders() })
    .then(async (messagesRes) => {
      if (messagesRes.ok) {
        const { messages, hasMore } = await messagesRes.json();
        hasMoreMessages = Boolean(hasMore);

        if (messages.length === 0 && renderedMessageIds.size === 0) {
          emptyChat.style.display = 'flex';
        } else if (messages.length > 0) {
          emptyChat.style.display = 'none';
          clearAndRenderInitialMessages(messages);
          if (!document.hidden && unreadMessageIds.length > 0) {
            sendReadReceipts();
          }
        }
      }
    })
    .catch((err) => {
      console.error('Init messages error:', err);
    });

  await Promise.allSettled([authPromise, messagesPromise]);
}

// ─── View Screen Navigation ──────────────────────────────────────

function selectConversation(partnerId) {
  activePartnerId = partnerId;
  const chatsListView = document.getElementById('chatsListView');
  const activeChatView = document.getElementById('activeChatView');

  if (chatsListView) chatsListView.style.display = 'none';
  if (activeChatView) activeChatView.style.display = 'flex';

  scrollToBottom(false);
}

function showChatsList() {
  const chatsListView = document.getElementById('chatsListView');
  const activeChatView = document.getElementById('activeChatView');

  if (activeChatView) activeChatView.style.display = 'none';
  if (chatsListView) chatsListView.style.display = 'flex';
}

// ─── Load Partner Info ────────────────────────────────────────────

async function loadPartnerInfo() {
  try {
    const res = await fetch('/api/auth/partner', { credentials: 'include', headers: getAuthHeaders() });
    if (res.ok) {
      const { partner: p } = await res.json();
      if (p) updatePartnerInfo(p);
    }
  } catch (err) {
    console.error('loadPartnerInfo error:', err);
  }
}

// ─── Load Messages (paginated) ────────────────────────────────────

async function loadMessages(before = null, limit = 50) {
  if (isLoadingMessages) return;
  isLoadingMessages = true;

  if (topLoadingSpinner && before) {
    topLoadingSpinner.style.display = 'flex';
  }

  try {
    let url = `/api/messages?limit=${limit}`;
    if (before) url += `&before=${before}`;

    const res = await fetch(url, { credentials: 'include', headers: getAuthHeaders() });
    if (!res.ok) throw new Error('Failed to load messages');

    const { messages, hasMore } = await res.json();

    if (window.E2EE && window.E2EE.decryptMessageList) {
      await window.E2EE.decryptMessageList(messages);
    }

    hasMoreMessages = Boolean(hasMore);

    if (messages.length === 0 && !before) {
      emptyChat.style.display = 'flex';
      return;
    }

    emptyChat.style.display = 'none';

    if (before) {
      if (messages.length > 0) {
        // 1. Identify the reference message wrapper currently in the chat
        const anchorNode = chatMessages.querySelector('.message-wrapper');
        const prevAnchorTop = anchorNode ? anchorNode.getBoundingClientRect().top : 0;

        // 2. Build fragment of older messages in chronological order with proper date separators
        const fragment = document.createDocumentFragment();
        let lastDateLabel = null;

        for (const msg of messages) {
          const msgDate = UI.formatDateLabel(msg.createdAt);
          if (msgDate !== lastDateLabel) {
            fragment.appendChild(createDateSeparator(msgDate));
            lastDateLabel = msgDate;
          }
          renderMessage(msg, 'fragment', fragment);
        }

        // Check if the element right before anchorNode is a date separator matching lastDateLabel
        if (anchorNode) {
          const prevEl = anchorNode.previousElementSibling;
          if (prevEl && prevEl.classList.contains('date-separator') && prevEl.dataset.date === lastDateLabel) {
            prevEl.remove();
          }
          chatMessages.insertBefore(fragment, anchorNode);
          const newAnchorTop = anchorNode.getBoundingClientRect().top;
          const delta = newAnchorTop - prevAnchorTop;
          chatMessages.scrollTop += delta;
        } else {
          chatMessages.appendChild(fragment);
        }

        // Track oldest message ID for pagination
        oldestMessageId = messages[0]._id;
      }
    } else {
      clearAndRenderInitialMessages(messages);
    }

    // Mark incoming unread messages as read in real-time
    const toMarkRead = [];
    for (const msg of messages) {
      const isMe = (msg.senderId?._id || msg.senderId) === currentUser?._id;
      if (!isMe && !msg.readAt) {
        toMarkRead.push(msg._id);
      }
    }
    if (toMarkRead.length > 0) {
      unreadMessageIds.push(...toMarkRead);
      if (!document.hidden) {
        sendReadReceipts();
      }
    }

    // Discover partner from messages
    for (const msg of messages) {
      const senderObj = msg.senderId;
      const receiverObj = msg.receiverId;
      if (senderObj && senderObj._id !== currentUser._id) {
        updatePartnerInfo(senderObj);
        break;
      }
      if (receiverObj && receiverObj._id !== currentUser._id) {
        updatePartnerInfo(receiverObj);
        break;
      }
    }

  } catch (err) {
    console.error('loadMessages error:', err);
  } finally {
    isLoadingMessages = false;
    if (topLoadingSpinner) {
      topLoadingSpinner.style.display = 'none';
    }
  }
}

// ─── Update Current User Profile UI ──────────────────────────────

function updateMyProfileUI() {
  if (!currentUser) return;
  const myNameEl = document.getElementById('myName');
  const myUsernameEl = document.getElementById('myUsername');
  const myAvatarEl = document.getElementById('myAvatar');

  if (myNameEl) myNameEl.textContent = currentUser.displayName || 'My Account';
  if (myUsernameEl) myUsernameEl.textContent = `@${currentUser.username || ''}`;

  if (myAvatarEl) {
    if (currentUser.profileImage) {
      myAvatarEl.className = 'header-avatar';
      myAvatarEl.innerHTML = `<img src="${currentUser.profileImage}" alt="${escapeHtml(currentUser.displayName)}" onerror="this.onerror=null; this.parentElement.className='header-avatar-placeholder'; this.parentElement.textContent='${escapeHtml((currentUser.displayName || 'U').charAt(0).toUpperCase())}';" />`;
    } else {
      myAvatarEl.className = 'header-avatar-placeholder';
      myAvatarEl.textContent = (currentUser.displayName || 'U').charAt(0).toUpperCase();
    }
  }
}

// ─── Render Chats List Screen ────────────────────────────────────

function renderChatsList() {
  const chatsList = document.getElementById('chatsList');
  if (!chatsList || !partner) return;

  const initial = (partner.displayName || 'P').charAt(0).toUpperCase();
  const avatarHtml = partner.profileImage
    ? `<img src="${partner.profileImage}" alt="${escapeHtml(partner.displayName)}" onerror="this.onerror=null; this.parentElement.textContent='${initial}';" />`
    : initial;

  const isPartnerOnline = statusDot.classList.contains('online');
  const lastMsgText = lastMessageSnippet || 'Tap to start chatting ❤️';

  chatsList.innerHTML = `
    <div class="chat-item ${activePartnerId === partner._id ? 'active' : ''}" id="chatItem-${partner._id}" onclick="selectConversation('${partner._id}')">
      <div class="chat-item-avatar-wrapper">
        <div class="chat-item-avatar">${avatarHtml}</div>
        <span class="chat-item-status-dot ${isPartnerOnline ? 'online' : ''}" id="chatItemStatus-${partner._id}"></span>
      </div>
      <div class="chat-item-content">
        <div class="chat-item-top">
          <span class="chat-item-name">${escapeHtml(partner.displayName)}</span>
          <span class="chat-item-time" id="chatItemTime-${partner._id}">Active</span>
        </div>
        <div class="chat-item-bottom">
          <span class="chat-item-preview" id="chatItemPreview-${partner._id}">${escapeHtml(lastMsgText)}</span>
        </div>
      </div>
    </div>
  `;
}

function updatePartnerInfo(user) {
  if (!user) return;
  partner = user;
  renderChatsList();
  const nameEl = document.getElementById('partnerName') || partnerName;
  if (nameEl) nameEl.textContent = user.displayName || 'Partner';
  document.title = `Chat with ${user.displayName || 'Partner'} ❤️`;

  const avatarEl = document.getElementById('partnerAvatar') || partnerAvatar;
  if (avatarEl) {
    if (user.profileImage) {
      avatarEl.className = 'header-avatar';
      avatarEl.innerHTML = `<img src="${user.profileImage}" alt="${escapeHtml(user.displayName)}" onerror="this.onerror=null; this.parentElement.className='header-avatar-placeholder'; this.parentElement.textContent='${escapeHtml((user.displayName || 'P').charAt(0).toUpperCase())}';" />`;
    } else {
      avatarEl.className = 'header-avatar-placeholder';
      avatarEl.textContent = (user.displayName || 'P').charAt(0).toUpperCase();
    }
  }
}

// ─── Render a Single Message ──────────────────────────────────────

function renderMessage(msg, position = 'append', container = null) {
  // Dedup check
  if (renderedMessageIds.has(msg._id)) return;
  renderedMessageIds.add(msg._id);
  renderedMessageObjects.set(msg._id, msg);

  // Normalize IDs to strings for safe comparison (MongoDB ObjectId vs string)
  const senderIdStr = (msg.senderId?._id || msg.senderId)?.toString();
  const currentUserIdStr = currentUser?._id?.toString();
  const isMe = senderIdStr === currentUserIdStr;

  // Discover partner info (safe string comparison)
  if (!partner) {
    const receiverIdStr = (msg.receiverId?._id || msg.receiverId)?.toString();
    if (!isMe && msg.senderId?.displayName) {
      updatePartnerInfo(msg.senderId);
    } else if (receiverIdStr && receiverIdStr !== currentUserIdStr && msg.receiverId?.displayName) {
      updatePartnerInfo(msg.receiverId);
    }
  }

  // Check if previous message is from same sender (grouping) — O(1) using cached pointer
  const lastMsgEl = position === 'append' ? _lastMsgWrapper : null;
  const isGrouped = lastMsgEl &&
    lastMsgEl.dataset.sender === (isMe ? 'me' : 'them') &&
    (new Date(msg.createdAt) - new Date(lastMsgEl.dataset.time)) < 60000;

  // Date separator — only append, avoid duplicates (O(1) cached label)
  if (position === 'append') {
    const msgDate = UI.formatDateLabel(msg.createdAt);
    if (msgDate !== _lastDateLabel) {
      chatMessages.appendChild(createDateSeparator(msgDate));
      _lastDateLabel = msgDate;
    }
  }

  const wrapper = document.createElement('div');
  wrapper.className = `message-wrapper ${isMe ? 'me' : 'them'}${isGrouped ? ' grouped' : ''}`;
  wrapper.dataset.messageId = msg._id;
  wrapper.dataset.sender = isMe ? 'me' : 'them';
  wrapper.dataset.time = msg.createdAt;
  if (isSelectionMode && selectedMessageIds.has(msg._id)) {
    wrapper.classList.add('selected');
  }

  // Check if message was deleted for everyone
  if (msg.deletedForEveryone) {
    wrapper.innerHTML = `
      <div class="message-bubble deleted-message-text">🚫 This message was deleted</div>
      <div class="message-meta">
        <span class="message-time">${UI.formatTime(msg.createdAt)}</span>
      </div>
    `;
    if (position === 'append') {
      chatMessages.appendChild(wrapper);
    } else if (position === 'fragment' && container) {
      container.appendChild(wrapper);
    } else {
      const ref = topLoadingSpinner ? topLoadingSpinner.nextSibling : chatMessages.firstChild;
      chatMessages.insertBefore(wrapper, ref);
    }
    return;
  }

  // Build bubble content based on type
  let bubbleContent = '';

  if (msg.type === 'text') {
    let displayText = msg.text;
    if (window.E2EE && window.E2EE.isEncrypted && window.E2EE.isEncrypted(displayText)) {
      msg._rawEncryptedText = displayText;
      displayText = '🔒 Encrypted message';
    }
    bubbleContent = `<div class="message-bubble">${escapeHtml(displayText)}</div>`;
  } else if (msg.type === 'image') {
    const safeUrl = sanitizeMediaUrl(msg.mediaUrl);
    if (msg.mediaDeleted || !safeUrl) {
      bubbleContent = `<div class="image-expired-notice">📷 Photo expired and was deleted</div>`;
    } else {
      bubbleContent = `
        <div class="image-message message-bubble" style="padding:4px;"
             onclick="UI.openImageModal('${safeUrl}', 'photo.jpg')"
             role="button" tabindex="0" aria-label="View photo">
          <img src="${safeUrl}" alt="Sent photo" loading="lazy"
               onerror="this.parentElement.outerHTML='<div class=\\'image-expired-notice\\'>📷 Photo expired</div>'" />
          <div class="image-overlay-badge">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line><line x1="11" y1="8" x2="11" y2="14"></line><line x1="8" y1="11" x2="14" y2="11"></line></svg>
          </div>
        </div>`;
    }
  } else if (msg.type === 'video') {
    const safeUrl = sanitizeMediaUrl(msg.mediaUrl);
    if (msg.mediaDeleted || !safeUrl) {
      bubbleContent = `<div class="image-expired-notice">🎥 Video expired and was deleted</div>`;
    } else {
      const isMp4 = (msg.mimeType && msg.mimeType.includes('mp4')) || safeUrl.toLowerCase().endsWith('.mp4');
      const ext = isMp4 ? 'mp4' : 'webm';
      const durBadge = msg.duration ? `<span class="video-duration-badge">▶ ${UI.formatDuration(msg.duration)}</span>` : '';
      bubbleContent = `
        <div class="video-message message-bubble" style="padding:4px;">
          <div class="video-player-wrapper">
            <video controls playsinline preload="metadata" src="${safeUrl}" class="chat-inline-video"
                   onerror="this.parentElement.outerHTML='<div class=\\'image-expired-notice\\'>🎥 Video expired</div>'"></video>
            ${durBadge}
          </div>
          <div class="video-action-bar">
            <button class="video-btn-fullscreen" onclick="UI.openVideoModal('${safeUrl}', 'chat-video.${ext}')" type="button" title="Full Screen">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
              <span>Expand</span>
            </button>
            <a class="video-btn-download" href="${safeUrl}?download=true&filename=chat-video.${ext}" download="chat-video.${ext}" target="_blank" rel="noopener noreferrer" title="Download video" aria-label="Download video">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
              <span>Download</span>
            </a>
          </div>
        </div>`;
    }
  } else if (msg.type === 'audio') {
    const safeUrl = sanitizeMediaUrl(msg.mediaUrl);
    if (msg.mediaDeleted || !safeUrl) {
      bubbleContent = `<div class="image-expired-notice">🎙️ Voice message expired and was deleted</div>`;
    } else {
      bubbleContent = `
        <div class="audio-message message-bubble" id="audio-container-${msg._id}">
          <audio controls preload="auto" src="${safeUrl}" class="chat-audio-player"></audio>
          <button class="audio-speed-btn" onclick="toggleAudioSpeed(this)" type="button" title="Audio Speed">1x</button>
          <a class="audio-download-btn" href="${safeUrl}?download=true" download="voice-message" title="Download" aria-label="Download voice message">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
          </a>
        </div>`;
    }
  } else if (msg.type === 'call') {
    const callInfo = msg.callInfo || {};
    const callType = callInfo.callType || (msg.text?.toLowerCase().includes('video') ? 'video' : 'audio');
    const status = callInfo.status || (msg.text?.toLowerCase().includes('missed') ? 'missed' : 'completed');
    const isMissed = status === 'missed' || status === 'declined' || status === 'cancelled';
    const duration = msg.duration || callInfo.duration || 0;

    function formatCallDur(sec) {
      if (!sec || isNaN(sec) || sec <= 0) return '0 sec';
      const m = Math.floor(sec / 60);
      const s = Math.floor(sec % 60);
      if (m > 0 && s > 0) return `${m}m ${s}s`;
      if (m > 0) return `${m} min`;
      return `${s} sec`;
    }

    let title = '';
    let subtitle = '';

    if (isMe) {
      if (isMissed) {
        title = callType === 'video' ? 'Cancelled video call' : 'Cancelled voice call';
        subtitle = 'Tap to call again';
      } else {
        title = callType === 'video' ? 'Video call' : 'Voice call';
        subtitle = duration > 0 ? formatCallDur(duration) : 'Ended';
      }
    } else {
      if (isMissed) {
        title = callType === 'video' ? 'Missed video call' : 'Missed voice call';
        subtitle = 'Tap to call back';
      } else {
        title = callType === 'video' ? 'Video call' : 'Voice call';
        subtitle = duration > 0 ? formatCallDur(duration) : 'Ended';
      }
    }

    const isVideo = callType === 'video';
    const iconColorClass = isMissed ? 'call-icon-missed' : 'call-icon-completed';

    const phoneIcon = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path></svg>`;
    const videoIcon = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><polygon points="23 7 16 12 23 17 23 7"></polygon><rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect></svg>`;

    const arrowIcon = isMissed
      ? `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" class="call-direction-arrow"><line x1="7" y1="7" x2="17" y2="17"></line><polyline points="17 7 17 17 7 17"></polyline></svg>`
      : `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#22c55e" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" class="call-direction-arrow"><line x1="7" y1="17" x2="17" y2="7"></line><polyline points="7 7 17 7 17 17"></polyline></svg>`;

    const callFn = isVideo ? 'window.CallManager?.startVideoCall()' : 'window.CallManager?.startVoiceCall()';

    bubbleContent = `
      <div class="message-bubble call-log-bubble ${isMissed ? 'is-missed' : ''}" onclick="${callFn}" role="button" tabindex="0" title="Tap to call">
        <div class="call-log-badge ${iconColorClass}">
          ${isVideo ? videoIcon : phoneIcon}
        </div>
        <div class="call-log-info">
          <div class="call-log-header">
            ${arrowIcon}
            <span class="call-log-title">${escapeHtml(title)}</span>
          </div>
          <div class="call-log-sub">${escapeHtml(subtitle)}</div>
        </div>
        <button type="button" class="call-log-action-btn" aria-label="Call again" onclick="event.stopPropagation(); ${callFn}">
          ${isVideo ? videoIcon : phoneIcon}
        </button>
      </div>`;
  }

  // Status icon (only for my messages)
  let statusHtml = '';
  if (isMe) {
    if (msg.status === 'sending') {
      statusHtml = `<span class="message-status sending" id="status-${msg._id}">🕒</span>`;
    } else {
      const statusClass = msg.readAt ? 'read' : msg.deliveredAt ? 'delivered' : 'sent';
      const checkmarks = (msg.readAt || msg.deliveredAt) ? DOUBLE_TICK_SVG : SINGLE_TICK_SVG;
      statusHtml = `<span class="message-status ${statusClass}" id="status-${msg._id}">${checkmarks}</span>`;
    }
  }

  // Build Quoted Reply Card if message was sent as a reply
  let quotedCardHtml = '';
  if (msg.replyTo) {
    const rMsg = msg.replyTo;
    const rSenderName = rMsg.senderId?.displayName || rMsg.senderId?.username || 'User';
    let rText = rMsg.text;
    if (window.E2EE && window.E2EE.isEncrypted && window.E2EE.isEncrypted(rText)) {
      rMsg._rawEncryptedText = rText;
      rText = '🔒 Encrypted message';
    }
    const rSnippet = rMsg.deletedForEveryone ? '🚫 Message deleted' : (rText || (rMsg.type === 'image' ? '📷 Photo' : rMsg.type === 'video' ? '🎥 Video' : '🎙️ Voice message'));
    quotedCardHtml = `
      <div class="quoted-message-card" data-reply-id="${rMsg._id || ''}">
        <span class="quoted-sender-name">${escapeHtml(rSenderName)}</span>
        <span class="quoted-snippet-text">${escapeHtml(rSnippet)}</span>
      </div>`;
  }

  wrapper.innerHTML = `
    <span class="reply-swipe-indicator">↩️</span>
    ${quotedCardHtml}
    ${bubbleContent}
    <div class="message-meta">
      <span class="message-time">${UI.formatTime(msg.createdAt)}</span>
      ${statusHtml}
    </div>
  `;

  if (position === 'append') {
    chatMessages.appendChild(wrapper);
    _lastMsgWrapper = wrapper; // Update O(1) cache pointer
  } else if (position === 'fragment' && container) {
    container.appendChild(wrapper);
    // Note: fragment mode is for initial bulk load — pointer updated after appendChild below
  } else {
    // Prepend — insert after loading spinner
    const ref = topLoadingSpinner ? topLoadingSpinner.nextSibling : chatMessages.firstChild;
    chatMessages.insertBefore(wrapper, ref);
  }

  // Track unread incoming messages
  if (!isMe && !msg.readAt) {
    unreadMessageIds.push(msg._id);
  }

  emptyChat.style.display = 'none';
}

function createDateSeparator(label) {
  const sep = document.createElement('div');
  sep.className = 'date-separator';
  sep.dataset.date = label;
  sep.innerHTML = `<span class="date-separator-label">${escapeHtml(label)}</span>`;
  return sep;
}

// ─── Audio Player Controls ────────────────────────────────────────

const PLAY_SVG = `<svg class="icon-play" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>`;
const PAUSE_SVG = `<svg class="icon-pause" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></svg>`;

function toggleAudio(audioId, progressId, durationId, btn) {
  const audio = document.getElementById(audioId);
  if (!audio) return;

  const container = btn.closest('.audio-message');

  if (audio.paused) {
    // Pause any other playing audio
    document.querySelectorAll('audio').forEach(a => {
      if (a !== audio && !a.paused) {
        a.pause();
        const otherBtn = a.parentElement?.querySelector('.audio-play-btn');
        if (otherBtn) otherBtn.innerHTML = PLAY_SVG;
        a.parentElement?.closest('.audio-message')?.classList.remove('is-playing');
      }
    });

    audio.play();
    btn.innerHTML = PAUSE_SVG;
    if (container) container.classList.add('is-playing');

    audio.ontimeupdate = () => {
      const pct = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
      const fill = document.getElementById(progressId);
      const dur = document.getElementById(durationId);
      if (fill) fill.style.width = pct + '%';
      if (dur) dur.textContent = UI.formatDuration(audio.currentTime);
    };

    audio.onended = () => {
      btn.innerHTML = PLAY_SVG;
      if (container) container.classList.remove('is-playing');
      const fill = document.getElementById(progressId);
      const dur = document.getElementById(durationId);
      if (fill) fill.style.width = '0%';
      if (dur) dur.textContent = UI.formatDuration(audio.duration);
    };
  } else {
    audio.pause();
    btn.innerHTML = PLAY_SVG;
    if (container) container.classList.remove('is-playing');
  }
}

function seekAudio(event, audioId, progressId, durationId) {
  const audio = document.getElementById(audioId);
  if (!audio || !audio.duration) return;
  const bar = event.currentTarget;
  const rect = bar.getBoundingClientRect();
  const pct = (event.clientX - rect.left) / rect.width;
  audio.currentTime = pct * audio.duration;
}

function toggleAudioSpeed(btn) {
  const container = btn.closest('.audio-message');
  const audio = container?.querySelector('audio');
  if (!audio) return;

  const currentRate = audio.playbackRate || 1.0;
  let nextRate = 1.0;
  if (currentRate === 1.0) nextRate = 1.5;
  else if (currentRate === 1.5) nextRate = 2.0;
  else nextRate = 1.0;

  audio.playbackRate = nextRate;
  btn.textContent = `${nextRate}x`;
  btn.classList.toggle('active', nextRate > 1.0);
}

// Make these globally accessible (used in inline onclick handlers)
window.toggleAudio = toggleAudio;
window.seekAudio = seekAudio;
window.toggleAudioSpeed = toggleAudioSpeed;

// ─── Sound Effects (WhatsApp Sent Pop & Received Chime) ───────────

let sharedAudioCtx = null;
function getSharedAudioContext() {
  try {
    if (!sharedAudioCtx) {
      const AudioCtxClass = window.AudioContext || window.webkitAudioContext;
      if (AudioCtxClass) {
        sharedAudioCtx = new AudioCtxClass();
      }
    }
    if (sharedAudioCtx && sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume().catch(() => {});
    }
  } catch (e) {}
  return sharedAudioCtx;
}

// Unlock audio on first interaction
['click', 'keydown', 'touchstart', 'mousedown'].forEach(ev => {
  window.addEventListener(ev, () => {
    getSharedAudioContext();
  }, { passive: true });
});

function playMessageSentSound() {
  try {
    const ctx = getSharedAudioContext();
    if (!ctx) return;

    if (ctx.state === 'suspended') {
      ctx.resume().then(() => {
        _playSentTone(ctx);
      }).catch(() => {});
    } else {
      _playSentTone(ctx);
    }
  } catch (e) {
    console.warn('Sent sound error:', e);
  }
}

function _playSentTone(ctx) {
  try {
    const t = ctx.currentTime;

    // 1. Primary warm "Tuk" body (downward pitch drop 460Hz -> 160Hz)
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();

    osc1.type = 'triangle'; // warm, woody 'tuk' acoustic resonance
    osc1.frequency.setValueAtTime(480, t);
    osc1.frequency.exponentialRampToValueAtTime(150, t + 0.055);

    gain1.gain.setValueAtTime(0.42, t);
    gain1.gain.exponentialRampToValueAtTime(0.001, t + 0.065);

    osc1.connect(gain1);
    gain1.connect(ctx.destination);

    osc1.start(t);
    osc1.stop(t + 0.065);

    // 2. Crisp micro-click transient for satisfying pop feel
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();

    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(920, t);
    osc2.frequency.exponentialRampToValueAtTime(320, t + 0.02);

    gain2.gain.setValueAtTime(0.22, t);
    gain2.gain.exponentialRampToValueAtTime(0.001, t + 0.025);

    osc2.connect(gain2);
    gain2.connect(ctx.destination);

    osc2.start(t);
    osc2.stop(t + 0.025);
  } catch (e) {}
}

window.playMessageSentSound = playMessageSentSound;

// ─── Send Message ─────────────────────────────────────────────────

async function sendMessage() {
  const text = messageInput.value.trim();
  if (!text) return;

  window._lastSendTime = Date.now();

  // Clear input immediately for better UX
  messageInput.value = '';
  messageInput.style.height = 'auto';
  updateSendButton();
  stopTyping();
  try { messageInput.focus(); } catch (_) {}

  const replyToId = currentReplyTarget?.id || null;
  const replyTargetObj = currentReplyTarget ? { ...currentReplyTarget } : null;
  cancelReplyPreview();

  // Play satisfying WhatsApp send pop tone
  playMessageSentSound();
  UI.vibrate(15);

  // Generate a client-side ID to prevent duplicate rendering
  const clientMessageId = `client-${Date.now()}-${Math.random()}`;

  // Optimistic UI: render the message immediately
  const optimisticMsg = {
    _id: clientMessageId,
    senderId: { _id: currentUser._id, displayName: currentUser.displayName },
    receiverId: partner ? { _id: partner._id, displayName: partner.displayName } : {},
    type: 'text',
    text,
    replyTo: replyTargetObj ? {
      _id: replyTargetObj.id,
      text: replyTargetObj.textSnippet,
      senderId: { displayName: replyTargetObj.senderName },
    } : null,
    createdAt: new Date().toISOString(),
    deliveredAt: null,
    readAt: null,
  };
  renderMessage(optimisticMsg, 'append');
  scrollToBottom();

  try {
    const wireText = (window.E2EE && window.E2EE.encryptText)
      ? await window.E2EE.encryptText(text)
      : text;
    if (wireText !== text) {
      optimisticMsg._rawEncryptedText = wireText;
    }
    const response = await window.ChatSocket.sendTextMessage(wireText, clientMessageId, replyToId);

    if (response?.messageId) {
      const realId = response.messageId.toString();
      clientToRealIdMap.set(clientMessageId, realId);
      clientToRealIdMap.set(realId, clientMessageId);

      // Replace optimistic message ID with real one
      const wrapper = chatMessages.querySelector(`[data-message-id="${clientMessageId}"]`);
      if (wrapper) {
        wrapper.dataset.messageId = realId;
        const statusEl = wrapper.querySelector('.message-status');
        if (statusEl) statusEl.id = `status-${realId}`;
        renderedMessageIds.delete(clientMessageId);
        renderedMessageIds.add(realId);
      }

      // If pending status arrived while optimistic, apply immediately
      if (pendingStatusUpdates.has(realId)) {
        const pending = pendingStatusUpdates.get(realId);
        pendingStatusUpdates.delete(realId);
        updateMessageStatus(realId, pending.status, pending.time);
      }
    }
  } catch (err) {
    console.error('sendMessage error:', err);
    UI.showToast('Message sending error: ' + (err.message || 'Please retry'), 'error');
    // Remove optimistic message
    const wrapper = chatMessages.querySelector(`[data-message-id="${clientMessageId}"]`);
    if (wrapper) wrapper.remove();
    renderedMessageIds.delete(clientMessageId);
    // Restore input
    messageInput.value = text;
    updateSendButton();
  }
}

// ─── Optimistic Media Sending (Instant WhatsApp UI) ─────────────

function sendOptimisticMedia(mediaInfo) {
  if (!currentUser) return null;
  const clientMessageId = `client-media-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`;
  const replyTargetObj = currentReplyTarget;

  const optimisticMsg = {
    _id: clientMessageId,
    clientMessageId,
    senderId: { _id: currentUser._id, displayName: currentUser.displayName },
    receiverId: partner ? { _id: partner._id, displayName: partner.displayName } : {},
    type: mediaInfo.type,
    mediaUrl: mediaInfo.blobUrl,
    mimeType: mediaInfo.mimeType,
    duration: mediaInfo.duration || null,
    status: 'sending',
    replyTo: replyTargetObj ? {
      _id: replyTargetObj.id,
      text: replyTargetObj.textSnippet,
      senderId: { displayName: replyTargetObj.senderName },
    } : null,
    createdAt: new Date().toISOString(),
    deliveredAt: null,
    readAt: null,
  };

  renderMessage(optimisticMsg, 'append');
  scrollToBottom();
  return clientMessageId;
}

function resolveOptimisticMedia(clientMessageId, realMsg) {
  if (!realMsg || !realMsg._id) return;
  const realId = realMsg._id.toString();
  clientToRealIdMap.set(clientMessageId, realId);
  clientToRealIdMap.set(realId, clientMessageId);

  const wrapper = chatMessages.querySelector(`[data-message-id="${clientMessageId}"]`);
  if (wrapper) {
    wrapper.dataset.messageId = realId;
    const statusEl = wrapper.querySelector('.message-status');
    if (statusEl) {
      statusEl.id = `status-${realId}`;
      statusEl.className = 'message-status sent';
      statusEl.innerHTML = SINGLE_TICK_SVG;
    }
    // Update mediaUrl if real persistent URL is provided
    if (realMsg.mediaUrl) {
      const img = wrapper.querySelector('img');
      if (img && img.src.startsWith('blob:')) {
        img.src = realMsg.mediaUrl;
      }
      const vid = wrapper.querySelector('video');
      if (vid && vid.src.startsWith('blob:')) {
        vid.src = realMsg.mediaUrl;
      }
    }
    renderedMessageIds.delete(clientMessageId);
    renderedMessageIds.add(realId);
  }

  if (pendingStatusUpdates.has(realId)) {
    const pending = pendingStatusUpdates.get(realId);
    pendingStatusUpdates.delete(realId);
    updateMessageStatus(realId, pending.status, pending.time);
  }
}

function failOptimisticMedia(clientMessageId) {
  const wrapper = chatMessages.querySelector(`[data-message-id="${clientMessageId}"]`);
  if (wrapper) wrapper.remove();
  renderedMessageIds.delete(clientMessageId);
}

window.sendOptimisticMedia = sendOptimisticMedia;
window.resolveOptimisticMedia = resolveOptimisticMedia;
window.failOptimisticMedia = failOptimisticMedia;
window.getCurrentReplyTarget = () => currentReplyTarget;

// ─── Notifications (Mobile PWA & Desktop) ─────────────────────────

function isNotificationAllowedForUser() {
  const currentUsername = (currentUser?.username || '').trim().toLowerCase();
  if (currentUsername) {
    return currentUsername === 'usman';
  }
  try {
    const cached = JSON.parse(localStorage.getItem('cached_user') || '{}');
    if (cached && cached.username) {
      return cached.username.trim().toLowerCase() === 'usman';
    }
  } catch (_) {}
  return false;
}

function playNotificationChime() {
  try {
    const ctx = getSharedAudioContext();
    if (!ctx) return;

    const t = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(587.33, t); // D5 note
    osc.frequency.exponentialRampToValueAtTime(880, t + 0.12); // A5 note

    gain.gain.setValueAtTime(0.001, t);
    gain.gain.exponentialRampToValueAtTime(0.35, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(t);
    osc.stop(t + 0.32);
  } catch (e) {}
}

async function showNotificationIfHidden(msg) {
  if (!msg) return;
  // Strictly only show notifications or sound for Usman; Rehnuma's device remains completely quiet
  if (!isNotificationAllowedForUser()) return;

  const senderName = (msg.senderId && (msg.senderId.displayName || msg.senderId.username)) || 'Partner';
  let bodyText = 'Sent you a message ❤️';
  if (msg.type === 'text' && msg.text) {
    bodyText = msg.text.length > 70 ? msg.text.substring(0, 67) + '...' : msg.text;
  } else if (msg.type === 'image') {
    bodyText = '📷 Photo';
  } else if (msg.type === 'video') {
    bodyText = '🎥 Video';
  } else if (msg.type === 'audio') {
    bodyText = '🎙️ Voice message';
  } else if (msg.type === 'call') {
    const isMissed = msg.callInfo?.status === 'missed' || msg.callInfo?.status === 'declined' || msg.text?.includes('Missed');
    bodyText = isMissed ? '📞 Missed call' : '📞 Call';
  }

  const title = `${senderName} ❤️`;
  const options = {
    body: bodyText,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: 'chat-msg-' + (msg._id || Date.now()),
    renotify: true,
    vibrate: [200, 100, 200],
    data: { url: '/' },
  };

  playNotificationChime();

  // Update App Badge counter on mobile home screen
  if ('setAppBadge' in navigator) {
    unreadCount = (unreadCount || 0) + 1;
    navigator.setAppBadge(unreadCount).catch(() => {});
  }

  // 1. Mobile Android / Service Worker Notification (Primary for mobile)
  if ('serviceWorker' in navigator && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && reg.showNotification) {
        reg.showNotification(title, options);
        return;
      }
    } catch (e) {
      console.warn('SW notification fallback:', e);
    }
  }

  // 2. Desktop Notification fallback
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const n = new Notification(title, options);
      n.onclick = () => {
        window.focus();
        n.close();
      };
      setTimeout(() => n.close(), 5000);
    } catch (e) {
      console.warn('Desktop notification constructor error:', e);
    }
  }
}

function getPushBridge() {
  try {
    if (window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.PushBridge) {
      return window.Capacitor.Plugins.PushBridge;
    }
  } catch (_) {}
  return null;
}

async function handleNativeLaunchCheck(pushBridge) {
  if (!pushBridge) return;
  try {
    const state = await pushBridge.consumeLaunchState();
    if (state && (state.openFromNotification || state.pendingCallAction)) {
      if (state.pendingCallAction === 'answer') {
        window.__pendingNativeCallAction = {
          action: 'answer',
          callerId: state.callerId || '',
          callKey: state.callKey || '',
          ts: Date.now(),
        };
      }
      window.dispatchEvent(new CustomEvent('native-notification-launch', { detail: state }));
      if (window.CallManager && window.CallManager.handleNativeLaunchAction) {
        window.CallManager.handleNativeLaunchAction(state);
      }
    }
  } catch (_) {}
}

async function syncNativePushBridge() {
  const pushBridge = getPushBridge();
  if (!pushBridge) return;

  window.__onNativeNotificationLaunch = () => handleNativeLaunchCheck(pushBridge);

  try {
    const res = await pushBridge.syncSession({
      token: localStorage.getItem('chatToken') || '',
      serverUrl: window.location.origin,
      selfName: (currentUser && (currentUser.displayName || currentUser.username)) || '',
      sharedKeyBase64: (window.E2EE && window.E2EE.exportSharedKeyBase64) ? window.E2EE.exportSharedKeyBase64() : '',
    });

    if (res && res.fcmToken) {
      localStorage.setItem('native_fcm_token', res.fcmToken);
      fetch('/api/auth/fcm-token', {
        method: 'POST',
        credentials: 'include',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ token: res.fcmToken }),
      }).catch(() => {});
    }

    pushBridge.clearMessageNotifications().catch(() => {});
    await handleNativeLaunchCheck(pushBridge);
  } catch (e) {
    console.warn('Native PushBridge sync skipped:', e);
  }
}

function setupNotificationPermission() {
  // Only setup or request notification permissions if logged in as Usman
  if (!isNotificationAllowedForUser()) return;

  // 1. Register Service Worker for mobile notification support
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  if (!('Notification' in window)) return;

  // If already decided (granted or denied), never ask again
  if (Notification.permission !== 'default') return;

  // If already prompted once in previous session, DO NOT nag daily (Strict user requirement)
  if (localStorage.getItem('notif_prompt_shown') === 'true') return;

  // Ask once politely after user interacts and chat is ready
  setTimeout(() => {
    if (!isNotificationAllowedForUser()) return;
    if (Notification.permission === 'default' && localStorage.getItem('notif_prompt_shown') !== 'true') {
      localStorage.setItem('notif_prompt_shown', 'true');
      Notification.requestPermission().then((perm) => {
        if (perm === 'granted') {
          UI.showToast('Notifications enabled ❤️', 'success');
        }
      }).catch(() => {});
    }
  }, 4000);
}

// ─── Receive Message ──────────────────────────────────────────────

async function onReceiveMessage(msg) {
  if (!msg || !msg._id) return;
  if (window.E2EE && window.E2EE.decryptMessageObject) {
    await window.E2EE.decryptMessageObject(msg);
  }
  const realId = msg._id.toString();

  // Dedup: if we already rendered this (optimistic or past), update its status and skip duplicate render
  if (renderedMessageIds.has(realId)) {
    if (msg.readAt) updateMessageStatus(realId, 'read', msg.readAt);
    else if (msg.deliveredAt) updateMessageStatus(realId, 'delivered', msg.deliveredAt);
    return;
  }

  // Check if it was an optimistic message from us
  if (msg.clientMessageId) {
    const optimisticEl = chatMessages.querySelector(`[data-message-id="${msg.clientMessageId}"]`);
    if (optimisticEl) {
      clientToRealIdMap.set(msg.clientMessageId, realId);
      clientToRealIdMap.set(realId, msg.clientMessageId);
      optimisticEl.dataset.messageId = realId;
      const statusEl = optimisticEl.querySelector('.message-status');
      if (statusEl) statusEl.id = `status-${realId}`;
      renderedMessageIds.delete(msg.clientMessageId);
      renderedMessageIds.add(realId);

      const nextStatus = msg.readAt ? 'read' : msg.deliveredAt ? 'delivered' : 'sent';
      updateMessageStatus(realId, nextStatus, msg.readAt || msg.deliveredAt);
      return;
    }
  }

  const isMe = (msg.senderId?._id || msg.senderId)?.toString() === currentUser?._id?.toString();

  // Discover partner if needed
  if (!isMe && !partner) {
    updatePartnerInfo(msg.senderId);
  }

  renderMessage(msg, 'append');
  scrollToBottom();

  // If receiver, mark as read and ensure partner is online
  if (!isMe) {
    isPartnerOnline = true;
    if (statusDot) {
      statusDot.classList.add('online');
      statusDot.classList.remove('typing');
    }
    if (statusText && !isPartnerTyping) {
      statusText.textContent = 'Online';
      statusText.classList.add('online');
      statusText.classList.remove('typing');
    }
    unreadMessageIds.push(realId);
    sendReadReceipts();

    // Browser / Mobile Notification (when tab is not focused or phone in background)
    if (document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus())) {
      showNotificationIfHidden(msg);
    }
  }
}

// ─── Read Receipts ────────────────────────────────────────────────

function sendReadReceipts() {
  if (unreadMessageIds.length === 0) return;
  const toRead = [...new Set(unreadMessageIds)];
  unreadMessageIds = [];
  if (window.ChatSocket && window.ChatSocket.emitMessagesRead) {
    window.ChatSocket.emitMessagesRead(toRead);
  }
}

function setupScrollObserver() {
  // 1. Smooth Scroll & Wheel & Touch Listener with generous 500px threshold
  let scrollThrottle = null;
  const triggerAutoLoad = () => {
    if (chatMessages.scrollTop < 500 && hasMoreMessages && !isLoadingMessages && oldestMessageId) {
      loadMessages(oldestMessageId);
    }
  };

  chatMessages.addEventListener('scroll', () => {
    if (!scrollThrottle) {
      scrollThrottle = setTimeout(() => {
        scrollThrottle = null;
        triggerAutoLoad();
      }, 50);
    }
  }, { passive: true });

  chatMessages.addEventListener('wheel', (e) => {
    if (e.deltaY < 0) {
      triggerAutoLoad();
    }
  }, { passive: true });

  // 2. IntersectionObserver for zero-lag background fetching when scrolling near top
  if ('IntersectionObserver' in window && topLoadingSpinner) {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting && hasMoreMessages && !isLoadingMessages && oldestMessageId) {
          loadMessages(oldestMessageId);
        }
      }
    }, {
      root: chatMessages,
      rootMargin: '400px 0px 0px 0px',
      threshold: 0.01,
    });
    observer.observe(topLoadingSpinner);
  }

  // 3. Send read receipts when user is viewing the chat or returns to it
  ['visibilitychange', 'focus', 'click', 'touchstart'].forEach(evt => {
    window.addEventListener(evt, () => {
      if (!document.hidden && unreadMessageIds.length > 0) {
        sendReadReceipts();
      }
    });
  });
}

const SINGLE_TICK_SVG = `<svg class="status-ticks-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"></path></svg>`;
const DOUBLE_TICK_SVG = `<svg class="status-ticks-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6L7 17l-5-5"></path><path d="M22 10l-7.5 7.5"></path></svg>`;

// ─── Update Message Status ────────────────────────────────────────

function updateMessageStatus(messageId, status, time) {
  if (!messageId) return;
  const idStr = messageId.toString();

  // Find status element by real ID or client temporary ID
  let statusEl = document.getElementById(`status-${idStr}`);
  let wrapper = null;

  if (!statusEl) {
    wrapper = chatMessages.querySelector(`[data-message-id="${idStr}"]`);
    if (!wrapper && clientToRealIdMap.has(idStr)) {
      const mappedId = clientToRealIdMap.get(idStr);
      wrapper = chatMessages.querySelector(`[data-message-id="${mappedId}"]`);
      statusEl = document.getElementById(`status-${mappedId}`);
    }
    if (wrapper && !statusEl) {
      statusEl = wrapper.querySelector('.message-status');
      if (statusEl) statusEl.id = `status-${idStr}`;
    }
  }

  // If DOM element is not mounted yet, store for instant application when mounted
  if (!statusEl) {
    pendingStatusUpdates.set(idStr, { status, time });
    return;
  }

  if (status === 'read') {
    statusEl.className = 'message-status read';
    statusEl.innerHTML = DOUBLE_TICK_SVG;
  } else if (status === 'delivered') {
    // Only upgrade to delivered if not already marked read
    if (!statusEl.classList.contains('read')) {
      statusEl.className = 'message-status delivered';
      statusEl.innerHTML = DOUBLE_TICK_SVG;
    }
  } else if (status === 'sent') {
    // Only upgrade to sent if not already delivered or read
    if (!statusEl.classList.contains('read') && !statusEl.classList.contains('delivered')) {
      statusEl.className = 'message-status sent';
      statusEl.innerHTML = SINGLE_TICK_SVG;
    }
  }
}

// ─── Online/Offline Status ────────────────────────────────────────

let isPartnerOnline = false;
let isPartnerTyping = false;
let partnerLastSeenDate = null;

function setPartnerOnline(online, lastSeen = null) {
  isPartnerOnline = Boolean(online);
  if (lastSeen) {
    partnerLastSeenDate = new Date(lastSeen);
  }

  // If partner is currently typing, keep the typing... indicator visible
  if (isPartnerTyping) {
    return;
  }

  if (isPartnerOnline) {
    if (statusDot) {
      statusDot.classList.add('online');
      statusDot.classList.remove('typing');
    }
    if (statusText) {
      statusText.textContent = 'Online';
      statusText.classList.add('online');
      statusText.classList.remove('typing');
    }
  } else {
    if (statusDot) {
      statusDot.classList.remove('online');
      statusDot.classList.remove('typing');
    }
    if (statusText) {
      statusText.textContent = UI.formatLastSeen(partnerLastSeenDate);
      statusText.classList.remove('online');
      statusText.classList.remove('typing');
    }
  }
}

// Keep the status synced and "Last seen Xm ago" updated dynamically every 15s
setInterval(() => {
  if (window.ChatSocket && window.ChatSocket.requestPartnerStatus) {
    window.ChatSocket.requestPartnerStatus();
  }
  if (!isPartnerTyping && !isPartnerOnline && partnerLastSeenDate && statusText) {
    statusText.textContent = UI.formatLastSeen(partnerLastSeenDate);
  }
}, 15000);

// ─── Typing Indicator (WhatsApp Style Header & Bubble) ─────────────

function showTyping(displayName, fromUserId = null) {
  const currentUid = currentUser?._id?.toString();
  if (fromUserId && currentUid && fromUserId.toString() === currentUid) {
    return; // Never show typing for ourselves!
  }
  isPartnerOnline = true; // Actively typing means partner is 100% online!
  isPartnerTyping = true;
  if (statusText) {
    statusText.textContent = 'typing...';
    statusText.classList.add('typing');
    statusText.classList.add('online');
  }
  if (statusDot) {
    statusDot.classList.add('online');
    statusDot.classList.add('typing');
  }
  if (typingText) {
    typingText.textContent = `${displayName || (partner ? partner.displayName : 'Partner')} is typing...`;
  }
  if (typingIndicator) {
    typingIndicator.classList.add('visible');
  }
  scrollToBottom();
}

function hideTyping(fromUserId = null) {
  const currentUid = currentUser?._id?.toString();
  if (fromUserId && currentUid && fromUserId.toString() === currentUid) {
    return;
  }
  isPartnerTyping = false;
  if (statusText) {
    statusText.classList.remove('typing');
    if (isPartnerOnline) {
      statusText.textContent = 'Online';
      statusText.classList.add('online');
    } else {
      statusText.textContent = UI.formatLastSeen(partnerLastSeenDate);
      statusText.classList.remove('online');
    }
  }
  if (statusDot) {
    statusDot.classList.remove('typing');
    if (isPartnerOnline) {
      statusDot.classList.add('online');
    } else {
      statusDot.classList.remove('online');
    }
  }
  if (typingIndicator) {
    typingIndicator.classList.remove('visible');
  }
}

// ─── Input Events ─────────────────────────────────────────────────

// RAF-batched autoResize token — prevents layout thrash from back-to-back input events
let _resizeRafPending = false;

function setupInputEvents() {
  // Ultra-smooth, lag-free input handler — RAF-batched to avoid layout thrashing
  messageInput.addEventListener('input', () => {
    updateSendButton(); // state-guarded: only touches DOM when state flips
    handleTyping();     // socket emit, not a DOM op
    if (!_resizeRafPending) {
      _resizeRafPending = true;
      requestAnimationFrame(() => {
        UI.autoResize(messageInput);
        _resizeRafPending = false;
      });
    }
  });

  // Send on Enter (Shift+Enter = new line)
  messageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (messageInput.value.trim()) sendMessage();
    }
  });

  // Send button click & touch handlers with debounced ghost-click protection
  let lastSendBtnEventTime = 0;
  function handleSendAction(e) {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    const now = Date.now();
    if (now - lastSendBtnEventTime < 400) return;
    lastSendBtnEventTime = now;
    sendMessage();
  }

  sendBtn.addEventListener('click', handleSendAction);
  sendBtn.addEventListener('touchend', handleSendAction);

  // Instant, lag-free focus handler (0ms keyboard response)
  messageInput.addEventListener('focus', () => {
    updateSendButton();
    handleTyping();
    requestAnimationFrame(() => {
      scrollToBottom(false);
    });
  });

  // Instant blur handler
  messageInput.addEventListener('blur', () => {
    stopTyping();
    updateSendButton();
  });

  // Initialize send button state
  updateSendButton(true);

  logoutBtn.addEventListener('click', logout);
}

// ─── Settings & Profile Handlers ─────────────────────────────────

const settingsBtn = document.getElementById('settingsBtn');
const settingsDropdown = document.getElementById('settingsDropdown');
const profileMenuBtn = document.getElementById('profileMenuBtn');
const profileModal = document.getElementById('profileModal');
const profileModalClose = document.getElementById('profileModalClose');
const profileCancelBtn = document.getElementById('profileCancelBtn');
const profileForm = document.getElementById('profileForm');
const profileAvatarDisplay = document.getElementById('profileAvatarDisplay');
const avatarUploadBtn = document.getElementById('avatarUploadBtn');
const avatarFileInput = document.getElementById('avatarFileInput');
const profileDisplayNameInput = document.getElementById('profileDisplayNameInput');
const profileUsernameInput = document.getElementById('profileUsernameInput');
const saveProfileBtn = document.getElementById('saveProfileBtn');
const saveProfileBtnText = document.getElementById('saveProfileBtnText');

let selectedAvatarFile = null;
let isSettingsSetupDone = false;

function setupSettingsAndProfile() {
  if (isSettingsSetupDone) return;
  const sBtn = document.getElementById('settingsBtn');
  const sDropdown = document.getElementById('settingsDropdown');
  if (!sBtn || !sDropdown) return;
  isSettingsSetupDone = true;

  // Initialize Theme Customizer & Delete Modal
  setupThemeCustomizer();
  setupDeleteModalListeners();

  // Toggle settings dropdown — suppress reaction bar ONLY while 3-dot menu is open
  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isVisible = settingsDropdown.style.display === 'block';
    const nextState = !isVisible;
    settingsDropdown.style.display = nextState ? 'block' : 'none';
    settingsBtn.classList.toggle('active', nextState);
    document.body.classList.toggle('menu-open', nextState);
  });

  // Close dropdown on outside click
  document.addEventListener('click', (e) => {
    if (settingsDropdown && !settingsDropdown.contains(e.target) && !settingsBtn.contains(e.target)) {
      settingsDropdown.style.display = 'none';
      settingsBtn.classList.remove('active');
      document.body.classList.remove('menu-open');
    }
  });

  // Event delegation for chat messages (photos & delete)
  chatMessages.addEventListener('click', (e) => {

    // 2. Photo click for full-screen viewer
    const imgMsg = e.target.closest('.image-message');
    if (imgMsg) {
      const img = imgMsg.querySelector('img');
      if (img && img.src) {
        UI.openImageModal(img.src, 'chat-photo.jpg');
      }
      return;
    }

    // 3. Delete trash button click
    const deleteBtn = e.target.closest('.msg-delete-btn');
    if (deleteBtn) {
      e.stopPropagation();
      const wrapper = deleteBtn.closest('.message-wrapper');
      const messageId = wrapper?.dataset.messageId;
      const isMe = wrapper?.dataset.sender === 'me';
      if (messageId) {
        openDeleteModal(messageId, isMe);
      }
    }
  });

  // Open profile modal
  profileMenuBtn?.addEventListener('click', () => {
    settingsDropdown.style.display = 'none';
    settingsBtn.classList.remove('active');
    openProfileModal();
  });

  // Setup Partner Profile Visit
  setupPartnerProfile();

  // Logout button
  const logoutBtn = document.getElementById('logoutBtn');
  logoutBtn?.addEventListener('click', (e) => {
    e.preventDefault();
    settingsDropdown.style.display = 'none';
    settingsBtn.classList.remove('active');
    logout();
  });

  // Close profile modal
  profileModalClose?.addEventListener('click', closeProfileModal);
  profileCancelBtn?.addEventListener('click', closeProfileModal);
  profileModal?.addEventListener('click', (e) => {
    if (e.target === profileModal) closeProfileModal();
  });

  // Avatar upload badge trigger
  avatarUploadBtn?.addEventListener('click', () => {
    avatarFileInput.click();
  });

  // Avatar file selection preview
  avatarFileInput?.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;

    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      UI.showToast('Please select a valid image (JPG, PNG, or WEBP).', 'error');
      return;
    }

    selectedAvatarFile = file;
    const reader = new FileReader();
    reader.onload = (evt) => {
      profileAvatarDisplay.innerHTML = `<img src="${evt.target.result}" alt="Profile avatar" />`;
    };
    reader.readAsDataURL(file);
  });

function compressAvatarFile(file) {
  return new Promise((resolve) => {
    if (!file || !file.type.startsWith('image/')) return resolve(file);
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const maxDim = 500;
        let width = img.width;
        let height = img.height;
        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob((blob) => {
          resolve(blob ? new File([blob], 'avatar.jpg', { type: 'image/jpeg' }) : file);
        }, 'image/jpeg', 0.88);
      };
      img.onerror = () => resolve(file);
      img.src = e.target.result;
    };
    reader.onerror = () => resolve(file);
    reader.readAsDataURL(file);
  });
}

  // Save profile submission
  profileForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const newName = profileDisplayNameInput.value.trim();
    if (!newName) {
      UI.showToast('Please enter a display name.', 'error');
      return;
    }

    saveProfileBtn.disabled = true;
    saveProfileBtnText.textContent = 'Saving...';

    try {
      const formData = new FormData();
      formData.append('displayName', newName);
      if (selectedAvatarFile) {
        const compressed = await compressAvatarFile(selectedAvatarFile);
        formData.append('avatar', compressed);
      }

      const res = await fetch('/api/auth/profile', {
        method: 'PUT',
        credentials: 'include',
        headers: getAuthHeaders(),
        body: formData,
      });

      const data = await res.json();
      if (res.ok && data.user) {
        currentUser = data.user;
        localStorage.setItem('cached_user', JSON.stringify(data.user));
        updateMyProfileUI();
        UI.showToast('Profile updated successfully!', 'success');

        // Broadcast profile update via socket to partner
        window.ChatSocket.emitProfileUpdate();

        closeProfileModal();
      } else {
        UI.showToast(data.error || 'Failed to update profile.', 'error');
      }
    } catch (err) {
      console.error('Profile update error:', err);
      UI.showToast('Failed to update profile. Please try again.', 'error');
    } finally {
      saveProfileBtn.disabled = false;
      saveProfileBtnText.textContent = 'Save Changes';
    }
  });
}

function openProfileModal() {
  if (!currentUser) {
    const cached = localStorage.getItem('cached_user');
    if (cached) {
      try { currentUser = JSON.parse(cached); } catch(e) {}
    }
  }
  if (!currentUser) return;
  selectedAvatarFile = null;
  profileDisplayNameInput.value = currentUser.displayName || '';
  profileUsernameInput.value = `@${currentUser.username || ''}`;

  if (currentUser.profileImage) {
    profileAvatarDisplay.innerHTML = `<img src="${currentUser.profileImage}" alt="${escapeHtml(currentUser.displayName)}" onerror="this.onerror=null; this.parentElement.textContent='${escapeHtml((currentUser.displayName || 'U').charAt(0).toUpperCase())}';" />`;
  } else {
    profileAvatarDisplay.textContent = (currentUser.displayName || 'U').charAt(0).toUpperCase();
  }

  profileModal.style.display = 'flex';
}

function closeProfileModal() {
  profileModal.style.display = 'none';
  selectedAvatarFile = null;
}

// ─── PWA Install & Native App Experience ─────────────────────────────

let deferredInstallPrompt = null;
let isPWASetupDone = false;

function setupPWAInstall() {
  if (isPWASetupDone) return;
  isPWASetupDone = true;

  // Always register Service Worker for PWA criteria & offline assets
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      console.warn('SW registration:', err);
    });
  }

  const pwaInstallMenuBtn = document.getElementById('pwaInstallMenuBtn');
  const pwaInstallMenuText = document.getElementById('pwaInstallMenuText');
  const pwaInstallBanner = document.getElementById('pwaInstallBanner');
  const pwaBannerInstallBtn = document.getElementById('pwaBannerInstallBtn');
  const pwaBannerDismissBtn = document.getElementById('pwaBannerDismissBtn');

  // Check if running in standalone mode (already installed as PWA)
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

  if (isStandalone) {
    if (pwaInstallMenuText) pwaInstallMenuText.textContent = 'App Installed ✓';
    if (pwaInstallBanner) pwaInstallBanner.style.display = 'none';
  }

  // Capture Chrome / Android beforeinstallprompt
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;

    // Show floating banner if user hasn't explicitly dismissed it
    const dismissed = localStorage.getItem('pwa_banner_dismissed') === 'true';
    if (!isStandalone && !dismissed && pwaInstallBanner) {
      setTimeout(() => {
        if (!isStandalone && localStorage.getItem('pwa_banner_dismissed') !== 'true') {
          pwaInstallBanner.style.display = 'flex';
        }
      }, 2500); // polite delay after page load
    }
  });

  // When app is installed successfully
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    if (pwaInstallBanner) pwaInstallBanner.style.display = 'none';
    if (pwaInstallMenuText) pwaInstallMenuText.textContent = 'App Installed ✓';
    UI.showToast('Chat App Installed Successfully! ❤️', 'success');
  });

  // Floating banner Install button
  pwaBannerInstallBtn?.addEventListener('click', async () => {
    UI.vibrate(15);
    if (pwaInstallBanner) pwaInstallBanner.style.display = 'none';
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice && choice.outcome === 'accepted') {
        deferredInstallPrompt = null;
      }
    }
  });

  // Floating banner Dismiss button
  pwaBannerDismissBtn?.addEventListener('click', () => {
    UI.vibrate(10);
    if (pwaInstallBanner) pwaInstallBanner.style.display = 'none';
    localStorage.setItem('pwa_banner_dismissed', 'true');
  });

  // Settings dropdown menu "Install App" button
  pwaInstallMenuBtn?.addEventListener('click', async () => {
    settingsDropdown.style.display = 'none';
    settingsBtn.classList.remove('active');
    document.body.classList.remove('menu-open');
    UI.vibrate(15);

    if (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true) {
      UI.showToast('You are already using the installed App! ❤️', 'info');
      return;
    }

    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice && choice.outcome === 'accepted') {
        deferredInstallPrompt = null;
      }
    } else {
      // If prompt is not available (e.g. iOS Safari or prompt already handled)
      const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
      if (isIOS) {
        UI.showToast('iOS pe install karne ke liye: Share (⎋) dabayein aur "Add to Home Screen" chunein 📲', 'info', 5000);
      } else {
        UI.showToast('Chrome menu (⋮) dabayein aur "Install App" ya "Add to Home screen" chunein 📲', 'info', 4000);
      }
    }
  });
}

// ─── Biometric Fingerprint Lock (Installed App Only) ─────────────────

let isAppLockSetupDone = false;

function isRunningAsInstalledApp() {
  return window.matchMedia('(display-mode: standalone)').matches ||
         window.navigator.standalone === true ||
         document.referrer.includes('android-app://');
}

function setupAppLock() {
  if (isAppLockSetupDone) return;
  isAppLockSetupDone = true;

  const appLockMenuBtn = document.getElementById('appLockMenuBtn');
  const appLockModal = document.getElementById('appLockModal');
  const appLockModalClose = document.getElementById('appLockModalClose');
  const appLockToggle = document.getElementById('appLockToggle');
  const appLockConfigSection = document.getElementById('appLockConfigSection');
  const appLockDelaySelect = document.getElementById('appLockDelaySelect');
  const testFingerprintBtn = document.getElementById('testFingerprintBtn');

  // Gate elements
  const appLockGate = document.getElementById('appLockGate');
  const bioSensorBtn = document.getElementById('bioSensorBtn');
  const triggerBioScanBtn = document.getElementById('triggerBioScanBtn');
  const bioStatusMsg = document.getElementById('bioStatusMsg');
  const lockBypassBtn = document.getElementById('lockBypassBtn');

  let isAppLocked = false;
  let lastHiddenTimestamp = 0;

  function isBioLockEnabled() {
    return localStorage.getItem('chat_bio_lock_enabled') === 'true';
  }

  function setBioStatus(text) {
    if (bioStatusMsg) bioStatusMsg.textContent = text;
  }

  function lockGate() {
    // STRICT RULE: Only lock when opened as installed App, NEVER on Chrome website!
    if (!isRunningAsInstalledApp()) return;
    if (!isBioLockEnabled()) return;

    isAppLocked = true;
    setBioStatus('Touch sensor or tap below');
    if (appLockGate) {
      appLockGate.style.display = 'flex';
    }

    // Auto-prompt biometric sensor after short render delay
    setTimeout(() => {
      if (isAppLocked) triggerBiometricAuth(false);
    }, 350);
  }

  function unlockGate() {
    isAppLocked = false;
    if (appLockGate) {
      appLockGate.style.display = 'none';
    }
    UI.vibrate([15, 30, 20]);
  }

  // Check lock on initial launch
  if (isRunningAsInstalledApp() && isBioLockEnabled()) {
    lockGate();
  }

  // Native Biometric Authentication using WebAuthn / Platform Authenticator
  async function triggerBiometricAuth(showToasts = true) {
    setBioStatus('Scanning fingerprint...');
    UI.vibrate(15);

    if (!window.PublicKeyCredential) {
      if (showToasts) UI.showToast('Phone does not support WebAuthn. Unlocking...', 'info');
      unlockGate();
      return;
    }

    try {
      const challenge = new Uint8Array(32);
      window.crypto.getRandomValues(challenge);
      let credId = localStorage.getItem('chat_bio_cred_id');

      if (!credId) {
        // Register device biometric credential on first scan
        const userId = new Uint8Array(16);
        window.crypto.getRandomValues(userId);

        const credential = await navigator.credentials.create({
          publicKey: {
            challenge,
            rp: { name: 'Chat ❤️' },
            user: {
              id: userId,
              name: currentUser?.username || 'user',
              displayName: currentUser?.displayName || 'Chat User'
            },
            pubKeyCredParams: [
              { type: 'public-key', alg: -7 },
              { type: 'public-key', alg: -257 }
            ],
            authenticatorSelection: {
              authenticatorAttachment: 'platform',
              userVerification: 'required'
            },
            timeout: 60000
          }
        });

        if (credential) {
          const rawIdStr = btoa(String.fromCharCode(...new Uint8Array(credential.rawId)));
          localStorage.setItem('chat_bio_cred_id', rawIdStr);
          setBioStatus('Fingerprint verified! ✓');
          if (showToasts) UI.showToast('Fingerprint Registered & Verified! 👆', 'success');
          unlockGate();
          return;
        }
      } else {
        // Verify registered fingerprint
        const rawIdBytes = Uint8Array.from(atob(credId), c => c.charCodeAt(0));
        const assertion = await navigator.credentials.get({
          publicKey: {
            challenge,
            allowCredentials: [{
              id: rawIdBytes,
              type: 'public-key',
              transports: ['internal']
            }],
            userVerification: 'required',
            timeout: 60000
          }
        });

        if (assertion) {
          setBioStatus('Fingerprint verified! ✓');
          if (showToasts) UI.showToast('Unlocked with Fingerprint! 👆', 'success');
          unlockGate();
          return;
        }
      }
    } catch (err) {
      console.warn('Biometric auth error/cancel:', err);
      if (err.name === 'NotAllowedError') {
        setBioStatus('Cancelled. Tap sensor icon to try again.');
      } else {
        setBioStatus('Tap sensor or button to unlock.');
      }
    }
  }

  // Sensor tap handlers
  bioSensorBtn?.addEventListener('click', () => triggerBiometricAuth(true));
  triggerBioScanBtn?.addEventListener('click', () => triggerBiometricAuth(true));

  // Bypass / Fallback unlock button
  lockBypassBtn?.addEventListener('click', () => {
    unlockGate();
  });

  // Re-lock when app goes to background / minimize (Installed app only)
  document.addEventListener('visibilitychange', () => {
    if (!isRunningAsInstalledApp()) return;
    if (!isBioLockEnabled()) return;

    if (document.visibilityState === 'hidden') {
      lastHiddenTimestamp = Date.now();
    } else if (document.visibilityState === 'visible') {
      const delay = parseInt(localStorage.getItem('chat_bio_lock_delay') || '0', 10);
      const elapsed = Date.now() - lastHiddenTimestamp;
      if (lastHiddenTimestamp > 0 && elapsed >= delay) {
        lockGate();
      }
    }
  });

  // ─── Settings Modal ───────────────────────────────────────────────

  function refreshSettingsModalState() {
    const enabled = isBioLockEnabled();
    if (appLockToggle) appLockToggle.checked = enabled;
    if (appLockConfigSection) appLockConfigSection.style.display = enabled ? 'block' : 'none';
    if (appLockDelaySelect) {
      appLockDelaySelect.value = localStorage.getItem('chat_bio_lock_delay') || '0';
    }
  }

  appLockMenuBtn?.addEventListener('click', () => {
    settingsDropdown.style.display = 'none';
    settingsBtn.classList.remove('active');
    document.body.classList.remove('menu-open');
    refreshSettingsModalState();
    if (appLockModal) appLockModal.style.display = 'flex';
  });

  function closeAppLockModal() {
    if (appLockModal) appLockModal.style.display = 'none';
  }
  appLockModalClose?.addEventListener('click', closeAppLockModal);
  appLockModal?.addEventListener('click', (e) => {
    if (e.target === appLockModal) closeAppLockModal();
  });

  appLockDelaySelect?.addEventListener('change', (e) => {
    localStorage.setItem('chat_bio_lock_delay', e.target.value);
    UI.showToast('Auto-lock delay saved 🔒', 'success');
  });

  appLockToggle?.addEventListener('change', (e) => {
    UI.vibrate(15);
    const checked = e.target.checked;
    localStorage.setItem('chat_bio_lock_enabled', checked ? 'true' : 'false');
    refreshSettingsModalState();
    if (checked) {
      UI.showToast('Fingerprint Lock enabled for Installed App 👆', 'success');
      triggerBiometricAuth(true);
    } else {
      UI.showToast('Fingerprint Lock disabled', 'info');
    }
  });

  testFingerprintBtn?.addEventListener('click', () => {
    triggerBiometricAuth(true);
  });
}

// ─── Partner Profile Visit System (WhatsApp Style) ───────────────────

let isPartnerProfileSetupDone = false;

function setupPartnerProfile() {
  if (isPartnerProfileSetupDone) return;
  isPartnerProfileSetupDone = true;

  const headerProfileTrigger = document.getElementById('headerProfileTrigger');
  const partnerProfileModal = document.getElementById('partnerProfileModal');
  const partnerProfileBackBtn = document.getElementById('partnerProfileBackBtn');
  const partnerProfileCloseBtn = document.getElementById('partnerProfileCloseBtn');
  const partnerAvatarHeroTrigger = document.getElementById('partnerAvatarHeroTrigger');
  const copyPartnerUsernameBtn = document.getElementById('copyPartnerUsernameBtn');
  const partnerActionChatBtn = document.getElementById('partnerActionChatBtn');
  const partnerActionSearchBtn = document.getElementById('partnerActionSearchBtn');
  const partnerActionThemeBtn = document.getElementById('partnerActionThemeBtn');

  // Trigger from chat header
  headerProfileTrigger?.addEventListener('click', (e) => {
    e.stopPropagation();
    openPartnerProfile();
  });
  headerProfileTrigger?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openPartnerProfile();
    }
  });

  // Close buttons
  partnerProfileBackBtn?.addEventListener('click', closePartnerProfile);
  partnerProfileCloseBtn?.addEventListener('click', closePartnerProfile);
  partnerProfileModal?.addEventListener('click', (e) => {
    if (e.target === partnerProfileModal) closePartnerProfile();
  });

  // Tap Avatar for Fullscreen Photo Mode!
  partnerAvatarHeroTrigger?.addEventListener('click', () => {
    if (partner && partner.profileImage) {
      UI.openImageModal(partner.profileImage, `${partner.displayName || 'partner'}-photo.jpg`);
    } else {
      UI.showToast(`${partner?.displayName || 'Partner'} has not set a custom photo yet ❤️`, 'info');
    }
  });

  // Copy username
  copyPartnerUsernameBtn?.addEventListener('click', () => {
    if (!partner || !partner.username) return;
    navigator.clipboard.writeText(`@${partner.username}`).then(() => {
      const copyText = document.getElementById('copyUsernameText');
      if (copyText) copyText.textContent = 'Copied! ✓';
      UI.showToast(`@${partner.username} copied to clipboard 📋`, 'success');
      setTimeout(() => {
        if (copyText) copyText.textContent = 'Copy';
      }, 2000);
    }).catch(() => {
      UI.showToast(`@${partner.username}`, 'info');
    });
  });

  // Quick action: Message (Close & Focus input)
  partnerActionChatBtn?.addEventListener('click', () => {
    closePartnerProfile();
    if (messageInput) {
      setTimeout(() => {
        messageInput.focus();
      }, 100);
    }
  });

  // Quick action: Search Chat
  partnerActionSearchBtn?.addEventListener('click', () => {
    closePartnerProfile();
    setTimeout(() => {
      openChatSearch();
    }, 100);
  });

  // Quick action: Theme & Wallpaper
  partnerActionThemeBtn?.addEventListener('click', () => {
    closePartnerProfile();
    setTimeout(() => {
      openThemeModal();
    }, 100);
  });
}

function openPartnerProfile() {
  const modal = document.getElementById('partnerProfileModal');
  if (!modal) return;

  const heroAvatar = document.getElementById('partnerProfileHeroAvatar');
  const heroName = document.getElementById('partnerProfileHeroName');
  const heroUsername = document.getElementById('partnerProfileHeroUsername');
  const heroStatusPill = document.getElementById('partnerProfileHeroStatusPill');
  const heroStatusText = document.getElementById('partnerProfileHeroStatusText');
  const joinedDateEl = document.getElementById('partnerProfileJoinedDate');

  const p = partner || {};

  // Display Name
  if (heroName) {
    heroName.textContent = p.displayName || 'Partner';
  }

  // Username
  if (heroUsername) {
    heroUsername.textContent = `@${p.username || 'user'}`;
  }

  // Avatar
  if (heroAvatar) {
    if (p.profileImage) {
      heroAvatar.className = 'partner-hero-avatar';
      heroAvatar.innerHTML = `<img src="${p.profileImage}" alt="${escapeHtml(p.displayName || 'Partner')}" onerror="this.onerror=null; this.parentElement.className='partner-hero-avatar-placeholder'; this.parentElement.textContent='${escapeHtml((p.displayName || 'P').charAt(0).toUpperCase())}';" />`;
    } else {
      heroAvatar.className = 'partner-hero-avatar-placeholder';
      heroAvatar.textContent = (p.displayName || 'P').charAt(0).toUpperCase();
    }
  }

  // Live status pill
  if (heroStatusPill && heroStatusText) {
    if (isPartnerTyping) {
      heroStatusPill.className = 'partner-hero-status-pill online';
      heroStatusText.textContent = 'typing...';
    } else if (isPartnerOnline) {
      heroStatusPill.className = 'partner-hero-status-pill online';
      heroStatusText.textContent = 'Online';
    } else {
      heroStatusPill.className = 'partner-hero-status-pill';
      heroStatusText.textContent = UI.formatLastSeen(partnerLastSeenDate || p.lastSeen);
    }
  }

  // Member Since Date
  if (joinedDateEl) {
    if (p.createdAt) {
      try {
        const d = new Date(p.createdAt);
        const options = { year: 'numeric', month: 'long', day: 'numeric' };
        joinedDateEl.textContent = `Connected ${d.toLocaleDateString(undefined, options)}`;
      } catch (_) {
        joinedDateEl.textContent = 'Our Private Space ❤️';
      }
    } else {
      joinedDateEl.textContent = 'Our Private Space ❤️';
    }
  }

  // Build Shared Media Gallery
  populateSharedMediaGallery();

  // Show modal with animation
  modal.style.display = 'flex';
  void modal.offsetWidth;
  modal.classList.add('active');
}

function closePartnerProfile() {
  const modal = document.getElementById('partnerProfileModal');
  if (!modal) return;

  modal.classList.remove('active');
  setTimeout(() => {
    modal.style.display = 'none';
  }, 220);
}

function populateSharedMediaGallery() {
  const mediaGrid = document.getElementById('partnerSharedMediaGrid');
  const mediaCount = document.getElementById('partnerSharedMediaCount');
  if (!mediaGrid) return;

  mediaGrid.innerHTML = '';

  // Extract photos and videos from rendered message state
  const images = chatMessages ? Array.from(chatMessages.querySelectorAll('.message-bubble img.media-photo, .message-bubble img.image-preview-thumb')) : [];
  const videos = chatMessages ? Array.from(chatMessages.querySelectorAll('.message-bubble video.media-video, .message-bubble video.video-preview-thumb')) : [];

  const mediaItems = [];
  const seenUrls = new Set();

  images.forEach(img => {
    const src = img.getAttribute('src') || img.src;
    if (src && !seenUrls.has(src)) {
      seenUrls.add(src);
      mediaItems.push({ type: 'image', url: src });
    }
  });

  videos.forEach(vid => {
    const src = vid.getAttribute('src') || vid.src || vid.querySelector('source')?.src;
    if (src && !seenUrls.has(src)) {
      seenUrls.add(src);
      mediaItems.push({ type: 'video', url: src });
    }
  });

  if (mediaCount) {
    mediaCount.textContent = `${mediaItems.length} item${mediaItems.length === 1 ? '' : 's'}`;
  }

  if (mediaItems.length === 0) {
    mediaGrid.innerHTML = `<div class="shared-media-empty">No photos or videos shared yet 📷</div>`;
    return;
  }

  mediaItems.slice(0, 9).forEach(item => {
    const thumb = document.createElement('div');
    thumb.className = 'shared-media-thumb';
    if (item.type === 'image') {
      thumb.innerHTML = `<img src="${item.url}" alt="Shared photo" loading="lazy" />`;
      thumb.addEventListener('click', () => {
        UI.openImageModal(item.url, 'shared-photo.jpg');
      });
    } else {
      thumb.innerHTML = `
        <video src="${item.url}" preload="metadata" muted playsinline></video>
        <span class="shared-media-video-badge">▶ Video</span>
      `;
      thumb.addEventListener('click', () => {
        UI.openVideoModal(item.url, 'shared-video.mp4');
      });
    }
    mediaGrid.appendChild(thumb);
  });
}

window.openPartnerProfile = openPartnerProfile;
window.closePartnerProfile = closePartnerProfile;

let lastHasContentState = null;

function updateSendButton(force = false) {
  const text = (messageInput && messageInput.value) || '';
  const hasContent = text.trim().length > 0;

  if (!force && lastHasContentState === hasContent) {
    return; // State didn't change — skip DOM mutations during typing
  }
  lastHasContentState = hasContent;

  const currentMicBtn = document.getElementById('micBtn') || (typeof micBtn !== 'undefined' ? micBtn : null);

  if (hasContent) {
    // Typing active / has text -> SHOW SEND BUTTON, HIDE RECORD BUTTON
    if (sendBtn) {
      sendBtn.disabled = false;
      sendBtn.style.setProperty('display', 'flex', 'important');
      sendBtn.style.setProperty('visibility', 'visible', 'important');
      sendBtn.style.setProperty('opacity', '1', 'important');
      sendBtn.classList.add('has-content');
    }
    if (currentMicBtn) {
      currentMicBtn.style.setProperty('display', 'none', 'important');
      currentMicBtn.style.setProperty('visibility', 'hidden', 'important');
    }
    if (inputRow) inputRow.classList.add('has-text');
  } else {
    // No text / empty -> SHOW RECORD BUTTON, HIDE SEND BUTTON
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.style.setProperty('display', 'none', 'important');
      sendBtn.style.setProperty('visibility', 'hidden', 'important');
      sendBtn.classList.remove('has-content');
    }
    if (currentMicBtn) {
      currentMicBtn.style.setProperty('display', 'flex', 'important');
      currentMicBtn.style.setProperty('visibility', 'visible', 'important');
      // Prevent mobile synthetic touch/click bleed-through to micBtn for 400ms
      currentMicBtn.style.pointerEvents = 'none';
      setTimeout(() => {
        if (currentMicBtn) currentMicBtn.style.pointerEvents = '';
      }, 400);
    }
    if (inputRow) inputRow.classList.remove('has-text');
  }
}

// ─── Typing Events ────────────────────────────────────────────────

function handleTyping() {
  if (!isTyping) {
    isTyping = true;
    window.ChatSocket.emitTypingStart();
  }

  clearTimeout(typingTimeout);
  typingTimeout = setTimeout(stopTyping, 2000);
}

function stopTyping() {
  if (isTyping) {
    isTyping = false;
    window.ChatSocket.emitTypingStop();
  }
  clearTimeout(typingTimeout);
}

// ─── Reconnect (Debounced & Light) ────────────────────────────────

let lastReconnectFetchTime = 0;

async function onReconnect() {
  const now = Date.now();
  if (now - lastReconnectFetchTime < 5000) return; // Prevent duplicate rapid requests
  lastReconnectFetchTime = now;

  try {
    const res = await fetch('/api/messages?limit=20', { credentials: 'include', headers: getAuthHeaders() });
    if (!res.ok) return;

    const { messages } = await res.json();
    for (const msg of messages) {
      renderMessage(msg, 'append');
    }
    scrollToBottom(false);
  } catch (err) {
    console.error('Reconnect re-fetch error:', err);
  }
}

// ─── Scroll ───────────────────────────────────────────────────────

function scrollToBottom(smooth = true) {
  if (!chatMessages) return;
  chatMessages.scrollTo({
    top: chatMessages.scrollHeight,
    behavior: smooth ? 'smooth' : 'instant',
  });
}

// ─── Logout (Instant 0ms) ──────────────────────────────────────────

function logout() {
  const token = localStorage.getItem('chatToken');
  const fcmToken = localStorage.getItem('native_fcm_token');
  const pushBridge = getPushBridge();
  if (pushBridge) {
    try { pushBridge.clearSession().catch(() => {}); } catch (_) {}
  }
  if (window.E2EE && window.E2EE.clearLocalKeys) {
    try { window.E2EE.clearLocalKeys().catch(() => {}); } catch (_) {}
  }

  // 1. Instantly clear all tokens and caches
  localStorage.removeItem('chatToken');
  localStorage.removeItem('native_fcm_token');
  localStorage.removeItem('cached_user');
  localStorage.removeItem('cached_partner');
  localStorage.removeItem('cached_messages');
  localStorage.removeItem('cached_messages_user');
  document.cookie = 'chatToken=; path=/; expires=Thu, 01 Jan 1970 00:00:01 GMT; max-age=0; SameSite=Lax';

  // 2. Disconnect socket instantly
  if (socket) {
    try { socket.emit('client_offline'); } catch(e) {}
    try { socket.disconnect(); } catch(e) {}
  }

  // 3. Fire server logout asynchronously (keepalive so it completes even after page unloads)
  if (token) {
    fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(fcmToken ? { fcmToken } : {}),
      keepalive: true,
    }).catch(() => {});
  }

  // 4. Instant 0ms redirect to login screen
  window.location.replace('/login.html?logout=true');
}

// ─── Helpers ─────────────────────────────────────────────────────

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function sanitizeMediaUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed || /[\s"'<>\\]/.test(trimmed)) return '';
  if (
    trimmed.startsWith('/api/media/') ||
    trimmed.startsWith('https://res.cloudinary.com/') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('data:image/')
  ) {
    return trimmed;
  }
  return '';
}



function buildReactionsHtml() { return ''; }
function reactToMessage() {}
function updateMessageReactions() {}

window.reactToMessage = reactToMessage;

let isThemeSetupDone = false;

function setupThemeCustomizer() {
  if (isThemeSetupDone) return;
  const themeMenuBtn = document.getElementById('themeMenuBtn');
  const themeModal = document.getElementById('themeModal');
  const themeModalClose = document.getElementById('themeModalClose');
  const applyThemeBtn = document.getElementById('applyThemeBtn');

  if (!themeModal) return;
  isThemeSetupDone = true;

  // Restore saved theme on page load
  const savedTheme = localStorage.getItem('chat_theme') || 'purple';
  const savedMotion = localStorage.getItem('chat_motion') || 'floating-hearts';
  applyThemeAndMotion(savedTheme, savedMotion);

  themeMenuBtn?.addEventListener('click', () => {
    if (settingsDropdown) settingsDropdown.style.display = 'none';
    if (settingsBtn) settingsBtn.classList.remove('active');
    openThemeModal();
  });

  themeModalClose?.addEventListener('click', closeThemeModal);
  themeModal?.addEventListener('click', (e) => {
    if (e.target === themeModal) closeThemeModal();
  });

  // Color selection cards with LIVE PREVIEW
  const colorCards = themeModal.querySelectorAll('.theme-color-card');
  colorCards.forEach(card => {
    card.addEventListener('click', () => {
      colorCards.forEach(c => c.classList.remove('active'));
      card.classList.add('active');
      const activeMotionCard = themeModal.querySelector('.theme-motion-card.active');
      applyThemeAndMotion(card.dataset.theme, activeMotionCard?.dataset.motion || 'floating-hearts');
    });
  });

  // Motion selection cards with LIVE PREVIEW
  const motionCards = themeModal.querySelectorAll('.theme-motion-card');
  motionCards.forEach(card => {
    card.addEventListener('click', () => {
      motionCards.forEach(c => c.classList.remove('active'));
      card.classList.add('active');
      const activeColorCard = themeModal.querySelector('.theme-color-card.active');
      applyThemeAndMotion(activeColorCard?.dataset.theme || 'purple', card.dataset.motion);
    });
  });

  // Apply & Save button
  applyThemeBtn?.addEventListener('click', () => {
    const activeColorCard = themeModal.querySelector('.theme-color-card.active');
    const activeMotionCard = themeModal.querySelector('.theme-motion-card.active');

    const selectedTheme = activeColorCard?.dataset.theme || 'purple';
    const selectedMotion = activeMotionCard?.dataset.motion || 'floating-hearts';

    applyThemeAndMotion(selectedTheme, selectedMotion);
    localStorage.setItem('chat_theme', selectedTheme);
    localStorage.setItem('chat_motion', selectedMotion);

    // Broadcast theme update in real-time to partner & all tabs
    if (window.ChatSocket) {
      window.ChatSocket.emitThemeUpdate(selectedTheme, selectedMotion);
    }

    UI.showToast('Theme & Wallpaper applied! 🎨', 'success');
    closeThemeModal();
  });
}

function onThemeUpdated(theme, motion, updatedBy) {
  applyThemeAndMotion(theme, motion);
  localStorage.setItem('chat_theme', theme);
  localStorage.setItem('chat_motion', motion);
  if (updatedBy && updatedBy !== currentUser?.displayName) {
    UI.showToast(`${updatedBy} updated chat theme & wallpaper! 🎨`, 'info');
  }
}

function openThemeModal() {
  const themeModal = document.getElementById('themeModal');
  if (!themeModal) return;

  const currentTheme = localStorage.getItem('chat_theme') || 'purple';
  const currentMotion = localStorage.getItem('chat_motion') || 'floating-hearts';

  const colorCards = themeModal.querySelectorAll('.theme-color-card');
  colorCards.forEach(c => c.classList.toggle('active', c.dataset.theme === currentTheme));

  const motionCards = themeModal.querySelectorAll('.theme-motion-card');
  motionCards.forEach(c => c.classList.toggle('active', c.dataset.motion === currentMotion));

  themeModal.style.display = 'flex';
}

function closeThemeModal() {
  const themeModal = document.getElementById('themeModal');
  if (themeModal) themeModal.style.display = 'none';

  // Restore saved theme if user didn't hit Apply
  const savedTheme = localStorage.getItem('chat_theme') || 'purple';
  const savedMotion = localStorage.getItem('chat_motion') || 'floating-hearts';
  applyThemeAndMotion(savedTheme, savedMotion);
}

function applyThemeAndMotion(themeName, motionName) {
  const toRemove = [];
  document.body.classList.forEach(cls => {
    if (cls.startsWith('theme-') || cls.startsWith('motion-')) {
      toRemove.push(cls);
    }
  });
  toRemove.forEach(cls => document.body.classList.remove(cls));

  if (themeName) {
    document.body.classList.add(`theme-${themeName}`);
  }
  if (motionName) {
    document.body.classList.add(`motion-${motionName}`);
  }
}

// ─── Message Deletion & Multiple Selection Handlers (WhatsApp Style) ───

let targetDeleteMessageId = null;
let isBulkDeleteActive = false;
let isSelectionMode = false;
let selectedMessageIds = new Set();
let isDeleteListenersSetupDone = false;
let lastToggleMsgId = null;
let lastToggleTimestamp = 0;

function safeToggleMessageSelection(messageId) {
  if (!messageId) return;
  const now = Date.now();
  if (lastToggleMsgId === messageId && (now - lastToggleTimestamp < 450)) {
    return; // Block duplicate simulated click within 450ms!
  }
  lastToggleTimestamp = now;
  lastToggleMsgId = messageId;
  toggleMessageSelection(messageId);
}

function setupDeleteModalListeners() {
  if (isDeleteListenersSetupDone) return;
  isDeleteListenersSetupDone = true;

  const deleteModal = document.getElementById('deleteMessageModal');
  const deleteForEveryoneBtn = document.getElementById('deleteForEveryoneBtn');
  const deleteForMeBtn = document.getElementById('deleteForMeBtn');
  const deleteCancelBtn = document.getElementById('deleteCancelBtn');
  const deleteSelectionBtn = document.getElementById('deleteSelectionBtn');
  const cancelSelectionBtn = document.getElementById('cancelSelectionBtn');

  if (!deleteModal) return;

  deleteForEveryoneBtn?.addEventListener('click', () => {
    if (isBulkDeleteActive) {
      executeBulkDelete('everyone');
    } else {
      executeDeleteMessage('everyone');
    }
  });

  deleteForMeBtn?.addEventListener('click', () => {
    if (isBulkDeleteActive) {
      executeBulkDelete('me');
    } else {
      executeDeleteMessage('me');
    }
  });

  deleteCancelBtn?.addEventListener('click', closeDeleteModal);

  deleteModal.addEventListener('click', (e) => {
    if (e.target === deleteModal) closeDeleteModal();
  });

  // Multiple selection action buttons
  deleteSelectionBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (selectedMessageIds.size === 0) return;
    isBulkDeleteActive = true;
    openDeleteModal(null, false);
  });

  cancelSelectionBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    exitSelectionMode();
  });

  // Mobile Touch Tap: trigger selection immediately on finger release
  chatMessages?.addEventListener('touchend', (e) => {
    if (!isSelectionMode) return;
    const touch = e.changedTouches?.[0];
    if (!touch) return;

    const el = document.elementFromPoint(touch.clientX, touch.clientY);
    const wrapper = el?.closest('.message-wrapper');
    if (wrapper && wrapper.dataset.messageId) {
      safeToggleMessageSelection(wrapper.dataset.messageId);
    }
  }, { passive: true, capture: true });

  // Desktop Mouse Click: trigger selection on click (also handles any fallthrough clicks)
  chatMessages?.addEventListener('click', (e) => {
    if (!isSelectionMode) return;
    const wrapper = e.target.closest('.message-wrapper');
    if (wrapper && wrapper.dataset.messageId) {
      e.preventDefault();
      e.stopPropagation();
      safeToggleMessageSelection(wrapper.dataset.messageId);
    }
  }, true);

  // Global click handler for trash icon click
  document.addEventListener('click', (e) => {
    const deleteBtn = e.target.closest('.msg-delete-btn');
    if (deleteBtn) {
      e.stopPropagation();
      const wrapper = deleteBtn.closest('.message-wrapper');
      const messageId = wrapper?.dataset.messageId;
      const isMe = wrapper?.dataset.sender === 'me';
      if (messageId) {
        isBulkDeleteActive = false;
        openDeleteModal(messageId, isMe);
      }
    }
  });
}

// ─── Multiple Message Selection Mode (WhatsApp Style) ──────────────

function startSelectionMode(initialMessageId = null) {
  isSelectionMode = true;
  selectedMessageIds.clear();
  if (initialMessageId) {
    selectedMessageIds.add(initialMessageId);
  }

  const chatCard = document.getElementById('chatCard');
  if (chatCard) chatCard.classList.add('in-selection-mode');

  const selHeader = document.getElementById('selectionHeader');
  if (selHeader) selHeader.style.display = 'flex';

  updateSelectionUI();
  UI.showToast('Selection mode: tap messages to select 🔘', 'info');
}

function toggleMessageSelection(messageId) {
  if (!messageId) return;

  if (selectedMessageIds.has(messageId)) {
    selectedMessageIds.delete(messageId);
  } else {
    selectedMessageIds.add(messageId);
  }

  updateSelectionUI();
}

function updateSelectionUI() {
  const countText = document.getElementById('selectionCountText');
  const deleteBtn = document.getElementById('deleteSelectionBtn');
  const count = selectedMessageIds.size;

  if (countText) {
    countText.textContent = count > 0 ? `${count} selected` : 'Select messages';
  }

  if (deleteBtn) {
    deleteBtn.style.opacity = count > 0 ? '1' : '0.4';
    deleteBtn.style.pointerEvents = count > 0 ? 'auto' : 'none';
  }

  // Highlight selected messages in the DOM
  document.querySelectorAll('.message-wrapper').forEach((el) => {
    const id = el.dataset.messageId;
    el.classList.toggle('selected', selectedMessageIds.has(id));
  });
}

function exitSelectionMode() {
  isSelectionMode = false;
  selectedMessageIds.clear();
  isBulkDeleteActive = false;

  const chatCard = document.getElementById('chatCard');
  if (chatCard) chatCard.classList.remove('in-selection-mode');

  const selHeader = document.getElementById('selectionHeader');
  if (selHeader) selHeader.style.display = 'none';

  document.querySelectorAll('.message-wrapper.selected').forEach((el) => {
    el.classList.remove('selected');
  });
}

async function executeBulkDelete(type) {
  const ids = Array.from(selectedMessageIds);
  exitSelectionMode();
  closeDeleteModal();

  if (ids.length === 0) return;

  try {
    const res = await fetch('/api/messages/bulk-delete', {
      method: 'POST',
      credentials: 'include',
      headers: {
        ...getAuthHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ messageIds: ids, type }),
    });

    const data = await res.json();
    if (res.ok && data.success) {
      if (type === 'me') {
        for (const id of ids) {
          const wrapper = document.querySelector(`.message-wrapper[data-message-id="${id}"]`);
          if (wrapper) wrapper.remove();
        }
        UI.showToast(`${ids.length} message(s) deleted for you 🗑️`, 'info');
      } else if (type === 'everyone') {
        for (const id of ids) {
          onMessageDeleted(id, 'everyone');
        }
        if (window.ChatSocket) {
          for (const id of ids) {
            window.ChatSocket.emitMessageDeleted({ messageId: id, type: 'everyone' });
          }
        }
        UI.showToast(`${ids.length} message(s) deleted for everyone 🗑️`, 'success');
      }
    } else {
      UI.showToast(data.error || 'Failed to delete selected messages.', 'error');
    }
  } catch (err) {
    console.error('Bulk delete error:', err);
    UI.showToast('Failed to delete messages. Check connection.', 'error');
  }
}

// ─── Reply & Context Menu System (WhatsApp Style) ───────────────────

let currentReplyTarget = null;
let contextMenuTargetWrapper = null;

function focusMessageInputForReply() {
  if (!messageInput) return;
  try {
    messageInput.removeAttribute('readonly');
    messageInput.disabled = false;
    messageInput.focus();
    messageInput.click();
    const len = messageInput.value.length;
    messageInput.setSelectionRange(len, len);
  } catch (_) {}

  // Chromium / Android Virtual Keyboard API
  if (navigator.virtualKeyboard && typeof navigator.virtualKeyboard.show === 'function') {
    try {
      navigator.virtualKeyboard.show();
    } catch (_) {}
  }

  document.body.classList.add('keyboard-open');
  const inputArea = document.getElementById('chatInputArea');
  if (inputArea) inputArea.classList.add('keyboard-open');

  if (typeof updateSendButton === 'function') updateSendButton();
  if (typeof startTyping === 'function') startTyping();

  // Multi-frame reinforcement focus for mobile browsers / webviews
  requestAnimationFrame(() => {
    try {
      messageInput.focus();
    } catch (_) {}
  });

  setTimeout(() => {
    try {
      messageInput.focus();
    } catch (_) {}
    scrollToBottom(false);
  }, 60);
}

function setReplyTarget(messageId, senderName, textSnippet) {
  if (!messageId) return;

  currentReplyTarget = { id: messageId, senderName, textSnippet };
  window.currentReplyingMessageId = messageId;

  const replyPreviewBar = document.getElementById('replyPreviewBar');
  const replyPreviewTitle = document.getElementById('replyPreviewTitle');
  const replyPreviewText = document.getElementById('replyPreviewText');

  if (replyPreviewTitle) replyPreviewTitle.textContent = `Replying to ${senderName || 'Partner'}`;
  if (replyPreviewText) replyPreviewText.textContent = textSnippet || 'Message';

  if (replyPreviewBar) replyPreviewBar.style.display = 'flex';
  
  focusMessageInputForReply();
}

function cancelReplyPreview() {
  currentReplyTarget = null;
  window.currentReplyingMessageId = null;
  const replyPreviewBar = document.getElementById('replyPreviewBar');
  if (replyPreviewBar) replyPreviewBar.style.display = 'none';
}

window.cancelQuotedReply = cancelReplyPreview;

function setupReplyListeners() {
  const cancelReplyBtn = document.getElementById('cancelReplyBtn');
  cancelReplyBtn?.addEventListener('click', cancelReplyPreview);

  // Desktop Right-Click Context Menu
  const msgContextMenu = document.getElementById('msgContextMenu');
  const ctxReplyBtn = document.getElementById('ctxReplyBtn');
  const ctxCopyBtn = document.getElementById('ctxCopyBtn');
  const ctxDeleteBtn = document.getElementById('ctxDeleteBtn');

  document.addEventListener('click', () => {
    if (msgContextMenu) msgContextMenu.style.display = 'none';
  });

  function showContextMenu(wrapper, clientX, clientY) {
    if (!wrapper || !msgContextMenu) return;
    contextMenuTargetWrapper = wrapper;

    let left = clientX;
    let top = clientY;
    if (left + 180 > window.innerWidth) left = window.innerWidth - 185;
    if (top + 150 > window.innerHeight) top = window.innerHeight - 155;
    if (left < 10) left = 10;
    if (top < 10) top = 10;

    msgContextMenu.style.left = `${left}px`;
    msgContextMenu.style.top = `${top}px`;
    msgContextMenu.style.display = 'flex';
  }

  // Desktop Right-Click Context Menu
  chatMessages?.addEventListener('contextmenu', (e) => {
    const wrapper = e.target.closest('.message-wrapper');
    if (!wrapper) return;

    e.preventDefault();
    showContextMenu(wrapper, e.clientX, e.clientY);
  });

  // Prevent Android/iOS native text selection on message long-press
  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection();
    if (sel && sel.toString().length > 0) {
      const node = sel.anchorNode;
      if (node && chatMessages && chatMessages.contains(node)) {
        sel.removeAllRanges();
      }
    }
  });

  // Touch Gesture Handling: Long-Press for Context Menu + Reliable Swipe-to-Reply
  let longPressTimer = null;
  let touchStartX = 0;
  let touchStartY = 0;
  let activeSwipeWrapper = null;
  let isSwipeLocked = false;
  let isScrollLocked = false;
  let swipeDeltaX = 0;
  let swipeHapticGiven = false;

  chatMessages?.addEventListener('touchstart', (e) => {
    if (isSelectionMode) return;
    const wrapper = e.target.closest('.message-wrapper');
    if (!wrapper) return;

    if (window.getSelection) window.getSelection().removeAllRanges();

    const touch = e.touches[0];
    touchStartX = touch.clientX;
    touchStartY = touch.clientY;
    activeSwipeWrapper = wrapper;
    isSwipeLocked = false;
    isScrollLocked = false;
    swipeDeltaX = 0;
    swipeHapticGiven = false;

    longPressTimer = setTimeout(() => {
      if (window.getSelection) window.getSelection().removeAllRanges();
      if (navigator.vibrate && isNotificationAllowedForUser()) navigator.vibrate(40);
      showContextMenu(wrapper, touchStartX, touchStartY);
      activeSwipeWrapper = null;
    }, 450);
  }, { passive: true });

  chatMessages?.addEventListener('touchmove', (e) => {
    if (!activeSwipeWrapper || isScrollLocked) return;
    const touch = e.touches[0];
    const dx = touch.clientX - touchStartX;
    const dy = touch.clientY - touchStartY;

    // Movement cancels long-press context menu
    if (Math.abs(dx) > 6 || Math.abs(dy) > 6) {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    }

    // Determine swipe vs scroll with generous natural thumb angle
    if (!isSwipeLocked && !isScrollLocked) {
      if (dx > 6 && dx > Math.abs(dy) * 0.5) {
        isSwipeLocked = true;
      } else if (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx)) {
        // User is scrolling vertically
        isScrollLocked = true;
        activeSwipeWrapper.classList.remove('swiping');
        activeSwipeWrapper.style.transform = '';
        activeSwipeWrapper = null;
        return;
      }
    }

    if (isSwipeLocked && dx > 0) {
      if (e.cancelable) e.preventDefault();
      swipeDeltaX = dx;
      const visualX = Math.min(dx * 0.75, 65);
      requestAnimationFrame(() => {
        if (activeSwipeWrapper) {
          activeSwipeWrapper.style.transform = `translateX(${visualX}px)`;
          activeSwipeWrapper.classList.add('swiping');
        }
      });

      // Haptic feedback once when swipe threshold is reached
      if (visualX >= 25 && !swipeHapticGiven) {
        swipeHapticGiven = true;
        if (navigator.vibrate && isNotificationAllowedForUser()) navigator.vibrate(20);
      } else if (visualX < 25 && swipeHapticGiven) {
        swipeHapticGiven = false;
      }
    }
  }, { passive: false });

  function handleSwipeEnd() {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }

    if (activeSwipeWrapper) {
      const wrapper = activeSwipeWrapper;
      const triggered = (isSwipeLocked && (swipeDeltaX >= 25 || swipeHapticGiven));

      if (triggered) {
        const messageId = wrapper.dataset.messageId;
        const isMe = wrapper.dataset.sender === 'me';
        const senderName = isMe ? 'You' : (partner?.displayName || partner?.username || 'Partner');
        const bubble = wrapper.querySelector('.message-bubble');
        const textSnippet = bubble ? bubble.textContent.trim() : 'Message';

        setReplyTarget(messageId, senderName, textSnippet);
        focusMessageInputForReply();
      }

      wrapper.classList.remove('swiping');
      wrapper.style.transform = '';
    }

    activeSwipeWrapper = null;
    isSwipeLocked = false;
    isScrollLocked = false;
    swipeDeltaX = 0;
    swipeHapticGiven = false;
  }

  chatMessages?.addEventListener('touchend', handleSwipeEnd, { passive: true });
  chatMessages?.addEventListener('touchcancel', handleSwipeEnd, { passive: true });

  ctxReplyBtn?.addEventListener('click', () => {
    if (!contextMenuTargetWrapper) return;
    const messageId = contextMenuTargetWrapper.dataset.messageId;
    const isMe = contextMenuTargetWrapper.dataset.sender === 'me';
    const senderName = isMe ? 'You' : (partner?.displayName || partner?.username || 'Partner');
    const bubble = contextMenuTargetWrapper.querySelector('.message-bubble');
    const textSnippet = bubble ? bubble.textContent.trim() : 'Message';

    setReplyTarget(messageId, senderName, textSnippet);
    if (msgContextMenu) msgContextMenu.style.display = 'none';
  });

  ctxCopyBtn?.addEventListener('click', () => {
    if (!contextMenuTargetWrapper) return;
    const bubble = contextMenuTargetWrapper.querySelector('.message-bubble');
    if (bubble) {
      navigator.clipboard.writeText(bubble.textContent.trim());
      UI.showToast('Message copied to clipboard 📋', 'success');
    }
    if (msgContextMenu) msgContextMenu.style.display = 'none';
  });

  const ctxSelectBtn = document.getElementById('ctxSelectBtn');
  ctxSelectBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (msgContextMenu) msgContextMenu.style.display = 'none';
    if (!contextMenuTargetWrapper) return;
    const messageId = contextMenuTargetWrapper.dataset.messageId;
    startSelectionMode(messageId);
  });

  ctxDeleteBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (!contextMenuTargetWrapper) return;
    const messageId = contextMenuTargetWrapper.dataset.messageId;
    const isMe = contextMenuTargetWrapper.dataset.sender === 'me';
    if (msgContextMenu) msgContextMenu.style.display = 'none';
    openDeleteModal(messageId, isMe);
  });
}

function openDeleteModal(messageId, isMe) {
  targetDeleteMessageId = messageId;
  const deleteModal = document.getElementById('deleteMessageModal');
  const deleteForEveryoneBtn = document.getElementById('deleteForEveryoneBtn');
  const deleteForMeBtn = document.getElementById('deleteForMeBtn');
  if (!deleteModal) return;

  if (deleteForEveryoneBtn) deleteForEveryoneBtn.style.display = 'flex';
  if (deleteForMeBtn) deleteForMeBtn.style.display = 'flex';

  deleteModal.classList.add('active');
  deleteModal.style.setProperty('display', 'flex', 'important');
}

function closeDeleteModal() {
  targetDeleteMessageId = null;
  const deleteModal = document.getElementById('deleteMessageModal');
  if (deleteModal) {
    deleteModal.classList.remove('active');
    deleteModal.style.display = 'none';
  }
}

async function executeDeleteMessage(type) {
  if (!targetDeleteMessageId) return;
  const messageId = targetDeleteMessageId;
  closeDeleteModal();

  try {
    const res = await fetch(`/api/messages/${messageId}?type=${type}`, {
      method: 'DELETE',
      credentials: 'include',
      headers: getAuthHeaders(),
    });

    const data = await res.json();
    if (res.ok && data.success) {
      if (type === 'me') {
        const wrapper = document.querySelector(`.message-wrapper[data-message-id="${messageId}"]`);
        if (wrapper) wrapper.remove();
        UI.showToast('Message deleted for you 🗑️', 'info');
      } else if (type === 'everyone') {
        onMessageDeleted(messageId, 'everyone');
        if (window.ChatSocket) {
          window.ChatSocket.emitMessageDeleted(data);
        }
        UI.showToast('Message deleted for everyone 🗑️', 'success');
      }
    } else {
      UI.showToast(data.error || 'Failed to delete message.', 'error');
    }
  } catch (err) {
    console.error('Delete error:', err);
    UI.showToast('Failed to delete message.', 'error');
  }
}

function onMessageDeleted(messageId, type) {
  if (type === 'everyone') {
    const wrapper = document.querySelector(`.message-wrapper[data-message-id="${messageId}"]`);
    if (wrapper) {
      wrapper.innerHTML = `
        <div class="message-bubble deleted-message-text">🚫 This message was deleted</div>
        <div class="message-meta">
          <span class="message-time">Just now</span>
        </div>
      `;
    }
  }
}

window.openDeleteModal = openDeleteModal;

// ─── In-Chat Search ───────────────────────────────────────────────

function setupInChatSearch() {
  const searchToggleBtn = document.getElementById('searchToggleBtn');
  const chatSearchBar = document.getElementById('chatSearchBar');
  const chatSearchInput = document.getElementById('chatSearchInput');
  const closeSearchBtn = document.getElementById('closeSearchBtn');
  const searchResultCount = document.getElementById('searchResultCount');

  if (!searchToggleBtn || !chatSearchBar) return;

  function openSearch() {
    chatSearchBar.style.display = 'flex';
    setTimeout(() => {
      chatSearchInput?.focus();
    }, 50);
  }

  window.openChatSearch = openSearch;

  searchToggleBtn.addEventListener('click', () => {
    const isVisible = chatSearchBar.style.display === 'flex';
    if (isVisible) {
      closeSearch();
    } else {
      openSearch();
    }
  });

  closeSearchBtn?.addEventListener('click', closeSearch);

  chatSearchInput?.addEventListener('input', () => {
    const query = chatSearchInput.value.trim().toLowerCase();
    const wrappers = chatMessages.querySelectorAll('.message-wrapper');

    if (!query) {
      wrappers.forEach(w => {
        w.style.display = 'flex';
        w.classList.remove('search-highlight');
      });
      if (searchResultCount) searchResultCount.textContent = '';
      return;
    }

    let matchCount = 0;
    let firstMatchWrapper = null;

    wrappers.forEach(w => {
      const bubble = w.querySelector('.message-bubble');
      const text = bubble ? bubble.textContent.toLowerCase() : '';
      if (text.includes(query)) {
        w.style.display = 'flex';
        w.classList.add('search-highlight');
        matchCount++;
        if (!firstMatchWrapper) firstMatchWrapper = w;
      } else {
        w.style.display = 'none';
        w.classList.remove('search-highlight');
      }
    });

    if (searchResultCount) {
      searchResultCount.textContent = matchCount > 0 ? `${matchCount} match${matchCount > 1 ? 'es' : ''}` : 'No matches';
    }

    if (firstMatchWrapper) {
      firstMatchWrapper.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });

  function closeSearch() {
    chatSearchBar.style.display = 'none';
    if (chatSearchInput) chatSearchInput.value = '';
    if (searchResultCount) searchResultCount.textContent = '';
    const wrappers = chatMessages.querySelectorAll('.message-wrapper');
    wrappers.forEach(w => {
      w.style.display = 'flex';
      w.classList.remove('search-highlight');
    });
  }
}

// ─── Mobile Hardware / Gesture Back Button Optimization ────────────

let lastBackPressTimestamp = 0;

function handleBackButton() {
  // -1. App Lock Gate (stay locked, never dismiss or bypass via back)
  const appLockGate = document.getElementById('appLockGate');
  if (appLockGate && appLockGate.style.display === 'flex') {
    return true;
  }

  // 00. Active / Outgoing / Incoming Call Overlays
  const activeCallModal = document.getElementById('activeCallModal');
  if (
    (activeCallModal && activeCallModal.style.display === 'flex') ||
    (window.CallManager && window.CallManager.getState && window.CallManager.getState() === 'connected' &&
     window.CallManager.isMinimized && !window.CallManager.isMinimized())
  ) {
    if (window.CallManager && window.CallManager.minimizeCall) {
      window.CallManager.minimizeCall();
      return true;
    }
  }
  const outgoingCallModal = document.getElementById('outgoingCallModal');
  const incomingCallModal = document.getElementById('incomingCallModal');
  if (
    (outgoingCallModal && outgoingCallModal.style.display === 'flex') ||
    (incomingCallModal && incomingCallModal.style.display === 'flex')
  ) {
    return true;
  }

  // 0a. In-App Camera Modal
  const cameraModal = document.getElementById('cameraModal');
  if (cameraModal && cameraModal.style.display === 'flex') {
    if (window.closeCamera) window.closeCamera();
    return true;
  }

  // 0b. Media Picker Drawer Modal
  const mediaPickerModal = document.getElementById('mediaPickerModal');
  if (mediaPickerModal && mediaPickerModal.style.display === 'flex') {
    if (window.closeMediaPicker) window.closeMediaPicker();
    return true;
  }

  // 0c. Photo/Video Preview Bar Container
  const photoPreviewContainer = document.getElementById('photoPreviewContainer');
  if (photoPreviewContainer && photoPreviewContainer.classList.contains('active')) {
    if (window.cancelPhotoSelection) window.cancelPhotoSelection();
    return true;
  }

  // 0d. Camera / Microphone Permission Modals
  const cameraPermissionModal = document.getElementById('cameraPermissionModal');
  if (cameraPermissionModal && cameraPermissionModal.style.display === 'flex') {
    cameraPermissionModal.style.display = 'none';
    return true;
  }
  const micPermissionModal = document.getElementById('micPermissionModal');
  if (micPermissionModal && micPermissionModal.style.display === 'flex') {
    micPermissionModal.style.display = 'none';
    return true;
  }

  // 1. Multiple Message Selection Mode
  if (isSelectionMode) {
    exitSelectionMode();
    return true;
  }

  // 2. Delete Confirmation Modal
  const deleteModal = document.getElementById('deleteMessageModal');
  if (deleteModal && (deleteModal.classList.contains('active') || deleteModal.style.display === 'flex')) {
    closeDeleteModal();
    return true;
  }

  // 3a. Fullscreen Image Modal
  const imageModal = document.getElementById('imageModal');
  if (imageModal && (imageModal.classList.contains('open') || imageModal.style.display === 'flex')) {
    if (window.closeImageModal) window.closeImageModal();
    return true;
  }

  // 3b. Fullscreen Video Modal
  const videoModal = document.getElementById('videoModal');
  if (videoModal && (videoModal.classList.contains('open') || videoModal.style.display === 'flex')) {
    if (window.closeVideoModal) window.closeVideoModal();
    return true;
  }

  // 4. Partner Profile Modal Sheet
  const partnerProfileModal = document.getElementById('partnerProfileModal');
  if (partnerProfileModal && (partnerProfileModal.classList.contains('active') || partnerProfileModal.style.display === 'flex')) {
    closePartnerProfile();
    return true;
  }

  // 5. Profile Modal
  const profileModal = document.getElementById('profileModal');
  if (profileModal && (profileModal.classList.contains('active') || profileModal.style.display === 'flex')) {
    closeProfileModal();
    return true;
  }

  // 6. Theme Customizer Modal
  const themeModal = document.getElementById('themeModal');
  if (themeModal && (themeModal.classList.contains('active') || themeModal.style.display === 'flex')) {
    closeThemeModal();
    return true;
  }

  // 6b. App Lock Settings Modal
  const appLockModal = document.getElementById('appLockModal');
  if (appLockModal && (appLockModal.classList.contains('active') || appLockModal.style.display === 'flex')) {
    appLockModal.style.display = 'none';
    return true;
  }

  // 6b-2. End-to-End Encryption Modal
  const e2eeModal = document.getElementById('e2eeModal');
  if (e2eeModal && e2eeModal.style.display === 'flex') {
    e2eeModal.style.display = 'none';
    return true;
  }

  // 6c. Emoji Picker
  const emojiPicker = document.getElementById('emojiPicker');
  if (emojiPicker && (emojiPicker.classList.contains('open') || emojiPicker.style.display === 'block')) {
    if (window.EmojiPicker && window.EmojiPicker.close) {
      window.EmojiPicker.close();
    } else {
      emojiPicker.classList.remove('open');
    }
    return true;
  }

  // 7. Context Menu (Long-press menu)
  const msgContextMenu = document.getElementById('msgContextMenu');
  if (msgContextMenu && msgContextMenu.style.display === 'flex') {
    msgContextMenu.style.display = 'none';
    return true;
  }

  // 8. Settings Dropdown (3-dots menu)
  const settingsDropdown = document.getElementById('settingsDropdown');
  const settingsBtn = document.getElementById('settingsBtn');
  if (settingsDropdown && settingsDropdown.style.display === 'block') {
    settingsDropdown.style.display = 'none';
    if (settingsBtn) settingsBtn.classList.remove('active');
    document.body.classList.remove('menu-open');
    return true;
  }

  // 9. In-Chat Search Bar
  const chatSearchBar = document.getElementById('chatSearchBar');
  if (chatSearchBar && chatSearchBar.style.display === 'flex') {
    chatSearchBar.style.display = 'none';
    const chatSearchInput = document.getElementById('chatSearchInput');
    if (chatSearchInput) chatSearchInput.value = '';
    const wrappers = document.querySelectorAll('.message-wrapper');
    wrappers.forEach(w => {
      w.style.display = 'flex';
      w.classList.remove('search-highlight');
    });
    const searchResultCount = document.getElementById('searchResultCount');
    if (searchResultCount) searchResultCount.textContent = '';
    return true;
  }

  // 10. Reply Preview Bar
  const replyPreviewBar = document.getElementById('replyPreviewBar');
  if (replyPreviewBar && replyPreviewBar.style.display === 'flex') {
    cancelReplyPreview();
    return true;
  }

  // 11. None of the above were active -> WhatsApp-style double-back to exit
  const now = Date.now();
  if (now - lastBackPressTimestamp < 2000) {
    lastBackPressTimestamp = 0;
    return false; // Exit app / allow history navigation
  } else {
    lastBackPressTimestamp = now;
    UI.showToast('Press back again to exit', 'info', 2000);
    return true;
  }
}

function setupMobileBackButtonHandling() {
  let hasActivatedSentinel = false;

  // Expose synchronous bridge for native Android OnBackPressedDispatcher
  window.__handleAndroidBackPress = function () {
    return handleBackButton() ? 'HANDLED' : 'EXIT';
  };

  function ensureHistorySentinel(fromUserGesture) {
    try {
      if (!history.state || !history.state.appRoot) {
        history.pushState({ appRoot: true, activated: Boolean(fromUserGesture) }, '');
      } else if (fromUserGesture && !history.state.activated) {
        history.pushState({ appRoot: true, activated: true }, '');
      }
    } catch (e) {}
  }

  // Initial base/sentinel pair for Web/PWA back trap
  try {
    if (!history.state || (!history.state.appBase && !history.state.appRoot)) {
      history.replaceState({ appBase: true }, '');
    }
    ensureHistorySentinel(false);
  } catch (e) {}

  // Re-arm sentinel on first real user tap/key so Chrome History Manipulation Intervention does not skip it
  const armOnUserGesture = () => {
    if (!hasActivatedSentinel) {
      hasActivatedSentinel = true;
      ensureHistorySentinel(true);
    }
  };
  document.addEventListener('pointerdown', armOnUserGesture, { capture: true, passive: true });
  document.addEventListener('keydown', armOnUserGesture, { capture: true, passive: true });

  window.addEventListener('popstate', () => {
    const handled = handleBackButton();
    if (handled) {
      hasActivatedSentinel = false;
      ensureHistorySentinel(false);
    } else {
      // User pressed back twice within 2 seconds: let browser/PWA exit naturally
      try {
        history.back();
      } catch (e) {}
    }
  });
}

// ─── End-to-End Encryption UI & Session Sync ─────────────────────

let currentE2EEMode = 'ready'; // 'needs_setup' | 'needs_unlock' | 'ready' | 'waiting_partner'

async function reDecryptRenderedMessages() {
  if (!window.E2EE || !window.E2EE.decryptMessageObject) return;
  for (const [id, msg] of renderedMessageObjects.entries()) {
    await window.E2EE.decryptMessageObject(msg);
    const mappedId = clientToRealIdMap.get(id) || id;
    const wrapper = chatMessages.querySelector(`[data-message-id="${id}"], [data-message-id="${mappedId}"]`);
    if (!wrapper) continue;
    if (msg.type === 'text' && !msg.deletedForEveryone) {
      const bubble = wrapper.querySelector('.message-bubble');
      if (bubble) bubble.textContent = msg.text || '';
    }
    if (msg.replyTo && !msg.replyTo.deletedForEveryone) {
      const snippet = wrapper.querySelector('.quoted-snippet-text');
      if (snippet && msg.replyTo.text) snippet.textContent = msg.replyTo.text;
    }
  }
}

function renderE2EEModalState() {
  const titleEl = document.getElementById('e2eeModalTitle');
  const statusBanner = document.getElementById('e2eeStatusBanner');
  const passSec = document.getElementById('e2eePassphraseSection');
  const hintEl = document.getElementById('e2eePassphraseHint');
  const confirmWrap = document.getElementById('e2eePassphraseConfirmWrap');
  const submitBtn = document.getElementById('e2eePassphraseSubmitBtn');
  const activeSec = document.getElementById('e2eeActiveSection');
  const safetyBox = document.getElementById('e2eeSafetyNumberBox');
  const errEl = document.getElementById('e2eePassphraseError');
  const passInput = document.getElementById('e2eePassphraseInput');
  const confirmInput = document.getElementById('e2eePassphraseConfirm');

  if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
  if (passInput) passInput.value = '';
  if (confirmInput) confirmInput.value = '';

  const st = window.E2EE ? window.E2EE.getStatus() : {};

  if (currentE2EEMode === 'needs_setup') {
    if (titleEl) titleEl.textContent = 'Set Encryption Passphrase 🔐';
    if (statusBanner) statusBanner.textContent = 'Create a personal secret passphrase once. Messages will be encrypted end-to-end on your device (website & APK).';
    if (passSec) passSec.style.display = 'block';
    if (activeSec) activeSec.style.display = 'none';
    if (confirmWrap) confirmWrap.style.display = 'block';
    if (hintEl) hintEl.textContent = 'Remember this passphrase — you will only need it when signing in on a new phone or browser.';
    if (submitBtn) submitBtn.innerHTML = '<span>🔐 Enable End-to-End Encryption</span>';
  } else if (currentE2EEMode === 'needs_unlock') {
    if (titleEl) titleEl.textContent = 'Unlock Encryption Keys 🔑';
    if (statusBanner) statusBanner.textContent = 'Enter your personal encryption passphrase to unlock your private chats on this device.';
    if (passSec) passSec.style.display = 'block';
    if (activeSec) activeSec.style.display = 'none';
    if (confirmWrap) confirmWrap.style.display = 'none';
    if (hintEl) hintEl.textContent = 'Your passphrase never leaves this device — it decrypts your backup key locally.';
    if (submitBtn) submitBtn.innerHTML = '<span>🔓 Unlock Messages</span>';
  } else {
    if (titleEl) titleEl.textContent = 'End-to-End Encryption 🔒';
    if (passSec) passSec.style.display = 'none';
    if (activeSec) activeSec.style.display = 'block';
    if (st.isReady) {
      if (statusBanner) statusBanner.textContent = 'Active 🔐 All new text messages, replies, and push previews are AES-256-GCM end-to-end encrypted.';
      if (safetyBox) safetyBox.textContent = st.safetyNumber || 'Active';
    } else {
      if (statusBanner) statusBanner.textContent = 'Your key is ready! Waiting for your partner to enable End-to-End Encryption on their device.';
      if (safetyBox) safetyBox.textContent = 'Waiting for partner to enable encryption...';
    }
  }
}

function openE2EEModal() {
  renderE2EEModalState();
  const modal = document.getElementById('e2eeModal');
  if (modal) modal.style.display = 'flex';
}

async function initE2EESession(user, partnerUser) {
  if (!window.E2EE || !window.E2EE.initForSession) return;
  const res = await window.E2EE.initForSession(user, partnerUser);
  currentE2EEMode = res.status;

  if (res.status === 'ready' || res.status === 'waiting_partner') {
    await reDecryptRenderedMessages();
  } else if (res.status === 'needs_setup' || res.status === 'needs_unlock') {
    // Only auto-prompt once the welcome gate is dismissed or after short delay
    const welcomeGate = document.getElementById('welcomeGateOverlay');
    const isWelcomeOpen = welcomeGate && welcomeGate.style.display !== 'none';
    if (isWelcomeOpen) {
      const enterBtn = document.getElementById('enterChatBtn');
      const openAfterEnter = () => {
        setTimeout(() => {
          if (currentE2EEMode === 'needs_setup' || currentE2EEMode === 'needs_unlock') {
            openE2EEModal();
          }
        }, 500);
      };
      if (enterBtn) enterBtn.addEventListener('click', openAfterEnter, { once: true });
    } else {
      setTimeout(() => openE2EEModal(), 450);
    }
  }
}

async function onPartnerE2EEUpdated(data) {
  if (!data || !data.e2eePublicKey || !window.E2EE) return;
  if (partner) {
    partner.e2eePublicKey = data.e2eePublicKey;
    localStorage.setItem('cached_partner', JSON.stringify(partner));
  }
  const res = await window.E2EE.updatePartnerPublicKey(data.userId || partner?._id, data.e2eePublicKey);
  if (res.ready) {
    currentE2EEMode = 'ready';
    await reDecryptRenderedMessages();
    await syncNativePushBridge();
    UI.showToast('End-to-End Encryption active 🔐', 'success', 2500);
    if (document.getElementById('e2eeModal')?.style.display === 'flex') {
      renderE2EEModalState();
    }
  }
}

function setupE2EEUI() {
  const menuBtn = document.getElementById('e2eeMenuBtn');
  const modal = document.getElementById('e2eeModal');
  const closeBtn = document.getElementById('e2eeModalClose');
  const submitBtn = document.getElementById('e2eePassphraseSubmitBtn');
  const passInput = document.getElementById('e2eePassphraseInput');
  const confirmInput = document.getElementById('e2eePassphraseConfirm');
  const errEl = document.getElementById('e2eePassphraseError');
  const revokeBtn = document.getElementById('e2eeRevokeSessionsBtn');

  menuBtn?.addEventListener('click', () => {
    settingsDropdown.style.display = 'none';
    settingsBtn.classList.remove('active');
    document.body.classList.remove('menu-open');
    openE2EEModal();
  });

  const closeModal = () => {
    if (modal) modal.style.display = 'none';
  };
  closeBtn?.addEventListener('click', closeModal);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  submitBtn?.addEventListener('click', async () => {
    const pass = (passInput?.value || '').trim();
    const confirm = (confirmInput?.value || '').trim();
    if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }

    if (pass.length < 4) {
      if (errEl) { errEl.textContent = 'Passphrase must be at least 4 characters.'; errEl.style.display = 'block'; }
      return;
    }

    if (currentE2EEMode === 'needs_setup' && pass !== confirm) {
      if (errEl) { errEl.textContent = 'Passphrases do not match.'; errEl.style.display = 'block'; }
      return;
    }

    submitBtn.disabled = true;
    try {
      let res;
      if (currentE2EEMode === 'needs_setup') {
        res = await window.E2EE.setupNewKeys(pass, currentUser, partner, getAuthHeaders);
        UI.showToast('Encryption enabled 🔐', 'success', 2500);
      } else {
        res = await window.E2EE.unlockExistingKeys(pass, currentUser, partner);
        UI.showToast('Messages unlocked 🔓', 'success', 2500);
      }
      currentE2EEMode = res.status;
      await reDecryptRenderedMessages();
      await syncNativePushBridge();
      closeModal();
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message || 'Encryption error';
        errEl.style.display = 'block';
      }
    } finally {
      submitBtn.disabled = false;
    }
  });

  revokeBtn?.addEventListener('click', async () => {
    revokeBtn.disabled = true;
    try {
      const res = await fetch('/api/auth/revoke-sessions', {
        method: 'POST',
        credentials: 'include',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed');
      if (data.token) localStorage.setItem('chatToken', data.token);
      await syncNativePushBridge();
      UI.showToast('All other devices logged out 🛡️', 'success', 3000);
    } catch (err) {
      UI.showToast(err.message || 'Failed to revoke sessions', 'error');
    } finally {
      revokeBtn.disabled = false;
    }
  });
}

// ─── Expose to window ─────────────────────────────────────────────

window.selectConversation = selectConversation;

window.Chat = {
  onReceiveMessage,
  updateMessageStatus,
  updatePartnerInfo,
  setPartnerOnline,
  showTyping,
  hideTyping,
  onReconnect,
  selectConversation,
  updateMessageReactions,
  onMessageDeleted,
  onThemeUpdated,
  onPartnerE2EEUpdated,
  getPartner: () => partner,
  getCurrentUser: () => currentUser,
};

// ─── Start ────────────────────────────────────────────────────────
init();

// Request live partner status from socket immediately after initialization
if (window.ChatSocket && window.ChatSocket.requestPartnerStatus) {
  window.ChatSocket.requestPartnerStatus();
}
