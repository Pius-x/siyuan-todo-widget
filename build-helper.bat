@echo off
rem Build the resident helper exe (requires .NET Framework 4.x csc, built into Windows)
cd /d "%~dp0"
"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:exe /out:siyuan-todo-helper.exe helper\Program.cs
if errorlevel 1 (
  echo BUILD FAILED
  exit /b 1
)
echo BUILD OK
