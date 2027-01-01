mergeInto(LibraryManager.library, {
  GameHubBridge_Init: function (gameObjectNamePtr) {
    var gameObjectName = UTF8ToString(gameObjectNamePtr);
    window.__gameHubUnityReceiver = gameObjectName;

    // Unity mode turns OFF the SDK's automatic wiring detection, and its automatic acks.
    //
    // Below, this file subscribes to gamehub:audio:set, gamehub:screen:set and the rest on the game's
    // behalf, unconditionally — it has to, it cannot know what the C# will want. If the SDK
    // inferred "the game handles mute" from those subscriptions, EVERY Unity build would look
    // compliant, including one whose C# ignores the platform's volume button completely. So
    // GameHubBridge.cs looks at its own event subscriptions and reports the truth, through
    // GameHubBridge_ReportWiring and GameHubBridge_Ack.
    //
    // It has to be done in BOTH branches. The WebGL template loads gamehub-sdk.js in <head>,
    // so in a real build window.GameHubBridge is nearly always already here and the create()
    // below never runs — which left every Unity build in auto-wiring mode, quietly reporting
    // that it implemented everything.
    //
    // And it has to happen BEFORE the subscriptions below, or they are what gets counted.
    if (!window.GameHubBridge && window.GameHubSDK) {
      window.GameHubBridge = window.GameHubSDK.create({
        capabilities: { challenge: true, pocketConsole: true, fullscreen: true, mute: true, leaderboard: true },
        engine: "unity",
      });
    } else if (window.GameHubBridge && window.GameHubBridge.setEngine) {
      window.GameHubBridge.setEngine("unity");
    }

    window.__gameHubUnitySend = function (method, payload) {
      try {
        if (!window.__gameHubUnityReceiver || typeof SendMessage !== "function") return;
        SendMessage(window.__gameHubUnityReceiver, method, JSON.stringify(payload || {}));
      } catch (err) {
        console.warn("[GameHubUnity] SendMessage failed", err);
      }
    };

    if (window.GameHubBridge && !window.__gameHubUnityHandlersInstalled) {
      window.__gameHubUnityHandlersInstalled = true;
      if (window.GameHubBridge.onContext) window.GameHubBridge.onContext(function (payload) {
        window.__gameHubUnitySend("OnGameHubContext", payload);
      });
      // The connection acknowledgment. Feature-guarded because gamehub-sdk.js is loaded from
      // the platform at run time while this file is compiled into the build: a game built
      // against a newer package can find itself running against an older SDK that has no
      // onConnection, and an unguarded call there would throw inside Init and take every
      // subscription below it with it.
      if (window.GameHubBridge.onConnection) window.GameHubBridge.onConnection(function (payload) {
        window.__gameHubUnitySend("OnGameHubConnection", payload);
      });
      window.GameHubBridge.on("gamehub:audio:set", function (payload) {
        window.__gameHubUnitySend("OnGameHubMuted", payload);
      });
      window.GameHubBridge.on("gamehub:screen:set", function (payload) {
        window.__gameHubUnitySend("OnGameHubFullscreen", payload);
      });
      // The player left during play, and where focus is. Absent on an SDK older than 2.6.0.
      if (window.GameHubBridge.onPause) window.GameHubBridge.onPause(function (payload) {
        window.__gameHubUnitySend("OnGameHubPause", payload);
      });
      if (window.GameHubBridge.onFocusChange) window.GameHubBridge.onFocusChange(function (payload) {
        window.__gameHubUnitySend("OnGameHubFocus", payload);
      });
      window.GameHubBridge.on("gamehub:user:state", function (payload) {
        window.__gameHubUnitySend("OnGameHubUserState", payload);
      });
      window.GameHubBridge.on("gamehub:wallet:state", function (payload) {
        window.__gameHubUnitySend("OnGameHubWalletState", payload);
      });
      window.GameHubBridge.on("gamehub:wallet:error", function (payload) {
        window.__gameHubUnitySend("OnGameHubWalletError", payload);
      });
      window.GameHubBridge.challenge.onStart(function (payload) {
        window.__gameHubUnitySend("OnGameHubChallengeStart", payload);
      });
      window.GameHubBridge.challenge.onLeaderboard(function (payload) {
        window.__gameHubUnitySend("OnGameHubChallengeLeaderboard", payload);
      });
      window.GameHubBridge.challenge.onEnd(function (payload) {
        window.__gameHubUnitySend("OnGameHubChallengeEnd", payload);
      });
      window.GameHubBridge.pocket.onInput(function (payload) {
        window.__gameHubUnitySend("OnGameHubPocketInput", payload);
      });
      // Absent when the page carries an older gamehub-sdk.js than this package.
      if (window.GameHubBridge.pocket.onMotion) window.GameHubBridge.pocket.onMotion(function (payload) {
        window.__gameHubUnitySend("OnGameHubPocketMotion", payload);
      });
      window.GameHubBridge.pocket.onPlayerJoined(function (payload) {
        window.__gameHubUnitySend("OnGameHubPocketPlayerJoined", payload);
      });
      window.GameHubBridge.pocket.onPlayerReconnected(function (payload) {
        window.__gameHubUnitySend("OnGameHubPocketPlayerReconnected", payload);
      });
      window.GameHubBridge.pocket.onPlayerLeft(function (payload) {
        window.__gameHubUnitySend("OnGameHubPocketPlayerLeft", payload);
      });
      // How phones join, for the game's own lobby (4.9.0). Absent on an SDK older than 2.8.0.
      if (window.GameHubBridge.pocket.onRoom) window.GameHubBridge.pocket.onRoom(function (payload) {
        window.__gameHubUnitySend("OnGameHubPocketRoom", payload);
      });
      // Phones in control, or on-screen controls back. Absent on an SDK older than 2.6.0.
      if (window.GameHubBridge.pocket.onControlMode) window.GameHubBridge.pocket.onControlMode(function (payload) {
        window.__gameHubUnitySend("OnGameHubControlMode", payload);
      });
      // One save per phone player (4.8.0): the seat's whole map goes to C#, which keeps a copy,
      // so reading a key in Update() never crosses into JS.
      if (window.GameHubBridge.pocket.onPlayerData) window.GameHubBridge.pocket.onPlayerData(function (payload) {
        var save = window.GameHubBridge.pocket.playerData(payload.playerSlot);
        window.__gameHubUnitySend("OnGameHubPocketPlayerData", { playerSlot: payload.playerSlot, signedIn: !!payload.signedIn, data: save.getAll() });
      });
      if (window.GameHubBridge.leaderboard && window.GameHubBridge.leaderboard.onSharing) window.GameHubBridge.leaderboard.onSharing(function (payload) {
        window.__gameHubUnitySend("OnGameHubLeaderboardSharing", payload);
      });
      // Save data. The whole map is pushed to C#, which keeps its own copy — so a
      // game reading a save key in Update() never crosses the JS boundary, and we
      // never have to malloc a string back into Unity on every read.
      window.GameHubBridge.on("gamehub:data:state", function (payload) {
        window.__gameHubUnitySend("OnGameHubDataState", payload);
      });
      window.GameHubBridge.on("gamehub:data:error", function (payload) {
        window.__gameHubUnitySend("OnGameHubDataError", payload);
      });
      // Ads are a platform overlay. Unity just gets told when one starts and how it
      // ended; it never renders or times the ad itself.
      window.GameHubBridge.on("gamehub:ad:state", function (payload) {
        window.__gameHubUnitySend("OnGameHubAdState", payload);
      });
      window.GameHubBridge.on("gamehub:ad:break-result", function (payload) {
        window.__gameHubUnitySend("OnGameHubAdBreakResult", payload);
      });
      window.GameHubBridge.on("gamehub:auth:changed", function (payload) {
        window.__gameHubUnitySend("OnGameHubAuthChanged", payload);
      });

      // The save is requested by the SDK itself, from setEngine("unity") / create({engine}) —
      // see _askForSave in gamehub-sdk.js. It deliberately does NOT happen here: this file is
      // compiled into the WebGL build and cannot change without a rebuild, whereas the SDK is
      // loaded from the platform's origin at run time, so putting it there fixes builds that
      // already exist.
    }
  },

  GameHubBridge_ShowRewardedAd: function (jsonPtr) {
    var payload = {};
    try { payload = JSON.parse(UTF8ToString(jsonPtr) || "{}"); } catch (_) {}
    if (window.GameHubBridge && window.GameHubBridge.ads) {
      window.GameHubBridge.ads.showRewarded(payload);
    }
  },

  GameHubBridge_DataSetItem: function (keyPtr, valuePtr) {
    var key = UTF8ToString(keyPtr);
    var value = UTF8ToString(valuePtr);
    window.GameHubBridge && window.GameHubBridge.data && window.GameHubBridge.data.setItem(key, value);
  },

  GameHubBridge_DataRemoveItem: function (keyPtr) {
    var key = UTF8ToString(keyPtr);
    window.GameHubBridge && window.GameHubBridge.data && window.GameHubBridge.data.removeItem(key);
  },

  GameHubBridge_DataClear: function () {
    window.GameHubBridge && window.GameHubBridge.data && window.GameHubBridge.data.clear();
  },

  GameHubBridge_DataFlush: function () {
    window.GameHubBridge && window.GameHubBridge.data && window.GameHubBridge.data.flush();
  },

  GameHubBridge_PocketDataSetItem: function (slot, keyPtr, valuePtr) {
    var pocket = window.GameHubBridge && window.GameHubBridge.pocket;
    if (pocket && pocket.playerData) pocket.playerData(slot).setItem(UTF8ToString(keyPtr), UTF8ToString(valuePtr));
  },

  GameHubBridge_PocketDataRemoveItem: function (slot, keyPtr) {
    var pocket = window.GameHubBridge && window.GameHubBridge.pocket;
    if (pocket && pocket.playerData) pocket.playerData(slot).removeItem(UTF8ToString(keyPtr));
  },

  GameHubBridge_PocketDataFlush: function (slot) {
    var pocket = window.GameHubBridge && window.GameHubBridge.pocket;
    if (pocket && pocket.playerData) pocket.playerData(slot).flush();
  },

  GameHubBridge_Emit: function (eventNamePtr, jsonPtr) {
    var eventName = UTF8ToString(eventNamePtr);
    var payload = {};
    try { payload = JSON.parse(UTF8ToString(jsonPtr) || "{}"); } catch (_) {}
    window.GameHubBridge && window.GameHubBridge.emit(eventName, payload);
  },

  GameHubBridge_Log: function (levelPtr, messagePtr, jsonPtr) {
    var level = UTF8ToString(levelPtr);
    var message = UTF8ToString(messagePtr);
    var json = jsonPtr ? UTF8ToString(jsonPtr) : "{}";
    var data = {};
    try { data = JSON.parse(json || "{}"); } catch (_) {}
    window.GameHubBridge && window.GameHubBridge.log(level, message, data);
  },

  GameHubBridge_RequestFullscreen: function (orientationPtr) {
    var orientation = UTF8ToString(orientationPtr || 0) || "auto";
    window.GameHubBridge && window.GameHubBridge.requestPlatformFullscreen(orientation);
  },

  GameHubBridge_RequestLogin: function (reasonPtr) {
    var reason = UTF8ToString(reasonPtr || 0) || "game";
    window.GameHubBridge && window.GameHubBridge.requestLogin && window.GameHubBridge.requestLogin(reason);
  },

  GameHubBridge_SetMuted: function (muted) {
    window.GameHubBridge && window.GameHubBridge.setMuted(!!muted);
  },

  /** Real play started or stopped, so the SDK knows when leaving the page should pause it. */
  GameHubBridge_SetPlaying: function (playing, pauseOnBlur) {
    if (!window.GameHubBridge || !window.GameHubBridge.setPlaying) return;
    window.GameHubBridge.setPlaying(!!playing, { pauseOnBlur: !!pauseOnBlur });
  },

  /**
   * C# answering for a platform message this file handed it.
   *
   * The handlers above subscribe to gamehub:audio:set and gamehub:screen:set unconditionally, so the SDK
   * cannot tell from JavaScript whether the GAME is listening — only C# knows that. It parks
   * the message id and waits for this call. See UNITY_ACKS in the SDK.
   */
  GameHubBridge_Ack: function (eventPtr, handled) {
    var eventName = UTF8ToString(eventPtr);
    if (!window.GameHubBridge || !window.GameHubBridge.ackEvent) return;
    window.GameHubBridge.ackEvent(eventName, !!handled);
  },

  /** C# declaring which devices the game is built for. Only ever restricts this game. */
  GameHubBridge_DeclareDevices: function (jsonPtr) {
    if (!window.GameHubBridge || !window.GameHubBridge.device) return;
    try {
      window.GameHubBridge.device.supports(JSON.parse(UTF8ToString(jsonPtr)));
    } catch (err) {
      console.warn("[GameHubUnity] DeclareDeviceSupport failed", err);
    }
  },

  /** C# telling us what its game actually subscribed to. See engine:"unity" above. */
  GameHubBridge_ReportWiring: function (jsonPtr) {
    if (!window.GameHubBridge || !window.GameHubBridge.setWiring) return;
    try {
      window.GameHubBridge.setWiring(JSON.parse(UTF8ToString(jsonPtr)));
    } catch (err) {
      console.warn("[GameHubUnity] bad wiring report", err);
    }
  },

  GameHubBridge_ChallengeReady: function (jsonPtr) {
    var payload = JSON.parse(UTF8ToString(jsonPtr) || "{}");
    window.GameHubBridge && window.GameHubBridge.challenge.ready(payload);
  },

  GameHubBridge_ChallengeState: function (jsonPtr) {
    var payload = JSON.parse(UTF8ToString(jsonPtr) || "{}");
    window.GameHubBridge && window.GameHubBridge.challenge.updateState(payload);
  },

  GameHubBridge_ChallengeResult: function (jsonPtr) {
    var payload = JSON.parse(UTF8ToString(jsonPtr) || "{}");
    window.GameHubBridge && window.GameHubBridge.challenge.submitResult(payload);
  },

  GameHubBridge_PocketReady: function (jsonPtr) {
    var payload = JSON.parse(UTF8ToString(jsonPtr) || "{}");
    window.GameHubBridge && window.GameHubBridge.pocket.ready(payload);
  },

  GameHubBridge_PocketSchema: function (jsonPtr) {
    var payload = JSON.parse(UTF8ToString(jsonPtr) || "{}");
    window.GameHubBridge && window.GameHubBridge.pocket.setControllerSchema(payload);
  },

  /**
   * Move a phone to a screen the controller declared.
   *
   * C# hands the whole call over as one JSON string, the same way PocketSchema does, because
   * JsonUtility cannot serialise the dictionaries a game's `data` will contain — so building the
   * envelope in C# and parsing it here is the only shape that works on this side.
   *
   * `slot: null` means every seat; a number means that seat alone.
   */
  GameHubBridge_PocketState: function (jsonPtr) {
    var payload = JSON.parse(UTF8ToString(jsonPtr) || "{}");
    if (!window.GameHubBridge || !window.GameHubBridge.pocket) return;
    if (payload.slot === null || payload.slot === undefined) {
      window.GameHubBridge.pocket.setState(payload.screen, payload.data);
    } else {
      window.GameHubBridge.pocket.setSeatState(payload.slot, payload.screen, payload.data);
    }
  },

  /** Slot 0 means every phone. */
  GameHubBridge_PocketVibrate: function (slot, ms) {
    var pocket = window.GameHubBridge && window.GameHubBridge.pocket;
    if (!pocket || !pocket.vibrate) return;
    if (slot > 0) pocket.vibrateSeat(slot, ms);
    else pocket.vibrate(ms);
  },

  GameHubBridge_LeaderboardDefine: function (jsonPtr) {
    var payload = JSON.parse(UTF8ToString(jsonPtr) || "{}");
    window.GameHubBridge && window.GameHubBridge.leaderboard && window.GameHubBridge.leaderboard.define(payload);
  },

  GameHubBridge_LeaderboardScore: function (jsonPtr) {
    var payload = JSON.parse(UTF8ToString(jsonPtr) || "{}");
    window.GameHubBridge && window.GameHubBridge.leaderboard && window.GameHubBridge.leaderboard.submitScore(payload);
  },

  // ---- Casino ---------------------------------------------------------------
  //
  // The three casino calls return promises in JS, and C# cannot await one. So each result is
  // sent back the same way every other inbound message is — through SendMessage — and C# raises
  // an event. The roundKey travels in the payload, which is what lets a game match a result to
  // the round it sent.
  //
  // A game still cannot report an outcome. There is no jslib function that sends one, for the
  // same reason there is no such SDK method: the server rolls, and the game renders a result
  // that has already happened.
  GameHubBridge_CasinoRound: function (jsonPtr) {
    var payload = JSON.parse(UTF8ToString(jsonPtr) || "{}");
    if (!window.GameHubBridge || !window.GameHubBridge.casino) return;
    window.GameHubBridge.casino.round(payload).then(function (result) {
      window.__gameHubUnitySend("OnGameHubCasinoResult", result);
    });
  },

  GameHubBridge_CasinoSeed: function () {
    if (!window.GameHubBridge || !window.GameHubBridge.casino) return;
    window.GameHubBridge.casino.seed().then(function (result) {
      window.__gameHubUnitySend("OnGameHubCasinoResult", result);
    });
  },

  GameHubBridge_CasinoRotateSeed: function (seedPtr) {
    if (!window.GameHubBridge || !window.GameHubBridge.casino) return;
    var clientSeed = UTF8ToString(seedPtr) || null;
    window.GameHubBridge.casino.rotateSeed(clientSeed).then(function (result) {
      window.__gameHubUnitySend("OnGameHubCasinoResult", result);
    });
  },
});
