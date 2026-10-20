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
  let s = String(t).trim();
  // A leading "-" applies to the whole value ("-00:00:01:00" = minus one second).
  if (/^-/.test(s) && !/^-?\d+(\.\d+)?[fs]?$/i.test(s)) return -parseFrames(s.slice(1), c);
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
    if (t.kind === "V") {
      try {
        const trans = t.track.getTrackItems(C.TrackItemType.TRANSITION, false) || [];
        if (trans.length) {
          tr.transitions = [];
          for (const x of trans) tr.transitions.push({ name: await x.getName(), start: tc(await x.getStartTime(), c), end: tc(await x.getEndTime(), c) });
        }
      } catch (e) { /* host without transition items */ }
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
  return { ok: true, placed: await clipStartingAt(c, kind + (index + 1), at) };
}

// The clip that starts at `at` on a track, described compactly (or null).
async function clipStartingAt(c, trackRef, at) {
  try {
    const { track } = await getTrack(c.seq, trackRef);
    const clips = await clipsOf(track);
    for (let i = 0; i < clips.length; i++) {
      if (Math.abs(Number((await clips[i].getStartTime()).ticks) - Number(at.ticks)) < c.tpf / 2) {
        return describeClip(c, clips[i], trackRef + ":" + i);
      }
    }
  } catch (e) { /* track may not exist if insert created it */ }
  return null;
}

async function describeClip(c, it, ref) {
  const d = {
    ref,
    name: await it.getName(),
    start: tc(await it.getStartTime(), c),
    end: tc(await it.getEndTime(), c),
    in: tc(await it.getInPoint(), c),
    out: tc(await it.getOutPoint(), c),
  };
  try { if (await it.isDisabled()) d.disabled = true; } catch (e) { /* ignore */ }
  return d;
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
  transact(c.project, "Bridge: set " + param.displayName, () => [
    param.isTimeVarying() ? param.createSetTimeVaryingAction(false) : null,
    param.createSetValueAction(makeValue(param, value), true),
  ]);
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

// ---------- frames ----------

// Writes a still of the sequence (all visible tracks composited) to dir/filename.
async function exportFrame(args) {
  const c = await ctx();
  const t = args.time === undefined || args.time === null ? await c.seq.getPlayerPosition() : toTickTime(args.time, c);
  const size = await c.seq.getFrameSize();
  const w = Math.max(16, Math.round(args.width || 360));
  const h = Math.round((size.height * w) / size.width);
  const ok = await ppro.Exporter.exportSequenceFrame(c.seq, t, args.filename, args.dir, w, h);
  return { ok: !!ok, time: tc(t, c), width: w, height: h };
}

// ---------- MOGRT ----------

const CAPSULE = "AE.ADBE Capsule"; // the component that holds a MOGRT's parameters

// MOGRT Source Text arrives either as a MogrtText object or as a string
// "<binary header>{json}" where the text sits in mTextParam.mStyleSheet.mText
// (older AE) or textEditValue (AE 14.3+).
function parseTextJson(s) {
  const b = s.indexOf("{");
  if (b < 0) return null;
  try {
    const obj = JSON.parse(s.slice(b));
    const ss = obj.mTextParam && obj.mTextParam.mStyleSheet;
    const text = ss && ss.mText !== undefined ? ss.mText : obj.textEditValue;
    return text === undefined ? null : { head: s.slice(0, b), obj, text: String(text) };
  } catch (e) {
    return null;
  }
}

function readText(v) {
  if (v && typeof v.getText === "function") return String(v.getText());
  if (typeof v === "string") { const j = parseTextJson(v); if (j) return j.text; }
  return null;
}

async function mogrtTextFields(item) {
  const out = [];
  for (const { comp, match, name } of await components(item)) {
    if (match !== CAPSULE) continue;
    const n = comp.getParamCount();
    for (let i = 0; i < n; i++) {
      const p = comp.getParam(i);
      let v;
      try { const kf = await p.getStartValue(); v = kf && kf.value ? kf.value.value : kf; } catch (e) { continue; }
      const text = readText(v);
      if (text !== null) out.push({ param: p, component: name, name: p.displayName, value: v, text });
    }
  }
  return out;
}

async function insertMogrt(args) {
  const c = await ctx();
  const { kind, index } = parseTrack(args.track || "V2");
  if (kind !== "V") throw new Error("MOGRTs go on a video track");
  const at = toTickTime(args.time === undefined ? 0 : args.time, c);
  const ref = kind + (index + 1);
  // insertMogrtFromPath is an insert edit: later clips on this track get pushed
  // right. Refuse that unless asked, so a title never shifts someone's edit.
  if (!args.allow_ripple && index < (await c.seq.getVideoTrackCount())) {
    const { track } = await getTrack(c.seq, ref);
    for (const it of await clipsOf(track)) {
      if (Number((await it.getEndTime()).ticks) > Number(at.ticks)) {
        throw new Error(ref + " has a clip at or after " + tc(at, c) + " (\"" + (await it.getName()) + "\"); inserting would push it later. Use an empty track or pass allow_ripple=true.");
      }
    }
  }
  const editor = ppro.SequenceEditor.getEditor(c.seq);
  let items = [];
  let err = null;
  c.project.lockedAccess(() => {
    try { items = editor.insertMogrtFromPath(args.path, at, index, 0) || []; } catch (e) { err = e; }
  });
  if (err) throw err;
  if (!items.length) throw new Error("Premiere inserted nothing from " + args.path);
  if (args.duration !== undefined) {
    // The template finishes loading asynchronously and resets its length to the
    // template default, so set the end, wait, and re-apply until it sticks.
    const want = Number(at.ticks) + parseFrames(args.duration, c) * c.tpf;
    for (let attempt = 0; attempt < 5; attempt++) {
      const clip = await resolveClip(c, ref + "@" + tc(at, c));
      if (Number((await clip.item.getEndTime()).ticks) !== want) {
        transact(c.project, "Bridge: MOGRT duration", () => clip.item.createSetEndAction(ppro.TickTime.createWithTicks(String(want))));
      }
      await new Promise((r) => setTimeout(r, 600));
      const again = await resolveClip(c, ref + "@" + tc(at, c));
      if (Number((await again.item.getEndTime()).ticks) === want) break;
    }
  }
  const placed = await clipStartingAt(c, ref, at);
  if (placed && args.text !== undefined) {
    await setMogrtText({ clip: placed.ref, text: args.text, field: args.field });
  }
  if (placed && mogrtTextSupported()) placed.text = (await mogrtTextFields((await resolveClip(c, placed.ref)).item)).map((f) => f.text);
  return { ok: true, placed };
}

// Premiere 26.x exposes no MOGRT parameters to UXP (no ppro.MogrtText, no
// "AE.ADBE Capsule" component in the chain); Adobe's samples use APIs from 27.
function mogrtTextSupported() {
  return typeof ppro.MogrtText !== "undefined";
}

function requireMogrtText() {
  if (!mogrtTextSupported()) {
    let v = "this version";
    try { v = uxp.host.version; } catch (e) { /* ignore */ }
    throw new Error("MOGRT text editing needs Premiere Pro 27+ (UXP MogrtText API); Premiere " + v + " does not expose template text. Edit it in the Essential Graphics panel.");
  }
}

async function getMogrtText(args) {
  requireMogrtText();
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  const fields = await mogrtTextFields(clip.item);
  return { clip: clip.ref, fields: fields.map((f, i) => ({ field: i, param: f.name, text: f.text })) };
}

async function setMogrtText(args) {
  requireMogrtText();
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  const fields = await mogrtTextFields(clip.item);
  if (!fields.length) throw new Error("no editable MOGRT text on " + clip.ref);
  const idx = Number(args.field || 0);
  const f = fields[idx];
  if (!f) throw new Error("field " + idx + " not found; " + fields.length + " text field(s)");
  const text = String(args.text);
  let next;
  if (f.value && typeof f.value.setText === "function") {
    f.value.setText(text);
    next = f.value;
  } else if (typeof f.value === "string") {
    const j = parseTextJson(f.value);
    if (j.obj.mTextParam && j.obj.mTextParam.mStyleSheet) j.obj.mTextParam.mStyleSheet.mText = text;
    if (j.obj.textEditValue !== undefined) { j.obj.textEditValue = text; j.obj.fontTextRunLength = [text.length]; }
    next = j.head + JSON.stringify(j.obj);
  } else {
    throw new Error("this host exposes MOGRT text read-only (" + Object.prototype.toString.call(f.value) + ")");
  }
  transact(c.project, "Bridge: MOGRT text", () => [
    f.param.isTimeVarying() ? f.param.createSetTimeVaryingAction(false) : null,
    f.param.createSetValueAction(f.param.createKeyframe(next), true),
  ]);
  const after = (await mogrtTextFields(clip.item))[idx];
  if (!after || after.text !== text) throw new Error("Premiere accepted the change but the text reads back as " + JSON.stringify(after && after.text));
  return { ok: true, clip: clip.ref, field: idx, text: after.text };
}

// ---------- effects ----------

// Built-in components every clip has; removing them is not allowed.
const INTRINSIC = ["motion", "opacity", "time remapping", "volume", "channel volume", "panner"];

function norm(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Exact display/match name first, then a unique substring match.
function pickName(entries, want, what) {
  const w = norm(want);
  const exact = entries.find((e) => norm(e.name) === w || norm(e.match || "") === w);
  if (exact) return exact;
  const partial = entries.filter((e) => norm(e.name).includes(w) || norm(e.match || "").includes(w));
  if (partial.length === 1) return partial[0];
  if (!partial.length) throw new Error(what + " '" + want + "' not found");
  throw new Error(what + " '" + want + "' is ambiguous: " + partial.slice(0, 12).map((e) => e.name).join(", "));
}

async function videoEffects() {
  const names = await ppro.VideoFilterFactory.getDisplayNames();
  const matches = await ppro.VideoFilterFactory.getMatchNames();
  return names.map((name, i) => ({ name, match: matches[i] }));
}

async function listEffects(args) {
  const audio = args.type === "audio";
  let all = audio ? (await ppro.AudioFilterFactory.getDisplayNames()).map((name) => ({ name })) : await videoEffects();
  if (args.filter) all = all.filter((e) => norm(e.name + " " + (e.match || "")).includes(norm(args.filter)));
  return { type: audio ? "audio" : "video", count: all.length, effects: all.slice(0, args.limit || 100) };
}

async function clipEffectNames(item) {
  return (await components(item)).map((x) => x.name);
}

async function addEffect(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  let comp;
  let picked;
  if (clip.kind === "A") {
    picked = pickName((await ppro.AudioFilterFactory.getDisplayNames()).map((name) => ({ name })), args.name, "audio effect");
    comp = await ppro.AudioFilterFactory.createComponentByDisplayName(picked.name, clip.item);
  } else {
    picked = pickName(await videoEffects(), args.name, "video effect");
    comp = await ppro.VideoFilterFactory.createComponent(picked.match);
  }
  const chain = await clip.item.getComponentChain();
  transact(c.project, "Bridge: add " + picked.name, () => chain.createAppendComponentAction(comp));
  return { ok: true, clip: clip.ref, added: picked.name, effects: await clipEffectNames(clip.item) };
}

async function removeEffect(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  const want = norm(args.name);
  if (INTRINSIC.map(norm).includes(want)) throw new Error("'" + args.name + "' is a built-in component and cannot be removed");
  const comps = (await components(clip.item)).filter((x) => norm(x.name) === want || norm(x.match) === want);
  if (!comps.length) throw new Error("effect '" + args.name + "' not on " + clip.ref + "; has: " + (await clipEffectNames(clip.item)).join(", "));
  const target = args.all ? comps : [comps[comps.length - 1]]; // default: the most recently added
  const chain = await clip.item.getComponentChain();
  transact(c.project, "Bridge: remove " + args.name, () => target.map((x) => chain.createRemoveComponentAction(x.comp)));
  return { ok: true, clip: clip.ref, removed: target.length, effects: await clipEffectNames(clip.item) };
}

// ---------- transitions ----------

async function transitionEntries() {
  // Only match names are exposed; derive a readable name from each.
  return (await ppro.TransitionFactory.getVideoTransitionMatchNames()).map((match) => ({
    match,
    name: match.replace(/^(AE\.ADBE|PR\.ADBE|ADBE|AE\.AE_|AE\.)\s*/i, "").replace(/_/g, " ").replace(/\s+New$/i, ""),
  }));
}

async function listTransitions(args) {
  let all = await transitionEntries();
  if (args.filter) all = all.filter((e) => norm(e.match).includes(norm(args.filter)));
  return { count: all.length, transitions: all };
}

async function addTransition(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  if (clip.kind !== "V") throw new Error("the UXP API only adds video transitions");
  const picked = pickName(await transitionEntries(), args.name || "Cross Dissolve", "transition");
  const where = args.where || "end";
  const sides = where === "both" ? [true, false] : [where === "start"];
  const dur = parseFrames(args.duration === undefined ? "00:00:00:15" : args.duration, c) * c.tpf;
  // createVideoTransition returns a Promise in 26.5 (the typings say otherwise);
  // passing the Promise straight into the action silently adds nothing.
  const made = [];
  for (const atStart of sides) {
    const opts = ppro.AddTransitionOptions();
    opts.setApplyToStart(atStart);
    opts.setDuration(ppro.TickTime.createWithTicks(String(dur)));
    if (args.single_sided !== undefined) opts.setForceSingleSided(!!args.single_sided);
    made.push({ tr: await ppro.TransitionFactory.createVideoTransition(picked.match), opts });
  }
  transact(c.project, "Bridge: " + picked.name, () => made.map((m) => clip.item.createAddVideoTransitionAction(m.tr, m.opts)));
  // 26.5 does not list transitions via getTrackItems(TRANSITION), so there is
  // nothing to read back; export_frame inside the transition shows it.
  return { ok: true, clip: clip.ref, transition: picked.name, where, duration: framesToTc(dur / c.tpf, c.fps), verify: "export_frame inside the transition" };
}

async function removeTransition(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  const where = args.where || "both";
  const pos = where === "both" ? [C.TransitionPosition.START, C.TransitionPosition.END]
    : [where === "start" ? C.TransitionPosition.START : C.TransitionPosition.END];
  transact(c.project, "Bridge: remove transition", () => pos.map((p) => clip.item.createRemoveVideoTransitionAction(p)));
  return { ok: true, clip: clip.ref, where, verify: "export_frame where the transition was" };
}

// ---------- move / trim / remove ----------

function ticksOf(c, t) {
  return parseFrames(t, c) * c.tpf;
}

async function moveClip(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  const start = Number((await clip.item.getStartTime()).ticks);
  let offset;
  if (args.to !== undefined) offset = ticksOf(c, args.to) - start;
  else if (args.by !== undefined) offset = ticksOf(c, args.by);
  else throw new Error("give `to` (timecode) or `by` (offset)");
  if (start + offset < 0) throw new Error("that would move the clip before 00:00:00:00");
  transact(c.project, "Bridge: move clip", () => clip.item.createMoveAction(ppro.TickTime.createWithTicks(String(offset))));
  const at = ppro.TickTime.createWithTicks(String(start + offset));
  return { ok: true, clip: await clipStartingAt(c, clip.ref.split(":")[0], at) };
}

// Edge trims, like dragging a clip edge: content stays where it is in time.
// Verified on 26.5: SetStart and SetInPoint both move the head edge (start and
// in-point shift together); SetEnd and SetOutPoint both move the tail edge.
// So start/end take sequence times, in/out take source times, one action each.
async function trimClip(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  const it = clip.item;
  const start = Number((await it.getStartTime()).ticks);
  const end = Number((await it.getEndTime()).ticks);
  const inP = Number((await it.getInPoint()).ticks);
  const outP = Number((await it.getOutPoint()).ticks);
  if (args.start !== undefined && args.in !== undefined) throw new Error("give start or in, not both");
  if (args.end !== undefined && args.out !== undefined) throw new Error("give end or out, not both");
  // Work out the new edges in sequence time so both can be validated.
  const newStart = args.start !== undefined ? ticksOf(c, args.start) : args.in !== undefined ? start + (ticksOf(c, args.in) - inP) : start;
  const newEnd = args.end !== undefined ? ticksOf(c, args.end) : args.out !== undefined ? end + (ticksOf(c, args.out) - outP) : end;
  if (newStart === start && newEnd === end) throw new Error("give start, end, in or out (different from now)");
  if (newStart < 0) throw new Error("start cannot be before 00:00:00:00");
  if (newEnd <= newStart) throw new Error("the clip would have no length");
  const T = (n) => ppro.TickTime.createWithTicks(String(n));
  // Actions must be created under lockedAccess, i.e. inside the callback.
  transact(c.project, "Bridge: trim clip", () => [
    newStart !== start ? it.createSetStartAction(T(newStart)) : null,
    newEnd !== end ? it.createSetEndAction(T(newEnd)) : null,
  ]);
  return { ok: true, clip: await describeClip(c, it, clip.ref) };
}

async function removeClips(args) {
  const c = await ctx();
  const refs = [].concat(args.clips || args.clip || []);
  if (!refs.length) throw new Error("clips required");
  const resolved = [];
  for (const r of refs) resolved.push(await resolveClip(c, r));
  const editor = ppro.SequenceEditor.getEditor(c.seq);
  // The selection object is only valid inside its callback, so build the
  // action and run the transaction there.
  let done = false;
  let err = null;
  ppro.TrackItemSelection.createEmptySelection((sel) => {
    try {
      for (const r of resolved) sel.addItem(r.item, true);
      transact(c.project, "Bridge: remove clips", () => editor.createRemoveItemsAction(sel, !!args.ripple, C.MediaType.VIDEO));
      done = true;
    } catch (e) {
      err = e;
    }
  });
  if (err) throw err;
  if (!done) throw new Error("could not create a selection");
  return { ok: true, removed: resolved.map((r) => r.ref), ripple: !!args.ripple, end: tc(await c.seq.getEndTime(), c) };
}

async function setClipEnabled(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  transact(c.project, "Bridge: " + (args.enabled ? "enable" : "disable") + " clip", () => clip.item.createSetDisabledAction(!args.enabled));
  return { ok: true, clip: clip.ref, enabled: !(await clip.item.isDisabled()) };
}

// ---------- split ----------

const N = async (p) => Number((await p).ticks);
const T = (n) => ppro.TickTime.createWithTicks(String(n));

// Audio clips that look like the linked partner of a video clip (same project
// item, same timeline range). 26.5 exposes no link query.
async function linkedPartners(c, clip) {
  const out = [];
  let pid;
  try { pid = (await clip.item.getProjectItem()).getId(); } catch (e) { return out; }
  const start = await N(clip.item.getStartTime());
  const end = await N(clip.item.getEndTime());
  for (const t of await allTracks(c.seq)) {
    if (t.kind === "C" || t.ref === clip.ref.split(":")[0]) continue;
    const clips = await clipsOf(t.track);
    for (let i = 0; i < clips.length; i++) {
      let id;
      try { id = (await clips[i].getProjectItem()).getId(); } catch (e) { continue; }
      if (id === pid && (await N(clips[i].getStartTime())) === start && (await N(clips[i].getEndTime())) === end) {
        out.push({ item: clips[i], ref: t.ref + ":" + i, kind: t.kind });
      }
    }
  }
  return out;
}

// No razor before Premiere 27.1, so: clone the clip to empty space past the
// end of its track (keeps effects and keyframes), then in one transaction
// trim the original's tail to the cut, trim the copy's head to the cut and
// slide the copy back into the gap.
async function splitOne(c, clip, at) {
  const it = clip.item;
  const start = await N(it.getStartTime());
  const end = await N(it.getEndTime());
  if (at <= start || at >= end) throw new Error(clip.ref + ": cut point must be inside the clip (" + ticksToTc(start, c) + "–" + ticksToTc(end, c) + ")");
  const trackRef = clip.ref.split(":")[0];
  const { track } = await getTrack(c.seq, trackRef);
  let last = 0;
  for (const x of await clipsOf(track)) last = Math.max(last, await N(x.getEndTime()));
  const D = last - start + c.tpf * Math.round(c.fps); // copy lands 1 s clear of the track's last clip
  const editor = ppro.SequenceEditor.getEditor(c.seq);
  // align to video frames even for audio, so the copy lands on frame-exact times
  transact(c.project, "Bridge: split (copy)", () => editor.createCloneTrackItemAction(it, T(D), 0, 0, true, false));
  // audio items can still sit a hair off a frame boundary: match within half a frame
  const near = (a, b) => Math.abs(a - b) < c.tpf / 2;
  let copy = null;
  for (const x of await clipsOf(track)) if (near(await N(x.getStartTime()), start + D)) copy = x;
  if (!copy) throw new Error(clip.ref + ": the copy did not appear; nothing was cut");
  const copyStart = await N(copy.getStartTime());
  try {
    transact(c.project, "Bridge: split", () => [
      it.createSetEndAction(T(at)),
      copy.createSetStartAction(T(at + (copyStart - start))),
      copy.createMoveAction(T(-(copyStart - start))),
    ]);
  } catch (e) {
    // don't leave the parked copy behind in a real edit
    try { await liftItems(c, [copy]); } catch (e2) { /* best effort */ }
    throw e;
  }
  const clips = await clipsOf(track);
  const halves = [];
  for (let i = 0; i < clips.length; i++) {
    const s = await N(clips[i].getStartTime());
    if (near(s, start) || near(s, at)) halves.push(await describeClip(c, clips[i], trackRef + ":" + i));
  }
  if (halves.length !== 2 || halves[0].end !== ticksToTc(at, c)) throw new Error(clip.ref + ": split read-back is wrong: " + JSON.stringify(halves));
  return halves;
}

async function splitClip(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  const at = ticksOf(c, args.at);
  const partners = args.linked === false || clip.kind !== "V" ? [] : await linkedPartners(c, clip);
  const results = [await splitOne(c, clip, at)];
  // Partner refs shift once clips are added, so resolve them again by time.
  for (const p of partners) results.push(await splitOne(c, await resolveClip(c, p.ref.split(":")[0] + "@" + ticksToTc(at - c.tpf, c)), at));
  return { ok: true, at: ticksToTc(at, c), pieces: results };
}

// ---------- speed ramp ----------
// Premiere 26.5's UXP API exposes clip speed read-only and no Time Remapping
// component, so the server renders the ramped section (ramp_render.py) and
// these two calls handle the timeline: ramp_prepare reads what to render,
// ramp_apply swaps the section for the render and closes the gap.

const MOTION_COPY = ["Position", "Scale", "Scale Width", "Rotation", "Anchor Point",
  "Crop Left", "Crop Top", "Crop Right", "Crop Bottom"];

async function rampPrepare(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  if (clip.kind !== "V") throw new Error("speed ramps work on video clips");
  const it = clip.item;
  const speed = await it.getSpeed();
  if (Math.abs(speed - 1) > 1e-6) throw new Error(clip.ref + " already plays at " + Math.round(speed * 100) + "%; set it back to 100% first");
  if (await it.isSpeedReversed()) throw new Error(clip.ref + " is reversed; un-reverse it first");
  const cs = await N(it.getStartTime());
  const ce = await N(it.getEndTime());
  const s = args.start !== undefined ? ticksOf(c, args.start) : cs;
  const e = args.end !== undefined ? ticksOf(c, args.end) : ce;
  if (s < cs || e > ce || e - s < 10 * c.tpf) {
    throw new Error("ramp range must be inside " + clip.ref + " (" + ticksToTc(cs, c) + "–" + ticksToTc(ce, c) + ") and at least 10 frames long");
  }
  const pi = await it.getProjectItem();
  const media = await ppro.ClipProjectItem.cast(pi).getMediaFilePath();
  if (!media) throw new Error(clip.ref + " has no media file (graphic or nested sequence?)");
  const inP = await N(it.getInPoint());
  return {
    clip: clip.ref, name: await it.getName(), media, project: c.project.name,
    src_in: (inP + (s - cs)) / TICKS_PER_SECOND, src_out: (inP + (e - cs)) / TICKS_PER_SECOND,
    start: ticksToTc(s, c), end: ticksToTc(e, c), start_ticks: s, end_ticks: e,
    tpf: c.tpf, fps: round(c.fps),
  };
}

async function motionSnapshot(c, item) {
  const comp = await findComponent(item, "Motion");
  const out = {};
  const keyed = [];
  const n = comp.getParamCount();
  for (let i = 0; i < n; i++) {
    const p = comp.getParam(i);
    if (!MOTION_COPY.includes(p.displayName)) continue;
    try {
      let v;
      if (p.isTimeVarying()) {
        keyed.push(p.displayName);
        v = await p.getValueAtTime(await item.getInPoint());  // value where the section starts
      } else {
        const kf = await p.getStartValue();
        v = kf && kf.value ? kf.value.value : kf;
      }
      const sv = serValue(v);
      if (sv !== null && sv !== "?") out[p.displayName] = sv;
    } catch (e) { /* skip unreadable params */ }
  }
  return { values: out, keyed };
}

async function liftItems(c, items) {
  const editor = ppro.SequenceEditor.getEditor(c.seq);
  let done = false;
  let err = null;
  ppro.TrackItemSelection.createEmptySelection((sel) => {
    try {
      for (const it of items) sel.addItem(it, true);
      transact(c.project, "Bridge: speed ramp (lift)", () => editor.createRemoveItemsAction(sel, false, C.MediaType.VIDEO));
      done = true;
    } catch (e) { err = e; }
  });
  if (err) throw err;
  if (!done) throw new Error("could not create a selection");
}

async function rampApply(args) {
  const c = await ctx();
  const S = Number(args.start_ticks);
  const E = Number(args.end_ticks);
  let clip = await resolveClip(c, args.clip);
  const trackRef = clip.ref.split(":")[0];
  const vIdx = parseTrack(trackRef).index;

  // 1. isolate the section: cut at the range edges (linked audio too)
  if (S > (await N(clip.item.getStartTime()))) await splitClip({ clip: clip.ref, at: ticksToTc(S, c), linked: true });
  let sect = await resolveClip(c, trackRef + "@" + ticksToTc(S, c));
  if (E < (await N(sect.item.getEndTime()))) await splitClip({ clip: sect.ref, at: ticksToTc(E, c), linked: true });
  sect = await resolveClip(c, trackRef + "@" + ticksToTc(S, c));

  const motion = await motionSnapshot(c, sect.item);
  const otherFx = (await components(sect.item)).map((x) => x.name).filter((n) => !["Motion", "Opacity"].includes(n));
  const partners = await linkedPartners(c, sect);

  // 2. lift the section and its audio (no ripple yet)
  await liftItems(c, [sect.item].concat(partners.map((p) => p.item)));

  // 3. import the render and drop it in where the section was
  const root = ppro.ProjectItem.cast(await c.project.getRootItem());
  if (!(await c.project.importFiles([args.file], true, root, false))) throw new Error("Premiere refused to import " + args.file);
  const want = String(args.file).replace(/\//g, "\\").toLowerCase();
  let item = null;
  for (const e of await allItems(c.project)) {
    if (e.bin) continue;
    try {
      const m = await ppro.ClipProjectItem.cast(e.item).getMediaFilePath();
      if (m && m.replace(/\//g, "\\").toLowerCase() === want) item = e.item;
    } catch (err) { /* not a clip */ }
  }
  if (!item) throw new Error("imported the ramp but could not find it in the project");
  const editor = ppro.SequenceEditor.getEditor(c.seq);
  transact(c.project, "Bridge: speed ramp (place)", () => editor.createOverwriteItemAction(item, T(S), vIdx, 0));
  const ramp = await resolveClip(c, trackRef + "@" + ticksToTc(S, c));

  // 4. same framing as the original
  if (Object.keys(motion.values).length) {
    await setMotion({ clip: ramp.ref, values: motion.values });
  }

  // 5. close the gap on this clip's own tracks (video + its linked audio)
  const rampEnd = await N(ramp.item.getEndTime());
  const delta = E - rampEnd;
  const moved = [];
  if (args.ripple !== false && delta > 0) {
    const tracks = [trackRef].concat(partners.map((p) => p.ref.split(":")[0]));
    const toMove = [];
    for (const ref of [...new Set(tracks)]) {
      const { track } = await getTrack(c.seq, ref);
      for (const it of await clipsOf(track)) {
        if ((await N(it.getStartTime())) >= E) toMove.push({ it, ref });
      }
    }
    if (toMove.length) {
      transact(c.project, "Bridge: speed ramp (ripple)", () => toMove.map((m) => m.it.createMoveAction(T(-delta))));
      for (const m of toMove) moved.push(m.ref);
    }
  }
  const notes = [];
  if (partners.length) notes.push("the ramped section's audio was removed (" + partners.map((p) => p.ref.split(":")[0]).join(", ") + ")");
  if (motion.keyed.length) notes.push("Motion keyframes were not copied, only their values at the ramp start: " + motion.keyed.join(", "));
  if (otherFx.length) notes.push("effects not copied onto the ramp: " + otherFx.join(", "));
  if (delta > 0 && args.ripple !== false) notes.push("only " + [...new Set(moved)].join(", ") + " moved; other tracks (music, overlays, captions) did not");
  return {
    ok: true, ramp: await describeClip(c, ramp.item, ramp.ref),
    original: ticksToTc(E - S, c), now: ticksToTc(rampEnd - S, c),
    saved: delta > 0 ? ticksToTc(delta, c) : "00:00:00:00",
    rippled: args.ripple !== false && delta > 0, moved_clips: moved.length, notes,
  };
}

// ---------- markers ----------

const MARKER_TYPES = { comment: "MARKER_TYPE_COMMENT", chapter: "MARKER_TYPE_CHAPTER", weblink: "MARKER_TYPE_WEBLINK" };

function describeMarker(m, c) {
  const d = { name: m.getName(), time: tc(m.getStart(), c), type: m.getType(), color: m.getColorIndex() };
  const dur = Number(m.getDuration().ticks);
  if (dur > 0) d.duration = ticksToTc(dur, c);
  const note = m.getComments();
  if (note) d.comment = note;
  return d;
}

async function listMarkers() {
  const c = await ctx();
  const markers = (await ppro.Markers.getMarkers(c.seq)).getMarkers() || [];
  const out = markers.map((m) => describeMarker(m, c));
  out.sort((a, b) => parseFrames(a.time, c) - parseFrames(b.time, c));
  return { sequence: c.seq.name, markers: out };
}

async function addMarker(args) {
  const c = await ctx();
  const owner = await ppro.Markers.getMarkers(c.seq);
  const at = toTickTime(args.time, c);
  const dur = args.duration === undefined ? ppro.TickTime.TIME_ZERO : toTickTime(args.duration, c);
  const type = ppro.Marker[MARKER_TYPES[args.type || "comment"]];
  const name = args.name || "Marker";
  transact(c.project, "Bridge: add marker", () => owner.createAddMarkerAction(name, type, at, dur, args.comment || ""));
  const fresh = await ppro.Markers.getMarkers(c.seq);
  const added = (fresh.getMarkers() || []).find((m) => Number(m.getStart().ticks) === Number(at.ticks) && m.getName() === name);
  if (!added) throw new Error("marker did not appear");
  if (args.color !== undefined) transact(c.project, "Bridge: marker colour", () => added.createSetColorByIndexAction(Number(args.color)));
  return { ok: true, marker: describeMarker(added, c) };
}

async function removeMarkers(args) {
  const c = await ctx();
  const owner = await ppro.Markers.getMarkers(c.seq);
  const all = owner.getMarkers() || [];
  const at = args.time !== undefined ? parseFrames(args.time, c) * c.tpf : null;
  const hit = all.filter((m) => args.all || (at !== null && Number(m.getStart().ticks) === at) || (args.name && m.getName() === args.name));
  if (!hit.length) throw new Error("no matching markers (give time, name or all=true)");
  transact(c.project, "Bridge: remove markers", () => hit.map((m) => owner.createRemoveMarkerAction(m)));
  return { ok: true, removed: hit.length };
}

// ---------- report / motion / settings ----------

// Raw data for the server-side pre-export check: frames, not timecode.
async function sequenceReport() {
  const c = await ctx();
  const f = (t) => Math.round(Number(t.ticks) / c.tpf);
  const out = { sequence: c.seq.name, fps: round(c.fps), end: f(await c.seq.getEndTime()), tracks: [] };
  for (const t of await allTracks(c.seq)) {
    const tr = { id: t.ref, clips: [] };
    try { tr.muted = await t.track.isMuted(); } catch (e) { /* ignore */ }
    const clips = await clipsOf(t.track);
    for (let i = 0; i < clips.length; i++) {
      const it = clips[i];
      const cl = { ref: t.ref + ":" + i, name: await it.getName(), start: f(await it.getStartTime()), end: f(await it.getEndTime()) };
      try { if (await it.isDisabled()) cl.disabled = true; } catch (e) { /* ignore */ }
      try { const m = await ppro.ClipProjectItem.cast(await it.getProjectItem()).getMediaFilePath(); if (m) cl.media = m; } catch (e) { /* graphics, captions */ }
      tr.clips.push(cl);
    }
    out.tracks.push(tr);
  }
  return out;
}

async function clipInfo(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  const size = await c.seq.getFrameSize();
  let media = null;
  try { media = await ppro.ClipProjectItem.cast(await clip.item.getProjectItem()).getMediaFilePath(); } catch (e) { /* none */ }
  return { clip: clip.ref, kind: clip.kind, media, sequence_size: [size.width, size.height] };
}

// Set several Motion params in one undo step: {Scale: 89, Position: [x,y], "Crop Left": 5, ...}
async function setMotion(args) {
  const c = await ctx();
  const clip = await resolveClip(c, args.clip);
  const comp = await findComponent(clip.item, "Motion");
  const params = Object.entries(args.values || {}).map(([name, value]) => ({ p: findParam(comp, name), value }));
  transact(c.project, "Bridge: motion", () => params.flatMap(({ p, value }) => [
    p.isTimeVarying() ? p.createSetTimeVaryingAction(false) : null,
    p.createSetValueAction(makeValue(p, value), true),
  ]));
  const now = {};
  for (const { p } of params) now[p.displayName] = await paramState(p, clip.item, c, false);
  return { ok: true, clip: clip.ref, motion: now };
}

async function getSequenceSettings() {
  const c = await ctx();
  const s = await c.seq.getSettings();
  const rect = await s.getVideoFrameRect();
  const out = {
    sequence: c.seq.name,
    size: [rect.width, rect.height],
    fps: round(s.getVideoFrameRate().value),
    pixel_aspect: await s.getVideoPixelAspectRatio(),
    field_type: await s.getVideoFieldType(),
    editing_mode: await s.getEditingMode(),
    composite_in_linear_color: await s.getCompositeInLinearColor(),
    max_bit_depth: await s.getMaximumBitDepth(),
    max_render_quality: await s.getMaxRenderQuality(),
    audio_sample_rate: round((await s.getAudioSampleRate()).value),
    duration: tc(await c.seq.getEndTime(), c),
  };
  try { out.graphics_white_nits = await (await c.project.getColorSettings()).getGraphicsWhiteLuminance(); } catch (e) { /* older hosts */ }
  out.color_space = "not exposed by the 26.5 UXP API";
  return out;
}

async function setSequenceSettings(args) {
  const c = await ctx();
  const s = await c.seq.getSettings();
  const changed = [];
  if (args.width !== undefined || args.height !== undefined) {
    const cur = await s.getVideoFrameRect();
    const r = ppro.RectF();
    r.width = Number(args.width !== undefined ? args.width : cur.width);
    r.height = Number(args.height !== undefined ? args.height : cur.height);
    if (!(await s.setVideoFrameRect(r))) throw new Error("Premiere rejected frame size " + r.width + "x" + r.height);
    changed.push("size");
  }
  if (args.fps !== undefined) {
    if (!s.setVideoFrameRate(ppro.FrameRate.createWithValue(Number(args.fps)))) throw new Error("Premiere rejected frame rate " + args.fps);
    changed.push("fps");
  }
  if (args.composite_in_linear_color !== undefined) { await s.setCompositeInLinearColor(!!args.composite_in_linear_color); changed.push("composite_in_linear_color"); }
  if (args.max_bit_depth !== undefined) { await s.setMaximumBitDepth(!!args.max_bit_depth); changed.push("max_bit_depth"); }
  if (args.max_render_quality !== undefined) { await s.setMaxRenderQuality(!!args.max_render_quality); changed.push("max_render_quality"); }
  if (!changed.length) throw new Error("nothing to change (width, height, fps, composite_in_linear_color, max_bit_depth, max_render_quality)");
  transact(c.project, "Bridge: sequence settings", () => c.seq.createSetSettingsAction(s));
  return Object.assign({ ok: true, changed }, await getSequenceSettings());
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
  export_frame: exportFrame,
  insert_mogrt: insertMogrt,
  get_mogrt_text: getMogrtText,
  set_mogrt_text: setMogrtText,
  list_effects: listEffects,
  add_effect: addEffect,
  remove_effect: removeEffect,
  list_transitions: listTransitions,
  add_transition: addTransition,
  remove_transition: removeTransition,
  move_clip: moveClip,
  trim_clip: trimClip,
  remove_clips: removeClips,
  set_clip_enabled: setClipEnabled,
  split_clip: splitClip,
  ramp_prepare: rampPrepare,
  ramp_apply: rampApply,
  list_markers: listMarkers,
  add_marker: addMarker,
  remove_markers: removeMarkers,
  sequence_report: sequenceReport,
  clip_info: clipInfo,
  set_motion: setMotion,
  get_sequence_settings: getSequenceSettings,
  set_sequence_settings: setSequenceSettings,
  run_js: runJs,
};
api.handlers = handlers;

module.exports = { handlers, hello };
