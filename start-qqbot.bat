
chcp 65001 >nul
REM ============================================================
REM  One-click start: official QQ Bot API (no NapCat needed)
REM
REM  Prerequisite: fill in appId / clientSecret under
REM  config\qqbot.patch.yml -> qqbot (https://q.qq.com ->
REM  developer console -> ????????). Saving the config while the
REM  bot runs hot-reloads it and connects automatically.
REM ============================================================

node "%~dp0scripts\run-bot.mjs"

echo.
echo Bot exited.
pause
