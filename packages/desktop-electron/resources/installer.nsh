!include nsDialogs.nsh
!include LogicLib.nsh
!include FileFunc.nsh
!include StdUtils.nsh

# 品牌化安装向导：左侧品牌大图/内页条图走 electron-builder 的
# nsis.installerSidebar / installerHeader 配置（bitmaps 在 resources/ 下）。
# 这里只加一个带品牌图的欢迎页作为向导首页，文案用 NSIS 各语言默认值。
!ifndef BUILD_UNINSTALLER
  # 多页向导目前以「选择安装方式」开场，加一个带品牌图的欢迎页作为首页。
  # 文案用 NSIS 各语言自带默认值，en/zh 都能正确本地化。
  !macro customWelcomePage
    !insertmacro MUI_PAGE_WELCOME
  !macroend
!endif

Var ShengxueStandardShortcutName

LangString ShengxueAddDesktopShortcut 1033 "Add desktop shortcut"
LangString ShengxueAddDesktopShortcut 2052 "添加桌面快捷方式"
LangString ShengxueShortcutOptions 1033 "Shortcut Options"
LangString ShengxueShortcutOptions 2052 "快捷方式选项"

!macro SHENGXUE_STANDARD_SHORTCUT
  StrCpy $ShengxueStandardShortcutName "${SHORTCUT_NAME}"
  ${If} $LANGUAGE == 2052
  ${AndIf} "${SHORTCUT_NAME}" == "升学助手"
    StrCpy $ShengxueStandardShortcutName "升学助手"
  ${ElseIf} $LANGUAGE == 2052
  ${AndIf} "${SHORTCUT_NAME}" == "升学助手 Dev"
    StrCpy $ShengxueStandardShortcutName "升学助手 Dev"
  ${EndIf}
!macroend

!macro SHENGXUE_REMOVE_STANDARD_SHORTCUTS
  !insertmacro SHENGXUE_STANDARD_SHORTCUT
  Delete "$DESKTOP\$ShengxueStandardShortcutName.lnk"
  Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
  ${If} "${SHORTCUT_NAME}" == "升学助手"
    Delete "$DESKTOP\升学助手.lnk"
    Delete "$DESKTOP\Shengxue.lnk"
    Delete "$DESKTOP\爪印.lnk"
  ${ElseIf} "${SHORTCUT_NAME}" == "升学助手 Dev"
    Delete "$DESKTOP\升学助手 Dev.lnk"
    Delete "$DESKTOP\Shengxue Dev.lnk"
    Delete "$DESKTOP\爪印 Dev.lnk"
  ${EndIf}
!macroend

!macro SHENGXUE_REMOVE_STANDARD_SHORTCUTS_IN_ALL_INSTALL_SCOPES
  # 两个范围都尽力删除，不弹 UAC：per-user 安装对 Public Desktop 的残留
  # 本来就没权限清，强提权删除会同步卡住并多一次提权弹窗
  SetShellVarContext current
  !insertmacro SHENGXUE_REMOVE_STANDARD_SHORTCUTS
  SetShellVarContext all
  !insertmacro SHENGXUE_REMOVE_STANDARD_SHORTCUTS
!macroend

!macro SHENGXUE_RESTORE_INSTALL_SCOPE
  ${If} $installMode == "all"
    SetShellVarContext all
  ${Else}
    SetShellVarContext current
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER
  Var AddDesktopShortcutCheckbox
  Var AddDesktopShortcut

  # electron-builder 的 !addplugindir 排在自定义 include 之后，文件顶层的 Function
  # 在解析阶段拿不到 StdUtils 等插件命令；把 Function 放进宏体，随宏在注册插件后展开。
  !macro customPageAfterChangeDir
    Function "ShengxueDesktopShortcutPageCreate"
      ClearErrors
      ${GetParameters} $0
      ${GetOptions} $0 "--updated" $1
      ${IfNot} ${Errors}
        Abort
      ${EndIf}

      nsDialogs::Create 1018
      Pop $0
      ${If} $0 == error
        Abort
      ${EndIf}

      ${NSD_CreateCheckbox} 0 0 100% 12u "$(ShengxueAddDesktopShortcut)"
      Pop $AddDesktopShortcutCheckbox
      ${NSD_Check} $AddDesktopShortcutCheckbox
      nsDialogs::Show
    FunctionEnd

    Function "ShengxueDesktopShortcutPageLeave"
      StrCpy $AddDesktopShortcut "0"
      ${NSD_GetState} $AddDesktopShortcutCheckbox $AddDesktopShortcut
    FunctionEnd

    PageEx custom
      PageCallbacks ShengxueDesktopShortcutPageCreate ShengxueDesktopShortcutPageLeave
      Caption "$(ShengxueShortcutOptions)"
    PageExEnd
  !macroend

  # DSH 依赖闭包约 1.2 万个小文件。打包时 node_modules 被收成单个
  # node_modules.7z；更新时旧卸载器又会按 shengxue-deps-revision /
  # shengxue-deps-manifest 保留依赖树。revision 没变时这里完全跳过解包；
  # revision 变了才先解到临时目录，再用 robocopy 镜像同步变化并删除过期文件，
  # 避免直接 Nsis7z 覆盖造成的混合依赖。
  !macro customFiles_x64
    ${If} ${FileExists} "$INSTDIR\resources\app\node_modules.7z"
      StrCpy $R8 ""
      StrCpy $R9 ""

      ${If} ${FileExists} "$INSTDIR\resources\app\shengxue-deps-revision"
        ClearErrors
        FileOpen $R2 "$INSTDIR\resources\app\shengxue-deps-revision" r
        ${IfNot} ${Errors}
          FileRead $R2 $R8
          FileClose $R2
        ${EndIf}
      ${EndIf}

      ${If} ${FileExists} "$INSTDIR\resources\app\node_modules\shengxue-deps-revision"
        ClearErrors
        FileOpen $R2 "$INSTDIR\resources\app\node_modules\shengxue-deps-revision" r
        ${IfNot} ${Errors}
          FileRead $R2 $R9
          FileClose $R2
        ${EndIf}
      ${EndIf}

      StrCpy $R7 "clean"
      ${If} $R8 != ""
      ${AndIf} $R9 != ""
      ${AndIf} ${FileExists} "$INSTDIR\resources\app\node_modules\shengxue-deps-manifest"
        ${If} $R8 == $R9
        ${AndIf} ${FileExists} "$INSTDIR\resources\app\node_modules\openai\package.json"
          StrCpy $R7 "reuse"
        ${Else}
          StrCpy $R7 "sync"
        ${EndIf}
      ${EndIf}

      StrCpy $R1 $OUTDIR
      ${If} $R7 == "reuse"
        DetailPrint "依赖未变化，复用现有依赖文件..."
      ${ElseIf} $R7 == "sync"
        DetailPrint "依赖有更新：正在解压新版依赖包..."
        CreateDirectory "$PLUGINSDIR\shengxue-deps-out"
        SetOutPath "$PLUGINSDIR\shengxue-deps-out"
        Nsis7z::Extract "$INSTDIR\resources\app\node_modules.7z"
        Pop $R0
        SetOutPath $R1
        ${IfNot} ${FileExists} "$PLUGINSDIR\shengxue-deps-out\node_modules\openai\package.json"
          MessageBox MB_ICONEXCLAMATION|MB_OK "依赖解包失败，请重新安装。"
          Quit
        ${EndIf}
        # 归档刻意不含 exe/dll/node 等需散放签名的二进制；外层 app 包解到
        # $PLUGINSDIR\7z-out 后这些文件仍在临时树里。先把它们补进依赖暂存树，
        # 再用 robocopy /MIR 做一次真正的镜像同步：只复制变化的文件，同时删除
        # 新版已经不存在的旧文件。CopyFiles 全量覆盖不会清理 stale files。
        ${IfNot} ${FileExists} "$PLUGINSDIR\7z-out\resources\app\node_modules\*.*"
          MessageBox MB_ICONEXCLAMATION|MB_OK "依赖暂存文件不完整，请重新安装。"
          Quit
        ${EndIf}
        CreateDirectory "$PLUGINSDIR\shengxue-deps-out\node_modules"
        ClearErrors
        CopyFiles /SILENT "$PLUGINSDIR\7z-out\resources\app\node_modules\*" "$PLUGINSDIR\shengxue-deps-out\node_modules"
        ${If} ${Errors}
          MessageBox MB_ICONEXCLAMATION|MB_OK "依赖暂存文件不完整，请重新安装。"
          Quit
        ${EndIf}
        CopyFiles /SILENT "$INSTDIR\resources\app\shengxue-deps-revision" "$PLUGINSDIR\shengxue-deps-out\node_modules"
        CopyFiles /SILENT "$INSTDIR\resources\app\shengxue-deps-manifest" "$PLUGINSDIR\shengxue-deps-out\node_modules"
        CreateDirectory "$INSTDIR\resources\app\node_modules"

        DetailPrint "正在同步依赖文件（只复制有变化的文件）..."
        nsExec::ExecToStack '"$WINDIR\System32\robocopy.exe" "$PLUGINSDIR\shengxue-deps-out\node_modules" "$INSTDIR\resources\app\node_modules" /MIR /COPY:DAT /DCOPY:T /R:2 /W:1 /NFL /NDL /NJH /NJS /NP'
        Pop $R4
        Pop $R5
        ${If} $R4 > 7
          DetailPrint "依赖同步失败：$R5"
          MessageBox MB_ICONEXCLAMATION|MB_OK "依赖文件更新失败，请关闭应用后重试。"
          Quit
        ${EndIf}
      ${Else}
        DetailPrint "正在解压依赖文件（约一万个文件，首次安装需要一两分钟）..."
        SetOutPath "$INSTDIR\resources\app"
        Nsis7z::Extract "$INSTDIR\resources\app\node_modules.7z"
        Pop $R0
        SetOutPath $R1
        # 哨兵必须是只在归档里存在的文件：散放签名的 exe 会提前建出
        # node_modules\@deepseek-ai 等目录，按目录判断会把解包失败误判成成功
        ${IfNot} ${FileExists} "$INSTDIR\resources\app\node_modules\openai\package.json"
          MessageBox MB_ICONEXCLAMATION|MB_OK "依赖解包失败，请重新安装。"
          Quit
        ${EndIf}
      ${EndIf}

      CopyFiles /SILENT "$INSTDIR\resources\app\shengxue-deps-revision" "$INSTDIR\resources\app\node_modules"
      CopyFiles /SILENT "$INSTDIR\resources\app\shengxue-deps-manifest" "$INSTDIR\resources\app\node_modules"
      Delete "$INSTDIR\resources\app\node_modules.7z"
      DetailPrint "依赖文件就绪，正在完成安装..."
    ${EndIf}
  !macroend

  !macro customInstall
    # 强制/静默启动也直接用已安装的 exe，不依赖开始菜单快捷方式。
    StrCpy $launchLink "$appExe"
    ClearErrors
    ${GetParameters} $0
    ${GetOptions} $0 "--updated" $1
    ${IfNot} ${Errors}
      StrCpy $AddDesktopShortcut "SHENGXUE_SKIP_DESKTOP_SHORTCUT"
    ${EndIf}

    ${If} $AddDesktopShortcut == ${BST_CHECKED}
      !insertmacro SHENGXUE_STANDARD_SHORTCUT
      !insertmacro SHENGXUE_REMOVE_STANDARD_SHORTCUTS_IN_ALL_INSTALL_SCOPES
      !insertmacro SHENGXUE_RESTORE_INSTALL_SCOPE
      CreateShortCut "$DESKTOP\$ShengxueStandardShortcutName.lnk" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$DESKTOP\$ShengxueStandardShortcutName.lnk" "${APP_ID}"
    ${EndIf}
  !macroend

  !macro customFinishPage
    # 完成页保留默认勾选的「运行升学助手」：ShellAsUser 以登录用户身份拉起
    # 已安装的 exe（不经快捷方式，未勾选桌面快捷方式也能启动）；
    # 更新安装保留 electron-builder 约定的 --updated 参数。
    Function "ShengxueStartInstalledApp"
      SetOutPath "$INSTDIR"
      StrCpy $1 ""
      ${If} ${isUpdated}
        StrCpy $1 "--updated"
      ${EndIf}
      # $appExe 与 ${APP_EXECUTABLE_FILENAME} 都在后续 include 里才声明，本函数编译时引用不到；
      # PRODUCT_FILENAME 是命令行 define，开头就可用（同 APP_EXECUTABLE_FILENAME 口径：${PRODUCT_FILENAME}.exe）
      ${StdUtils.ExecShellAsUser} $0 "$INSTDIR\${PRODUCT_FILENAME}.exe" "open" "$1"
    FunctionEnd

    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "ShengxueStartInstalledApp"
    !insertmacro MUI_PAGE_FINISH
  !macroend
!endif

!ifdef BUILD_UNINSTALLER
  Var ShengxuePreserveDeps

  # 与 app-builder-lib 的 un.atomicRMDir 相同，但更新安装时可有条件跳过
  # resources\app\node_modules。跳过的前提是这个目录里有本次机制写下的
  # revision + manifest；否则仍按官方逻辑逐文件搬空，保证损坏/旧版安装能完整重置。
  Function un.shengxueAtomicRMDir
    Exch $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4

    StrCpy $R3 "$INSTDIR$R0\*.*"
    FindFirst $R1 $R2 $R3

    loop:
      StrCmp $R2 "" break

      StrCmp $R2 "." continue
      StrCmp $R2 ".." continue

      StrCpy $R4 "$R0\$R2"
      ${If} $ShengxuePreserveDeps == "1"
      ${AndIf} $R4 == "\resources\app\node_modules"
        Goto continue
      ${EndIf}

      IfFileExists "$INSTDIR$R0\$R2\*.*" isDir isNotDir

      isDir:
        CreateDirectory "$PLUGINSDIR\old-install$R0\$R2"

        Push "$R0\$R2"
        Call un.shengxueAtomicRMDir
        Pop $R3

        ${if} $R3 != 0
          Goto done
        ${endIf}

        Goto continue

      isNotDir:
        ClearErrors
        Rename "$INSTDIR$R0\$R2" "$PLUGINSDIR\old-install$R0\$R2"

        # Ignore errors when renaming ourselves.
        StrCmp "$R0\$R2" "Uninstall ${PRODUCT_FILENAME}.exe" 0 +2
        ClearErrors

        IfErrors 0 +3
        StrCpy $R3 "$INSTDIR$R0\$R2"
        Goto done

      continue:
        FindNext $R1 $R2
        Goto loop

    break:
      StrCpy $R3 0

    done:
      FindClose $R1

      StrCpy $R0 $R3

      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Exch $R0
  FunctionEnd

  Function un.shengxueRestoreFiles
    Exch $R0
    Push $R1
    Push $R2
    Push $R3

    StrCpy $R3 "$PLUGINSDIR\old-install$R0\*.*"
    FindFirst $R1 $R2 $R3

    restoreLoop:
      StrCmp $R2 "" restoreBreak

      StrCmp $R2 "." restoreContinue
      StrCmp $R2 ".." restoreContinue

      IfFileExists "$INSTDIR$R0\$R2\*.*" restoreIsDir restoreIsNotDir

      restoreIsDir:
        CreateDirectory "$INSTDIR$R0\$R2"

        Push "$R0\$R2"
        Call un.shengxueRestoreFiles
        Pop $R3

        Goto restoreContinue

      restoreIsNotDir:
        Rename "$PLUGINSDIR\old-install$R0\$R2" "$INSTDIR$R0\$R2"

      restoreContinue:
        FindNext $R1 $R2
        Goto restoreLoop

    restoreBreak:
      StrCpy $R0 0
      FindClose $R1

      Pop $R3
      Pop $R2
      Pop $R1
      Exch $R0
  FunctionEnd

  !macro customRemoveFiles
    ${if} ${isUpdated}
      StrCpy $ShengxuePreserveDeps "0"
      ${If} ${FileExists} "$INSTDIR\resources\app\node_modules\shengxue-deps-revision"
      ${AndIf} ${FileExists} "$INSTDIR\resources\app\node_modules\shengxue-deps-manifest"
        StrCpy $ShengxuePreserveDeps "1"
      ${EndIf}

      CreateDirectory "$PLUGINSDIR\old-install"

      Push ""
      Call un.shengxueAtomicRMDir
      Pop $R0

      ${if} $R0 != 0
        DetailPrint "File is busy, aborting: $R0"

        Push ""
        Call un.shengxueRestoreFiles
        Pop $R0

        Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
      ${endif}

      # Move out of $INSTDIR so it can be removed. 只有在没有可复用依赖树时
      # 才执行官方最后的整目录递归删除；否则 node_modules 必须留下来给新版复用。
      SetOutPath $TEMP
      ${If} $ShengxuePreserveDeps != "1"
        RMDir /r $INSTDIR
      ${EndIf}
    ${else}
      SetOutPath $TEMP
      RMDir /r $INSTDIR
    ${endif}
  !macroend

  !macro customUnInstall
    ClearErrors
    ${GetParameters} $0
    ${GetOptions} $0 "--updated" $1
    ${If} ${Errors}
      !insertmacro SHENGXUE_RESTORE_INSTALL_SCOPE
      !insertmacro SHENGXUE_REMOVE_STANDARD_SHORTCUTS
    ${EndIf}
  !macroend
!endif
