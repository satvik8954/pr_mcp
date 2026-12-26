<div align="center">

# 🎬 Premiere Bridge

**Drive Adobe Premiere Pro with text instead of clicks.**

An MCP server + UXP panel that let Claude (or any MCP client) read and edit your Premiere timeline<br>
through one-line tool calls that return compact JSON, with no screenshots and no mouse automation.

![Premiere Pro](https://img.shields.io/badge/Premiere_Pro-2026_(26.5)-9999FF?logo=adobepremierepro&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-stdio-000000?logo=anthropic&logoColor=white)
![Node](https://img.shields.io/badge/Node-%E2%89%A518-339933?logo=nodedotjs&logoColor=white)
![UXP](https://img.shields.io/badge/Adobe-UXP-FF0000?logo=adobe&logoColor=white)
![Windows](https://img.shields.io/badge/Windows-11-0078D6?logo=windows&logoColor=white)

[Quick start](#-quick-start) · [Performance](#-performance-time-and-tokens) · [Tools](#-tools) · [Workflow](#-example-reel-workflow) · [How it works](#-how-it-works) · [Known issues](#-known-issues) · [Troubleshooting](#-troubleshooting)

</div>

---

## ✨ Why

Editing in Premiere through computer use means a screenshot for every look and a click for every action. That's slow, it costs tokens, and it's fragile: drags miss, focus gets stolen, and typing into file dialogs gets garbled. Premiere Bridge replaces all of that with direct API calls:

| | Screenshots + clicks | Premiere Bridge |
|---|---|---|
| Read the timeline | Screenshot (~1,400–1,850 tokens), then squint at it | `get_timeline`: **~2 KB of JSON (~600 tokens)** for 17 clips, in **~11 ms** |
| See the actual frame | Full-desktop screenshot (~1,400–1,850 tokens) | `export_frame`: **one 360 px PNG (~100–300 tokens)** of just the sequence, in ~1 s |
| Keyframe Scale 100 → 89 → 89 → 100 | ~10 clicks across panels, a screenshot after each | **1 call** |
| Move or trim a clip | Drag, screenshot, check, retry if it missed | **1 call**, ~50-token reply with the new timecodes |
| Import a PNG sequence | File dialog and typing | **1 call**, folder path in |
| Replace Footage | Right-click menu and dialog | **1 call** |
| Export | Export mode, preset menu, path | **1 call**, waits for the render |

Every value is exact: timecodes, Scale, Position, Volume in dB, and keyframes. Nothing is guessed from pixels. The numbers above are explained in [Performance](#-performance-time-and-tokens).

---

## ⚡ Performance: time and tokens

### Real sessions, before and after

| | Computer use (screenshots + clicks) | Premiere Bridge |
|---|---|---|
| One LHW reel graphics pass (Oct 18 2026) | **~$12–14** API-equivalent; ~40% of it spent on Premiere screenshots; described by the editor as taking "an eternity" | No screenshots at all. Reads are JSON, visual checks are 360 px frames |
| Per action | A model turn per click, plus a screenshot to see what happened | Milliseconds per call; `batch` runs many calls in one turn |
| Failure modes | Drags that miss, stolen focus (Windows TextInputHost overlay), garbled typing in file dialogs | Exact API calls; errors come back as JSON with a hint |

### Real usage so far

Counted from Claude Code's own session logs, Oct 18 – Dec 21 2026, across **7 sessions on 12 days**. One user, one laptop. This includes building and testing the bridge as well as editing.

| | |
|---|---|
| Operations run | **1,282** (342 direct calls + 940 inside `batch`) |
| Tool calls Claude had to make | **442**, so about **2.9 operations per call** |
| Succeeded | **1,224 (95.5%)** |
| Timeline edits (place, trim, move, split, remove, params, keyframes, fit, replace, transitions, effects, ramps) | **691**, of which **6 failed (99.1% success)** |
| Operations per `batch` | median **6**, largest **58** (finished in 2.1 s) |
| Tools used | **34** of 44 |
| Text returned to Claude | 881 KB in total, **~690 bytes (≈ 230 tokens) per operation** |

**Most used:** `place_clip` 189 · `trim_clip` 179 · `export_frame` 139 · `run_js` 121 · `get_timeline` 102 · `set_param` 89 · `set_active_sequence` 65 · `remove_clips` 49 · `move_clip` 46 · `fit_clip` 39 · `set_keyframes` 36

**Why the 58 failures happened:**

| Cause | Count |
|---|---|
| Panel not connected, or port owned by another session | 27 |
| `export_frame` hit a PNG that Premiere was still writing (`EBUSY`) | 11 |
| Everything else (stale clip refs, bad arguments, `run_js` errors) | 20 |

**How long calls take in practice:** the speeds below are the bridge alone. In a real session Claude Code's own overhead is added, so the median wait was **0.6 s** for `get_timeline`, **1.6 s** for `export_frame`, **1.2 s** for a whole `batch` and **4.4 s** for `speed_ramp`.

**Timeline reads get bigger on real projects:** the median `get_timeline` reply was **4.4 KB (≈ 1,500 tokens)** and the largest **45 KB (≈ 15,000 tokens)**, because every caption is listed as a clip. Pass `tracks` and `effects: "none"` to keep it small.

### Tokens saved overall (estimate)

For the same logged work, about **2.2 million tokens saved, roughly 85% fewer (~7×)**. Plausible range: 0.9–2.6 million, or 70–87% fewer (3–8×).

| | Tokens |
|---|---|
| With the bridge: what Claude wrote, the replies and 37 frame images | **~375,000** |
| Same work with screenshots and clicks (modelled) | **~2.5 million** (1.3–2.9 million) |

The bridge side comes from the logs. The screenshot side is a **model, not a measurement**: nobody did the same edits both ways. It takes the 685 successful edits, 94 timeline reads and 127 frame checks, and assumes:

- **Middle:** two ~1,600-token screenshots per edit (before and after), one per read or check
- **Low:** one 1,400-token screenshot per edit
- **High:** two 1,840-token (1080p) screenshots per edit

It leaves out missed drags and retries, extra clicks per edit, and old screenshots being re-read on later turns, so the real saving is probably higher. The logs also include building and testing the bridge, which isn't editing work.

### Speed (measured on Premiere 26.5.1)

| Call | Time |
|---|---|
| `ping` round trip | **2–4 ms** |
| `get_timeline` with full effect values | **~11 ms** |
| `batch` of 5 mixed calls | **0.3 s** total |
| `export_frame` (360 px PNG, returned as an image) | **~1 s** |
| `export_sequence`, 5 s of 1080×1920 H.264 | **2.4 s** |
| `speed_ramp` render, one 10–20 frame 4K phone clip | **2.1–4.2 s** |

Times are plugin-side or end-to-end over MCP stdio with `server/test-client.js`, on a Windows 11 laptop.

### Tokens

| What Claude reads | Size | ≈ Tokens |
|---|---|---|
| Desktop screenshot, 1920×1080 (scaled to 1568×882) | image | **~1,840** |
| Desktop screenshot, 1366×768 | image | **~1,400** |
| `export_frame`, 360×203 (16:9 sequence) | image | **~100** |
| `export_frame`, 360×640 (9:16 reel) | image | **~310** |
| `get_timeline` `effects:"none"`, 4 tracks / 17 clips (real pm2 project) | 1,877 bytes | **~600** |
| `move_clip` reply | 146 bytes | **~50** |
| `set_param` reply | 51 bytes | **~17** |

How these are estimated: image tokens ≈ width × height ÷ 750, with the long edge capped at 1568 px (Claude's image sizing); JSON tokens ≈ bytes ÷ 3, which is conservative for JSON.

**What that means per task:**
- **Reading the timeline:** one screenshot costs ~3× the tokens of the JSON, and still doesn't give exact timecodes or effect values; reading those needs more zoomed screenshots and clicks into Effect Controls.
- **One edit:** computer use needs at least a before and an after screenshot (~2,800–3,700 tokens). The bridge call plus its reply is ~50–100 tokens, so roughly **30–70× fewer tokens** for a single small edit. Across real use, with large timeline reads and scripts included, it's closer to **3–8×** ([estimate](#tokens-saved-overall-estimate)).
- **Checking the picture:** `export_frame` shows only the sequence, at ~100–310 tokens, instead of the whole desktop at ~1,400–1,840.

---

## 🚀 Quick start

> **Requirements:** Windows · Premiere Pro **25.6+** (tested on **26.5.1**) · Node **18+** · Git Bash or any shell

**1. Clone and install**
```bash
git clone https://github.com/satvik8954/pr_mcp.git
```
```bash
cd pr_mcp && cmd //c setup.cmd
```
`setup.cmd` installs the MCP server and Adobe's UXP devtools CLI, then unpacks the CLI's native helper.

**2. Turn on UXP developer mode (once)**

In Premiere, go to **Edit → Preferences → Plugins → ☑ Enable developer mode**, then restart Premiere.
The first time the devtools service starts, Windows asks for admin (UAC) once, to write `Common Files\Adobe\UXP\Developer\settings.json`.

**3. Register the MCP server with Claude Code**
```bash
claude mcp add premiere-bridge --scope user -- node C:/path/to/pr_mcp/server/index.js
```
<details>
<summary>…or use a project <code>.mcp.json</code></summary>

```json
{
  "mcpServers": {
    "premiere-bridge": {
      "command": "node",
      "args": ["C:/path/to/pr_mcp/server/index.js"]
    }
  }
}
```
</details>

**4. Each editing session**

Start Premiere, then double-click **`load-plugin.cmd`**. The **Premiere Bridge** panel appears and shows 🟢 **Connected :47823** once Claude Code is running. Then ask Claude:

> *"ping premiere"*, then *"show me the timeline"*

> [!TIP]
> No Creative Cloud app? No problem. That's exactly the setup `load-plugin.cmd` was built for. It uses Adobe's command-line devtools instead of UXP Developer Tool.

---

## 🧰 Tools

Every tool returns a single line of compact JSON, and errors come back as `{"ok":false,"error":"…"}` with a hint.

### 📖 Read
| Tool | What it does |
|---|---|
| `ping` | Host version, active project and sequence, round-trip ms |
| `bridge_status` | Port, listener, plugin connection. Works even without Premiere |
| `get_timeline` | Tracks → clips with `ref`, start / end / in / out timecode, mute state, and **effect values**: `Motion.Scale`, `Position`, `Opacity`, `Volume.Level_dB`, keyframes as `[[tc, value], …]`. Options: `effects` = `none` / `basic` / `all`, `tracks`, `skip_empty` |
| `list_project_items` | Bins, clips, media paths, interpreted fps |
| `list_sequences` | All sequences and which is active |
| `list_export_presets` | `.epr` presets found on disk |
| `export_frame` | 🖼 Render one frame (all visible tracks) and return it **as an image** Claude can see. `time` (default: playhead), `width` (default 360), `save_to` |
| `list_effects` | Installed video or audio effects, with display and match names. `filter`, e.g. `"blur"` |
| `list_transitions` | Installed video transitions |
| `check_sequence` | ✅ **Pre-export check**: gaps on the video track, clips running past the video end, expected `duration`, `music_track` coverage, duplicate caption tracks, hidden/muted tracks, disabled clips, missing media files |
| `list_markers` | Sequence markers with time, name, comment, colour, duration |
| `get_sequence_settings` | Frame size, fps, pixel aspect, linear-colour compositing, bit depth, sample rate, graphics white (nits) |

### ✂️ Edit
| Tool | What it does |
|---|---|
| `import_files` | Import files. With `image_sequence: true`, pass a **folder** and it imports as numbered stills, interpreted at **30 fps** by default (`fps` to change) |
| `place_clip` | Put a project item on `V2`, `A2`, … at a time. Overwrite or insert. Returns the new clip ref |
| `replace_footage` | Replace Footage, folder to folder for sequences. The clip keeps its timeline length |
| `set_keyframes` | Keyframe any effect param: `[[tc, value], …]`, `linear` / `bezier` / `hold` |
| `set_param` | Set a static value (Scale, Opacity, Position `[x, y]`, …) |
| `set_audio_level` | Clip Volume in **dB** |
| `set_track_visibility` | Track eye toggle, including caption tracks (`C1`) |
| `mute` | Track mute |
| `move_playhead` | Jump the playhead |
| `create_sequence` / `set_active_sequence` | Sequences, optionally from a `.sqpreset` |
| `split_clip` | ✂️ Cut a clip at a timecode (razor). Effects and keyframes carry over to both halves; `linked` also cuts the matching audio |
| `speed_ramp` | 🏎 Ramp part of a clip: 100% → `peak` (e.g. `"300%"`) → 100% with eased ramps and motion blur. Renders the section (PyAV), swaps it in with the clip's Motion settings, removes that section's audio and ripples the clip's own tracks. Options: `start`/`end`, `ease`, `motion_blur`, `ripple`, `codec`. ⚠️ **Don't use on phone footage yet**, see [Known issues](#-known-issues) |
| `fit_clip` | Fit an image into a box `[x, y, w, h]` (sequence pixels), `contain` or `cover` (crops the overflow). Size is read from the PNG/JPEG |
| `add_marker` / `remove_markers` | Markers at a time, with name, comment, duration, type (comment/chapter) and colour |
| `set_sequence_settings` | Frame size, fps, linear-colour compositing, bit depth. Changing fps re-snaps clips to the new frame grid |
| `prepare_srt` | Fix an SRT **before** import: shift by `offset`, snap cues to whole frames, trim cues past `end` (or `"video"` = the end of V1). Writes a new file |
| `batch` | Run many tool calls in one round trip, e.g. set levels on ten clips. One result per call; `stop_on_error` optional |
| `move_clip` | Move a clip `to` a timecode or `by` an offset (`"-15f"` = earlier) |
| `trim_clip` | Drag an edge: `start` / `end` (sequence times) or `in` / `out` (source times) |
| `remove_clips` | Remove clips. `ripple: true` follows Premiere's Ripple Delete rules (see notes) |
| `set_clip_enabled` | Enable or disable a clip |
| `add_effect` / `remove_effect` | Apply or remove an effect by name (`"Gaussian Blur"`, `"Lumetri Color"`). Audio clips take audio effects. Built-ins like Motion are protected |
| `add_transition` / `remove_transition` | Cross Dissolve (default), Dip to Black, … at a clip's `start` / `end` / `both`, with `duration` |
| `insert_mogrt` | Put a `.mogrt` on a video track with a `duration`. Refuses to push existing clips later unless `allow_ripple` |
| `get_mogrt_text` / `set_mogrt_text` | MOGRT text fields. **Needs Premiere 27+**; 26.x has no UXP API for template text and says so |

### 📤 Output and escape hatch
| Tool | What it does |
|---|---|
| `export_sequence` | Render to a file and **wait for completion**. Returns size and seconds |
| `run_js` | Run async JS inside Premiere with `ppro` (the `premierepro` API) and helpers in scope, for anything not covered above |

**Conventions**

- **Time:** `"00:00:01:15"` · `"45f"` · `1.5` · `"1.5s"`
- **Clip refs:** `"V1:0"` (track : index by start time) · `"V1@00:00:03:00"` (the clip under that time) · `"clip name"`
- **Tracks:** `V1…`, `A1…`, `C1…` (captions)

---

## 🎞 Example: reel workflow

A full overlay + music + export pass, one call per line:

```jsonc
import_files      {"paths":["D:/reels/overlay_v3"],"image_sequence":true}
place_clip        {"project_item":"overlay_v3_0000.png","track":"V2","time":"00:00:00:00"}
set_keyframes     {"clip":"V1:0","component":"Motion","param":"Scale",
                   "keyframes":[["00:00:00:00",100],["00:00:00:20",89],["00:00:04:00",89],["00:00:04:20",100]],
                   "interpolation":"bezier"}
import_files      {"paths":["D:/reels/music_bed.wav"]}
place_clip        {"project_item":"music_bed.wav","track":"A2","time":0}
set_audio_level   {"clip":"A2:0","db":0}
set_track_visibility {"track":"C1","visible":false}
replace_footage   {"project_item":"overlay_v3_0000.png","new_path":"D:/reels/overlay_v4","image_sequence":true}
add_transition    {"clip":"V1:2","name":"Cross Dissolve","where":"start","duration":"10f"}
trim_clip         {"clip":"A2:0","end":"00:00:29:29"}
export_frame      {"time":"00:00:00:20","width":360}          // Claude looks at the result
export_sequence   {"output_path":"D:/reels/exports/reel_rough.mp4","preset_name":"my rough preset"}
```

<details>
<summary><b>What <code>get_timeline</code> returns</b> (real output from the test sequence)</summary>

```json
{"project":"bridge-scratch.prproj","sequence":"bridge-scratch-seq","fps":30,"size":[1080,1920],
 "end":"00:00:05:00","playhead":"00:00:02:15","tracks":[
  {"id":"V1","name":"Video 1","muted":false,"clips":[{"ref":"V1:0","name":"base.png",
    "start":"00:00:00:00","end":"00:00:05:00","in":"00:59:59:29","out":"01:00:04:29",
    "fx":{"Opacity":{"Opacity":100,"Blend Mode":0},
          "Motion":{"Position":[0.5,0.5],
                    "Scale":{"keys":[["00:00:00:00",100],["00:00:00:20",89],["00:00:04:00",89],["00:00:04:20",100]]},
                    "Scale Width":100,"Rotation":0,"Anchor Point":[0.5,0.5]}}}]},
  {"id":"V2","name":"Video 2","muted":false,"clips":[{"ref":"V2:0","name":"overlay_0000.png",
    "start":"00:00:00:00","end":"00:00:03:00","in":"00:00:00:00","out":"00:00:03:00",
    "fx":{"Opacity":{"Opacity":100,"Blend Mode":0},"Motion":{"Position":[0.5,0.4],"Scale":100}}}]},
  {"id":"A2","name":"Audio 2","muted":false,"clips":[{"ref":"A2:0","name":"bed.wav",
    "start":"00:00:00:00","end":"00:00:05:00","in":"00:00:00:00","out":"00:00:05:00",
    "fx":{"Volume":{"Level_dB":0},"_other":["Channel Volume"]}}]}]}
```
</details>

---

## 🔧 How it works

```mermaid
flowchart LR
    C["🤖 Claude Code<br/>(MCP client)"] -- "stdio · MCP" --> S["🟩 server/index.js<br/>Node MCP server"]
    S -- "WebSocket<br/>127.0.0.1:47823" --> P["🎬 plugin/<br/>UXP panel"]
    P -- "premierepro API" --> PR[("Premiere Pro<br/>project · sequence")]
    L["load-plugin.cmd"] -. "uxp devtools<br/>:14001" .-> P
```

- **`server/`** is the MCP server. It hosts the WebSocket, validates tool input, and handles filesystem chores Node is better at: resolving image-sequence folders to their first frame and finding `.epr` presets.
- **`plugin/`** is a UXP panel that **connects out** to the server, retrying every 2 s, and runs each command against the active project and sequence. Edits are wrapped in undoable transactions labelled `Bridge: …`.
- **Protocol:** `{id, cmd, args}` → `{id, ok, result | error}`, plus a `hello` on connect.

<details>
<summary><b>📁 Project layout</b></summary>

```
pr_mcp/
├── plugin/              UXP panel: manifest.json · index.html · main.js (socket) · commands.js (handlers)
├── server/              MCP server: index.js · test-client.js (stdio smoke test)
├── tools/uxp-cli/       Adobe's @adobe/uxp-devtools-cli (installed by setup.cmd)
├── scratch/make_media.py  generates throwaway test media
├── setup.cmd            one-time install
└── load-plugin.cmd      load the panel into a running Premiere
```
</details>

<details>
<summary><b>⚙️ Configuration</b></summary>

| Env var | Default | Purpose |
|---|---|---|
| `PREMIERE_BRIDGE_PORT` | `47823` | WebSocket port. Set the same port in the panel |
| `PREMIERE_BRIDGE_PRESET_DIRS` | – | Extra `;`-separated folders to search for `.epr` presets |
| `PREMIERE_BRIDGE_PYTHON` | auto (miniconda / anaconda / `python`) | Python with `av` and `numpy` for `speed_ramp` (`pip install av numpy`) |
| `PREMIERE_BRIDGE_HTTP` | off | e.g. `47824` serves `POST /tool/<name>` for curl testing. Run with `--no-stdio` to use it standalone |

Only one server can own the port at a time. A second Claude session reports `port 47823 already in use` via `bridge_status`.
</details>

<details>
<summary><b>🔌 Loading the plugin: options and what didn't work</b></summary>

**Without Creative Cloud (default):** `load-plugin.cmd` starts `uxp service start` on `:14001` and runs `uxp plugin load`. Premiere (with developer mode on) discovers the service over Adobe's Vulcan IPC. Dev-loaded plugins don't survive a restart, so run the script each session. If it can't load, restart Premiere once while the service is running.

**With Creative Cloud:** install **UXP Developer Tool**, then *Add Plugin* → `plugin/manifest.json` → *Load*.

**While developing:** run `uxp plugin reload` from `plugin/`. Manifest changes need `unload`, then `load`.

**Didn't work:** hand-registering in `%APPDATA%\Adobe\UXP\PluginsInfo\v1\PPRO.json`, because Premiere reads that list from Adobe's installer service. *Window → UXP Plugins → Manage Plugins* does nothing without Creative Cloud either.

**Manifest permissions:**
- `network: "all"`: the panel only ever dials `ws://127.0.0.1`. Premiere 26.5 rejects every narrower form tried (`ws://127.0.0.1:*`, `:47823`, `:47823/`, bare host).
- `localFileSystem: fullAccess`: absolute paths for import, replace and export.
- `allowCodeGenerationFromStrings`: needed only by `run_js`.
</details>

<details>
<summary><b>📦 Export presets</b></summary>

UXP's `exportSequence` **requires** an `.epr` file. Without one, Premiere fails with *Illegal Parameter type*.

- `preset_name: "my preset"` matches a saved preset by file name or internal name (`list_export_presets`).
- `preset_name: "Custom (…)"` falls back to Premiere's `Placeholder Preset.epr`, which holds the **last-used** Export-mode settings. The result carries a `note` saying so.
- **No `preset_name`** uses Premiere's bundled *H264 Match Source - High bitrate*.

💡 For exact, repeatable exports, save your settings once in Export mode (preset menu → **Save Preset**) and call them by name.
</details>

<details>
<summary><b>🧪 Verified behaviour (Premiere 26.5.1, scratch project)</b></summary>

| Tool | Result |
|---|---|
| `ping` | ✅ 2–4 ms round trip |
| `get_timeline` | ✅ ~11 ms, full effect values |
| `create_sequence` (`.sqpreset`) | ✅ |
| `import_files` (still, WAV, PNG-sequence folder) | ✅ Sequence reinterpreted at 30 fps |
| `place_clip` (V1, V2, A2) | ✅ Correct refs and lengths |
| `set_keyframes` (Scale 100→89→89→100, bezier) | ✅ Read back 100 / 94.5 / 89 / 89 / 94.5 / 100 |
| `set_audio_level`, `set_track_visibility`, `mute`, `move_playhead` | ✅ |
| `replace_footage` (folder → folder) | ✅ Length kept |
| `set_param` (Position) | ✅ |
| `export_sequence` | ✅ 5 s of 1080×1920 in 2.4 s |
| `export_frame` | ✅ ~1 s, 360×640 PNG returned as an MCP image |
| `list_effects` / `add_effect` / `remove_effect` | ✅ Video (Gaussian Blur, Black & White, Lumetri) and audio (Studio Reverb) |
| `add_transition` / `remove_transition` | ✅ Cross Dissolve, Dip to Black; checked by pixel (frame goes black inside the dip, back to normal after removal) |
| `move_clip` / `trim_clip` / `set_clip_enabled` | ✅ Video and audio clips; one Ctrl+Z undoes each call |
| `remove_clips` | ✅ Lift and ripple; Ctrl+Z restores |
| `insert_mogrt` | ✅ Native and AE templates, duration held, ripple guard |
| `get_mogrt_text` / `set_mogrt_text` | ⚠️ Not available on 26.5 (no API); returns a clear error |
| `split_clip` | ✅ Stills and audio; frame-exact cut, continuous source time; Gaussian Blur, Scale and a Scale ramp carried over correctly |
| `check_sequence` | ✅ Caught a V1 gap, a music tail past the end, missing music coverage, duplicate caption tracks and a missing file |
| `fit_clip` | ✅ `cover` into a 900×900 box landed on the exact pixels; `contain` filled the frame |
| `add_marker` / `list_markers` / `remove_markers` | ✅ Comment and chapter types, colour, duration |
| `get_sequence_settings` / `set_sequence_settings` | ✅ Size, fps and linear compositing changed and restored |
| `prepare_srt` | ✅ Offset, 30 fps snap, last cue trimmed to the video end read from the sequence |
| `batch` | ✅ 5 mixed calls in 0.3 s, with one bad ref reported in place |

All of these were run over real MCP stdio with `server/test-client.js`.
</details>

<details>
<summary><b>📝 Premiere 26.5 behaviour worth knowing</b></summary>

- **Transitions are write-only to the API.** They're added and removed correctly, but 26.5 doesn't list them back, so the tools return `verify: "export_frame …"` instead of claiming a read-back.
- **Ripple delete follows Premiere's own rules.** It closes only the gap that's empty on every sync-locked track, which can shift clips on other tracks. Example: removing the first of two 5 s clips moved both V1 and V2 left by 1:15, not 5 s.
- **MOGRTs insert, they don't overwrite.** Premiere pushes later clips on that track right, hence the `allow_ripple` guard. Templates also reset their length while loading, so `insert_mogrt` re-applies `duration` until it holds.
- **AE-made MOGRTs need After Effects** of the matching version to render. Without it they show *Media Offline*. Premiere-made (`.prgraphic`) templates render on their own.
- **Trim actions move edges.** `SetStart` and `SetInPoint` both trim the head (start and in-point shift together), and `SetEnd` / `SetOutPoint` both trim the tail. `trim_clip` uses one action per edge.
- **Some calls are async despite the typings.** `TransitionFactory.createVideoTransition()` returns a Promise; passing it unawaited silently adds nothing.
- **Clip speed is read-only.** UXP exposes `getSpeed()` but no setter and no Time Remapping component (only Motion and Opacity are in the chain), so `speed_ramp` renders the section with PyAV: eased 1×→peak→1× curve, frames blended per output frame for motion blur, H.264 (or ProRes 422 HQ) tagged Rec.709. Renders go to `Documents/premiere-bridge/renders/<project>/`. Verified live on 26.5.1: a 4 s section at 300% became 1.7 s, joins measured smoother than ordinary adjacent frames, Scale carried over, linked audio stayed in sync. Only the clip's own tracks ripple, so re-check overlays and captions after the ramp point.
- **No razor before 27.1.** `split_clip` clones the clip into empty space past the end of its track, trims both pieces, and slides the copy back. That's two undo steps instead of one.
- **Captions are mostly closed to third-party plugins.** The public API can read caption tracks but can't create one, place an SRT on the timeline, or style captions. Adobe's own caption panel uses a private module (`dvascripting`) that third-party plugins can't load. `prepare_srt` fixes timing and tails in the file instead, before import.
- **Speech to Text is in the API** (`Transcript.transcribeClipProjectItem`, `exportToJSON` with word timings), but it needs Adobe's language packs, which come through Creative Cloud.
- **The working colour space isn't exposed.** `get_sequence_settings` shows linear-colour compositing and the project's graphics white (e.g. 203 nits, an HDR value), which are the closest related settings.
</details>

<details>
<summary><b>🧩 UXP vs CEP/ExtendScript</b></summary>

Everything here runs on the UXP `premierepro` API (types: `@adobe/premierepro` 26.5):
- `importFiles(…, asNumberedStills)` and `createOverwriteItemAction` / `createInsertProjectItemAction`
- `changeMediaFilePath` and `createSetFootageInterpretationAction`
- `createAddKeyframeAction` / `createSetInterpolationAtKeyframeAction` / `createSetValueAction`
- `setMute` · `setPlayerPosition` · `EncoderManager.exportSequence`

**No CEP fallback is needed.** If a future Premiere update breaks UXP loading, a CEP panel could speak the same WebSocket protocol, using ExtendScript (`overwriteClip`, `changeMediaPath`, `addKey`, `exportAsMediaDirect`, …). Adobe is retiring CEP, though.

**API quirks the bridge handles for you:**
- Volume `Level` is stored on an internal scale where 0 dB = 0.1778, so dB = 20·log10(v) + 15.
- `PointF` values stringify as `"x,y"`.
- Still sequences import at 29.97 fps.
- `undefined` arguments throw *Illegal Parameter type*.
</details>

---

## 🛡 Safety

- 💾 **Never saves your project.** You save with Ctrl+S. Test on a scratch project, not a live edit.
- ↩️ Edits are **undoable** (one undo step per call), except `replace_footage` and track mute/visibility, which the API doesn't make undoable.
- 🔒 The WebSocket binds to **127.0.0.1** only.
- ⚠️ `run_js` can do anything the Premiere API can. Treat it like a console.
- 📸 **Before a destructive edit** (`speed_ramp`, `remove_clips`, ripple), read `get_timeline` with effects so the edit can be rebuilt. There is no undo tool yet, and `speed_ramp` takes several undo steps.

---

## 🐞 Known issues

| Issue | Effect | Workaround |
|---|---|---|
| **`speed_ramp` ignores the rotation flag** | Phone clips stored as 3840×2160 with a −90° rotation render unrotated, so the swapped-in clip has the wrong framing even though Scale and Position are copied | Don't ramp phone footage until fixed. Undo by placing the original clips back and re-applying their Motion values |
| `speed_ramp` on very short clips | A 10-frame clip at 300% becomes 3 frames and reads as a flash | Ramp only sections of about 1 s or longer |
| `speed_ramp` drops the section's audio and ripples only its own tracks | Later clips on other tracks keep their place, leaving a gap | Close the gap with `move_clip`, or pass `ripple: false` |
| `export_frame` can fail with `EBUSY` | Premiere is still writing the PNG when the server reads or moves it (11 of 139 calls) | Call it again |
| One server per port | Every Claude session starts its own server; only the first gets `47823`, the rest report `port already in use` | Stop the other `premiere-bridge/server/index.js` processes (see Troubleshooting) |
| `move_clip` / `trim_clip` don't touch linked audio | The audio stays behind | Call the tool again on the `A` track clip |
| `place_clip` has no in/out | Placing a trimmed clip takes a place plus a `trim_clip` on the video and on the audio | Use `trim_clip` with `in` / `out` afterwards |
| No tool to remove project bin items | Unused imports (e.g. old ramp renders) stay in the bin | `run_js`: `FolderItem.createRemoveItemAction` inside `api.transact` |
| `get_timeline` rounds to 3 decimals | A restore can be off by a pixel or a sub-frame | Read exact values with `run_js` when it matters |

In `run_js`, `api.findParam` takes a **component**, not a clip: `api.findParam(await api.findComponent(clip.item, "Motion"), "Scale")`.

---

## 🩺 Troubleshooting

| Symptom | Fix |
|---|---|
| `Premiere plugin not connected` | Run `load-plugin.cmd` and make sure the panel is open (*Window → UXP Plugins → Premiere Bridge*) and on the same port. The panel remembers the last port you connected with |
| `Requires locked access` | A Premiere action was created outside `lockedAccess`. Inside `run_js`, build actions in the `api.transact(project, label, () => …)` callback |
| `port 47823 already in use` | Another session's server owns the port and the panel is connected to it. Find them with `Get-CimInstance Win32_Process -Filter "Name='node.exe'" \| ? CommandLine -like '*premiere-bridge*server*'`, stop the ones from idle sessions with `taskkill /PID <pid> /F`, and the current session's server takes the port within 5 s. Or give each session its own `PREMIERE_BRIDGE_PORT` |
| `load-plugin.cmd` can't load | Restart Premiere with the devtools service already running, and check that developer mode is on |
| `param 'X' not found; have: …` | The error lists the real names. They're localised in non-English Premiere |
| `Illegal Parameter type` | An `undefined` argument reached the API. Please open an issue with the call |
| JSON mangled in curl | PowerShell eats quotes. Use Git Bash with `-d @body.json` |

For a JS console inside the panel, run `uxp plugin debug` from `plugin/`.

---

<div align="center">
<sub>Built for fast, repeatable Instagram reel edits in Premiere Pro 2026.</sub>
</div>
