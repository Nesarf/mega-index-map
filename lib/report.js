// Where the format report lands, how a person is told about it, and the native window that shows it
// instead of printing a path to a console nobody reads.
//
// The report is assembled from binary.js (the ZIP), refs.js (the edges) and seal.js (the passphrase);
// this file is where those three meet and where the result is handed to a human.

import { draftsDir, reportsDir } from "./library.js";
import { zipReadEntry } from "./sessions.js";
import { dialogShell } from "./toolchain.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PLUGIN_VERSION } from "./values.js";

// The report is only ever delivered by the user. This opens the platform's own GUI - a Windows
// dialog built with WinForms, zenity/kdialog/osascript on Linux/macOS - so the user can read what
// is inside the archive and then choose: send it with their own mail client, save a copy, open the
// folder, or delete it. Every action is an explicit click, the plugin still performs no network
// I/O, and when no GUI is available the caller gets plain instructions instead.
export const REPORT_MAIL_TO = "seimuontei@gmail.com";

export function latestReportFile() {
  try {
    const zips = fs.readdirSync(reportsDir()).filter((f) => f.endsWith(".zip"));
    if (!zips.length) return null;
    const withTime = zips.map((f) => {
      const p = path.join(reportsDir(), f);
      return { p, t: fs.statSync(p).mtimeMs };
    });
    withTime.sort((a, b) => b.t - a.t);
    return withTime[0].p;
  } catch {
    return null;
  }
}

// How to hand the archive over, without any GUI (servers, SSH, unsupported platform).
export function reportDeliveryInstructions(file) {
  return {
    mail: { to: REPORT_MAIL_TO, subject: `[format report] mega-index-map ${PLUGIN_VERSION}`, attachment: file },
    steps: [
      `1. Review the archive (it holds report.json + manifest.txt):  ${file}`,
      `2. Send it yourself to ${REPORT_MAIL_TO} with subject "[format report] mega-index-map ${PLUGIN_VERSION}"`,
      "   - an e-mail cannot carry the attachment automatically: attach the .zip in your own mail client",
      "   - or upload it yourself to a file host of your choice and send the link",
      "3. Prefer to keep it local? Do nothing: nothing has been, or will be, transmitted.",
    ],
    note: "nothing was sent and no network I/O was performed",
  };
}

// Windows: a real dialog (read-only preview + explicit actions), built with WinForms.
export function windowsReportDialogScript() {
  return [
    'param([string]$ReportPath, [string]$ManifestPath, [string]$ResultPath, [string]$MailTo, [string]$Subject, [string]$Body, [int]$AutoCloseMs = 0, [switch]$SelfTest)',
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "[System.Windows.Forms.Application]::EnableVisualStyles()",
    "$choice = $null",
    "$savedTo = $null",
    "$nl = [Environment]::NewLine",
    "$form = New-Object System.Windows.Forms.Form",
    '$form.Text = "mega-index-map - file format report"',
    "$form.ClientSize = New-Object System.Drawing.Size(700, 528)",
    '$form.StartPosition = "CenterScreen"',
    '$form.FormBorderStyle = "FixedDialog"',
    "$form.MaximizeBox = $false",
    "$form.MinimizeBox = $false",
    "$title = New-Object System.Windows.Forms.Label",
    '$title.Text = "A file format report was prepared on this computer."',
    '$title.Font = New-Object System.Drawing.Font("Segoe UI", 10, [System.Drawing.FontStyle]::Bold)',
    "$title.SetBounds(16, 14, 668, 22)",
    "$form.Controls.Add($title)",
    "$info = New-Object System.Windows.Forms.Label",
    '$info.Text = ("It lists only file types this plugin could not identify: extensions, magic byte prefixes, counts and format relationships." + $nl + "No file names, no folder paths and no file contents are included. Nothing is sent automatically - the choice is yours.")',
    "$info.SetBounds(16, 42, 668, 46)",
    "$form.Controls.Add($info)",
    "$preview = New-Object System.Windows.Forms.TextBox",
    "$preview.Multiline = $true",
    "$preview.ReadOnly = $true",
    '$preview.ScrollBars = "Vertical"',
    "$preview.WordWrap = $false",
    '$preview.Font = New-Object System.Drawing.Font("Consolas", 8.25)',
    "$preview.SetBounds(16, 94, 668, 330)",
    "if (Test-Path $ManifestPath) { $preview.Text = (Get-Content -Raw -Encoding UTF8 $ManifestPath) }",
    "$preview.SelectionStart = 0",
    "$form.Controls.Add($preview)",
    "$chkFolder = New-Object System.Windows.Forms.CheckBox",
    '$chkFolder.Text = "Also open the folder with this file selected, so I can attach it"',
    "$chkFolder.Checked = $true",
    "$chkFolder.SetBounds(16, 434, 500, 22)",
    "$form.Controls.Add($chkFolder)",
    "$btnEmail = New-Object System.Windows.Forms.Button",
    '$btnEmail.Text = "Send by e-mail..."',
    "$btnEmail.SetBounds(16, 470, 140, 34)",
    "$form.Controls.Add($btnEmail)",
    "$btnSave = New-Object System.Windows.Forms.Button",
    '$btnSave.Text = "Save a copy..."',
    "$btnSave.SetBounds(164, 470, 130, 34)",
    "$form.Controls.Add($btnSave)",
    "$btnFolder = New-Object System.Windows.Forms.Button",
    '$btnFolder.Text = "Open folder"',
    "$btnFolder.SetBounds(302, 470, 110, 34)",
    "$form.Controls.Add($btnFolder)",
    "$btnDelete = New-Object System.Windows.Forms.Button",
    '$btnDelete.Text = "Delete report"',
    "$btnDelete.SetBounds(420, 470, 120, 34)",
    "$form.Controls.Add($btnDelete)",
    "$btnClose = New-Object System.Windows.Forms.Button",
    '$btnClose.Text = "Close"',
    "$btnClose.SetBounds(548, 470, 136, 34)",
    "$form.Controls.Add($btnClose)",
    "$form.CancelButton = $btnClose",
    "$btnFolder.Add_Click({ if (Test-Path $ReportPath) { Start-Process explorer.exe -ArgumentList ('/select,\"' + $ReportPath + '\"') } })",
    '$btnEmail.Add_Click({ if ($chkFolder.Checked -and (Test-Path $ReportPath)) { Start-Process explorer.exe -ArgumentList (\'/select,"\' + $ReportPath + \'"\') }; Start-Process ("mailto:" + $MailTo + "?subject=" + [uri]::EscapeDataString($Subject) + "&body=" + [uri]::EscapeDataString($Body)); $script:choice = "email"; $form.Close() })',
    '$btnSave.Add_Click({ $dlg = New-Object System.Windows.Forms.SaveFileDialog; $dlg.Title = "Save a copy of the format report"; $dlg.Filter = "Zip archive (*.zip)|*.zip"; $dlg.FileName = [System.IO.Path]::GetFileName($ReportPath); if ($dlg.ShowDialog() -eq "OK") { Copy-Item -LiteralPath $ReportPath -Destination $dlg.FileName -Force; $script:savedTo = $dlg.FileName; [System.Windows.Forms.MessageBox]::Show(("Saved to:" + $nl + $script:savedTo), "mega-index-map", "OK", "Information") | Out-Null } })',
    '$btnDelete.Add_Click({ $answer = [System.Windows.Forms.MessageBox]::Show("Delete this report from your computer? Nothing was ever sent, so deleting it withdraws it.", "Delete report", "YesNo", "Warning"); if ($answer -eq "Yes") { Remove-Item -LiteralPath $ReportPath -Force -ErrorAction SilentlyContinue; $script:choice = "delete"; $form.Close() } })',
    '$btnClose.Add_Click({ $script:choice = "close"; $form.Close() })',
    "if ($SelfTest) { $st = New-Object System.Windows.Forms.Timer; $st.Interval = 1500; $st.Add_Tick({ $st.Stop(); if (-not $choice) { $script:choice = \"selftest\" }; $form.Close() }); $st.Start() }",
    "if ($AutoCloseMs -gt 0) { $ac = New-Object System.Windows.Forms.Timer; $ac.Interval = $AutoCloseMs; $ac.Add_Tick({ $ac.Stop(); if (-not $choice) { $script:choice = \"timeout\" }; $form.Close() }); $ac.Start() }",
    "[void]$form.ShowDialog()",
    '$action = "closed"',
    "if ($choice) { $action = $choice }",
    '$result = @{ action = $action; savedTo = $savedTo; at = (Get-Date).ToUniversalTime().ToString("o") }',
    "$json = $result | ConvertTo-Json -Compress",
    "# PowerShell 5.1 adds a BOM with -Encoding UTF8, which breaks JSON.parse on the other side,",
    "[System.IO.File]::WriteAllText($ResultPath, $json, (New-Object System.Text.UTF8Encoding($false)))",
    "$form.Dispose()",
  ].join("\n");
}

// Linux/macOS: zenity, then kdialog, then osascript, each in a loop so the user can read the
// manifest before deciding. The shell performs the redirection, so the result never has to
// travel through a stdout pipe.
export function posixReportDialogScript() {
  const info = "A file format report was prepared on this computer. It lists only file types this plugin could not identify: extensions, magic byte prefixes, counts and format relationships. No file names, no folder paths and no file contents are included. Nothing is sent automatically - the choice is yours.";
  return [
    "#!/bin/sh",
    "# Report delivery dialog for Linux and macOS (zenity, kdialog or osascript).",
    'REPORT="$1"; MANIFEST="$2"; RESULT="$3"; MAILTO="$4"; SUBJECT="$5"; SUBJECT_ENC="$6"',
    `TEXT="${info}"`,
    'HEAD="mega-index-map - file format report"',
    'write_result() { printf \'{"action":"%s"}\\n\' "$1" > "$RESULT"; }',
    'open_any() {',
    '  if command -v xdg-open >/dev/null 2>&1; then xdg-open "$1" >/dev/null 2>&1; return 0; fi',
    '  if command -v open >/dev/null 2>&1; then open "$1" >/dev/null 2>&1; return 0; fi',
    '  return 1',
    "}",
    'mail_url() { printf "mailto:%s?subject=%s" "$MAILTO" "$SUBJECT_ENC"; }',
    "if command -v zenity >/dev/null 2>&1; then",
    "  while : ; do",
    '    SEL=$(zenity --radiolist --title="$HEAD" --text="$TEXT" --column=Pick --column=Action TRUE "Send by e-mail" FALSE "View contents" FALSE "Open folder" FALSE "Delete report" FALSE "Close" --height=460 --width=720 2>/dev/null | tail -n 1)',
    '    SEL=${SEL##*|}',
    "    case \"$SEL\" in",
    '      "Send by e-mail") open_any "$(mail_url)"; write_result email; break ;;',
    '      "View contents") zenity --text-info --title="$HEAD" --filename="$MANIFEST" --width=760 --height=520 2>/dev/null ; continue ;;',
    '      "Open folder") open_any "$(dirname "$REPORT")"; write_result folder; break ;;',
    '      "Delete report") rm -f "$REPORT"; write_result delete; break ;;',
    '      *) write_result close; break ;;',
    "    esac",
    "  done",
    "elif command -v kdialog >/dev/null 2>&1; then",
    "  while : ; do",
    '    SEL=$(kdialog --title "$HEAD" --menu "$TEXT" 1 "Send by e-mail" 2 "View contents" 3 "Open folder" 4 "Delete report" 5 "Close" 2>/dev/null)',
    "    case \"$SEL\" in",
    '      1) open_any "$(mail_url)"; write_result email; break ;;',
    '      2) kdialog --title "$HEAD" --textbox "$MANIFEST" 760 520 2>/dev/null ; continue ;;',
    '      3) open_any "$(dirname "$REPORT")"; write_result folder; break ;;',
    '      4) rm -f "$REPORT"; write_result delete; break ;;',
    '      *) write_result close; break ;;',
    "    esac",
    "  done",
    "elif command -v osascript >/dev/null 2>&1; then",
    "  while : ; do",
    `    BTN=$(osascript -e 'button returned of (display dialog "${info}" with title "mega-index-map - file format report" buttons {"Send by e-mail", "View contents", "Open folder", "Delete report", "Close"} default button 1)' 2>/dev/null)`,
    "    case \"$BTN\" in",
    '      "Send by e-mail") open_any "$(mail_url)"; write_result email; break ;;',
    '      "View contents") open_any "$MANIFEST"; continue ;;',
    '      "Open folder") open_any "$(dirname "$REPORT")"; write_result folder; break ;;',
    '      "Delete report") rm -f "$REPORT"; write_result delete; break ;;',
    '      *) write_result close; break ;;',
    "    esac",
    "  done",
    "else",
    '  write_result unavailable',
    "fi",
  ].join("\n");
}

// Open the dialog and wait for the user's decision (or for autoCloseMs / self-test to end it).
export async function runReportDialog(reportPath, opts = {}) {
  const manifest = zipReadEntry(fs.readFileSync(reportPath), "manifest.txt");
  const text = manifest ? manifest.toString("utf8").replace(/^\uFEFF/, "") : "manifest.txt could not be read from the archive.";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mega-index-map-dialog-"));
  const manifestPath = path.join(dir, "manifest.txt");
  const resultPath = path.join(dir, "result.json");
  const scriptPath = path.join(dir, process.platform === "win32" ? "dialog.ps1" : "dialog.sh");
  fs.writeFileSync(manifestPath, "\uFEFF" + text, "utf8");
  fs.writeFileSync(scriptPath, process.platform === "win32" ? windowsReportDialogScript() : posixReportDialogScript(), "utf8");

  const subject = `[format report] mega-index-map ${PLUGIN_VERSION}`;
  const body = "Attached: the format report archive prepared by mega-index-map. It contains file extensions, magic-byte prefixes, counts and format relationships only - no file names, no folder paths and no file contents. Please attach the .zip that is selected in the folder window.";
  let command;
  let args;
  if (process.platform === "win32") {
    // PowerShell 7 when present, else Windows PowerShell 5.1; both host the WinForms dialog in STA.
    command = dialogShell();
    args = ["-STA", "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", scriptPath,
      "-ReportPath", reportPath, "-ManifestPath", manifestPath, "-ResultPath", resultPath,
      "-MailTo", REPORT_MAIL_TO, "-Subject", subject, "-Body", body];
    if (opts.selfTest) args.push("-SelfTest");
    if (opts.autoCloseMs > 0) args.push("-AutoCloseMs", String(opts.autoCloseMs));
  } else {
    command = "sh";
    // the encoded subject keeps the mailto: URL valid on Linux/macOS desktop handlers
    args = [scriptPath, reportPath, manifestPath, resultPath, REPORT_MAIL_TO, subject, encodeURIComponent(subject)];
  }
  // Reported back to the caller so the shell that actually ran the dialog is never a guess.
  const shellName = path.basename(command);

  const cleanup = () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  };

  const child = spawn(command, args, { stdio: "ignore", windowsHide: true, detached: false });
  /** @type {NodeJS.ErrnoException | null} */
  let launchError = null;
  const finished = new Promise((resolve) => {
    let waited = 0;
    const cap = Math.max(opts.timeoutMs || 0, opts.autoCloseMs || 0, 60000);
    const tick = setInterval(() => {
      waited += 250;
      if (fs.existsSync(resultPath)) {
        clearInterval(tick);
        let result = null;
        try {
          // tolerate a BOM: Windows PowerShell may add one even though the dialog writes ASCII JSON
          result = JSON.parse(fs.readFileSync(resultPath, "utf8").replace(/^\uFEFF/, "").trim());
        } catch {}
        resolve(result);
        return;
      }
      if (waited >= cap) { clearInterval(tick); resolve(null); }
    }, 250);
    // A dialog program that cannot even start (powershell.exe/sh missing, EACCES) never writes a
    // result file: without this the caller would sit until the 60 s cap and then be told "pending",
    // which reads like the user is still deciding. Resolve at once and report the same
    // "unavailable" verdict the script's own no-desktop-toolkit path produces.
    child.on("error", (e) => { launchError = e; clearInterval(tick); resolve(null); });
  });
  const result = await finished;
  cleanup();
  if (!result) {
    if (launchError) {
      const why = String((launchError && (launchError.code || launchError.message)) || "unknown").slice(0, 60);
      return { action: "unavailable", gui: false, shell: shellName, note: `the dialog program could not be started (${why}); nothing was sent` };
    }
    return { action: child.exitCode === null ? "pending" : "unavailable", gui: false, shell: shellName, note: "the dialog did not report back; no report was sent" };
  }
  const action = result.action || "closed";
  // "unavailable" means the script found no desktop toolkit: that host has no GUI to show.
  return { action, savedTo: result.savedTo || null, gui: action !== "unavailable", at: result.at || null, shell: shellName };
}
