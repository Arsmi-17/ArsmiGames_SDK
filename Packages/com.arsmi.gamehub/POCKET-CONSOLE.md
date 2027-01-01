# Pocket Console

A player's phone becomes the controller for a game running on a desktop screen. They scan a code,
their phone shows **your** buttons, and their presses arrive in your game.

Your game ships two things: the game, and a **controller** — a folder of plain HTML, CSS and JS that
renders the pad. There is no build step and no framework.

```
phone (your controller HTML)  ──press──▶  realtime server  ──▶  platform  ──▶  your game
                              ◀──screen──                                     PocketState(...)
```

---

## 1. Desktop only

Pocket Console appears when the browser matches:

```
(min-width: 1024px) and (pointer: fine)
```

Width alone cannot tell a landscape tablet from a laptop; `pointer: fine` can. On a phone or tablet
the feature is **absent** — not merely hidden. The code is behind a dynamic import, so a phone never
downloads it: the player is already holding the screen, and there is no second device to join with.

Nothing is required from you for this. Do not add your own device checks.

---

## 2. The controller

One folder, one manifest.

```
MyController/
  pocket.controller.json
  controller/
    index.html
    controller.css
    controller.js
```

Scaffold it — this generates all four files from the manifest, and never overwrites one you have
edited:

```
npm run pocket:init "--" --project=path/to/MyController --unity
```

> **PowerShell:** the `"--"` must be quoted exactly like that. A bare `--` is swallowed by
> PowerShell 5.1 and your arguments never reach the script. Also note `npm run` sets the working
> directory to the repo root, **not** the folder you typed the command in — so always pass
> `--project`.

### pocket.controller.json

```json
{
  "title": "Cat Slide",
  "slug": "cat-slide",
  "maxPlayers": 4,
  "entry": "controller/index.html",
  "screens": [
    { "id": "menu", "default": true },
    { "id": "level-select" },
    { "id": "playing" }
  ],
  "controls": [
    { "id": "start", "label": "Play",  "group": "actions", "screen": "menu" },
    { "id": "left",  "label": "◀",     "group": "dpad",    "screen": ["level-select", "playing"] },
    { "id": "right", "label": "▶",     "group": "dpad",    "screen": ["level-select", "playing"] }
  ]
}
```

- `maxPlayers: 1` is single-player. There is no separate single-player mode — one seat is a room of
  one.
- `screen` on a control takes a string **or an array**. Omit it and the control appears on every
  screen.
- Exactly one screen may be `default`. It is what a phone shows before your game has spoken.
- Screen ids match `^[a-z0-9][a-z0-9_-]*$`. They are yours; no name is reserved and nothing in the
  protocol understands any of them.

### Motion mode

The phone itself can be the controller: a knife, a torch, a bat. Add `motion` to the manifest.

```json
"motion": true
"motion": { "screen": "playing", "range": 36 }
```

- `screen` takes a string or an array, like a control. Omit it and motion is offered on every screen.
- `range` is how many degrees of turning cross the whole screen, from 20 to 120. The default is 52.
  Fewer degrees means smaller hand movements.
- A game played only by motion needs no `controls`.

The generated controller gets a large **Centre** button on those screens. The player points at the
screen and taps it, and that direction becomes the middle. Nothing is sent before that.

The controller does not read the sensors. It asks the page around it, which does:

| message | direction | meaning |
| --- | --- | --- |
| `gamehub:pocket:motion` `{ action, range }` | controller to page | `"centre"`, `"start"` or `"stop"` |
| `gamehub:pocket:motion_state` `{ state }` | page to controller | `ready`, `centred`, `tilted`, `denied`, `insecure`, `unsupported`, `off` |

So an improvement to how motion feels reaches every published game without a new controller upload.

### Declared screens, dynamic payload

Every screen ships **in your markup**, as a `[data-screen]` section:

```html
<section class="screen" data-screen="menu">
  <button class="btn" type="button" data-control="start">Play</button>
</section>
<section class="screen" data-screen="playing" hidden>
  <button class="btn" type="button" data-control="left">◀</button>
</section>
```

Your game only ever names *which* screen is active, and may attach opaque `data` alongside. It never
sends a layout.

That is a deliberate limit. A game that pushed markup could not be checked before it ran, and the
publish gate — which reads your manifest and refuses a controller that disagrees with your game —
would have nothing to read. Declared screens are what make the controller reviewable.

---

## 3. The game

### Unity

```csharp
void Start()
{
    var hub = GameHubBridge.Instance;

    hub.OnPocketInput += HandlePocketInput;   // BEFORE PocketReady — see below
    hub.PocketReady(4);                       // seats. Always explicit.
    hub.PocketState("menu");                  // where everybody starts
}
```

**Subscribe before `PocketReady`.** The bridge reports pocket support by testing whether
`OnPocketInput` has a subscriber. The other order announces your game as not supporting the thing it
supports, and the publish gate then refuses it.

**Pass the seat count explicitly.** The realtime server only ever *widens* a session's seat count, so
one defaulted call leaves the room bigger than the game for the rest of the session.

Every phone in a seat opens your controller by itself when your game is on the screen. A phone beyond
`maxPlayers` keeps the horn and emojis until a seat is free, and until your game sends `ready` only
the first phone gets a controller.

### Reading a press

The control is **nested**:

```json
{ "playerSlot": 1, "sequence": 4, "input": { "control": "left", "pressed": true } }
```

Read `control` off the top level and you get `null`, every press hits your guard, and the press still
acks as handled — so your logs look perfect and the game does nothing. This is the single most common
integration bug.

```csharp
[Serializable] class Envelope { public int playerSlot; public Body input; }
[Serializable] class Body { public string control; public bool pressed; }

void HandlePocketInput(string json)
{
    var envelope = JsonUtility.FromJson<Envelope>(json);
    var body = envelope?.input;
    if (body == null || !body.pressed || string.IsNullOrEmpty(body.control)) return;

    switch (body.control) { /* ... */ }
}
```

Act on **presses only**. Every control is a discrete command, so acting on both edges runs each one
twice. The controller still sends releases — the gate requires press/release symmetry — they are
simply not commands.

### Reading motion

```js
// Web. Decide what a swing hits here; draw with trackMotion.
hub.pocket.onMotion(({ playerSlot, x, y, speed }) => { if (speed > 70) slice(playerSlot, x, y); });
const track = hub.pocket.trackMotion();          // once, at start-up
function frame() { const p = track.get(1); if (p) drawBlade(p.x, p.y); requestAnimationFrame(frame); }
hub.pocket.vibrateSeat(1, 30);                   // or vibrate(30) for every phone
```

```csharp
// Unity. Keep the latest reading and use it in Update.
hub.OnPocketMotion += m => latest[m.playerSlot] = m;
hub.PocketSeatVibrate(1, 30);
```

- `x` runs from -1 (left edge) to 1 (right edge). `y` runs from -1 (bottom) to 1 (top) on a 16:9
  screen, and goes beyond when the phone is raised.
- `speed` is degrees per second. Slow pointing stays under about 70; a real swing is far above it.
- `at` is milliseconds on that phone's own clock. Never compare two phones' `at`.

Up and down come from gravity and are steady. Left and right come from a gyroscope, which slips in
fast swings, so the middle follows the player. That suits swinging. It is **not** precise enough for
aiming at something small, as in a shooting game.

When phone and computer share a network, motion travels directly between them. Otherwise it goes
through the realtime server at about 30 messages a second. The game cannot tell the difference.

### Moving a phone between screens

Two calls, and they are the whole vocabulary:

```csharp
hub.PocketState("ranking");                              // every seat
hub.PocketSeatState(2, "finished", "{\"rank\":1}");      // one seat; the others carry on
```

**There is no mode flag.** A game never declares whether it is "seat-based" — it expresses that by
which call it makes:

| situation | call |
| --- | --- |
| first finisher ends the round for everyone (a puzzle) | `PocketState("over")` |
| the others keep playing after one finishes (a race) | `PocketSeatState(slot, "finished")` |
| a race, properly | per-seat as each crosses, then `PocketState("ranking")` at the end |

These are examples, not categories. Any game combines the two however its rules require.

An all-seats push **clears** per-seat overrides — it is a new baseline. Without that, a seat left on
`finished` from the last round would stay there through the whole of the next one.

### Retention and replay

The realtime server remembers each seat's screen and replays it inside the frame that announces the
seat. So:

- a phone joining mid-round lands on the right screen before your game hears about it
- a player who reloads comes back to the screen they were on, not your default
- a screen set for a seat nobody has taken yet is delivered when they arrive

Do not push a screen in your `player_joined` handler. Replay already did it, and you would be adding
a second source of truth for the same fact.

When a player leaves, seats are **renumbered** — seat 3 becomes seat 2 — and their screens are
carried across with them. Nothing is required from you, but do not cache seat numbers across a leave.

### Rounds: joining between, not during

A room holds up to 12 phones. While your start page shows, a phone that joins gets a seat at once
and `onPlayerJoined` fires. Once play is on, tell the platform, and late phones wait instead of
dropping into the middle of a round:

```js
hub.pocket.roundStarted();   // the Play button was pressed
hub.pocket.roundEnded();     // results or start page again
```

Between the two calls, a phone that joins is told "you're in from the next round", keeps the horn and
emotes, and its `onPlayerJoined` is held and delivered when you call `roundEnded()`. A game that never
calls either lets phones join at any time.

#### The round-over card (2.5.0)

Pass the results to `roundEnded()` and the big screen shows a round-over card: the ranking in seat
colours, **Play again** and **Pick another game**. Play again reaches your game as `onNextRound`.

```js
hub.pocket.roundEnded({
  results: [{ slot: 1, score: 521, text: "8:41" }, { slot: 2, score: 595, text: "9:55" }],
  lowerIsBetter: true,   // a race: the lowest score wins. Leave it out and the highest wins.
  label: "Board 2 of 3", // optional, shown after ROUND OVER
});
hub.pocket.onNextRound(() => startNextBoard());
```

`text` is what the card prints for that player (up to 24 characters); without it the score is shown.
With no scores at all the card keeps your order. Call `roundEnded()` with no results and no card
appears, so a game that draws its own results screen keeps it.

### Phones only, while phones are playing

While **any phone is connected**, the SDK drops the keyboard, mouse, touch and gamepad at the
computer before your game sees them. Everyone plays on a phone, whether there is one player or
four. When no phone is connected any more (they left, or dropped and didn't come back), the SDK
waits **2 minutes**, then gives the on-screen controls back. A phone connecting in that time
cancels the wait.

The SDK does it: capture-phase listeners that are first on the page (it loads in `<head>`), and
`navigator.getGamepads()` answering none. So it reaches Unity without any C#. Releases and events
the game dispatches itself pass. React with `pocket.onControlMode` / `OnPhonesInControlChanged`.
It applies only after `pocket.ready` / `PocketReady`.

### Each player's own save (2.7.0 / 4.8.0)

On a Pocket Console game the big screen is only a display; the players are the phones. So each
signed-in phone plays on **its own** account's save for your game (progress, coins, what it bought
in your shop), not on the save of whoever is signed in at the screen. The platform loads it when
the phone joins, gives it to your game under that player's seat, writes your changes back to that
player's account a few seconds after each change, and once more when the phone drops or leaves.
A phone without an account plays on an empty save that lasts the visit.

```js
hub.pocket.onPlayerData(({ playerSlot, signedIn }) => {   // a seat's save arrived (or was replaced)
  const save = hub.pocket.playerData(playerSlot);
  player[playerSlot].coins = Number(save.getItem("coins")) || 0;
});
const save = hub.pocket.playerData(2);                     // seat 2's save
save.isReady(); save.isSignedIn();                         // false: a guest, nothing is kept
save.setItem("coins", 40); save.removeItem("hat"); save.getAll(); save.clear(); save.flush();
```

```csharp
hub.OnPocketPlayerData += (slot, signedIn) => coins[slot] = hub.PocketGetInt(slot, "coins");
hub.PocketSetInt(2, "coins", 40);      // PocketGetString / PocketSetString / PocketRemove / PocketClear
bool ready = hub.PocketSaveReady(2), keeps = hub.PocketSaveSignedIn(2);
```

- Use this, not `data.*` / `SetItem`, for the players of a Pocket game: those are the screen's save.
- The game must be published with **Save progress: Data Module** (platform save), the same setting
  as the single-player save. The same rules hold per seat (one whole map, adopt what arrives).
- Saves follow their player when seats renumber after a leave: seat 3's save becomes seat 2's.
- A write made before a seat's save arrives is kept and applied on top of it when it does.
- Optional: not a publish requirement. The wiring key is `pocketSave`.

### Showing the join code in your game (2.8.0 / 4.9.0)

The platform shows the room code beside the game, but a lobby that says "scan to join" on the
big screen itself reads better. The platform sends the room when the game is ready and again
whenever the code changes:

```csharp
GameHubBridge.Instance.OnPocketRoom += ShowRoom;
if (GameHubBridge.Instance.PocketRoom != null) ShowRoom(GameHubBridge.Instance.PocketRoom);

void ShowRoom(GameHubBridge.PocketRoomInfo room)
{
    codeLabel.text = room.SpacedCode;            // "400 282"
    byte[] png = room.QrPng();                   // the platform draws it: no QR library needed
    if (png == null) return;
    var qr = new Texture2D(2, 2) { filterMode = FilterMode.Point };
    if (qr.LoadImage(png)) { Destroy(qrImage.texture); qrImage.texture = qr; }
}
```

Web: `sdk.pocket.onRoom(({ code, joinUrl, qr, seats }) => ...)`, where `qr` is a PNG data URL.
In Studio's test, `joinUrl` is the test link, so a phone that scans it opens your draft.
A platform older than 2.8.0 sends nothing: keep a "join on your phone" fallback.

### Seat colours

Seats 1–12 have fixed colours, defined once in `packages/sdk/pocket/manifest.ts` (`SLOT_COLORS`). The
generated controller paints itself in its seat's colour. Use the same colour for that player on your
screen — the border of their name, their piece, their score row. That agreement is how a player finds
themselves on a shared screen, so the two lists drifting apart is a real bug even though nothing
throws.

---

## 4. Running it locally

```
npm run pocket:dev "--" --project=path/to/MyController
```

It prints a `screen` URL for this machine, a `phone` URL plus a QR code for your phone (both must be
on the same network), and the realtime server it is using. Open the phone URL, enter the 6-digit
code, and your controller loads.

Edit any controller file and the phone reloads it — the socket and the seat survive, and the screen
your game last set is re-applied, so you are not thrown back to the default on every save.

### Motion on this local tool

Browsers show motion sensors only to `https` pages, and this tool serves plain `http`. When a
controller asks for motion, the phone page therefore shows a pad: drag across it and your game
receives the same messages a moving phone sends. It proves the wiring, not the feel. Try the feel on
the published game.

### Three tiers

| tier | what is running | how |
| --- | --- | --- |
| 1 | controller only, no game | `pocket:dev` with no game |
| 2 | your game in the **Unity Editor** | `--unity-editor`, with `PocketEditorLink.cs` in the project |
| 3 | a **served build** — the real path | `--game=./Build` or a dev-server URL |

**Only tier 3 counts as evidence for publishing.** Tier 1 has no game, and tier 2 runs through an
Editor-only socket shim that never ships. Accepting either would make the gate a statement about the
harness rather than about your game.

### Tier 2, in detail

`pocket-console init --unity` writes `PocketEditorLink.cs`. Drop it in your project **once** — it
attaches itself, you do not place it on a GameObject. Then run the harness with `--unity-editor` and
press Play. A phone press runs your real `OnPocketInput` in play mode with no WebGL build in the loop,
and `PocketState` really does change your phone's screen.

Two honest limits, both by design:

- Outbound `PocketReady`/`PocketSchema` only reach a `Debug.Log` in the Editor, so the harness reads
  your seat count and controls from `pocket.controller.json` instead of from the game.
- The link's "the game subscribes to pocket input" tickbox is **you telling it**, not the Editor
  proving it. `OnPocketInput` is a C# event, and from outside the declaring class C# permits only
  `+=` and `-=` — nothing can null-test it. The gate does not trust that tickbox either way.

Requires Unity package **4.3.0 or newer**. Older packages do not raise `OnPocketStateEnvelope`, so
screens cannot leave the Editor at all — and the file will not compile.

### The realtime server

`pocket:dev` talks to the **deployed** realtime server by default. `dev` probes its `/health` at
startup and prints what it found:

```
realtime wss://…/ws  (screen channel ok)
```

If it prints `<< NO SCREEN CHANNEL`, that deployment predates the screen protocol: presses will work
and screens will not, silently — the server routes on message type with no default, so an unknown
message is accepted, matched against nothing, and dropped without an error. `dev` prints the two
commands that fix it. See `apps/realtime-server/README.md`; that directory is a mirror and does not
deploy.

---

## 5. Publishing

```
npm run pocket:check "--" --project=path/to/MyController --out=controller.zip
```

`check` reads the evidence `pocket:dev` recorded (`.pocket/tape.json`) and refuses to write an archive
until the run proves the controller works. What it enforces:

- **Tier-3 presses exist at all.** Nothing else is evidence.
- **Every declared control was pressed**, and press/release counts match **per seat**. (Globally was
  not enough: seat 1 sending two downs and seat 2 two ups used to pass because 2 = 2.)
- **Motion reached the game and the game took it**, if the manifest declares `motion`.
- **The game acked each control** — for web games. For Unity this is waived and *said out loud*,
  because `GameHubBridge.jslib` subscribes on every game's behalf, so every Unity build acks true
  whatever its C# does. Unity's evidence is the wiring bit that only C# can report.
- **The game reported `pocket: true`** and sent `pocket:ready`.
- **Every declared screen was actually displayed** during the run. A screen you declared but never
  drove into is untested, and untested is a failure.
- **The game never asked for an undeclared screen.** On a phone that leaves the wrong pad up and the
  player stuck. Both rules exist because rule 1 alone reports `"car-select" was never displayed` for a
  game that typed `car_select` — true, and silent about the actual cause.
- Duplicate input sequence numbers fail; forward gaps only warn (a phone that sent `launch_game`
  leaves a legitimate hole).

A manifest with **no** screens produces no screen rules at all. Screens are opt-in.

### What ships

The archive is **one self-contained HTML file**. `check` inlines your CSS and JS into the entry
document, so a phone makes one request instead of three or four. The ceiling is 2 MB — a phone
downloads all of it before showing a button.

A `type="module"` script containing `import`/`export` cannot be inlined and is refused rather than
silently broken.

Served controllers are cached hard (`immutable`, one year) **only** when the URL carries a `?v=`
stamp; without one they are `must-revalidate`, because storage paths are overwritable and promising
immutability for a mutable path is a lie that outlives the mistake by a year.

---

## 6. Troubleshooting

| symptom | cause |
| --- | --- |
| Phone shows a pad you do not recognise ("My Game / Jump / Dash") | `--project` was not passed, so the harness served the repo root. `dev` prints the project and title it is serving — read that line. |
| Presses do nothing, but the log says `handled: true` | You read `control` off the top level. It is nested under `input`. |
| Presses work, screens never change | The realtime server predates the screen channel. Check `dev`'s `realtime` line. |
| Screens change in a build but not in the Editor | Unity package older than 4.3.0, or `PocketEditorLink.cs` is missing. |
| The phone changes screen once, then stops | Your game pushes the same screen repeatedly and something upstream deduplicates. Push only on change. |
| No motion at all, "Motion needs a secure page" | The page is not `https`. |
| Motion works, but vibration never does | The realtime server predates `pocket_signal`, or the phone is an iPhone, which has no vibration. |
| Motion feels steppy, not smooth | The game draws from `onMotion`. Draw from `trackMotion()`. |
| A button stays held down in the game | The controller does not release on `pointercancel`/`pointerleave`. Use pointer capture — the generated pad already does. |
| `check` says "No evidence from the production path" | The run was tier 1 or tier 2. Serve a real build. |
| A control the game handles is reported as never pressed | The manifest and the markup disagree. Every `data-control` must exist in `controls`, and vice versa. |
| Editor logs `PocketState …` and nothing happens | Nothing is listening to `OnPocketStateEnvelope`. Restart `pocket:dev` if it predates your SDK. |

---

## 7. Where things live

| what | where |
| --- | --- |
| Protocol definition (single source) | `packages/sdk/protocol/manifest.mjs` |
| Manifest parsing, seat colours | `packages/sdk/pocket/manifest.ts` |
| Motion: sensor, smoothing, direct connection | `packages/sdk/pocket/phoneMotion.mjs` |
| Publish-gate rules | `packages/sdk/pocket/coverage.ts` |
| Host socket state machine | `packages/sdk/pocket/hostSession.ts` |
| Local harness (`pocket:init` / `dev` / `check`) | `packages/sdk/test-node/` |
| Unity bridge (authored here) | `SDK/Unity/.../Runtime/GameHubBridge.cs` |
| Unity sample, runnable | `SDK/Unity/.../Samples~/PocketConsoleDemo/` |
| Realtime server (a mirror — see its README) | `apps/realtime-server/` |
| The phone app players actually use | `apps/pocketconsole/` |

The protocol is defined once and generated everywhere. Edit `packages/sdk/`, then run:

```
npm run sdk:sync     # push the change to every copy
npm run sdk:check    # fail if any copy drifted
```

`GameHubBridge.cs` and `GameHubBridge.jslib` are the exception: they are **authored in the Unity
package** and *pulled* into `packages/sdk/unity/` by the sync. Editing the copy under `packages/sdk/`
will be silently reverted.

---

## 8. Start from the sample

The Unity package ships a runnable sample with no game in it — four screens, four seats, both
addressing modes, and its own HTML controller:

**Arsmi Games ▸ Import Pocket Console sample**

Read its `README.md`. It is the shortest complete example of everything above.
