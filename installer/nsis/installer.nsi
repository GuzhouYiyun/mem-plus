; mem-plus installer -- NSIS.
;
; Why NSIS: the target is a wizard, not a script. MUI2 supplies the page flow, the
; component picker, the directory browser, the progress display and a working
; uninstaller, all of it battle-tested on every Windows. The payload is embedded,
; so the exe installs with no network and no helper tools.
;
; Build: build.ps1 runs `npm pack` first, unpacks the tarball into payload\, then
; calls makensis on this file. Nothing here unpacks a .tar.gz at install time --
; that would mean shelling out to tar.exe or PowerShell, and an installer that can
; fail because a helper tool is missing is not worth the few hundred KB.
;
; ORDER MATTERS IN THIS FILE. Sections come before functions, because a section id
; becomes a macro only at the point makensis reaches its declaration, and .onInit
; refers to ${SecVectors}. Move the sections down and the build fails at that line.

Unicode true

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "version.nsh"
!include "runtime-zip.nsh"
!include "nsis-paths.nsh"
!include "LogicLib.nsh"
!include "nsDialogs.nsh"

Name        "mem-plus"
OutFile     "dist/mem-plus-installer-${MEMPLUS_VERSION}.exe"
; Placeholder only. .onInit replaces $INSTDIR with the path OpenCode actually
; scans, because this literal is wrong for anyone who has set either of the two
; environment variables below -- see ResolveInstallDir.
InstallDir  "$PROFILE\.config\opencode\plugins\mem-plus"
InstallDirRegKey HKCU "Software\mem-plus" "InstallDir"

; A plugin lives in the user's own profile. Asking for elevation would put a UAC
; prompt in front of every install for something that does not need one.
RequestExecutionLevel user

; LZMA in solid mode: the vendored openclaw tree is ~2550 small files, and they
; compress far better as one block than one by one.
SetCompressor /SOLID lzma
SetCompressorDictSize 32

VIProductVersion "${MEMPLUS_VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName"     "mem-plus"
VIAddVersionKey /LANG=2052 "ProductVersion"  "${MEMPLUS_VERSION}"
VIAddVersionKey /LANG=2052 "FileDescription" "mem-plus 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion"     "${MEMPLUS_VERSION}"
VIAddVersionKey /LANG=2052 "CompanyName"     "mem-plus"
VIAddVersionKey /LANG=2052 "LegalCopyright"  "MIT"

!define MUI_ABORTWARNING
ManifestDPIAware true
SetFont "Microsoft YaHei UI" 9
BrandingText "mem-plus  ${MEMPLUS_VERSION}"
Caption "mem-plus  ·  安装与更新"
UninstallCaption "mem-plus  ·  卸载"
!define MUI_ICON "dist\art\setup.ico"
!define MUI_UNICON "dist\art\remove.ico"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP "dist\art\setup-banner.bmp"
!define MUI_HEADERIMAGE_UNBITMAP "dist\art\remove-banner.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP "dist\art\setup-panel.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "dist\art\remove-panel.bmp"
!define MUI_BGCOLOR "102C45"
!define MUI_TEXTCOLOR "FFFFFF"
Var SetupAction
Var RestartChoice
Var RestartBox
Var ChangeFolder
Var FolderBox
Var ResultText
Var DataNotice
Var SetupFailure

; Component page layout -- KEPT AS A RECORD ONLY. There is no component page (see the
; page list); this define and the layout measurements below survive because a page
; could come back and re-deciding it from scratch is how it got measured the first
; time. MUI2 ships three dialog templates for that page and the measurements pick
; one of them:
;
;   default    components list and description side by side, each half the
;              available height. Measured on this build: list at x=179 w=147,
;              description at x=341 w=134. The list is half as wide as it could be
;              and the text truncates mid-character.
;   SMALLDESC  list on top spanning the full width, description as a banner
;              underneath -- the layout shipping installers use. Measured: list at
;              x=179 w=293 (twice the default) h=98, description at x=179 y=252
;              w=293.
;   NODESC     full-width list, no description at all. Not usable here: the
;              description is how "what is this component" gets said.
;
; Sizes above are from enumerating the real controls of both builds, not from the
; template source -- MUI2 bakes them into modern*.exe and offers no width define,
; so the template choice is the only lever there is.
!define MUI_COMPONENTSPAGE_SMALLDESC
; WHY THERE IS NO RESTART CHECKBOX HERE
;
; A "restart OpenCode now?" checkbox on the finish page is what a real installer has, and
; this one should have it too. It does not, because MUI2 gives no way to add a control to
; that page, and that was verified against the installed MUI2 rather than assumed:
;
;   MUI_FINISHPAGE_RUN        removed in MUI2 (MUI v1 only); defining it is silently ignored
;   MUI_FINISHPAGE_CHECKBOX   does not exist in this build at all -- 0 hits in
;                              Contrib\Modern UI 2\{Pages,Interface,Localization,MUI2}.nsh
;   PageEx MUI_PAGE_FINISH    refused by makensis: PageEx accepts only
;                              custom|license|components|directory|instfiles|uninstConfirm,
;                              so the finish page cannot be wrapped either
;
; The escape hatch is a hand-built page (`PageEx custom` + nsDialogs), which is how
; Clash Verge does it -- NSIS + nsDialogs with its own bitmap and no MUI2 at all. That was
; built here and it COMPILED, but at runtime the page never appeared: clicking through from
; instfiles closed the installer instead. A page that compiles but is never shown cannot
; be debugged from a build log, and the failure mode of leaving it in was an installer that
; exits without a finish page. So it was removed rather than shipped, and the restart stays
; in SecReload where it is observable and has been working since 2026-10-11.
;
; Recorded so this is not re-attempted from scratch: the blocker is MUI2's, not NSIS's, and
; the first thing to try next time is a self-contained NSIS page with no MUI2 in it at all.
!define MUI_FINISHPAGE_TITLE "$SetupAction完成"
; Two things only, because that is all a user can act on at this point: it
; finished, and one file is still theirs to fetch. The earlier version of this
; also listed the install path, how to verify the memory browser, how to uninstall,
; and a fallback note about vector search -- none of which the person clicking
; "完成" needed at that moment, and together they filled the page.
;
; The vector note in particular had become false: the runtime is installed on
; every install now, so there is no "component not installed" case left to
; explain. Its replacement is the model, which the installer never bundles.
; "安装成功。" is the wording the owner asked for. An earlier revision opened with
; "mem-plus 已安装。" to pair with the uninstaller's "mem-plus 已卸载。"; that was
; solving for symmetry nobody asked for, and "口语化严重" was about the welcome
; page's opening, not this one.
; The model path in the text below is $INSTDIR, not a profile literal (changed
; 2026-11-04). The old `$PROFILE\.config\opencode\mem-plus\models\` hard-coded
; the `.config\opencode` segment at COMPILE time, so anyone with
; XDG_CONFIG_HOME or OPENCODE_CONFIG_DIR set was pointed at a directory the
; plugin never reads -- only machines with nothing set got a correct answer.
; $INSTDIR is dynamic in both directions that matter: it is whatever the user
; picked on the directory page (or /D=, or the registry), and it is the location
; defaultModelDir() checks FIRST -- plugin-root models/ wins over the state
; root -- so the path shown is both the user's own choice and a branch that is
; guaranteed to be picked up. Expansion of $INSTDIR in page text is the same
; runtime mechanism the welcome and uninstall-confirm pages already rely on.
!define MUI_FINISHPAGE_TEXT "mem-plus ${MEMPLUS_VERSION} 已就绪。$\r$\n$\r$\n$ResultText$\r$\n$\r$\n全文检索无需模型。需要语义检索时，请在「记忆管理中心 → 设置」中配置 bge-m3 模型。"
!define MUI_FINISHPAGE_LINK "打开插件文件夹"
!define MUI_FINISHPAGE_LINK_LOCATION "$INSTDIR"
!define MUI_FINISHPAGE_LINK_COLOR "83E9D1"

; Not an instruction any more. The installer stops OpenCode itself with
; `opencode service stop` before writing and starts it again afterwards, so the
; only thing worth saying here is that an in-progress session will be
; interrupted -- which the user should know before clicking through, not after.
Page custom SetupOverview SetupLeave
!define MUI_PAGE_CUSTOMFUNCTION_PRE DirectoryPre
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DetectSetupAction
!define MUI_PAGE_HEADER_TEXT "选择插件位置"
!define MUI_PAGE_HEADER_SUBTEXT "请使用 OpenCode 扫描的插件目录。"
!define MUI_DIRECTORYPAGE_TEXT_TOP "此处只更改插件位置。已有记忆、设置和模型不会随插件迁移。"
!define MUI_DIRECTORYPAGE_TEXT_DESTINATION "插件文件夹"

; The uninstaller is a normal MUI2 wizard, not a bare "are you sure" box. It says
; which plugin directory it will remove and offers a separate, explicit choice
; for memory data; the default leaves that data intact.
; $INSTDIR is used rather than a literal profile path, because with
; OPENCODE_CONFIG_DIR or XDG_CONFIG_HOME set the plugin is not under the profile
; and a literal here would name a directory that is not the one being touched.
!insertmacro MUI_PAGE_DIRECTORY
!define MUI_PAGE_HEADER_TEXT "正在$SetupAction mem-plus"
!define MUI_PAGE_HEADER_SUBTEXT "正在校验文件并安装依赖。可展开详情查看进度。"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!define MUI_PAGE_HEADER_TEXT "卸载 mem-plus"
!define MUI_PAGE_HEADER_SUBTEXT "从当前 Windows 账户移除 OpenCode 记忆插件。"
!define MUI_UNCONFIRMPAGE_TEXT_TOP "卸载会移除插件和依赖。记忆、设置和模型默认保留，下一页可以更改。$\r$\n$\r$\n如果 OpenCode 正在运行，卸载时会重启它。请先完成正在执行的任务。"
!define MUI_UNCONFIRMPAGE_TEXT_LOCATION "插件位置"
!insertmacro MUI_UNPAGE_CONFIRM
UninstPage custom un.MemoryOptionsCreate un.MemoryOptionsLeave
!define MUI_PAGE_HEADER_TEXT "正在卸载 mem-plus"
!define MUI_PAGE_HEADER_SUBTEXT "正在移除插件并检查文件占用。"
!insertmacro MUI_UNPAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "卸载完成"
!define MUI_FINISHPAGE_TEXT "已从 Windows 应用列表移除 mem-plus。$\r$\n$\r$\n$ResultText"
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "SimpChinese"

Var Vectors
; Decided once in SecDeps and consumed by both the npm and the bun call, so the
; install-flags question is asked once instead of being duplicated into a
; fallback that could answer it differently.
Var InstallFlags

; State root (<config>\mem-plus), resolved at install time for the pre-downloaded
; runtime zip. Deliberately separate from ResolveInstallDir: that function returns
; early when /D= or the registry already supplied $INSTDIR, while this one must
; always ask OpenCode -- a /D= test install has to redirect the runtime copy too,
; or it writes 36 MB into the live state root. See ResolveStateDir.
Var StateRoot
Var PurgeMemoryData
Var MemoryDataCheckbox
Var UninstallError
Var UninstallReleaseError
Var UninstallIdentity

!include "uninstall-support.nsh"
!include "setup-wizard.nsh"

; ------------------------------------------------------------------- where --
; OpenCode discovers plugins by scanning <config>/plugins/*, and "config" is not
; always ~/.config/opencode. Measured on this machine with `opencode debug paths`
; (2026-10-11), which is the authoritative answer because it is OpenCode itself
; reporting, not a guess about its layout:
;
;   nothing set                     -> C:\Users\<you>\.config\opencode
;   OPENCODE_CONFIG_DIR=C:\ocd1      -> C:\ocd1                  (wins, no "opencode" appended)
;   XDG_CONFIG_HOME=C:\xdg1          -> C:\xdg1\opencode
;   both set                         -> C:\ocd1                  (OPENCODE_CONFIG_DIR wins)
;
; Note the asymmetry in the second row: OPENCODE_CONFIG_DIR *is* the config
; directory, while XDG_CONFIG_HOME is its parent. Getting that wrong puts the
; plugin one level above where OpenCode looks, which is a silent failure -- the
; install succeeds, the plugin never loads, and nothing anywhere says why.
;
; The plugin's own paths.ts resolves configHome() the same way (XDG_CONFIG_HOME
; else ~/.config), so it was already correct and the installer was the odd one out.
;
; An env var is read at install time, not compile time, so this has to be runtime
; code: `!ifenv` would test the build machine, which is the wrong machine.
; ---------------------------------------------------------------- upgrade --
; sync-payload.mjs is the sole upgrade publisher. It validates incoming hashes
; before changing $INSTDIR; if both Node and bun fail, installation stops.
; No delete-all/write fallback may expose a missing or mixed plugin generation.

Function ResolveInstallDir
  ; The compile-time default, spelled out again so the comparison below has
  ; something to compare against. Keep the two byte-identical or every install
  ; re-resolves and throws away the directory the user picked.
  StrCpy $3 "$PROFILE\.config\opencode\plugins\mem-plus"
  ${If} $INSTDIR != $3
    Return          ; /D= or InstallDirRegKey already supplied one; leave it alone
  ${EndIf}

  ; Ask OpenCode rather than reimplementing its resolution rules. `debug paths`
  ; already knows about OPENCODE_CONFIG_DIR and XDG_CONFIG_HOME, including the
  ; asymmetry between them -- which is exactly the part worth not reimplementing.
  ; Measured on this machine, 2026-10-11:
  ;
  ;   nothing set                -> C:\Users\<you>\.config\opencode
  ;   OPENCODE_CONFIG_DIR=C:\ocd1 -> C:\ocd1             (it IS the config dir)
  ;   XDG_CONFIG_HOME=C:\xdg1     -> C:\xdg1\opencode    (parent, plus "opencode")
  ;   both                       -> C:\ocd1             (the former wins)
  ;
  ; Getting that asymmetry wrong puts the plugin one level off, and it fails
  ; silently: the install reports success and the plugin is simply never loaded.
  ;
  ; `opencode debug paths config` prints ONE path and nothing else. Measured on this
  ; machine it is exactly `C:\Users\21991\.config\opencode` + CRLF -- 33 bytes, no column
  ; label, no alignment -- so the only thing to remove is the terminator. Asking the tool
  ; for the value beats parsing its human-readable table, and the previous version parsed
  ; the table and was wrong twice over:
  ;
  ;   * `for /f "tokens=*" %a in ('opencode debug paths ^| findstr /b config')` emitted the
  ;     WHOLE line, `config     C:\...`. `tokens=*` drops leading whitespace only, never
  ;     the label, so the path that got appended was `config     C:\...\plugins\mem-plus`
  ;     -- no drive letter, not a directory that can exist.
  ;   * the `^|` is only correct at one parse depth. `for /f ('...')` hands the quoted
  ;     command to a NESTED `cmd /c`, and whether the outer parse eats the caret depends
  ;     on how the command line was quoted. Under nsExec it did not: the nested cmd saw a
  ;     literal `^|`, opencode was handed `^|` and `findstr` as arguments, and the call
  ;     exited 1 with no output and no file. Measured -- `where opencode > file` through
  ;     the same nsExec worked, so the fault is the nested parse, not PATH.
  ;
  ; And that second failure is what hid the first: no file means FileOpen fails, which
  ; returns early, which leaves $INSTDIR at the compile-time default. On a machine with
  ; neither XDG_CONFIG_HOME nor OPENCODE_CONFIG_DIR the default happens to be the right
  ; answer, so the broken branch looked like a working one for as long as nobody set those
  ; variables. There is no pipeline here now, so there is no nested parse to get wrong.
  nsExec::ExecToStack 'cmd /c opencode debug paths config > "$TEMP\mp-oc-config.txt" 2>&1'
  Pop $0
  Pop $9      ; the path also lands on stdout; the file is what gets read

  FileOpen $1 "$TEMP\mp-oc-config.txt" r
  ${If} $1 == ""
    DetailPrint "未能向 OpenCode 询问配置目录，使用默认路径：$INSTDIR"
    Return
  ${EndIf}
  FileRead $1 $2
  FileClose $1
  ; FileRead hands back the line WITH its terminator attached. NSIS 3.13 showed the
  ; same behavior in the superseded upgrade-manifest reader; `StrCpy -1` removes it.
  StrCpy $2 "$2" -1

  ${If} $2 == ""
    DetailPrint "OpenCode 未报告配置目录，使用默认路径：$INSTDIR"
    Return
  ${EndIf}

  ; Reject anything that is not a rooted path before it becomes $INSTDIR. This is the
  ; check the old version lacked and would have caught the label bug on its own: the
  ; parsed value there started with `config`, not a drive. Falling back is the safe
  ; outcome, because the default at least exists -- a garbage $INSTDIR installs into a
  ; directory OpenCode never scans and reports success.
  ;
  ; Rooted means `X:\...` (character 2 is a colon) or a UNC `\\server\share` (character 1
  ; is a backslash). Compared by value rather than by `?:`: LogicLib's `${If}` string
  ; equality does not treat `?` as a wildcard, so the wildcard form rejected every real
  ; path and sent valid installs back to the default. That was measured, not reasoned --
  ; an extracted-verbatim probe resolved `C:\...\Temp\opencode\cfgtest` and then installed
  ; to `$PROFILE\.config\opencode\plugins\mem-plus` instead.
  StrCpy $3 "$2" 1 1
  StrCpy $4 "$2" 1 0
  StrCpy $5 "\\"
  ${If} $3 == ":"
    Goto accept
  ${EndIf}
  ${If} $4 == $5
    Goto accept
  ${EndIf}
  DetailPrint "OpenCode 报告的配置目录不是绝对路径，改用默认路径：$INSTDIR"
  Goto use_default

accept:
  StrCpy $INSTDIR "$2\plugins\mem-plus"
  DetailPrint "OpenCode 配置目录：$2"
  Goto done
use_default:
  StrCpy $INSTDIR "$PROFILE\.config\opencode\plugins\mem-plus"
done:
  Delete "$TEMP\mp-oc-config.txt"
FunctionEnd

; Historical: the prior state-root resolver asked OpenCode's CLI for its config
; directory and used that value for the pre-downloaded runtime zip.
;
; The current resolver follows paths.ts directly: XDG_CONFIG_HOME, otherwise
; ~/.config. OPENCODE_CONFIG_DIR selects plugin discovery, not plugin state.
; Resolve it separately from ResolveInstallDir, which follows plugin discovery.
;
; Failure is not fatal and must not guess: an empty $StateRoot means "skip the
; runtime copy", the plugin then downloads on first run (the pre-feature
; behaviour), and nothing writes 36 MB to a path no reader will ever check.
Function ResolveStateDir
  ; The preceding notes describe the old OpenCode CLI lookup. The plugin and
  ; server actually use paths.ts/configHome: XDG_CONFIG_HOME, else ~/.config.
  ; OPENCODE_CONFIG_DIR affects plugin discovery, not this plugin's state. Keep
  ; the installed runtime and persisted uninstall data root on that same rule.
  StrCpy $StateRoot ""
  ReadEnvStr $2 "XDG_CONFIG_HOME"
  ${If} $2 == ""
    StrCpy $2 "$PROFILE\.config"
  ${EndIf}
  ; Accept only drive-rooted and UNC paths. Reject drive-relative values such as
  ; C:folder: GetFullPathNameW would otherwise resolve them against process state.
  ; Compare literal prefixes; LogicLib string equality has no wildcard semantics.
  StrCpy $3 "$2" 2 1
  StrCpy $4 "$2" 2 0
  StrCpy $5 ":\"
  StrCpy $6 "\\"
  ${If} $3 == $5
    Goto state_root_absolute
  ${EndIf}
  ${If} $4 == $6
    Goto state_root_absolute
  ${EndIf}
  Return
  state_root_absolute:
  ; NSIS GetFullPathName returns an empty string when the final directory does
  ; not exist on this build. Win32 canonicalizes before creation, which is needed
  ; on a clean install and must also match the persisted uninstall root.
  System::Call 'kernel32::GetFullPathNameW(w "$2\opencode\mem-plus", i ${NSIS_MAX_STRLEN}, w .r0, p 0)i.r1'
  ${If} $1 > 0
  ${AndIf} $1 < ${NSIS_MAX_STRLEN}
    StrCpy $StateRoot "$0"
    Return
  ${EndIf}
  StrCpy $StateRoot ""
FunctionEnd

; ------------------------------------------------------------------ sections --
; Four sections, all installed, in order. There is no component page (see the page
; list): the last optional component was removed on 2026-10-12, and with no choice
; left to offer there is nothing for a component page to display.
;
; `SectionIn RO` stays on every one of them even though it no longer has a row to
; grey out. It costs nothing, and if a page ever comes back the rows are already
; correct instead of four tickable ones -- which was a real hazard rather than a
; hypothetical one: while these were plain sections, "mem-plus（必需）" and
; "安装依赖" were tickable, and unticking either yields an install with no
; node_modules -- a plugin that cannot run, exit code 0, nothing in any log.
;
; The names are kept deliberately. A setup that lists what it is doing reads as a
; working installer, whereas an unnamed section with a trailing "; unnamed" comment
; still showed four tickable rows when it was tried (2026-10-10), and a list box
; holding one lone row reads as a broken page. NSIS also has `Section "!name"` for a
; bold row -- deliberately unused, since with every row the same weight there is no
; row that needs singling out.
;
; `Section /o` (unchecked by default) was how the optional one avoided needing
; .onInit to clear it, and it went away with the component. Do not reintroduce a
; selectable section the old way, by index from .onInit: `SectionSetFlags 2 0` once
; cleared SecDeps while the comment above it counted sections as if it were clearing
; SecReload, and every install then skipped `npm install`.
Section "mem-plus 记忆插件" SecMain
SectionIn RO
  ; The pre-downloaded runtime zip rides along in this section: it is one File
  ; into the state root, not a component, and there is no page to give it a row.
  ; KB of the pinned zip (generated from runtime.json by build.ps1), rounded up
  ; so the "所需空间" line never understates -- same rule as SecDeps' 189500.
  AddSize ${RUNTIME_ZIP_SIZE_KB}
  ; Stage the embedded payload outside $INSTDIR. sync-payload.mjs validates all
  ; incoming hashes before changing the installation and publishes verified files.
  ;
  ; `opencode service stop` was tried here first and is worse than useless: measured
  ; on 2026-10-11, `service stop` returned and 0.1 s later a new `opencode serve
  ; --service` process started on its own and began reading the tree while the
  ; payload and node_modules were still being written -- 14 failed loads with
  ; "Cannot find package '@openclaw/fs-safe'". Stopping the server is what causes
  ; the read, not what prevents it. So nothing here touches the running OpenCode;
  ; SecReload restarts it once at the end, which is the whole fix.
  ;
  ; Cleaned here and on uninstall. Neither is referenced by the current installer;
  ; they only exist on machines where an earlier staging design was run once.
  RMDir /r "$INSTDIR\..\..\mem-plus.__stage"
  RMDir /r "$INSTDIR\..\..\mem-plus.__old"

  ; The update comparison needs the helper and this payload's SHA-256 manifest. Both
  ; live in $PLUGINSDIR, NSIS's own temporary directory, and are removed when the
  ; wizard exits -- they are inputs to the install, not installed files.
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "sync-payload.mjs"
  File "payload-hashes.txt"
  File "payload-dirs.txt"
  ; File extraction stays private: no watcher sees a truncated live source file.
  SetOutPath "$PLUGINSDIR\payload"
  SetOverwrite on
  File /r "payload\*"

  ; The helper compares the old ownership manifests and staged hashes, then publishes
  ; complete verified files and removes stale owned paths. Node or bun must succeed;
  ; no delete-all/write fallback is permitted.
  DetailPrint "正在校验插件文件，只替换有变化的内容……"
  nsExec::ExecToLog 'cmd /c node "$PLUGINSDIR\sync-payload.mjs" --target "$INSTDIR" --source "$PLUGINSDIR\payload" --hashes "$PLUGINSDIR\payload-hashes.txt" --new-dirs "$PLUGINSDIR\payload-dirs.txt"'
  Pop $0
  ${If} $0 != 0
    DetailPrint "node 不可用或对比失败，尝试 bun……"
    nsExec::ExecToLog 'cmd /c bun "$PLUGINSDIR\sync-payload.mjs" --target "$INSTDIR" --source "$PLUGINSDIR\payload" --hashes "$PLUGINSDIR\payload-hashes.txt" --new-dirs "$PLUGINSDIR\payload-dirs.txt"'
    Pop $0
  ${EndIf}

  ${If} $0 == 0
    ; These comments describe the superseded NSIS overwrite pass. The helper has
    ; already published complete files; nothing below writes the live payload.
    ; The helper removed every file whose hash differs and left every identical
    ; file in place. SetOverwrite off makes File leave those identical files
    ; untouched (including their timestamps) while still writing the missing and
    ; changed paths. A stale module is not inert: Node's resolver would load
    ; `plugin/src/memory-parse.js` from a release that deleted `memory-parse.ts`
    ; exactly as if it were current -- which is why extras are deleted by the
    ; helper rather than merely left behind.
    DetailPrint "增量更新完成：未变文件已保留，变化文件已校验并完整替换。"
    ; Recursive: the package is ~2550 files (the vendored openclaw tree) and every
    ; one of them is loaded at runtime.
  ${Else}
    ; Failure may leave complete verified old/new files mixed, but never run npm or
    ; restart OpenCode on that tree. Rerunning the installer completes publication.
    DetailPrint "文件校验或替换失败，安装已停止。请查看上方错误并重试。"
    StrCpy $SetupFailure "无法校验或替换插件文件。请关闭占用插件的程序，检查目录写入权限后重新安装。"
    SetErrorLevel 1
    Abort
  ${EndIf}

  ; Record what THIS install wrote, so the next one can do the same. Written after the
  ; payload, and the lists are in $INSTDIR because that is where the next install reads
  ; them from -- /oname with SetOutPath "$INSTDIR" puts them there directly.
  SetOutPath "$INSTDIR"
  File /oname=.mem-plus-payload-files.txt "payload-files.txt"
  File /oname=.mem-plus-payload-dirs.txt "payload-dirs.txt"

  WriteRegStr HKCU "Software\mem-plus" "InstallDir" "$INSTDIR"

  ; After `File /r`, because $INSTDIR does not exist until then -- WriteUninstaller
  ; into a missing directory is a silent no-op here, not an error.
  ;
  ; The backslash is load-bearing. "$INSTDIR/Uninstall.exe" compiles cleanly,
  ; raises no error flag, and produces no file on this NSIS; "$INSTDIR\Uninstall.exe"
  ; works. Verified by a byte-level diff of two otherwise identical scripts (0x2F vs
  ; 0x5C for the separator, same 43-char line). So the usual NSIS advice to prefer
  ; forward slashes has a real exception on this build, and getting it wrong looks
  ; exactly like "uninstallers are broken here". The same applies to $SMPROGRAMS
  ; below: "$SMPROGRAMS/mem-plus" created nothing.
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Add/Remove Programs, per user. This is the whole point of the uninstaller:
  ; a per-user plugin has no business claiming a machine-wide entry or asking
  ; for elevation, but it should still be findable where Windows users look.
  ; HKCU (not HKLM) is what makes that true without a UAC prompt.
  WriteRegStr   HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" "DisplayName"     "mem-plus ${MEMPLUS_VERSION}"
  WriteRegStr   HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" "Publisher"        "mem-plus"
  WriteRegStr   HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" "DisplayVersion"   "${MEMPLUS_VERSION}"
  WriteRegStr   HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" "DisplayIcon"      "$INSTDIR\Uninstall.exe"
  WriteRegStr   HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" "InstallLocation"  "$INSTDIR"
  WriteRegStr   HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" "UninstallString"  '"$INSTDIR\Uninstall.exe"'
  WriteRegStr   HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" "HelpLink"         "https://github.com/GuzhouYiyun/mem-plus"
  ; NoModify/NoRepair: there is no repair path, and offering one that cannot
  ; work is worse than not offering it.
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" "NoRepair" 1
  ; EstimatedSize 0 is Windows' own "not known", not "zero bytes" -- Programs and
  ; Features then shows no size rather than a wrong one. The installer's "所需空间"
  ; line comes from AddSize instead, which is why the two are not in step.
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus" "EstimatedSize" 0

  CreateDirectory "$SMPROGRAMS\mem-plus"
  CreateShortCut "$SMPROGRAMS\mem-plus\打开插件文件夹.lnk" "$INSTDIR"
  CreateShortCut "$SMPROGRAMS\mem-plus\卸载 mem-plus.lnk" "$INSTDIR\Uninstall.exe"

  ; 轴二（2026-11-04）：把固定版本的推理引擎压缩包放进 state root，首跑 server.mjs
  ; ensureRuntime 走"zip 在位 → sha256 校验 → tar.exe 本地解压"分支，免网络。
  ; 只写一个文件、不加新代码路径：解压与校验本来就是 ensureRuntime 的活，
  ; 安装器不复刻（NSIS 没有内置 unzip，引 helper 违背本文件的取舍）。
  ;
  ; state root 是用户数据：卸载器只按 payload-manifest 删 $INSTDIR，从不碰它
  ; （models\、index.db、记忆文件同此契约，见卸载确认页文案）。旧 tag 的 zip
  ; 在 tag 升级后留着不删——36 MB 的死文件不值得让安装器伸手进用户数据目录。
  ;
  ; 跳过已存在而非覆盖：SHA-256 由首跑的 ensureRuntime 把关，半截 zip 会被它
  ; 删掉重下，自愈；安装器在这里省一次 36 MB 的写盘。
  Call ResolveStateDir
  ; Persist the actual install-time data root; an uninstall launched from Windows
  ; Settings must not resolve it using a different shell environment.
  ; Create a UTF-16 INI before WriteINIStr; Windows otherwise creates an ANSI file
  ; and paths containing characters outside the active code page are lost.
  FileOpen $0 "$INSTDIR\.mem-plus-uninstall.ini" w
  FileWriteWord $0 0xFEFF
  FileClose $0
  WriteINIStr "$INSTDIR\.mem-plus-uninstall.ini" "mem-plus" "Product" "mem-plus"
  WriteINIStr "$INSTDIR\.mem-plus-uninstall.ini" "mem-plus" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\mem-plus" "StateRoot" "$StateRoot"
  ${If} $StateRoot == ""
    DetailPrint "未能向 OpenCode 解析 state root，跳过推理引擎预下载（插件首跑会自行下载）。"
  ${Else}
    ${If} ${FileExists} "$StateRoot\runtime\${RUNTIME_ZIP}"
      DetailPrint "推理引擎压缩包已存在，跳过：$StateRoot\runtime\${RUNTIME_ZIP}"
    ${Else}
      DetailPrint "预下载推理引擎到 $StateRoot\runtime……"
      CreateDirectory "$StateRoot\runtime"
      SetOutPath "$StateRoot\runtime"
      File /oname=${RUNTIME_ZIP} "runtime\${RUNTIME_ZIP}"
      SetOutPath "$INSTDIR"
    ${EndIf}
  ${EndIf}
SectionEnd

; Named "依赖" on purpose. What this row used to install was node-llama-cpp -- the
; GPU runtime -- and NOT the embedding model: bge-m3-Q8_0.gguf lives in models/,
; which is gitignored and never packed, and nothing in the plugin fetches it (there
; is no download path in plugin/src/model at all). Since 2026-11-04 the row installs
; the plain npm tree only: the embedding runtime is the official llama.cpp
; llama-server, downloaded by serve/server.mjs into the state root's runtime/
; directory on first start -- it is not an npm package and cannot live in $INSTDIR.
; Ticking this row alone never turned on vector search; the model is still the
; second prerequisite. Calling it "本地向量检索" promised a feature the box does
; not deliver.
;
; The model is not bundled because it is ~635 MB against a 3 MB installer, and
; most installs never need it -- full-text search is a complete mode, not a
; degraded one. See the description below for where to put it.
; Always installed. The last optional component was removed on 2026-10-12 at the
; owner's request: with no choice left to make, there is no component page at all
; (see the page list), and the runtime comes with every install.
;
; Size, measured on this machine after a real install (2026-10-12):
; node-llama-cpp is 971 files / 37.8 MB, NOT the ~690 MB the old component
; description claimed. That number came from a 705000 AddSize written back when
; the component was optional, and it was never checked against what npm actually
; puts on disk. The bulk of an install is elsewhere: node_modules totals 29482
; files / 858.3 MB, of which node-llama-cpp is 37.8 MB.
;
; Re-measured after node-llama-cpp left package.json (2026-11-04): node_modules is
; 27079 files / 184.9 MB. The drop is bigger than that package's own 37.8 MB -- npm
; installs every platform's GPU binary for it (win-x64, win-arm64, cuda, vulkan,
; cuda-ext), which is the ~667 MB of optional weight that went away with it.
Section "本地向量检索依赖" SecVectors
SectionIn RO
  ; /o is unchecked by default, so .onInit no longer has to clear it -- which
  ; removes the last place a wrong section index could silently skip a step.
  ;
  ; No AddSize here on purpose. This row's disk cost lands inside npm's tree, which
  ; SecDeps declares as a whole; counting it twice is one way the installer's
  ; "所需空间" line ends up wrong.
  ;
  ; The flag is set here, not read from a Var the user never touches: a section
  ; only runs when it is selected, so its presence *is* the answer.
  StrCpy $Vectors "1"
SectionEnd

Section "安装依赖" SecDeps
SectionIn RO
  ; Measured on this machine after a real install (2026-10-12): 29482 files /
  ; 858.3 MB for the whole npm tree. That was the honest number for "所需空间" on a
  ; machine that has nothing yet -- the old 705000 AddSize (688 MB) was attached to
  ; the vector row and described neither this nor that.
  ;
  ; Re-measured 2026-11-04 after node-llama-cpp left package.json: 27079 files /
  ; 184.9 MB = 189,338 KB, entered below as 189500 (rounded up, so the line never
  ; understates). The npm tree lost the optional GPU binaries that came with
  ; node-llama-cpp; the llama.cpp runtime is not npm's and lands in the state root
  ; at first service start instead.
  ;
  ; An update over an existing install needs almost none of this: npm reconciles
  ; against what is already on disk and leaves satisfied packages alone. Measured
  ; with `npm install --dry-run` on the live install, the only changes npm planned
  ; were the nine generated @openclaw/* aliases, which postinstall rewrites anyway.
  AddSize 189500

  DetailPrint "正在安装依赖，请稍候……"
  ; `--omit=optional` is the dangerous flag here, and not because of its size.
  ; npm reconciles $INSTDIR against an ideal tree built without optional deps, so
  ; this flag PRUNES optional packages that are already there. Measured 2026-10-11:
  ; an install that had node-llama-cpp was updated while that row was untickable,
  ; and node-llama-cpp was deleted -- vector search then refused to start, with
  ; nothing anywhere saying the feature had been removed. An update silently
  ; downgraded the product.
  ;
  ; The flag stays unreachable: there is no row to leave unticked and $Vectors is
  ; 1 unconditionally. Since 2026-11-04 there are no optional dependencies left at
  ; all -- node-llama-cpp left package.json with the switch to the official
  ; llama.cpp runtime (docs/port-plan.md) -- so the flag would prune nothing today;
  ; a plain `npm install` over an older install prunes the leftover node-llama-cpp
  ; itself, which is wanted. The branch below is kept as the record of the 2026-10-11
  ; failure, which is a property of npm rather than of a choice that can reach it now.
  ;
  ; What an update does instead of reinstalling deps: nothing, on purpose. npm skips
  ; packages already present at a satisfying version -- measured with
  ; `npm install --dry-run` against the live install, the only planned changes were
  ; the generated @openclaw/* aliases, which postinstall rewrites anyway. That is
  ; npm's behaviour rather than something this script performs.
  StrCpy $InstallFlags ""
  ${If} $Vectors == "1"
    DetailPrint "安装全部依赖……"
  ${Else}
    ; Unreachable while $Vectors is assigned 1 in both SecVectors and .onInit.
    DetailPrint "安装依赖（不含可选组件）……"
    StrCpy $InstallFlags "--omit=optional"
  ${EndIf}

  ClearErrors
  nsExec::ExecToLog 'cmd /c npm install --prefix "$INSTDIR" $InstallFlags --no-audit --no-fund'
  ; nsExec pushes the process exit code (or error/timeout); it does not turn a
  ; child's nonzero exit into the NSIS Errors flag. Always consume its result.
  Pop $0
  ${If} $0 != "0"
    ; npm can be missing from this process's PATH even when `where` found it --
    ; common when OpenCode was launched from a shortcut. bun is the documented
    ; fallback and produces an equivalent tree.
    DetailPrint "npm 安装失败（$0），改用 bun……"
    ClearErrors
    nsExec::ExecToLog 'cmd /c bun install $InstallFlags --cwd "$INSTDIR"'
    Pop $0
    ${If} $0 != "0"
      ; A silent install must never raise a modal dialog: nothing can dismiss it
      ; and the installer hangs until it is killed. ${Silent} is LogicLib's own
      ; answer to that question and is already included for ${If}.
      DetailPrint "依赖安装失败。"
      StrCpy $SetupFailure "插件文件已写入，但依赖安装失败。请检查网络和 Node.js 或 Bun，随后重新运行安装程序。"
      SetErrorLevel 1
      Abort
    ${EndIf}
  ${EndIf}
  DetailPrint "依赖安装完成。"
SectionEnd

Section "重新加载 OpenCode" SecReload
SectionIn RO   ; the one step the user could reasonably want to skip, so it is
                ; listed rather than hidden -- just not changeable
  ; One restart at the very end, and it is the whole fix. The overwrite above
  ; happens with the old server still running, which logs some failed loads while
  ; the tree is incomplete -- that is expected and self-clearing. A restart is a
  ; fresh process, so it imports the tree exactly as written and starts clean,
  ; with none of the ~1800 file watchers a reload inside the same process
  ; accumulates.
  ;
  ; `restart`, not `stop` then `start`: `service stop` alone does not hold, a new
  ; `serve --service` came up 0.1 s after it on 2026-10-11.
  Call RestartOpenCode
SectionEnd

; ------------------------------------------------------------------ restart --
; One restart at the end, and it is the whole fix: the payload overwrite happens while
; the old OpenCode server is still running, which logs a few failed loads while the tree
; is incomplete (expected, self-clearing). A restart is a fresh process, so it imports the
; tree exactly as written, with none of the ~1800 file watchers a reload inside one
; process accumulates.
;
; Only when something is actually running. Starting a background server for a user who
; closed OpenCode before installing would be a surprise, so the status check comes first
; and the no-op branch only reports.
Function RestartOpenCode
  ${If} $RestartChoice == 0
    StrCpy $ResultText "已选择稍后重启。请在任务结束后手动重启 OpenCode，使插件生效。"
    DetailPrint "$ResultText"
    Return
  ${EndIf}
  nsExec::ExecToStack /TIMEOUT=15000 'cmd /c opencode service status'
  Pop $0
  Pop $1
  ${If} $0 == 0
    DetailPrint "正在重启 OpenCode……"
    nsExec::ExecToLog /TIMEOUT=30000 'cmd /c opencode service restart'
    Pop $0
    ${If} $0 == 0
      StrCpy $ResultText "OpenCode 已重启。打开项目后即可使用记忆功能。"
    ${Else}
      StrCpy $ResultText "OpenCode 自动重启失败。请手动重启 OpenCode，使插件生效。"
    ${EndIf}
  ${Else}
    ; Not running, so there is nothing to restart. The install is complete either
    ; way; the finish page says what to do.
    StrCpy $ResultText "未检测到运行中的 OpenCode。下次启动 OpenCode 时将加载插件。"
  ${EndIf}
  DetailPrint "$ResultText"
FunctionEnd


; ---------------------------------------------------------------- uninstall --
; Not on the component page: NSIS special-cases a section named "Uninstall" and
; never lists it, so it adds nothing the user can deselect.
Section "Uninstall"
  ; Guard before the recursive delete. $INSTDIR is read back from the registry
  ; key this installer wrote, and a hand-edited or stale value would otherwise
  ; point RMDir /r at an arbitrary directory. package.json ships in the payload
  ; and is unique enough to be a real check -- no other mem-plus file is, since
  ; the tree is the upstream one.
  ${If} $UninstallIdentity != "mem-plus"
    Goto not_mem_plus
  ${EndIf}
  ${If} $UninstallError != ""
    Goto uninstall_failed
  ${EndIf}
  Push "$INSTDIR"
  Call un.CheckPathAncestors
  ${If} $PurgeMemoryData == 1
    Call un.ValidateDataRoot
  ${EndIf}
  ${If} $UninstallError != ""
    Goto uninstall_failed
  ${EndIf}
  SetOutPath "$TEMP"
  DetailPrint "删除插件文件……"

  ; $INSTDIR is the plugin directory. Memory usually lives alongside its config at
  ; <config>\mem-plus (memory, SQLite index, DREAMS.md). Default uninstall never
  ; enters it; the separate purge option uses the install-time registry path.
  ;
  ; Every file and directory below is deleted by name, from a manifest generated by
  ; build.ps1 while it was staging this very payload -- not `RMDir /r $INSTDIR`.
  ; The NSIS manual is explicit about why (4.9.1.9): "Using RMDir /r $INSTDIR in
  ; the uninstaller is not safe ... The user can also put other files in the
  ; installation folder and wouldn't expect them to get deleted along with the
  ; program."
  ;
  ; That is not hypothetical here. `defaultModelDir()`
  ; (plugin/src/model/config.ts:121) resolves `<plugin root>/models` before falling
  ; back to the state root, so bge-m3 (~635 MB) can legitimately sit inside the
  ; directory being uninstalled. The payload ships no models/ at all, so the ordinary
  ; payload manifest leaves it untouched. Only explicit purge removes recognized data.
  ;
  ; Directories go afterwards, deepest first, and with RMDir's default (no /r) so
  ; one can only be removed when it is empty. Anything that survives is therefore
  ; the user's, and the check below says so instead of leaving a silent leftover.
  ; Final self-removal is deferred until payload and optional data checks pass.
  ; The two upgrade lists, by name. They are not in payload-manifest.nsh because they
  ; are not payload -- build.ps1 writes them into $INSTDIR at install time, not into
  ; payload\ -- and leaving them would mean the next install after an uninstall reads a
  ; record of a tree that is no longer there.
  !include "payload-manifest.nsh"
  !insertmacro MemPlusRemovePayload

  ; The manifest covers the payload only. These two are created by `npm install` in
  ; SecDeps, so build.ps1 never sees them and they cannot appear in the manifest --
  ; without these two lines the uninstaller would leave ~27,000 files behind.
  ;
  ; /r is safe here and only here: node_modules is created by that npm install and
  ; is ours by definition. It is also the only place /r is defensible, because the
  ; alternative would mean enumerating a dependency tree at build time and guessing
  ; at what the user's npm resolves.
  Call un.RemoveDependencies

  ; The staging and previous-install trees live one level above plugins/. SecMain
  ; clears both before every install; this is the other guaranteed cleanup point,
  ; and unlike mid-install it is safe: OpenCode is not watching either directory.
  ; /r is correct here: both are ours, created only by an earlier build of this
  ; script, and neither can hold anything a user put there.
  RMDir /r "$INSTDIR\..\..\mem-plus.__stage"
  RMDir /r "$INSTDIR\..\..\mem-plus.__old"

  ; Restart OpenCode, and this one is not cosmetic. Two things survive the file
  ; delete inside the running process:
  ;
  ;   1. The memory browser's HTTP server. Verified 2026-10-11: after a clean
  ;      uninstall -- plugin directory, both registry keys and the Start Menu
  ;      entry all gone -- port 4747 was still listening and the process still held
  ;      the index.db handle. The uninstaller cannot close a server it does not own,
  ;      so it restarts the process that does.
  ;   2. Every file watcher OpenCode registered for the plugin's import graph.
  ;      Those are never released on unload: 3,011 were live after a few days of
  ;      installs, enough to pin one core and hold the fan on. A restart is the
  ;      only way to get them back.
  ;
  ; Same shape as SecReload: restart only if something is actually running, since
  ; starting a server nobody asked for is a surprise. `restart`, never `stop` --
  ; `service stop` alone does not hold on this machine.
  Call un.ReleaseHost
  StrCpy $UninstallError ""
  ; A loaded .node library can survive the first pass. Give host shutdown a
  ; bounded drain interval, then check paths rather than trusting RMDir's exit.
  StrCpy $R9 0
  uninstall_retry:
    !insertmacro MemPlusRemovePayload
    Call un.RemoveDependencies
    StrCpy $UninstallError ""
    !insertmacro MemPlusCheckPayload
    IfFileExists "$INSTDIR\node_modules" 0 +2
      StrCpy $UninstallError "依赖文件仍被占用：$INSTDIR\node_modules"
    IfFileExists "$INSTDIR\package-lock.json" 0 +2
      StrCpy $UninstallError "依赖清单未能删除：$INSTDIR\package-lock.json"
    ${If} $UninstallError == ""
      Goto uninstall_payload_done
    ${EndIf}
    IntOp $R9 $R9 + 1
    ${If} $R9 < 10
      Sleep 200
      Goto uninstall_retry
    ${EndIf}
    Goto uninstall_failed
  uninstall_payload_done:
  ${If} $UninstallReleaseError != ""
    StrCpy $UninstallError "$UninstallReleaseError"
    Goto uninstall_failed
  ${EndIf}
  ${If} $PurgeMemoryData == 1
    Call un.RemoveMemoryData
    ${If} $UninstallError != ""
      Goto uninstall_failed
    ${EndIf}
    DetailPrint "所选记忆数据已删除。"
    StrCpy $ResultText "已删除所选目录中的记忆数据和模型。其他位置的个人文件仍保留。$\r$\n$\r$\n$ResultText"
  ${Else}
    DetailPrint "记忆数据和模型已保留。"
    StrCpy $ResultText "记忆、设置和模型已保留。以后在原位置重新安装，即可继续使用。$\r$\n$\r$\n$ResultText"
  ${EndIf}

  Delete "$INSTDIR\.mem-plus-payload-files.txt"
  Delete "$INSTDIR\.mem-plus-payload-dirs.txt"
  Delete "$INSTDIR\.mem-plus-uninstall.ini"
  Delete "$INSTDIR\Uninstall.exe"
  Delete "$SMPROGRAMS\mem-plus\打开插件文件夹.lnk"
  Delete "$SMPROGRAMS\mem-plus\卸载 mem-plus.lnk"
  RMDir "$SMPROGRAMS\mem-plus"
  DeleteRegKey HKCU "Software\mem-plus"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\mem-plus"
  RMDir "$INSTDIR"
  IfFileExists "$INSTDIR\*" 0 +2
    DetailPrint "保留的用户文件仍在：$INSTDIR"
  DetailPrint "已从 Windows 应用列表中移除。"
  Goto done

uninstall_failed:
  DetailPrint "卸载未完成：$UninstallError"
  DetailPrint "卸载入口已保留。关闭占用文件的程序后，请重新运行卸载。"
  SetErrorLevel 1
  IfSilent +2
    MessageBox MB_OK|MB_ICONEXCLAMATION "卸载未完成：$\r$\n$UninstallError$\r$\n$\r$\n卸载入口已保留，请关闭占用文件的程序后重试。"
  Abort

not_mem_plus:
  ; Say why, and stop. A silent no-op here would look like a successful
  ; uninstall while leaving a stray folder behind.
  SetErrorLevel 1
  IfSilent +2
  MessageBox MB_OK|MB_ICONEXCLAMATION \
    "这个路径下没有找到 mem-plus：$\r$\n$\r$\n$INSTDIR$\r$\n$\r$\n\
     已经停止，没有删除任何东西。$\r$\n$\r$\n\
     你的记忆数据保存在另一个目录，没有被触碰。"
  Abort

done:
SectionEnd

; What each section IS, not why you might want it -- and these four strings are no
; longer displayed anywhere: the components page they belonged to was removed on
; 2026-10-12 (see the note under DESC_SecVectors). The rationale is kept because it
; is about wording, and it still holds for whatever shows these rows next. The
; previous wording was answering objections nobody had asked yet -- "不勾选也能正常使用…不是故障"
; is a reply to a worried user, and reading like one while deciding. A description
; pane on a component page is a label, not a reassurance.
;
; Short names on purpose: the list is a fixed-width control baked into MUI2's
; modern_nodesc.exe dialog template, with no define to widen it and no custom-page
; hook to replace it. Long names truncate mid-character, they do not wrap.
; All of these are one line for the same reason as DESC_SecVectors below.
LangString DESC_SecMain    ${LANG_SIMPCHINESE} \
  "记忆插件本体：记住你的项目、偏好和你们一起做过的事。"
LangString DESC_SecDeps    ${LANG_SIMPCHINESE} \
  "安装插件运行所需的依赖库。"
LangString DESC_SecReload  ${LANG_SIMPCHINESE} \
  "让正在运行的 OpenCode 重新加载配置，装完即可用。"
; ONE sentence. The SMALLDESC layout gives the description a 53px banner (two lines
; at this font) -- it is a label, not a place for paragraphs. An earlier four-
; paragraph version rendered its first line and silently clipped the rest, which
; is how the "you also need the model" warning ended up invisible: it was the
; fourth paragraph. If this ever needs to grow, MUI2's default template has a
; full-height description pane on the right (see the layout comment above).
LangString DESC_SecVectors ${LANG_SIMPCHINESE} \
  "GPU 运行库。还需要另行下载 bge-m3 模型（约 635 MB）才能开启向量检索。"

; These four strings were shown on the components page, which no longer exists.
; Kept as a record of what each section is, because the wiring that displayed them
; is dead without the page: MUI_DESCRIPTION_BEGIN resolves against
; mui.ComponentsPage.* and emits 7 warning-6000s when there is no components page.
; If a component page ever comes back, they are the text to put on it.

; ------------------------------------------------------------------ functions --
; Everything below references ${SecVectors}, which is why the sections above
; could not simply live at the bottom of the file.

; Check the one thing that makes an install impossible before writing a file:
; is there a package manager at all.
;
; npm first, because the postinstall hook is a node script and the README
; documents npm. bun second, because OpenCode ships as a Bun binary -- a machine
; can easily have that and no Node, and there `npm install` is not an option.
Function DetectPackageManager
  nsExec::ExecToStack 'cmd /c where npm'
  Pop $0
  Pop $1
  ${If} $0 == 0
    StrCpy $0 "npm"
  ${Else}
    nsExec::ExecToStack 'cmd /c where bun'
    Pop $0
    Pop $1
    ${If} $0 == 0
      StrCpy $0 "bun"
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION \
        "这台机器上找不到 npm 或 bun。$\r$\n$\r$\n\
         请先安装 Node.js（https://nodejs.org）或 bun（https://bun.sh），然后重新运行本安装程序。$\r$\n$\r$\n\
         你也可以手动安装：把 mem-plus 的 tarball 解压到$\r$\n$INSTDIR$\r$\n\
         然后在该目录里执行 npm install。"
      Abort
    ${EndIf}
  ${EndIf}
  DetailPrint "包管理器：$0"
FunctionEnd

Function .onInit
  ; NOTE: there is deliberately no logging here, and nothing that calls a plugin
  ; before the install sections run. This NSIS install (winget's 3.13) does not
  ; implement WriteFile/LogSet/ExecWait, and adding one here made the installer
  ; abort silently under /S: payload written, no node_modules, no clue why.
  ; Anything added to this function has to be verified against a real silent
  ; install before it goes in.
  Call DetectPackageManager

  ; Where to install. The guard is a comparison against the compile-time default
  ; rather than a scan of $CMDLINE for "/D=", because it does not depend on
  ; whether NSIS applies /D= before or after .onInit -- which is not documented and
  ; is not worth guessing at. All three cases fall out correctly:
  ;
  ;   $INSTDIR is the default   -> nobody has an opinion yet, resolve it
  ;   $INSTDIR is something else -> either /D= or InstallDirRegKey already
  ;                                 supplied it, and both mean "use this"
  Call ResolveInstallDir
  StrCpy $RestartChoice 1
  StrCpy $ChangeFolder 0
  StrCpy $SetupFailure "安装未完成。请展开详情检查错误，处理后重新运行安装程序。"
  Call DetectSetupAction
  ; No SectionSetFlags here any more, and there is no section left to set flags on:
  ; every one is `SectionIn RO` and there is no component page, so /S runs all four.
  ; $Vectors below is not carried over from a flag -- it is simply assigned.
  ;
  ; It used to be cleared from here by index, and that cost a real bug: index 2 was
  ; cleared believing it was SecReload, when index 2 is SecDeps, so every install
  ; skipped `npm install` -- payload written, no node_modules, plugin unrunnable,
  ; exit code 0, nothing in any log.
  ;
  ; The sections still sit above this function on purpose: ${SecMain} and friends
  ; must be declared before any use, so `.onInit` is below them.
  ; 全部安装：向量组件不再是可选项，页面上没有勾选框，所以这里永远是 1。
  ; 原来是 "0"，靠组件页把勾选结果写回来。
  StrCpy $Vectors "1"
FunctionEnd

Function .onInstFailed
  ; Fires when a File/WriteRegKey step failed. Say plainly that $INSTDIR may be
  ; partial, rather than letting the user find out later.
  SetErrorLevel 1
  ${IfNot} ${Silent}
  MessageBox MB_OK|MB_ICONEXCLAMATION \
    "$SetupFailure$\r$\n$\r$\n插件位置$\r$\n$INSTDIR"
  ${EndIf}
FunctionEnd
