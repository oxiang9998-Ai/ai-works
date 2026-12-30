#!/bin/sh
cd "$(dirname "$0")"
# 服务器上长期运行: nohup ./start.sh > workbench.log 2>&1 &
exec node server.mjs "${PORT:-4318}"
