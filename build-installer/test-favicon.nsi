; Test NSIS script for favicon.ico inclusion
Unicode true
OutFile "out\test-favicon.exe"
Section
  SetOutPath "$TEMP"
  File "C:\IA\PACA\build-installer\content\app\dist\web\static\favicon.ico"
SectionEnd