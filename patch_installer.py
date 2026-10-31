"""
Adds the Pouli Mou AI models page and robust model downloading to Mov's
installer.nsi. Run from the source root:

    python patch_installer.py browser\\installer\\windows\\nsis\\installer.nsi

Every edit checks that its anchor text exists exactly once, so nothing is
changed unless the whole patch applies. A backup is saved as installer.nsi.bak.
"""
import re
import shutil
import sys

VARS_ANCHOR = "Var PostSigningData\n"
VARS_NEW = """Var PostSigningData
; Pouli Mou AI models chosen on the AI page ("1"/"0"; "" = page not shown)
Var InstallAI4B
Var InstallAI9B
"""

PAGE_ANCHOR = """; Custom Shortcuts Page
Page custom preShortcuts leaveShortcuts
"""
PAGE_NEW = """; Custom Shortcuts Page
Page custom preShortcuts leaveShortcuts

; Pouli Mou AI models page (Mov)
Page custom preAIModels leaveAIModels
"""

INIT_ANCHOR = """  !insertmacro InitInstallOptionsFile "summary.ini"
"""
INIT_NEW = """  !insertmacro InitInstallOptionsFile "summary.ini"
  !insertmacro InitInstallOptionsFile "aimodels.ini"
"""

DOWNLOAD_BLOCK = r"""; --- Mov AI Models Installation ---
; Pouli Mou models go to %LOCALAPPDATA%\Mov\pouli\models for the installing
; Windows user, where Pouli looks for them. download_models.ps1 pins every
; link to a Hugging Face commit, resumes interrupted downloads, and checks
; each file's SHA-256. Exit codes: 0 ok, 1 network, 2 checksum, 3 cancelled,
; 4 disk space.
  ${If} $InstallAI4B == ""
    StrCpy $InstallAI4B "1"
  ${EndIf}
  ${If} $InstallAI9B == ""
    StrCpy $InstallAI9B "0"
  ${EndIf}

  StrCpy $R1 ""
  ${If} $InstallAI4B == "1"
    StrCpy $R1 "4b"
  ${EndIf}
  ${If} $InstallAI9B == "1"
    ${If} $R1 == ""
      StrCpy $R1 "9b"
    ${Else}
      StrCpy $R1 "$R1,9b"
    ${EndIf}
  ${EndIf}

  ${If} $R1 != ""
    SetDetailsPrint both
    DetailPrint "Downloading Pouli Mou AI models..."
    SetDetailsPrint none

    ${GetLocalAppDataFolder} $R2
    StrCpy $R2 "$R2\Mov\pouli\models"
    File /oname=$PLUGINSDIR\download_models.ps1 "E:\src\mov\browser\installer\windows\nsis\download_models.ps1"

    StrCpy $R6 ""
    ${If} ${Silent}
      StrCpy $R6 "-Silent"
    ${EndIf}

    ${Do}
      StrCpy $R3 ""
      ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\download_models.ps1" -Models "$R1" -Dest "$R2" $R6' $R3
      ${LogMsg} "Pouli Mou model download ($R1) finished with code $R3"
      ${If} $R3 == "0"
        ${ExitDo}
      ${EndIf}
      ${If} ${Silent}
        ${ExitDo}
      ${EndIf}
      ${If} $R3 == "3"
        MessageBox MB_OK|MB_ICONINFORMATION "The AI model download was cancelled.$\n$\nMov will be installed without Pouli Mou's AI models. You can run this installer again any time to add them."
        ${ExitDo}
      ${EndIf}

      ${If} $R3 == "4"
        StrCpy $R4 "There isn't enough free disk space for the AI models (about 3.5 GB for Fast and Deep, plus about 6.5 GB for Extended)."
      ${ElseIf} $R3 == "2"
        StrCpy $R4 "A downloaded AI model file was damaged (it failed its integrity check twice)."
      ${Else}
        StrCpy $R4 "The AI models couldn't be downloaded. Please check your internet connection."
      ${EndIf}

      StrCpy $R5 "cancel"
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$R4$\n$\nClick Retry to try again, or Cancel to finish installing Mov without the AI models (you can run this installer again later to add them).$\n$\nDetails: $TEMP\mov-model-download.log" IDCANCEL +2
      StrCpy $R5 "retry"
      ${If} $R5 != "retry"
        ${ExitDo}
      ${EndIf}
    ${Loop}

    Delete "$PLUGINSDIR\download_models.ps1"
    SetDetailsPrint both
  ${EndIf}
; --- End Mov AI Models ---"""

FUNCTIONS_ANCHOR = """!ifdef MOZ_MAINTENANCE_SERVICE
Function preComponents
"""
FUNCTIONS_NEW = r"""; Pouli Mou AI models page (Mov). Shown for standard and custom installs,
; since the choice decides a multi-gigabyte download.
Function preAIModels
  StrCpy $PageName "AIModels"

  ; Build the page once, so choices survive Back/Next.
  ReadINIStr $0 "$PLUGINSDIR\aimodels.ini" "Settings" "NumFields"
  ${If} $0 == ""
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Settings" NumFields "6"

    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 1" Type   "label"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 1" Text   "Pouli Mou is Mov's built-in AI assistant. It runs entirely on this computer, so nothing you ask it leaves your PC. Choose which AI models to download:"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 1" Left   "0"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 1" Right  "-1"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 1" Top    "0"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 1" Bottom "24"

    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 2" Type   "checkbox"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 2" Text   "Fast and Deep modes: Pouli Mou 4B (about 3.3 GB download)"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 2" Left   "0"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 2" Right  "-1"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 2" Top    "30"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 2" Bottom "40"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 2" State  "1"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 2" Flags  "GROUP"

    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 3" Type   "label"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 3" Text   "Quick answers, reasoning, documents and images. Recommended."
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 3" Left   "12"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 3" Right  "-1"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 3" Top    "41"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 3" Bottom "51"

    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 4" Type   "checkbox"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 4" Text   "Extended mode: Pouli Mou 9B (about 6.3 GB download)"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 4" Left   "0"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 4" Right  "-1"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 4" Top    "58"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 4" Bottom "68"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 4" State  "0"

    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 5" Type   "label"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 5" Text   "More knowledge, but slow on PCs with less than 8 GB of graphics memory."
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 5" Left   "12"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 5" Right  "-1"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 5" Top    "69"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 5" Bottom "89"

    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 6" Type   "label"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 6" Text   "Uncheck both to install Mov without AI. Models are downloaded from huggingface.co/MovPouli and are based on Qwen 3.5 by the Qwen team (Apache 2.0)."
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 6" Left   "0"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 6" Right  "-1"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 6" Top    "100"
    WriteINIStr "$PLUGINSDIR\aimodels.ini" "Field 6" Bottom "130"
  ${EndIf}

  !insertmacro MUI_HEADER_TEXT "Pouli Mou AI" "Choose which on-device AI models to download."
  !insertmacro MUI_INSTALLOPTIONS_DISPLAY "aimodels.ini"
FunctionEnd

Function leaveAIModels
  ${MUI_INSTALLOPTIONS_READ} $0 "aimodels.ini" "Settings" "State"
  ${If} $0 != 0
    Abort
  ${EndIf}
  ${MUI_INSTALLOPTIONS_READ} $InstallAI4B "aimodels.ini" "Field 2" "State"
  ${MUI_INSTALLOPTIONS_READ} $InstallAI9B "aimodels.ini" "Field 4" "State"
FunctionEnd

!ifdef MOZ_MAINTENANCE_SERVICE
Function preComponents
"""


def main():
    if len(sys.argv) != 2:
        sys.exit("usage: python patch_installer.py path\\to\\installer.nsi")
    path = sys.argv[1]
    raw = open(path, "rb").read().decode("utf-8")
    crlf = "\r\n" in raw
    text = raw.replace("\r\n", "\n")

    if "preAIModels" in text:
        sys.exit("installer.nsi already has the Pouli Mou AI page; nothing to do.")

    def replace_once(src, old, new, what):
        count = src.count(old)
        if count != 1:
            sys.exit(f"Can't apply patch: {what} found {count} times (expected 1). Nothing was changed.")
        return src.replace(old, new)

    text = replace_once(text, VARS_ANCHOR, VARS_NEW, "'Var PostSigningData'")
    text = replace_once(text, PAGE_ANCHOR, PAGE_NEW, "the Shortcuts page line")
    text = replace_once(text, INIT_ANCHOR, INIT_NEW, "the summary.ini init line")
    text = replace_once(text, FUNCTIONS_ANCHOR, FUNCTIONS_NEW, "'Function preComponents'")

    block = re.compile(r"; --- Mov AI Models Installation ---.*?; --- End Mov AI Models ---", re.S)
    if len(block.findall(text)) != 1:
        sys.exit("Can't apply patch: the old 'Mov AI Models Installation' block wasn't found exactly once. Nothing was changed.")
    text = block.sub(lambda _: DOWNLOAD_BLOCK, text)

    shutil.copyfile(path, path + ".bak")
    out = text.replace("\n", "\r\n") if crlf else text
    open(path, "wb").write(out.encode("utf-8"))
    print(f"Patched {path} (backup: {path}.bak)")


if __name__ == "__main__":
    main()
