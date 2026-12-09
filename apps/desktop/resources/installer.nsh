!include "StrFunc.nsh"
!define /ifndef POWERSHELL_TIMEOUT_MS 30000
# Legacy uninstallers used both product-derived names and the explicit executable name.
!define NSIS_LEGACY_APP_NAMES "'EgressCode.exe', 'Egress Code.exe', 'Egress Code (Alpha).exe', 'Egress Code (Beta).exe', 'Egress Code (Nightly).exe'"
!ifdef BUILD_UNINSTALLER
  ${UnStrRep}
  !define EcStrRep '${UnStrRep}'
!else
  ${StrRep}
  !define EcStrRep '${StrRep}'
  Var ecAppWasRunning
!endif

!macro customAppRunningMessages
  !ifndef BUILD_UNINSTALLER
    StrCpy $ecAppWasRunning 1
  !endif
  Push $0
  Push $1
  ${If} $IsPowerShellAvailable == 0
    System::Call 'kernel32::SetEnvironmentVariable(t "ECCODE_INSTALL_DIR", t "$INSTDIR")'
    nsExec::ExecToStack /TIMEOUT=${POWERSHELL_TIMEOUT_MS} `"$PowerShellPath" -NoProfile -NonInteractive -C "Get-CimInstance -ClassName Win32_Process | Where-Object { $$_.ExecutablePath -and [IO.Path]::GetDirectoryName($$_.ExecutablePath) -eq $$env:ECCODE_INSTALL_DIR } | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($$_.ExecutablePath) } | Where-Object { $$_ -in 'Egress Code (Alpha)', 'Egress Code (Beta)', 'Egress Code (Nightly)', 'Egress Code', 'EgressCode' } | Select-Object -First 1 | ForEach-Object { [Console]::Write($$_) }"`
    Pop $0
    Pop $1
    System::Call 'kernel32::SetEnvironmentVariable(t "ECCODE_INSTALL_DIR", p 0)'
    ${If} $0 == 0
      ${If} $1 == "Egress Code (Alpha)"
      ${OrIf} $1 == "Egress Code (Beta)"
      ${OrIf} $1 == "Egress Code (Nightly)"
      ${OrIf} $1 == "Egress Code"
      ${OrIf} $1 == "EgressCode"
        ${EcStrRep} $appRunningMessage $appRunningMessage "${PRODUCT_NAME}" $1
        ${EcStrRep} $appClosingMessage $appClosingMessage "${PRODUCT_NAME}" $1
        ${EcStrRep} $appCannotBeClosedMessage $appCannotBeClosedMessage "${PRODUCT_NAME}" $1
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
!macroend

!macro customInstall
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif

  # The template relaunches after a silent install only with --force-run, which WinGet does not pass.
  ${If} ${Silent}
  ${AndIfNot} ${isForceRun}
  ${AndIf} $ecAppWasRunning == 1
    HideWindow
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" ""
  ${EndIf}
!macroend
