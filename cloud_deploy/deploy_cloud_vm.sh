#!/usr/bin/env bash
set -euo pipefail

# Deploy APEX curl_cffi 30s Headless Feeder on any always-on Ubuntu/Debian Cloud VM
# (Oracle Cloud Free Tier Mumbai/Hyderabad, AWS Lightsail/EC2 Mumbai, GCP, Raspberry Pi)
APP_DIR="/opt/apex-feeder"
sudo mkdir -p "$APP_DIR"
sudo cp apex_curl_cffi_feeder.py apex_bridge.py nse_holidays_cache.json "$APP_DIR/"
sudo install -m 600 bridge_config.json "$APP_DIR/bridge_config.json"
sudo cp cloud_deploy/requirements.txt "$APP_DIR/"

sudo python3 -m venv "$APP_DIR/venv"
sudo "$APP_DIR/venv/bin/pip" install --upgrade pip
sudo "$APP_DIR/venv/bin/pip" install --no-cache-dir -r "$APP_DIR/requirements.txt"

sudo cp cloud_deploy/apex-curl-cffi-feeder.service /etc/systemd/system/apex-curl-cffi-feeder.service
sudo systemctl daemon-reload
sudo systemctl enable apex-curl-cffi-feeder.service
sudo systemctl restart apex-curl-cffi-feeder.service
sudo systemctl status apex-curl-cffi-feeder.service --no-pager
