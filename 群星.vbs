' 群星 Constellation —— 双击启动。右下角托盘常驻，点星星图标弹出面板。
' 已经在运行时再双击，只会把面板叫出来。
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
folder = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = folder
shell.Run "powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & fso.BuildPath(folder, "app\starry.ps1") & """", 0, False
