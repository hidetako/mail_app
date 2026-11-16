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

[Languages]
Name: "japanese"; MessagesFile: "compiler:Languages\Japanese.isl"

[Tasks]
Name: "desktopicon"; Description: "デスクトップにアイコンを作る"; GroupDescription: "追加のアイコン:"
Name: "startup"; Description: "Windows の起動時にメールアプリを自動で立ち上げる(画面は開かず裏で動く)"; GroupDescription: "自動起動:"; Flags: unchecked

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\シンプル同期メール"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\MailApp-App.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\MailApp.ico"; Comment: "メールアプリを開く"
Name: "{autoprograms}\シンプル同期メール (iPad からも使う LAN モード)"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\MailApp-App.vbs"" lan"; WorkingDir: "{app}"; IconFilename: "{app}\MailApp.ico"
Name: "{autoprograms}\シンプル同期メール を停止"; Filename: "{app}\MailApp-Stop.bat"; WorkingDir: "{app}"; IconFilename: "{app}\MailApp.ico"
Name: "{autodesktop}\シンプル同期メール"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\MailApp-App.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\MailApp.ico"; Tasks: desktopicon
Name: "{userstartup}\シンプル同期メール"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\MailApp-App.vbs"" quiet"; WorkingDir: "{app}"; IconFilename: "{app}\MailApp.ico"; Tasks: startup

[Run]
Filename: "{sys}\wscript.exe"; Parameters: """{app}\MailApp-App.vbs"""; WorkingDir: "{app}"; Description: "メールアプリを今すぐ開く"; Flags: postinstall nowait skipifsilent

[UninstallRun]
Filename: "{cmd}"; Parameters: "/c ""{app}\MailApp-Stop.bat"""; WorkingDir: "{app}"; Flags: runhidden; RunOnceId: "StopMailApp"

[Messages]
; 設定・取り込んだメールは消さない(インストーラーが入れたファイルだけを削除する)
ConfirmUninstall=シンプル同期メール をアンインストールしますか?%n%n設定やこのPCに取り込んだメール(config.json・pop3 フォルダなど)は残ります。
