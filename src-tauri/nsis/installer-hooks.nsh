; 锐唐阁 (TangWorks) NSIS 安装器自定义钩子：
;  - 覆盖升级已有版本时：直接平滑覆盖，自动保留原有 openidea.properties 数据目录配置
;  - 全新安装时：
;      * 选择「否」（默认）：使用安装目录下的 data 目录（$INSTDIR\data），便携且与开发测试版彻底隔离
;      * 选择「是」：弹出系统文件夹选择框，手动指定其他数据目录
;  - 统一写入 $INSTDIR\openidea.properties 重定向配置、数据、缓存与日志目录

!include "nsDialogs.nsh"

Var TangWorksCustomDataDir
Var TangWorksIsUpgrade

!macro NSIS_HOOK_PREINSTALL
  StrCpy $TangWorksCustomDataDir ""
  StrCpy $TangWorksIsUpgrade "0"
  ; 若目标目录已存在旧版 TangWorks.exe 且已有 openidea.properties，视为平滑覆盖升级，直接保留原有配置
  IfFileExists "$INSTDIR\TangWorks.exe" _tangworks_check_existing_props _tangworks_ask_data_dir

  _tangworks_check_existing_props:
    IfFileExists "$INSTDIR\openidea.properties" _tangworks_keep_existing _tangworks_upgrade_default

  _tangworks_keep_existing:
    StrCpy $TangWorksIsUpgrade "1"
    Goto _tangworks_pre_done

  _tangworks_upgrade_default:
    ; 旧版（如 0.0.1）升级上来且此前未配置自定义目录时，默认落到安装目录下的 data
    StrCpy $TangWorksCustomDataDir "$INSTDIR\data"
    Goto _tangworks_pre_done

  _tangworks_ask_data_dir:
    MessageBox MB_YESNO|MB_ICONQUESTION \
      "是否手动配置 TangWorks 数据存储目录（配置、缓存、插件与日志）？$\r$\n$\r$\n• 选择「否」：默认使用安装目录下的 data 目录（$INSTDIR\data）$\r$\n• 选择「是」：手动选择其他自定义数据目录" \
      IDNO _tangworks_use_install_dir_data
      nsDialogs::SelectFolderDialog "选择 TangWorks 数据存储目录" "$INSTDIR\data"
      Pop $0
      StrCmp $0 "error" _tangworks_use_install_dir_data
      StrCmp $0 "" _tangworks_use_install_dir_data
      StrCpy $TangWorksCustomDataDir "$0"
      Goto _tangworks_pre_done

  _tangworks_use_install_dir_data:
    StrCpy $TangWorksCustomDataDir "$INSTDIR\data"

  _tangworks_pre_done:
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; 平滑覆盖升级且已有 openidea.properties 时原样保留
  StrCmp $TangWorksIsUpgrade "1" _tangworks_post_done
  StrCmp $TangWorksCustomDataDir "" _tangworks_fallback_data _tangworks_write_props

  _tangworks_fallback_data:
    StrCpy $TangWorksCustomDataDir "$INSTDIR\data"

  _tangworks_write_props:
    CreateDirectory "$TangWorksCustomDataDir"
    FileOpen $1 "$INSTDIR\openidea.properties" w
    FileWrite $1 "# TangWorks data directory configured by installer$\r$\n"
    FileWrite $1 "OPENIDEA_CONFIG_DIR=$TangWorksCustomDataDir\config$\r$\n"
    FileWrite $1 "OPENIDEA_DATA_DIR=$TangWorksCustomDataDir\data$\r$\n"
    FileWrite $1 "OPENIDEA_LOCAL_DATA_DIR=$TangWorksCustomDataDir\local$\r$\n"
    FileWrite $1 "OPENIDEA_LOG_DIR=$TangWorksCustomDataDir\logs$\r$\n"
    FileClose $1

  _tangworks_post_done:
!macroend
