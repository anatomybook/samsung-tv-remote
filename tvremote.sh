#!/bin/sh
# Starts, stops or checks the TV remote server in the background (FreeBSD).
# Usage: tvremote.sh start | stop | restart | status

DIR=$(cd "$(dirname "$0")" && pwd)
PIDFILE="$DIR/daemon.pid"
NODE=$(command -v node || echo /usr/local/bin/node) # cron's PATH has no /usr/local/bin

running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }

case "$1" in
  start)
    if running; then echo "Already running."; exit 0; fi
    # -r restarts the server if it crashes; its output goes to server.out.
    /usr/sbin/daemon -f -r -R 5 -t tv-remote -P "$PIDFILE" -o "$DIR/server.out" "$NODE" "$DIR/server.js"
    echo "Started."
    ;;
  stop)
    if running; then kill "$(cat "$PIDFILE")"; echo "Stopped."; else echo "Not running."; fi
    ;;
  restart)
    "$0" stop
    sleep 1
    "$0" start
    ;;
  status)
    if running; then echo "Running (pid $(cat "$PIDFILE"))."; else echo "Not running."; exit 1; fi
    ;;
  *)
    echo "Usage: $0 start | stop | restart | status"
    exit 1
    ;;
esac
