; 锐唐阁 (TangWorks) NSIS 安装器自定义钩子：
;  - 安装目录由 NSIS 原生目录页支持默认路径或手动修改
;  - 安装前询问是否自定义数据存储目录：
;      * 选择「否」：使用正式版默认独立目录（com.ruitangtong.tangworks），与开发测试版（com.ruitangtong.tangworks.dev.*）完全隔离
;      * 选择「是」：弹出系统文件夹选择框，自动写入 $INSTDIR\openidea.properties 重定向配置、数据、缓存与日志目录

!include "nsDialogs.nsh"

Var TangWorksCustomDataDir

!macro NSIS_HOOK_PREINSTALL
  StrCpy $TangWorksCustomDataDir ""
  MessageBox MB_YESNO|MB_ICONQUESTION \
    "是否手动配置 TangWorks 数据存储目录（配置、缓存、插件与日志）？$\r$\n$\r$\n• 选择「否」：使用默认正式版目录（与开发/测试版隔离）$\r$\n• 选择「是」：手动选择自定义数据目录" \
    IDNO _tangworks_use_default_data
    nsDialogs::SelectFolderDialog "选择 TangWorks 数据存储目录" "$PROFILE\TangWorksData"
    Pop $0
    StrCmp $0 "error" _tangworks_use_default_data
    StrCmp $0 "" _tangworks_use_default_data
    StrCpy $TangWorksCustomDataDir "$0"
  _tangworks_use_default_data:
!macroend

!macro NSIS_HOOK_POSTINSTALL
  StrCmp $TangWorksCustomDataDir "" _tangworks_clear_props
    CreateDirectory "$TangWorksCustomDataDir"
    FileOpen $1 "$INSTDIR\openidea.properties" w
    FileWrite $1 "# TangWorks custom data directory configured by installer$\r$\n"
    FileWrite $1 "OPENIDEA_CONFIG_DIR=$TangWorksCustomDataDir\config$\r$\n"
    FileWrite $1 "OPENIDEA_DATA_DIR=$TangWorksCustomDataDir\data$\r$\n"
    FileWrite $1 "OPENIDEA_LOCAL_DATA_DIR=$TangWorksCustomDataDir\local$\r$\n"
    FileWrite $1 "OPENIDEA_LOG_DIR=$TangWorksCustomDataDir\logs$\r$\n"
    FileClose $1
    Goto _tangworks_post_done
  _tangworks_clear_props:
    Delete "$INSTDIR\openidea.properties"
  _tangworks_post_done:
!macroend
