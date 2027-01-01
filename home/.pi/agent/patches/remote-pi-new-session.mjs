// Usage: node patch.mjs <remote-pi dir>. Makes "/new" and the app's New session button work (remote-pi 0.7.0).
import fs from "node:fs";
const dir = process.argv[2], f = dir + "/dist/index.js";
const v = JSON.parse(fs.readFileSync(dir + "/package.json")).version;
if (v !== "0.7.0") { console.error(`remote-pi ${v}: this patch is for 0.7.0 only`); process.exit(1); }
let s = fs.readFileSync(f, "utf8");
if (s.includes("LOCAL PATCH new-session")) { console.log("already patched"); process.exit(0); }
const once = (a, b) => { if (s.split(a).length !== 2) throw new Error("anchor not unique: " + a.slice(0, 60)); s = s.replace(a, () => b); };
// 1. A single-word command: Pi hands its handler a fresh command ctx every time.
once(`    pi.registerCommand("remote-pi setup",`, `    // LOCAL PATCH new-session: used by the phone's "/new" and New session button.
    pi.registerCommand("remote-pi-new", { description: "Start a new session (used by the phone app)", handler: async (_, ctx) => {
        const req = _pendingNewSession;
        _pendingNewSession = null;
        // Reply first: the relay connection is replaced together with the session.
        if (req?.action) req.sender.send({ type: "action_ok", in_reply_to: req.id, action: "session_new" });
        if (req) _broadcastToActive({ type: "session_history", in_reply_to: req.id, session_started_at: Date.now(), events: [], eos: true, truncated: false });
        const result = await ctx.newSession();
        if (result?.cancelled && req) req.sender.send({ type: "error", code: "internal_error", in_reply_to: req.id, message: "New session was cancelled by an extension" });
    } });
    pi.registerCommand("remote-pi setup",`);
once(`export function _routeClientMessageFrom(`, `let _pendingNewSession = null;
function _requestNewSession(sender, id, action) {
    _pendingNewSession = { sender, id, action };
    _pi.sendUserMessage("/remote-pi-new", { expandPromptTemplates: true, deliverAs: "steer" });
}
export function _routeClientMessageFrom(`);
// 2. Typed "/new".
once(`        case "user_message": {\n`, `        case "user_message": {
            if (msg.text?.trim() === "/new" && !msg.images?.length && process.env["REMOTE_PI_DAEMON"] !== "1") {
                _echoUserMessage(msg);
                _requestNewSession(sender, msg.id, false);
                break;
            }
`);
// 3. The app's New session button (daemon mode keeps the original path).
once(`        case "session_new": {\n`, `        case "session_new": {
            if (process.env["REMOTE_PI_DAEMON"] !== "1") {
                _requestNewSession(sender, msg.id, true);
                break;
            }
`);
fs.writeFileSync(f + ".tmp", s); fs.renameSync(f + ".tmp", f); console.log("patched", f);
