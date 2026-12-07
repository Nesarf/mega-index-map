// The tools this plugin drives on the machine: ffprobe and MediaInfo for media evidence, the ADB
// developer subset for Android devices, the resolver that finds an executable across platforms, and
// the PowerShell host a native dialog needs.
//
// What they share is the only thing that matters about them here: each runs a program through
// runSilent, with an argv array, a timeout and no console window. Split out of index.js.

import { runSilent } from "./exec.js";
import { sniffFileType } from "./file-kind.js";
import { localPackCandidate } from "./local-packs.js";
import { resolveOnPath } from "./paths.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Each media type can go through a dedicated analyzer (provider); adding a new format only
// requires registering a new provider without touching core logic.
// Provider shape: { match(ext) -> bool, async analyze(filePath) -> {ok, detail} }
export const MEDIA_PROVIDERS = [];

// Register built-in media analysis engines: ffprobe (codecs/duration/streams) + MediaInfo.
// Both are generic fallback providers (match always true); mediaFingerprint tries each
// in order and returns on the first success.
// Neither engine is assumed to sit anywhere in particular: resolution goes env var -> conventional
// locations -> this machine's local candidate pack -> PATH. So a normal install is found as-is, and a
// tool kept at a personal location is found through the pack that `library_detect op=add` seeded.
export function registerDefaultMediaProvider() {
  // 1) ffprobe engine (codecs/duration/streams) - resolve across platforms.
  const ffprobe = resolveTool(
    "FFPROBE_PATH",
    [
      "/usr/bin/ffprobe", "/usr/local/bin/ffprobe", "/opt/homebrew/bin/ffprobe", "/opt/local/bin/ffprobe", "/snap/bin/ffprobe", // macOS/Linux
    ],
    "ffprobe",
    "ffprobe"
  );
  MEDIA_PROVIDERS.push({
    name: "ffprobe",
    match: () => true,
    async analyze(filePath) {
      if (!ffprobe) return { ok: false, detail: "ffprobe not available" };
      const r = await runSilent(ffprobe, ["-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath], { timeoutMs: 20000 });
      if (!r.ok || !r.out) return { ok: false, detail: r.err.slice(0, 120) || "ffprobe produced no output" };
      try {
        const j = JSON.parse(r.out);
        const fmt = j.format || {};
        const streams = j.streams || [];
        const v = streams.filter((s) => s.codec_type === "video");
        const a = streams.filter((s) => s.codec_type === "audio");
        const format = fmt.format_name || "";
        const duration = fmt.duration ? ` ${Math.round(parseFloat(fmt.duration))}s` : "";
        return { ok: true, detail: `[ffprobe] ${format} ${v.length}V/${a.length}A${duration}` };
      } catch (e) {
        return { ok: false, detail: String(e && e.message || e).slice(0, 120) };
      }
    },
  });
  // 2) MediaInfo engine (detailed General metadata) - resolve across platforms.
  const exe = resolveTool(
    "MEDIAINFO_PATH",
    [
      "/usr/bin/mediainfo", "/usr/local/bin/mediainfo", "/opt/homebrew/bin/mediainfo", "/opt/local/bin/mediainfo", "/snap/bin/mediainfo", // macOS/Linux
    ],
    "mediainfo",
    "mediainfo"
  );
  MEDIA_PROVIDERS.push({
    name: "mediainfo",
    match: () => true,
    async analyze(filePath) {
      if (!exe) return { ok: false, detail: "MediaInfo CLI not available" };
      if (!fs.existsSync(filePath)) return { ok: false, detail: "path does not exist, skipping media evidence" };
      const r = await runSilent(exe, ["--Output=JSON", filePath], { timeoutMs: 20000 });
      if (!r.ok || !r.out) return { ok: false, detail: r.err.slice(0, 120) || "analysis produced no output" };
      try {
        const j = JSON.parse(r.out);
        const media = j && j.media;
        const tracks = (media && media.track) || [];
        const gen = tracks.find((t) => t["@type"] === "General") || {};
        const format = gen.Format || "?";
        const profile = gen.Format_Profile || "";
        const video = gen.VideoCount || "0";
        const audio = gen.AudioCount || "0";
        const ext = gen.FileExtension || "";
        return { ok: true, detail: `[MediaInfo] ${format}${profile ? `(${profile})` : ""} ${video}V/${audio}A ${ext ? `[${ext}]` : ""}${gen.Duration ? ` ${gen.Duration}` : ""}` };
      } catch (e) {
        return { ok: false, detail: String(e && e.message || e).slice(0, 120) };
      }
    },
  });
}

// Media analysis entry: try extension-specific provider, then all generic providers,
// then fall back to file-header signature sniffing. Returns { ok, detail }.
export async function mediaFingerprint(filePath) {
  if (!filePath) return { ok: false, detail: "no path" };
  if (!fs.existsSync(filePath)) return { ok: false, detail: "path does not exist, skipping media evidence" };
  const ext = path.extname(filePath).toLowerCase().replace(".", "");
  // 1) extension-specific provider
  const specific = MEDIA_PROVIDERS.find((p) => p.match(ext));
  if (specific) {
    const r = await specific.analyze(filePath);
    if (r.ok) return r;
  }
  // 2) generic providers (ffprobe, mediainfo) in order
  for (const p of MEDIA_PROVIDERS.filter((x) => x.match(true))) {
    const r = await p.analyze(filePath);
    if (r.ok) return r;
  }
  // 3) file-header signature fallback (7-Zip/Bandizip approach)
  const sniff = (typeof sniffFileType === "function") ? sniffFileType(filePath) : null;
  if (sniff) return { ok: true, detail: `[signature] ${sniff.format} (${sniff.note})` };
  return { ok: false, detail: "unrecognized (no ffprobe/MediaInfo output and unknown signature)" };
}

// Resolve an external tool's executable path across platforms. Priority:
//   1) explicit env var (e.g. FFPROBE_PATH / MEDIAINFO_PATH)
//   2) a per-platform list of common absolute paths (if file exists), or a bare command name from PATH
//   3) this machine's local candidate pack - where per-install locations belong (see localPackCandidate)
//   4) PATH lookup of the bare command name (PATHEXT-aware on Windows)
// Returns the best candidate string, or null if nothing looks usable.
export function resolveTool(envName, candidates, commandName, packName) {
  if (process.env[envName]) return process.env[envName];
  for (const c of candidates) {
    if (/[\\/]/.test(c)) {
      if (fs.existsSync(c)) return c;
    } else {
      const found = resolveOnPath(c);
      if (found) return found;
    }
  }
  const local = packName ? localPackCandidate(packName) : null;
  if (local) return local;
  const onPath = resolveOnPath(commandName);
  if (onPath) return onPath;
  // Last resort: bare command name - spawn will resolve it from PATH.
  return commandName || null;
}

// Which PowerShell hosts the native report dialog on Windows. Both PowerShell 7 (pwsh.exe) and
// Windows PowerShell 5.1 (powershell.exe) can run the WinForms dialog with -STA, so prefer 7 - the
// shell modern Windows installs and the one this machine defaults to - and fall back to 5.1 so the
// dialog still works on a stock Windows without it. PWSH_PATH / POWERSHELL_PATH override, and the
// search for 7 mirrors how a harness finds it: the standard install location first, then every PATH
// entry, which also covers portable copies and the Microsoft Store alias.
export function dialogShell() {
  if (process.env.PWSH_PATH) return process.env.PWSH_PATH;
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const candidates = [path.join(programFiles, "PowerShell", "7", "pwsh.exe")];
  for (const entry of String(process.env.PATH || "").split(path.delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g, "");
    if (dir) candidates.push(path.join(dir, "pwsh.exe"));
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  if (process.env.POWERSHELL_PATH) return process.env.POWERSHELL_PATH;
  return "powershell.exe";
}

// ADB-Toolkit (github.com/ASHWIN990/ADB-Toolkit) is a penetration-testing Bash script.
// This plugin integrates ONLY its legitimate Android-developer operations (device listing,
// install/uninstall, launch, shell, logcat, screenshot/screenrecord, root-check, reboot,
// pull/push, wireless connect). Its offensive sections (Metasploit payload, hang-the-phone
// DoS, send SMS, bulk-copy camera/downloads/WhatsApp/full storage) are deliberately NOT
// implemented here.
export function adbPath() {
  return resolveTool(
    "ADB_PATH",
    ["/usr/bin/adb", "/usr/local/bin/adb", "/opt/homebrew/bin/adb", "/opt/local/bin/adb", "/snap/bin/adb", "~/.local/bin/adb"],
    "adb",
    "adb"
  );
}

// Run adb with an optional device serial (-s). Silent (windowsHide), timeout-capped.
export async function runAdb(args, { timeoutMs = 30000, device = "" } = {}) {
  const adb = adbPath();
  if (!adb) return { ok: false, code: -1, out: "", err: "adb not found (set ADB_PATH or install Android platform-tools)" };
  const full = device ? ["-s", device, ...args] : args;
  return runSilent(adb, full, { timeoutMs, maxOut: 512 * 1024 });
}

// Legitimate ADB action catalogue (one tool, action-keyed). `need` = required tool args;
// `args(a)` maps tool args -> adb argv; special actions are handled inline in execute.
export const ADB_ACTIONS = {
  devices: { args: () => ["devices", "-l"] },
  "restart-server": { restart: true },
  reboot: { args: () => ["reboot"] },
  "reboot-recovery": { args: () => ["reboot", "recovery"] },
  "reboot-bootloader": { args: () => ["reboot", "bootloader"] },
  shell: { args: (a) => ["shell", a.command], need: ["command"] },
  "info-system": { args: () => ["shell", "getprop"] },
  "info-cpu": { args: () => ["shell", "cat", "/proc/cpuinfo"] },
  "info-memory": { args: () => ["shell", "cat", "/proc/meminfo"] },
  "device-details": { details: true },
  bugreport: { args: () => ["bugreport"], timeoutMs: 60000 },
  install: { args: (a) => ["install", "-r", a.apk], need: ["apk"], timeoutMs: 120000 },
  uninstall: { args: (a) => ["uninstall", a.package], need: ["package"] },
  "list-packages": { args: () => ["shell", "pm", "list", "packages"] },
  logcat: { args: (a) => ["logcat", "-d", "-t", String(a.lines || 100)] },
  push: { args: (a) => ["push", a.local, a.remote], need: ["local", "remote"] },
  pull: { args: (a) => ["pull", a.remote, a.local], need: ["remote", "local"] },
  launch: { args: (a) => ["shell", "monkey", "-p", a.package, "-c", "android.intent.category.LAUNCHER", "1"], need: ["package"] },
  screenshot: { screenshot: true },
  screenrecord: { screenrecord: true },
  "root-check": { args: () => ["shell", "which", "su"] },
  "remote-connect": { args: (a) => ["connect", a.target], need: ["target"] },
};