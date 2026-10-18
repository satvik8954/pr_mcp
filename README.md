# Premiere Bridge

Control Adobe Premiere Pro 2026 (Windows) from Claude with text tool calls instead of screenshots and clicks.

```
Claude Code ──stdio/MCP──▶ server/index.js ──WebSocket 127.0.0.1:47823──▶ plugin/ (UXP panel inside Premiere)
```

- `plugin/`: UXP panel (`manifest.json`, `index.html`, `main.js`, `commands.js`). It connects out to the server and runs commands against the active project and sequence through the `premierepro` UXP API.
- `server/`: Node MCP server (stdio). It hosts the WebSocket and exposes the tools. Every tool returns one line of compact JSON.

Requirements: Premiere Pro 25.6 or later (built against 26.5.1) and Node 18 or later (22 is installed).

## 1. Install the plugin

The panel must be **open** for the bridge to work, because UXP only runs a panel's code while it is shown. The panel can float or be docked.

### Option A, used on this laptop (no Creative Cloud app): `load-plugin.cmd`
This laptop has no Creative Cloud app, so UXP Developer Tool can't be installed. Adobe's command-line devtools (`@adobe/uxp-devtools-cli`, installed in `tools/uxp-cli/`) do the same job. Verified 2026-10-18 on Premiere 26.5.1.

One-time setup (already done here):
1. In Premiere: *Edit > Preferences > Plugins > Enable developer mode*, then restart Premiere.
2. The first `uxp service start` writes `C:\Program Files\Common Files\Adobe\UXP\Developer\settings.json` (`{"developer": true}`) through a UAC prompt.
3. On a fresh clone, run **`setup.cmd`** once. It installs the server and the CLI, then unpacks the CLI's native Vulcan helper, which `--ignore-scripts` would otherwise skip.

Each Premiere session:
1. Start Premiere, then double-click **`load-plugin.cmd`**. It starts the devtools service on :14001 if needed and loads the panel. If it reports it can't load, restart Premiere once with the service already running. Premiere looks for the service at startup.
2. If the panel doesn't appear, open *Window > UXP Plugins > Premiere Bridge*.

Dev-loaded plugins don't survive a Premiere restart, so run the script again each session. After you edit plugin code, run `uxp plugin reload` from `plugin/`; `uxp plugin unload` and then `load` are needed for manifest changes.

### Option B: UXP Developer Tool (machines with Creative Cloud)
1. Install **UXP Developer Tool** from the Creative Cloud app.
2. Turn on developer mode as in Option A.
3. In UDT, choose *Add Plugin*, pick `plugin/manifest.json`, then *••• > Load*.

What did **not** work here: registering the plugin by hand in `%APPDATA%\Adobe\UXP\PluginsInfo\v1\PPRO.json`. Premiere gets that list from Adobe's installer service, not from the file. *Window > UXP Plugins > Manage Plugins* does nothing without Creative Cloud.

### Permissions the manifest asks for
- `network: "all"`: the panel only ever dials `ws://127.0.0.1:<port>`. Premiere 26.5 rejected every narrower form I tried (`ws://127.0.0.1:*`, `ws://127.0.0.1:47823`, `ws://127.0.0.1:47823/`, bare `127.0.0.1`) with "Permission denied … Manifest entry not found".
- `localFileSystem: fullAccess`: import, replace and export with absolute paths.
- `allowCodeGenerationFromStrings`: needed only for the `run_js` escape hatch.

## 2. Register the MCP server in Claude Code

Install the dependencies once:
```bash
cd C:/Users/Tharun/Desktop/SATVIK/premiere-bridge/server && npm install
```

Register it for your user (all projects):
```bash
claude mcp add premiere-bridge --scope user -- node C:/Users/Tharun/Desktop/SATVIK/premiere-bridge/server/index.js
```

Or add it to a project's `.mcp.json`:
```json
{
  "mcpServers": {
    "premiere-bridge": {
      "command": "node",
      "args": ["C:/Users/Tharun/Desktop/SATVIK/premiere-bridge/server/index.js"]
    }
  }
}
```
Restart Claude Code (or run `/mcp`) so the tools appear as `mcp__premiere-bridge__*`.

Environment variables:
- `PREMIERE_BRIDGE_PORT` (default `47823`): if you change it, set the same port in the panel.
- `PREMIERE_BRIDGE_PRESET_DIRS`: extra `;`-separated folders to search for `.epr` presets.
- `PREMIERE_BRIDGE_HTTP=47824`: also serve `POST http://127.0.0.1:47824/tool/<name>` for curl testing.

Only one server can own the port at a time. A second Claude session's server reports `port 47823 already in use` from `bridge_status`, and the others keep working.

## 3. First-run test

1. Start Premiere, run `load-plugin.cmd`, and check that the panel shows **Connected :47823**. A server must be running, either Claude Code with the MCP registered or `test-client.js`, which starts one.
2. Use the scratch project in `scratch/`. Don't test on a real reel. `scratch/make_media.py` regenerates the test media: a 720x1280 PNG sequence in two colours, a still and a WAV.
3. From Git Bash, without Claude:
   ```bash
   cd C:/Users/Tharun/Desktop/SATVIK/premiere-bridge/server && node test-client.js ping
   ```
   ```bash
   node test-client.js get_timeline '{"skip_empty":true}'
   ```
4. In Claude: "ping premiere", then "get_timeline".

The 2026-10-18 run on `scratch/bridge-scratch.prproj` passed all of these:
- `ping` (2 ms).
- `create_sequence` from `reel_lhw.sqpreset`.
- `import_files` for a still, a WAV and a PNG sequence folder.
- `place_clip` on V1, V2 and A2.
- `set_keyframes` with Scale 100→89→89→100 bezier; values read back as 100 / 94.5 / 89 / 89 / 94.5 / 100.
- `set_audio_level` to −6 and back to 0, `set_track_visibility`, `mute`, `move_playhead`.
- `replace_footage` from folder to folder, with 30 fps reinterpretation.
- `set_param` for Position.
- `export_sequence` (2.4 s for 5 s of 1080x1920).

All of these also passed over MCP stdio through `test-client.js`.

## Tools

| Tool | Args | Notes |
|---|---|---|
| `ping` | – | Host version, project, sequence, round-trip ms |
| `bridge_status` | – | Works without Premiere: port, listening, plugin connected |
| `get_timeline` | `effects` none/basic/all, `tracks`, `skip_empty` | Clips with `ref` (`V1:0`), start/end/in/out timecode, `fx.Motion.Scale`, `fx.Volume.Level_dB`, keyframes as `{keys:[[tc,v],…]}` |
| `list_project_items` | `filter`, `bin` | Bin paths and media paths |
| `list_sequences` / `set_active_sequence` / `create_sequence` | | `create_sequence` can take a `.sqpreset` (e.g. `Documents\Adobe\Premiere Pro\26.0\Profile-Tharun\Settings\Custom\reel_lhw.sqpreset`) |
| `import_files` | `paths`, `image_sequence`, `fps`, `bin` | With `image_sequence`, a **folder** is fine: the first frame is picked and imported as numbered stills. Sequences are reinterpreted at `fps`, default **30** (Premiere would use 29.97) |
| `place_clip` | `project_item`, `track` ("V2"/"A2"), `time`, `audio_track`, `mode` | Overwrite by default. Returns the new clip ref |
| `replace_footage` | `project_item`, `new_path`, `image_sequence`, `fps` | Replace Footage. A folder means its first frame; the clip keeps its timeline length. Re-applies 30 fps for sequences. Not undoable (Premiere API) |
| `set_keyframes` | `clip`, `component` ("Motion"), `param` ("Scale"), `keyframes` [[tc, value]…], `interpolation` linear/bezier/hold, `time_base`, `replace` | Sequence timecode by default. Replaces the existing keys on that param. Volume Level values are in dB |
| `set_param` | `clip`, `component`, `param`, `value` | Static value. Arrays such as Position `[x,y]` become PointF |
| `set_audio_level` | `clip`, `db` | Volume > Level. Premiere stores Level on an internal scale (0 dB = 0.1778); the bridge converts to and from dB |
| `set_track_visibility` | `track`, `visible` | Eye toggle on V/C tracks (hide captions: `C1`, false) |
| `mute` | `track`, `on` | Audio track mute |
| `move_playhead` | `time` | |
| `export_sequence` | `output_path`, `preset_name`, `queue`, `work_area` | Waits for the render. See presets below |
| `list_export_presets` | `include_system` | `.epr` files found on disk |
| `run_js` | `code` | Async JS inside the plugin with `ppro`, `uxp`, `api` in scope. Use it for anything not covered above |

Times accept `"00:00:01:15"`, `"45f"`, `1.5` (seconds) or `"1.5s"`. Clip refs accept `"V1:0"` (track:index, sorted by start), `"V1@00:00:03:00"` (the clip under that time) or the clip name.

### Typical LHW reel calls
```
import_files {"paths":["D:/LHW/overlay_v3"],"image_sequence":true}
place_clip   {"project_item":"overlay_v3_0000.png","track":"V2","time":"00:00:00:00"}
replace_footage {"project_item":"overlay_v3_0000.png","new_path":"D:/LHW/overlay_v4","image_sequence":true}
set_keyframes {"clip":"V1:0","component":"Motion","param":"Scale","keyframes":[["00:00:00:00",100],["00:00:00:20",89],["00:00:04:00",89],["00:00:04:20",100]],"interpolation":"bezier"}
import_files {"paths":["D:/LHW/music_bed.wav"]}
place_clip   {"project_item":"music_bed.wav","track":"A2","time":0}
set_audio_level {"clip":"A2:0","db":0}
set_track_visibility {"track":"C1","visible":false}
export_sequence {"output_path":"D:/LHW/exports/reel_rough.mp4"}
```

### Export presets
UXP's `exportSequence` **requires** an `.epr` file. Passing no preset or an empty string fails with "Illegal Parameter type" / "Invalid parameter". `Custom (H.264 - sept25 - rough)` is not saved as an `.epr` anywhere on this laptop; "Custom (…)" is how Export mode labels unsaved settings. So:
- `preset_name: "Custom (H.264 - sept25 - rough)"` (or any `Custom…` label) uses `%APPDATA%\Adobe\Premiere Pro\26.0\Placeholder Preset.epr`. That file is Premiere's copy of the **last** Export-mode settings, so it matches only if Export mode was last used with those settings. The result includes a `note` saying so.
- **Recommended:** in Export mode, pick those settings, open the preset menu, choose *Save Preset*, and name it `sept25 - rough`. Then `preset_name: "sept25 - rough"` is exact and stable (`list_export_presets` shows it).
- With no `preset_name`, the bridge uses Premiere's bundled *H264 Match Source - High bitrate*.

## Does it need CEP/ExtendScript?
No, for the listed operations. Premiere 26.5's UXP API (`@adobe/premierepro` 26.5 types) covers all of them:
- `Project.importFiles(paths, suppressUI, bin, asNumberedStills)`
- `SequenceEditor.createOverwriteItemAction` / `createInsertProjectItemAction`
- `ClipProjectItem.changeMediaFilePath`
- `ComponentParam.createAddKeyframeAction` / `createSetInterpolationAtKeyframeAction` / `createSetValueAction`
- `VideoTrack` / `AudioTrack` / `CaptionTrack.setMute`
- `Sequence.setPlayerPosition`
- `EncoderManager.exportSequence`

All of these were exercised live on 26.5.1, so no fallback was built. If a future Premiere update breaks UXP loading, a CEP fallback is ready to go: this machine has `PlayerDebugMode=1` for CSXS 9–12 and a working CEP panel (`pr_auto_captions`). A CEP panel could speak the same WebSocket protocol, with ExtendScript doing the work (`importFiles(..., importAsNumberedStills)`, `overwriteClip`, `changeMediaPath`, `addKey/setValueAtKey`, `setMute`, `exportAsMediaDirect`). Adobe is retiring CEP, though.

Gaps to know about:
- **Per-session load.** Without Creative Cloud the plugin is dev-loaded, so run `load-plugin.cmd` after each Premiere start.
- **Undo.** `replace_footage` and track mute/visibility are not undoable in the API. Everything else is one undo step per call, labelled "Bridge: …".
- **Saving.** The bridge never saves the project. Save yourself with Ctrl+S. The only path to `saveAs` is `run_js`, so don't use it on a real reel.

## Troubleshooting
- `Premiere plugin not connected`: the panel isn't open, or it is on a different port. The panel retries every 2 s. Use *Reconnect* after changing the port.
- `port 47823 already in use`: another Claude session owns the bridge. Close it or set `PREMIERE_BRIDGE_PORT`.
- `param 'X' not found; have: …` / `component 'X' not found; have: …`: the error lists the real display names. In a non-English Premiere UI the names are localised.
- `Illegal Parameter type` from a Premiere call usually means an `undefined` argument; the UXP API wants real objects (for example the root bin rather than no bin).
- The panel shows the last commands and their timings. For a JS console, run `uxp plugin debug` from `plugin/`, or use UDT's *••• > Debug*.
- When calling the debug HTTP endpoint from PowerShell, its quoting mangles JSON. Use Git Bash with `-d @file.json`.
