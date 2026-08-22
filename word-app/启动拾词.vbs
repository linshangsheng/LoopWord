' ShiCi Launcher - start local server silently, then open an app-style window
Option Explicit
Dim fso, shell, sa, appDir
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
Set sa = CreateObject("Shell.Application")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)

' 1) Create desktop shortcut on first run (name = "Shi Ci")
Dim appName, lnkPath
appName = ChrW(25342) & ChrW(35789)
lnkPath = shell.SpecialFolders("Desktop") & "\" & appName & ".lnk"
If Not fso.FileExists(lnkPath) Then
  Dim lnk
  Set lnk = shell.CreateShortcut(lnkPath)
  lnk.TargetPath = WScript.ScriptFullName
  lnk.WorkingDirectory = appDir
  lnk.IconLocation = appDir & "\icons\app.ico"
  lnk.Description = appName
  lnk.Save
End If

' 2) Start local server if not running (python first, py as fallback)
Function ServerUp()
  Dim http
  ServerUp = False
  On Error Resume Next
  Set http = CreateObject("MSXML2.XMLHTTP")
  If Err.Number <> 0 Then Err.Clear : On Error GoTo 0 : Exit Function
  http.Open "GET", "http://127.0.0.1:8123/manifest.json", False
  If Err.Number <> 0 Then Err.Clear : On Error GoTo 0 : Exit Function
  http.Send
  If Err.Number = 0 Then
    If http.Status = 200 Then ServerUp = True
  End If
  Err.Clear
  On Error GoTo 0
End Function

Sub StartServer(pyCmd)
  shell.Run "cmd /c cd /d """ & appDir & """ && " & pyCmd & " -m http.server 8123 --bind 127.0.0.1", 0, False
End Sub

Dim i
If Not ServerUp() Then
  StartServer "python"
  For i = 1 To 25
    If ServerUp() Then Exit For
    WScript.Sleep 200
  Next
End If
If Not ServerUp() Then
  StartServer "py"
  For i = 1 To 25
    If ServerUp() Then Exit For
    WScript.Sleep 200
  Next
End If

' 3) Open app window: Edge app mode > Chrome app mode > default browser
Dim ok
ok = False
On Error Resume Next
sa.ShellExecute "msedge.exe", "--app=http://127.0.0.1:8123/", "", "open", 1
If Err.Number = 0 Then ok = True
Err.Clear
On Error GoTo 0
If Not ok Then
  On Error Resume Next
  sa.ShellExecute "chrome.exe", "--app=http://127.0.0.1:8123/", "", "open", 1
  If Err.Number = 0 Then ok = True
  Err.Clear
  On Error GoTo 0
End If
If Not ok Then
  shell.Run "http://127.0.0.1:8123/", 1, False
End If
