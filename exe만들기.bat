@echo off
rem exe 만들기: 빌드용 가상환경 준비 → 빌드 도구 설치 → dist\stock-backtesting.exe 빌드 → 탐색기로 보여 주기 (README "직접 빌드하기")
chcp 65001 >nul
cd /d "%~dp0"
if not exist ".venv-build\Scripts\python.exe" (
  echo 처음 한 번은 빌드용 가상환경 .venv-build를 만듭니다...
  python -m venv .venv-build || goto :python_error
)
echo 빌드 도구를 확인합니다...
".venv-build\Scripts\python" -m pip install --disable-pip-version-check -q -r requirements-build.txt || goto :install_error
echo exe를 만듭니다. 40초쯤 걸립니다...
".venv-build\Scripts\python" scripts\build_exe.py || goto :build_error
echo.
echo 다 만들었습니다: dist\stock-backtesting.exe
echo 탐색기에 골라 둔 파일을 더블클릭하면 켜집니다. 이 창은 아무 키나 누르면 닫힙니다.
explorer /select,"%~dp0dist\stock-backtesting.exe"
pause
goto :eof

:python_error
echo 빌드용 가상환경을 만들지 못했습니다. Python 3.12 이상이 설치되어 있고 python 명령으로 실행되는지 확인하세요.
pause
goto :eof

:install_error
echo 빌드 도구를 설치하지 못했습니다. 인터넷 연결을 확인하고 다시 실행하세요. 계속 실패하면 .venv-build 폴더를 지우고 다시 실행하세요.
pause
goto :eof

:build_error
echo exe를 만들지 못했습니다. 위 메시지를 확인하세요. stock-backtesting.exe가 켜져 있으면 그 창을 닫고 다시 실행하세요.
pause
