; シンプル同期メール の Windows インストーラー(Inno Setup 6)
; scripts/build-installer.js が組み立てた配布用フォルダ(StageDir)を丸ごと入れる。
; 管理者権限は不要(ユーザーのローカル AppData 配下に入れる。自動更新 git pull が書き込めるように)
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef StageDir
  #define StageDir "..\dist\stage\app"
#endif

[Setup]
AppId={{7E1C2D3A-5B4F-4C6E-9A1D-5F3E2B7C9A10}
AppName=シンプル同期メール
AppVersion={#AppVersion}
AppVerName=シンプル同期メール v{#AppVersion}
AppPublisher=hidetako
DefaultDirName={localappdata}\SimpleSyncMail
DisableProgramGroupPage=yes
DisableDirPage=no
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=MailApp-Setup-{#AppVersion}
SetupIconFile=..\MailApp.ico
UninstallDisplayIcon={app}\MailApp.ico
UninstallDisplayName=シンプル同期メール
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=no
; 電子署名(scripts/build-installer.js が MAILAPP_SIGN_CMD のあるときだけ指定する)。
; インストーラー本体だけでなく、アンインストーラーと、実行中に作られる一時コピーにも署名される
; (Windows 11 の保護機能は、この 3 つのどれに署名が無くても止める)
#ifdef SignToolName
SignTool={#SignToolName}
SignedUninstaller=yes
#endif

[Languages]
Name: "japanese"; MessagesFile: "compiler:Languages\Japanese.isl"

[Tasks]
Name: "desktopicon"; Description: "デスクトップにアイコンを作る"; GroupDescription: "追加のアイコン:"
Name: "startup"; Description: "Windows の起動時にメールアプリを自動で立ち上げる(画面は開かず裏で動く)"; GroupDescription: "自動起動:"; Flags: unchecked

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion overwritereadonly uninsremovereadonly
; 自動更新に使う .git(Windows では隠しフォルダなのでワイルドカードから漏れる。明示して入れる)
; (git は .git の中のファイルを読み取り専用にすることがある。上書きインストールで確認を出さずに置き換える)
Source: "{#StageDir}\.git\*"; DestDir: "{app}\.git"; Flags: recursesubdirs createallsubdirs ignoreversion overwritereadonly uninsremovereadonly

[InstallDelete]
; メイン用と職員用を入れ替えたとき、前の版にしか無いファイルを残さない。
; (職員用の設定 org-presets.json が残ると、メイン用を入れても職員用として動き、更新も職員用を取りに行ってしまう。
;  職員用のインストーラーの場合は、消したあとに改めて入る)
Type: files; Name: "{app}\org-presets.json"
Type: files; Name: "{app}\docs\staff-manual.pdf"
Type: files; Name: "{app}\docs\releases\staff.md"
Type: files; Name: "{app}\scripts\build-staff-manual.js"

[Icons]
Name: "{autoprograms}\シンプル同期メール"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\MailApp-App.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\MailApp.ico"; Comment: "メールアプリを開く"
Name: "{autoprograms}\シンプル同期メール (iPad からも使う LAN モード)"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\MailApp-App.vbs"" lan"; WorkingDir: "{app}"; IconFilename: "{app}\MailApp.ico"
Name: "{autoprograms}\シンプル同期メール を停止"; Filename: "{app}\MailApp-Stop.bat"; WorkingDir: "{app}"; IconFilename: "{app}\MailApp.ico"
Name: "{autodesktop}\シンプル同期メール"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\MailApp-App.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\MailApp.ico"; Tasks: desktopicon
Name: "{userstartup}\シンプル同期メール"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\MailApp-App.vbs"" quiet"; WorkingDir: "{app}"; IconFilename: "{app}\MailApp.ico"; Tasks: startup

[Run]
Filename: "{sys}\wscript.exe"; Parameters: """{app}\MailApp-App.vbs"""; WorkingDir: "{app}"; Description: "メールアプリを今すぐ開く"; Flags: postinstall nowait skipifsilent
; アプリ自身が画面なしで入れ直したとき(/RELAUNCH=1)は、終わったらアプリを起動し直す。
; /RELAUNCHARGS には起動の仕方が入る(quiet = 画面は開かない、lan = LAN モード)
Filename: "{sys}\wscript.exe"; Parameters: """{app}\MailApp-App.vbs"" {param:RELAUNCHARGS}"; WorkingDir: "{app}"; Flags: nowait; Check: RelaunchRequested

[UninstallRun]
Filename: "{cmd}"; Parameters: "/c ""{app}\MailApp-Stop.bat"""; WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "StopMailApp"

[Code]
{ 上書きインストールのとき、動いているアプリ(同梱の node.exe)を先に止める。
  止めずに進めると tools\node\node.exe の置き換えで「アクセスが拒否されました」になる }
procedure StopRunningApp();
var
  ResultCode: Integer;
  AppDir, StopBat, PsCmd: String;
begin
  AppDir := ExpandConstant('{app}');
  StopBat := AppDir + '\MailApp-Stop.bat';
  if FileExists(StopBat) then
    Exec(ExpandConstant('{cmd}'), '/c ""' + StopBat + '""', AppDir, SW_HIDE, ewWaitUntilTerminated, ResultCode);
  { 念のため、このフォルダの tools 配下から動いているプロセス(本体・監視役・入口)も止める }
  PsCmd := '-NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | ' +
    'Where-Object { $_.ExecutablePath -like ''' + AppDir + '\tools\*'' } | ' +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"';
  Exec('powershell.exe', PsCmd, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Sleep(2000);
end;

{ アプリ自身による入れ直し(lib/installer-update.js が /RELAUNCH=1 を付けて動かす)か }
function RelaunchRequested(): Boolean;
begin
  Result := ExpandConstant('{param:RELAUNCH|0}') = '1';
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if DirExists(ExpandConstant('{app}')) then
    StopRunningApp();
end;

[Messages]
; 設定・取り込んだメールは消さない(インストーラーが入れたファイルだけを削除する)
ConfirmUninstall=シンプル同期メール をアンインストールしますか?%n%n設定やこのPCに取り込んだメール(config.json・pop3 フォルダなど)は残ります。
