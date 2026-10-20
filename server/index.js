#!/usr/bin/env node
// Premiere Bridge MCP server (stdio). Hosts a WebSocket on 127.0.0.1 that the
// Premiere Bridge UXP panel connects to, and exposes Premiere operations as
// MCP tools that return compact JSON.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const PORT = Number(process.env.PREMIERE_BRIDGE_PORT || 47823);
const DEFAULT_TIMEOUT_MS = 60_000;
const EXPORT_TIMEOUT_MS = 60 * 60_000;

const log = (...a) => console.error("[premiere-bridge]", ...a);

// ---------- WebSocket link to the plugin ----------

let plugin = null; // current WebSocket
let pluginInfo = null; // hello payload
let listenError = null;
let nextId = 1;
const pending = new Map();

function listen() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: PORT });
  wss.on("listening", () => { listenError = null; log("listening on ws://127.0.0.1:" + PORT); });
  wss.on("error", (e) => {
    listenError = e.code === "EADDRINUSE"
      ? `port ${PORT} already in use (another premiere-bridge server running?)`
      : String(e.message || e);
    log("ws error:", listenError);
    setTimeout(listen, 5000);
  });
  wss.on("connection", (ws) => {
    if (plugin && plugin !== ws) { try { plugin.close(); } catch { /* ignore */ } }
    plugin = ws;
    pluginInfo = null;
    log("plugin connected");
    ws.on("message", (data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (msg.type === "hello") { pluginInfo = msg; return; }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result); else p.reject(new Error(msg.error));
    });
    ws.on("close", () => {
      if (plugin === ws) { plugin = null; pluginInfo = null; }
      for (const [id, p] of pending) {
        if (p.ws === ws) { pending.delete(id); clearTimeout(p.timer); p.reject(new Error("plugin disconnected")); }
      }
      log("plugin disconnected");
    });
  });
}

function call(cmd, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (listenError) return Promise.reject(new Error(listenError));
  if (!plugin || plugin.readyState !== 1) {
    return Promise.reject(new Error("Premiere plugin not connected. Start Premiere, run premiere-bridge\\load-plugin.cmd, and make sure the Premiere Bridge panel is open (Window > UXP Plugins)."));
  }
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${cmd} timed out after ${timeoutMs / 1000}s`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer, ws: plugin });
    plugin.send(JSON.stringify({ id, cmd, args }));
  });
}

// ---------- path helpers (done here, not in UXP, so Node fs is available) ----------

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".tif", ".tiff", ".tga", ".exr", ".dpx", ".bmp", ".psd"]);

function winPath(p) {
  return path.resolve(String(p)).replace(/\//g, "\\");
}

// A folder given for an image sequence becomes its first frame file.
function firstFrame(p) {
  const abs = winPath(p);
  if (!fs.existsSync(abs)) throw new Error("path not found: " + abs);
  if (!fs.statSync(abs).isDirectory()) return abs;
  const frames = fs.readdirSync(abs)
    .filter((f) => IMAGE_EXT.has(path.extname(f).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!frames.length) throw new Error("no image files in folder: " + abs);
  return path.join(abs, frames[0]);
}

function presetDirs() {
  const home = os.homedir();
  const docs = path.join(home, "Documents");
  const dirs = [];
  const addVersions = (base, sub) => {
    if (!fs.existsSync(base)) return;
    for (const v of fs.readdirSync(base)) dirs.push(path.join(base, v, ...sub));
  };
  addVersions(path.join(docs, "Adobe", "Adobe Media Encoder"), ["Presets"]);
  addVersions(path.join(process.env.APPDATA || "", "Adobe", "Premiere Pro"), []);
  addVersions(path.join(docs, "Adobe", "Premiere Pro"), []);
  if (process.env.PREMIERE_BRIDGE_PRESET_DIRS) dirs.unshift(...process.env.PREMIERE_BRIDGE_PRESET_DIRS.split(";"));
  dirs.push("C:\\Program Files\\Adobe\\Adobe Premiere Pro 2026\\MediaIO\\systempresets");
  return dirs.filter((d) => fs.existsSync(d));
}

function findEprFiles(dir, depth = 4, out = []) {
  if (depth < 0) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) findEprFiles(p, depth - 1, out);
    // "Placeholder Preset.epr" is Premiere's scratch file for unsaved settings; never pick it by name.
    else if (e.name.toLowerCase().endsWith(".epr") && e.name !== "Placeholder Preset.epr") out.push(p);
  }
  return out;
}

function eprName(file) {
  // Presets carry a display name inside; fall back to the file name.
  try {
    const head = fs.readFileSync(file, "utf8").slice(0, 20000);
    const m = head.match(/<PresetName>([^<]+)<\/PresetName>/) || head.match(/<Name>([^<]+)<\/Name>/);
    // Localised names look like "($$$/AME/.../PresetName=WAV 48 kHz 16-bit)".
    if (m) return m[1].trim().replace(/^\(?\$\$\$\/[^=]*=(.*?)\)?$/, "$1");
  } catch { /* ignore */ }
  return path.basename(file, ".epr");
}

function resolvePreset(name) {
  if (!name) return null;
  if (fs.existsSync(name) && name.toLowerCase().endsWith(".epr")) return winPath(name);
  const want = name.toLowerCase().replace(/\.epr$/, "");
  const all = presetDirs().flatMap((d) => findEprFiles(d));
  const hit = all.find((f) => path.basename(f, ".epr").toLowerCase() === want)
    || all.find((f) => eprName(f).toLowerCase() === want);
  if (hit) return hit;
  // "Custom (...)" is Premiere's label for unsaved Export-mode settings. UXP
  // needs a file, and the closest is Premiere's own scratch copy of the last
  // Export-mode settings.
  if (/^custom\b/i.test(name)) {
    const last = lastExportSettings();
    if (last) return last;
  }
  const user = all.filter((f) => !f.includes("systempresets")).map((f) => path.basename(f, ".epr"));
  throw new Error(`preset "${name}" not found. User presets: ${user.join(", ") || "(none)"}. Save it from Export mode (preset menu > Save Preset) or pass an .epr path.`);
}

function lastExportSettings() {
  const base = path.join(process.env.APPDATA || "", "Adobe", "Premiere Pro");
  if (!fs.existsSync(base)) return null;
  const versions = fs.readdirSync(base).filter((v) => /^\d+\.\d+$/.test(v)).sort((a, b) => parseFloat(b) - parseFloat(a));
  for (const v of versions) {
    const f = path.join(base, v, "Placeholder Preset.epr");
    if (fs.existsSync(f)) return f;
  }
  return null;
}

const DEFAULT_PRESET = "C:\\Program Files\\Adobe\\Adobe Premiere Pro 2026\\MediaIO\\systempresets\\3F3F3F3F_4D6F6F56\\H264 Match Source - High bitrate.epr";

// ---------- MCP ----------

const server = new McpServer({ name: "premiere-bridge", version: "1.0.0" });

const json = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
const fail = (e) => ({ content: [{ type: "text", text: JSON.stringify({ ok: false, error: String(e.message || e) }) }], isError: true });

const registry = new Map(); // name -> handler, for the debug HTTP endpoint

function tool(name, description, shape, handler) {
  registry.set(name, { handler, schema: z.object(shape) });
  server.registerTool(name, { description, inputSchema: shape }, async (args) => {
    try { return json(await handler(args || {})); } catch (e) { return fail(e); }
  });
}

const time = z.union([z.string(), z.number()]).describe('Timecode "HH:MM:SS:FF", frames "90f", or seconds (number or "1.5s")');
const clip = z.string().describe('Clip ref from get_timeline: "V1:0" (track:index by start time), "V1@00:00:05:00" (clip under that time), or clip name');
const track = z.string().describe('Track like "V1", "V2", "A2", "C1" (captions)');

tool("ping", "Check the Premiere connection. Returns host version, active project and sequence.", {}, async () => {
  const t0 = Date.now();
  const r = await call("ping");
  return { ...r, ms: Date.now() - t0 };
});

tool("get_timeline",
  "Read the active sequence: tracks, clips with start/end/in/out timecodes, mute state, and effect values (Motion Scale/Position, Opacity, Volume Level in dB, keyframes as [tc, value]).",
  {
    effects: z.enum(["none", "basic", "all"]).optional().describe("basic (default) = Motion/Opacity/Volume + names of other effects"),
    tracks: z.array(z.string()).optional().describe('Only these tracks, e.g. ["V1","A2"]'),
    skip_empty: z.boolean().optional().describe("Leave out tracks with no clips"),
  },
  (a) => call("get_timeline", a));

tool("list_project_items", "List project panel items (bins and clips) with bin paths and media file paths.",
  { filter: z.string().optional().describe("Substring filter on bin path/name"), bin: z.string().optional() },
  (a) => call("list_project_items", a));

tool("list_sequences", "List sequences in the active project and which is active.", {}, () => call("list_sequences"));

tool("set_active_sequence", "Open a sequence by name and make it active.", { name: z.string() },
  (a) => call("set_active_sequence", a));

tool("create_sequence", "Create a new sequence (optionally from a .sqpreset) and make it active. Use for scratch tests.",
  { name: z.string(), preset_path: z.string().optional().describe(".sqpreset path") },
  (a) => call("create_sequence", { ...a, preset_path: a.preset_path ? winPath(a.preset_path) : undefined }));

tool("import_files", "Import files into the project. With image_sequence=true, a folder or any frame imports as a numbered still sequence.",
  {
    paths: z.array(z.string()),
    image_sequence: z.boolean().optional(),
    fps: z.number().optional().describe("Interpret frame rate. Default 30 for image sequences (Premiere would use 29.97)"),
    bin: z.string().optional().describe("Target bin path, default root"),
  },
  (a) => call("import_files", {
    paths: a.paths.map((p) => (a.image_sequence ? firstFrame(p) : winPath(p))),
    image_sequence: !!a.image_sequence,
    fps: a.fps ?? (a.image_sequence ? 30 : undefined),
    bin: a.bin,
  }, 5 * 60_000));

tool("place_clip", "Put a project item on the timeline (overwrite by default). Returns the new clip ref.",
  {
    project_item: z.string().describe("Project item name, bin path, or id"),
    track,
    time: time.optional().describe("Default 00:00:00:00"),
    audio_track: z.string().optional().describe("For A/V items placed on a V track: which A track gets the audio (default A1)"),
    mode: z.enum(["overwrite", "insert"]).optional(),
  },
  (a) => call("place_clip", a));

tool("replace_footage", "Replace Footage: point a project item at new media. For image sequences pass the folder (first frame is used).",
  {
    project_item: z.string(),
    new_path: z.string(),
    image_sequence: z.boolean().optional(),
    fps: z.number().optional().describe("Re-interpret frame rate after replacing. Default 30 for image sequences"),
  },
  (a) => call("replace_footage", {
    project_item: a.project_item,
    new_path: a.image_sequence ? firstFrame(a.new_path) : winPath(a.new_path),
    fps: a.fps ?? (a.image_sequence ? 30 : undefined),
  }, 5 * 60_000));

tool("set_keyframes",
  "Set keyframes on a clip effect parameter. Times are sequence timecode by default. Replaces existing keyframes on that param unless replace=false. Volume Level values are dB.",
  {
    clip,
    component: z.string().optional().describe('Effect display name, default "Motion"'),
    param: z.string().optional().describe('Parameter display name, default "Scale"'),
    keyframes: z.array(z.tuple([time, z.union([z.number(), z.array(z.number()), z.boolean(), z.string()])]))
      .describe('[[time, value], ...] e.g. [["00:00:00:00",100],["00:00:01:00",89]]'),
    interpolation: z.enum(["linear", "bezier", "hold"]).optional(),
    time_base: z.enum(["sequence", "clip"]).optional().describe("sequence (default) or clip-relative times"),
    replace: z.boolean().optional(),
  },
  (a) => call("set_keyframes", a));

tool("set_param", "Set a static (non-keyframed) effect parameter value, e.g. Motion Scale 89 or Opacity 50. Removes keyframes on that param.",
  {
    clip,
    component: z.string(),
    param: z.string(),
    value: z.union([z.number(), z.array(z.number()), z.boolean(), z.string()]),
  },
  (a) => call("set_param", a));

tool("set_audio_level", "Set a clip's Volume Level in dB (static).", { clip, db: z.number() },
  (a) => call("set_audio_level", a));

tool("set_track_visibility", "Show or hide a video or caption track (the eye toggle).", { track, visible: z.boolean() },
  (a) => call("set_track_mute", { track: a.track, muted: !a.visible }));

tool("mute", "Mute or unmute a track (audio M button; on video tracks this is the eye toggle).", { track, on: z.boolean() },
  (a) => call("set_track_mute", { track: a.track, muted: a.on }));

tool("move_playhead", "Move the sequence playhead.", { time },
  (a) => call("move_playhead", a));

tool("export_sequence",
  "Export the active sequence and wait until done. preset_name: a saved .epr preset name or path; a 'Custom (...)' label uses Premiere's last Export-mode settings; omitted = H.264 Match Source - High bitrate.",
  {
    output_path: z.string().describe("Output file, e.g. C:\\...\\reel.mp4"),
    preset_name: z.string().optional(),
    queue: z.enum(["immediate", "ame", "app"]).optional().describe("immediate (default) renders in Premiere"),
    work_area: z.boolean().optional().describe("Export in/out range instead of the full sequence"),
  },
  async (a) => {
    // exportSequence rejects a missing preset ("Illegal Parameter type"), so always send one.
    const preset = resolvePreset(a.preset_name) || DEFAULT_PRESET;
    let out;
    if (a.output_path) {
      out = winPath(a.output_path);
      if (/\.(prproj|prel)$/i.test(out)) throw new Error("refusing to write over a project file");
      fs.mkdirSync(path.dirname(out), { recursive: true });
    }
    const t0 = Date.now();
    if (!out) throw new Error("output_path required");
    const r = await call("export_sequence", { output_path: out, preset_path: preset, queue: a.queue, work_area: a.work_area }, EXPORT_TIMEOUT_MS);
    if (preset.endsWith("Placeholder Preset.epr")) r.note = "used Premiere's last Export-mode settings (Custom); save a named preset to pin them";
    if (fs.existsSync(out)) r.bytes = fs.statSync(out).size;
    r.seconds = Math.round((Date.now() - t0) / 100) / 10;
    return r;
  });

const FRAME_DIR = path.join(os.tmpdir(), "premiere-bridge-frames");

server.registerTool("export_frame", {
  description: "Render one frame of the active sequence (all visible tracks) and return it as an image, for visual checks without screenshots. Default: playhead, 360 px wide.",
  inputSchema: {
    time: time.optional().describe("Default: current playhead"),
    width: z.number().optional().describe("Pixel width, height follows the sequence aspect. Default 360"),
    save_to: z.string().optional().describe("Also keep the PNG at this path"),
  },
}, async (a) => {
  try {
    fs.mkdirSync(FRAME_DIR, { recursive: true });
    const filename = `frame-${Date.now()}.png`;
    const r = await call("export_frame", { time: a.time, width: a.width, dir: FRAME_DIR + path.sep, filename });
    const file = path.join(FRAME_DIR, filename);
    for (let i = 0; i < 50 && !fs.existsSync(file); i++) await new Promise((res) => setTimeout(res, 100));
    if (!fs.existsSync(file)) throw new Error("Premiere reported " + JSON.stringify(r) + " but no PNG appeared in " + FRAME_DIR);
    const data = fs.readFileSync(file);
    if (a.save_to) { fs.mkdirSync(path.dirname(winPath(a.save_to)), { recursive: true }); fs.copyFileSync(file, winPath(a.save_to)); }
    fs.unlinkSync(file);
    return { content: [
      { type: "image", data: data.toString("base64"), mimeType: "image/png" },
      { type: "text", text: JSON.stringify({ ...r, bytes: data.length, saved: a.save_to ? winPath(a.save_to) : undefined }) },
    ] };
  } catch (e) { return fail(e); }
});
registry.set("export_frame", {
  // debug HTTP: return metadata only, not the image bytes
  schema: z.object({ time: time.optional(), width: z.number().optional(), save_to: z.string().optional() }),
  handler: async (a) => {
    fs.mkdirSync(FRAME_DIR, { recursive: true });
    const filename = `frame-${Date.now()}.png`;
    const r = await call("export_frame", { time: a.time, width: a.width, dir: FRAME_DIR + path.sep, filename });
    const file = path.join(FRAME_DIR, filename);
    for (let i = 0; i < 50 && !fs.existsSync(file); i++) await new Promise((res) => setTimeout(res, 100));
    const out = a.save_to ? winPath(a.save_to) : file;
    if (fs.existsSync(file) && a.save_to) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.renameSync(file, out); }
    return { ...r, file: fs.existsSync(out) ? out : null, bytes: fs.existsSync(out) ? fs.statSync(out).size : 0 };
  },
});

tool("insert_mogrt",
  "Insert a Motion Graphics Template (.mogrt) on a video track and optionally set its duration. Premiere inserts (pushes later clips on that track right), so this refuses a track with clips at/after `time` unless allow_ripple=true; use an empty track.",
  {
    path: z.string().describe(".mogrt file path"),
    track: z.string().optional().describe('Video track, default "V2"'),
    time: time.optional().describe("Default 00:00:00:00"),
    duration: time.optional().describe("Clip length, e.g. \"00:00:03:00\""),
    text: z.string().optional().describe("Text for the first text field (Premiere 27+ only)"),
    field: z.number().optional(),
    allow_ripple: z.boolean().optional(),
  },
  (a) => call("insert_mogrt", { ...a, path: winPath(a.path) }));

tool("get_mogrt_text", "Read a MOGRT clip's editable text fields. Needs Premiere 27+; 26.x has no UXP API for template text.", { clip },
  (a) => call("get_mogrt_text", a));

tool("set_mogrt_text", "Change a MOGRT clip's text field (0 = first), verified by read-back. Needs Premiere 27+; 26.x has no UXP API for template text.",
  { clip, text: z.string(), field: z.number().optional() },
  (a) => call("set_mogrt_text", a));

tool("list_effects", "List installed effects (display + match names). Use a filter, e.g. \"blur\".",
  { type: z.enum(["video", "audio"]).optional(), filter: z.string().optional(), limit: z.number().optional() },
  (a) => call("list_effects", a));

tool("add_effect", "Apply an effect to a clip by display or match name (e.g. \"Gaussian Blur\", \"Lumetri Color\"). Audio clips take audio effects.",
  { clip, name: z.string() },
  (a) => call("add_effect", a));

tool("remove_effect", "Remove an applied effect from a clip (most recently added instance unless all=true). Built-ins like Motion cannot be removed.",
  { clip, name: z.string(), all: z.boolean().optional() },
  (a) => call("remove_effect", a));

tool("list_transitions", "List installed video transitions.", { filter: z.string().optional() },
  (a) => call("list_transitions", a));

tool("add_transition", "Add a video transition to a clip edge. Default Cross Dissolve, 15 frames, at the clip end.",
  {
    clip,
    name: z.string().optional(),
    where: z.enum(["start", "end", "both"]).optional(),
    duration: time.optional(),
    single_sided: z.boolean().optional(),
  },
  (a) => call("add_transition", a));

tool("remove_transition", "Remove the video transition at a clip's start, end, or both (default).",
  { clip, where: z.enum(["start", "end", "both"]).optional() },
  (a) => call("remove_transition", a));

tool("move_clip", "Move a clip in time on its track: `to` an absolute timecode or `by` an offset (negative = earlier).",
  { clip, to: time.optional(), by: time.optional() },
  (a) => call("move_clip", a));

tool("trim_clip",
  "Trim a clip's edges like dragging them (content stays in place). start/end = new sequence times of the edges; or in/out = new source times at the edges. One undo step.",
  { clip, start: time.optional(), end: time.optional(), in: time.optional(), out: time.optional() },
  (a) => call("trim_clip", a));

tool("remove_clips", "Remove clips from the timeline. ripple=true closes the gaps.",
  { clips: z.array(z.string()).describe('Clip refs, e.g. ["V2:0","A2:0"]'), ripple: z.boolean().optional() },
  (a) => call("remove_clips", a));

tool("set_clip_enabled", "Enable or disable a clip (disabled clips stay on the timeline but don't render).",
  { clip, enabled: z.boolean() },
  (a) => call("set_clip_enabled", a));

tool("split_clip",
  "Cut a clip in two at a timecode (razor). Effects and keyframes carry over to both halves. With linked=true (default) the matching audio of an A/V clip is cut too. Takes 2 undo steps per clip on Premiere 26.x.",
  { clip, at: time, linked: z.boolean().optional() },
  (a) => call("split_clip", a));

tool("list_markers", "List the active sequence's markers.", {}, () => call("list_markers"));

tool("add_marker", "Add a sequence marker at a time, with optional name, comment, duration and colour index (0-15).",
  {
    time,
    name: z.string().optional(),
    comment: z.string().optional(),
    duration: time.optional(),
    type: z.enum(["comment", "chapter", "weblink"]).optional(),
    color: z.number().optional(),
  },
  (a) => call("add_marker", a));

tool("remove_markers", "Remove sequence markers at a time, by name, or all=true.",
  { time: time.optional(), name: z.string().optional(), all: z.boolean().optional() },
  (a) => call("remove_markers", a));

tool("get_sequence_settings", "Read the active sequence's settings: frame size, fps, pixel aspect, linear-colour compositing, bit depth, sample rate, duration.", {},
  () => call("get_sequence_settings"));

tool("set_sequence_settings",
  "Change sequence settings: width/height, fps, composite_in_linear_color, max_bit_depth, max_render_quality. Changing fps re-snaps clip edges to the new frame grid, so a round trip (30→25→30) can shift clips by a frame. The working colour space is not exposed by Premiere 26.5's API.",
  {
    width: z.number().optional(),
    height: z.number().optional(),
    fps: z.number().optional(),
    composite_in_linear_color: z.boolean().optional(),
    max_bit_depth: z.boolean().optional(),
    max_render_quality: z.boolean().optional(),
  },
  (a) => call("set_sequence_settings", a));

// ---------- speed ramp ----------

const RAMP_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "ramp_render.py");

// Python with PyAV + numpy (bundles ffmpeg). PREMIERE_BRIDGE_PYTHON wins.
let rampPython = null;
function findRampPython() {
  if (rampPython) return rampPython;
  const home = os.homedir();
  const candidates = [
    process.env.PREMIERE_BRIDGE_PYTHON,
    path.join(home, "miniconda3", "python.exe"),
    path.join(home, "anaconda3", "python.exe"),
    path.join(home, "miniforge3", "python.exe"),
    "python", "python3",
  ].filter(Boolean);
  for (const bin of candidates) {
    if ((bin.includes("\\") || bin.includes("/")) && !fs.existsSync(bin)) continue;
    const r = spawnSync(bin, ["-c", "import av, numpy"], { encoding: "utf8", windowsHide: true, timeout: 30000 });
    if (r.status === 0) return (rampPython = bin);
  }
  throw new Error("speed_ramp needs Python with PyAV and numpy (pip install av numpy); set PREMIERE_BRIDGE_PYTHON to that python");
}

function runRamp(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(findRampPython(), [RAMP_SCRIPT, ...args], { windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      const done = out.split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((m) => m && m.event === "done");
      if (code === 0 && done) resolve(done);
      else reject(new Error("ramp render failed (code " + code + "): " + (err || out).trim().split(/\r?\n/).slice(-3).join(" | ")));
    });
  });
}

function parsePeak(v) {
  if (typeof v === "number") return v > 20 ? v / 100 : v; // 300 -> 3.0, 3 -> 3.0
  const m = String(v).trim().match(/^([\d.]+)\s*(%|x)?$/i);
  if (!m) throw new Error('peak must look like 3, "3x" or "300%"');
  return m[2] === "%" || Number(m[1]) > 20 ? Number(m[1]) / 100 : Number(m[1]);
}

tool("speed_ramp",
  "Speed-ramp part of a video clip: 100% at both ends, eased up to `peak` (e.g. 3 or \"300%\") in the middle, with motion blur from blended frames. Premiere's API can't keyframe Time Remapping, so the section is rendered (PyAV) and swapped into the timeline with the clip's Motion settings; the section's audio is removed and the clip's own tracks ripple to close the gap (ripple=false leaves it). Other tracks (music, overlays, captions) don't move.",
  {
    clip,
    start: time.optional().describe("Ramp range start (sequence time, default clip start)"),
    end: time.optional().describe("Ramp range end (default clip end)"),
    peak: z.union([z.number(), z.string()]).optional().describe('Top speed, default 3 = 300%'),
    ease: z.number().optional().describe("Share of the range spent speeding up / slowing down on each side, 0.05-0.5, default 0.35"),
    motion_blur: z.number().optional().describe("0 = none, default 0.5 (half-frame blend), 1 = heavy"),
    ripple: z.boolean().optional().describe("Close the gap on the clip's own tracks (default true)"),
    codec: z.enum(["h264", "prores"]).optional().describe("h264 (default, small) or prores (422 HQ, large)"),
  },
  async (a) => {
    const prep = await call("ramp_prepare", { clip: a.clip, start: a.start, end: a.end });
    const peak = parsePeak(a.peak ?? 3);
    if (peak <= 0 || peak > 20) throw new Error("peak must be between 0 and 2000%");
    const dir = path.join(os.homedir(), "Documents", "premiere-bridge", "renders", prep.project.replace(/\.prproj$/i, "").replace(/[<>:"/\\|?*]/g, "_"));
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const base = prep.name.replace(/\.[^.]+$/, "").replace(/[<>:"/\\|?*]/g, "_");
    const file = path.join(dir, `${base}_ramp${Math.round(peak * 100)}_${stamp}.${a.codec === "prores" ? "mov" : "mp4"}`);
    const t0 = Date.now();
    const render = await runRamp([
      "--src", prep.media, "--in", String(prep.src_in), "--out", String(prep.src_out),
      "--fps-num", "254016000000", "--fps-den", String(prep.tpf),
      "--peak", String(peak), "--ease", String(a.ease ?? 0.35), "--shutter", String(a.motion_blur ?? 0.5),
      "--codec", a.codec || "h264", "--output", file,
    ]);
    const applied = await call("ramp_apply", {
      clip: prep.clip, start_ticks: prep.start_ticks, end_ticks: prep.end_ticks, file, ripple: a.ripple,
    });
    return {
      ...applied, range: [prep.start, prep.end], peak: `${Math.round(peak * 100)}%`,
      mean_speed: `${Math.round(render.mean_speed * 100)}%`, file, render_seconds: Math.round((Date.now() - t0) / 100) / 10,
    };
  });

// ---------- pre-export check (logic lives here so it can see the filesystem) ----------

function framesTc(f, fps) {
  const base = Math.round(fps);
  const sign = f < 0 ? "-" : "";
  f = Math.abs(f);
  const pad = (n) => String(n).padStart(2, "0");
  const s = Math.floor(f / base);
  return sign + pad(Math.floor(s / 3600)) + ":" + pad(Math.floor(s / 60) % 60) + ":" + pad(s % 60) + ":" + pad(f % base);
}

// Uncovered ranges of [from, to) given clips sorted by start.
function gaps(clips, from, to) {
  const out = [];
  let cursor = from;
  for (const c of [...clips].sort((a, b) => a.start - b.start)) {
    if (c.start > cursor) out.push([cursor, Math.min(c.start, to)]);
    cursor = Math.max(cursor, c.end);
    if (cursor >= to) break;
  }
  if (cursor < to) out.push([cursor, to]);
  return out.filter(([a, b]) => b > a);
}

export function checkSequence(rep, opts = {}) {
  const fps = rep.fps;
  const t = (f) => framesTc(f, fps);
  const errors = [];
  const warnings = [];
  const byId = Object.fromEntries(rep.tracks.map((tr) => [tr.id, tr]));
  const videoId = (opts.video_track || "V1").toUpperCase();
  const video = byId[videoId];
  if (!video || !video.clips.length) {
    errors.push(`${videoId} has no clips`);
    return { ok: false, errors, warnings };
  }
  const videoEnd = Math.max(...video.clips.map((c) => c.end));
  for (const [a, b] of gaps(video.clips, 0, videoEnd)) errors.push(`gap on ${videoId} ${t(a)}–${t(b)}`);

  if (opts.duration !== undefined) {
    const want = typeof opts.duration === "number" ? Math.round(opts.duration * fps) : null;
    if (want !== null && want !== videoEnd) errors.push(`video runs ${t(videoEnd)}, expected ${t(want)}`);
  }
  if (rep.end > videoEnd) {
    for (const tr of rep.tracks) {
      for (const c of tr.clips) if (c.end > videoEnd) errors.push(`${c.ref} "${c.name}" runs past the video end (${t(c.end)} > ${t(videoEnd)})`);
    }
  }
  if (opts.music_track) {
    const m = byId[opts.music_track.toUpperCase()];
    if (!m || !m.clips.length) errors.push(`no music on ${opts.music_track}`);
    else for (const [a, b] of gaps(m.clips, 0, videoEnd)) errors.push(`music on ${opts.music_track} missing ${t(a)}–${t(b)}`);
  }
  const captionTracks = rep.tracks.filter((tr) => tr.id.startsWith("C") && tr.clips.length);
  const maxCaptions = opts.max_caption_tracks ?? 1;
  if (captionTracks.length > maxCaptions) errors.push(`${captionTracks.length} caption tracks have captions (${captionTracks.map((x) => x.id).join(", ")}); expected at most ${maxCaptions}`);
  if (opts.caption_track) {
    const ct = byId[opts.caption_track.toUpperCase()];
    if (!ct || !ct.clips.length) errors.push(`no captions on ${opts.caption_track}`);
  }
  for (const tr of rep.tracks) {
    if (tr.muted && tr.clips.length) warnings.push(`${tr.id} is ${tr.id.startsWith("A") ? "muted" : "hidden"} (${tr.clips.length} clips)`);
    for (const c of tr.clips) {
      if (c.disabled) warnings.push(`${c.ref} "${c.name}" is disabled`);
      if (c.media && !fs.existsSync(c.media)) errors.push(`${c.ref} "${c.name}" media is missing: ${c.media}`);
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      sequence: rep.sequence,
      video_end: t(videoEnd),
      sequence_end: t(rep.end),
      tracks: Object.fromEntries(rep.tracks.filter((tr) => tr.clips.length).map((tr) => [tr.id, tr.clips.length])),
    },
  };
}

tool("check_sequence",
  "Pre-export check of the active sequence: gaps on the video track, clips running past the video end, expected duration, music coverage, duplicate caption tracks, hidden/muted tracks, disabled clips, missing media files.",
  {
    duration: z.number().optional().describe("Expected video length in seconds"),
    video_track: z.string().optional().describe('Default "V1"'),
    music_track: z.string().optional().describe('e.g. "A2": must cover the whole video'),
    caption_track: z.string().optional().describe('e.g. "C1": must have captions'),
    max_caption_tracks: z.number().optional().describe("Caption tracks allowed to hold captions, default 1"),
  },
  async (a) => checkSequence(await call("sequence_report"), a));

// ---------- fit-to-box ----------

// Pixel size of a PNG or JPEG, read from the header.
export function imageSize(file) {
  const buf = fs.readFileSync(file);
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)];
      i += 2 + len;
    }
  }
  return null;
}

// Motion values that put a w×h source into box [x, y, bw, bh] (sequence pixels).
// contain: whole image visible; cover: box filled, overflow cropped with Motion crop.
export function fitMotion(src, seq, box, mode = "contain") {
  const [sw, sh] = src;
  const [x, y, bw, bh] = box;
  const s = (mode === "cover" ? Math.max : Math.min)(bw / sw, bh / sh);
  const values = { Scale: Math.round(s * 100 * 1000) / 1000, Position: [(x + bw / 2) / seq[0], (y + bh / 2) / seq[1]] };
  // Always write all four crops so switching cover -> contain clears old ones.
  const cropX = mode === "cover" ? Math.max(0, (sw * s - bw) / (sw * s) / 2) * 100 : 0;
  const cropY = mode === "cover" ? Math.max(0, (sh * s - bh) / (sh * s) / 2) * 100 : 0;
  Object.assign(values, { "Crop Left": cropX, "Crop Right": cropX, "Crop Top": cropY, "Crop Bottom": cropY });
  return values;
}

tool("fit_clip",
  "Scale and position a clip so its image fits a box [x, y, width, height] in sequence pixels. mode contain (whole image, default) or cover (fill the box, crop the overflow). Source size comes from the PNG/JPEG, or pass source_size for video. Assumes Premiere's default media scaling (100% = native pixels).",
  {
    clip,
    box: z.array(z.number()).length(4).describe("[x, y, width, height] in sequence pixels"),
    mode: z.enum(["contain", "cover"]).optional(),
    source_size: z.array(z.number()).length(2).optional().describe("[width, height] if not a PNG/JPEG"),
  },
  async (a) => {
    const info = await call("clip_info", { clip: a.clip });
    const src = a.source_size || (info.media && imageSize(info.media));
    if (!src) throw new Error(`can't read the image size of ${info.media || "this clip"}; pass source_size`);
    const values = fitMotion(src, info.sequence_size, a.box, a.mode);
    const r = await call("set_motion", { clip: a.clip, values });
    return { ...r, source_size: src, box: a.box, mode: a.mode || "contain" };
  });

// ---------- SRT preparation (pure file work, no Premiere API needed) ----------

const SRT_TIME = /(\d+):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d+):(\d{2}):(\d{2})[,.](\d{3})/;

function srtSeconds(h, m, s, ms) {
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
}

function srtStamp(sec) {
  const ms = Math.round(sec * 1000);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

// Shift, frame-snap and clamp SRT cues. Returns the new text plus a report.
export function fixSrt(text, { offset = 0, end = null, fps = null } = {}) {
  const snap = (t) => (fps ? Math.round(t * fps) / fps : t);
  const blocks = text.replace(/\r/g, "").split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const out = [];
  let dropped = 0;
  let clamped = 0;
  for (const b of blocks) {
    const lines = b.split("\n");
    const ti = lines.findIndex((l) => SRT_TIME.test(l));
    if (ti < 0) continue;
    const m = lines[ti].match(SRT_TIME);
    let a = snap(srtSeconds(m[1], m[2], m[3], m[4]) + offset);
    let z = snap(srtSeconds(m[5], m[6], m[7], m[8]) + offset);
    if (z <= 0 || (end !== null && a >= end)) { dropped++; continue; }
    if (a < 0) a = 0;
    if (end !== null && z > end) { z = end; clamped++; }
    if (z <= a) { dropped++; continue; }
    out.push({ a, z, text: lines.slice(ti + 1).join("\n") });
  }
  const srt = out.map((c, i) => `${i + 1}\n${srtStamp(c.a)} --> ${srtStamp(c.z)}\n${c.text}\n`).join("\n");
  return {
    srt,
    report: { cues_in: blocks.length, cues_out: out.length, dropped, clamped, first: out[0] ? srtStamp(out[0].a) : null, last_end: out.length ? srtStamp(out[out.length - 1].z) : null },
  };
}

tool("prepare_srt",
  'Fix an SRT before importing it: shift by `offset` seconds, snap cue times to whole frames (`fps`, default the sequence fps), and drop or trim cues past `end` (seconds, or "video" = the end of V1 in the active sequence). Writes a new file; the original is untouched.',
  {
    path: z.string().describe("Source .srt"),
    offset: z.number().optional().describe("Seconds to shift (negative = earlier)"),
    end: z.union([z.number(), z.literal("video")]).optional(),
    fps: z.number().optional(),
    output_path: z.string().optional().describe("Default: <name>.fixed.srt next to the source"),
  },
  async (a) => {
    const src = winPath(a.path);
    let end = typeof a.end === "number" ? a.end : null;
    let fps = a.fps || null;
    if (a.end === "video" || !fps) {
      const rep = await call("sequence_report").catch((e) => { if (a.end === "video") throw e; return null; });
      if (rep) {
        fps = fps || rep.fps;
        if (a.end === "video") {
          const v1 = rep.tracks.find((t) => t.id === "V1");
          if (!v1 || !v1.clips.length) throw new Error("V1 is empty; can't use end=\"video\"");
          end = Math.max(...v1.clips.map((c) => c.end)) / rep.fps;
        }
      }
    }
    const { srt, report } = fixSrt(fs.readFileSync(src, "utf8"), { offset: a.offset || 0, end, fps });
    const out = a.output_path ? winPath(a.output_path) : src.replace(/\.srt$/i, "") + ".fixed.srt";
    if (out === src) throw new Error("output_path must differ from the source");
    fs.writeFileSync(out, srt, "utf8");
    return { ok: true, output: out, offset: a.offset || 0, end, fps, ...report };
  });

// ---------- batch ----------

tool("batch",
  'Run several tool calls in one round trip, in order: {"calls":[{"tool":"set_audio_level","args":{"clip":"A2:0","db":-6}}, ...]}. Returns one result per call. stop_on_error stops at the first failure.',
  {
    calls: z.array(z.object({ tool: z.string(), args: z.record(z.string(), z.any()).optional() })).min(1),
    stop_on_error: z.boolean().optional(),
  },
  async (a) => {
    const results = [];
    for (const { tool: name, args } of a.calls) {
      const entry = registry.get(name);
      if (!entry || name === "batch") { results.push({ tool: name, ok: false, error: "unknown tool" }); if (a.stop_on_error) break; continue; }
      try {
        results.push({ tool: name, ok: true, result: await entry.handler(entry.schema.parse(args || {})) });
      } catch (e) {
        results.push({ tool: name, ok: false, error: String(e.message || e) });
        if (a.stop_on_error) break;
      }
    }
    return { ok: results.every((r) => r.ok), results };
  });

tool("list_export_presets", "List .epr export presets found on disk (user presets first).", { include_system: z.boolean().optional() },
  async (a) => {
    const all = presetDirs().flatMap((d) => findEprFiles(d));
    return all.filter((f) => a.include_system || !f.includes("systempresets")).map((f) => ({ name: eprName(f), path: f }));
  });

tool("run_js",
  "Escape hatch: run async JavaScript inside the Premiere UXP plugin with `ppro` (premierepro module), `uxp` and `api` helpers (ctx, resolveClip, resolveItem, getTrack, components, findParam, transact, toTickTime, tc) in scope. `return` a JSON-serialisable value.",
  { code: z.string() },
  (a) => call("run_js", a, 5 * 60_000));

tool("bridge_status", "Show whether the WebSocket is listening and the plugin is connected (does not need Premiere).", {}, async () => ({
  port: PORT,
  listening: !listenError,
  error: listenError,
  plugin_connected: !!(plugin && plugin.readyState === 1),
  plugin: pluginInfo,
}));

// Optional local HTTP endpoint for testing without an MCP client:
//   PREMIERE_BRIDGE_HTTP=47824 node index.js --no-stdio
//   curl -s localhost:47824/tool/ping -d "{}"
function debugHttp(port) {
  http.createServer(async (req, res) => {
    const name = (req.url.match(/^\/tool\/([\w-]+)/) || [])[1];
    let body = "";
    for await (const chunk of req) body += chunk;
    res.setHeader("content-type", "application/json");
    const entry = registry.get(name);
    if (!entry) { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: "tools: " + [...registry.keys()].join(", ") })); return; }
    try {
      const args = entry.schema.parse(body ? JSON.parse(body) : {});
      res.end(JSON.stringify(await entry.handler(args)));
    } catch (e) {
      res.statusCode = 500;
      res.end(JSON.stringify({ ok: false, error: String(e.message || e) }));
    }
  }).listen(port, "127.0.0.1", () => log("debug http on http://127.0.0.1:" + port));
}

listen();
if (process.env.PREMIERE_BRIDGE_HTTP) debugHttp(Number(process.env.PREMIERE_BRIDGE_HTTP));
if (!process.argv.includes("--no-stdio")) {
  await server.connect(new StdioServerTransport());
  log("MCP server ready (stdio)");
}
