Set WshShell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
strPath = fso.GetParentFolderName(WScript.ScriptFullName)
WshShell.CurrentDirectory = strPath

' Run watchdog.bat silently in the background (0 = hide window, False = don't wait)
' Double-quoted cmd /c argument safely handles spaces, parentheses, and ampersands in strPath
WshShell.Run "cmd.exe /c """"" & strPath & "\watchdog.bat""""", 0, False
