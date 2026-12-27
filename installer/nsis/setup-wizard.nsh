Function DetectSetupAction
  StrCpy $SetupAction "安装"
  ${If} ${FileExists} "$INSTDIR\.mem-plus-payload-files.txt"
    StrCpy $SetupAction "更新"
  ${EndIf}
FunctionEnd

Function SetupOverview
  Call DetectSetupAction
  !insertmacro MUI_HEADER_TEXT "$SetupAction mem-plus  ${MEMPLUS_VERSION}" "为 OpenCode 安装本地记忆与检索功能。"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    SetErrorLevel 1
    Quit
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 12u "插件位置"
  Pop $0
  ${NSD_CreateText} 0 14u 100% 15u "$INSTDIR"
  Pop $0
  SendMessage $0 ${EM_SETREADONLY} 1 0
  ${NSD_CreateCheckbox} 0 34u 100% 14u "更改安装位置"
  Pop $FolderBox
  ${NSD_SetState} $FolderBox $ChangeFolder
  ${NSD_OnClick} $FolderBox SetupFolderChanged
  ${NSD_CreateLabel} 0 55u 100% 28u "保留已有记忆、设置和模型。安装依赖时可能需要联网。"
  Pop $0
  ${NSD_CreateCheckbox} 0 88u 100% 15u "完成后自动重启正在运行的 OpenCode"
  Pop $RestartBox
  ${NSD_SetState} $RestartBox $RestartChoice
  ${NSD_CreateLabel} 10u 106u 94% 26u "重启可能中断当前任务。取消勾选后，可在任务结束时手动重启。"
  Pop $0
  Call SetupButton
  nsDialogs::Show
FunctionEnd

Function SetupButton
  GetDlgItem $0 $HWNDPARENT 1
  ${If} $ChangeFolder == 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:下一步(&N)"
  ${Else}
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$SetupAction(&I)"
  ${EndIf}
FunctionEnd

Function SetupFolderChanged
  Pop $0
  ${NSD_GetState} $FolderBox $ChangeFolder
  Call SetupButton
FunctionEnd

Function SetupLeave
  ${NSD_GetState} $RestartBox $RestartChoice
  ${NSD_GetState} $FolderBox $ChangeFolder
FunctionEnd

Function DirectoryPre
  ${If} $ChangeFolder == 0
    Abort
  ${EndIf}
FunctionEnd
