; Guys 一键安装程序（Windows x64）
; 用 NSIS 3 + Linux 版 makensis 直接编译（不依赖 wine）。
;
; 设计：
; - 一键：双击 Setup → 选安装目录（默认 %LOCALAPPDATA%\Programs\Guys，会记住上次选过的位置）→ 进度页 → 装完启动
; - 按用户安装（RequestExecutionLevel user），不需要管理员权限
; - 桌面 + 开始菜单快捷方式；控制面板「应用和功能」里有卸载项
; - 用户数据不放在安装目录：桌面版把连接/历史存在 %APPDATA%\Guys\guys-data，
;   换目录、覆盖升级、卸载都不会碰它（老版本在安装目录下的 guys-data 会在首次启动时迁移）
; - 静默安装 /S 供应用内更新使用：沿用注册表里记住的安装目录覆盖安装
;
; 编译参数：makensis -DPAYLOAD_DIR=... -DOUTFILE=... -DAPP_VERSION=... -DICON=... guys.nsi

Unicode true
ManifestDPIAware true
SetCompressor /SOLID lzma
SetCompressorDictSize 24

!ifndef APP_VERSION
  !define APP_VERSION "1.7.0"
!endif
!ifndef PAYLOAD_DIR
  !error "PAYLOAD_DIR not defined"
!endif
!ifndef OUTFILE
  !error "OUTFILE not defined"
!endif
!ifndef ICON
  !define ICON "icon.ico"
!endif

!define APP_NAME "Guys"
!define APP_EXE "Guys.exe"
!define UNINSTALL_EXE "Uninstall Guys.exe"
!define REG_UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\Guys"
!define REG_APP "Software\Guys"

LoadLanguageFile "${NSISDIR}\Contrib\Language files\SimpChinese.nlf"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\Guys"
InstallDirRegKey HKCU "${REG_APP}" "InstallDir"
RequestExecutionLevel user
BrandingText "${APP_NAME} ${APP_VERSION}"
Icon "${ICON}"
UninstallIcon "${ICON}"
ShowInstDetails nevershow
ShowUninstDetails nevershow

; 版本信息（在「属性 → 详细信息」里能看到）
!ifndef APP_VERSION_QUAD
  !define APP_VERSION_QUAD "1.7.0.0"
!endif
VIProductVersion "${APP_VERSION_QUAD}"
VIAddVersionKey /LANG=2052 "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=2052 "FileDescription" "${APP_NAME} 安装程序"
VIAddVersionKey /LANG=2052 "CompanyName" "Guys"
VIAddVersionKey /LANG=2052 "LegalCopyright" "MIT License"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${APP_VERSION}"

; 安装：目录选择页 + 进度页（不显示文件明细），装完自动关闭
DirText "选择 Guys 的安装位置。默认装在当前用户目录下，不需要管理员权限；升级时会覆盖到同一个目录。"
Page directory
Page instfiles

; 卸载：确认页 + 进度页
UninstPage uninstConfirm
UninstPage instfiles

Function .onInit
  ; 自定义目录页的提示
  ; （DirText 必须在 Page 前声明，这里用 LangString 的方式在下面补）
  ; 升级覆盖时，上一版还在跑的 Guys 会锁住文件：先请它退出（没有进程也无所谓）
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /IM ${APP_EXE}'
  Pop $0
FunctionEnd

Function un.onInit
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /IM ${APP_EXE}'
  Pop $0
FunctionEnd

Section "Install"
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  SetOverwrite on

  ; 整个 win-unpacked 目录（Guys.exe + Electron 运行时 + app.asar + web/ + assets/）
  File /r "${PAYLOAD_DIR}/*"

  ; 快捷方式
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0

  ; 卸载程序 + 注册表（控制面板「应用和功能」）
  WriteUninstaller "$INSTDIR\${UNINSTALL_EXE}"
  WriteRegStr HKCU "${REG_APP}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${REG_UNINSTALL}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${REG_UNINSTALL}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${REG_UNINSTALL}" "Publisher" "Guys"
  WriteRegStr HKCU "${REG_UNINSTALL}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKCU "${REG_UNINSTALL}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${REG_UNINSTALL}" "UninstallString" '"$INSTDIR\${UNINSTALL_EXE}"'
  WriteRegStr HKCU "${REG_UNINSTALL}" "QuietUninstallString" '"$INSTDIR\${UNINSTALL_EXE}" /S'
  WriteRegDWORD HKCU "${REG_UNINSTALL}" "NoModify" 1
  WriteRegDWORD HKCU "${REG_UNINSTALL}" "NoRepair" 1
SectionEnd

Function .onInstSuccess
  ; 装完直接打开：双击一次安装包，看到的就是 Guys 的窗口
  SetAutoClose true
  ExecShell "" "$INSTDIR\${APP_EXE}"
FunctionEnd

Section "Uninstall"
  SetShellVarContext current

  ; 快捷方式
  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  RMDir "$SMPROGRAMS\${APP_NAME}"

  ; 注册表
  DeleteRegKey HKCU "${REG_UNINSTALL}"
  DeleteRegKey HKCU "${REG_APP}"

  ; 程序文件（用户数据在 %APPDATA%\Guys\guys-data，不在这里；老版本残留的 guys-data 也不主动删）
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\*.pak"
  Delete "$INSTDIR\*.dat"
  Delete "$INSTDIR\*.bin"
  Delete "$INSTDIR\*.exe"
  Delete "$INSTDIR\*.json"
  Delete "$INSTDIR\*.html"
  Delete "$INSTDIR\*.txt"
  RMDir /r "$INSTDIR\locales"
  RMDir /r "$INSTDIR\resources"
  Delete "$INSTDIR\${UNINSTALL_EXE}"
  RMDir "$INSTDIR"

  ; 如果用户选过非默认目录（没写 guys-data），这个 RMDir 已经把空目录删掉了
SectionEnd