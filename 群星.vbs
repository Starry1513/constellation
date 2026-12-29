' 群星 Constellation —— 双击启动。优先启动原生 群星.exe，不存在时回退至 app\starry.ps1。
' 已经在运行时再双击，只会把面板叫出来。
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = folder
exePath = fso.BuildPath(folder, "群星.exe")
If fso.FileExists(exePath) Then
  shell.Run """" & exePath & """", 1, False
Else
  shell.Run "powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & fso.BuildPath(folder, "app\starry.ps1") & """", 0, False
End If
