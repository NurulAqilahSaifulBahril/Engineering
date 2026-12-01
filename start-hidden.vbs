' Starts the O&M dashboard (http://localhost:4425) with no console window.
' Run at logon by the "OMDashboardAutoStart" scheduled task.
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "C:\Users\User\OneDrive\Documents\Engineering\om-dashboard"
sh.Environment("PROCESS")("PORT") = "4425"
sh.Run """C:\Program Files\nodejs\node.exe"" server.js", 0, False
