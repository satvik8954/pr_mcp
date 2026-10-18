// Command handlers for the Premiere Bridge. Each handler takes a plain args
// object and returns JSON-serialisable data. Times go in and come out as
// timecode strings "HH:MM:SS:FF" (seconds as a number are also accepted).
const ppro = require("premierepro");
const uxp = require("uxp");

const TICKS_PER_SECOND = 254016000000;
const C = ppro.Constants;

// ---------- project / sequence ----------

async function getProject() {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("no active project");
  return project;
}

async function getSequence(project) {
  const seq = await project.getActiveSequence();
  if (!seq) throw new Error("no active sequence");
  return seq;
}

async function ctx() {
  const project = await getProject();
  const seq = await getSequence(project);
  const tpf = Number(await seq.getTimebase()); // ticks per frame
  return { project, seq, tpf, fps: TICKS_PER_SECOND / tpf };
}

// Run actions as one undoable transaction.
function transact(project, label, build) {
  let ok = false;
  let err = null;
  project.lockedAccess(() => {
    try {
      ok = project.executeTransaction((compound) => {
        const actions = build();
        for (const a of [].concat(actions)) if (a) compound.addAction(a);
      }, label);
    } catch (e) {
      err = e;
    }
  });
  if (err) throw err;
  if (!ok) throw new Error(label + ": transaction failed");
  return ok;
}

// ---------- time ----------

function nominalFps(fps) {
  return Math.round(fps);
}

function ticksToTc(ticks, c) {
  const frames = Math.round(Number(ticks) / c.tpf);
  return framesToTc(frames, c.fps);
}

function framesToTc(frames, fps) {
  const base = nominalFps(fps);
  const sign = frames < 0 ? "-" : "";
  frames = Math.abs(frames);
  const ff = frames % base;
  const totalSec = Math.floor(frames / base);
  const pad = (n) => String(n).padStart(2, "0");
  return sign + pad(Math.floor(totalSec / 3600)) + ":" + pad(Math.floor(totalSec / 60) % 60) + ":" + pad(totalSec % 60) + ":" + pad(ff);
}

function tc(tickTime, c) {
  return tickTime ? ticksToTc(tickTime.ticks, c) : null;
}

// Accepts "HH:MM:SS:FF" (also ; or . before frames, and shorter forms like
// "SS:FF"), "123f" for frames, or seconds as a number / "1.5s".
function parseFrames(t, c) {
  if (t === undefined || t === null || t === "") throw new Error("time required");
  if (typeof t === "number") return Math.round(t * c.fps);
  const s = String(t).trim();
  let m;
  if ((m = s.match(/^(-?\d+)f$/i))) return Number(m[1]);
  if ((m = s.match(/^(-?[\d.]+)s?$/i))) return Math.round(Number(m[1]) * c.fps);
  const parts = s.split(/[:;.]/).map(Number);
  if (parts.some(isNaN) || parts.length < 2 || parts.length > 4) throw new Error("bad time: " + t);
  while (parts.length < 4) parts.unshift(0);
  const [h, mi, se, fr] = parts;
  return ((h * 3600 + mi * 60 + se) * nominalFps(c.fps)) + fr;
}

function toTickTime(t, c) {
  return ppro.TickTime.createWithTicks(String(parseFrames(t, c) * c.tpf));
}

// ---------- tracks / clips ----------

function parseTrack(ref) {
  const m = String(ref || "").trim().match(/^([VAC])(\d+)$/i);
  if (!m) throw new Error("bad track ref (want V1/A2/C1): " + ref);
  return { kind: m[1].toUpperCase(), index: Number(m[2]) - 1 };
}

async function getTrack(seq, ref) {
  const { kind, index } = parseTrack(ref);
  const count = kind === "V" ? await seq.getVideoTrackCount()
    : kind === "A" ? await seq.getAudioTrackCount()
    : await seq.getCaptionTrackCount();
  if (index < 0 || index >= count) throw new Error("track " + ref + " does not exist (" + kind + " tracks: " + count + ")");
  const track = kind === "V" ? await seq.getVideoTrack(index)
    : kind === "A" ? await seq.getAudioTrack(index)
    : await seq.getCaptionTrack(index);
  return { kind, index, track };
}

async function clipsOf(track) {
  const items = track.getTrackItems(C.TrackItemType.CLIP, false) || [];
  const withStart = [];
  for (const it of items) withStart.push({ it, start: Number((await it.getStartTime()).ticks) });
  withStart.sort((a, b) => a.start - b.start);
  return withStart.map((x) => x.it);
}

async function allTracks(seq) {
  const out = [];
  const nv = await seq.getVideoTrackCount();
  const na = await seq.getAudioTrackCount();
  let nc = 0;
  try { nc = await seq.getCaptionTrackCount(); } catch (e) { /* older hosts */ }
  for (let i = 0; i < nv; i++) out.push({ ref: "V" + (i + 1), kind: "V", track: await seq.getVideoTrack(i) });
  for (let i = 0; i < na; i++) out.push({ ref: "A" + (i + 1), kind: "A", track: await seq.getAudioTrack(i) });
  for (let i = 0; i < nc; i++) out.push({ ref: "C" + (i + 1), kind: "C", track: await seq.getCaptionTrack(i) });
  return out;
}

// Clip refs: "V1:0" (track:index, 0-based by start time), "V1@00:00:05:00"
// (clip under that time on the track), or a clip name (first match, video
// tracks first).
async function resolveClip(c, ref) {
  if (ref && typeof ref === "object") ref = ref.ref || (ref.track + ":" + ref.index);
  const s = String(ref || "").trim();
  if (!s) throw new Error("clip ref required");
  let m;
  if ((m = s.match(/^([VAC]\d+):(\d+)$/i))) {
    const { track } = await getTrack(c.seq, m[1]);
    const clips = await clipsOf(track);
    const idx = Number(m[2]);
    if (!clips[idx]) throw new Error("no clip " + s + " (track has " + clips.length + ")");
    return { item: clips[idx], ref: m[1].toUpperCase() + ":" + idx, kind: m[1][0].toUpperCase() };
  }
  if ((m = s.match(/^([VAC]\d+)@(.+)$/i))) {
    const { track } = await getTrack(c.seq, m[1]);
    const at = parseFrames(m[2], c) * c.tpf;
    const clips = await clipsOf(track);
    for (let i = 0; i < clips.length; i++) {
      const st = Number((await clips[i].getStartTime()).ticks);
      const en = Number((await clips[i].getEndTime()).ticks);
      if (at >= st && at < en) return { item: clips[i], ref: m[1].toUpperCase() + ":" + i, kind: m[1][0].toUpperCase() };
    }
    throw new Error("no clip on " + m[1] + " at " + m[2]);
  }
  const want = s.toLowerCase();
  for (const t of await allTracks(c.seq)) {
    const clips = await clipsOf(t.track);
    for (let i = 0; i < clips.length; i++) {
      if ((await clips[i].getName()).toLowerCase() === want) return { item: clips[i], ref: t.ref + ":" + i, kind: t.kind };
    }
  }
  throw new Error("no clip named " + s);
}

// ---------- effects ----------

function round(v) {
  return Math.round(v * 1000) / 1000;
}

function serValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return round(v);
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v.length > 80 ? v.slice(0, 80) + "…" : v;
  if (typeof v.x === "number" && typeof v.y === "number") return [round(v.x), round(v.y)];
  if (typeof v.red === "number") return { r: round(v.red), g: round(v.green), b: round(v.blue), a: round(v.alpha) };
  const s = String(v);
  // PointF exposes no numeric x/y in 26.5 but stringifies as "x,y".
  const m = s.match(/^(-?[\d.e+-]+),(-?[\d.e+-]+)$/i);
  return m ? [round(Number(m[1])), round(Number(m[2]))] : s;
}

// Volume "Level" is stored on Premiere's internal scale where 0 dB = 10^(-15/20)
// (verified: a fresh clip reads 0.1778), so dB = 20*log10(v) + 15.
function gainToDb(g) {
  return g <= 0 ? -Infinity : round(20 * Math.log10(g) + 15);
}
function dbToGain(db) {
  return Math.pow(10, (db - 15) / 20);
}

async function components(item) {
  const chain = await item.getComponentChain();
  const out = [];
  const n = chain.getComponentCount();
  for (let i = 0; i < n; i++) {
    const comp = chain.getComponentAtIndex(i);
    out.push({ comp, name: await comp.getDisplayName(), match: await comp.getMatchName() });
  }
  return out;
}

function findParam(comp, name) {
  const want = name.toLowerCase();
  const n = comp.getParamCount();
  const names = [];
  for (let i = 0; i < n; i++) {
    const p = comp.getParam(i);
    const dn = p.displayName || "";
    names.push(dn);
    if (dn.toLowerCase() === want) return p;
  }
  throw new Error("param '" + name + "' not found; have: " + names.filter(Boolean).join(", "));
}

async function findComponent(item, name) {
  const want = name.toLowerCase();
  const comps = await components(item);
  const hit = comps.find((x) => x.name.toLowerCase() === want || x.match.toLowerCase() === want);
  if (!hit) throw new Error("component '" + name + "' not found; have: " + comps.map((x) => x.name).join(", "));
  return hit.comp;
}

// Keyframe times are stored in clip media time. Convert to/from sequence time:
// seq = clipStart + (media - inPoint)
async function clipOffsetTicks(item) {
  const start = Number((await item.getStartTime()).ticks);
  const inP = Number((await item.getInPoint()).ticks);
  return start - inP;
}

async function paramState(param, item, c, isLevel) {
  const conv = (v) => (isLevel && typeof v === "number" ? gainToDb(v) : serValue(v));
  if (param.isTimeVarying()) {
    const off = await clipOffsetTicks(item);
    const kfs = [];
    for (const t of param.getKeyframeListAsTickTimes()) {
      const kf = param.getKeyframePtr(t);
      kfs.push([ticksToTc(Number(t.ticks) + off, c), conv(kf.value.value)]);
    }
    return { keys: kfs };
  }
  const kf = await param.getStartValue();
  return conv(kf && kf.value ? kf.value.value : kf);
}

const BASIC = {
  motion: ["Position", "Scale", "Scale Width", "Uniform Scale", "Rotation", "Anchor Point"],
  opacity: ["Opacity", "Blend Mode"],
  volume: ["Level", "Bypass"],
};

async function effectsOf(item, c, mode) {
  const out = {};
  const others = [];
  for (const { comp, name } of await components(item)) {
    const key = name.toLowerCase();
    const keep = mode === "all" ? null : BASIC[key];
    if (mode !== "all" && !keep) { others.push(name); continue; }
    const params = {};
    const n = comp.getParamCount();
    for (let i = 0; i < n; i++) {
      const p = comp.getParam(i);
      const dn = p.displayName;
      if (!dn || (keep && !keep.includes(dn))) continue;
      try {
        const isLevel = key === "volume" && dn === "Level";
        params[isLevel ? "Level_dB" : dn] = await paramState(p, item, c, isLevel);
      } catch (e) {
        params[dn] = "?";
      }
    }
    out[name] = params;
  }
  if (others.length) out._other = others;
  return out;
}

// ---------- project items ----------

async function walkItems(folder, prefix, out) {
  for (const it of await folder.getItems()) {
    const path = prefix ? prefix + "/" + it.name : it.name;
    if (it.type === ppro.ProjectItem.TYPE_BIN) {
      out.push({ item: it, path, bin: true });
      await walkItems(ppro.FolderItem.cast(it), path, out);
    } else {
      out.push({ item: it, path, bin: false });
    }
  }
  return out;
}

async function allItems(project) {
  return walkItems(await project.getRootItem(), "", []);
}

async function describeItem(entry) {
  const d = { name: entry.item.name, path: entry.path, id: entry.item.getId() };
  if (entry.bin) { d.bin = true; return d; }
  try {
    const clip = ppro.ClipProjectItem.cast(entry.item);
    const media = await clip.getMediaFilePath();
    if (media) d.media = media;
    const interp = await clip.getFootageInterpretation();
    const fps = interp ? interp.getFrameRate() : 0;
    if (fps > 0) d.fps = round(fps);
  } catch (e) { /* not a clip */ }
  return d;
}

// project item ref: exact bin path ("Bin/name"), id, or name (first match).
async function resolveItem(project, ref) {
  const s = String(ref || "").trim();
  if (!s) throw new Error("project_item required");
  const items = (await allItems(project)).filter((x) => !x.bin);
  const lower = s.toLowerCase();
  const hit = items.find((x) => x.path === s) || items.find((x) => x.item.getId() === s)
    || items.find((x) => x.item.name.toLowerCase() === lower)
    || items.find((x) => x.path.toLowerCase() === lower);
  if (!hit) throw new Error("project item not found: " + s);
  return hit;
}

async function resolveBin(project, path) {
  if (!path) return null;
  const bins = (await allItems(project)).filter((x) => x.bin);
  const hit = bins.find((x) => x.path === path || x.item.name === path);
  if (!hit) throw new Error("bin not found: " + path);
  return hit.item;
}

// ---------- handlers ----------

async function hello() {
  const out = { plugin: "premiere-bridge", version: "1.0.0" };
  try { out.host = uxp.host.name + " " + uxp.host.version; } catch (e) { /* ignore */ }
  try {
    const p = await ppro.Project.getActiveProject();
    if (p) {
      out.project = p.name;
      const s = await p.getActiveSequence();
      if (s) out.sequence = s.name;
    }
  } catch (e) { /* no project */ }
  return out;
}

async function getTimeline(args) {
  const c = await ctx();
  const mode = args.effects || "basic"; // none | basic | all
  const size = await c.seq.getFrameSize();
  const out = {
    project: c.project.name,
    sequence: c.seq.name,
    fps: round(c.fps),
    size: size ? [size.width, size.height] : null,
    end: tc(await c.seq.getEndTime(), c),
    playhead: tc(await c.seq.getPlayerPosition(), c),
    tracks: [],
  };
  for (const t of await allTracks(c.seq)) {
    if (args.tracks && !args.tracks.map((x) => x.toUpperCase()).includes(t.ref)) continue;
    const tr = { id: t.ref, name: t.track.name };
    try { tr.muted = await t.track.isMuted(); } catch (e) { /* ignore */ }
    const clips = await clipsOf(t.track);
    tr.clips = [];
    for (let i = 0; i < clips.length; i++) {
      const it = clips[i];
      const cl = {
        ref: t.ref + ":" + i,
        name: await it.getName(),
        start: tc(await it.getStartTime(), c),
        end: tc(await it.getEndTime(), c),
        in: tc(await it.getInPoint(), c),
        out: tc(await it.getOutPoint(), c),
      };
      try { if (await it.isDisabled()) cl.disabled = true; } catch (e) { /* ignore */ }
      try {
        const pi = await it.getProjectItem();
        if (pi && pi.name !== cl.name) cl.item = pi.name;
      } catch (e) { /* ignore */ }
      if (mode !== "none" && t.kind !== "C") {
        try { cl.fx = await effectsOf(it, c, mode); } catch (e) { cl.fx = "error: " + e.message; }
      }
      tr.clips.push(cl);
    }
    if (args.skip_empty && !tr.clips.length) continue;
    out.tracks.push(tr);
  }
  return out;
}

async function listProjectItems(args) {
  const project = await getProject();
  const out = [];
  for (const e of await allItems(project)) {
    if (args.bin && !e.path.startsWith(args.bin)) continue;
    if (args.filter && !e.path.toLowerCase().includes(String(args.filter).toLowerCase())) continue;
    out.push(await describeItem(e));
  }
  return { project: project.name, items: out };
}

async function importFiles(args) {
  const project = await getProject();
  const paths = [].concat(args.paths || []);
  if (!paths.length) throw new Error("paths required");
  const before = new Set((await allItems(project)).map((x) => x.item.getId()));
  // importFiles rejects undefined for the bin ("Illegal Parameter type"); pass root.
  const bin = (await resolveBin(project, args.bin)) || ppro.ProjectItem.cast(await project.getRootItem());
  const ok = await project.importFiles(paths, true, bin, !!args.image_sequence);
  const added = [];
  for (const e of await allItems(project)) {
    if (before.has(e.item.getId())) continue;
    if (args.fps && !e.bin) await setItemFps(project, e.item, Number(args.fps));
    added.push(await describeItem(e));
  }
  return { ok: !!ok, added };
}

// Still sequences import at Premiere's indeterminate-media timebase (29.97 by
// default); set the interpretation to the real rate, e.g. 30.
async function setItemFps(project, item, fps) {
  const clip = ppro.ClipProjectItem.cast(item);
  const interp = await clip.getFootageInterpretation();
  if (!interp) return;
  interp.setFrameRate(fps);
  transact(project, "Bridge: interpret " + fps + " fps", () => clip.createSetFootageInterpretationAction(interp));
}

async function placeClip(args) {
  const c = await ctx();
  const entry = await resolveItem(c.project, args.project_item);
  const { kind, index } = parseTrack(args.track);
  if (kind === "C") throw new Error("use V or A tracks");
  const at = toTickTime(args.time === undefined ? 0 : args.time, c);
  let vIdx = kind === "V" ? index : 0;
  let aIdx = kind === "A" ? index : 0;
  if (args.audio_track) aIdx = parseTrack(args.audio_track).index;
  if (args.video_track) vIdx = parseTrack(args.video_track).index;
  const editor = ppro.SequenceEditor.getEditor(c.seq);
  const insert = args.mode === "insert";
  transact(c.project, "Bridge: place " + entry.item.name, () =>
    insert
      ? editor.createInsertProjectItemAction(entry.item, at, vIdx, aIdx, false)
      : editor.createOverwriteItemAction(entry.item, at, vIdx, aIdx));
  // Find what landed at that time on the target track.
  const target = kind + (index + 1);
  let placed = null;
  try {
    const { track } = await getTrack(c.seq, target);
    const clips = await clipsOf(track);
    for (let i = 0; i < clips.length; i++) {
      if (Math.abs(Number((await clips[i].getStartTime()).ticks) - Number(at.ticks)) < c.tpf / 2) {
        placed = { ref: target + ":" + i, name: await clips[i].getName(), start: tc(await clips[i].getStartTime(), c), end: tc(await clips[i].getEndTime(), c) };
        break;
      }
    }
  } catch (e) { /* track may not exist if insert created it */ }
  return { ok: true, placed };
}

async function replaceFootage(args) {
  const project = await getProject();
  const entry = await resolveItem(project, args.project_item);
  const clip = ppro.ClipProjectItem.cast(entry.item);
  const old = await clip.getMediaFilePath();
  if (!(await clip.canChangeMediaPath())) throw new Error("Premiere says this item's media path cannot be changed");
  const ok = await clip.changeMediaFilePath(args.new_path, args.override_checks !== false);
  if (args.fps) await setItemFps(project, entry.item, Number(args.fps));
  return Object.assign({ ok: !!ok, old }, await describeItem(entry));
}

const INTERP = {
  linear: () => C.InterpolationMode.LINEAR,
  bezier: () => C.InterpolationMode.BEZIER,
  hold: () => C.InterpolationMode.HOLD,
  ease: () => C.InterpolationMode.BEZIER,
};

function makeValue(param, v) {
  if (Array.isArray(v)) return param.createKeyframe(ppro.PointF(v[0], v[1]));
  return param.createKeyframe(v);
}

async function setKeyframes(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  const comp = await findComponent(clip.item, args.component || "Motion");
  const param = findParam(comp, args.param || "Scale");
  const isLevel = (args.component || "").toLowerCase() === "volume" && (args.param || "").toLowerCase() === "level";
  const keys = args.keyframes || [];
  if (!keys.length) throw new Error("keyframes required: [[time, value], ...]");
  const relClip = args.time_base === "clip";
  const off = relClip ? Number((await clip.item.getInPoint()).ticks) : await clipOffsetTicks(clip.item);
  const interpFn = INTERP[(args.interpolation || "linear").toLowerCase()];
  if (!interpFn) throw new Error("interpolation must be linear|bezier|hold");
  const mode = interpFn();
  const conv = (v) => (isLevel ? dbToGain(v) : v);
  const times = keys.map(([t]) => ppro.TickTime.createWithTicks(String(parseFrames(t, c) * c.tpf - off)));

  transact(c.project, "Bridge: keyframes " + param.displayName, () => {
    const actions = [];
    if (!param.isTimeVarying()) actions.push(param.createSetTimeVaryingAction(true));
    return actions;
  });
  if (args.replace !== false) {
    const existing = param.getKeyframeListAsTickTimes();
    if (existing.length) {
      transact(c.project, "Bridge: clear keyframes", () =>
        param.createRemoveKeyframeRangeAction(ppro.TickTime.TIME_MIN, ppro.TickTime.TIME_MAX, true));
    }
  }
  transact(c.project, "Bridge: keyframes " + param.displayName, () =>
    keys.map(([, v], i) => {
      const kf = makeValue(param, conv(v));
      kf.position = times[i];
      return param.createAddKeyframeAction(kf);
    }));
  transact(c.project, "Bridge: interpolation", () =>
    times.map((t) => param.createSetInterpolationAtKeyframeAction(t, mode, true)));
  return { ok: true, clip: clip.ref, param: param.displayName, now: await paramState(param, clip.item, c, isLevel) };
}

async function setParam(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  const comp = await findComponent(clip.item, args.component);
  const param = findParam(comp, args.param);
  const isLevel = args.component.toLowerCase() === "volume" && args.param.toLowerCase() === "level";
  const value = isLevel ? dbToGain(args.value) : args.value;
  const actions = [];
  if (param.isTimeVarying()) actions.push(param.createSetTimeVaryingAction(false));
  transact(c.project, "Bridge: set " + param.displayName, () => {
    actions.push(param.createSetValueAction(makeValue(param, value), true));
    return actions;
  });
  return { ok: true, clip: clip.ref, param: param.displayName, now: await paramState(param, clip.item, c, isLevel) };
}

async function setAudioLevel(args) {
  const r = await setParam({ clip: args.clip, component: "Volume", param: "Level", value: Number(args.db) });
  return { ok: true, clip: r.clip, level_db: r.now };
}

async function setTrackMute(args) {
  const c = await ctx();
  const { track } = await getTrack(c.seq, args.track);
  await track.setMute(!!args.muted);
  return { ok: true, track: String(args.track).toUpperCase(), muted: await track.isMuted() };
}

async function movePlayhead(args) {
  const c = await ctx();
  await c.seq.setPlayerPosition(toTickTime(args.time, c));
  return { ok: true, playhead: tc(await c.seq.getPlayerPosition(), c) };
}

async function exportSequence(args) {
  const c = await ctx();
  const mgr = ppro.EncoderManager.getManager();
  const type = args.queue === "ame" ? C.ExportType.QUEUE_TO_AME
    : args.queue === "app" ? C.ExportType.QUEUE_TO_APP : C.ExportType.IMMEDIATELY;
  const ok = await mgr.exportSequence(c.seq, type, args.output_path || undefined, args.preset_path || undefined, args.work_area ? false : true);
  return { ok: !!ok, sequence: c.seq.name, output: args.output_path || "(sequence default)", preset: args.preset_path || "(sequence export settings)" };
}

async function createSequence(args) {
  const project = await getProject();
  const seq = args.preset_path
    ? await project.createSequenceWithPresetPath(args.name, args.preset_path)
    : await project.createSequence(args.name);
  if (!seq) throw new Error("createSequence returned nothing");
  await project.setActiveSequence(seq);
  return { ok: true, sequence: seq.name };
}

async function listSequences() {
  const project = await getProject();
  const active = await project.getActiveSequence();
  const seqs = await project.getSequences();
  return { project: project.name, path: project.path, active: active ? active.name : null, sequences: seqs.map((s) => s.name) };
}

async function setActiveSequence(args) {
  const project = await getProject();
  const seq = (await project.getSequences()).find((s) => s.name === args.name);
  if (!seq) throw new Error("no sequence named " + args.name);
  await project.openSequence(seq);
  await project.setActiveSequence(seq);
  return { ok: true, active: seq.name };
}

// Escape hatch: run arbitrary async JS with ppro + helpers in scope.
async function runJs(args) {
  // eslint-disable-next-line no-new-func
  const fn = new Function("ppro", "uxp", "api", "return (async () => {\n" + args.code + "\n})();");
  const res = await fn(ppro, uxp, api);
  return res === undefined ? null : JSON.parse(JSON.stringify(res, (k, v) => (typeof v === "bigint" ? String(v) : v)));
}

const api = { ctx, getProject, getSequence, resolveClip, resolveItem, getTrack, clipsOf, allTracks, components, findComponent, findParam, transact, toTickTime, tc, parseFrames, effectsOf, allItems, describeItem };

const handlers = {
  ping: async () => Object.assign({ pong: true }, await hello()),
  get_timeline: getTimeline,
  list_project_items: listProjectItems,
  list_sequences: listSequences,
  set_active_sequence: setActiveSequence,
  create_sequence: createSequence,
  import_files: importFiles,
  place_clip: placeClip,
  replace_footage: replaceFootage,
  set_keyframes: setKeyframes,
  set_param: setParam,
  set_audio_level: setAudioLevel,
  set_track_mute: setTrackMute,
  move_playhead: movePlayhead,
  export_sequence: exportSequence,
  run_js: runJs,
};

module.exports = { handlers, hello };
