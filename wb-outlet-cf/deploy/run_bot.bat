@echo off
REM Постоянный запуск бота на Windows (как пайплайн Shorts).
REM Скрипт сам перезапускает бота, если тот упал.
REM
REM Как повесить на автозапуск:
REM   Task Scheduler -> Create Task
REM   General : Run whether user is logged on or not, Run with highest privileges
REM   Triggers: At startup
REM   Actions : Start a program -> путь к этому файлу
REM   Settings: снять "Stop the task if it runs longer than"

cd /d "%~dp0.."

:loop
echo [%date% %time%] Запускаю bot.py
python bot.py
echo [%date% %time%] Бот остановился, перезапуск через 10 секунд
timeout /t 10 /nobreak >nul
goto loop
