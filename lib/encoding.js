// Encoding detection + indicative adaptation.
//
// What this terminal says it uses, and what a hint may therefore assume. The Windows probe reads the
// console code page through cmd/chcp under a win32 guard; on other platforms the locale is read
// instead. Split out of index.js: it answers one question and needs nothing else.

import { spawnSync } from "node:child_process";

// The library always persists as UTF-8 (the most stable choice). But if the host's
// system default encoding is NOT UTF-8 (common across East Asia / some EU / LATAM
// locales), external-tool output and file reads can mojibake. This module detects the
// system default encoding and issues indicative guidance so the plugin lands without
// mojibake. It never rewrites the library; it only reports and advises.

// Region -> common legacy encodings -> indicative guidance (for future DSH regional builds
// or hosts whose system default encoding is not UTF-8).
export const INDICATIVE_ENCODING_HINTS = [
  { region: "Japan (Japanese)", codepages: [932, 51932, 50220, 50221], labels: ["Shift-JIS", "EUC-JP", "ISO-2022-JP"], hint: "Set the terminal/system to UTF-8 (chcp 65001 on Windows; LANG=en_US.UTF-8 or ja_JP.UTF-8 on Unix)." },
  { region: "Korea (Korean)", codepages: [949, 51949], labels: ["EUC-KR", "CP949"], hint: "Set the system to UTF-8 (chcp 65001 on Windows; LANG=ko_KR.UTF-8 on Unix)." },
  { region: "Southeast Asia (Thai/Vietnamese/Indonesian)", codepages: [874], labels: ["Windows-874 (Thai)"], hint: "Set the system to UTF-8 (chcp 65001 on Windows; LANG=th_TH.UTF-8 / vi_VN.UTF-8 / id_ID.UTF-8 on Unix)." },
  { region: "China / Taiwan / Hong Kong (Chinese)", codepages: [936, 950], labels: ["GBK/GB2312", "Big5"], hint: "Set the system to UTF-8 (chcp 65001 on Windows; LANG=zh_CN.UTF-8 / zh_TW.UTF-8 on Unix)." },
  { region: "Europe (Western/Central/Eastern)", codepages: [1250, 1251, 1252, 1253, 1254, 1257], labels: ["Windows-1250/1251/1252/1253/1254/1257", "ISO-8859-x"], hint: "Set the system to UTF-8 (chcp 65001 on Windows; LANG=en_US.UTF-8 / de_DE.UTF-8 / fr_FR.UTF-8 / ru_RU.UTF-8 on Unix)." },
  { region: "Latin America (Spanish/Portuguese)", codepages: [1252, 28591], labels: ["Windows-1252", "ISO-8859-1 (Latin-1)"], hint: "Set the system to UTF-8 (chcp 65001 on Windows; LANG=es_ES.UTF-8 / pt_BR.UTF-8 on Unix)." },
];

// Detect the current system default encoding (best effort).
// Returns { codepage, label, utf8 } - codepage/label may be null if unknown.
export function detectSystemEncoding() {
  if (process.platform === "win32") {
    // Windows: chcp reports the active console code page (65001 = UTF-8).
    return detectSystemEncodingSync();
  }
  // Unix: derive from the locale. POSIX precedence is LC_ALL, then LC_CTYPE, then LANG.
  const lang = (process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || "").trim();
  // "C" and "POSIX" mean "no locale at all", i.e. plain ASCII - which is valid UTF-8. Reporting
  // them as a legacy code page (with regional advice) would be wrong.
  if (!lang || /^(c|posix)(?:\.|$)/i.test(lang)) return { codepage: null, label: "C/POSIX (plain ASCII)", utf8: true };
  if (/utf-?8/i.test(lang)) return { codepage: null, label: "UTF-8", utf8: true };
  // Parse "<language>[_<COUNTRY>][.<codeset>][@modifier]" instead of matching bare substrings:
  // a two-letter sequence inside a longer word is not a language code, and "en_GB" or "KOI8-R"
  // used to be read as Chinese (gb) and Korean (ko) respectively.
  const m = lang.match(/^([A-Za-z]{2,3})(?:[_-]([A-Za-z]{2}))?(?:\.([^@]+))?(?:@.*)?$/);
  const code = m ? m[1].toLowerCase() : "";
  const country = m && m[2] ? m[2].toLowerCase() : "";
  const codeset = m && m[3] ? m[3].toLowerCase() : "";
  const whole = lang.toLowerCase();
  if (/koi8/.test(codeset) || /koi8/.test(whole)) return { codepage: 20866, label: "KOI8-R", utf8: false };
  if (/euc.?jp/.test(codeset)) return { codepage: 51932, label: "EUC-JP", utf8: false };
  if (/shift.?jis|sjis|932/.test(codeset) || code === "ja") return { codepage: 932, label: "Shift-JIS", utf8: false };
  if (/euc.?kr|uhc|949/.test(codeset) || code === "ko") return { codepage: 949, label: "EUC-KR/CP949", utf8: false };
  // Traditional Chinese locales are Big5, not GBK: check them before the generic zh rule.
  if (/big5|950/.test(codeset) || (code === "zh" && ["tw", "hk", "mo"].includes(country))) return { codepage: 950, label: "Big5", utf8: false };
  if (/gb|936/.test(codeset) || code === "zh") return { codepage: 936, label: "GBK/GB2312", utf8: false };
  if (/8859-?1|latin-?1|28591/.test(codeset) || /8859-1|latin-?1/.test(whole)) return { codepage: 28591, label: "ISO-8859-1 (Latin-1)", utf8: false };
  if (/1252/.test(codeset)) return { codepage: 1252, label: "Windows-1252", utf8: false };
  return { codepage: null, label: lang || "unknown", utf8: false };
}

// Sync fallback for Windows code page detection (avoids making detectSystemEncoding async).
function detectSystemEncodingSync() {
  try {
    const r = spawnSync("cmd", ["/c", "chcp"], { encoding: "utf8", windowsHide: true, timeout: 5000 });
    const out = (r.stdout || "") + (r.stderr || "");
    const m = out.match(/(\d+)/);
    const cp = m ? parseInt(m[1], 10) : null;
    if (cp === 65001) return { codepage: 65001, label: "UTF-8", utf8: true };
    if (cp === 936) return { codepage: 936, label: "GBK/GB2312", utf8: false };
    if (cp === 932) return { codepage: 932, label: "Shift-JIS", utf8: false };
    if (cp === 949) return { codepage: 949, label: "EUC-KR/CP949", utf8: false };
    if (cp === 950) return { codepage: 950, label: "Big5", utf8: false };
    if (cp === 874) return { codepage: 874, label: "Windows-874 (Thai)", utf8: false };
    if (cp === 1252) return { codepage: 1252, label: "Windows-1252", utf8: false };
    return { codepage: cp, label: `CP${cp}`, utf8: false };
  } catch {
    return { codepage: null, label: "unknown", utf8: false };
  }
}