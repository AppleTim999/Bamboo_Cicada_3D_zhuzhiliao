@echo off
chcp 65001 >nul
title 竹知了 · 3D 仿真
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   没有找到 Node.js。
  echo.
  echo   这个网页需要用一个本地服务器打开（浏览器禁止 file:// 页面加载
  echo   ES 模块）。请任选其一：
  echo.
  echo     1^) 安装 Node.js ^(https://nodejs.org^) 后重新双击本文件；
  echo     2^) 如果你有 Python，在本目录执行：
  echo          python -m http.server 5188
  echo        然后浏览器访问 http://127.0.0.1:5188/
  echo.
  pause
  exit /b 1
)

node "tools\launch.mjs"
if errorlevel 1 (
  echo.
  echo   启动失败，请把上面的错误信息发给我。
  pause
)
