# Whale Browser - native Windows window capture.
# Called by lib/screen.mjs via: powershell.exe -NoProfile -ExecutionPolicy Bypass -File
# IMPORTANT: keep this file pure ASCII. Windows PowerShell 5.1 reads .ps1 without BOM as ANSI,
# so non-ASCII comments corrupt the parser.
# Strategy: PrintWindow with PW_RENDERFULLCONTENT (2), fall back to CopyFromScreen.
# Output: one line of JSON.
param(
  [string]$ProcName = 'msedge',
  [string]$OutFile  = 'shot.png',
  [string]$Match    = '',
  [int]$Index       = 0
)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class Win32Cap {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }

  public static string ListWindows(uint[] pids) {
    var found = new List<string>();
    EnumWindows(delegate(IntPtr h, IntPtr lp) {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!IsWindowVisible(h)) return true;
      bool match = false;
      for (int i = 0; i < pids.Length; i++) if (pids[i] == pid) { match = true; break; }
      if (!match) return true;
      int n = GetWindowTextLength(h);
      if (n <= 0) return true;
      var sb = new StringBuilder(n + 2);
      GetWindowText(h, sb, sb.Capacity);
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left, hh = r.Bottom - r.Top;
      string title = sb.ToString().Replace("\t", " ").Replace("\r", " ").Replace("\n", " ");
      found.Add(h.ToInt64() + "\t" + title + "\t" + r.Left + "\t" + r.Top + "\t" + w + "\t" + hh + "\t" + (IsIconic(h) ? "1" : "0"));
      return true;
    }, IntPtr.Zero);
    return string.Join("\n", found.ToArray());
  }
}
"@
$procs = @([System.Diagnostics.Process]::GetProcessesByName($ProcName))
if ($procs.Length -eq 0) { Write-Output ('{"ok":false,"error":"no such process: ' + $ProcName + '"}'); exit 1 }
$pids = New-Object 'System.UInt32[]' $procs.Length
for ($i = 0; $i -lt $procs.Length; $i++) { $pids[$i] = [uint32]$procs[$i].Id }
$raw = [Win32Cap]::ListWindows($pids)
if (-not $raw) { Write-Output ('{"ok":false,"error":"no visible window for ' + $ProcName + '"}'); exit 1 }
$rows = @($raw -split "`n")

$pick = -1
if ($Match -ne '') {
  for ($i = 0; $i -lt $rows.Length; $i++) {
    $t = ($rows[$i] -split "`t")[1]
    if ($t -like "*$Match*") { $pick = $i; break }
  }
}
if ($pick -lt 0) {
  if ($Index -ge $rows.Length) { $Index = 0 }
  $pick = $Index
}
$f = $rows[$pick] -split "`t"
$handle = [int64]$f[0]; $title = $f[1]; $L = [int]$f[2]; $T = [int]$f[3]; $W = [int]$f[4]; $H = [int]$f[5]; $min = $f[6]
if ($W -le 0 -or $H -le 0) { Write-Output '{"ok":false,"error":"bad rect"}'; exit 1 }

$bmp = New-Object System.Drawing.Bitmap -ArgumentList $W, $H
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$okPw = [Win32Cap]::PrintWindow([IntPtr]$handle, $hdc, 2)
$g.ReleaseHdc($hdc)
$g.Dispose()
if (-not $okPw) {
  $g2 = [System.Drawing.Graphics]::FromImage($bmp)
  $g2.CopyFromScreen($L, $T, 0, 0, (New-Object System.Drawing.Size($W, $H)))
  $g2.Dispose()
}
$bmp.Save($OutFile, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
$size = (Get-Item $OutFile).Length
$t = $title.Replace('"', "'")
$isMin = 'false'
if ($min -eq '1') { $isMin = 'true' }
$pwFlag = 'false'
if ($okPw) { $pwFlag = 'true' }
Write-Output "{`"ok`":true,`"file`":`"$($OutFile.Replace('\','\\'))`",`"width`":$W,`"height`":$H,`"title`":`"$t`",`"printWindow`":$pwFlag,`"minimized`":$isMin,`"bytes`":$size,`"windows`":$($rows.Length)}"
