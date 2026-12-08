# Build from apex_option_buyer_terminal root:
#   docker build -f cloud_deploy/Dockerfile -t apex-curl-cffi-feeder .
#
# Run 30s Autonomous Push Mode (zero laptop needed):
#   docker run -d --restart unless-stopped \
#     -e APEX_WEBAPP_URL="https://script.google.com/macros/s/<DEPLOYMENT_ID>/exec" \
#     -e APEX_TOKEN="<BRIDGE_TOKEN>" \
#     apex-curl-cffi-feeder
#
# Or run HTTP Relay Mode for Apps Script Cloud Triggers (FEEDER_MODE=server):
#   docker run -d -p 8080:8080 -e FEEDER_MODE=server -e APEX_TOKEN="<BRIDGE_TOKEN>" apex-curl-cffi-feeder

FROM python:3.12-slim

WORKDIR /app
COPY cloud_deploy/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY apex_curl_cffi_feeder.py ./apex_curl_cffi_feeder.py
COPY nse_holidays_cache.json ./nse_holidays_cache.json

ENV PYTHONUNBUFFERED=1
ENV PORT=8080

CMD ["python", "-u", "apex_curl_cffi_feeder.py"]
