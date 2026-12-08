@echo off
title APEX curl_cffi Zero-Browser 30s Live Feeder
cd /d "%~dp0"
echo Starting Headless curl_cffi 30s Live Feeder (No Chrome required)...
python -u apex_curl_cffi_feeder.py
pause
