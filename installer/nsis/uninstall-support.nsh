; NSIS owns the wizard and file removal. Its RMDir/Delete error flags must not be
; mistaken for success: retry after the existing host restart, then verify every
; owned payload path. Keep registration and this sidecar until all work succeeds.

Function un.onInit
  StrCpy $PurgeMemoryData 0
  StrCpy $UninstallError ""
  StrCpy $UninstallReleaseError ""
  StrCpy $StateRoot ""
  StrCpy $UninstallIdentity ""
  GetFullPathName $INSTDIR "$INSTDIR"
  ReadINIStr $0 "$INSTDIR\.mem-plus-uninstall.ini" "mem-plus" "Product"
  ReadINIStr $1 "$INSTDIR\.mem-plus-uninstall.ini" "mem-plus" "InstallDir"
  ReadRegStr $2 HKCU "Software\mem-plus" "InstallDir"
  ${If} $0 == "mem-plus"
  ${AndIf} $1 == $INSTDIR
  ${AndIf} $2 == $INSTDIR
    StrCpy $UninstallIdentity "mem-plus"
    ReadRegStr $StateRoot HKCU "Software\mem-plus" "StateRoot"
  ${Else}
    ; Older installs have no sidecar. They remain uninstallable with their payload
    ; present, but an unknown data directory can never be opted into deletion.
    IfFileExists "$INSTDIR\package.json" 0 +2
      StrCpy $UninstallIdentity "mem-plus"
  ${EndIf}
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/PURGEDATA=" $1
  ${IfNot} ${Errors}
    ${If} $1 == "1"
      StrCpy $PurgeMemoryData 1
    ${ElseIf} $1 != "0"
      StrCpy $UninstallError "无效的 /PURGEDATA 参数；只接受 0 或 1。"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.MemoryOptionsCreate
  !insertmacro MUI_HEADER_TEXT "处理本地记忆" "默认只卸载插件。重新安装后可以继续使用已有记忆。"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == "error"
    SetErrorLevel 1
    Quit
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 12u "记忆数据位置"
  Pop $0
  ${NSD_CreateText} 0 14u 100% 15u "$StateRoot"
  Pop $0
  SendMessage $0 ${EM_SETREADONLY} 1 0
  ${NSD_CreateCheckbox} 0 40u 100% 15u "同时删除记忆数据（不可恢复）"
  Pop $MemoryDataCheckbox
  ${NSD_SetState} $MemoryDataCheckbox $PurgeMemoryData
  ${NSD_OnClick} $MemoryDataCheckbox un.MemoryDataChanged
  ${NSD_CreateLabel} 10u 61u 94% 45u ""
  Pop $DataNotice
  ${NSD_CreateLabel} 0 113u 100% 24u "其他位置的文档与模型不受影响。"
  Pop $0
  ${If} $StateRoot == ""
    ${NSD_SetState} $MemoryDataCheckbox 0
    EnableWindow $MemoryDataCheckbox 0
  ${EndIf}
  Call un.RefreshDataNotice
  nsDialogs::Show
FunctionEnd

Function un.MemoryOptionsLeave
  ${NSD_GetState} $MemoryDataCheckbox $PurgeMemoryData
  ${If} $PurgeMemoryData == 1
    MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "永久删除记忆数据和模型？$\r$\n$\r$\n$StateRoot$\r$\n$\r$\n插件目录中的旧版记忆和模型也会删除。此操作无法撤销。" IDYES confirmed
    Abort
    confirmed:
  ${EndIf}
FunctionEnd

Function un.MemoryDataChanged
  Pop $0
  Call un.RefreshDataNotice
FunctionEnd

Function un.RefreshDataNotice
  ${NSD_GetState} $MemoryDataCheckbox $PurgeMemoryData
  ${If} $StateRoot == ""
    ${NSD_SetText} $DataNotice "未记录记忆目录，只能移除插件。"
  ${ElseIf} $PurgeMemoryData == 1
    ${NSD_SetText} $DataNotice "将永久删除上述目录中的记忆、归档、文档、配置、索引、日志和模型，以及插件目录中的旧版数据和模型。"
    SetCtlColors $DataNotice A32921 transparent
  ${Else}
    ${NSD_SetText} $DataNotice "将保留记忆、归档、文档、配置、索引、日志和模型。"
    SetCtlColors $DataNotice 126450 transparent
  ${EndIf}
  System::Call 'user32::InvalidateRect(p $DataNotice, p 0, i 1)'
FunctionEnd

; A persisted root is not permission to traverse a junction. Validate each
; existing ancestor before recursive deletion; only a dedicated mem-plus root
; separate from the installation can be selected. No current environment lookup.
Function un.ValidateDataRoot
  ${If} $StateRoot == ""
    StrCpy $UninstallError "未记录记忆数据目录，不能执行数据删除。"
    Return
  ${EndIf}
  ; An already removed data root is valid on retry. NSIS GetFullPathName clears
  ; its result for a missing directory on this build; Win32 does not require it.
  System::Call 'kernel32::GetFullPathNameW(w "$StateRoot", i ${NSIS_MAX_STRLEN}, w .r0, p 0)i.r1'
  ${If} $1 <= 0
  ${OrIf} $1 >= ${NSIS_MAX_STRLEN}
    StrCpy $UninstallError "记忆数据目录校验失败：$StateRoot"
    Return
  ${EndIf}
  ${GetFileName} "$0" $1
  ${If} $0 != $StateRoot
  ${OrIf} $1 != "mem-plus"
  ${OrIf} $0 == $INSTDIR
    StrCpy $UninstallError "记忆数据目录校验失败：$StateRoot"
    Return
  ${EndIf}
  StrLen $1 "$StateRoot\"
  StrCpy $2 "$INSTDIR\" $1
  System::Call 'kernel32::lstrcmpiW(w r2, w "$StateRoot\")i.r3'
  ${If} $3 == 0
    StrCpy $UninstallError "记忆数据目录不能包含插件安装目录：$StateRoot"
    Return
  ${EndIf}
  StrLen $1 "$INSTDIR\"
  StrCpy $2 "$StateRoot\" $1
  System::Call 'kernel32::lstrcmpiW(w r2, w "$INSTDIR\")i.r3'
  ${If} $3 == 0
    StrCpy $UninstallError "记忆数据目录不能位于插件安装目录内：$StateRoot"
    Return
  ${EndIf}
  Push "$StateRoot"
  Call un.CheckPathAncestors
FunctionEnd

Function un.CheckPathAncestors
  Exch $0
  Push $1
  Push $2
  ancestors:
    System::Call 'kernel32::GetFileAttributesW(w r0)i.r1'
    ${If} $1 != -1
      IntOp $2 $1 & 0x400
      ${If} $2 != 0
        StrCpy $UninstallError "目录含链接或重解析点，未执行删除：$0"
        Goto ancestors_done
      ${EndIf}
      IntOp $2 $1 & 0x10
      ${If} $2 == 0
        StrCpy $UninstallError "数据路径包含非目录项，未执行删除：$0"
        Goto ancestors_done
      ${EndIf}
    ${EndIf}
    ${GetParent} "$0" $1
    ${If} $1 == ""
    ${OrIf} $1 == $0
      Goto ancestors_done
    ${EndIf}
    StrCpy $0 $1
    Goto ancestors
  ancestors_done:
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

; Unlike RMDir /r, this walker explicitly unlinks reparse points without entering
; their targets. Called only for npm dependencies or the user's selected data.
Function un.RemoveTree
  Exch $0
  Push $1
  Push $2
  Push $3
  System::Call 'kernel32::GetFileAttributesW(w r0)i.r3'
  ${If} $3 == -1
    Goto remove_done
  ${EndIf}
  IntOp $1 $3 & 0x10
  IntOp $2 $3 & 0x400
  ${If} $2 != 0
    ${If} $1 == 0
      Delete "$0"
    ${Else}
      RMDir "$0"
    ${EndIf}
    Goto remove_check
  ${EndIf}
  ${If} $1 == 0
    SetFileAttributes "$0" NORMAL
    Delete "$0"
    Goto remove_check
  ${EndIf}
  FindFirst $1 $2 "$0\*"
  remove_children:
    ${If} $2 == ""
      Goto remove_children_done
    ${EndIf}
    ${If} $2 != "."
    ${AndIf} $2 != ".."
      Push "$0\$2"
      Call un.RemoveTree
    ${EndIf}
    FindNext $1 $2
    Goto remove_children
  remove_children_done:
  FindClose $1
  RMDir "$0"
  remove_check:
  System::Call 'kernel32::GetFileAttributesW(w r0)i.r3'
  ${If} $3 != -1
    StrCpy $UninstallError "无法删除，文件仍在使用或权限不足：$0"
  ${EndIf}
  remove_done:
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function un.RemoveDependencies
  Delete "$INSTDIR\package-lock.json"
  Push "$INSTDIR\node_modules"
  Call un.RemoveTree
FunctionEnd

Function un.ReleaseHost
  StrCpy $ResultText "未检测到运行中的 OpenCode。若仍在使用，请手动重启。"
  ; Remove entrypoints before restart so the new process cannot reload the plugin.
  ; nsExec::ExecToLog returns only its exit code; it has no second stack result.
  nsExec::ExecToStack /TIMEOUT=15000 'cmd /c opencode service status'
  Pop $0
  Pop $1
  ${If} $0 == 0
    DetailPrint "正在重启 OpenCode，释放插件占用……"
    nsExec::ExecToLog /TIMEOUT=30000 'cmd /c opencode service restart'
    Pop $0
    ${If} $0 != 0
      StrCpy $UninstallReleaseError "OpenCode 没能自动重启。请关闭 OpenCode 后重新运行卸载程序。"
    ${Else}
      StrCpy $ResultText "OpenCode 已重启，无需再次重启。"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function un.RemoveMemoryData
  Call un.ValidateDataRoot
  ${If} $UninstallError != ""
    Return
  ${EndIf}
  Push "$StateRoot"
  Call un.RemoveTree
  ; Old versions wrote state next to the plugin. Remove only recognized data
  ; names, never RMDir /r $INSTDIR and never unrelated user files.
  !macro MemPlusRemoveLegacyDirectory NAME
    Push "$INSTDIR\${NAME}"
    Call un.RemoveTree
  !macroend
  !insertmacro MemPlusRemoveLegacyDirectory "workspace"
  !insertmacro MemPlusRemoveLegacyDirectory "models"
  !insertmacro MemPlusRemoveLegacyDirectory "agents"
  !insertmacro MemPlusRemoveLegacyDirectory "state"
  !insertmacro MemPlusRemoveLegacyDirectory "dreaming"
  !insertmacro MemPlusRemoveLegacyDirectory "runtime"
  !insertmacro MemPlusRemoveLegacyDirectory "intent"
  !insertmacro MemPlusRemoveLegacyDirectory "locks"
  !insertmacro MemPlusRemoveLegacyDirectory "wiki"
  !insertmacro MemPlusRemoveLegacyDirectory "config.jsonc"
  !insertmacro MemPlusRemoveLegacyDirectory ".auth-token"
  !insertmacro MemPlusRemoveLegacyDirectory "index.db"
  !insertmacro MemPlusRemoveLegacyDirectory "index.db-wal"
  !insertmacro MemPlusRemoveLegacyDirectory "index.db-shm"
  !insertmacro MemPlusRemoveLegacyDirectory "mem-plus.log"
  !insertmacro MemPlusRemoveLegacyDirectory "mem-plus.log.1"
FunctionEnd
