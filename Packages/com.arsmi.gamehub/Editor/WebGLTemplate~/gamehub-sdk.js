(function () {
  "use strict";

  var BRIDGE_INIT = "gamehub:bridge:init";
  var BRIDGE_READY = "gamehub:bridge:ready";
  var BRIDGE_EVENT = "gamehub:bridge:event";
  var BRIDGE_LOG = "gamehub:bridge:log";
  var ACK = "gamehub:ack";
  var CONNECTION = "gamehub:connection:state";

  /**
   * How long to wait for gamehub:bridge:init before telling the game it is standalone.
   *
   * The host posts init from the iframe's load handler, so in production it lands within a
   * few milliseconds of this file running. The wait is long enough that a busy main thread —
   * a Unity build decompressing its wasm is the worst case — cannot make a connected game
   * look standalone, and short enough that a game opened from disk is not left staring at a
   * spinner. It is a deadline, not a verdict: a host that answers afterwards still connects.
   */
  var STANDALONE_AFTER_MS = 1500;

  /**
   * This SDK's version. Kept identical to packages/sdk/protocol/manifest.mjs by sdk:check, which
   * fails the build if the two disagree.
   *
   * It has to mean something, and until 1.0.0 it did not: every SDK ever shipped reported
   * "0.1.0", including builds from before the platform could ask a game what it implements.
   * A game arrived claiming the same version as the SDK it was four protocol changes behind,
   * so the one field that could have named the problem said nothing at all.
   *
   * So 0.1.0 now means exactly one thing — old enough to predate the checks — and every
   * version from here is compared against the platform's own at handshake. Bump it whenever
   * the wire protocol changes.
   */
  var SDK_VERSION = "2.8.0";

  /**
   * The wire protocol this SDK speaks, and the only number that answers whether a game and
   * the platform can actually talk. SDK_VERSION cannot: the web package is on 2.x and the
   * Unity package on 4.x for UPM reasons, so two games on the same protocol report different
   * versions. Pinned to manifest.mjs by sdk:check, like SDK_VERSION above.
   */
  var PROTOCOL = 2;

  // ---- Acknowledgements ----------------------------------------------------
  //
  // Every message that carries an `id` gets one back. It is a receipt, and it answers the
  // one question neither side can otherwise ask: did you actually do anything with that?
  //
  // Delivery is not the interesting part — postMessage does not lose messages. `handled` is.
  // The platform can watch what a game SENDS, but a game *receiving* gamehub:audio:set and honouring
  // it produces no traffic at all, so from outside, a game that mutes itself and a game that
  // ignores the volume button look identical. The ack is the game's own code path answering
  // for itself.

  /**
   * Which subscriptions count as handling a given inbound message.
   *
   * A game handles mute by calling onMute(), which subscribes to gamehub:audio:muted — NOT to
   * gamehub:audio:set, which the SDK itself consumes. Counting handlers on gamehub:audio:set alone would report
   * "unhandled" for a game that handles mute perfectly.
   */
  var ACK_PROOF = {
    "gamehub:audio:set": ["gamehub:audio:set", "gamehub:audio:muted"],
    "gamehub:screen:set": ["gamehub:screen:set"],
    "gamehub:data:state": ["gamehub:data:state", "gamehub:data:changed"],
    "gamehub:user:state": ["gamehub:user:state"],
    "gamehub:wallet:state": ["gamehub:wallet:state", "gamehub:wallet:changed"],
    "gamehub:ad:state": ["gamehub:ad:state", "gamehub:ad:finished"],
    "gamehub:pocket:player_data": ["gamehub:pocket:player_data", "gamehub:pocket:player_data_changed"],
  };

  /**
   * The messages Unity answers for itself, from C#.
   *
   * GameHubBridge.jslib subscribes to these on the game's behalf whether or not the C# does
   * anything with them — it has to, it cannot know what the game will want. So a JS-side ack
   * would answer "handled" for every Unity build ever made, including one that ignores the
   * platform's volume button entirely. GameHubBridge.cs looks at its own event subscriptions
   * and answers honestly through ackEvent().
   */
  var UNITY_ACKS = { "gamehub:audio:set": true, "gamehub:screen:set": true };

  /**
   * Events a game is not allowed to send, ever.
   *
   * Two kinds live here.
   *
   * The wallet ones: a game may READ its player's Flux balance and SPEND from it, and may never
   * add to it. Flux is real currency — it is bought, or granted by the platform for watching a
   * platform ad. A game earning it would be a game printing money. Deleting wallet.set() from
   * the API below is not enough on its own, because emit() is a generic escape hatch and
   * `sdk.emit("gamehub:wallet:set", { fluxCoins: 1e9 })` is one line. So the refusal lives here,
   * at the only door out of the iframe.
   *
   * The achievement ones: the platform no longer has achievements at all. A game built against
   * the old SDK still calls these, and it deserves to be told so — in its own console, by name —
   * rather than emitting into a void for ever and wondering why nothing shows up.
   *
   * The platform rejects all of these too. This is the half that says why.
   */
  var FORBIDDEN_EMITS = {
    "gamehub:wallet:set": "A game cannot increase Flux Coins. Read with wallet.get(), take with wallet.spend().",
    "gamehub:wallet:add": "A game cannot increase Flux Coins. Read with wallet.get(), take with wallet.spend().",
    "gamehub:wallet:earn": "A game cannot increase Flux Coins. Read with wallet.get(), take with wallet.spend().",
    "gamehub:achievements:manifest": "The platform no longer has achievements. Track them inside your own game.",
    "gamehub:achievement:progress": "The platform no longer has achievements. Track them inside your own game.",
    // A casino round is answered BY the platform, never announced TO it. If a game could send a
    // result, it could send itself a win — which is the entire thing the casino design exists to
    // prevent. Sending a bet is how you play; sending a result is how you would cheat.
    "gamehub:casino:result": "A game cannot report its own casino result. Send a bet with casino.round() and the server will roll.",
  };

  function isObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  /** a < b, comparing dotted numeric versions. Missing parts count as 0. */
  function olderThan(a, b) {
    var left = String(a || "0").split(".");
    var right = String(b || "0").split(".");
    for (var i = 0; i < Math.max(left.length, right.length); i++) {
      var l = parseInt(left[i], 10) || 0;
      var r = parseInt(right[i], 10) || 0;
      if (l !== r) return l < r;
    }
    return false;
  }

  var DEVICE_TYPES = { mobile: true, tablet: true, desktop: true };

  /**
   * A rough device guess, for when there is no platform to ask.
   *
   * This is NOT the platform's detector, and it deliberately is not as good. The real one is
   * packages/sdk/tools/deviceProfile.ts, which the host runs and sends down at handshake — it
   * handles cases this cannot, most importantly an iPad reporting itself as a Mac.
   *
   * This one exists so that a game opened from disk, or run under the local test harness, gets
   * a usable answer instead of null — because a game handed null will go and sniff the user
   * agent itself, which is the whole problem this feature removes.
   *
   * It can never contradict the platform: it only runs when there is no platform, and anything
   * it produces is labelled source:"local". Do not make the host call this.
   */
  /**
   * Which way the frame is: "portrait" or "landscape".
   *
   * A guess, made from whatever the environment answers, and replaced by the platform's own at
   * handshake. It exists for the same reason guessDevice() does: a game asking which way it is
   * being held and getting undefined has to write a guard, and every game would write the same
   * one. A frame with no measurable size is called landscape, which is what a desktop browser
   * and a headless context both are.
   */
  function guessOrientation() {
    try {
      if (typeof window === "undefined") return "landscape";
      if (typeof window.matchMedia === "function") {
        var mq = window.matchMedia("(orientation: portrait)");
        if (mq && typeof mq.matches === "boolean") return mq.matches ? "portrait" : "landscape";
      }
      var w = Number(window.innerWidth) || 0;
      var h = Number(window.innerHeight) || 0;
      if (w && h) return h > w ? "portrait" : "landscape";
    } catch (_e) { /* a context that answers nothing is a landscape one */ }
    return "landscape";
  }

  function readOrientation(value) {
    return value === "portrait" || value === "landscape" ? value : null;
  }

  function guessDevice() {
    var nav = typeof navigator !== "undefined" ? navigator : null;
    var ua = nav && nav.userAgent ? String(nav.userAgent) : "";
    var touchPoints = nav && nav.maxTouchPoints ? Number(nav.maxTouchPoints) : 0;
    var mq = function (query) {
      try {
        return typeof window !== "undefined" && typeof window.matchMedia === "function"
          ? !!window.matchMedia(query).matches
          : false;
      } catch (_e) { return false; }
    };
    var coarse = mq("(any-pointer: coarse)");
    var fine = mq("(any-pointer: fine)");
    var touch = touchPoints > 0 || coarse;
    var shortSide = 1080;
    if (typeof window !== "undefined" && window.innerWidth) {
      shortSide = Math.min(window.innerWidth, window.innerHeight || window.innerWidth);
    }

    // "Macintosh" only. Every iOS user agent contains "like Mac OS X", so matching that phrase
    // would make an iPhone look like a touchscreen Mac — which is to say, an iPad.
    var type = "desktop";
    if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && touchPoints > 1)) type = "tablet";
    else if (/Android/i.test(ua)) type = /Mobile/i.test(ua) ? "mobile" : "tablet";
    else if (/iPhone|iPod/i.test(ua)) type = "mobile";
    else if (touch && !fine) type = shortSide >= 768 ? "tablet" : "mobile";

    return {
      type: type,
      input: {
        touch: touch,
        keyboard: type === "desktop" || (touch && fine),
        mouse: fine || (!touch && type === "desktop"),
        gamepad: false,
      },
      source: "local",
    };
  }

  /** The host's device object, validated. Returns null when there is nothing usable in it. */
  function readHostDevice(raw) {
    if (!isObject(raw)) return null;
    var type = String(raw.type || "");
    if (!DEVICE_TYPES[type]) return null;
    var input = isObject(raw.input) ? raw.input : {};
    return {
      type: type,
      input: {
        touch: !!input.touch,
        keyboard: !!input.keyboard,
        mouse: !!input.mouse,
        gamepad: !!input.gamepad,
      },
      source: "platform",
    };
  }

  /** See pocket.trackMotion. */
  function createMotionTrack(sdk, options) {
    var now = (options && options.now) || function () {
      return typeof performance !== "undefined" ? performance.now() : Date.now();
    };
    var seats = {};

    sdk.on("gamehub:pocket:motion", function (m) {
      var seat = seats[m.playerSlot] || (seats[m.playerSlot] = { list: [], offset: null, gap: 16 });
      var last = seat.list[seat.list.length - 1];
      if (last && m.at <= last.at) seat.list.length = 0; // the phone reloaded: a new clock
      else if (last && m.at - last.at < 100) seat.gap += (m.at - last.at - seat.gap) * 0.1;
      // The phone's clock against ours. The quickest delivery is the truest, so jump to a quicker
      // one, but only creep towards slower ones.
      var offset = now() - m.at;
      if (!seat.list.length || seat.offset === null || offset < seat.offset || offset - seat.offset > 1000) seat.offset = offset;
      else seat.offset += (offset - seat.offset) * 0.002;
      seat.list.push(m);
      if (seat.list.length > 12) seat.list.shift();
    });
    // Seats renumber when somebody leaves, so nothing remembered about any of them still holds.
    sdk.on("gamehub:pocket:player_left", function () { seats = {}; });

    return {
      get: function (slot) {
        var seat = seats[slot];
        if (!seat || !seat.list.length) return null;
        var list = seat.list;
        var at = now() - seat.offset - Math.min(70, seat.gap * 1.5);
        var i = list.length - 1;
        while (i > 0 && list[i - 1].at > at) i--;
        var b = list[i], a = list[i - 1] || b;
        var k = b.at > a.at ? Math.min(1, Math.max(0, (at - a.at) / (b.at - a.at))) : 1;
        return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, speed: a.speed + (b.speed - a.speed) * k };
      },
    };
  }

  /**
   * Every audio context the page creates, so a hidden tab can be silenced.
   *
   * A Unity build plays all its sound through one, and so do most web engines. Neither hands
   * it to anybody, so the constructor is wrapped as this file loads: the WebGL template loads
   * the SDK in <head>, before Unity's loader makes its context. The wrapper returns the real
   * object, so instanceof and everything else behave exactly as before.
   */
  var AUDIO_CONTEXTS = [];

  function trackAudioContexts() {
    if (typeof window === "undefined") return;
    ["AudioContext", "webkitAudioContext"].forEach(function (name) {
      var Original = window[name];
      if (typeof Original !== "function" || Original.__gamehubTracked) return;
      var Tracked = function () {
        var args = Array.prototype.slice.call(arguments);
        var ctx = typeof Reflect !== "undefined" && Reflect.construct
          ? Reflect.construct(Original, args)
          : new (Function.prototype.bind.apply(Original, [null].concat(args)))();
        for (var i = AUDIO_CONTEXTS.length - 1; i >= 0; i--) {
          if (AUDIO_CONTEXTS[i].state === "closed") AUDIO_CONTEXTS.splice(i, 1);
        }
        AUDIO_CONTEXTS.push(ctx);
        return ctx;
      };
      Tracked.prototype = Original.prototype;
      Tracked.__gamehubTracked = true;
      try { window[name] = Tracked; } catch (_) { /* a locked-down page; the other two ways still work */ }
    });
  }
  trackAudioContexts();

  function GameHubSDK(options) {
    options = options || {};
    this.sessionId = null;
    this.targetOrigin = options.targetOrigin || "*";
    this.debug = !!options.debug;
    this.capabilities = {
      challenge: !!(options.capabilities && options.capabilities.challenge),
      pocketConsole: !!(options.capabilities && options.capabilities.pocketConsole),
      fullscreen: !options.capabilities || options.capabilities.fullscreen !== false,
      mute: !options.capabilities || options.capabilities.mute !== false,
      leaderboard: !options.capabilities || options.capabilities.leaderboard !== false,
    };
    this.handlers = {};
    // How many of handlers[type] are the SDK's own. Anything above this count is the game's,
    // and only the game's count as evidence that the game handles something.
    this._internalCounts = {};
    this.destroyed = false;
    // Guessed now so it is never null, and overwritten by the platform's better answer at
    // handshake. See guessDevice() for why the two are allowed to be different code.
    this.context = { preview: false, device: guessDevice(), orientation: guessOrientation() };
    this._declaredDevices = [];

    // Acks. `_outSeq` numbers what we send; `_unityAcks` parks the id of a message we have
    // handed to C# and are waiting for it to answer for.
    this._outSeq = 0;
    this._unityAcks = {};
    this._dispatchErrors = 0;
    this._user = null;
    this._userRequestId = null;
    this._userFetch = null;
    this._authKnown = false;

    // The SDK version the platform that served us is on, learnt at handshake, and whether
    // we are behind it. Null until bridge:init arrives, and stays null when the host is
    // itself too old to say — an unknown platform version is not evidence of anything.
    this._platformVersion = null;
    this._stale = false;

    // ---- am I on the platform? ---------------------------------------------
    //
    // `known` is the field that matters, and it is why this is not just a boolean. Before the
    // handshake the honest answer is "not yet", not "no" — a game that treated false as no
    // would flash its offline screen on every single page load, in the milliseconds before
    // init arrives. Nothing here is reported until one of the two answers is real.
    this._connection = { connected: false, known: false };
    this._connectionResolvers = [];
    var deadline = this;
    this._connectionTimer = setTimeout(function () {
      deadline._connectionTimer = null;
      if (deadline.destroyed || deadline._connection.known) return;
      deadline._setConnection({ connected: false, known: true, reason: "standalone" });
    }, STANDALONE_AFTER_MS);

    // ---- what the game ACTUALLY wired up -----------------------------------
    //
    // `capabilities` above is DECLARED — it defaults to true, so a game that does
    // nothing at all still claims it handles mute. Anything gated on it is theatre.
    //
    // This is different: each flag is set only when the game really registers a handler
    // or calls the API. It is what the platform checks before letting a game be
    // published, because "the platform sent gamehub:audio:set" and "the game muted itself" are
    // not the same fact, and only the second one matters to a player.
    this._wired = {
      mute: false,        // subscribed to gamehub:audio:set (the platform's volume button)
      fullscreen: false,  // subscribed to gamehub:screen:set, or asks for it
      data: false,        // uses the save API at all
      user: false,        // reads who the player is (needed for own-backend saves)
      wallet: false,
      ads: false,
      commercialBreak: false,
      leaderboard: false,
      pocket: false,      // subscribed to gamehub:pocket:input (a phone as controller)
      pause: false,       // subscribed to onPause AND has said when play runs (setPlaying)
      pocketSave: false,  // reads each phone player's own save (pocket.onPlayerData)
    };
    // Unity reports its own wiring from C# — the .jslib subscribes to everything on the
    // game's behalf, so inferring from JS handlers there would mark every Unity game as
    // compliant regardless of what its C# does. See setWiring() and UNITY_ACKS.
    this._autoWiring = options.engine !== "unity";
    this._autoAck = options.engine !== "unity";
    // Older Unity builds construct with { engine: "unity" } instead of calling setEngine, so
    // the save has to be requested down this path too. See _askForSave.
    if (options.engine === "unity") this._askForSave();

    this._onMessage = this._onMessage.bind(this);
    window.addEventListener("message", this._onMessage);

    var self = this;

    this._onInternal("gamehub:capabilities:get", function () { self._reportCapabilities(); });
    // A rotation reaches the game as gamehub:screen:set — the platform resizing the frame,
    // which is exactly what turning a phone does. Registered here rather than in the message
    // handler so it runs BEFORE the game's own subscription: a game reading getOrientation()
    // from inside its screen:set handler must see the orientation it is being told about, not
    // the one from before. Internal, so it does not answer the fullscreen wiring check for a
    // game that never subscribed itself.
    this._onInternal("gamehub:screen:set", function (payload) { self._onScreenSet(payload); });
    this._onInternal(ACK, function (payload) { self._onHostAck(payload); });
    this._pocketRoom = null;
    this._onInternal("gamehub:pocket:room", function (payload) {
      var room = payload || {};
      self._pocketRoom = {
        code: String(room.code || ""),
        joinUrl: String(room.joinUrl || ""),
        qr: typeof room.qr === "string" && room.qr.indexOf("data:image/") === 0 ? room.qr : "",
        seats: Math.max(0, Math.trunc(Number(room.seats) || 0)),
      };
    });
    this.challenge = {
      ready: function (payload) { self.emit("gamehub:challenge:ready", payload || {}); },
      updateState: function (payload) { self.emit("gamehub:challenge:state", payload || {}); },
      submitResult: function (payload) { self.emit("gamehub:challenge:result", payload || {}); },
      onStart: function (handler) { return self.on("gamehub:challenge:start", handler); },
      onLeaderboard: function (handler) { return self.on("gamehub:challenge:leaderboard", handler); },
      onEnd: function (handler) { return self.on("gamehub:challenge:end", handler); },
    };
    this.pocket = {
      ready: function (payload) {
        self.emit("gamehub:pocket:ready", payload || {});
        // From here on this is a phone game, and the phones-only rule applies.
        self._controls.pocketGame = true;
        self._evaluateControls();
      },
      setControllerSchema: function (payload) { self.emit("gamehub:pocket:schema", payload || {}); },
      onInput: function (handler) { return self.on("gamehub:pocket:input", handler); },

      /**
       * Motion mode: where a phone is pointing. Payload: { playerSlot, x, y, speed, at }.
       *
       * x is -1 (left edge) to 1 (right edge); y is -1 (bottom) to 1 (top) and may go beyond;
       * speed is degrees per second. Arrives up to 60 times a second for each phone. Use this to
       * decide what a swing hits, and trackMotion() to draw.
       */
      onMotion: function (handler) { return self.on("gamehub:pocket:motion", handler); },

      /**
       * For drawing. Call once while starting up, then `get(slot)` every frame: it glides between
       * readings, a few hundredths of a second behind, so a blade does not step when messages and
       * frames fall out of time. Returns { x, y, speed }, or null before that phone has moved.
       */
      trackMotion: function (options) { return createMotionTrack(self, options); },

      /** Buzz every phone, for at most 1000 ms. iPhones do not support this and ignore it. */
      vibrate: function (ms) { self._vibrate(null, ms); },

      /** Buzz one phone. */
      vibrateSeat: function (slot, ms) {
        var seat = Math.trunc(Number(slot));
        if (!isFinite(seat) || seat < 1) {
          self.log("warn", "pocket.vibrateSeat ignored: slot must be a whole number of 1 or more", { slot: slot });
          return;
        }
        self._vibrate(seat, ms);
      },

      onPlayerJoined: function (handler) { return self.on("gamehub:pocket:player_joined", handler); },
      onPlayerReconnected: function (handler) { return self.on("gamehub:pocket:player_reconnected", handler); },
      // The phone dropped but its seat is held: keep the player, show them as away.
      onPlayerDisconnected: function (handler) { return self.on("gamehub:pocket:player_disconnected", handler); },
      onPlayerLeft: function (handler) { return self.on("gamehub:pocket:player_left", handler); },

      /**
       * How phones join this room, for the game to show on its own lobby (2.8.0):
       * { code: "400282", joinUrl, qr, seats }. `qr` is a PNG data URL of joinUrl, drawn by the
       * platform, so a game needs no QR code library. Called at once with the room the platform
       * already sent, then again whenever it changes (a new code, a test link). A platform older
       * than 2.8.0 never sends it: keep a "join on your phone" fallback.
       */
      onRoom: function (handler) {
        var off = self.on("gamehub:pocket:room", handler);
        if (self._pocketRoom) {
          try { handler(self._pocketRoom); } catch (error) { self.log("warn", "pocket.onRoom handler failed", { message: String(error && error.message || error) }); }
        }
        return off;
      },

      /** The last room the platform sent, or null. */
      getRoom: function () { return self._pocketRoom || null; },

      /**
       * Move every phone to a screen the controller declared.
       *
       * `data` is yours and opaque to every hop between here and the phone — nothing inspects a
       * key, supplies a default, or attaches meaning to a field name. It reaches the controller
       * as the `detail.data` of a `pocket:screen` event.
       *
       * Deliberately NOT wired via _wire(): `pocket` means "this game handles phone input", and
       * pushing a screen is not handling input. Two bits for one capability is how a game gets
       * reported as supporting Pocket Console when it reads nothing.
       */
      setState: function (screen, data) {
        self.emit("gamehub:pocket:state", { slot: null, screen: String(screen == null ? "" : screen), data: data || {} });
      },

      /**
       * Move ONE seat. This is the whole of multiplayer state: a game where the first finisher
       * ends it for everyone calls setState; a game where the others keep playing calls this for
       * the seat that finished. A race needs both — seat-targeted as players cross the line, then
       * setState("ranking") once all are done — which is why there is no mode to declare.
       *
       * A bad slot is logged rather than thrown: a game must not crash because it computed a seat
       * wrong, and a silent drop would be worse than either.
       */
      setSeatState: function (slot, screen, data) {
        var seat = Math.trunc(Number(slot));
        if (!isFinite(seat) || seat < 1) {
          self.log("warn", "pocket.setSeatState ignored: slot must be a whole number of 1 or more", { slot: slot, screen: screen });
          return;
        }
        self.emit("gamehub:pocket:state", { slot: seat, screen: String(screen == null ? "" : screen), data: data || {} });
      },

      /**
       * A round began: the start page is behind you and play is on. Phones that join now wait
       * for the next round instead of dropping into the middle of this one, and the platform
       * holds their onPlayerJoined until you call roundEnded().
       *
       * Optional. A game that never calls it lets phones join at any time, as before. Not wired
       * via _wire() for the same reason as setState: saying a round started is not reading input.
       */
      roundStarted: function () {
        self.emit("gamehub:pocket:round", { playing: true });
      },

      /**
       * The round is over (results, start page, menu): phones may join again.
       *
       * Optionally pass the results and the big screen shows a round-over card:
       *   { results: [{ slot, score?, text? }], lowerIsBetter?, label? }
       * Highest score ranks first unless lowerIsBetter (a race); `text` is what to print
       * ("8:41"), `label` a short line such as "Board 2 of 3". Its Play again button reaches
       * the game as onNextRound.
       */
      roundEnded: function (summary) {
        var payload = { playing: false };
        if (summary && typeof summary === "object") {
          if (Array.isArray(summary.results)) payload.results = summary.results.slice(0, 12);
          if (summary.lowerIsBetter === true) payload.lowerIsBetter = true;
          if (typeof summary.label === "string") payload.label = summary.label;
        }
        self.emit("gamehub:pocket:round", payload);
      },

      /** The round-over card's Play again: start the next round. */
      onNextRound: function (handler) { return self.on("gamehub:pocket:next_round", handler); },

      /**
       * "phone" while any phone is connected: the SDK then drops the keyboard, mouse, touch and
       * gamepad before your game sees them. "screen" otherwise, and again 2 minutes after the
       * last phone has gone. See _evaluateControls.
       */
      getControlMode: function () { return self._controls.mode; },

      /** Fires with the mode now, then on every change: { mode: "phone" | "screen" }. */
      onControlMode: function (handler) {
        var unsubscribe = self.on("gamehub:pocket:control_mode", handler);
        handler({ mode: self._controls.mode });
        return unsubscribe;
      },

      /**
       * One phone player's own save for this game (2.7.0). Every signed-in phone plays on its own
       * account's progress, not the screen's: read it here and write it back here, per seat.
       * A guest phone gets an empty save that lasts the session. Same verbs as data.*.
       * The seat follows its player when the platform renumbers seats after a leave.
       */
      playerData: function (slot) { return self._seatSaveApi(slot); },

      /** Fires when a seat's save arrives or is replaced: { playerSlot, signedIn }. */
      onPlayerData: function (handler) { return self.on("gamehub:pocket:player_data_changed", handler); },
    };
    this.leaderboard = {
      // Declaring a board or posting a score IS using the leaderboard, so both mark it wired.
      // Without this, a game that submits scores but never subscribes to onSharing reported
      // leaderboard:false — the platform's assessment then showed "leaderboard not used" for a
      // game visibly posting scores. (_wire is a no-op in Unity mode, where C# reports its own
      // wiring; this is for web games, which infer wiring from what they call.)
      define: function (payload) { self._wire("leaderboard"); self.emit("gamehub:leaderboard:define", payload || {}); },
      submitScore: function (payload) { self._wire("leaderboard"); self.emit("gamehub:leaderboard:score", payload || {}); },
      onSharing: function (handler) { return self.on("gamehub:leaderboard:sharing", handler); },
    };

    /**
     * Friends room: a game that runs its own rooms tells the page the code, and the page shows it
     * next to the player's online friends so they can invite them. room.set({ code: "K7Q2", joinUrl })
     * whenever a room opens or its code changes; room.clear() when it closes.
     */
    this.room = {
      set: function (payload) { self.emit("gamehub:room:set", payload || {}); },
      clear: function () { self.emit("gamehub:room:clear", {}); },
    };

    // ---- Device ----------------------------------------------------------
    //
    // Entirely optional. A game that ignores this behaves exactly as it always did, and a game
    // that declares nothing supports every device — silence means everywhere, everywhere.
    this.device = {
      /** What we are running on: { type, input, source }. Never null. */
      get: function () {
        var current = self.context.device || guessDevice();
        return {
          type: current.type,
          input: {
            touch: !!current.input.touch,
            keyboard: !!current.input.keyboard,
            mouse: !!current.input.mouse,
            gamepad: !!current.input.gamepad,
          },
          source: current.source,
        };
      },

      /**
       * Declare the devices this game is built for, e.g. ["desktop"].
       *
       * This only ever RESTRICTS your own game, which is why the platform accepts it as a claim
       * rather than demanding proof. The platform shows a note to players on other devices; it
       * does not stop them. Declaring nothing, or an empty array, means every device.
       */
      supports: function (types) {
        var list = [];
        var input = Array.isArray(types) ? types : [];
        for (var i = 0; i < input.length; i++) {
          var name = String(input[i] || "");
          if (DEVICE_TYPES[name] && list.indexOf(name) < 0) list.push(name);
        }
        self._declaredDevices = list;
        // Push it rather than wait to be asked: a game may declare long after the host's probe.
        self._reportCapabilities();
      },

      /** What this game declared, as an array. Empty means every device. */
      declared: function () { return self._declaredDevices.slice(); },
    };

    // ---- Save data -------------------------------------------------------
    // The game stays the source of truth: it saves locally as it always did, and
    // this mirrors the map to the player's account so progress follows them to
    // another device.
    this._save = {
      cache: {},            // the map the game reads and writes, synchronously
      rev: 0,               // last rev the platform confirmed; we send rev + 1
      updatedAt: null,      // when the platform last accepted a write, ISO-8601
      loaded: false,
      mode: "no",
      loggedIn: false,
      flushTimer: null,
      lastSentHash: null,   // dirty check: skip a flush that would change nothing
      pending: null,        // resolve fns for flush() callers
      readyResolvers: [],
    };
    this._onInternal("gamehub:data:state", function (payload) { self._onDataState(payload); });
    this._onInternal("gamehub:data:error", function (payload) {
      var message = (payload && payload.message) || "Save failed.";
      if (console && console.warn) console.warn("[GameHubSDK] data: " + message);
      self._dispatch("gamehub:data:failed", { message: message });
    });

    this.data = {
      getItem: function (key) {
        self._wire("data");
        var value = self._save.cache[String(key)];
        return typeof value === "string" ? value : null;
      },
      setItem: function (key, value) {
        self._wire("data");
        if (!self._requireSaveMode() || !self._requireLoaded("setItem")) return;
        self._save.cache[String(key)] = String(value);
        self._scheduleFlush();
      },
      removeItem: function (key) {
        if (!self._requireSaveMode() || !self._requireLoaded("removeItem")) return;
        delete self._save.cache[String(key)];
        self._scheduleFlush();
      },
      keys: function () { return Object.keys(self._save.cache); },
      getAll: function () { return Object.assign({}, self._save.cache); },
      clear: function () {
        if (!self._requireSaveMode() || !self._requireLoaded("clear")) return;
        self._save.cache = {};
        self.emit("gamehub:data:clear", {});
      },
      flush: function () { return self._flush(true); },
      onChange: function (handler) { return self.on("gamehub:data:changed", handler); },
      isReady: function () { return self._save.loaded; },
      rev: function () { return self._save.rev; },
      updatedAt: function () { return self._save.updatedAt; },
    };

    // ---- Wallet ----------------------------------------------------------
    // Flux Coins are real currency, so the balance is whatever the SERVER says it is —
    // never what the game says it is.
    //
    // A game can READ the balance and ask to SPEND from it. There is no way to add to it,
    // and that is not an oversight: coins are bought from the platform, or granted by the
    // platform for watching a PLATFORM ad. A game that could add to the balance would be a
    // game printing money.
    //
    // This includes rewarded ads a game asks for. Those pay out in the GAME's own currency —
    // clear the boss, unlock the skin — and the game grants that itself. They do not pay Flux.
    this._wallet = { fluxCoins: null, currency: "flux", rate: 1, pending: [] };
    this._onInternal("gamehub:wallet:state", function (payload) {
      payload = payload || {};
      if (typeof payload.fluxCoins === "number") self._wallet.fluxCoins = payload.fluxCoins;
      if (typeof payload.currency === "string") self._wallet.currency = payload.currency;
      if (typeof payload.rate === "number") self._wallet.rate = payload.rate;
      self._resolveWallet({ ok: true, fluxCoins: self._wallet.fluxCoins });
      self._dispatch("gamehub:wallet:changed", self.wallet.get());
    });
    this._onInternal("gamehub:wallet:error", function (payload) {
      var message = (payload && payload.message) || "Wallet call failed.";
      self._resolveWallet({ ok: false, error: message, fluxCoins: self._wallet.fluxCoins });
      self._dispatch("gamehub:wallet:failed", { message: message });
    });

    this.wallet = {
      /** The last balance the platform sent. null until the first wallet:state arrives. */
      get: function () {
        return {
          fluxCoins: self._wallet.fluxCoins,
          currency: self._wallet.currency,
          rate: self._wallet.rate,
        };
      },
      /** Asks the platform for the current balance. Resolves with { ok, fluxCoins }. */
      fetch: function () {
        self._wire("wallet");
        self.emit("gamehub:wallet:get", { currency: self._wallet.currency, rate: self._wallet.rate });
        return self._awaitWallet();
      },
      /**
       * Spends `amount` coins. The SERVER checks the balance covers it, so this can
       * fail: resolves { ok: false, error } if the player cannot afford it. Do not
       * hand out whatever was bought until this resolves ok.
       *
       * This is the only way a game may move the balance, and it only moves it down.
       */
      spend: function (amount, reason) {
        var value = Number(amount);
        if (!isFinite(value) || value <= 0) {
          return Promise.resolve({ ok: false, error: "Spend amount must be a positive number." });
        }
        self.emit("gamehub:wallet:spend", { amount: value, reason: String(reason || "game") });
        return self._awaitWallet();
      },
      onChange: function (handler) { return self.on("gamehub:wallet:changed", handler); },
      onError: function (handler) { return self.on("gamehub:wallet:failed", handler); },
    };

    // ---- Casino ----------------------------------------------------------
    //
    // The one sanctioned way Flux can go UP from inside a game — and it is sanctioned precisely
    // because the game has no say in it.
    //
    //     YOU SEND A BET. YOU NEVER SEND A PAYOUT.
    //
    // Look at round() below: there is no parameter for an outcome, a multiplier or a payout.
    // Not because they are validated away — because they do not exist. The server owns the
    // paytable, owns the dice, and settles the money in one transaction. Your game is a
    // renderer for a result that has already happened.
    //
    // This only works at all if your game is registered as casino-class by an admin. It is not
    // something a game can opt into. Every other game calling round() gets refused, which is
    // why this module being present in the SDK for everyone is harmless.
    this._casino = { pending: {}, seq: 0 };

    // The FULL event name, exactly as the platform sends it. This said "casino:result" and the
    // platform sends "gamehub:casino:result", so the reply arrived, matched no handler, and every
    // round hung on "Rolling…" for ever. Nothing threw — a promise that is never resolved is
    // indistinguishable from one that is merely slow, which is why this looked like a hang and
    // not like a bug.
    this._onInternal("gamehub:casino:result", function (payload) {
      var key = payload && payload.roundKey;
      var entry = key ? self._casino.pending[key] : null;
      if (!entry) return;
      self._settleCasino(key, payload);
    });

    this.casino = {
      /**
       * Play one round. Resolves with the outcome the SERVER rolled:
       *
       *   { ok, outcome, multiplier, bet, payout, balance, nonce, roll, serverSeedHash }
       *
       * It can resolve `{ ok: false, code: "insufficient" }` — the player could not afford the
       * bet. That is an answer, not an error: show them a top-up, do not retry.
       *
       * `roundKey` is an idempotency key and it is UNIQUE server-side. If the network drops and
       * you retry with the same key, you get the SAME result back — you are not charged twice
       * and you do not get a second spin. Generate one per round and reuse it on retry.
       */
      round: function (options) {
        var opts = options || {};
        var bet = Math.round(Number(opts.bet));
        if (!isFinite(bet) || bet <= 0) {
          return Promise.resolve({ ok: false, error: "Bet must be a positive whole number." });
        }
        var mode = String(opts.mode || "").trim();
        if (!mode) {
          return Promise.resolve({ ok: false, error: "Missing casino mode." });
        }

        var key = String(opts.roundKey || "").trim() || self._newRoundKey();
        var promise = self._awaitCasino(key);
        self.emit("gamehub:casino:round", { mode: mode, bet: bet, roundKey: key });
        return promise;
      },

      /** The current commitment: { serverSeedHash, clientSeed, nonce }. */
      seed: function () {
        var key = self._newRoundKey();
        var promise = self._awaitCasino(key);
        self.emit("gamehub:casino:seed", { roundKey: key });
        return promise;
      },

      /**
       * Rotate the seed. This REVEALS the old server seed, so the player can recompute every
       * round they played against it and check we were not lying. Let them set their own
       * clientSeed — that is the half we do not control, and it is what makes the proof mean
       * something.
       */
      rotateSeed: function (clientSeed) {
        var key = self._newRoundKey();
        var promise = self._awaitCasino(key);
        self.emit("gamehub:casino:rotate", { roundKey: key, clientSeed: clientSeed || null });
        return promise;
      },
    };

    // ---- Mute ------------------------------------------------------------
    // Two directions, and both matter. The platform's volume button sends gamehub:audio:set;
    // the game must honour it or the button is a lie. When the game mutes itself, it
    // sends gamehub:audio:changed so the platform's icon matches what the player hears.
    this._muted = false;
    this._onInternal("gamehub:audio:set", function (payload) {
      var next = !!(payload && payload.muted);
      // While the tab is hidden the game is silent whatever the button says. Remember the
      // player's choice and apply it when the tab comes back.
      if (self._attn && self._attn.bgMuted) {
        self._attn.playerMuted = next;
        return;
      }
      if (next === self._muted) return;
      self._muted = next;
      self._dispatch("gamehub:audio:muted", { muted: next, source: "platform" });
    });

    // ---- Ads -------------------------------------------------------------
    // The ad is a PLATFORM overlay. The game never renders it, never times it, and never
    // decides whether it was watched — a game cannot be trusted to report that, so the
    // decision stays outside the iframe. The game asks, pauses itself, and waits.
    //
    // What it pays out is the GAME's business. An ad the game asked for grants nothing in
    // Flux Coins: you clear the boss level, you unlock the skin, you refill the lives —
    // whatever your game's own economy says, granted by your own code when rewarded is true.
    //
    // (The platform has its own "watch an ad for Flux" button in its UI. That one is the
    // platform's, the player starts it deliberately, and it has nothing to do with a game.)
    this._ad = { pending: null, breakPending: null, breakTimer: null, breakId: 0 };
    this._onInternal("gamehub:ad:state", function (payload) {
      payload = payload || {};
      var status = String(payload.status || "");
      if (status === "started") {
        self._dispatch("gamehub:ad:started", payload);
        return;
      }
      var resolve = self._ad.pending;
      self._ad.pending = null;
      var result = {
        rewarded: status === "rewarded",
        reason: payload.reason || null,
      };
      self._dispatch("gamehub:ad:finished", result);
      if (resolve) resolve(result);
    });
    this._onInternal("gamehub:ad:break-result", function (payload) {
      payload = payload || {};
      var pending = self._ad.breakPending;
      if (!pending || String(payload.requestId || "") !== pending.id) return;
      self._ad.breakPending = null;
      if (self._ad.breakTimer) clearTimeout(self._ad.breakTimer);
      self._ad.breakTimer = null;
      var result = { shown: !!payload.shown, reason: payload.reason || null };
      self._dispatch("gamehub:ad:break-finished", result);
      pending.resolve(result);
    });

    this.ads = {
      /**
       * Shows a rewarded ad and resolves with { rewarded, reason }.
       *
       * `rewarded: true` means the player watched it to the end — now grant whatever YOUR
       * game promised them. `rewarded: false` means they skipped it or it failed: grant
       * nothing.
       *
       * This does not pay Flux Coins and never did anything useful with them. There is no
       * `balance` in the result, because there is no balance change to report.
       */
      showRewarded: function (payload) {
        self._wire("ads");
        if (self._ad.pending) return Promise.resolve({ rewarded: false, reason: "already-showing" });
        self.emit("gamehub:ad:show", Object.assign({ type: "rewarded" }, payload || {}));
        return new Promise(function (resolve) { self._ad.pending = resolve; });
      },
      /** Call only after a level or session has ended. Resume after this promise settles. */
      commercialBreak: function (reason) {
        self._wire("commercialBreak");
        if (self._ad.breakPending || self._ad.pending) return Promise.resolve({ shown: false, reason: "already-showing" });
        var safeReason = typeof reason === "string" ? reason : reason && reason.reason;
        if (safeReason !== "level-complete" && safeReason !== "session-complete") {
          return Promise.resolve({ shown: false, reason: "invalid-break" });
        }
        var id = "break-" + (++self._ad.breakId);
        return new Promise(function (resolve) {
          self._ad.breakPending = { id: id, resolve: resolve };
          self._ad.breakTimer = setTimeout(function () {
            var pending = self._ad.breakPending;
            if (!pending || pending.id !== id) return;
            self._ad.breakPending = null;
            self._ad.breakTimer = null;
            var result = { shown: false, reason: "timeout" };
            self._dispatch("gamehub:ad:break-finished", result);
            resolve(result);
          }, 150000);
          self.emit("gamehub:ad:break", { requestId: id, reason: safeReason });
        });
      },
      onStarted: function (handler) { return self.on("gamehub:ad:started", handler); },
      onFinished: function (handler) { return self.on("gamehub:ad:finished", handler); },
      onBreakFinished: function (handler) { return self.on("gamehub:ad:break-finished", handler); },
    };

    /**
     * Who is playing.
     *
     * get() -> {
     *   loggedIn, userId, playerId, username, displayName, avatarPath, playerCode,
     *   email, emailShared
     * }
     *
     * get() reads the last requested profile. fetch() explicitly requests a fresh
     * profile and email from the platform. Guests receive no email. In backend
     * save mode, playerId is scoped to this game. userId and email can identify
     * the same player across games.
     */
    this.user = {
      get: function () {
        return Object.assign({ loggedIn: self._save.loggedIn }, self._user || {});
      },
      fetch: function () {
        if (self.destroyed) return Promise.reject(new Error("GameHub SDK was destroyed."));
        if (self._userFetch) return self._userFetch.promise;
        var pending = {};
        pending.promise = new Promise(function (resolve, reject) {
          pending.resolve = resolve;
          pending.reject = reject;
        });
        self._userFetch = pending;
        var id = self.emit("gamehub:user:get", {});
        pending.id = id;
        pending.timer = setTimeout(function () {
          if (self._userFetch !== pending) return;
          self._userFetch = null;
          self._userRequestId = null;
          pending.reject(new Error("Player identity request timed out."));
        }, 8000);
        return pending.promise;
      },
      onChange: function (handler) { return self.on("gamehub:user:state", handler); },
      onAuthChange: function (handler) { return self.on("gamehub:auth:changed", handler); },
    };
    this._onInternal("gamehub:user:state", function (payload) {
      var next = Object.assign({}, payload || {});
      delete next.requestId;
      self._user = next;
      self._save.loggedIn = !!(payload && payload.loggedIn);
      self._authKnown = true;
      var pending = self._userFetch;
      if (pending && pending.id === payload.requestId) {
        clearTimeout(pending.timer);
        self._userFetch = null;
        pending.resolve(self.user.get());
      }
    });
    this._onInternal("gamehub:user:error", function (payload) {
      var pending = self._userFetch;
      if (!pending || pending.id !== payload.requestId) return;
      clearTimeout(pending.timer);
      self._userFetch = null;
      pending.reject(new Error(String(payload.message || "Player identity is unavailable.")));
    });
    this._onInternal("gamehub:auth:changed", function (payload) {
      if (self._authKnown || self._user) {
        self._user = null;
        self._userRequestId = null;
        var pending = self._userFetch;
        if (pending) {
          clearTimeout(pending.timer);
          self._userFetch = null;
          pending.reject(new Error("Player sign-in changed during identity request."));
        }
      }
      self._authKnown = true;
      self._save.loggedIn = !!payload.loggedIn;
    });

    // Closing the tab must not cost the player the last few seconds of play.
    // A debounced flush is still pending at that moment, so force it out now.
    // visibilitychange->hidden is the only event mobile browsers reliably fire.
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", function () {
        if (document.visibilityState === "hidden") { self._flush(false); self._flushSeats(); }
      });
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", function () { self._flush(false); self._flushSeats(); });
    }

    this._watchAttention();
    this._watchControls();
    this._watchSeatSaves();
  }

  // ---- Phones only, while phones are playing ----------------------------------------
  //
  // A Pocket Console game is played from the phones. While one is connected, a player at the
  // computer must not be able to play along on the keyboard, a gamepad or the mouse: everyone
  // holds the same kind of controller, and the seats the phones see are the seats that exist.
  //
  // So the SDK drops that input itself, before the game sees it. That reaches every engine,
  // Unity included, with no game code: keys, mouse and touch are browser events, and the SDK's
  // listeners are the first on the page because it loads in <head>; gamepads are read through
  // navigator.getGamepads, which answers "none" in phone mode. Releases still pass, so a key
  // held at the moment a phone joins cannot stay stuck down in the game.
  //
  // When no phone is connected any more (they left, or dropped and never came back), the game
  // waits PHONES_GONE_MS before handing control back to the screen. A phone that drops usually
  // comes back within seconds, and a room that switched to the keyboard the instant the last
  // phone blinked would switch back and forth under its players.

  var PHONES_GONE_MS = 2 * 60 * 1000;

  /** Presses and movement. Releases (keyup, mouseup, pointerup, touchend, ...) are let through. */
  var SCREEN_INPUT = [
    "keydown", "keypress",
    "mousedown", "mousemove", "click", "dblclick", "auxclick", "contextmenu", "wheel",
    "pointerdown", "pointermove", "touchstart", "touchmove",
  ];

  GameHubSDK.prototype._watchControls = function () {
    var self = this;
    this._controls = { mode: "screen", pocketGame: false, seats: {}, timer: null, guarded: false };

    var seat = function (connected) {
      return function (payload) {
        var slot = Math.trunc(Number(payload && payload.playerSlot));
        if (!(slot >= 1)) return;
        self._controls.seats[slot] = connected;
        self._evaluateControls();
      };
    };
    this._onInternal("gamehub:pocket:player_joined", seat(true));
    this._onInternal("gamehub:pocket:player_reconnected", seat(true));
    // A dropped phone keeps its seat on the server, but nobody is holding it: it counts as gone.
    this._onInternal("gamehub:pocket:player_disconnected", seat(false));
    // A press is proof the phone is there, even if its join was missed (the game loaded late).
    this._onInternal("gamehub:pocket:input", seat(true));
    this._onInternal("gamehub:pocket:player_left", function (payload) {
      var slot = Math.trunc(Number(payload && payload.playerSlot));
      if (!(slot >= 1)) return;
      // Later seats move down one, as the platform renumbers them.
      var next = {};
      for (var key in self._controls.seats) {
        var s = Number(key);
        if (s === slot) continue;
        next[s > slot ? s - 1 : s] = self._controls.seats[key];
      }
      self._controls.seats = next;
      self._evaluateControls();
    });
  };

  // ---- Pocket Console: one save per phone player (2.7.0) ---------------------------------------
  //
  // The platform loads each signed-in phone's own save and sends it as gamehub:pocket:player_data;
  // writes go back as gamehub:pocket:player_data_set, one seat at a time, to that player's account.
  // Writes made before a seat's save arrives are replayed on top of it once it does, so a game
  // that sets something on join does not lose it, and does not overwrite the save either.

  GameHubSDK.prototype._watchSeatSaves = function () {
    var self = this;
    this._seatSaves = {};

    var slotOf = function (payload) {
      var slot = Math.trunc(Number(payload && payload.playerSlot));
      return slot >= 1 ? slot : 0;
    };
    var drop = function (slot) {
      var seat = self._seatSaves[slot];
      if (seat && seat.timer) clearTimeout(seat.timer);
    };

    // A new person in a seat: whatever was there is not theirs.
    this._onInternal("gamehub:pocket:player_joined", function (payload) {
      var slot = slotOf(payload);
      if (!slot) return;
      drop(slot);
      delete self._seatSaves[slot];
    });
    this._onInternal("gamehub:pocket:player_left", function (payload) {
      var slot = slotOf(payload);
      if (!slot) return;
      // Written by the platform as the phone left; here it only has to move the others down.
      drop(slot);
      var next = {};
      for (var key in self._seatSaves) {
        var s = Number(key);
        if (s === slot) continue;
        next[s > slot ? s - 1 : s] = self._seatSaves[key];
      }
      self._seatSaves = next;
    });
    this._onInternal("gamehub:pocket:player_data", function (payload) {
      var slot = slotOf(payload);
      if (!slot || !isObject(payload.data)) return;
      var seat = self._seatSave(slot);
      var first = !seat.loaded;
      var before = self._hash(seat.cache);
      seat.loaded = true;
      seat.signedIn = !!payload.signedIn;
      if (typeof payload.mode === "string") seat.mode = payload.mode;
      seat.cache = Object.assign({}, payload.data);
      var rev = Number(payload.rev);
      if (Number.isFinite(rev) && rev >= 0) seat.rev = rev;
      if (typeof payload.updatedAt === "string" || payload.updatedAt === null) seat.updatedAt = payload.updatedAt;
      seat.lastSentHash = self._hash(seat.cache);
      var early = seat.early;
      seat.early = [];
      for (var i = 0; i < early.length; i++) {
        if (early[i].value === null) delete seat.cache[early[i].key];
        else seat.cache[early[i].key] = early[i].value;
      }
      if (early.length) self._scheduleSeatFlush(slot);
      if (first || self._hash(seat.cache) !== before) {
        self._dispatch("gamehub:pocket:player_data_changed", { playerSlot: slot, signedIn: seat.signedIn });
      }
    });
    this._onInternal("gamehub:pocket:player_data_error", function (payload) {
      var message = (payload && payload.message) || "Player save failed.";
      if (console && console.warn) console.warn("[GameHubSDK] pocket.playerData(" + slotOf(payload) + "): " + message);
      self._dispatch("gamehub:pocket:player_data_failed", { playerSlot: slotOf(payload), message: message });
    });
  };

  GameHubSDK.prototype._seatSave = function (slot) {
    if (!this._seatSaves[slot]) {
      this._seatSaves[slot] = { cache: {}, rev: 0, updatedAt: null, loaded: false, signedIn: false, mode: "sdk", early: [], timer: null, lastSentHash: null };
    }
    return this._seatSaves[slot];
  };

  GameHubSDK.prototype._seatSaveApi = function (slot) {
    var self = this;
    slot = Math.trunc(Number(slot));
    var valid = slot >= 1;
    if (!valid) this.log("warn", "pocket.playerData ignored: slot must be a whole number of 1 or more", { slot: slot });
    var seat = function () { return valid ? self._seatSave(slot) : null; };
    var write = function (key, value) {
      var s = seat();
      if (!s) return;
      key = String(key);
      if (value === null) delete s.cache[key];
      else s.cache[key] = String(value);
      if (!s.loaded) s.early.push({ key: key, value: value === null ? null : String(value) });
      else self._scheduleSeatFlush(slot);
    };
    return {
      getItem: function (key) {
        var s = seat();
        var value = s ? s.cache[String(key)] : undefined;
        return value === undefined ? null : value;
      },
      setItem: function (key, value) { write(key, String(value)); },
      removeItem: function (key) { write(key, null); },
      keys: function () { var s = seat(); return s ? Object.keys(s.cache) : []; },
      getAll: function () { var s = seat(); return s ? Object.assign({}, s.cache) : {}; },
      clear: function () {
        var s = seat();
        if (!s) return;
        for (var key in s.cache) write(key, null);
      },
      flush: function () { if (valid) self._flushSeat(slot, true); },
      isReady: function () { var s = seat(); return !!(s && s.loaded); },
      /** false for a guest phone: its save lasts the session and is never kept. */
      isSignedIn: function () { var s = seat(); return !!(s && s.signedIn); },
      rev: function () { var s = seat(); return s ? s.rev : 0; },
    };
  };

  GameHubSDK.prototype._scheduleSeatFlush = function (slot) {
    var self = this;
    var seat = this._seatSaves[slot];
    if (!seat || seat.timer) return;
    // The platform waits 3 s more before writing; this only coalesces a burst of setItem calls.
    seat.timer = setTimeout(function () { seat.timer = null; self._flushSeat(self._seatSlotOf(seat), false); }, 500);
  };

  /** The seat's number now: it may have moved down since the timer was set. */
  GameHubSDK.prototype._seatSlotOf = function (seat) {
    for (var key in this._seatSaves) if (this._seatSaves[key] === seat) return Number(key);
    return 0;
  };

  GameHubSDK.prototype._flushSeat = function (slot, force) {
    var seat = slot ? this._seatSaves[slot] : null;
    if (!seat || !seat.loaded || seat.mode !== "sdk") return;
    if (seat.timer) { clearTimeout(seat.timer); seat.timer = null; }
    var hash = this._hash(seat.cache);
    if (!force && hash === seat.lastSentHash) return;
    seat.lastSentHash = hash;
    // Every write carries a higher rev: the platform keeps only what is newer than it has.
    seat.rev += 1;
    this.emit("gamehub:pocket:player_data_set", { playerSlot: slot, data: Object.assign({}, seat.cache), rev: seat.rev });
  };

  /** Sends every seat's pending writes now (the page is being hidden or closed). */
  GameHubSDK.prototype._flushSeats = function () {
    for (var key in this._seatSaves || {}) this._flushSeat(Number(key), false);
  };

  GameHubSDK.prototype._phonesConnected = function () {
    var n = 0;
    for (var key in this._controls.seats) if (this._controls.seats[key]) n++;
    return n;
  };

  GameHubSDK.prototype._evaluateControls = function () {
    var controls = this._controls;
    if (this.destroyed) return;
    if (controls.pocketGame && this._phonesConnected() > 0) {
      if (controls.timer) { clearTimeout(controls.timer); controls.timer = null; }
      this._setControlMode("phone");
      return;
    }
    if (controls.mode !== "phone" || controls.timer) return;
    var self = this;
    controls.timer = setTimeout(function () {
      controls.timer = null;
      if (self.destroyed || self._phonesConnected() > 0) return;
      self._setControlMode("screen");
    }, PHONES_GONE_MS);
  };

  GameHubSDK.prototype._setControlMode = function (mode) {
    if (this._controls.mode === mode) return;
    this._controls.mode = mode;
    if (mode === "phone") this._guardScreenInput();
    this.log("info", mode === "phone"
      ? "Phones are in control: keyboard, mouse and gamepad are ignored"
      : "No phone for 2 minutes: on-screen controls are back");
    this._dispatch("gamehub:pocket:control_mode", { mode: mode });
  };

  /** Installed once, the first time phones take control; does nothing in screen mode. */
  GameHubSDK.prototype._guardScreenInput = function () {
    if (this._controls.guarded || typeof window === "undefined" || !window.addEventListener) return;
    this._controls.guarded = true;
    var self = this;
    var drop = function (event) {
      // Only what a person did. An event the game makes itself is the game's business.
      if (self._controls.mode !== "phone" || !event || event.isTrusted === false) return;
      event.stopImmediatePropagation();
    };
    for (var i = 0; i < SCREEN_INPUT.length; i++) {
      window.addEventListener(SCREEN_INPUT[i], drop, { capture: true, passive: true });
    }
    var nav = typeof navigator !== "undefined" ? navigator : null;
    if (nav && typeof nav.getGamepads === "function") {
      var original = nav.getGamepads.bind(nav);
      var guarded = function () { return self._controls.mode === "phone" ? [] : original(); };
      try {
        Object.defineProperty(nav, "getGamepads", { value: guarded, configurable: true, writable: true });
      } catch (_) {
        try { nav.getGamepads = guarded; } catch (__) { /* a browser that will not let us; keys and mouse still are */ }
      }
    }
  };

  // ---- When the player looks away ------------------------------------------
  //
  // A Unity build with Run In Background keeps playing when the player switches tab, minimises
  // the browser or clicks the page around the game. That is what a developer wants while
  // testing, and what a player hates: they come back to a game over they never got to play.
  //
  // Only the game knows whether anything is at stake. A title screen or a results screen is
  // just a picture, and pausing it would be noise. So the game says when real play is running
  // with setPlaying(true), and the SDK tells it to pause only then:
  //
  //   hidden  the tab was switched or the browser minimised. Audio is muted too, on every
  //           screen, and comes back when the tab does.
  //   blur    the player clicked outside the game. Nothing is muted: the game is still in
  //           sight, the player just cannot reach it.
  //
  // The game shows its own pause screen and waits for the player to resume it. The SDK never
  // resumes anything itself, because "the tab is back" is not "the player is ready".

  /**
   * How long focus has to stay away before it counts as a click outside.
   *
   * The player page hands focus straight back after its own fullscreen button, within 50ms,
   * and focus moving into a frame inside the game blurs this window for an instant too.
   * Neither is the player leaving, and a pause screen for either would be its own annoyance.
   */
  var BLUR_GRACE_MS = 400;

  GameHubSDK.prototype._watchAttention = function () {
    var self = this;
    var hasDoc = typeof document !== "undefined";
    var visible = !hasDoc || document.visibilityState !== "hidden";
    var focused = this._hasFocus();
    this._attn = {
      visible: visible,
      focused: focused,
      everFocused: focused,
      playing: false,
      pauseOnBlur: true,
      latched: false,      // a pause was already sent for this time away
      listening: false,    // the game subscribed to onPause
      everPlayed: false,   // the game called setPlaying(true) at least once
      blurTimer: null,
      backgroundMute: true,
      bgMuted: false,      // the SDK muted the game because the tab is hidden
      playerMuted: false,  // what the player had chosen, kept while bgMuted hides it
      suspended: [],       // audio contexts this SDK suspended, and only those
      silenced: [],        // <audio>/<video> elements this SDK muted, and only those
      quiet: false,        // inside the SDK's own mute dispatch
    };

    if (hasDoc && document.addEventListener) {
      document.addEventListener("visibilitychange", function () {
        if (self.destroyed) return;
        if (document.visibilityState === "hidden") self._goneAway("hidden");
        else self._cameBack("visible");
      });
    }
    if (typeof window !== "undefined" && window.addEventListener) {
      window.addEventListener("blur", function () {
        if (self.destroyed) return;
        var attn = self._attn;
        if (attn.blurTimer) clearTimeout(attn.blurTimer);
        attn.blurTimer = setTimeout(function () {
          attn.blurTimer = null;
          // Asked again rather than trusted: focus may have come back, or only moved into a
          // frame inside this page, which hasFocus() still counts as ours.
          if (self.destroyed || self._hasFocus()) return;
          self._goneAway("blur");
        }, BLUR_GRACE_MS);
      });
      window.addEventListener("focus", function () {
        if (self.destroyed) return;
        if (self._attn.blurTimer) {
          clearTimeout(self._attn.blurTimer);
          self._attn.blurTimer = null;
        }
        self._cameBack("focus");
      });
    }
  };

  GameHubSDK.prototype._hasFocus = function () {
    try {
      if (typeof document !== "undefined" && typeof document.hasFocus === "function") return document.hasFocus();
    } catch (_) { /* a detached document */ }
    return true;
  };

  GameHubSDK.prototype._goneAway = function (reason) {
    var attn = this._attn;
    var changed = false;
    if (reason === "hidden") {
      if (attn.visible) { attn.visible = false; changed = true; }
      this._muteForBackground();
    } else if (attn.focused) {
      attn.focused = false;
      changed = true;
    }
    if (changed) this._dispatch("gamehub:focus:changed", this.getFocus());
    this._maybePause(reason);
  };

  GameHubSDK.prototype._cameBack = function (how) {
    var attn = this._attn;
    var changed = false;
    if (how === "visible") {
      if (!attn.visible) { attn.visible = true; changed = true; }
      this._unmuteFromBackground();
      // Coming back to the tab does not focus the game. The pause screen is still up, and
      // the click on its resume button is what gives the game focus again.
      attn.focused = this._hasFocus();
    } else {
      if (!attn.focused) changed = true;
      attn.focused = true;
      attn.everFocused = true;
    }
    // Whatever the player does next counts as leaving again, and pauses again.
    attn.latched = false;
    if (changed) this._dispatch("gamehub:focus:changed", this.getFocus());
  };

  GameHubSDK.prototype._maybePause = function (reason) {
    var attn = this._attn;
    if (!attn.playing || attn.latched) return;
    if (reason === "blur" && !attn.pauseOnBlur) return;
    // Hiding the tab often blurs the window as well. One pause screen, not two.
    attn.latched = true;
    this._dispatch("gamehub:focus:pause", { reason: reason });
  };

  /**
   * Tell the SDK whether real play is running: a round, a level, anything the player loses by
   * not touching it. Leave it off on menus, results and other screens that only show things.
   *
   * options.pauseOnBlur (default true): pause when the player clicks outside the game. Turn it
   * off when phones are the controllers, since those still work with the page out of focus.
   * A hidden tab pauses either way.
   */
  GameHubSDK.prototype.setPlaying = function (playing, options) {
    var attn = this._attn;
    attn.playing = !!playing;
    if (attn.playing && !attn.everPlayed) {
      attn.everPlayed = true;
      this._wirePause();
    }
    if (isObject(options) && typeof options.pauseOnBlur === "boolean") attn.pauseOnBlur = options.pauseOnBlur;
    attn.latched = false;
    if (!attn.playing) return;
    // Play starting while the player is already away: a countdown that ran out after they
    // clicked outside, say. Their keys go nowhere, so this is the frustration this exists to
    // stop. Not when the frame has never had focus at all, which is a game started by a phone.
    var self = this;
    setTimeout(function () {
      if (self.destroyed || !attn.playing) return;
      if (!attn.visible) self._maybePause("hidden");
      else if (attn.everFocused && !self._hasFocus()) self._maybePause("blur");
    }, 0);
  };

  GameHubSDK.prototype.isPlaying = function () {
    return !!this._attn.playing;
  };

  /** { visible, focused, playing }: what the SDK knows about the player's attention right now. */
  GameHubSDK.prototype.getFocus = function () {
    var attn = this._attn;
    return { visible: attn.visible, focused: attn.focused, playing: attn.playing };
  };

  /**
   * Fires when the player left during play: { reason: "hidden" | "blur" }. Show your pause
   * screen and stop the clock. Resume when the player says so, not when they come back.
   */
  GameHubSDK.prototype.onPause = function (handler) {
    var unsubscribe = this.on("gamehub:focus:pause", handler);
    if (!this._attn.listening) {
      this._attn.listening = true;
      this._wirePause();
    }
    return unsubscribe;
  };

  /**
   * Pause is a publish requirement, and it takes both halves to count: a handler with nothing
   * telling it when play runs never fires, and setPlaying with nobody listening pauses nothing.
   * Reported the moment both are true, which is usually the first round of the preview, long
   * after the report at load. Unity reports this from C# instead (see setWiring).
   */
  GameHubSDK.prototype._wirePause = function () {
    if (!this._autoWiring || this._wired.pause) return;
    if (!this._attn.listening || !this._attn.everPlayed) return;
    this._wired.pause = true;
    this._reportCapabilities();
  };

  /** Fires with getFocus() now, then whenever the tab is hidden or shown, or focus moves. */
  GameHubSDK.prototype.onFocusChange = function (handler) {
    var unsubscribe = this.on("gamehub:focus:changed", handler);
    handler(this.getFocus());
    return unsubscribe;
  };

  /** On by default. Turn it off only if your game silences itself when the tab is hidden. */
  GameHubSDK.prototype.setBackgroundMute = function (enabled) {
    this._attn.backgroundMute = enabled !== false;
    if (!this._attn.backgroundMute) this._unmuteFromBackground();
  };

  /**
   * Silences a hidden tab, three ways at once, because no single one reaches every game.
   *
   * The audio contexts the page made are suspended. That is all of a Unity build's sound, so a
   * Unity game is quiet without any C# at all, and most web engines play through one too.
   * Media elements in the page are muted. And the game's own onMute handler hears it, with
   * source "background", for whatever it plays some other way.
   *
   * The player's own mute setting is not touched: the platform's volume button and the
   * game's settings screen still show what the player chose.
   */
  GameHubSDK.prototype._muteForBackground = function () {
    var attn = this._attn;
    if (!attn.backgroundMute || attn.bgMuted) return;
    attn.bgMuted = true;

    attn.suspended = [];
    for (var i = 0; i < AUDIO_CONTEXTS.length; i++) {
      var ctx = AUDIO_CONTEXTS[i];
      // Only ones that are playing. A context the game suspended itself stays the game's.
      if (!ctx || ctx.state !== "running" || typeof ctx.suspend !== "function") continue;
      attn.suspended.push(ctx);
      try { var p = ctx.suspend(); if (p && p.catch) p.catch(function () {}); } catch (_) { /* closed meanwhile */ }
    }

    attn.silenced = [];
    if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      var media = document.querySelectorAll("audio, video");
      for (var j = 0; j < media.length; j++) {
        if (media[j].muted) continue;
        media[j].muted = true;
        attn.silenced.push(media[j]);
      }
    }

    attn.playerMuted = !!this._muted;
    if (!attn.playerMuted) {
      this._muted = true;
      this._quietly({ muted: true, source: "background" });
    }
  };

  GameHubSDK.prototype._unmuteFromBackground = function () {
    var attn = this._attn;
    if (!attn.bgMuted) return;
    attn.bgMuted = false;

    var contexts = attn.suspended;
    attn.suspended = [];
    for (var i = 0; i < contexts.length; i++) {
      if (contexts[i].state !== "suspended") continue;
      try { var p = contexts[i].resume(); if (p && p.catch) p.catch(function () {}); } catch (_) { /* closed meanwhile */ }
    }

    var media = attn.silenced;
    attn.silenced = [];
    for (var j = 0; j < media.length; j++) media[j].muted = false;

    if (!attn.playerMuted) {
      this._muted = false;
      this._quietly({ muted: false, source: "background" });
    }
  };

  /**
   * The SDK's own mute, told to the game. A game that mirrors every mute change back through
   * setMuted() would otherwise report the tab being hidden as the player muting the game, and
   * the player's volume button would stay off after they came back.
   */
  GameHubSDK.prototype._quietly = function (payload) {
    this._attn.quiet = true;
    try {
      this._dispatch("gamehub:audio:muted", payload);
    } finally {
      this._attn.quiet = false;
    }
  };

  /** Resolves once the platform has handed us the player's save. */
  GameHubSDK.prototype.init = function () {
    var self = this;
    this._wire("data");

    // ASK, ALWAYS — even when the save is already here.
    //
    // The host pushes gamehub:data:state unprompted at the handshake, and a game cannot call
    // init() before the bridge exists, so the save has usually ALREADY arrived by the time
    // init() runs. This used to return early in that case without sending anything.
    //
    // Which meant the platform never saw the game touch the save API. Its publish gate looks
    // for a data:get, :set or :clear, so a game that called init() correctly and then simply
    // had not written yet — a quiz nobody had answered, a level nobody had finished — was
    // refused with "published as Platform save, but it never used the save API". The failure
    // depended on message ordering, so it looked intermittent and survived being "tested" by a
    // test that happened to call init() first.
    //
    // The extra ask costs one message and the host answers it with the state it already sent.
    self.emit("gamehub:data:get", {});

    if (this._save.loaded) return Promise.resolve(this.data.getAll());
    return new Promise(function (resolve) {
      self._save.readyResolvers.push(resolve);
    });
  };

  /**
   * Rule 2 of the save contract: nothing is written before the player's save arrives.
   *
   * Until it does, the game does not know whether this player is new — and on a browser they
   * have never used, everything local reads as "new". A write made in that window is this
   * browser's blank state, and it lands on top of the account save still in flight. That is not
   * a hypothetical: it is how a real player's progress was replaced by zeroes.
   *
   * Dropped and named, rather than queued. Queuing would preserve values the game computed from
   * a state it should never have acted on, which is the same bug with a delay.
   */
  GameHubSDK.prototype._requireLoaded = function (call) {
    if (this._save.loaded) return true;
    if (console && console.warn) {
      console.warn(
        "[GameHubSDK] data." + call + "() was called before the player's save arrived, so it was " +
        "dropped. Wait for init() to resolve (or data.isReady()) before writing — until then a " +
        "brand-new browser and a brand-new player look identical."
      );
    }
    return false;
  };

  GameHubSDK.prototype._requireSaveMode = function () {
    if (this._save.mode === "sdk") return true;
    if (console && console.warn) {
      console.warn(
        "[GameHubSDK] This game is not published with platform save enabled, so data.* is a no-op. " +
        "Set \"Save progress\" to the Data Module option when you publish."
      );
    }
    return false;
  };

  // Every wallet call is a round trip, and the platform answers with the same
  // wallet:state either way, so a caller cannot tell "my spend landed" from "someone
  // else's did". Queue the resolvers and settle them all on the next reply: the
  // balance in it is authoritative regardless of which call produced it.
  /**
   * How long a round may go unanswered before we call it lost.
   *
   * A pending promise nobody ever resolves does not throw, does not log, and does not time out —
   * it just sits there, and the game sits there with it, showing "Rolling…" for ever. That is
   * exactly the bug that shipped here: the reply arrived under a name the SDK was not listening
   * for, and the only symptom was a spinner.
   *
   * So a round now always ends. If the platform has not answered in this long, the promise
   * rejects with something a developer can act on, instead of failing silently and looking slow.
   */
  var CASINO_TIMEOUT_MS = 20000;

  /** Register a pending casino call, and guarantee it settles one way or the other. */
  GameHubSDK.prototype._awaitCasino = function (key) {
    var self = this;
    return new Promise(function (resolve) {
      var timer = setTimeout(function () {
        self._settleCasino(key, {
          roundKey: key,
          ok: false,
          code: "timeout",
          error:
            "The platform did not answer this round within " +
            CASINO_TIMEOUT_MS / 1000 +
            "s. The bet may or may not have been placed — retry with the SAME roundKey and you " +
            "will get the original result rather than a second spin.",
        });
      }, CASINO_TIMEOUT_MS);
      self._casino.pending[key] = { resolve: resolve, timer: timer };
    });
  };

  GameHubSDK.prototype._settleCasino = function (key, payload) {
    var entry = this._casino.pending[key];
    if (!entry) return;
    delete this._casino.pending[key];
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(payload);
  };

  // An idempotency key for one round. Uniqueness only has to hold per player, and the server
  // enforces it anyway (the column is UNIQUE) — this just has to not collide with itself.
  GameHubSDK.prototype._newRoundKey = function () {
    var rand = "";
    try {
      if (typeof crypto !== "undefined" && crypto.getRandomValues) {
        var buf = new Uint8Array(8);
        crypto.getRandomValues(buf);
        for (var i = 0; i < buf.length; i++) rand += buf[i].toString(16).padStart(2, "0");
      }
    } catch (_e) {}
    if (!rand) rand = Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);
    return "r" + Date.now().toString(36) + "-" + (++this._casino.seq) + "-" + rand;
  };

  GameHubSDK.prototype._awaitWallet = function () {
    var self = this;
    return new Promise(function (resolve) { self._wallet.pending.push(resolve); });
  };

  GameHubSDK.prototype._resolveWallet = function (result) {
    var waiting = this._wallet.pending;
    this._wallet.pending = [];
    waiting.forEach(function (resolve) { resolve(result); });
  };

  GameHubSDK.prototype._hash = function (map) {
    // Stable: key order must not change the result, or every flush looks dirty
    // and the check buys nothing. JSON-encoding each pair keeps the delimiters
    // unambiguous, so {"a b":"c"} and {"a":"b c"} cannot collide.
    var keys = Object.keys(map).sort();
    var parts = [];
    for (var i = 0; i < keys.length; i++) {
      parts.push(JSON.stringify(keys[i]) + ":" + JSON.stringify(map[keys[i]]));
    }
    return parts.join(",");
  };

  GameHubSDK.prototype._scheduleFlush = function () {
    var self = this;
    if (this._save.flushTimer) return;
    // A game calling setItem in its update loop must not produce a request per
    // frame; coalesce the burst into one write.
    this._save.flushTimer = setTimeout(function () { self._flush(false); }, 1000);
  };

  GameHubSDK.prototype._flush = function (force) {
    var self = this;
    if (this._save.flushTimer) {
      clearTimeout(this._save.flushTimer);
      this._save.flushTimer = null;
    }
    if (this._save.mode !== "sdk") return Promise.resolve(false);

    var hash = this._hash(this._save.cache);
    // Most "save every 30s" games spend that time in a menu writing identical
    // data. Skipping the unchanged flush removes most writes for free.
    if (!force && hash === this._save.lastSentHash) return Promise.resolve(false);
    this._save.lastSentHash = hash;

    this.emit("gamehub:data:set", {
      data: Object.assign({}, this._save.cache),
      rev: this._save.rev + 1,
    });

    return new Promise(function (resolve) { self._save.pending = resolve; });
  };

  GameHubSDK.prototype._onDataState = function (payload) {
    payload = payload || {};
    var save = this._save;
    var incomingRev = Number(payload.rev);
    if (typeof payload.mode === "string") save.mode = payload.mode;
    if (typeof payload.loggedIn === "boolean") save.loggedIn = payload.loggedIn;

    var changed = false;
    if (isObject(payload.data)) {
      var next = payload.data;
      // The platform is authoritative here. This fires when the save first
      // arrives, after a guest map is merged up on login, or when our own write
      // was rejected as stale because another device is ahead of us — in every
      // case adopting it is right, and keeping our copy would roll the player back.
      if (this._hash(next) !== this._hash(save.cache)) changed = true;
      save.cache = Object.assign({}, next);
      save.lastSentHash = this._hash(save.cache);
    }
    if (Number.isFinite(incomingRev) && incomingRev >= 0) save.rev = incomingRev;
    if (typeof payload.updatedAt === "string" || payload.updatedAt === null) save.updatedAt = payload.updatedAt;

    var wasLoaded = save.loaded;
    save.loaded = true;

    if (save.pending) {
      var resolve = save.pending;
      save.pending = null;
      resolve(true);
    }

    if (!wasLoaded) {
      var resolvers = save.readyResolvers.slice();
      save.readyResolvers = [];
      var all = this.data.getAll();
      resolvers.forEach(function (fn) { fn(all); });
    }

    if (changed && wasLoaded) this._dispatch("gamehub:data:changed", this.data.getAll());
  };

  GameHubSDK.create = function (options) {
    return new GameHubSDK(options);
  };

  GameHubSDK.prototype.destroy = function () {
    this.destroyed = true;
    for (var seatKey in this._seatSaves || {}) {
      if (this._seatSaves[seatKey].timer) clearTimeout(this._seatSaves[seatKey].timer);
    }
    this._userRequestId = null;
    if (this._userFetch) {
      clearTimeout(this._userFetch.timer);
      this._userFetch.reject(new Error("GameHub SDK was destroyed."));
      this._userFetch = null;
    }
    if (this._ad && this._ad.breakTimer) clearTimeout(this._ad.breakTimer);
    if (this._ad && this._ad.breakPending) {
      this._ad.breakPending.resolve({ shown: false, reason: "destroyed" });
      this._ad.breakPending = null;
    }
    this.handlers = {};
    if (this._attn && this._attn.blurTimer) clearTimeout(this._attn.blurTimer);
    if (this._controls && this._controls.timer) clearTimeout(this._controls.timer);
    if (this._connectionTimer) {
      clearTimeout(this._connectionTimer);
      this._connectionTimer = null;
    }
    // Resolve rather than drop them. A promise nobody will ever settle is the exact failure
    // this signal exists to prevent, and tearing the bridge down is the one place it could
    // come back: a game awaiting whenConnected() through a teardown would simply stop.
    var abandoned = this._connectionResolvers;
    this._connectionResolvers = [];
    for (var i = 0; i < abandoned.length; i++) abandoned[i](false);
    window.removeEventListener("message", this._onMessage);
  };

  /** The SDK's own subscriptions. Deliberately does NOT count as the game wiring anything
   *  up — otherwise every game would look compliant because the SDK subscribed for it. */
  GameHubSDK.prototype._onInternal = function (type, handler) {
    if (!this.handlers[type]) this.handlers[type] = [];
    this.handlers[type].push(handler);
    this._internalCounts[type] = (this._internalCounts[type] || 0) + 1;
    return function () {};
  };

  /** How many handlers on `type` belong to the GAME. The SDK's own do not count. */
  GameHubSDK.prototype._gameHandlers = function (type) {
    var total = (this.handlers[type] || []).length;
    return Math.max(0, total - (this._internalCounts[type] || 0));
  };

  /** Did the game do anything with this message? */
  GameHubSDK.prototype._isHandled = function (event) {
    // A handler that threw did not handle anything. Saying otherwise would send the
    // developer looking for a missing subscription that is right there.
    if (this._dispatchErrors > 0) return false;
    var types = ACK_PROOF[event] || [event];
    for (var i = 0; i < types.length; i++) {
      if (this._gameHandlers(types[i]) > 0) return true;
    }
    return false;
  };

  GameHubSDK.prototype._maybeAck = function (id, event) {
    if (!id || event === ACK) return;  // never acknowledge an acknowledgement
    if (!this._autoAck && UNITY_ACKS[event]) {
      // Unity answers this one itself. Park the id: the .jslib has just handed the message
      // to C#, and C# will call ackEvent() once it knows whether the game is listening.
      this._unityAcks[event] = id;
      return;
    }
    this.ack(id, event, this._isHandled(event));
  };

  /** Answers one message by id. */
  GameHubSDK.prototype.ack = function (id, event, handled) {
    if (!id) return;
    this._send(BRIDGE_EVENT, {
      event: ACK,
      name: ACK,
      payload: {
        id: String(id),
        event: String(event || ""),
        handled: !!handled,
        source: this._autoAck ? "sdk" : "unity",
      },
    });
  };

  /** Unity's answer for a message we parked in _maybeAck. Called from C# via the .jslib. */
  GameHubSDK.prototype.ackEvent = function (event, handled) {
    var id = this._unityAcks[event];
    if (!id) return;
    delete this._unityAcks[event];
    this.ack(id, event, handled);
  };

  /** The platform answering something WE sent. */
  GameHubSDK.prototype._onHostAck = function (payload) {
    payload = payload || {};
    if (payload.handled === false && console && console.warn) {
      // The platform received it and did nothing with it. Nearly always a misspelt event
      // name, which is otherwise completely silent — the game keeps emitting into a void.
      console.warn(
        "[GameHubSDK] the platform does not handle \"" + String(payload.event || "") + "\". " +
        "Check the event name — nothing is listening for it."
      );
    }
  };

  /** Fires when the platform answers a message this game sent. Payload: { id, event, handled }. */
  GameHubSDK.prototype.onAck = function (handler) {
    return this.on(ACK, handler);
  };

  /** Which requirement a given subscription satisfies. */
  var WIRES = {
    "gamehub:audio:set": "mute",
    "gamehub:screen:set": "fullscreen",
    "gamehub:data:changed": "data",
    "gamehub:user:state": "user",
    "gamehub:wallet:changed": "wallet",
    "gamehub:ad:finished": "ads",
    "gamehub:ad:break-finished": "commercialBreak",
    "gamehub:leaderboard:sharing": "leaderboard",
    "gamehub:audio:muted": "mute",
    "gamehub:pocket:input": "pocket",
    "gamehub:pocket:motion": "pocket",
    "gamehub:pocket:player_data_changed": "pocketSave",
  };

  GameHubSDK.prototype._wire = function (name) {
    if (this._autoWiring && name) this._wired[name] = true;
  };

  /**
   * Unity reports its own wiring, from C#.
   *
   * The .jslib subscribes to gamehub:audio:set, gamehub:screen:set and the rest on the game's behalf,
   * whether or not the game's C# does anything with them. So inferring wiring from JS
   * handlers in a Unity build would mark every Unity game as compliant — including one
   * that ignores the platform's volume button entirely. GameHubBridge.cs looks at its own
   * event subscriptions instead and tells us the truth.
   */
  GameHubSDK.prototype.setWiring = function (partial) {
    if (!isObject(partial)) return;
    for (var key in this._wired) {
      if (typeof partial[key] === "boolean") this._wired[key] = partial[key];
    }
    // Push it, do not wait to be asked. C# reports a frame into the game's life, which may
    // be long after the host gave up asking — a Unity build can take ten seconds to boot.
    this._reportCapabilities();
  };

  GameHubSDK.prototype.getWiring = function () {
    return Object.assign({}, this._wired);
  };

  /**
   * Switches an SDK that already exists into Unity mode.
   *
   * The .jslib cannot get this from create({ engine: "unity" }). The WebGL template loads
   * gamehub-sdk.js in <head> — deliberately, the build is not allowed to ship without it — so
   * by the time Unity's GameHubBridge_Init runs, window.GameHubBridge is already here and the
   * create() call is skipped entirely.
   *
   * Which means every Unity build was running in auto-wiring mode, inferring what the game
   * implements from JavaScript subscriptions... which in a Unity build are the .jslib's own,
   * made on the game's behalf, unconditionally. Every requirement came back "wired". That is
   * the exact false pass the wiring report exists to prevent, and it was hiding inside the
   * mechanism meant to prevent it.
   */
  GameHubSDK.prototype.setEngine = function (engine) {
    var unity = engine === "unity";
    this._autoWiring = !unity;
    this._autoAck = !unity;
    if (unity) {
      // Anything already inferred came from JS subscriptions, and in Unity those are not the
      // game's. C# is about to report the truth; start it from nothing.
      for (var key in this._wired) this._wired[key] = false;
      this._askForSave();
    }
  };

  /**
   * Requests the player's save on a Unity game's behalf.
   *
   * A web game asks in init(). Unity has no equivalent — nothing in the C# or the .jslib ever
   * asked — so the save arrived only if the host volunteered it, and the platform never saw the
   * game touch the save API at all. Every Unity game published as "Platform save" was refused
   * with "it never used the save API".
   *
   * It lives HERE, in the SDK, rather than in the .jslib on purpose. The .jslib is compiled
   * into a WebGL build and cannot change without a rebuild, but gamehub-sdk.js is loaded from
   * the platform's own origin at run time — so putting it here fixes games that were already
   * built, including ones nobody can rebuild any more.
   *
   * _wire() is a no-op in Unity mode, so this asks for the save without claiming the game uses
   * it. What the game implements is still reported by C#, from its own subscriptions.
   */
  GameHubSDK.prototype._askForSave = function () {
    var self = this;
    // After the handshake, so the host knows who is asking. Deferred rather than queued: the
    // engine is set during bridge init, which is the same turn the host is still setting up.
    setTimeout(function () {
      if (!self.destroyed) self.emit("gamehub:data:get", {});
    }, 0);
  };

  GameHubSDK.prototype._reportCapabilities = function () {
    this.emit("gamehub:capabilities:state", {
      sdk: "@gamehub/sdk",
      version: SDK_VERSION,
      // What the platform told us it is on, and whether we are behind it. Reported rather
      // than inferred by the host: only the SDK knows which version it actually is.
      platformVersion: this._platformVersion,
      stale: this._stale,
      // What the game SAYS it supports. Defaults to true — do not gate on it.
      declared: Object.assign({}, this.capabilities),
      // What the game actually wired up. Gate on this.
      wired: this.getWiring(),
      // Which devices the game says it is built for. Empty means every device.
      //
      // This is a CLAIM, in a payload that otherwise carries only proof — "anything that must
      // not be trusted should not be transmitted". It is admissible because it only ever
      // restricts the game that sends it: there is nothing a game can claim its way INTO here.
      // The platform shows players a note; it grants nothing.
      devices: this._declaredDevices.slice(),
      saveMode: this._save.mode,
    });
  };

  GameHubSDK.prototype.on = function (type, handler) {
    this._wire(WIRES[type]);
    if (!this.handlers[type]) this.handlers[type] = [];
    this.handlers[type].push(handler);
    var list = this.handlers[type];
    return function () {
      var index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    };
  };

  /** Sends an event to the platform. Returns the id the platform will acknowledge it by. */
  GameHubSDK.prototype.emit = function (event, payload) {
    var refusal = FORBIDDEN_EMITS[event];
    if (refusal) {
      // Refused here rather than sent-and-rejected, so it is impossible to mistake for a
      // network problem or a platform bug. The message never leaves the iframe.
      if (console && console.error) console.error("[GameHubSDK] refusing to send \"" + event + "\". " + refusal);
      return null;
    }
    var id = "g" + (++this._outSeq);
    if (event === "gamehub:user:get") {
      this._userRequestId = id;
      payload = Object.assign({}, payload || {}, { requestId: id });
      this._wire("user");
    }
    this._send(BRIDGE_EVENT, { id: id, event: event, name: event, payload: payload || {} });
    return id;
  };

  GameHubSDK.prototype._vibrate = function (slot, ms) {
    var length = Math.min(1000, Math.round(Number(ms)));
    if (length > 0) this.emit("gamehub:pocket:vibrate", { slot: slot, ms: length });
  };

  GameHubSDK.prototype.log = function (level, message, data) {
    this._send(BRIDGE_LOG, { level: level, message: message, data: data || null });
  };

  GameHubSDK.prototype.requestPlatformFullscreen = function (orientation) {
    this._wire("fullscreen");
    this.emit("gamehub:screen:request", { orientation: orientation || "auto" });
  };

  /** Tells the platform the game muted/unmuted itself, so its volume icon matches. */
  GameHubSDK.prototype.setMuted = function (muted) {
    this._wire("mute");
    var next = !!muted;
    var attn = this._attn;
    // An echo of the SDK's own background mute, from a game that mirrors every change.
    if (attn && attn.quiet) return;
    // The player changed it in the game while the tab is hidden: keep it for when it returns.
    if (attn && attn.bgMuted) {
      if (next === attn.playerMuted) return;
      attn.playerMuted = next;
      this.emit("gamehub:audio:changed", { muted: next });
      return;
    }
    // The platform echoes its own gamehub:audio:set back to us. Without this guard that echo
    // would bounce straight back out as gamehub:audio:changed and the two would ping-pong.
    if (next === this._muted) return;
    this._muted = next;
    this.emit("gamehub:audio:changed", { muted: next });
    this._dispatch("gamehub:audio:muted", { muted: next, source: "game" });
  };

  GameHubSDK.prototype.isMuted = function () {
    return !!this._muted;
  };

  /** Fires whenever mute changes, from either side. Payload: { muted, source }. */
  GameHubSDK.prototype.onMute = function (handler) {
    return this.on("gamehub:audio:muted", handler);
  };

  GameHubSDK.prototype.requestLogin = function (reason) {
    this.emit("gamehub:auth:login", { reason: reason || "game" });
  };

  GameHubSDK.prototype.getSessionId = function () {
    return this.sessionId;
  };

  GameHubSDK.prototype.getContext = function () {
    return Object.assign({}, this.context);
  };

  GameHubSDK.prototype.isPreview = function () {
    return !!(this.context && this.context.preview);
  };

  /**
   * Whether this game is talking to a platform. False until the handshake lands, and false
   * for ever in a page that is not the platform — use getConnection().known to tell the two
   * apart, or onConnection(), which does not fire until there is a real answer.
   */
  GameHubSDK.prototype.isConnected = function () {
    return this._connection.connected === true;
  };

  /**
   * The whole answer: { connected, known, reason?, sessionId, gameId, slug, role, preview,
   * platformVersion, sdkVersion, protocol }. A copy, so a game cannot edit the SDK's own state.
   */
  GameHubSDK.prototype.getConnection = function () {
    return Object.assign({}, this._connection);
  };

  /**
   * Called once there IS an answer, and again if it changes — immediately if the answer is
   * already in, which is the case for anything subscribing from C# after a Unity boot.
   *
   * Deliberately unlike onContext, which fires immediately no matter what: here, "not yet"
   * and "no" must never look the same to a game.
   *
   * Returns an unsubscribe function.
   */
  GameHubSDK.prototype.onConnection = function (handler) {
    var unsubscribe = this.on(CONNECTION, handler);
    if (this._connection.known) handler(this.getConnection());
    return unsubscribe;
  };

  /** The same answer as a promise, for boot code that would rather await than subscribe. */
  GameHubSDK.prototype.whenConnected = function () {
    var self = this;
    if (this._connection.known) return Promise.resolve(this._connection.connected === true);
    return new Promise(function (resolve) { self._connectionResolvers.push(resolve); });
  };

  /**
   * Record an answer and tell whoever asked. Silent when nothing actually changed, so a host
   * that re-sends init — the player page does, on a soft navigation — does not fire the
   * signal twice for one connection.
   */
  GameHubSDK.prototype._setConnection = function (next) {
    var was = this._connection;
    var same = was.known === next.known &&
      was.connected === next.connected &&
      was.sessionId === next.sessionId &&
      was.gameId === next.gameId;
    this._connection = next;
    if (same) return;
    this._dispatch(CONNECTION, this.getConnection());
    var resolvers = this._connectionResolvers;
    this._connectionResolvers = [];
    for (var i = 0; i < resolvers.length; i++) resolvers[i](next.connected === true);
  };

  GameHubSDK.prototype.onContext = function (handler) {
    var unsubscribe = this.on("gamehub:context", handler);
    handler(this.getContext());
    return unsubscribe;
  };

  /**
   * Which way the frame is right now: "portrait" or "landscape". Never null.
   *
   * On a phone this is how the player is holding it, and it changes when they turn it. It is
   * NOT the orientation the game was uploaded as — a game already knows how it was built, and
   * the platform no longer forces the screen to match it.
   */
  GameHubSDK.prototype.getOrientation = function () {
    return this.context.orientation || guessOrientation();
  };

  /**
   * Fires with the current orientation, then again each time the frame turns.
   *
   * Fires immediately, unlike onConnection: there is always an answer here, because the SDK
   * guesses one before the handshake rather than leaving a game with undefined.
   *
   * Returns an unsubscribe function.
   */
  GameHubSDK.prototype.onOrientation = function (handler) {
    var self = this;
    var last = this.getOrientation();
    var unsubscribe = this.on("gamehub:context", function () {
      var now = self.getOrientation();
      if (now === last) return;   // a context re-dispatch is not a rotation
      last = now;
      handler(now);
    });
    handler(last);
    return unsubscribe;
  };

  /**
   * The frame changed. Adopt a new orientation if one came with it.
   *
   * Silent when nothing turned: the host sends this on every fullscreen change too, and a game
   * that re-laid-out for each of those would be re-laying-out for rotations that never
   * happened. Re-dispatching the context is what carries the news to onContext subscribers —
   * which includes Unity's .jslib, so a build compiled before any of this existed hears a
   * rotation without being rebuilt.
   */
  GameHubSDK.prototype._onScreenSet = function (payload) {
    var next = readOrientation(isObject(payload) ? payload.orientation : null);
    if (!next || next === this.context.orientation) return;
    this.context.orientation = next;
    this._dispatch("gamehub:context", this.getContext());
  };

  /**
   * Fires with the current device, then again if the platform's answer differs from the guess
   * the SDK made before the handshake. Payload: { type, input, source }.
   */
  GameHubSDK.prototype.onDevice = function (handler) {
    var self = this;
    var unsubscribe = this.on("gamehub:context", function () { handler(self.device.get()); });
    handler(this.device.get());
    return unsubscribe;
  };

  GameHubSDK.prototype._onMessage = function (event) {
    var data = event.data;
    if (this.destroyed || !isObject(data) || typeof data.type !== "string") return;
    if (data.type === BRIDGE_INIT) {
      if (typeof data.sessionId === "string") this.sessionId = data.sessionId;
      this.context = {
        role: typeof data.role === "string" ? data.role : this.context.role,
        preview: data.preview === true || data.role === "dashboard-preview",
        sessionId: this.sessionId || undefined,
        gameId: typeof data.gameId === "string" ? data.gameId : undefined,
        slug: typeof data.slug === "string" ? data.slug : undefined,
        embedType: typeof data.embedType === "string" ? data.embedType : undefined,
        // The frame's orientation, which on a phone is how the player is holding it. A host
        // too old to send one leaves the local guess standing rather than blanking it.
        orientation: readOrientation(data.orientation) || this.context.orientation || guessOrientation(),
        // A host that sends nothing, or nonsense, leaves the local guess standing. A game must
        // never read device.type and get undefined — that would put a guard in every game.
        device: readHostDevice(data.device) || this.context.device || guessDevice(),
      };
      // What SDK the platform itself is on. An older host does not send this at all, so
      // "no answer" means "cannot tell", not "you are current".
      if (typeof data.sdkVersion === "string" && data.sdkVersion) {
        this._platformVersion = data.sdkVersion;
        this._stale = olderThan(SDK_VERSION, data.sdkVersion);
      }

      this._send(BRIDGE_READY, {
        sdk: "@gamehub/sdk",
        version: SDK_VERSION,
        capabilities: this.capabilities,
        preview: this.context.preview,
      });
      this._dispatch("gamehub:context", this.getContext());

      // The acknowledgment. After the context dispatch on purpose: a game reading
      // getContext() from inside its connection handler must see the platform's answer,
      // not the guess the SDK made before the host spoke.
      if (this._connectionTimer) {
        clearTimeout(this._connectionTimer);
        this._connectionTimer = null;
      }
      this._setConnection({
        connected: true,
        known: true,
        sessionId: this.sessionId || undefined,
        gameId: this.context.gameId,
        slug: this.context.slug,
        role: this.context.role,
        preview: this.context.preview === true,
        platformVersion: this._platformVersion,
        sdkVersion: SDK_VERSION,
        protocol: PROTOCOL,
      });
      this.log("info", "GameHub SDK ready");

      // Said in the game's OWN console, because that is where the developer is looking.
      // The platform says it too, on the assessment screen — but a developer running the
      // game locally never sees that screen, and a stale SDK is silent by nature: it does
      // not error, it just fails to answer questions it has never heard of.
      if (this._stale) {
        var warn = console && (console.warn || console.log);
        if (warn) {
          warn.call(
            console,
            "[GameHubSDK] this game bundles SDK " + SDK_VERSION + ", but the platform is on " +
            this._platformVersion + ". Update the SDK and rebuild — an out-of-date SDK cannot " +
            "answer checks it does not know about, and the platform will not publish a game it " +
            "cannot verify."
          );
        }
        this.log("warn", "SDK " + SDK_VERSION + " is older than the platform's " + this._platformVersion);
      }
      return;
    }
    var eventType = data.type === BRIDGE_EVENT && typeof data.event === "string" ? data.event : data.type;
    var payload = data.type === BRIDGE_EVENT && isObject(data.payload) ? data.payload : data;
    // Identity is accepted only as the answer to this game's latest request.
    if (eventType === "gamehub:user:state" || eventType === "gamehub:user:error") {
      if (!payload.requestId || payload.requestId !== this._userRequestId) return;
      this._userRequestId = null;
    }

    // Reset before the top-level dispatch, not inside it: handling gamehub:audio:set runs a nested
    // dispatch of gamehub:audio:muted, and a throw in the game's mute handler happens down
    // there. It still has to count against the ack for gamehub:audio:set.
    this._dispatchErrors = 0;

    // Unity's ack id is parked BEFORE the dispatch, and only Unity's.
    //
    // SendMessage into Unity is synchronous, so the whole chain — .jslib handler, C#
    // OnGameHubMuted, C# Ack(), ackEvent() — runs to completion inside _dispatch below.
    // Parking afterwards meant ackEvent() looked for an id that had not been parked yet,
    // found nothing, and took its `if (!id) return` — dropping the answer silently. The id
    // was then parked for a reply that had already come and gone, so it sat there for ever
    // and the platform never heard from the game at all.
    //
    // What it saw instead was the auto-ack from the probe sent before Unity had booted,
    // which correctly reported handled:false — nothing was listening yet. That "no" was the
    // game's only answer on record, while C# reported the wiring as present, and a game that
    // handles mute perfectly failed to publish for not answering a question it had answered.
    //
    // The auto-ack path still runs AFTER the dispatch: it reads _dispatchErrors and the
    // handler count, and both only mean anything once the handlers have actually run.
    var id = typeof data.id === "string" ? data.id : null;
    var parked = false;
    if (id && !this._autoAck && UNITY_ACKS[eventType] && eventType !== ACK) {
      this._unityAcks[eventType] = id;
      parked = true;
    }
    this._dispatch(eventType, payload);
    if (id && !parked) this._maybeAck(id, eventType);
  };

  GameHubSDK.prototype._dispatch = function (type, payload) {
    if (this.debug && console && console.debug) console.debug("[GameHubSDK] recv", type, payload);
    var self = this;
    var list = this.handlers[type] || [];
    list.slice().forEach(function (handler) {
      // One game's broken handler must not take the bridge down with it. Without this, a
      // throw here escapes into the window's message listener and every later message in
      // the same dispatch is skipped — including the ack that would have reported it.
      try {
        handler(payload);
      } catch (err) {
        self._dispatchErrors++;
        if (console && console.error) console.error("[GameHubSDK] a handler for " + type + " threw", err);
      }
    });
  };

  GameHubSDK.prototype._send = function (type, payload) {
    if (!window.parent) return;
    var message = Object.assign({ type: type, sessionId: this.sessionId || undefined }, payload || {});
    if (this.debug && console && console.debug) console.debug("[GameHubSDK] send", message);
    window.parent.postMessage(message, this.targetOrigin);
  };

  GameHubSDK.prototype.getVersion = function () {
    return SDK_VERSION;
  };

  /** Readable without constructing anything: `window.GameHubSDK.VERSION` in the console. */
  GameHubSDK.VERSION = SDK_VERSION;

  window.GameHubSDK = GameHubSDK;
  window.GameHubBridge = window.GameHubBridge || GameHubSDK.create({
    debug: false,
      capabilities: { challenge: true, pocketConsole: true, fullscreen: true, mute: true, leaderboard: true },
    });
})();
