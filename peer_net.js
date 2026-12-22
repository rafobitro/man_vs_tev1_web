// WebRTC Peer-to-Peer multiplayer transport for man_vs_tev1 (via PeerJS).
// Works directly from static hosting (GitHub Pages) with zero backend server.
(function () {
  "use strict";

  const ROLE_NONE = 0;
  const ROLE_HOST = 1;
  const ROLE_CLIENT = 2;

  const STATE_DISCONNECTED = 0;
  const STATE_CONNECTING = 1;
  const STATE_CONNECTED = 2;
  const STATE_ERROR = 3;

  const PEER_PREFIX = "man-vs-tev1-v1-";

  let peer = null;
  let conn = null;
  let currentRole = ROLE_NONE;
  let currentRoom = "";
  let uiHooks = null;

  function randomCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let out = "MVT-";
    for (let i = 0; i < 4; i++) {
      out += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return out;
  }

  function normalizeCode(raw) {
    return String(raw || "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9-]/g, "");
  }

  function setNativeState(role, state, status, room) {
    currentRole = role;
    if (typeof room === "string") currentRoom = room;
    if (window.Module && typeof Module.ccall === "function") {
      try {
        Module.ccall(
          "wasm_net_set_state",
          null,
          ["number", "number", "string", "string"],
          [role, state, status || "", currentRoom || ""]
        );
      } catch (e) {
        // Module may not be initialized yet.
      }
    }
    if (uiHooks && uiHooks.onStatus) {
      uiHooks.onStatus({ role, state, status: status || "", room: currentRoom || "" });
    }
  }

  function deliverPacket(data) {
    if (!window.Module || !Module._malloc || !Module._wasm_net_on_packet) return;
    let bytes = null;
    if (data instanceof Uint8Array) {
      bytes = data;
    } else if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
      return;
    }
    if (bytes.byteLength < 5) return;
    const ptr = Module._malloc(bytes.byteLength);
    if (!ptr) return;
    Module.HEAPU8.set(bytes, ptr);
    try {
      Module._wasm_net_on_packet(ptr, bytes.byteLength);
    } finally {
      Module._free(ptr);
    }
  }

  function makePeer(id) {
    if (typeof window.Peer !== "function") {
      throw new Error("PeerJS library failed to load (check internet/adblocker).");
    }
    const opts = {
      debug: 0,
      config: {
        iceServers: [
          { urls: "stun:stun.l.google.com:19302" },
          { urls: "stun:stun1.l.google.com:19302" },
          { urls: "stun:global.stun.twilio.com:3478" },
        ],
      },
    };
    return id ? new window.Peer(id, opts) : new window.Peer(opts);
  }

  function wireConnection(c, role) {
    if (conn && conn !== c) {
      try { conn.close(); } catch (e) {}
    }
    conn = c;

    c.on("open", () => {
      const label = role === ROLE_HOST ? "P2 CONNECTED" : "CONNECTED TO HOST";
      setNativeState(role, STATE_CONNECTED, label, currentRoom);
      if (uiHooks && uiHooks.onConnected) uiHooks.onConnected(role, currentRoom);
    });

    c.on("data", (data) => {
      deliverPacket(data);
    });

    c.on("close", () => {
      if (conn === c) {
        conn = null;
        setNativeState(role, STATE_DISCONNECTED, "OPPONENT DISCONNECTED", currentRoom);
      }
    });

    c.on("error", (err) => {
      setNativeState(role, STATE_ERROR, "CONN ERR: " + (err && err.message ? err.message : err), currentRoom);
    });
  }

  function disconnect() {
    if (conn) {
      try { conn.close(); } catch (e) {}
      conn = null;
    }
    if (peer) {
      try { peer.destroy(); } catch (e) {}
      peer = null;
    }
    currentRole = ROLE_NONE;
    currentRoom = "";
    setNativeState(ROLE_NONE, STATE_DISCONNECTED, "OFFLINE", "");
  }

  function host() {
    disconnect();
    const code = randomCode();
    currentRoom = code;
    currentRole = ROLE_HOST;
    setNativeState(ROLE_HOST, STATE_CONNECTING, "OPENING ROOM...", code);

    try {
      peer = makePeer(PEER_PREFIX + code);
    } catch (e) {
      setNativeState(ROLE_HOST, STATE_ERROR, e.message || String(e), code);
      return;
    }

    peer.on("open", () => {
      setNativeState(ROLE_HOST, STATE_CONNECTING, "WAITING FOR P2...", code);
    });

    peer.on("connection", (incoming) => {
      if (conn && conn.open) {
        try { incoming.close(); } catch (e) {}
        return;
      }
      wireConnection(incoming, ROLE_HOST);
    });

    peer.on("error", (err) => {
      if (err && err.type === "unavailable-id") {
        // Rare collision: retry with a new room code.
        setTimeout(host, 150);
        return;
      }
      setNativeState(ROLE_HOST, STATE_ERROR, "PEER ERR: " + (err && err.type ? err.type : err), code);
    });
  }

  function join(rawCode) {
    const code = normalizeCode(rawCode);
    if (!code) {
      setNativeState(ROLE_CLIENT, STATE_ERROR, "ENTER A ROOM CODE", "");
      return;
    }
    disconnect();
    currentRoom = code;
    currentRole = ROLE_CLIENT;
    setNativeState(ROLE_CLIENT, STATE_CONNECTING, "JOINING " + code + "...", code);

    try {
      peer = makePeer(undefined);
    } catch (e) {
      setNativeState(ROLE_CLIENT, STATE_ERROR, e.message || String(e), code);
      return;
    }

    peer.on("open", () => {
      const targetId = PEER_PREFIX + code;
      const c = peer.connect(targetId, {
        reliable: false,
        serialization: "binary",
      });
      wireConnection(c, ROLE_CLIENT);
    });

    peer.on("error", (err) => {
      setNativeState(ROLE_CLIENT, STATE_ERROR, "JOIN ERR: " + (err && err.type ? err.type : err), code);
    });
  }

  function sendBytes(uint8View) {
    if (!conn || !conn.open) return false;
    try {
      // Copy slice out of WASM HEAP before sending so memory growth never detaches it.
      const copy = new Uint8Array(uint8View.byteLength);
      copy.set(uint8View);
      conn.send(copy);
      return true;
    } catch (e) {
      return false;
    }
  }

  window.RafNet = {
    host,
    join,
    disconnect,
    sendBytes,
    normalizeCode,
    setUiHooks(hooks) { uiHooks = hooks; },
    onModeChanged(modeId) {
      if (uiHooks && uiHooks.onModeChanged) uiHooks.onModeChanged(modeId);
    },
    getState() {
      return {
        role: currentRole,
        room: currentRoom,
        connected: !!(conn && conn.open),
      };
    },
  };
})();
