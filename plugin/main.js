// Premiere Bridge panel: connects out to the MCP server over WebSocket and runs
// commands against the active project/sequence. Protocol:
//   server -> plugin  {id, cmd, args}
//   plugin -> server  {id, ok: true, result} | {id, ok: false, error}
//   plugin -> server  {type: "hello", ...} once per connection
const commands = require("./commands.js");

const RETRY_MS = 2000;
let ws = null;
let retryTimer = null;

const $ = (id) => document.getElementById(id);

function log(msg) {
  const el = $("log");
  const line = new Date().toTimeString().slice(0, 8) + " " + msg;
  el.textContent = (line + "\n" + el.textContent).slice(0, 4000);
}

function setStatus(text, ok) {
  const el = $("status");
  el.textContent = text;
  el.className = ok ? "ok" : "bad";
}

function port() {
  return Number($("port").value) || 47823;
}

function connect() {
  clearTimeout(retryTimer);
  if (ws) {
    try { ws.onclose = null; ws.close(); } catch (e) { /* ignore */ }
  }
  const url = "ws://127.0.0.1:" + port();
  setStatus("Connecting to " + url, false);
  try {
    ws = new WebSocket(url);
  } catch (e) {
    setStatus("WebSocket error: " + e, false);
    retryTimer = setTimeout(connect, RETRY_MS);
    return;
  }
  ws.onopen = async () => {
    setStatus("Connected :" + port(), true);
    log("connected");
    let hello = { type: "hello" };
    try { hello = Object.assign(hello, await commands.hello()); } catch (e) { hello.error = String(e); }
    ws.send(JSON.stringify(hello));
  };
  ws.onmessage = (ev) => handle(ev.data);
  ws.onerror = () => { /* onclose follows */ };
  ws.onclose = () => {
    setStatus("Disconnected, retrying", false);
    retryTimer = setTimeout(connect, RETRY_MS);
  };
}

async function handle(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch (e) { log("bad json"); return; }
  const { id, cmd, args } = msg;
  const fn = commands.handlers[cmd];
  let reply;
  const t0 = Date.now();
  if (!fn) {
    reply = { id, ok: false, error: "unknown command: " + cmd };
  } else {
    try {
      reply = { id, ok: true, result: await fn(args || {}) };
    } catch (e) {
      reply = { id, ok: false, error: (e && e.message) ? e.message : String(e) };
    }
  }
  log(cmd + (reply.ok ? " ok " : " ERR ") + (Date.now() - t0) + "ms" + (reply.ok ? "" : ": " + reply.error));
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(reply));
}

// Remember the port across plugin reloads and Premiere restarts.
try {
  const saved = localStorage.getItem("premiere-bridge-port");
  if (saved) $("port").value = saved;
} catch (e) { /* storage unavailable */ }

$("reconnect").addEventListener("click", () => {
  try { localStorage.setItem("premiere-bridge-port", String(port())); } catch (e) { /* ignore */ }
  connect();
});
connect();
