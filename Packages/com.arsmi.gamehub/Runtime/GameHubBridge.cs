using System.Runtime.InteropServices;
using UnityEngine;

public class GameHubBridge : MonoBehaviour
{
#if UNITY_WEBGL && !UNITY_EDITOR
    [DllImport("__Internal")] private static extern void GameHubBridge_Init(string gameObjectName);
    [DllImport("__Internal")] private static extern void GameHubBridge_Emit(string eventName, string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_Log(string level, string message, string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_RequestFullscreen(string orientation);
    [DllImport("__Internal")] private static extern void GameHubBridge_DeclareDevices(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_RequestLogin(string reason);
    [DllImport("__Internal")] private static extern void GameHubBridge_SetMuted(int muted);
    [DllImport("__Internal")] private static extern void GameHubBridge_SetPlaying(int playing, int pauseOnBlur);
    [DllImport("__Internal")] private static extern void GameHubBridge_ReportWiring(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_Ack(string eventName, int handled);
    [DllImport("__Internal")] private static extern void GameHubBridge_ChallengeReady(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_ChallengeState(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_ChallengeResult(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_PocketReady(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_PocketSchema(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_PocketState(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_PocketVibrate(int slot, int ms);
    [DllImport("__Internal")] private static extern void GameHubBridge_LeaderboardDefine(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_LeaderboardScore(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_DataSetItem(string key, string value);
    [DllImport("__Internal")] private static extern void GameHubBridge_DataRemoveItem(string key);
    [DllImport("__Internal")] private static extern void GameHubBridge_DataClear();
    [DllImport("__Internal")] private static extern void GameHubBridge_DataFlush();
    [DllImport("__Internal")] private static extern void GameHubBridge_PocketDataSetItem(int slot, string key, string value);
    [DllImport("__Internal")] private static extern void GameHubBridge_PocketDataRemoveItem(int slot, string key);
    [DllImport("__Internal")] private static extern void GameHubBridge_PocketDataFlush(int slot);
    [DllImport("__Internal")] private static extern void GameHubBridge_ShowRewardedAd(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_CasinoRound(string json);
    [DllImport("__Internal")] private static extern void GameHubBridge_CasinoSeed();
    [DllImport("__Internal")] private static extern void GameHubBridge_CasinoRotateSeed(string clientSeed);
#endif

    public static GameHubBridge Instance { get; private set; }

    private void Awake()
    {
        if (Instance != null && Instance != this)
        {
            Destroy(gameObject);
            return;
        }

        Instance = this;
        DontDestroyOnLoad(gameObject);
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_Init(gameObject.name);
#endif
    }

    private System.Collections.IEnumerator Start()
    {
        // Wait one frame. Every other Start() has run by then, so a game that subscribes in
        // Start (most do) is counted. Reporting in our own Start would race them, and a game
        // that had wired everything up correctly could be told it had not.
        yield return null;
        ReportWiring();

#if !UNITY_WEBGL || UNITY_EDITOR
        // In the Editor there is no .jslib, so nothing will ever call OnGameHubConnection and
        // the question would stay unanswered for the whole session. Answer it here, or a game
        // testing its own offline path in the Editor waits on a callback that cannot arrive.
        if (!ConnectionKnown) SetConnection(new GameHubConnection { Connected = false, Reason = "editor" });
#endif
    }

    // ---- what this game actually wired up ---------------------------------------
    //
    // The platform will not publish a game that ignores the volume button or drops the
    // player's save. It cannot tell that from the outside: the .jslib subscribes to every
    // platform message on the game's behalf whether or not the C# does anything with them,
    // so from JavaScript every Unity build looks compliant.
    //
    // Only C# knows the truth, and it is a simple truth: did the game attach a handler? A
    // null event means nobody is listening, which means the platform's volume button does
    // nothing and the player's progress goes nowhere.

    private bool _usedSaveApi;

    /// <summary>Tells the platform which requirements this game has actually implemented.
    /// Called automatically after the first frame. Call it again yourself if you subscribe
    /// to bridge events later than that.</summary>
    public void ReportWiring()
    {
        var json =
            "{" +
            $"\"mute\":{Bool(OnMuteChanged != null)}," +
            $"\"fullscreen\":{Bool(OnFullscreenChanged != null)}," +
            $"\"data\":{Bool(OnDataChanged != null || _usedSaveApi)}," +
            $"\"user\":{Bool(OnUserChanged != null)}," +
            $"\"wallet\":{Bool(OnWalletChanged != null)}," +
            $"\"ads\":{Bool(OnAdFinished != null)}," +
            $"\"commercialBreak\":{Bool(OnCommercialBreakFinished != null)}," +
            $"\"leaderboard\":{Bool(_definedLeaderboard)}," +
            $"\"pocket\":{Bool(OnPocketInput != null || OnPocketMotion != null)}," +
            $"\"pause\":{Bool(OnPauseRequested != null && _calledSetPlaying)}," +
            $"\"pocketSave\":{Bool(OnPocketPlayerData != null)}" +
            "}";

#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_ReportWiring(json);
#else
        Debug.Log($"[GameHubBridge] wiring {json}");
#endif
    }

    private bool _definedLeaderboard;

    private static string Bool(bool value) => value ? "true" : "false";

    // ---- Acknowledgements -------------------------------------------------------
    //
    // The platform sends gamehub:audio:set and gamehub:screen:set and then waits to hear what happened.
    // It has to: a game *receiving* a message and honouring it sends nothing back, so from
    // the outside a game that mutes itself and a game that ignores the volume button look
    // exactly the same.
    //
    // JavaScript cannot answer this for us. GameHubBridge.jslib subscribes to both events on
    // the game's behalf whether or not this C# does anything with them, so a JS-side answer
    // would say "handled" for every Unity build ever made. Only we can see the truth, and it
    // is a simple one: a null event means nobody is listening.

    /// <summary>Answers a platform message: did this game actually do anything with it?</summary>
    private static void Ack(string eventName, bool handled)
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_Ack(eventName, handled ? 1 : 0);
#else
        Debug.Log($"[GameHubBridge] ack {eventName} handled={handled}");
#endif
    }

    public void LogInfo(string message) => Log("info", message, "{}");
    public void LogWarning(string message) => Log("warn", message, "{}");
    public void LogError(string message) => Log("error", message, "{}");

    public void Emit(string eventName, string json = "{}")
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_Emit(eventName, string.IsNullOrEmpty(json) ? "{}" : json);
#else
        Debug.Log($"[GameHubBridge] Emit {eventName} {json}");
#endif
    }

    public void Log(string level, string message, string json)
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_Log(level, message, string.IsNullOrEmpty(json) ? "{}" : json);
#else
        Debug.Log($"[GameHubBridge] {level}: {message} {json}");
#endif
    }

    public void RequestFullscreen(string orientation = "auto")
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_RequestFullscreen(orientation);
#endif
    }

    public void RequestLogin(string reason = "game")
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_RequestLogin(reason);
#else
        Debug.Log($"[GameHubBridge] RequestLogin {reason}");
#endif
    }

    // ---- Mute -------------------------------------------------------------------
    //
    // Mute is two-way, and both directions matter. The platform's volume button sends
    // gamehub:audio:set, and the game has to honour it or the button is a lie. When the game
    // mutes itself, it says so, and the platform's icon changes to match — otherwise
    // the player sees a speaker icon while hearing nothing.

    /// <summary>The current mute state, whoever last changed it.</summary>
    public bool IsMuted { get; private set; }

    /// <summary>muted, and whether the platform asked for it (false = the game did).</summary>
    public event System.Action<bool, bool> OnMuteChanged;

    /// <summary>Tells the platform the game muted or unmuted itself.</summary>
    public void SetMuted(bool muted)
    {
        // The platform echoes its own gamehub:audio:set back to us. Without this the echo would
        // bounce out again as gamehub:audio:changed and the two would ping-pong forever.
        if (muted == IsMuted) return;
        IsMuted = muted;

#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_SetMuted(muted ? 1 : 0);
#else
        Debug.Log($"[GameHubBridge] SetMuted {muted}");
#endif
        OnMuteChanged?.Invoke(muted, false);
    }

    // ---- When the player looks away ---------------------------------------------
    //
    // With Run In Background on, a WebGL build keeps playing when the player switches tab,
    // minimises the browser or clicks the page around the game. Good for testing; for a player
    // it is a game over they never got to play.
    //
    // Call SetPlaying(true) when real play starts and SetPlaying(false) on menus and results.
    // OnPauseRequested then fires only during play: show your pause screen and stop the clock,
    // and resume when the player presses your resume button. Nothing resumes on its own.
    //
    // A hidden tab is also muted for you, on every screen, with no code: the SDK suspends the
    // page's audio, which is all of Unity's sound. IsMuted and OnMuteChanged are not touched,
    // because the player did not choose it.

    private bool _calledSetPlaying;

    /// <summary>True between SetPlaying(true) and SetPlaying(false).</summary>
    public bool IsPlaying { get; private set; }

    /// <summary>False while the tab is hidden or the browser minimised.</summary>
    public bool IsPageVisible { get; private set; } = true;

    /// <summary>False while the player has clicked outside the game.</summary>
    public bool IsPageFocused { get; private set; } = true;

    /// <summary>The player left during play. The reason is "hidden" (tab switched or browser
    /// minimised) or "blur" (clicked outside the game). Pause, and wait for the player.</summary>
    public event System.Action<string> OnPauseRequested;

    /// <summary>The page was hidden or shown, or focus moved: (visible, focused).</summary>
    public event System.Action<bool, bool> OnPageFocusChanged;

    /// <summary>Say whether real play is running. pauseOnBlur: false for games played on
    /// Pocket Console phones, which keep working while the page is out of focus. A hidden tab
    /// pauses either way.</summary>
    public void SetPlaying(bool playing, bool pauseOnBlur = true)
    {
        IsPlaying = playing;
        // Pause is a publish requirement: a subscribed OnPauseRequested AND a game that says
        // when play runs. The first round usually starts long after the report at load, so
        // report again the first time, or Studio would assess the game as not pausing.
        if (playing && !_calledSetPlaying)
        {
            _calledSetPlaying = true;
            ReportWiring();
        }
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_SetPlaying(playing ? 1 : 0, pauseOnBlur ? 1 : 0);
#else
        Debug.Log($"[GameHubBridge] SetPlaying {playing} (pauseOnBlur {pauseOnBlur})");
#endif
    }

    public void OnGameHubPause(string json)
    {
        OnPauseRequested?.Invoke(ReadJsonString(json, "reason") ?? "blur");
    }

    public void OnGameHubFocus(string json)
    {
        IsPageVisible = ReadJsonBool(json, "visible");
        IsPageFocused = ReadJsonBool(json, "focused");
        OnPageFocusChanged?.Invoke(IsPageVisible, IsPageFocused);
    }

    /// <summary>The platform's volume button. Mute your AudioListener here.</summary>
    public void OnGameHubMuted(string json)
    {
        // Answer first, and answer whether or not the state actually changes. The platform
        // checks this game handles mute by sending the state it is already in — a probe that
        // is silent to the player. Acking only on a change would report that game as broken.
        Ack("gamehub:audio:set", OnMuteChanged != null);

        var muted = ReadJsonBool(json, "muted");
        if (muted == IsMuted) return;
        IsMuted = muted;
        OnMuteChanged?.Invoke(muted, true);
    }

    public void RequestUserState(string game = "")
    {
        var json = string.IsNullOrEmpty(game) ? "{}" : $"{{\"game\":\"{Escape(game)}\"}}";
        Emit("gamehub:user:get", json);
    }

    // ---- Wallet -----------------------------------------------------------------
    //
    // Flux Coins are real currency, so the balance is whatever the SERVER says it is,
    // never what the game says it is.
    //
    // Read it, and ask to spend it. There is no way to add to it, and that is not an
    // oversight: coins are bought from the platform, or granted by the platform for
    // watching a PLATFORM ad or claiming an achievement the PLATFORM defined. A game that
    // could add to the balance would be a game printing money.
    //
    // That includes rewarded ads your game asks for. They pay out in YOUR currency — clear
    // the boss, unlock the skin — which your own code grants. They do not pay Flux.

    /// <summary>The last balance the platform sent. -1 until the first reply arrives.</summary>
    public int FluxCoins { get; private set; } = -1;

    public string WalletCurrency { get; private set; } = "flux";

    /// <summary>Fires with the new balance whenever the platform reports it — after a
    /// spend, after a rewarded ad, or after another tab changed it.</summary>
    public event System.Action<int> OnWalletChanged;

    /// <summary>A wallet call was refused. The commonest reason is that the player
    /// cannot afford the spend — so do not hand over whatever they were buying.</summary>
    public event System.Action<string> OnWalletError;

    /// <summary>Asks the platform for the current balance. The answer arrives on
    /// OnWalletChanged.</summary>
    public void WalletGet(string currency = "flux", double rate = 1, string game = "")
    {
        var json = $"{{\"currency\":\"{Escape(currency)}\",\"rate\":{Invariant(rate)},\"game\":\"{Escape(game)}\"}}";
        Emit("gamehub:wallet:get", json);
    }

    /// <summary>Spends coins. The server checks the player can afford it, so this can
    /// fail — wait for OnWalletChanged before granting anything, and handle
    /// OnWalletError.</summary>
    public void WalletSpend(int amount, string reason = "game")
    {
        if (amount <= 0)
        {
            OnWalletError?.Invoke("Spend amount must be a positive number.");
            return;
        }
        var json = $"{{\"amount\":{amount},\"reason\":\"{Escape(reason)}\"}}";
        Emit("gamehub:wallet:spend", json);
    }

    // WalletSet is gone. It wrote an absolute balance and was trusted as-is, so any game
    // could mint currency with one call — and the platform now refuses the event outright.
    // Take coins with WalletSpend. There is no counterpart that gives them.

    public void ChallengeReady(int maxPlayers, string mode = "ranked", bool ranked = true)
    {
        var json = $"{{\"maxPlayers\":{maxPlayers},\"mode\":\"{Escape(mode)}\",\"ranked\":{ranked.ToString().ToLowerInvariant()}}}";
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_ChallengeReady(json);
#else
        Debug.Log($"[GameHubBridge] ChallengeReady {json}");
#endif
    }

    public void ChallengeState(string json)
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_ChallengeState(string.IsNullOrEmpty(json) ? "{}" : json);
#endif
    }

    public void ChallengeResult(string json)
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_ChallengeResult(string.IsNullOrEmpty(json) ? "{}" : json);
#endif
    }

    public void PocketReady(int maxPlayers, string layout = "dpad-buttons", string schemaJson = "{}")
    {
        var json = $"{{\"maxPlayers\":{maxPlayers},\"layout\":\"{Escape(layout)}\",\"schema\":{(string.IsNullOrEmpty(schemaJson) ? "{}" : schemaJson)}}}";
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_PocketReady(json);
#else
        Debug.Log($"[GameHubBridge] PocketReady {json}");
#endif
    }

    public void PocketSchema(string json)
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_PocketSchema(string.IsNullOrEmpty(json) ? "{}" : json);
#endif
    }

    /// <summary>
    /// Move every phone to a screen the controller declared.
    /// </summary>
    /// <param name="screen">
    /// A screen id from the controller's pocket.controller.json. Arbitrary — the protocol knows no
    /// screen names and no game genres. An id the controller did not declare leaves the phone on
    /// whatever it is showing, and the publish gate refuses the build.
    /// </param>
    /// <param name="dataJson">
    /// Yours, and opaque to every hop between here and the phone. A raw JSON string rather than an
    /// object because JsonUtility cannot serialise the dictionaries this normally carries — the
    /// same reason every other payload on this side is a string.
    /// </param>
    public void PocketState(string screen, string dataJson = "{}")
    {
        SendPocketState("null", screen, dataJson);
    }

    /// <summary>
    /// Move ONE seat, leaving the others where they are.
    ///
    /// This and <see cref="PocketState"/> are the whole vocabulary. A game whose first finisher
    /// ends it for everyone calls PocketState; a game where the others keep playing calls this for
    /// the seat that finished. A race needs both in one game — seat-targeted as players cross the
    /// line, then PocketState("ranking") once all are done — which is why there is no mode to
    /// declare anywhere.
    /// </summary>
    public void PocketSeatState(int slot, string screen, string dataJson = "{}")
    {
        if (slot < 1)
        {
            // Logged, not thrown: a game must not die because it computed a seat wrong, and a
            // silent drop would be worse than either.
            Debug.LogWarning($"[GameHubBridge] PocketSeatState ignored: slot must be 1 or more, got {slot}.");
            return;
        }

        SendPocketState(slot.ToString(System.Globalization.CultureInfo.InvariantCulture), screen, dataJson);
    }

    /// <summary>Buzz every phone, for at most 1000 ms. iPhones ignore it.</summary>
    public void PocketVibrate(int ms) => SendPocketVibrate(0, ms);

    /// <summary>Buzz one phone.</summary>
    public void PocketSeatVibrate(int slot, int ms)
    {
        if (slot < 1)
        {
            Debug.LogWarning($"[GameHubBridge] PocketSeatVibrate ignored: slot must be 1 or more, got {slot}.");
            return;
        }
        SendPocketVibrate(slot, ms);
    }

    // Slot 0 crosses to the .jslib as "every seat": an int cannot be null.
    private void SendPocketVibrate(int slot, int ms)
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_PocketVibrate(slot, ms);
#else
        Debug.Log($"[GameHubBridge] PocketVibrate slot={slot} ms={ms}");
#endif
    }

    /// <summary>
    /// The PocketState envelope, raised only when there is no .jslib to send it through.
    ///
    /// In a WebGL build the call goes straight out and this never fires. Everywhere else — the
    /// Editor above all — it is the only way the envelope can leave the process, and the local
    /// test harness's Editor link subscribes to it so a developer can drive their phone's screens
    /// in play mode instead of having to make a WebGL build first.
    ///
    /// Not for game code. A game that wants to know which screen it asked for already knows.
    /// </summary>
    public event System.Action<string> OnPocketStateEnvelope;

    private void SendPocketState(string slotLiteral, string screen, string dataJson)
    {
        var data = string.IsNullOrEmpty(dataJson) ? "{}" : dataJson;
        var json = $"{{\"slot\":{slotLiteral},\"screen\":\"{Escape(screen)}\",\"data\":{data}}}";
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_PocketState(json);
#else
        Debug.Log($"[GameHubBridge] PocketState {json}");
        // Without this the call ends at the log line and a phone never changes screen in play
        // mode — presses reach the game but nothing reaches the phone, which reads as the state
        // channel being broken rather than as WebGL-only.
        OnPocketStateEnvelope?.Invoke(json);
#endif
    }

    // Achievements were removed from the platform. Track them in your own game and reward the
    // player in your own currency — that was already the only thing a game's achievements could
    // do, since they were never worth any Flux.

    public void LeaderboardDefineJson(string json)
    {
        _definedLeaderboard = true;
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_LeaderboardDefine(string.IsNullOrEmpty(json) ? "{}" : json);
#else
        Debug.Log($"[GameHubBridge] LeaderboardDefine {json}");
#endif
    }

    public void LeaderboardDefine(string metricKey = "score", string metricLabel = "Score", string sortDirection = "desc")
    {
        var json = $"{{\"metricKey\":\"{Escape(metricKey)}\",\"metricLabel\":\"{Escape(metricLabel)}\",\"sortDirection\":\"{Escape(sortDirection)}\"}}";
        LeaderboardDefineJson(json);
    }

    public void LeaderboardScoreJson(string json)
    {
        // Submitting a score IS using the leaderboard. A score message carries its own board
        // definition (metricKey, label, sortDirection), so a game never has to call
        // LeaderboardDefine separately — and most do not. Without this line, a game that only
        // submits scores reported leaderboard:false in its wiring, so the platform's assessment
        // (and the in-editor test runner) both showed "leaderboard not used" for a game visibly
        // posting scores. The flag means "has this game touched the leaderboard", and a score is
        // the most direct way there is to touch it.
        _definedLeaderboard = true;
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_LeaderboardScore(string.IsNullOrEmpty(json) ? "{}" : json);
#else
        Debug.Log($"[GameHubBridge] LeaderboardScore {json}");
#endif
    }

    public void LeaderboardScore(double score, string metricKey = "score", string metricLabel = "Score", string sortDirection = "desc", string metadataJson = "{}")
    {
        var json = $"{{\"metricKey\":\"{Escape(metricKey)}\",\"metricLabel\":\"{Escape(metricLabel)}\",\"score\":{Invariant(score)},\"sortDirection\":\"{Escape(sortDirection)}\",\"metadata\":{(string.IsNullOrEmpty(metadataJson) ? "{}" : metadataJson)}}}";
        LeaderboardScoreJson(json);
    }

    // ---- Save data ------------------------------------------------------------
    //
    // The game stays the source of truth: keep saving locally exactly as you do
    // now, and mirror the same values here. Arsmi Games backs them up to the
    // player's account so their progress follows them to another device.
    //
    // Reads are served from this local copy, so calling GetItem in Update() is
    // free — it never crosses into JavaScript. Writes are debounced by the SDK
    // and forced out when the tab is hidden or closed.
    //
    // Requires the game to be published with "Save progress" set to the Data
    // Module option; otherwise every write here is a no-op.

    private readonly System.Collections.Generic.Dictionary<string, string> _saveData =
        new System.Collections.Generic.Dictionary<string, string>();

    /// <summary>True once the player's save has arrived. Don't read progress before this.</summary>
    public bool DataReady { get; private set; }

    /// <summary>"no", "sdk" or "backend" — what this game was published with.</summary>
    public string SaveMode { get; private set; } = "no";

    public bool LoggedIn { get; private set; }

    /// <summary>Fires when the save arrives, and again if the platform replaces it —
    /// after a guest signs in and their progress is merged up, or when another
    /// device turns out to be further ahead. Re-read your values when it fires.</summary>
    public event System.Action OnDataChanged;

    public event System.Action<string> OnDataError;

    public string GetItem(string key, string fallback = null)
    {
        _usedSaveApi = true;
        return _saveData.TryGetValue(key ?? "", out var value) ? value : fallback;
    }

    public bool HasItem(string key) => _saveData.ContainsKey(key ?? "");

    public System.Collections.Generic.IEnumerable<string> Keys => _saveData.Keys;

    /// <summary>
    /// Rule 2 of the save contract: nothing is written before the player's save arrives.
    ///
    /// Until <see cref="DataReady"/> is true the game cannot know whether this player is new —
    /// and on a browser they have never used, every local value reads as "new". A write made in
    /// that window carries this browser's blank state and lands on top of the account save still
    /// in flight. That is not hypothetical: it is how a real player's progress was replaced by
    /// zeroes.
    ///
    /// Dropped and named, never queued. Queuing would preserve values the game computed from a
    /// state it should not have acted on — the same bug, delayed.
    /// </summary>
    private bool RequireDataReady(string call)
    {
        if (DataReady) return true;
        Debug.LogWarning(
            $"[GameHubBridge] {call} was called before the player's save arrived, so it was dropped. " +
            "Wait for DataReady (or OnDataChanged) before writing — until then a brand-new browser " +
            "and a brand-new player look identical.");
        return false;
    }

    public void SetItem(string key, string value)
    {
        _usedSaveApi = true;
        if (string.IsNullOrEmpty(key)) return;
        if (!RequireDataReady("SetItem")) return;
        _saveData[key] = value ?? "";
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_DataSetItem(key, value ?? "");
#else
        Debug.Log($"[GameHubBridge] SetItem {key}={value}");
#endif
    }

    public void SetInt(string key, int value) => SetItem(key, value.ToString(System.Globalization.CultureInfo.InvariantCulture));
    public void SetFloat(string key, float value) => SetItem(key, Invariant(value));
    public void SetBool(string key, bool value) => SetItem(key, value ? "1" : "0");

    public int GetInt(string key, int fallback = 0)
    {
        var raw = GetItem(key);
        return int.TryParse(raw, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var v) ? v : fallback;
    }

    public float GetFloat(string key, float fallback = 0f)
    {
        var raw = GetItem(key);
        return float.TryParse(raw, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var v) ? v : fallback;
    }

    public bool GetBool(string key, bool fallback = false)
    {
        var raw = GetItem(key);
        if (string.IsNullOrEmpty(raw)) return fallback;
        return raw == "1" || raw == "true" || raw == "True";
    }

    public void RemoveItem(string key)
    {
        if (string.IsNullOrEmpty(key)) return;
        if (!RequireDataReady("RemoveItem")) return;
        _saveData.Remove(key);
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_DataRemoveItem(key);
#else
        Debug.Log($"[GameHubBridge] RemoveItem {key}");
#endif
    }

    public void ClearData()
    {
        if (!RequireDataReady("ClearData")) return;
        _saveData.Clear();
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_DataClear();
#else
        Debug.Log("[GameHubBridge] ClearData");
#endif
    }

    /// <summary>Writes pending changes now instead of waiting for the debounce.
    /// You rarely need this — the SDK already forces a write when the tab is hidden
    /// or closed.</summary>
    public void FlushData()
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_DataFlush();
#else
        Debug.Log("[GameHubBridge] FlushData");
#endif
    }

    /// <summary>When the platform last accepted a write, ISO-8601. Null if it never has.</summary>
    public string SaveUpdatedAt { get; private set; }

    public void OnGameHubDataState(string json)
    {
        SaveMode = ReadJsonString(json, "mode") ?? SaveMode;
        LoggedIn = ReadJsonBool(json, "loggedIn");
        SaveUpdatedAt = ReadJsonString(json, "updatedAt") ?? SaveUpdatedAt;

        var map = ReadJsonStringMap(json, "data");
        if (map != null)
        {
            _saveData.Clear();
            foreach (var pair in map) _saveData[pair.Key] = pair.Value;
        }

        DataReady = true;
        OnDataChanged?.Invoke();
    }

    public void OnGameHubDataError(string json)
    {
        var message = ReadJsonString(json, "message") ?? "Save failed.";
        Debug.LogWarning($"[GameHubBridge] Data error: {message}");
        OnDataError?.Invoke(message);
    }

    // JsonUtility cannot deserialize a dictionary, and the save map is by definition
    // arbitrary keys, so the values we care about are pulled out by hand. Our own API
    // is the only producer of this payload and it always sends a flat string->string
    // map, which is what keeps this small.

    private static string ReadJsonString(string json, string field)
    {
        var at = FindField(json, field);
        if (at < 0) return null;
        while (at < json.Length && json[at] != '"' && json[at] != ',' && json[at] != '}') at++;
        if (at >= json.Length || json[at] != '"') return null;
        return ReadString(json, ref at);
    }

    private static double? ReadJsonNumber(string json, string field)
    {
        var at = FindField(json, field);
        if (at < 0) return null;

        var start = at;
        while (at < json.Length && (char.IsDigit(json[at]) || json[at] == '-' || json[at] == '+' ||
                                    json[at] == '.' || json[at] == 'e' || json[at] == 'E')) at++;
        if (at == start) return null; // null, or a string where a number was expected

        return double.TryParse(json.Substring(start, at - start), System.Globalization.NumberStyles.Float,
                               System.Globalization.CultureInfo.InvariantCulture, out var value)
            ? value
            : (double?)null;
    }

    private static bool ReadJsonBool(string json, string field)
    {
        var at = FindField(json, field);
        if (at < 0) return false;
        while (at < json.Length && char.IsWhiteSpace(json[at])) at++;
        return at + 4 <= json.Length && json.Substring(at, 4) == "true";
    }

    /// <summary>Pulls a flat string-to-string object out of a JSON payload.
    /// Exposed because a game with its own backend gets the same shape back from it
    /// and should not have to bring in a JSON library just to read a save map.</summary>
    public static System.Collections.Generic.Dictionary<string, string> ParseStringMap(string json, string field)
    {
        return ReadJsonStringMap(json, field);
    }

    private static System.Collections.Generic.Dictionary<string, string> ReadJsonStringMap(string json, string field)
    {
        var at = FindField(json, field);
        if (at < 0) return null;
        while (at < json.Length && json[at] != '{' && json[at] != 'n') at++;
        if (at >= json.Length || json[at] != '{') return null;
        at++;

        var map = new System.Collections.Generic.Dictionary<string, string>();
        while (at < json.Length)
        {
            while (at < json.Length && (char.IsWhiteSpace(json[at]) || json[at] == ',')) at++;
            if (at >= json.Length || json[at] == '}') break;
            if (json[at] != '"') break;

            var key = ReadString(json, ref at);
            while (at < json.Length && (char.IsWhiteSpace(json[at]) || json[at] == ':')) at++;
            if (at >= json.Length || json[at] != '"') break;

            map[key] = ReadString(json, ref at);
        }
        return map;
    }

    /// <summary>
    /// The raw text of a nested object field, braces included, or "" when it is absent.
    ///
    /// Every other reader here works on top-level fields only — FindField stops at the first
    /// matching "name": in the string. `device` is the first nested object any game needs to
    /// read, so it gets the smallest thing that works: find the field, then walk to its matching
    /// close brace counting depth, ignoring braces inside strings.
    /// </summary>
    private static string ReadJsonObject(string json, string field)
    {
        if (string.IsNullOrEmpty(json)) return "";
        var at = FindField(json, field);
        if (at < 0) return "";
        while (at < json.Length && char.IsWhiteSpace(json[at])) at++;
        if (at >= json.Length || json[at] != '{') return "";

        var start = at;
        var depth = 0;
        var inString = false;
        for (; at < json.Length; at++)
        {
            var c = json[at];
            if (inString)
            {
                if (c == '\\') { at++; continue; }
                if (c == '"') inString = false;
                continue;
            }
            if (c == '"') { inString = true; continue; }
            if (c == '{') depth++;
            else if (c == '}')
            {
                depth--;
                if (depth == 0) return json.Substring(start, at - start + 1);
            }
        }
        return "";
    }

    /// <summary>Index just past the colon of a top-level "field": in the payload.</summary>
    private static int FindField(string json, string field)
    {
        if (string.IsNullOrEmpty(json)) return -1;
        var needle = "\"" + field + "\"";
        var at = json.IndexOf(needle, System.StringComparison.Ordinal);
        if (at < 0) return -1;
        at += needle.Length;
        while (at < json.Length && (char.IsWhiteSpace(json[at]) || json[at] == ':')) at++;
        return at;
    }

    /// <summary>Reads one JSON string starting at the opening quote, honouring escapes.
    /// Leaves the index just past the closing quote.</summary>
    private static string ReadString(string json, ref int at)
    {
        var sb = new System.Text.StringBuilder();
        at++; // opening quote
        while (at < json.Length)
        {
            var c = json[at++];
            if (c == '"') break;
            if (c != '\\') { sb.Append(c); continue; }
            if (at >= json.Length) break;

            var esc = json[at++];
            switch (esc)
            {
                case 'n': sb.Append('\n'); break;
                case 'r': sb.Append('\r'); break;
                case 't': sb.Append('\t'); break;
                case 'b': sb.Append('\b'); break;
                case 'f': sb.Append('\f'); break;
                case 'u':
                    if (at + 4 <= json.Length &&
                        int.TryParse(json.Substring(at, 4), System.Globalization.NumberStyles.HexNumber,
                                     System.Globalization.CultureInfo.InvariantCulture, out var code))
                    {
                        sb.Append((char)code);
                        at += 4;
                    }
                    break;
                default: sb.Append(esc); break; // covers \" \\ \/
            }
        }
        return sb.ToString();
    }

    /// <summary>A challenge is starting. Payload is the raw JSON the platform sent.</summary>
    public event System.Action<string> OnChallengeStart;

    /// <summary>Standings during a challenge.</summary>
    public event System.Action<string> OnChallengeLeaderboard;

    /// <summary>The challenge is over.</summary>
    public event System.Action<string> OnChallengeEnd;

    /// <summary>How this game was opened: role, preview, orientation and the rest.</summary>
    public event System.Action<string> OnContext;

    // These four arrive from the .jslib and, until package 4.0.0, went no further than a
    // Debug.Log — the message reached C# and there was no way for a game to act on it. A
    // Unity game could be told a challenge had started and had no means of hearing it.
    //
    // The payload stays raw JSON rather than a parsed type: these carry game-defined shapes,
    // and UnityEngine.JsonUtility cannot deserialise the dictionaries most of them contain.
    // Parse with whatever your game already uses.
    public void OnGameHubChallengeStart(string json) => OnChallengeStart?.Invoke(json ?? "{}");
    public void OnGameHubChallengeLeaderboard(string json) => OnChallengeLeaderboard?.Invoke(json ?? "{}");
    public void OnGameHubChallengeEnd(string json) => OnChallengeEnd?.Invoke(json ?? "{}");
    public void OnGameHubContext(string json)
    {
        var text = json ?? "{}";
        OnContext?.Invoke(text);

        var raw = ReadJsonObject(text, "device");
        if (raw.Length == 0) return;   // no device in this context: keep the one we have

        var input = ReadJsonObject(raw, "input");
        Device = new GameHubDevice
        {
            Type = ReadJsonString(raw, "type"),
            Touch = ReadJsonBool(input, "touch"),
            Keyboard = ReadJsonBool(input, "keyboard"),
            Mouse = ReadJsonBool(input, "mouse"),
            Gamepad = ReadJsonBool(input, "gamepad"),
            Source = ReadJsonString(raw, "source"),
        };
        OnDevice?.Invoke(Device);
    }

    /// <summary>
    /// What the player is playing on. Decided by the platform, not by the build.
    ///
    /// `Type` is one of "mobile", "tablet", "desktop". `Source` is "platform" when the host
    /// told us, and "local" when the SDK guessed because no host was present — which in a real
    /// WebGL build served by the platform never happens.
    /// </summary>
    public struct GameHubDevice
    {
        public string Type;
        public bool Touch;
        public bool Keyboard;
        public bool Mouse;
        public bool Gamepad;
        public string Source;
    }

    /// <summary>The device this game is running on. Type is null until the first context arrives.</summary>
    public GameHubDevice Device { get; private set; }

    /// <summary>
    /// The device is known. Swap your controls here.
    ///
    /// Fires once at handshake, and it is not required — a game that ignores it is not penalised
    /// and is treated as supporting every device.
    /// </summary>
    public event System.Action<GameHubDevice> OnDevice;

    // ---- Am I on the platform? --------------------------------------------------
    //
    // A Unity game could not answer this. The .jslib subscribes to every platform message on
    // the game's behalf whether a host is there or not, and OnContext arrives either way
    // carrying a locally guessed context — so a game inside the player page and a game opened
    // from a file:// URL looked identical from C#.
    //
    // The SDK now says it outright, and says NO as definitely as it says yes. That second half
    // is the important one: a signal that only ever fires on success leaves a genuinely
    // standalone game waiting for ever for a callback that is never coming.

    /// <summary>What the platform acknowledged, or why it did not.</summary>
    public struct GameHubConnection
    {
        /// <summary>True when this game is running inside the platform and the bridge handshook.</summary>
        public bool Connected;
        /// <summary>Why not, when Connected is false: "standalone" or "editor".</summary>
        public string Reason;
        public string SessionId;
        public string GameId;
        public string Slug;
        /// <summary>How the game was opened: "player", "dashboard-preview", and so on.</summary>
        public string Role;
        public bool Preview;
        /// <summary>The SDK version the platform serving this game is on. Null if it did not say.</summary>
        public string PlatformVersion;
        /// <summary>The wire protocol both sides are speaking. This, not a version, decides compatibility.</summary>
        public int Protocol;
    }

    /// <summary>The whole answer. Connected is false until the acknowledgment lands.</summary>
    public GameHubConnection Connection { get; private set; }

    /// <summary>True once the platform has acknowledged this game.</summary>
    public bool IsConnected => Connection.Connected;

    /// <summary>
    /// Whether the question has been answered at all.
    ///
    /// Read this before treating IsConnected == false as "offline". For the first moments of a
    /// page load the honest answer is "not yet", and a game that showed its offline screen on
    /// a bare false would flash it on every single load.
    /// </summary>
    public bool ConnectionKnown { get; private set; }

    private System.Action<GameHubConnection> _onConnection;

    /// <summary>
    /// Called once there is an answer, and again if it changes.
    ///
    /// Fires immediately for a handler added after the answer is already in — which is the
    /// normal case, not an edge one: Awake() starts the .jslib, which is answered at once when
    /// the handshake has already happened, so the acknowledgment routinely reaches this class
    /// before any game's Start() has run.
    /// </summary>
    public event System.Action<GameHubConnection> OnConnection
    {
        add
        {
            _onConnection += value;
            if (ConnectionKnown && value != null) value(Connection);
        }
        remove { _onConnection -= value; }
    }

    /// <summary>Called by the .jslib. Not for games to call.</summary>
    public void OnGameHubConnection(string json)
    {
        var text = json ?? "{}";
        var next = new GameHubConnection
        {
            Connected = ReadJsonBool(text, "connected"),
            Reason = ReadJsonString(text, "reason"),
            SessionId = ReadJsonString(text, "sessionId"),
            GameId = ReadJsonString(text, "gameId"),
            Slug = ReadJsonString(text, "slug"),
            Role = ReadJsonString(text, "role"),
            Preview = ReadJsonBool(text, "preview"),
            PlatformVersion = ReadJsonString(text, "platformVersion"),
            Protocol = (int)(ReadJsonNumber(text, "protocol") ?? 0),
        };
        SetConnection(next);
    }

    private void SetConnection(GameHubConnection next)
    {
        var was = Connection;
        var same = ConnectionKnown &&
                   was.Connected == next.Connected &&
                   was.SessionId == next.SessionId &&
                   was.GameId == next.GameId;
        Connection = next;
        ConnectionKnown = true;
        if (same) return;   // the host re-sent init; one connection is one acknowledgment
        _onConnection?.Invoke(next);
    }

    /// <summary>
    /// Declare the devices this game is built for, e.g. DeclareDeviceSupport("desktop").
    ///
    /// This only restricts your own game. The platform shows players on other devices a note
    /// saying what the game is built for; it does not stop them playing. Declaring nothing
    /// means every device.
    /// </summary>
    public void DeclareDeviceSupport(params string[] types)
    {
        var list = types ?? new string[0];
        var json = new System.Text.StringBuilder("[");
        for (var i = 0; i < list.Length; i++)
        {
            if (i > 0) json.Append(',');
            json.Append('"').Append(Escape(list[i] ?? "")).Append('"');
        }
        json.Append(']');
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_DeclareDevices(json.ToString());
#else
        Debug.Log("[GameHub] DeclareDeviceSupport " + json);
#endif
    }
    /// <summary>True while the platform is showing the game fullscreen.</summary>
    public bool IsFullscreen { get; private set; }

    /// <summary>The platform entered or left fullscreen. Re-layout if your UI needs it.
    /// Subscribing is what tells the platform you handle fullscreen at all.</summary>
    public event System.Action<bool> OnFullscreenChanged;

    public void OnGameHubFullscreen(string json)
    {
        Ack("gamehub:screen:set", OnFullscreenChanged != null);

        var next = ReadJsonBool(json, "fullscreen");
        if (next == IsFullscreen) return;
        IsFullscreen = next;
        OnFullscreenChanged?.Invoke(next);
    }
    // ---- Ads --------------------------------------------------------------------
    //
    // Rewarded ads are a PLATFORM overlay, drawn over the game frame. The game does not
    // render the ad, does not time it, and does not get to say whether it was watched — a
    // game cannot be trusted to report that, so the decision stays outside the iframe.
    //
    // What the ad PAYS is entirely yours. An ad your game asked for grants no Flux Coins:
    // you clear the boss level, you unlock the skin, you refill the lives — whatever your
    // own economy says, granted by your own code when rewarded is true.
    //
    // (The platform has its own "watch an ad for Flux" button in its UI. That one belongs
    // to the platform, the player starts it deliberately, and it has nothing to do with
    // your game.)
    //
    // Pause and mute yourself when OnAdStarted fires; the platform will not do it for you
    // beyond muting the frame. Only pay out when OnAdFinished reports rewarded: true.

    /// <summary>True while a platform ad is on screen.</summary>
    public bool AdShowing { get; private set; }

    public event System.Action OnAdStarted;

    /// <summary>The ad finished. true = the player watched it to the end, so grant whatever
    /// YOUR game promised. false = they skipped it or it failed, so grant nothing.
    ///
    /// There is no balance here any more, because an ad your game asked for does not move
    /// the player's Flux balance at all.</summary>
    public event System.Action<bool> OnAdFinished;

    /// <summary>Called after a natural game break, including no-fill. Never grants a reward.
    /// Keep the game paused until this event fires, then resume.</summary>
    public event System.Action<bool, string> OnCommercialBreakFinished;
    private string _pendingCommercialBreakId;

    /// <summary>Offer the platform a safe level or session completion. Never call during play.</summary>
    public void CommercialBreak(string reason = "level-complete")
    {
        if (reason != "level-complete" && reason != "session-complete")
        {
            OnCommercialBreakFinished?.Invoke(false, "invalid-break");
            return;
        }
        if (_pendingCommercialBreakId != null)
        {
            OnCommercialBreakFinished?.Invoke(false, "already-showing");
            return;
        }
        _pendingCommercialBreakId = System.Guid.NewGuid().ToString("N");
        var json = $"{{\"requestId\":\"{_pendingCommercialBreakId}\",\"reason\":\"{reason}\"}}";
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_Emit("gamehub:ad:break", json);
#else
        _pendingCommercialBreakId = null;
        OnCommercialBreakFinished?.Invoke(false, "editor");
#endif
    }

    public void OnGameHubAdBreakResult(string json)
    {
        var requestId = ReadJsonString(json, "requestId");
        if (string.IsNullOrEmpty(_pendingCommercialBreakId) || requestId != _pendingCommercialBreakId) return;
        _pendingCommercialBreakId = null;
        OnCommercialBreakFinished?.Invoke(ReadJsonBool(json, "shown"), ReadJsonString(json, "reason"));
    }

    public void ShowRewardedAd(string placement = "game")
    {
        var json = $"{{\"type\":\"rewarded\",\"placement\":\"{Escape(placement)}\"}}";
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_ShowRewardedAd(json);
#else
        Debug.Log($"[GameHubBridge] ShowRewardedAd {json} (no platform in the editor)");
#endif
    }

    public void OnGameHubAdState(string json)
    {
        var status = ReadJsonString(json, "status") ?? "";

        if (status == "started")
        {
            AdShowing = true;
            OnAdStarted?.Invoke();
            return;
        }

        AdShowing = false;
        OnAdFinished?.Invoke(status == "rewarded");
    }

    // ---- Player identity --------------------------------------------------------

    /// <summary>Pseudonymous id for this player *in this game*. Null until the user
    /// state arrives, and null for guests.
    ///
    /// This is what a game with its own backend keys its records on. It is derived
    /// from the platform user and the game, so it is stable forever for this player
    /// here. The identifier itself is not comparable across games; email and the
    /// raw user id in the web payload can still identify the same player.</summary>
    public string PlayerId { get; private set; }

    public string DisplayName { get; private set; }
    public string Username { get; private set; }
    public string AvatarPath { get; private set; }

    /// <summary>The player's email address, or null.
    ///
    /// Supplied for signed-in players when this game calls RequestUserState().
    /// Guests receive null. Use PlayerId for records in backend save mode.</summary>
    public string Email { get; private set; }

    /// <summary>True when the identity reply contained an email address.</summary>
    public bool EmailShared { get; private set; }

    /// <summary>Fires when a requested identity reply arrives.</summary>
    public event System.Action OnUserChanged;

    /// <summary>Fires with sign-in status only. RequestUserState() to refresh profile fields.</summary>
    public event System.Action<bool> OnAuthChanged;

    public void OnGameHubAuthChanged(string json)
    {
        LoggedIn = ReadJsonBool(json, "loggedIn");
        PlayerId = null;
        Username = null;
        DisplayName = null;
        AvatarPath = null;
        Email = null;
        EmailShared = false;
        OnAuthChanged?.Invoke(LoggedIn);
    }

    public void OnGameHubUserState(string json)
    {
        LoggedIn = ReadJsonBool(json, "loggedIn");
        PlayerId = ReadJsonString(json, "playerId");
        Username = ReadJsonString(json, "username");
        DisplayName = ReadJsonString(json, "displayName");
        AvatarPath = ReadJsonString(json, "avatarPath");
        Email = ReadJsonString(json, "email");
        EmailShared = ReadJsonBool(json, "emailShared");
        OnUserChanged?.Invoke();
    }
    public void OnGameHubWalletState(string json)
    {
        WalletCurrency = ReadJsonString(json, "currency") ?? WalletCurrency;

        var raw = ReadJsonNumber(json, "fluxCoins");
        if (!raw.HasValue) return;

        FluxCoins = (int)raw.Value;
        OnWalletChanged?.Invoke(FluxCoins);
    }

    public void OnGameHubWalletError(string json)
    {
        var message = ReadJsonString(json, "message") ?? "Wallet call failed.";
        Debug.LogWarning($"[GameHubBridge] Wallet error: {message}");
        OnWalletError?.Invoke(message);
    }

    // ---- Casino -----------------------------------------------------------------
    //
    // Only for games an admin has registered as casino-class. Every other game's round is
    // refused by the server, which is why this being present for everyone is harmless.
    //
    //     YOU SEND A BET. YOU NEVER SEND A PAYOUT.
    //
    // There is no parameter here for an outcome, a multiplier or a payout — not validated away,
    // simply absent. The server owns the paytable and settles the money in one transaction;
    // your game renders a result that has already happened.
    //
    // JS returns a promise and C# cannot await one, so every result — from Round, Seed and
    // RotateSeed alike — comes back through OnCasinoResult. Match it to your round with the
    // roundKey you sent.

    /// <summary>The server's answer to a round, a seed request, or a rotation. Raw JSON:
    /// { ok, outcome, multiplier, bet, payout, balance, nonce, roll, serverSeedHash, roundKey }.</summary>
    public event System.Action<string> OnCasinoResult;

    /// <summary>
    /// Play one round. <paramref name="roundKey"/> is an idempotency key and is unique
    /// server-side: retry with the same one after a dropped connection and you get the SAME
    /// result back, not a second spin and not a second charge.
    /// </summary>
    public void CasinoRound(string mode, int bet, string roundKey)
    {
        if (string.IsNullOrEmpty(mode) || bet <= 0)
        {
            Debug.LogWarning("[GameHubBridge] CasinoRound needs a mode and a positive bet.");
            return;
        }

        var json = $"{{\"mode\":\"{Escape(mode)}\",\"bet\":{bet},\"roundKey\":\"{Escape(roundKey ?? "")}\"}}";
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_CasinoRound(json);
#else
        Debug.Log($"[GameHubBridge] CasinoRound {json}");
#endif
    }

    /// <summary>Asks for the current provably-fair commitment.</summary>
    public void CasinoSeed()
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_CasinoSeed();
#else
        Debug.Log("[GameHubBridge] CasinoSeed");
#endif
    }

    /// <summary>
    /// Rotates the seed, which REVEALS the old server seed so the player can recompute every
    /// round they played against it. Let them choose <paramref name="clientSeed"/> — that is the
    /// half we do not control, and it is what makes the proof worth anything.
    /// </summary>
    public void CasinoRotateSeed(string clientSeed = null)
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_CasinoRotateSeed(clientSeed ?? "");
#else
        Debug.Log($"[GameHubBridge] CasinoRotateSeed {clientSeed}");
#endif
    }

    public void OnGameHubCasinoResult(string json) => OnCasinoResult?.Invoke(json ?? "{}");

    /// <summary>A control was pressed on a player's phone. Raw JSON: the schema is yours.</summary>
    public event System.Action<string> OnPocketInput;

    /// <summary>
    /// Where a phone is pointing, in motion mode. See <see cref="OnPocketMotion"/>.
    /// </summary>
    public struct PocketMotion
    {
        /// <summary>The seat, from 1.</summary>
        public int playerSlot;
        /// <summary>-1 at the left edge of the screen, 1 at the right edge.</summary>
        public float x;
        /// <summary>-1 at the bottom, 1 at the top. A raised phone goes beyond.</summary>
        public float y;
        /// <summary>How fast the phone is turning, in degrees per second.</summary>
        public float speed;
        /// <summary>Milliseconds on that phone's own clock. Only for the time between two readings.</summary>
        public double at;
    }

    /// <summary>
    /// A phone moved. Arrives up to 60 times a second for each phone, so do
    /// little in here: keep the latest reading, and act on it in Update.
    /// </summary>
    public event System.Action<PocketMotion> OnPocketMotion;

    /// <summary>A phone joined.</summary>
    public event System.Action<string> OnPocketPlayerJoined;

    /// <summary>A phone came back after dropping.</summary>
    public event System.Action<string> OnPocketPlayerReconnected;

    /// <summary>A phone left.</summary>
    public event System.Action<string> OnPocketPlayerLeft;

    /// <summary>The player asked to share a score card.</summary>
    public event System.Action<string> OnLeaderboardSharing;

    /// <summary>
    /// How phones join this Pocket Console room, for the game to show on its own lobby (4.9.0).
    /// </summary>
    public sealed class PocketRoomInfo
    {
        /// <summary>The six-digit room code, e.g. "400282". Empty until the room is open.</summary>
        public string Code = "";
        /// <summary>The link a phone opens to join (the QR's target).</summary>
        public string JoinUrl = "";
        /// <summary>A PNG data URL of <see cref="JoinUrl"/> as a QR code, drawn by the platform. May be empty.</summary>
        public string QrDataUrl = "";
        /// <summary>Seats in the room.</summary>
        public int Seats;

        /// <summary>The code spaced for reading across a room: "400 282".</summary>
        public string SpacedCode => Code.Length == 6 ? Code.Substring(0, 3) + " " + Code.Substring(3) : Code;

        /// <summary>
        /// The QR as PNG bytes, or null when the platform sent none. Make a texture with
        /// <c>var t = new Texture2D(2, 2); t.filterMode = FilterMode.Point; t.LoadImage(bytes);</c>
        /// (point filtering keeps it sharp when scaled up).
        /// </summary>
        public byte[] QrPng()
        {
            int comma = QrDataUrl.IndexOf(',');
            if (comma < 0 || !QrDataUrl.StartsWith("data:image/png;base64")) return null;
            try { return System.Convert.FromBase64String(QrDataUrl.Substring(comma + 1)); }
            catch (System.FormatException) { return null; }
        }
    }

    /// <summary>The last room the platform sent, or null (not a Pocket Console page, or a platform older than web SDK 2.8.0).</summary>
    public PocketRoomInfo PocketRoom { get; private set; }

    /// <summary>The room opened or changed (a new code). Read <see cref="PocketRoom"/> for one you subscribed too late to hear.</summary>
    public event System.Action<PocketRoomInfo> OnPocketRoom;

    public void OnGameHubPocketRoom(string json)
    {
        json = json ?? "{}";
        PocketRoom = new PocketRoomInfo
        {
            Code = ReadJsonString(json, "code") ?? "",
            JoinUrl = ReadJsonString(json, "joinUrl") ?? "",
            QrDataUrl = ReadJsonString(json, "qr") ?? "",
            Seats = (int)(ReadJsonNumber(json, "seats") ?? 0),
        };
        OnPocketRoom?.Invoke(PocketRoom);
    }

    // Same story as the challenge handlers above: the input arrived and stopped at a log line,
    // so Pocket Console was listed as a Unity feature that no Unity game could actually use.
    public void OnGameHubPocketInput(string json) => OnPocketInput?.Invoke(json ?? "{}");
    public void OnGameHubPocketMotion(string json)
    {
        if (OnPocketMotion == null || string.IsNullOrEmpty(json)) return;
        OnPocketMotion(new PocketMotion
        {
            playerSlot = (int)(ReadJsonNumber(json, "playerSlot") ?? 0),
            x = (float)(ReadJsonNumber(json, "x") ?? 0),
            y = (float)(ReadJsonNumber(json, "y") ?? 0),
            speed = (float)(ReadJsonNumber(json, "speed") ?? 0),
            at = ReadJsonNumber(json, "at") ?? 0,
        });
    }
    public void OnGameHubPocketPlayerJoined(string json)
    {
        // A new person in a seat: whatever was saved there is not theirs.
        var slot = (int)(ReadJsonNumber(json ?? "", "playerSlot") ?? 0);
        if (slot > 0) _seatSaves.Remove(slot);
        OnPocketPlayerJoined?.Invoke(json ?? "{}");
    }
    public void OnGameHubPocketPlayerReconnected(string json) => OnPocketPlayerReconnected?.Invoke(json ?? "{}");
    public void OnGameHubPocketPlayerLeft(string json)
    {
        // Seats above the one that left move down one, saves and all, as the platform renumbers.
        var slot = (int)(ReadJsonNumber(json ?? "", "playerSlot") ?? 0);
        if (slot > 0)
        {
            var next = new System.Collections.Generic.Dictionary<int, SeatSave>();
            foreach (var pair in _seatSaves)
            {
                if (pair.Key == slot) continue;
                next[pair.Key > slot ? pair.Key - 1 : pair.Key] = pair.Value;
            }
            _seatSaves = next;
        }
        OnPocketPlayerLeft?.Invoke(json ?? "{}");
    }

    // ---- One save per phone player (4.8.0) ---------------------------------------------
    //
    // On a Pocket Console game the screen is a display; each signed-in phone plays on its OWN
    // account's save, not the screen's (that one is SetItem/GetItem above). The platform loads it
    // when the phone joins and writes it back to that player's account as the game changes it,
    // and once more when the phone leaves. A guest phone gets an empty save for the session.
    // Seat numbers follow their player when someone leaves, like everything else in Pocket.

    private class SeatSave
    {
        public bool Ready;
        public bool SignedIn;
        public System.Collections.Generic.Dictionary<string, string> Data = new System.Collections.Generic.Dictionary<string, string>();
    }

    private System.Collections.Generic.Dictionary<int, SeatSave> _seatSaves = new System.Collections.Generic.Dictionary<int, SeatSave>();

    /// <summary>A seat's save arrived or was replaced: (playerSlot, signedIn). Re-read that seat.</summary>
    public event System.Action<int, bool> OnPocketPlayerData;

    private SeatSave Seat(int slot)
    {
        if (!_seatSaves.TryGetValue(slot, out var seat)) { seat = new SeatSave(); _seatSaves[slot] = seat; }
        return seat;
    }

    /// <summary>True once this seat's save has arrived.</summary>
    public bool PocketSaveReady(int slot) => _seatSaves.TryGetValue(slot, out var s) && s.Ready;

    /// <summary>False for a guest phone: its save lasts the session and is never kept.</summary>
    public bool PocketSaveSignedIn(int slot) => _seatSaves.TryGetValue(slot, out var s) && s.SignedIn;

    public string PocketGetString(int slot, string key, string fallback = "")
    {
        if (string.IsNullOrEmpty(key) || !_seatSaves.TryGetValue(slot, out var s)) return fallback;
        return s.Data.TryGetValue(key, out var v) ? v : fallback;
    }

    public int PocketGetInt(int slot, string key, int fallback = 0)
    {
        var raw = PocketGetString(slot, key, null);
        return int.TryParse(raw, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var v) ? v : fallback;
    }

    /// <summary>Writes one value to this seat's save. A write before the save arrives is kept and
    /// applied on top of it once it does.</summary>
    public void PocketSetString(int slot, string key, string value)
    {
        if (slot < 1 || string.IsNullOrEmpty(key)) return;
        Seat(slot).Data[key] = value ?? "";
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_PocketDataSetItem(slot, key, value ?? "");
#else
        Debug.Log($"[GameHubBridge] PocketSetString {slot} {key}={value}");
#endif
    }

    public void PocketSetInt(int slot, string key, int value) =>
        PocketSetString(slot, key, value.ToString(System.Globalization.CultureInfo.InvariantCulture));

    public void PocketRemove(int slot, string key)
    {
        if (slot < 1 || string.IsNullOrEmpty(key)) return;
        Seat(slot).Data.Remove(key);
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_PocketDataRemoveItem(slot, key);
#else
        Debug.Log($"[GameHubBridge] PocketRemove {slot} {key}");
#endif
    }

    /// <summary>Empties this seat's save (the player's account keeps the empty save).</summary>
    public void PocketClear(int slot)
    {
        if (!_seatSaves.TryGetValue(slot, out var s)) return;
        foreach (var key in new System.Collections.Generic.List<string>(s.Data.Keys)) PocketRemove(slot, key);
    }

    /// <summary>Sends this seat's pending writes now. The platform also writes when the phone leaves.</summary>
    public void PocketFlush(int slot)
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        GameHubBridge_PocketDataFlush(slot);
#else
        Debug.Log($"[GameHubBridge] PocketFlush {slot}");
#endif
    }

    public void OnGameHubPocketPlayerData(string json)
    {
        var slot = (int)(ReadJsonNumber(json ?? "", "playerSlot") ?? 0);
        if (slot < 1) return;
        var seat = Seat(slot);
        seat.Ready = true;
        seat.SignedIn = ReadJsonBool(json, "signedIn");
        var map = ReadJsonStringMap(json, "data");
        if (map != null)
        {
            seat.Data.Clear();
            foreach (var pair in map) seat.Data[pair.Key] = pair.Value;
        }
        OnPocketPlayerData?.Invoke(slot, seat.SignedIn);
    }

    // ---- Phones only, while phones are playing (4.7.0) --------------------------------
    //
    // While any phone is connected, the SDK drops keyboard, mouse, touch and gamepad input
    // before Unity sees it, so nobody at the computer can play along. Nothing to code for that.
    // When no phone has been connected for 2 minutes, on-screen controls come back.
    // Use this to show "use your phone" or to bring a keyboard player back.

    /// <summary>True while phones are in control and on-screen input is ignored.</summary>
    public bool PhonesInControl { get; private set; }

    /// <summary>Phones took control (true), or on-screen controls came back (false).</summary>
    public event System.Action<bool> OnPhonesInControlChanged;

    public void OnGameHubControlMode(string json)
    {
        var phones = ReadJsonString(json, "mode") == "phone";
        if (phones == PhonesInControl) return;
        PhonesInControl = phones;
        OnPhonesInControlChanged?.Invoke(phones);
    }
    public void OnGameHubLeaderboardSharing(string json) => OnLeaderboardSharing?.Invoke(json ?? "{}");

    private static string Escape(string value)
    {
        return (value ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
    }

    private static string Invariant(double value)
    {
        return value.ToString(System.Globalization.CultureInfo.InvariantCulture);
    }
}
