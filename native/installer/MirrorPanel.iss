; MirrorPanel installer (Inno Setup 6). Built by scripts/installer.mjs, which
; packages the app and passes AppVersion, FileVersion and SourceDir.

#ifndef AppVersion
  #error Build with npm run installer
#endif
; The 1.x installer wrote AppId={{7C1B...}} and Inno keeps the closing "}}"
; as part of the value, so the doubled brace must stay. With the same AppId
; this installer replaces 1.x in place: same folder, same entry in the list
; of installed apps. Tests override AppId and AppName.
#ifndef AppId
  #define AppId "{{7C1B2F1A-9B3E-4E5A-9B0E-4C6D6A1B7E10}}"
#endif
#ifndef AppName
  #define AppName "MirrorPanel"
#endif

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=MirrorPanel
AppPublisherURL=https://github.com/syhhw/MirrorPanel
AppSupportURL=https://github.com/syhhw/MirrorPanel/issues
VersionInfoVersion={#FileVersion}
DefaultDirName={autopf}\{#AppName}
; Per-user install without UAC. Command-line overrides stay possible for
; managed installs; the 1.x updater passes /CURRENTUSER.
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=commandline
DisableProgramGroupPage=yes
UninstallDisplayIcon={app}\MirrorPanel.exe
SetupIconFile=..\design\logo\mirrorpanel.ico
OutputBaseFilename=MirrorPanel-Setup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
; Tells Explorer to redraw icons once the install ends (SHCNE_ASSOCCHANGED); no association is made.
ChangesAssociations=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "brazilianportuguese"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[InstallDelete]
; The 1.x Python runtime and installer marker, and the previous version's
; Electron files, so no stale file survives an update. Settings live in
; %APPDATA%\MirrorPanel and the 1.x settings.json next to the exe is kept.
Type: filesandordirs; Name: "{app}\_internal"
Type: files; Name: "{app}\installer_language.marker"
Type: filesandordirs; Name: "{app}\resources"
Type: filesandordirs; Name: "{app}\locales"
; The 1.x Start menu folder; this version adds a single shortcut instead.
Type: filesandordirs; Name: "{autoprograms}\{#AppName}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\MirrorPanel.exe"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\MirrorPanel.exe"; Tasks: desktopicon

[Run]
; An update keeps the shortcuts' path, so Explorer kept drawing them with the old logo from its
; icon cache. This asks Windows to refresh that cache; ChangesAssociations above asks Explorer to repaint.
Filename: "{sys}\ie4uinit.exe"; Parameters: "-show"; Flags: runhidden skipifdoesntexist
#ifndef NoLaunch
; No skipifsilent: a silent update should reopen the app. Tests pass NoLaunch.
Filename: "{app}\MirrorPanel.exe"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall
#endif

[CustomMessages]
english.CloseFailed=MirrorPanel or its ADB could not be closed. Close MirrorPanel and try again.
brazilianportuguese.CloseFailed=Não foi possível fechar o MirrorPanel ou o ADB dele. Feche o MirrorPanel e tente de novo.

[Code]
// PowerShell also ends a single-quoted string at a curly quote, so those are doubled as well:
// the per-user install folder holds the Windows user name, which may be D’Ávila.
function QuotedForPowerShell(Text: String): String;
begin
  Result := Text;
  StringChangeEx(Result, '''', '''''', True);
  StringChangeEx(Result, #$2018, #$2018#$2018, True);
  StringChangeEx(Result, #$2019, #$2019#$2019, True);
  StringChangeEx(Result, #$201A, #$201A#$201A, True);
  StringChangeEx(Result, #$201B, #$201B#$201B, True);
end;

// The ADB server the app starts keeps running after the app closes and locks adb.exe, so an
// update failed with "DeleteFile falhou; código 5". Only the adb.exe inside this install folder
// is stopped; another program's ADB is left alone.
// The in-app updater starts this setup and then quits: while it is still closing it can start
// adb again, so the app gets up to 10 s to close on its own before it is closed, and only then
// is adb stopped.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
  App, Adb, Script: String;
begin
  // Quotes doubled: a folder such as D'Ávila stays one PowerShell string.
  App := QuotedForPowerShell(ExpandConstant('{app}\MirrorPanel.exe'));
  Adb := QuotedForPowerShell(ExpandConstant('{app}\resources\resources\adb\adb.exe'));
  // Only processes started from this folder are stopped: another SDK's ADB server keeps running.
  // adb is stopped again until it stays gone, since a closing app could start it once more.
  Script :=
    '$app = ''' + App + '''; $adb = ''' + Adb + '''; ' +
    'function Mine($name, $path) { Get-Process $name -ErrorAction SilentlyContinue | ' +
    'Where-Object { $_.Path -eq $path } }; ' +
    'for ($i = 0; $i -lt 40 -and (Mine MirrorPanel $app); $i++) { Start-Sleep -Milliseconds 250 }; ' +
    'for ($i = 0; $i -lt 20 -and (Mine MirrorPanel $app); $i++) { ' +
    'Mine MirrorPanel $app | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 250 }; ' +
    'for ($i = 0; $i -lt 20; $i++) { $left = Mine adb $adb; if (-not $left) { break }; ' +
    '$left | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 250 }; ' +
    'if ((Mine MirrorPanel $app) -or (Mine adb $adb)) { exit 1 }; exit 0';
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' + Script + '"',
    '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
    Result := CustomMessage('CloseFailed')
  else
    Result := '';
end;
